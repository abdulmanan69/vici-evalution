import { api, ApiError } from '../api/client';

/**
 * Hearing a live call in the browser. The page signs in to the dialer as a
 * web phone lent by the server, the server asks the dialer to put that phone
 * on the agent's call as a muted listener, and the page answers by itself
 * and plays what it receives. No microphone is opened: nothing is sent.
 */

export type ListenStage = 'starting' | 'signing_in' | 'joining' | 'listening' | 'ended' | 'failed';

export interface ListenTarget {
  companyId: string;
  dialerId: string;
  user: string;
}

interface StartAnswer {
  leaseId: string;
  agent: string;
  sip: { ws: string; uri: string; user: string; password: string };
}

export interface ListenHandle {
  stop: () => void;
}

const KEEP_MS = 15_000;
const SIGN_IN_MS = 12_000;
const JOIN_MS = 15_000;

/**
 * The dialer's phone service is an old one that may not combine audio and
 * its control packets on one port. Its own web phone asks the browser to
 * accept either; browsers that no longer allow that choice refuse it here.
 */
function negotiableMux(): boolean {
  try {
    const pc = new RTCPeerConnection({ rtcpMuxPolicy: 'negotiate' as RTCRtcpMuxPolicy });
    pc.close();
    return true;
  } catch {
    return false;
  }
}

/** Makes an offer without combined ports acceptable to a browser that insists on them. */
function withMux(sdp: string): string {
  if (/^a=rtcp-mux\s*$/m.test(sdp)) return sdp;
  return sdp.replace(/^(m=audio [^\r\n]*)(\r?\n)/m, '$1$2a=rtcp-mux$2');
}

export function startListening(
  target: ListenTarget,
  audio: HTMLAudioElement,
  onStage: (stage: ListenStage, message?: string) => void,
): ListenHandle {
  let stopped = false;
  let leaseId: string | null = null;
  let ua: import('jssip').UA | null = null;
  let session: import('jssip/lib/RTCSession').RTCSession | null = null;
  let keep: ReturnType<typeof setInterval> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };

  const cleanup = () => {
    clearTimer();
    if (keep) clearInterval(keep);
    keep = null;
    try {
      if (session && !session.isEnded()) session.terminate();
    } catch {
      // already gone
    }
    session = null;
    try {
      ua?.stop(); // unregisters and closes the socket
    } catch {
      // never started
    }
    ua = null;
    audio.srcObject = null;
    if (leaseId) {
      void api('/live/listen/stop', { method: 'POST', body: { leaseId } }).catch(() => {});
      leaseId = null;
    }
  };

  const finish = (stage: 'ended' | 'failed', message?: string) => {
    if (stopped) return;
    stopped = true;
    cleanup();
    onStage(stage, message);
  };

  void (async () => {
    try {
      onStage('starting');
      const [{ default: JsSIP }, start] = await Promise.all([
        import('jssip'),
        api<StartAnswer>('/live/listen/start', {
          method: 'POST',
          body: { companyId: target.companyId || undefined, dialerId: target.dialerId, user: target.user },
        }),
      ]);
      leaseId = start.leaseId;
      if (stopped) {
        // closed while the request was on its way: give the phone back
        void api('/live/listen/stop', { method: 'POST', body: { leaseId } }).catch(() => {});
        return;
      }
      keep = setInterval(() => {
        if (leaseId) void api('/live/listen/keep', { method: 'POST', body: { leaseId } }).catch(() => {});
      }, KEEP_MS);

      onStage('signing_in');
      const mux = negotiableMux();
      // the same contact shape the dialer's own web phone uses
      const fakeIp = `192.0.2.${1 + Math.floor(Math.random() * 250)}`;
      ua = new JsSIP.UA({
        sockets: [new JsSIP.WebSocketInterface(start.sip.ws)],
        uri: start.sip.uri,
        authorization_user: start.sip.user,
        password: start.sip.password,
        contact_uri: `sip:${start.sip.user}@${fakeIp};transport=wss`,
        register: true,
        register_expires: 120,
        session_timers: false,
        user_agent: 'VICIphone QA listen',
      });
      timer = setTimeout(() => finish('failed', 'The dialer did not let the listen phone sign in.'), SIGN_IN_MS);

      ua.on('registrationFailed', (e) => {
        finish('failed', `The dialer refused the listen phone (${e.cause ?? 'sign-in failed'}). A super admin has to check it.`);
      });
      ua.on('disconnected', () => {
        if (!session) finish('failed', "Could not reach the dialer's phone service from this browser.");
      });

      ua.on('newRTCSession', (e: { originator: string; session: import('jssip/lib/RTCSession').RTCSession }) => {
        if (e.originator !== 'remote') return;
        if (session) {
          e.session.terminate();
          return;
        }
        session = e.session;
        clearTimer();
        timer = setTimeout(() => finish('failed', 'The call audio did not arrive.'), JOIN_MS);

        session.on('peerconnection', (pc: { peerconnection: RTCPeerConnection }) => {
          pc.peerconnection.addEventListener('track', (t: RTCTrackEvent) => {
            audio.srcObject = t.streams[0] ?? new MediaStream([t.track]);
            void audio.play().catch(() => {});
          });
        });
        // the dialer does not take candidates one by one: send what we have soon
        let gather: ReturnType<typeof setTimeout> | null = null;
        session.on('icecandidate', (c: { candidate: RTCIceCandidate; ready: () => void }) => {
          if (c.candidate.type === 'srflx') c.ready();
          else if (!gather) gather = setTimeout(() => c.ready(), 1500);
        });
        session.on('confirmed', () => {
          clearTimer();
          if (!stopped) onStage('listening');
        });
        session.on('ended', () => finish('ended', 'The dialer ended the listening.'));
        // what the browser itself said, so a failure can be told apart
        let detail = '';
        const note = (step: string) => (err: unknown) => {
          const text = err instanceof Error ? err.message : String(err);
          detail = `${step}: ${text}`.slice(0, 300);
          console.warn('[listen]', detail);
        };
        session.on('peerconnection:setremotedescriptionfailed', note('offer refused'));
        session.on('peerconnection:createanswerfailed', note('no answer made'));
        session.on('peerconnection:setlocaldescriptionfailed', note('answer refused'));
        session.on('sdp', (d: { originator: string; type: string; sdp: string }) => {
          if (d.originator === 'remote' && d.type === 'offer' && !mux) d.sdp = withMux(d.sdp);
        });
        session.on('failed', (f: { cause?: string }) => {
          // the browser's reason arrives just after this event
          setTimeout(() => finish('failed', `Could not join the call (${detail || f.cause || 'failed'}).`), 50);
        });

        // no microphone: the answer only receives
        session.answer({
          mediaConstraints: { audio: false, video: false },
          pcConfig: {
            iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
            ...(mux ? { rtcpMuxPolicy: 'negotiate' as RTCRtcpMuxPolicy } : {}),
          },
        });
      });

      ua.on('registered', () => {
        if (stopped || !leaseId || session) return;
        clearTimer();
        onStage('joining');
        timer = setTimeout(() => finish('failed', 'The dialer did not connect the call.'), JOIN_MS);
        api('/live/listen/ring', { method: 'POST', body: { leaseId } }).catch((err: unknown) => {
          finish('failed', err instanceof ApiError ? err.message : 'The dialer did not connect the call.');
        });
      });

      ua.start();
    } catch (err) {
      finish('failed', err instanceof ApiError ? err.message : 'Could not start listening.');
    }
  })();

  return {
    stop: () => {
      if (stopped) return;
      stopped = true;
      cleanup();
    },
  };
}
