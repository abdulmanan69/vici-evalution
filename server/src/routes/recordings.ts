import type { FastifyInstance, FastifyRequest } from 'fastify';
import { and, eq } from 'drizzle-orm';
import { request, type Dispatcher } from 'undici';
import { db } from '../db/client.js';
import { calls, dialerServers, recordings, viciAgents } from '../db/schema.js';
import { isCallInProgress } from '../services/callRecordings.js';
import { companyScope, requirePermission } from '../auth/plugin.js';
import { audit } from '../lib/audit.js';
import { opsLog } from '../lib/opsLog.js';
import { ForbiddenError, NotFoundError } from '../lib/errors.js';
import { isLegOfCompanyTransfer } from '../services/closerLinks.js';
import { toConnection } from '../vicidial/credentials.js';
import { isFinalMp3, isHttpUrl, noteHost, recordingAuthHeader, resolveRecordingUrl } from '../vicidial/recordingUrl.js';

/**
 * Recordings are never exposed by predictable URLs. The browser only ever
 * talks to this authenticated, company-scoped proxy, which streams from the
 * dialer's recording webserver with Range support (seek/pause/speed work).
 */
/**
 * Strict company isolation, with two exceptions: the closer (or sale) leg of
 * one of the caller's own transfers, when that closer works on another
 * company's linked dialer (services/closerLinks.ts); and a call by one of
 * the company's own agents on another company's dialer.
 */
async function assertRecordingAccess(req: FastifyRequest, rec: typeof recordings.$inferSelect): Promise<void> {
  try {
    companyScope(req, rec.companyId);
  } catch (err) {
    const own = req.auth.companyId;
    if (!(err instanceof ForbiddenError) || !own || !rec.callId) throw err;
    if (await isLegOfCompanyTransfer(own, rec.callId)) return;
    // ...or a call by one of the company's own agents who logs in to another
    // company's dialer (their calls are what its team leads monitor)
    const [mine] = await db
      .select({ id: calls.id })
      .from(calls)
      .innerJoin(viciAgents, eq(calls.viciAgentId, viciAgents.id))
      .where(and(eq(calls.id, rec.callId), eq(viciAgents.homeCompanyId, own)));
    if (!mine) throw err;
  }
}

export async function recordingRoutes(app: FastifyInstance): Promise<void> {
  app.get('/:id', { preHandler: [requirePermission('recordings.play')] }, async (req) => {
    const { id } = req.params as { id: string };
    const [rec] = await db.select().from(recordings).where(eq(recordings.id, id));
    if (!rec) throw new NotFoundError('Recording not found');
    await assertRecordingAccess(req, rec);
    const { raw, ...meta } = rec;
    return { recording: meta };
  });

  app.get('/:id/stream', { preHandler: [requirePermission('recordings.play')] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const [rec] = await db.select().from(recordings).where(eq(recordings.id, id));
    if (!rec) throw new NotFoundError('Recording not found');
    await assertRecordingAccess(req, rec);

    if (rec.isMock) {
      throw new NotFoundError('Mock recording has no audio');
    }

    const [dialer] = await db.select().from(dialerServers).where(eq(dialerServers.id, rec.dialerServerId));
    if (!dialer) throw new NotFoundError('Dialer not found');
    const conn = toConnection(dialer);

    // Resolve the upstream URL: absolute location from VICIdial, or
    // recordingBaseUrl + filename as fallback.
    let url: string | null = null;
    if (isHttpUrl(rec.locationUrl)) {
      url = rec.locationUrl;
    } else if (conn.recordingBaseUrl) {
      url = `${conn.recordingBaseUrl}/${encodeURIComponent(rec.filename)}`;
    }

    const headers: Record<string, string> = { ...recordingAuthHeader(conn) };
    if (req.headers.range) headers.range = req.headers.range;
    // gone = the server said the file is not there; down = it did not answer
    /**
     * One GET to the dialer's recording server. A kept-alive connection the
     * dialer (or a firewall on the way) has silently dropped makes the first
     * try hang or reset, so a failed try is repeated on a fresh connection
     * before the recording is reported as unreachable.
     */
    const fetchUpstream = async (u: string): Promise<{ res?: Dispatcher.ResponseData; gone?: boolean; down?: boolean }> => {
      let why = '';
      for (let tryNo = 1; tryNo <= 3; tryNo += 1) {
        try {
          const res = await request(u, {
            method: 'GET',
            headers,
            // the first try is short: a healthy dialer answers in well under a second
            headersTimeout: tryNo === 1 ? 4_000 : 10_000,
            // later tries never reuse a connection
            reset: tryNo > 1,
          });
          noteHost(u, true);
          if (res.statusCode < 400) return { res };
          res.body.resume();
          if (res.statusCode === 404 || res.statusCode === 410 || res.statusCode === 403) return { gone: true };
          why = `HTTP ${res.statusCode}`;
          // only a server-side failure is worth another try
          if (res.statusCode < 500) break;
        } catch (err) {
          why = (err as { code?: string }).code ?? (err instanceof Error ? err.message : String(err));
        }
      }
      if (!why.startsWith('HTTP')) noteHost(u, false);
      opsLog('warn', 'recording stream: dialer did not answer', { dialer: dialer.name, recordingId: id, why });
      return { down: true };
    };

    let attempt = url ? await fetchUpstream(url) : { gone: true };
    let upstream = attempt.res ?? null;
    if (!upstream && attempt.gone) {
      // the stored URL went stale (a .wav the dialer converted to MP3, or no
      // URL yet) — find where the file lives now and remember it
      const { url: fresh, certain } = await resolveRecordingUrl(rec, conn);
      if (fresh) {
        attempt = await fetchUpstream(fresh);
        upstream = attempt.res ?? null;
        if (upstream) {
          await db
            .update(recordings)
            .set({
              locationUrl: fresh,
              status: 'available',
              checkAttempts: isFinalMp3(fresh) ? 0 : 1,
              lastCheckedAt: new Date(),
              updatedAt: new Date(),
            })
            .where(eq(recordings.id, id));
          url = fresh;
        }
      } else if (!certain) {
        attempt = { down: true };
      }
    }
    if (!upstream && attempt.down) {
      // a slow dialer must not change what we know about the recording
      return reply.code(503).send({
        error: 'dialer_unreachable',
        message: "The dialer's recording server did not answer this server — if it keeps happening, the dialer's firewall is blocking it",
      });
    }
    if (!upstream || !url) {
      // the repair job keeps retrying it with backoff
      await db
        .update(recordings)
        .set({ status: 'pending', lastCheckedAt: null, updatedAt: new Date() })
        .where(eq(recordings.id, id));
      throw new NotFoundError('Recording is not on the dialer yet — it will appear once the dialer finishes it');
    }
    if (!isFinalMp3(url)) {
      // a raw .wav mid-call has no usable header (browsers see 0 s) — only
      // serve it once the call has ended and the file is closed
      const [call] = rec.callId
        ? await db.select({ lengthSec: calls.lengthSec, status: calls.status }).from(calls).where(eq(calls.id, rec.callId))
        : [];
      if (isCallInProgress(call)) {
        upstream.body.resume();
        throw new NotFoundError('Still recording — the file becomes playable right after the call ends');
      }
    }

    // One audit row per play, not per byte range: the player asks for many
    // ranges while it seeks, and none of them should wait on the insert.
    const range = req.headers.range;
    if (!range || /^bytes=0-/.test(range)) {
      void audit(req, {
        action: 'recording.play',
        entityType: 'recording',
        entityId: id,
        companyId: rec.companyId,
      }).catch((err: unknown) => req.log.warn({ err }, 'recording.play audit failed'));
    }

    reply.status(upstream.statusCode);
    const h = upstream.headers;
    // VICIdial recording webservers often send application/forcedownload,
    // which <audio> refuses — derive a real audio type from the extension.
    const upstreamType = (h['content-type'] as string | undefined)?.toLowerCase();
    const ext = url.toLowerCase().split('?')[0].split('.').pop();
    const extType =
      ext === 'wav' ? 'audio/wav' : ext === 'ogg' ? 'audio/ogg' : ext === 'gsm' ? 'audio/gsm' : 'audio/mpeg';
    reply.header('content-type', upstreamType?.startsWith('audio/') ? upstreamType : extType);
    reply.header('accept-ranges', (h['accept-ranges'] as string) ?? 'bytes');
    if (h['content-length']) reply.header('content-length', h['content-length'] as string);
    if (h['content-range']) reply.header('content-range', h['content-range'] as string);
    reply.header('cache-control', 'private, no-store');
    return reply.send(upstream.body);
  });
}
