import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  durationOf,
  expectedPosition,
  isEnded,
  isPendingStart,
  PLAY_LEAD_MS,
  type Command,
  type PlaybackState,
} from '../../shared/playback.js';
import type { DisplayStatus } from '../../shared/protocol.js';
import { SYNC } from '../../shared/sync.js';
import { getVideo, VIDEOS } from '../../shared/videos.js';
import { Icon } from '../components/Icon.js';
import { Sparkline } from '../components/Sparkline.js';
import {
  ago,
  browserName,
  driftSeverity,
  liveness,
  shortTime,
  signedMs,
  timecode,
  type Liveness,
} from '../lib/format.js';
import { sessionId } from '../lib/ids.js';
import { SyncPlayer } from '../lib/syncPlayer.js';
import { useSession } from '../lib/useSession.js';
import { useServerNow } from '../lib/useServerNow.js';
import { appPath, appUrl } from '../lib/paths.js';
import { useSlowConnect } from '../lib/useSlowConnect.js';

const HISTORY = 90;
const LOG_LIMIT = 200;

interface LogEntry {
  id: number;
  at: number;
  level: 'info' | 'warn' | 'error' | 'cmd';
  text: string;
}

type Tab = 'displays' | 'session' | 'events';

export function Controller() {
  const clientId = useMemo(() => sessionId('controller', 'ctl'), []);
  const history = useRef(new Map<string, number[]>());
  const lastSeenCorrection = useRef(new Map<string, number>());
  const lastConnected = useRef(new Map<string, boolean>());
  const logSeq = useRef(0);
  const [log, setLog] = useState<LogEntry[]>([]);
  const [tab, setTab] = useState<Tab>('displays');
  const [busy, setBusy] = useState<string | null>(null);
  const [flash, setFlash] = useState<{ text: string; level: 'ok' | 'error' } | null>(null);

  const serverNowRef = useRef<() => number>(() => Date.now());
  const addLog = useCallback((level: LogEntry['level'], text: string) => {
    const entry = { id: ++logSeq.current, at: serverNowRef.current(), level, text };
    setLog((prev) => [entry, ...prev].slice(0, LOG_LIMIT));
  }, []);

  const onDisplay = useCallback(
    (d: DisplayStatus) => {
      if (d.driftMs != null && d.connected) {
        const h = history.current.get(d.clientId) ?? [];
        h.push(d.driftMs);
        if (h.length > HISTORY) h.shift();
        history.current.set(d.clientId, h);
      }
      const was = lastConnected.current.get(d.clientId);
      if (was !== d.connected) {
        lastConnected.current.set(d.clientId, d.connected);
        if (d.connected) addLog('info', `${d.clientId} connected (${browserName(d.userAgent)})`);
        else if (was) addLog('warn', `${d.clientId} disconnected`);
      }
      const c = d.report?.lastCorrection;
      if (c && c.kind !== 'none' && lastSeenCorrection.current.get(d.clientId) !== c.atServerTime) {
        const first = !lastSeenCorrection.current.has(d.clientId);
        lastSeenCorrection.current.set(d.clientId, c.atServerTime);
        if (!first) {
          addLog(
            c.kind === 'seek' ? 'warn' : 'info',
            `${d.clientId} ${c.kind === 'seek' ? 'hard seek' : 'rate correction'} at drift ${signedMs(c.driftMs)}`,
          );
        }
      }
    },
    [addLog],
  );

  const onState = useCallback(
    (s: PlaybackState) => {
      if (s.lastAction === 'init') return;
      addLog('info', `state v${s.version}: ${s.lastAction} → ${s.status} @ ${timecode(s.positionMs)}`);
    },
    [addLog],
  );

  const session = useSession({ role: 'controller', clientId, onDisplay, onState });
  serverNowRef.current = session.serverNow;
  const { state, connection, displays, clock, storeMode } = session;
  const now = useServerNow(session.serverNow, 30);
  const slowConnect = useSlowConnect(connection);

  const run = useCallback(
    async (command: Command, label: string) => {
      setBusy(command.action);
      addLog('cmd', label);
      const res = await session.sendCommand(command);
      setBusy(null);
      if (!res.ok) {
        addLog('error', `${label} failed: ${res.error}`);
        setFlash({ text: `${label} failed: ${res.error}`, level: 'error' });
      }
    },
    [addLog, session],
  );

  useEffect(() => {
    if (!flash) return;
    const t = setTimeout(() => setFlash(null), 3500);
    return () => clearTimeout(t);
  }, [flash]);

  const duration = state ? durationOf(state) : 0;
  const expected = state ? expectedPosition(state, now) : 0;
  const playing = state?.status === 'playing' && !isEnded(state, now);
  const live = connection === 'open';

  const togglePlay = useCallback(() => {
    if (!state) return;
    if (state.status === 'playing' && !isEnded(state, session.serverNow())) void run({ action: 'pause' }, 'Pause');
    else void run({ action: 'play' }, 'Play');
  }, [run, session, state]);

  const seekBy = useCallback(
    (delta: number) => {
      if (!state) return;
      const target = Math.min(Math.max(expectedPosition(state, session.serverNow()) + delta, 0), durationOf(state));
      void run({ action: 'seek', positionMs: target }, `Seek to ${timecode(target)}`);
    },
    [run, session, state],
  );

  // Keyboard: Space play/pause, ←/→ 5 s, J/L 1 s, Home restart.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (el.closest('input, textarea, select, [contenteditable]') || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.code === 'Space') {
        e.preventDefault();
        togglePlay();
      } else if (e.code === 'ArrowLeft') seekBy(-5000);
      else if (e.code === 'ArrowRight') seekBy(5000);
      else if (e.code === 'KeyJ') seekBy(-1000);
      else if (e.code === 'KeyL') seekBy(1000);
      else if (e.code === 'Home') void run({ action: 'restart' }, 'Restart');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [run, seekBy, togglePlay]);

  const list = useMemo(() => [...displays.values()].sort((a, b) => a.clientId.localeCompare(b.clientId)), [displays]);
  const online = list.filter((d) => liveness(d, now) === 'online');
  const drifts = online.map((d) => d.driftMs).filter((v): v is number => v != null);
  const maxDrift = drifts.length ? Math.max(...drifts.map(Math.abs)) : null;
  const spread = drifts.length > 1 ? Math.max(...drifts) - Math.min(...drifts) : null;

  const openDisplay = () => {
    window.open(appPath('/display'), '_blank', 'popup,width=960,height=600');
  };

  return (
    <div className="studio">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark" aria-hidden />
          <span className="brand-name">SyncDeck</span>
          <span className="brand-page">Controller</span>
        </div>
        <div className="topbar-status">
          <ConnectionPill connection={connection} />
          <span className="stat" title="Estimated offset between this browser's clock and the server clock">
            clock {clock.synced ? signedMs(clock.offsetMs) : '…'}
          </span>
          <span className="stat" title="Round-trip time of the last clock ping">
            rtt {clock.rttMs != null ? `${Math.round(clock.rttMs)} ms` : '…'}
          </span>
          {storeMode && (
            <span
              className={`badge ${storeMode === 'redis' ? 'badge-ok' : 'badge-warn'}`}
              title={
                storeMode === 'redis'
                  ? 'State is in Redis and shared across server instances'
                  : 'State is in server memory (single instance only)'
              }
            >
              {storeMode === 'redis' ? 'Redis' : 'In-memory'}
            </span>
          )}
        </div>
        <div className="topbar-actions">
          <button className="btn btn-primary" onClick={openDisplay}>
            <Icon name="display" /> Open display
          </button>
          <CopyLink />
        </div>
      </header>

      <div className="workspace">
        <section className="panel media-pool" aria-label="Media pool">
          <div className="panel-head">
            <h2>Media Pool</h2>
            <span className="muted">{VIDEOS.length} clips</span>
          </div>
          <ul className="clips">
            {VIDEOS.map((v) => {
              const active = state?.videoId === v.id;
              return (
                <li key={v.id}>
                  <button
                    className={`clip ${active ? 'clip-active' : ''}`}
                    disabled={!live || busy != null}
                    onClick={() => !active && run({ action: 'load', videoId: v.id }, `Load "${v.title}"`)}
                    aria-pressed={active}
                  >
                    <span className="clip-thumb">
                      <img src={appPath(v.poster)} alt="" loading="lazy" />
                      <span className="clip-dur">{shortTime(v.durationMs)}</span>
                      {active && <span className="clip-onair">ON AIR</span>}
                    </span>
                    <span className="clip-meta">
                      <span className="clip-title">{v.title}</span>
                      <span className="clip-desc">{v.description}</span>
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>

        <section className="panel viewer" aria-label="Program monitor">
          <div className="panel-head">
            <h2>Program</h2>
            <span className="muted">{state ? getVideo(state.videoId)?.title : '—'}</span>
            <StatusBadge state={state} now={now} />
          </div>
          <PreviewMonitor state={state} serverNow={session.serverNow} />
          <div className="transport">
            <div className="tc-block">
              <div className="tc-main">{timecode(expected)}</div>
              <div className="tc-sub">
                / {timecode(duration)} · v{state?.version ?? 0}
              </div>
            </div>
            <div className="transport-buttons">
              <button className="tbtn" onClick={() => seekBy(-5000)} disabled={!live} title="Back 5 s (←)">
                <Icon name="back" size={18} />
              </button>
              <button
                className="tbtn"
                onClick={() => run({ action: 'restart' }, 'Restart')}
                disabled={!live}
                title="Restart from the beginning (Home)"
              >
                <Icon name="restart" size={18} />
              </button>
              <button
                className={`tbtn tbtn-play ${playing ? 'is-playing' : ''}`}
                onClick={togglePlay}
                disabled={!live || !state}
                title="Play / Pause (Space)"
              >
                <Icon name={playing ? 'pause' : 'play'} size={22} filled />
              </button>
              <button className="tbtn" onClick={() => seekBy(5000)} disabled={!live} title="Forward 5 s (→)">
                <Icon name="fwd" size={18} />
              </button>
            </div>
            <SeekInput duration={duration} disabled={!live} onSeek={(ms) => run({ action: 'seek', positionMs: ms }, `Seek to ${timecode(ms)}`)} />
          </div>
        </section>

        <section className="panel inspector" aria-label="Inspector">
          <div className="tabs" role="tablist">
            {(['displays', 'session', 'events'] as const).map((t) => (
              <button key={t} role="tab" aria-selected={tab === t} className={`tab ${tab === t ? 'tab-active' : ''}`} onClick={() => setTab(t)}>
                {t === 'displays' ? `Displays (${online.length})` : t === 'session' ? 'Session' : 'Events'}
              </button>
            ))}
          </div>
          {tab === 'displays' && (
            <div className="inspector-body">
              <div className="summary">
                <SummaryStat label="Online" value={`${online.length} / ${list.length}`} />
                <SummaryStat label="Max |drift|" value={maxDrift == null ? '—' : `${Math.round(maxDrift)} ms`} severity={driftSeverity(maxDrift)} />
                <SummaryStat label="Spread" value={spread == null ? '—' : `${Math.round(spread)} ms`} severity={driftSeverity(spread)} />
              </div>
              {list.length === 0 && (
                <div className="empty">
                  <p>No displays yet.</p>
                  <button className="btn" onClick={openDisplay}>
                    <Icon name="display" /> Open a display window
                  </button>
                  <p className="muted small">Or open <code>{appUrl('/display')}</code> on any device.</p>
                </div>
              )}
              {list.map((d) => (
                <DisplayCard
                  key={d.clientId}
                  d={d}
                  now={now}
                  history={history.current.get(d.clientId) ?? []}
                  stateVersion={state?.version ?? 0}
                  onResync={() => {
                    session.send({ type: 'resync', clientId: d.clientId });
                    addLog('cmd', `Resync ${d.clientId}`);
                  }}
                  onIdentify={() => session.send({ type: 'identify', clientId: d.clientId })}
                  onForget={() => {
                    session.send({ type: 'forget', clientId: d.clientId });
                    history.current.delete(d.clientId);
                  }}
                />
              ))}
            </div>
          )}
          {tab === 'session' && <SessionPanel state={state} now={now} />}
          {tab === 'events' && <EventLog entries={log} />}
        </section>
      </div>

      <Timeline
        state={state}
        now={now}
        displays={list}
        disabled={!live}
        onSeek={(ms) => run({ action: 'seek', positionMs: ms }, `Seek to ${timecode(ms)}`)}
      />

      {flash && <div className={`toast toast-${flash.level}`}>{flash.text}</div>}
      {slowConnect && (
        <div className="wake-banner" role="status">
          <div className="spinner spinner-sm" />
          Waking up the realtime server. It runs on a free tier that sleeps when idle, so the first connection can take up to a minute.
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- pieces

function ConnectionPill({ connection }: { connection: string }) {
  const label =
    connection === 'open' ? 'Live' : connection === 'connecting' ? 'Connecting' : connection === 'reconnecting' ? 'Reconnecting' : 'Offline';
  const cls = connection === 'open' ? 'ok' : connection === 'closed' ? 'bad' : 'warn';
  return (
    <span className={`pill pill-${cls}`}>
      <span className="dot" /> {label}
    </span>
  );
}

function StatusBadge({ state, now }: { state: PlaybackState | null; now: number }) {
  if (!state) return <span className="badge">…</span>;
  if (isPendingStart(state, now)) return <span className="badge badge-warn">STARTING {Math.max(0, Math.ceil(state.anchorServerTime - now))} ms</span>;
  if (isEnded(state, now)) return <span className="badge">ENDED</span>;
  return state.status === 'playing' ? <span className="badge badge-live">PLAYING</span> : <span className="badge">PAUSED</span>;
}

function SummaryStat({ label, value, severity = 'none' }: { label: string; value: string; severity?: string }) {
  return (
    <div className={`summary-stat sev-${severity}`}>
      <span className="summary-label">{label}</span>
      <span className="summary-value">{value}</span>
    </div>
  );
}

function CopyLink() {
  const [copied, setCopied] = useState(false);
  return (
    <button
      className="btn"
      title="Copy a link that opens a new display"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(appUrl('/display'));
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        } catch {
          /* clipboard blocked; nothing to do */
        }
      }}
    >
      <Icon name="link" /> {copied ? 'Copied' : 'Display link'}
    </button>
  );
}

/** A muted local player locked to the same timeline: what the displays should be showing. */
function PreviewMonitor({ state, serverNow }: { state: PlaybackState | null; serverNow: () => number }) {
  const ref = useRef<HTMLVideoElement>(null);
  const player = useRef<SyncPlayer | null>(null);
  useEffect(() => {
    if (!ref.current) return;
    player.current = new SyncPlayer(ref.current, serverNow);
    return () => {
      player.current?.destroy();
      player.current = null;
    };
  }, [serverNow]);
  useEffect(() => {
    if (state) player.current?.setState(state);
  }, [state]);
  return (
    <div className="monitor">
      <video ref={ref} muted playsInline />
      {!state && <div className="monitor-empty">Connecting…</div>}
    </div>
  );
}

function SeekInput({ duration, disabled, onSeek }: { duration: number; disabled: boolean; onSeek: (ms: number) => void }) {
  const [value, setValue] = useState('');
  const [error, setError] = useState(false);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const ms = parseTime(value);
    if (ms == null || ms < 0 || ms > duration) {
      setError(true);
      return;
    }
    setError(false);
    onSeek(ms);
    setValue('');
  };
  return (
    <form className="seek-form" onSubmit={submit}>
      <input
        className={`seek-input ${error ? 'has-error' : ''}`}
        value={value}
        onChange={(e) => {
          setValue(e.target.value);
          setError(false);
        }}
        placeholder="Go to 0:30.5"
        aria-label="Seek to time (seconds, m:ss or m:ss.mmm)"
        disabled={disabled}
      />
      <button className="btn" disabled={disabled || !value}>
        Seek
      </button>
    </form>
  );
}

/** Accepts "30", "30.5", "1:05", "1:05.250", "0:01:05". */
export function parseTime(input: string): number | null {
  const s = input.trim();
  if (!/^\d+(:\d{1,2}){0,2}(\.\d+)?$/.test(s)) return null;
  const parts = s.split(':').map(Number);
  const seconds = parts.reduce((acc, p) => acc * 60 + p, 0);
  return Number.isFinite(seconds) ? Math.round(seconds * 1000) : null;
}

function DisplayCard({
  d,
  now,
  history,
  stateVersion,
  onResync,
  onIdentify,
  onForget,
}: {
  d: DisplayStatus;
  now: number;
  history: number[];
  stateVersion: number;
  onResync: () => void;
  onIdentify: () => void;
  onForget: () => void;
}) {
  const live: Liveness = liveness(d, now);
  const r = d.report;
  const sev = live === 'online' ? driftSeverity(d.driftMs) : 'none';
  const behindVersion = r != null && r.appliedVersion < stateVersion;
  return (
    <article className={`dcard live-${live}`}>
      <header className="dcard-head">
        <span className={`dot dot-${live}`} title={live} />
        <span className="dcard-id">{d.clientId}</span>
        <span className={`badge state-${r?.playerState ?? 'none'}`}>{live === 'offline' ? 'OFFLINE' : (r?.playerState ?? 'waiting').toUpperCase()}</span>
        {behindVersion && live === 'online' && <span className="badge badge-warn" title="Has not applied the latest command yet">SYNCING</span>}
        <span className="dcard-actions">
          <button className="ibtn" onClick={onResync} disabled={live !== 'online'} title="Force a hard resync">
            <Icon name="sync" />
          </button>
          <button className="ibtn" onClick={onIdentify} disabled={live !== 'online'} title="Flash this ID on the display">
            <Icon name="eye" />
          </button>
          {live === 'offline' && (
            <button className="ibtn" onClick={onForget} title="Remove from list">
              <Icon name="trash" />
            </button>
          )}
        </span>
      </header>
      <div className="dcard-body">
        <div className={`drift sev-${sev}`}>
          <span className="drift-value">{live === 'offline' ? '—' : signedMs(d.driftMs)}</span>
          <span className="drift-label">drift</span>
        </div>
        <Sparkline values={history} />
      </div>
      <dl className="dcard-grid">
        <dt>Position</dt>
        <dd className="mono">{timecode(r?.positionMs)}</dd>
        <dt>Rate</dt>
        <dd className="mono">{r ? `${r.playbackRate.toFixed(3)}×` : '—'}</dd>
        <dt>Corrections</dt>
        <dd className="mono">
          {r ? `${r.seekCount} seeks · ${(r.rateCorrectionMs / 1000).toFixed(1)} s rate` : '—'}
        </dd>
        <dt>Last fix</dt>
        <dd className="mono">
          {r?.lastCorrection ? `${r.lastCorrection.kind} @ ${signedMs(r.lastCorrection.driftMs)}, ${ago(now - r.lastCorrection.atServerTime)}` : '—'}
        </dd>
        <dt>Network</dt>
        <dd className="mono">
          {r?.rttMs != null ? `rtt ${Math.round(r.rttMs)} ms · clock ${signedMs(r.clockOffsetMs)}` : '—'}
        </dd>
        <dt>Client</dt>
        <dd>
          {browserName(d.userAgent)} · v{r?.appliedVersion ?? '—'}
          {r && !r.visible && <span className="badge badge-warn small">HIDDEN TAB</span>}
          {r && !r.muted && <span className="badge small">AUDIO</span>}
        </dd>
        <dt>Seen</dt>
        <dd>{live === 'offline' ? `offline ${ago(now - (d.disconnectedAt ?? d.lastSeen))}` : ago(now - d.lastSeen)}</dd>
      </dl>
      {r?.error && <p className="dcard-error">{r.error}</p>}
    </article>
  );
}

function SessionPanel({ state, now }: { state: PlaybackState | null; now: number }) {
  if (!state) return <div className="inspector-body muted">Waiting for state…</div>;
  const rows: [string, string][] = [
    ['Video', `${getVideo(state.videoId)?.title ?? state.videoId} (${state.videoId})`],
    ['Status', state.status],
    ['Anchor position', `${timecode(state.positionMs)} (${Math.round(state.positionMs)} ms)`],
    ['Anchor server time', new Date(state.anchorServerTime).toISOString().slice(11, 23)],
    ['Rate', `${state.rate}×`],
    ['Expected now', `${timecode(expectedPosition(state, now))} (${Math.round(expectedPosition(state, now))} ms)`],
    ['Version', String(state.version)],
    ['Epoch', state.epoch.slice(0, 8)],
    ['Last action', `${state.lastAction}${state.updatedBy ? ` by ${state.updatedBy}` : ''}`],
    ['Updated', ago(now - state.updatedAt)],
  ];
  return (
    <div className="inspector-body">
      <dl className="kv">
        {rows.map(([k, v]) => (
          <div key={k} className="kv-row">
            <dt>{k}</dt>
            <dd className="mono">{v}</dd>
          </div>
        ))}
      </dl>
      <div className="formula">
        <div className="formula-title">Expected position</div>
        <code>
          paused: position
          <br />
          playing: position + max(0, now − anchor) × rate
        </code>
        <p className="muted small">
          Clamped to [0, duration]. Play and seek-while-playing set the anchor {PLAY_LEAD_MS} ms ahead so every display starts on the
          same frame. Drift bands: &lt; {SYNC.DEADBAND_ENTER_MS} ms ignore · rate nudge up to ±{SYNC.MAX_RATE_DELTA * 100}% ·
          ≥ {SYNC.HARD_SEEK_MS} ms hard seek ({SYNC.SEEK_COOLDOWN_MS / 1000} s cooldown).
        </p>
      </div>
    </div>
  );
}

function EventLog({ entries }: { entries: LogEntry[] }) {
  if (entries.length === 0) return <div className="inspector-body muted">No events yet.</div>;
  return (
    <ol className="log inspector-body">
      {entries.map((e) => (
        <li key={e.id} className={`log-${e.level}`}>
          <time className="mono">{new Date(e.at).toISOString().slice(11, 23)}</time>
          <span>{e.text}</span>
        </li>
      ))}
    </ol>
  );
}

function Timeline({
  state,
  now,
  displays,
  disabled,
  onSeek,
}: {
  state: PlaybackState | null;
  now: number;
  displays: DisplayStatus[];
  disabled: boolean;
  onSeek: (ms: number) => void;
}) {
  const laneRef = useRef<HTMLDivElement>(null);
  const [scrub, setScrub] = useState<number | null>(null);
  const duration = state ? durationOf(state) : 0;
  const expected = state ? expectedPosition(state, now) : 0;
  const pct = (ms: number) => (duration > 0 ? `${Math.min(100, Math.max(0, (ms / duration) * 100))}%` : '0%');

  const msAt = (clientX: number) => {
    const rect = laneRef.current?.getBoundingClientRect();
    if (!rect || duration <= 0) return 0;
    return Math.round(Math.min(1, Math.max(0, (clientX - rect.left) / rect.width)) * duration);
  };

  const ticks = useMemo(() => {
    if (!duration) return [];
    const step = duration > 120_000 ? 30_000 : duration > 50_000 ? 10_000 : 5_000;
    const out: number[] = [];
    // Skip a label that would sit on the right edge and be clipped.
    for (let t = 0; t <= duration - step / 2; t += step) out.push(t);
    return out;
  }, [duration]);

  return (
    <section className="panel timeline" aria-label="Timeline">
      <div className="timeline-grid">
        <div className="track-head ruler-head">
          <span className="muted small">TIMELINE</span>
        </div>
        <div
          className={`ruler ${disabled ? 'is-disabled' : ''}`}
          ref={laneRef}
          onPointerDown={(e) => {
            if (disabled || !state) return;
            e.currentTarget.setPointerCapture(e.pointerId);
            setScrub(msAt(e.clientX));
          }}
          onPointerMove={(e) => {
            if (scrub != null) setScrub(msAt(e.clientX));
          }}
          onPointerUp={(e) => {
            if (scrub == null) return;
            const ms = msAt(e.clientX);
            setScrub(null);
            onSeek(ms);
          }}
          onPointerCancel={() => setScrub(null)}
          title="Click or drag to seek"
        >
          {ticks.map((t) => (
            <span key={t} className="tick" style={{ left: pct(t) }}>
              <span className="tick-label">{shortTime(t)}</span>
            </span>
          ))}
          <span className="playhead-cap" style={{ left: pct(expected) }} />
          {scrub != null && (
            <span className="scrub-ghost" style={{ left: pct(scrub) }}>
              <span className="scrub-label">{timecode(scrub)}</span>
            </span>
          )}
        </div>

        <div className="track-head">
          <span className="track-name">V1</span>
          <span className="muted small">Program</span>
        </div>
        <div className="lane">
          <div className="clip-bar" style={{ width: '100%' }}>
            <span>{state ? getVideo(state.videoId)?.title : ''}</span>
          </div>
          <span className="lane-progress" style={{ width: pct(expected) }} />
          <span className="lane-playhead" style={{ left: pct(expected) }} />
        </div>

        {displays.map((d) => {
          const live = liveness(d, now);
          const r = d.report;
          // Extrapolate the last report so markers glide instead of jumping once a second.
          const pos =
            r && live === 'online' && r.playerState === 'playing'
              ? Math.min(r.positionMs + Math.max(0, now - r.sampledAt) * r.playbackRate, duration)
              : r?.positionMs;
          const sev = live === 'online' ? driftSeverity(d.driftMs) : 'none';
          return (
            <div className="track-row" key={d.clientId}>
              <div className="track-head">
                <span className={`dot dot-${live}`} />
                <span className="track-name">{d.clientId}</span>
                <span className={`chip sev-${sev}`}>{live === 'offline' ? 'off' : signedMs(d.driftMs)}</span>
              </div>
              <div className={`lane lane-display live-${live}`}>
                {pos != null && state && r?.videoId === state.videoId && (
                  <span className={`marker sev-${sev}`} style={{ left: pct(pos) }} />
                )}
                <span className="lane-playhead" style={{ left: pct(expected) }} />
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
