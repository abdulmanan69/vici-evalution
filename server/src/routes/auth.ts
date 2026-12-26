import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { config } from '../config.js';
import { authenticate, SESSION_COOKIE } from '../auth/plugin.js';
import { companiesForUser, login, logout, startSession, switchSessionCompany } from '../auth/session.js';
import { agentLogin } from '../services/agentLogin.js';
import { audit } from '../lib/audit.js';
import { ForbiddenError, UnauthorizedError, ValidationError } from '../lib/errors.js';
import { db } from '../db/client.js';
import { dialerServers, users, viciAgents } from '../db/schema.js';
import { desc, eq } from 'drizzle-orm';
import { hashPassword, verifyPassword } from '../lib/crypto.js';
import { revokeUserSessions } from '../auth/session.js';

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1).max(200),
});

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(10).max(200),
});

/**
 * IP-wide ceiling on login attempts. The per-account limit (10 a minute) is
 * what stops password guessing; this stops one address from spraying many
 * accounts, yet leaves room for a whole shift logging in from one office IP.
 */
const LOGIN_IP_MAX_PER_MIN = 120;
const loginAttemptsByIp = new Map<string, { windowStart: number; n: number }>();
function tooManyLoginsFromIp(ip: string): boolean {
  const now = Date.now();
  if (loginAttemptsByIp.size > 10_000) loginAttemptsByIp.clear();
  const entry = loginAttemptsByIp.get(ip);
  if (!entry || now - entry.windowStart >= 60_000) {
    loginAttemptsByIp.set(ip, { windowStart: now, n: 1 });
    return false;
  }
  entry.n += 1;
  return entry.n > LOGIN_IP_MAX_PER_MIN;
}

/**
 * Agent portal sign-in guard. Dialer passwords are often short, so guessing
 * is stopped hard: 5 wrong tries for one dialer id lock that id for 15
 * minutes, whatever address the tries come from.
 */
const AGENT_MAX_FAILS = 5;
const AGENT_LOCK_MS = 15 * 60_000;
const agentFails = new Map<string, { n: number; first: number; lockedUntil: number }>();
function agentLocked(key: string): boolean {
  const e = agentFails.get(key);
  return !!e && e.lockedUntil > Date.now();
}
function agentFailed(key: string): void {
  const now = Date.now();
  if (agentFails.size > 20_000) agentFails.clear();
  const e = agentFails.get(key);
  if (!e || now - e.first > AGENT_LOCK_MS) {
    agentFails.set(key, { n: 1, first: now, lockedUntil: 0 });
    return;
  }
  e.n += 1;
  if (e.n >= AGENT_MAX_FAILS) e.lockedUntil = now + AGENT_LOCK_MS;
}

const agentLoginSchema = z.object({
  dialerUser: z.string().trim().min(1).max(50),
  password: z.string().min(1).max(200),
  dialerId: z.string().uuid().optional(),
});

export async function authRoutes(app: FastifyInstance): Promise<void> {
  /**
   * Agents sign in with the id and password they use on the dialer. The
   * password is checked against the dialer and never kept.
   */
  app.post(
    '/agent-login',
    {
      config: {
        rateLimit: {
          max: 10,
          timeWindow: '1 minute',
          hook: 'preHandler',
          keyGenerator: (req) => {
            const u = (req.body as { dialerUser?: unknown } | undefined)?.dialerUser;
            return `agent-login:${req.ip}:${typeof u === 'string' ? u.toLowerCase().trim().slice(0, 50) : ''}`;
          },
        },
      },
    },
    async (req, reply) => {
      if (tooManyLoginsFromIp(req.ip)) {
        return reply.status(429).send({ error: 'rate_limited', message: 'Too many sign-in attempts — wait a minute and try again' });
      }
      const body = agentLoginSchema.safeParse(req.body);
      if (!body.success) throw new ValidationError('Dialer ID and password are required');
      const key = body.data.dialerUser.toLowerCase();
      if (agentLocked(key)) {
        return reply
          .status(429)
          .send({ error: 'rate_limited', message: 'Too many wrong passwords for this dialer ID — try again in 15 minutes' });
      }
      const result = await agentLogin(body.data.dialerUser, body.data.password, body.data.dialerId);
      if (!result.ok) {
        if (result.reason === 'choose') return reply.status(409).send({ error: 'choose_dialer', choices: result.choices });
        if (result.reason === 'unavailable') {
          return reply.status(503).send({ error: 'dialer_unavailable', message: 'The dialer cannot be reached right now — try again in a moment' });
        }
        agentFailed(key);
        // same message for an unknown id and a wrong password
        throw new UnauthorizedError('Invalid dialer ID or password');
      }
      agentFails.delete(key);
      const session = await startSession(result.userId, req.ip, req.headers['user-agent']);
      if (!session) throw new UnauthorizedError('Invalid dialer ID or password');
      reply.setCookie(SESSION_COOKIE, session.token, {
        httpOnly: true,
        sameSite: 'lax',
        secure: config.COOKIE_SECURE ? true : 'auto',
        path: '/',
        expires: session.expiresAt,
      });
      req.auth = session.auth;
      await audit(req, {
        action: 'auth.agent_login',
        entityType: 'user',
        entityId: session.auth.userId,
        companyId: session.auth.companyId,
      });
      return { user: session.auth };
    },
  );

  app.post(
    '/login',
    {
      config: {
        rateLimit: {
          max: 10,
          timeWindow: '1 minute',
          // per account and address — a call centre logs in from one office
          // IP, so an IP-only limit locked most of a shift out at once
          hook: 'preHandler',
          keyGenerator: (req) => {
            const email = (req.body as { email?: unknown } | undefined)?.email;
            return `login:${req.ip}:${typeof email === 'string' ? email.toLowerCase().trim().slice(0, 200) : ''}`;
          },
        },
      },
    },
    async (req, reply) => {
      if (tooManyLoginsFromIp(req.ip)) {
        return reply.status(429).send({ error: 'rate_limited', message: 'Too many sign-in attempts — wait a minute and try again' });
      }
      const body = loginSchema.safeParse(req.body);
      if (!body.success) throw new ValidationError('Email and password are required');
      const result = await login(
        body.data.email,
        body.data.password,
        req.ip,
        req.headers['user-agent'],
      );
      if (!result) {
        // Same message for unknown user / wrong password — no account enumeration.
        throw new UnauthorizedError('Invalid email or password');
      }
      reply.setCookie(SESSION_COOKIE, result.token, {
        httpOnly: true,
        sameSite: 'lax',
        // 'auto' marks the cookie Secure only when the request came in over
      // HTTPS (trustProxy reads X-Forwarded-Proto), so a login behind Coolify,
      // Caddy or plain HTTP all work; COOKIE_SECURE=true forces it on
      secure: config.COOKIE_SECURE ? true : 'auto',
        path: '/',
        expires: result.expiresAt,
      });
      await audit(req, {
        action: 'auth.login',
        entityType: 'user',
        entityId: result.auth.userId,
        companyId: result.auth.companyId,
      });
      return { user: result.auth };
    },
  );

  app.post('/logout', { preHandler: [authenticate] }, async (req, reply) => {
    const token = req.cookies?.[SESSION_COOKIE];
    if (token) await logout(token);
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });

  app.get('/me', { preHandler: [authenticate] }, async (req) => {
    // the dialer's zone — every date in the app is a dialer day, and the
    // UI can show times in it or in the viewer's own zone
    const [dialer] = await db
      .select({ timezone: dialerServers.timezone })
      .from(dialerServers)
      .where(req.auth.companyId ? eq(dialerServers.companyId, req.auth.companyId) : eq(dialerServers.active, true))
      .orderBy(desc(dialerServers.active))
      .limit(1);
    // every company this person works in — the header offers a switch when
    // there is more than one (super admins use the company scope instead)
    const companies = req.auth.homeCompanyId ? await companiesForUser(req.auth.userId) : [];
    // an agent's portal: whether "raise a ticket" exists for them at all
    let canRaiseTickets = false;
    if (req.auth.viciAgentId) {
      const [a] = await db
        .select({ can: viciAgents.canRaiseTickets })
        .from(viciAgents)
        .where(eq(viciAgents.id, req.auth.viciAgentId));
      canRaiseTickets = !!a?.can;
    }
    return {
      user: {
        ...req.auth,
        canRaiseTickets,
        dialerTimezone: dialer?.timezone ?? 'UTC',
        companies,
        companyName: companies.find((c) => c.id === req.auth.companyId)?.name ?? null,
      },
    };
  });

  // Work in another company this person belongs to. Everything after this —
  // queues, tasks, forms, reports, recordings — follows the chosen company.
  app.post('/company', { preHandler: [authenticate] }, async (req) => {
    const body = z.object({ companyId: z.string().uuid() }).parse(req.body);
    const token = req.cookies?.[SESSION_COOKIE] ?? req.headers.authorization?.replace(/^Bearer /, '');
    if (!token) throw new UnauthorizedError('Not signed in');
    if (body.companyId === req.auth.companyId) return { ok: true, companyId: body.companyId };
    const ok = await switchSessionCompany(token, req.auth.userId, body.companyId);
    if (!ok) throw new ForbiddenError('You do not have access to that company');
    await audit(req, {
      action: 'auth.switch_company',
      entityType: 'user',
      entityId: req.auth.userId,
      before: { companyId: req.auth.companyId },
      after: { companyId: body.companyId },
      companyId: body.companyId,
    });
    return { ok: true, companyId: body.companyId };
  });

  app.post('/change-password', { preHandler: [authenticate] }, async (req, reply) => {
    const body = changePasswordSchema.safeParse(req.body);
    if (!body.success) throw new ValidationError('New password must be at least 10 characters');
    if (req.auth.viciAgentId) throw new ForbiddenError('Your password is your dialer password — change it on the dialer');
    const [row] = await db.select().from(users).where(eq(users.id, req.auth.userId));
    if (!row || !(await verifyPassword(body.data.currentPassword, row.passwordHash))) {
      throw new UnauthorizedError('Current password is incorrect');
    }
    await db
      .update(users)
      .set({ passwordHash: await hashPassword(body.data.newPassword), updatedAt: new Date() })
      .where(eq(users.id, req.auth.userId));
    await revokeUserSessions(req.auth.userId);
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    await audit(req, { action: 'auth.change_password', entityType: 'user', entityId: req.auth.userId });
    return { ok: true, message: 'Password changed. Please sign in again.' };
  });
}
