import { useCallback, useEffect, useRef, useState } from 'react';
import { durationOf, isPendingStart, type PlaybackState } from '../../shared/playback.js';
import { getVideo } from '../../shared/videos.js';
import { Icon } from '../components/Icon.js';
import { Sparkline } from '../components/Sparkline.js';
import { driftSeverity, signedMs, timecode } from '../lib/format.js';
import { randomId } from '../lib/ids.js';
import { SyncPlayer, type Diagnostics, type SyncEvent } from '../lib/syncPlayer.js';
import { createTicker } from '../lib/ticker.js';
import { useSession } from '../lib/useSession.js';
import { appPath } from '../lib/paths.js';
import { useSlowConnect } from '../lib/useSlowConnect.js';

const REPORT_EVERY_MS = 1000;
const MIN_REPORT_GAP_MS = 150;
const HISTORY = 120;

export function Display({ clientId }: { clientId: string }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const playerRef = useRef<SyncPlayer | null>(null);
  const [diag, setDiag] = useState<Diagnostics | null>(null);
  const [events, setEvents] = useState<{ id: number; text: string; kind: SyncEvent['kind'] }[]>([]);
  const [hud, setHud] = useState(true);
  const [muted, setMuted] = useState(true);
  const [identify, setIdentify] = useState(false);
  const [blocked, setBlocked] = useState(false);
  const history = useRef<number[]>([]);
  const eventSeq = useRef(0);
  const lastReportAt = useRef(0);

  const onState = useCallback((s: PlaybackState) => playerRef.current?.setState(s), []);
  const onServerSignal = useCallback((signal: 'resync' | 'identify') => {
    if (signal === 'resync') playerRef.current?.forceResync('controller resync');
    else setIdentify(true);
  }, []);

  const session = useSession({ role: 'display', clientId, onState, onServerSignal });
  const { client, connection, state, clock, storeMode } = session;
  const slowConnect = useSlowConnect(connection);

  const sendReport = useCallback(
    (force = false) => {
      const player = playerRef.current;
      if (!player) return;
      const t = performance.now();
      if (!force && t - lastReportAt.current < MIN_REPORT_GAP_MS) return;
      lastReportAt.current = t;
      client.send({
        type: 'report',
        report: { ...player.report(), clockOffsetMs: Math.round(client.clock.offsetMs), rttMs: client.clock.latestRttMs },
      });
    },
    [client],
  );

  // Player lifecycle. The player reads the server clock through the session,
  // so it keeps computing the expected position while disconnected.
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    let uiFrame = 0;
    const player = new SyncPlayer(
      video,
      () => client.serverNow(),
      (e) => {
        setEvents((prev) => [{ id: ++eventSeq.current, text: e.detail, kind: e.kind }, ...prev].slice(0, 6));
        if (e.kind === 'blocked') setBlocked(true);
        sendReport(true);
      },
      () => {
        // Coalesce UI updates to one per animation frame.
        if (uiFrame) return;
        uiFrame = requestAnimationFrame(() => {
          uiFrame = 0;
          const d = player.diagnostics();
          setDiag(d);
          setBlocked(player.isBlocked);
        });
      },
    );
    playerRef.current = player;
    if (session.stateRef.current) player.setState(session.stateRef.current);

    const reporter = createTicker(REPORT_EVERY_MS, () => {
      sendReport(true);
      const d = player.diagnostics();
      if (d.driftMs != null && d.playerState === 'playing') {
        history.current.push(Math.round(d.driftMs));
        if (history.current.length > HISTORY) history.current.shift();
      }
    });
    return () => {
      reporter.stop();
      cancelAnimationFrame(uiFrame);
      player.destroy();
      playerRef.current = null;
    };
  }, [client, sendReport, session.stateRef]);

  // Report as soon as a (re)connection is established.
  useEffect(() => {
    if (connection === 'open') sendReport(true);
  }, [connection, sendReport]);

  useEffect(() => {
    if (!identify) return;
    const t = setTimeout(() => setIdentify(false), 3000);
    return () => clearTimeout(t);
  }, [identify]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === 'h' || e.key === 'd') setHud((v) => !v);
      else if (e.key === 'f') toggleFullscreen();
      else if (e.key === 'm') toggleMute();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const toggleMute = () => {
    const v = videoRef.current;
    if (!v) return;
    v.muted = !v.muted;
    setMuted(v.muted);
    // Unmuting is a user gesture, which also clears any autoplay block.
    if (!v.muted && playerRef.current?.isBlocked) void playerRef.current.userStart();
  };

  const toggleFullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void document.documentElement.requestFullscreen?.().catch(() => {});
  };

  const video = state ? getVideo(state.videoId) : undefined;
  const now = client.serverNow();
  const sev = driftSeverity(diag?.driftMs);
  const pending = state && isPendingStart(state, now);

  return (
    <div className="display-root">
      <video ref={videoRef} className="display-video" muted playsInline />

      {hud && (
        <aside className="hud">
          <div className="hud-head">
            <span className="hud-id">{clientId}</span>
            <span className={`pill pill-${connection === 'open' ? 'ok' : connection === 'replaced' ? 'bad' : 'warn'}`}>
              <span className="dot" />
              {connection === 'open' ? 'Connected' : connection === 'replaced' ? 'Replaced' : connection === 'closed' ? 'Closed' : 'Reconnecting'}
            </span>
          </div>
          <div className={`hud-drift sev-${sev}`}>
            <span className="hud-drift-value">{signedMs(diag?.driftMs)}</span>
            <span className="hud-drift-label">drift vs expected</span>
          </div>
          <Sparkline values={history.current} width={248} height={40} />
          <dl className="hud-grid">
            <dt>Video</dt>
            <dd>{video?.title ?? '—'}</dd>
            <dt>Local</dt>
            <dd className="mono">{timecode(diag?.positionMs)}</dd>
            <dt>Expected</dt>
            <dd className="mono">{timecode(diag?.expectedMs)}</dd>
            <dt>Player</dt>
            <dd>
              {diag?.playerState ?? '—'}
              {pending && diag?.pendingStartInMs != null && ` · starts in ${Math.ceil(diag.pendingStartInMs)} ms`}
            </dd>
            <dt>Session</dt>
            <dd>
              {state ? `${state.status} · v${state.version}` : '—'}
              {diag && state && diag.appliedVersion < state.version && ' (applying)'}
            </dd>
            <dt>Rate</dt>
            <dd className="mono">{diag ? `${diag.playbackRate.toFixed(3)}×` : '—'}</dd>
            <dt>Fixes</dt>
            <dd className="mono">
              {diag ? `${diag.seekCount} seeks · ${(diag.rateCorrectionMs / 1000).toFixed(1)} s rate` : '—'}
            </dd>
            <dt>Latency</dt>
            <dd className="mono">
              {diag ? `seek ${Math.round(diag.seekLatencyMs)} · start ${Math.round(diag.startLatencyMs)} ms` : '—'}
            </dd>
            <dt>Clock</dt>
            <dd className="mono">
              {clock.synced ? `${signedMs(clock.offsetMs)} · rtt ${clock.rttMs != null ? Math.round(clock.rttMs) : '…'} ms` : 'syncing…'}
            </dd>
            <dt>Store</dt>
            <dd>{storeMode ?? '—'}</dd>
          </dl>
          {events.length > 0 && (
            <ol className="hud-events">
              {events.map((e) => (
                <li key={e.id} className={`ev-${e.kind}`}>
                  {e.text}
                </li>
              ))}
            </ol>
          )}
          <p className="hud-hint">H: hide HUD · F: fullscreen · M: mute</p>
        </aside>
      )}

      <div className="display-controls">
        <button className="ibtn ibtn-lg" onClick={toggleMute} title={muted ? 'Unmute (M)' : 'Mute (M)'}>
          <Icon name={muted ? 'mute' : 'volume'} size={18} />
        </button>
        <button className="ibtn ibtn-lg" onClick={toggleFullscreen} title="Fullscreen (F)">
          <Icon name="expand" size={18} />
        </button>
        <button className="ibtn ibtn-lg" onClick={() => setHud((v) => !v)} title="Toggle diagnostics (H)">
          <Icon name="info" size={18} />
        </button>
      </div>

      {!state && connection !== 'replaced' && (
        <div className="overlay">
          <div className="spinner" />
          <p>Connecting as {clientId}…</p>
          {slowConnect && <p className="muted small">Waking up the realtime server. It runs on a free tier that sleeps when idle, so the first connection can take up to a minute.</p>}
        </div>
      )}

      {connection === 'reconnecting' && state && (
        <div className="banner">Reconnecting… playback continues from the last known timeline.</div>
      )}

      {blocked && connection !== 'replaced' && (
        <button className="overlay overlay-click" onClick={() => playerRef.current?.userStart().then(() => setBlocked(false))}>
          <Icon name="play" size={48} filled />
          <p>The browser blocked autoplay. Click to start playback.</p>
        </button>
      )}

      {connection === 'replaced' && (
        <div className="overlay">
          <h2>Display {clientId} is open somewhere else</h2>
          <p>Another tab connected with the same ID, so this one stepped aside.</p>
          <div className="overlay-actions">
            <button className="btn btn-primary" onClick={() => client.reconnect()}>
              Take over here
            </button>
            <a className="btn" href={appPath(`/display/${randomId('d')}`)}>
              Open as a new display
            </a>
          </div>
        </div>
      )}

      {identify && (
        <div className="identify" aria-live="polite">
          <span>{clientId}</span>
        </div>
      )}

      {state && diag && video && (
        <div className="display-progress" aria-hidden>
          <span style={{ width: `${Math.min(100, ((diag.positionMs ?? 0) / durationOf(state)) * 100)}%` }} />
        </div>
      )}
    </div>
  );
}
