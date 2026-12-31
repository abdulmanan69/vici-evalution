import { api, ApiError } from '../api/client';

/**
 * Hearing a live call in the browser. The page signs in to the dialer as a
 * web phone lent by the server, the server asks the dialer to put that phone
 * on the agent's call as a muted listener, and the page answers by itself
 * and plays what it receives. No microphone is opened: what the page sends
 * is silence it makes itself, because the dialer only starts the secure
 * audio towards a phone that sends something, as its own web phone does.
 */

/** A sound track of pure silence, made without a microphone. */
function silence(): { stream: MediaStream; close: () => void } | null {
  try {
    const ctx = new AudioContext();
    const out = ctx.createMediaStreamDestination();
    const tone = ctx.createOscillator();
    const mute = ctx.createGain();
    mute.gain.value = 0;
    tone.connect(mute).connect(out);
    tone.start();
    void ctx.resume().catch(() => {});
    return { stream: out.stream, close: () => void ctx.close().catch(() => {}) };
  } catch {
    return null;
  }
}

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

  // what happened on the way, sent to the server so a silent or failed listen can be explained
  const info: Record<string, string> = { agent: target.user, browser: navigator.userAgent.slice(0, 160) };
  const t0 = Date.now();
  const mark = (key: string, value: string | number | boolean = true) => {
    info[key] = `${String(value).slice(0, 600)} @${Date.now() - t0}ms`;
  };
  let pcRef: RTCPeerConnection | null = null;
  // made now, while the click that opened this still counts for the browser
  const quiet = silence();
  info.silence = String(!!quiet);
  let reported = 0;
  const report = async (stage: string, message?: string) => {
    if (reported++ > 4) return;
    try {
      if (pcRef) {
        info.ice = pcRef.iceConnectionState;
        info.connection = pcRef.connectionState;
        info.signaling = pcRef.signalingState;
        const stats = await pcRef.getStats();
        stats.forEach((s: { type: string; [k: string]: unknown }) => {
          if (s.type === 'inbound-rtp') {
            info.rtpIn = `packets ${String(s.packetsReceived)} bytes ${String(s.bytesReceived)} lost ${String(s.packetsLost)} level ${String(s.audioLevel)} energy ${String(s.totalAudioEnergy)}`;
          }
          if (s.type === 'candidate-pair' && s.nominated) info.pair = `${String(s.state)} sent ${String(s.bytesSent)} recv ${String(s.bytesReceived)}`;
          if (s.type === 'transport') {
            info[`transport_${Object.keys(info).filter((k) => k.startsWith('transport_')).length}`] =
              `dtls ${String(s.dtlsState)} role ${String(s.dtlsRole)} tls ${String(s.tlsVersion)} cipher ${String(s.dtlsCipher)} srtp ${String(s.srtpCipher)} sent ${String(s.bytesSent)} recv ${String(s.bytesReceived)}`;
          }
          if (s.type === 'outbound-rtp') info.rtpOut = `packets ${String(s.packetsSent)} bytes ${String(s.bytesSent)}`;
        });
        const tr = pcRef.getReceivers()[0]?.track;
        if (tr) info.track = `${tr.readyState} muted ${String(tr.muted)} enabled ${String(tr.enabled)}`;
      }
      info.audio = `paused ${String(audio.paused)} muted ${String(audio.muted)} volume ${audio.volume} ready ${audio.readyState} src ${String(!!audio.srcObject)}`;
    } catch {
      // the report is best effort
    }
    void api('/live/listen/report', { method: 'POST', body: { stage, message: message ?? null, info } }).catch(() => {});
  };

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
    quiet?.close();
    if (leaseId) {
      void api('/live/listen/stop', { method: 'POST', body: { leaseId } }).catch(() => {});
      leaseId = null;
    }
  };

  const finish = (stage: 'ended' | 'failed', message?: string) => {
    if (stopped) return;
    stopped = true;
    void report(stage, message).finally(cleanup);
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
      mark('started');
      const mux = negotiableMux();
      info.mux = String(mux);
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
        mark('invite');
        clearTimer();
        timer = setTimeout(() => finish('failed', 'The call audio did not arrive.'), JOIN_MS);

        session.on('peerconnection', (pc: { peerconnection: RTCPeerConnection }) => {
          pcRef = pc.peerconnection;
          pc.peerconnection.addEventListener('iceconnectionstatechange', () => mark(`ice_${pc.peerconnection.iceConnectionState}`));
          pc.peerconnection.addEventListener('track', (t: RTCTrackEvent) => {
            mark('track', t.track.kind);
            audio.srcObject = t.streams[0] ?? new MediaStream([t.track]);
            audio.play().then(
              () => mark('playing'),
              (err: unknown) => mark('play_refused', err instanceof Error ? err.message : String(err)),
            );
          });
        });
        // The dialer does not take candidates one by one, so the answer must carry them. Without
        // combined ports the sound and its control channel each need a public address in the
        // answer: the dialer starts the secure audio only once it has reached both. Answering
        // on the first address (the sound's) left the control channel unreachable and the call silent.
        let gather: ReturnType<typeof setTimeout> | null = null;
        const publicFor = new Set<string>();
        session.on('icecandidate', (c: { candidate: RTCIceCandidate; ready: () => void }) => {
          if (c.candidate.type === 'srflx') publicFor.add(String(c.candidate.component ?? 'rtp'));
          if (publicFor.size >= (mux ? 2 : 1)) c.ready();
          else if (!gather) gather = setTimeout(() => c.ready(), 4000);
        });
        session.on('confirmed', () => {
          clearTimer();
          mark('confirmed');
          if (!stopped) onStage('listening');
          // is sound really arriving a few seconds in?
          setTimeout(() => {
            if (!stopped) void report('listening');
          }, 6000);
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
          // the shape of each side's media, without addresses or keys
          info[`sdp_${d.originator}_${d.type}`] = d.sdp
            .split(/\r?\n/)
            .filter((l) => /^(m=|a=(sendrecv|sendonly|recvonly|inactive|rtcp-mux|setup|rtpmap|mid|group|ice-options))/.test(l))
            .join(' | ')
            .slice(0, 600);
          // which channel (1 sound, 2 control) has which kind of address, without the addresses
          info[`cand_${d.originator}`] = (d.sdp.match(/^a=candidate:.*$/gm) ?? [])
            .map((l) => {
              const p = l.split(' ');
              return `${p[1]}:${p[7]}${/\.local$/.test(p[4] ?? '') ? '(mdns)' : ''}`;
            })
            .join(' ');
          info[`fp_${d.originator}`] = String(/^a=fingerprint/m.test(d.sdp));
        });
        session.on('failed', (f: { cause?: string }) => {
          // the browser's reason arrives just after this event
          setTimeout(() => finish('failed', `Could not join the call (${detail || f.cause || 'failed'}).`), 50);
        });

        // no microphone: the answer sends our own silence, or without it only receives
        session.answer({
          ...(quiet ? { mediaStream: quiet.stream, mediaConstraints: { audio: true, video: false } } : { mediaConstraints: { audio: false, video: false } }),
          pcConfig: {
            iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
            ...(mux ? { rtcpMuxPolicy: 'negotiate' as RTCRtcpMuxPolicy } : {}),
          },
        });
      });

      ua.on('registered', () => {
        if (stopped || !leaseId || session) return;
        mark('registered');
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
      void report('stopped').finally(cleanup);
    },
  };
}
