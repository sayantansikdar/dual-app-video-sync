import {
  durationOf,
  expectedPosition,
  isPendingStart,
  stateVideo,
  type PlaybackState,
} from '../../shared/playback.js';
import type { CorrectionKind, DisplayReport, PlayerState } from '../../shared/protocol.js';
import { decide, median, SYNC, updateSeekLatency, updateStartLatency } from '../../shared/sync.js';
import { createTicker, type Ticker } from './ticker.js';
import { mediaUrl } from './media.js';

const TICK_MS = 250;
/** A seek within this long after a command counts as obeying it (a cue). */
const CUE_WINDOW_MS = 3000;
const DRIFT_WINDOW = 3;

export interface SyncEvent {
  kind: 'seek' | 'cue' | 'rate' | 'resync' | 'load' | 'blocked' | 'error';
  driftMs: number | null;
  detail: string;
}

export interface Diagnostics {
  playerState: PlayerState;
  positionMs: number;
  expectedMs: number | null;
  driftMs: number | null;
  playbackRate: number;
  appliedVersion: number;
  seekCount: number;
  rateCorrectionMs: number;
  seekLatencyMs: number;
  startLatencyMs: number;
  lastCorrection: DisplayReport['lastCorrection'];
  pendingStartInMs: number | null;
}

/**
 * Keeps one <video> element locked to the authoritative timeline.
 *
 * Every tick it computes expected = f(state, serverNow) locally, so it needs
 * no message from the server to keep playing in sync, and keeps working
 * through brief disconnects. Corrections follow the policy in shared/sync.ts.
 */
export class SyncPlayer {
  private state: PlaybackState | null = null;
  private loadedVideoId: string | null = null;
  private ticker: Ticker;
  private startTimer: number | null = null;

  private appliedVersion = -1;
  private driftWindow: number[] = [];
  private correcting = false;
  private lastSeekAt = 0;
  private seekLatencyMs: number = SYNC.INITIAL_SEEK_LATENCY_MS;
  /** Set after a corrective seek while playing; used to learn seek latency. */
  private seekProbe: { at: number } | null = null;
  /**
   * When the last command arrived (server time). The first seek shortly after
   * a command is a cue, i.e. obeying the command (go to 0:21, pause on this
   * frame), not a drift correction, so it is not counted or reported as one.
   */
  private commandAt = 0;
  private cueUsed = true;
  private startLatencyMs: number = SYNC.INITIAL_START_LATENCY_MS;
  /** Set when play() is called ahead of a start anchor; used to learn start latency. */
  private startProbe: { anchor: number } | null = null;
  private blocked = false;
  private lastError: string | null = null;

  private seekCount = 0;
  private rateCorrectionMs = 0;
  private lastCorrection: DisplayReport['lastCorrection'] = null;
  private lastDrift: number | null = null;
  private lastExpected: number | null = null;

  constructor(
    private readonly video: HTMLVideoElement,
    private readonly serverNow: () => number,
    private readonly onEvent: (e: SyncEvent) => void = () => {},
    private readonly onChange: () => void = () => {},
  ) {
    video.muted = true; // muted autoplay is allowed everywhere without a gesture
    video.playsInline = true;
    video.preload = 'auto';
    for (const ev of MEDIA_EVENTS) video.addEventListener(ev, this.onMediaEvent);
    this.ticker = createTicker(TICK_MS, () => this.tick());
  }

  destroy() {
    this.ticker.stop();
    if (this.startTimer) clearTimeout(this.startTimer);
    for (const ev of MEDIA_EVENTS) this.video.removeEventListener(ev, this.onMediaEvent);
    this.video.pause();
    this.video.removeAttribute('src');
    this.video.load();
  }

  setState(next: PlaybackState) {
    const versionChanged = !this.state || next.version !== this.state.version || next.epoch !== this.state.epoch;
    this.state = next;
    if (versionChanged) {
      this.commandAt = this.serverNow();
      this.cueUsed = false;
      // A deliberate command: the old drift history is meaningless and the
      // seek cooldown must not delay obeying it.
      this.lastSeekAt = 0;
      this.driftWindow = [];
      this.correcting = false;
      this.seekProbe = null;
      this.startProbe = null;
    }
    this.tick();
  }

  /** Controller asked for a hard resync, or the tab became visible again. */
  forceResync(reason: string) {
    if (!this.state || this.video.readyState < HTMLMediaElement.HAVE_METADATA) return;
    const now = this.serverNow();
    const playing = this.shouldPlay(this.state, now);
    const expected = this.expectedNow(this.state, now);
    const target = playing ? Math.min(expected + this.seekLatencyMs, durationOf(this.state)) : expected;
    this.seekTo(target, playing, `${reason}: seek to ${fmt(target)}`, 'resync');
  }

  /** Must be called from a user gesture when autoplay was blocked. */
  async userStart() {
    this.blocked = false;
    try {
      await this.video.play();
    } catch {
      /* tick() will report blocked again if it still fails */
    }
    this.tick();
  }

  report(): DisplayReport {
    const d = this.diagnostics();
    return {
      videoId: this.loadedVideoId,
      appliedVersion: this.appliedVersion,
      playerState: d.playerState,
      positionMs: Math.round(d.positionMs),
      sampledAt: Math.round(this.serverNow()),
      playbackRate: d.playbackRate,
      localDriftMs: d.driftMs == null ? null : Math.round(d.driftMs),
      seekCount: this.seekCount,
      rateCorrectionMs: this.rateCorrectionMs,
      lastCorrection: this.lastCorrection,
      clockOffsetMs: 0, // filled in by the caller, which owns the clock
      rttMs: null,
      muted: this.video.muted,
      visible: document.visibilityState === 'visible',
      // Matches the server's schema (strings capped at 200 characters).
      error: this.lastError ? this.lastError.slice(0, 200) : null,
    };
  }

  diagnostics(): Diagnostics {
    const now = this.serverNow();
    const s = this.state;
    return {
      playerState: this.playerState(),
      positionMs: this.video.currentTime * 1000,
      expectedMs: this.lastExpected,
      driftMs: this.lastDrift,
      playbackRate: this.video.playbackRate,
      appliedVersion: this.appliedVersion,
      seekCount: this.seekCount,
      rateCorrectionMs: this.rateCorrectionMs,
      seekLatencyMs: this.seekLatencyMs,
      startLatencyMs: this.startLatencyMs,
      lastCorrection: this.lastCorrection,
      pendingStartInMs: s && isPendingStart(s, now) ? s.anchorServerTime - now : null,
    };
  }

  get isBlocked() {
    return this.blocked;
  }

  // ------------------------------------------------------------------ core

  private tick = () => {
    const state = this.state;
    const video = this.video;
    if (!state) return;

    if (this.loadedVideoId !== state.videoId) {
      this.load(state);
      return;
    }
    if (video.error) {
      this.lastError = video.error.message || `media error ${video.error.code}`;
      return;
    }
    if (video.readyState < HTMLMediaElement.HAVE_METADATA) return;

    const now = this.serverNow();
    const expected = this.expectedNow(state, now);
    const playing = this.shouldPlay(state, now);
    this.lastExpected = expected;
    this.appliedVersion = state.version;
    this.schedulePendingStart(state, now);

    if (video.seeking) return; // currentTime is the target, not the truth, until 'seeked'

    const actual = video.currentTime * 1000;
    const rawDrift = actual - expected;

    if (this.inPreRoll(state, now, actual)) {
      // Just before the start anchor, cued on the right frame: start the media
      // clock early by the learned start latency so it is running at the anchor.
      if (video.paused) {
        this.startProbe = { anchor: state.anchorServerTime };
        this.play();
      }
      this.lastDrift = rawDrift;
      this.onChange();
      return;
    }

    if (!playing) {
      if (!video.paused) video.pause();
      this.setRate(1);
      this.correcting = false;
      this.lastDrift = rawDrift;
      const d = decide({ ...this.decisionBase(state, now, expected), driftMs: rawDrift, playing: false });
      if (d.kind === 'seek') this.seekTo(d.targetMs, false, `cue to ${fmt(d.targetMs)}`);
      this.onChange();
      return;
    }

    if (video.ended && durationOf(state) - expected < SYNC.HARD_SEEK_MS) {
      // Reached the end a moment before the timeline did: just wait for it.
      this.lastDrift = rawDrift;
      this.onChange();
      return;
    }

    if (video.paused || video.ended) {
      // Starting (or restarting after ended/blocked). Jump first if far off,
      // then let the rate controller absorb the small remainder.
      if (Math.abs(rawDrift) >= SYNC.HARD_SEEK_MS || video.ended) {
        const target = Math.min(expected + this.seekLatencyMs, durationOf(state));
        this.seekTo(target, true, `start at ${fmt(target)}`);
      }
      this.play();
      this.lastDrift = rawDrift;
      this.onChange();
      return;
    }

    if (video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA) {
      // Buffering: the timeline moves on without us. Measure once data is back.
      this.lastDrift = rawDrift;
      this.onChange();
      return;
    }

    if (this.startProbe && now - this.startProbe.anchor >= 300) {
      // How late did the pre-rolled start land? Positive raw drift = early.
      this.startLatencyMs = updateStartLatency(this.startLatencyMs, -rawDrift);
      this.startProbe = null;
    }

    if (this.seekProbe && now - this.seekProbe.at > 400) {
      // First stable sample after a corrective seek: how far behind did we land?
      this.seekLatencyMs = updateSeekLatency(this.seekLatencyMs, -rawDrift);
      this.seekProbe = null;
    }

    this.driftWindow.push(rawDrift);
    if (this.driftWindow.length > DRIFT_WINDOW) this.driftWindow.shift();
    const drift = median(this.driftWindow);
    this.lastDrift = drift;

    const decision = decide({ ...this.decisionBase(state, now, expected), driftMs: drift, playing: true });
    if (decision.kind === 'seek') {
      this.seekTo(decision.targetMs, true, `drift ${fmtMs(drift)} > ${SYNC.HARD_SEEK_MS} ms, seek`);
    } else if (decision.kind === 'rate') {
      if (!this.correcting) {
        this.markCorrection('rate', drift);
        this.onEvent({ kind: 'rate', driftMs: drift, detail: `drift ${fmtMs(drift)}, rate ${decision.rate}` });
      }
      this.correcting = true;
      this.rateCorrectionMs += TICK_MS;
      this.setRate(decision.rate);
    } else {
      this.correcting = false;
      this.setRate(1);
    }
    this.onChange();
  };

  private decisionBase(state: PlaybackState, now: number, expected: number) {
    return {
      expectedMs: expected,
      correcting: this.correcting,
      now,
      lastSeekAt: this.lastSeekAt,
      seekLatencyMs: this.seekLatencyMs,
      durationMs: durationOf(state),
    };
  }

  /** Playing and past the start anchor and not past the end. */
  private shouldPlay(state: PlaybackState, now: number) {
    if (state.status !== 'playing' || isPendingStart(state, now)) return false;
    return expectedPosition(state, now) < durationOf(state);
  }

  private expectedNow(state: PlaybackState, now: number) {
    return expectedPosition(state, now);
  }

  /**
   * True from (anchor - startLatency) until the anchor, provided the Display is
   * cued on the start frame. Once pre-roll has begun for an anchor it stays on.
   */
  private inPreRoll(state: PlaybackState, now: number, actualMs: number): boolean {
    if (!isPendingStart(state, now)) return false;
    if (this.startProbe?.anchor === state.anchorServerTime) return true;
    return (
      state.anchorServerTime - now <= this.startLatencyMs &&
      Math.abs(actualMs - state.positionMs) <= SYNC.PAUSED_TOLERANCE_MS
    );
  }

  /** Wake exactly when pre-roll should begin instead of up to one tick late. */
  private schedulePendingStart(state: PlaybackState, now: number) {
    if (this.startTimer) {
      clearTimeout(this.startTimer);
      this.startTimer = null;
    }
    if (isPendingStart(state, now)) {
      const wakeIn = state.anchorServerTime - this.startLatencyMs - now;
      this.startTimer = window.setTimeout(() => {
        this.startTimer = null;
        this.tick();
      }, Math.max(0, wakeIn > 0 ? wakeIn : state.anchorServerTime - now));
    }
  }

  private seekTo(targetMs: number, whilePlaying: boolean, detail: string, kind: 'seek' | 'resync' = 'seek') {
    const driftBefore = this.lastDrift;
    const now = this.serverNow();
    const isCue = kind === 'seek' && !this.cueUsed && now - this.commandAt < CUE_WINDOW_MS;
    this.video.currentTime = Math.max(0, targetMs) / 1000;
    this.lastSeekAt = now;
    this.driftWindow = [];
    this.correcting = false;
    this.setRate(1);
    this.seekProbe = whilePlaying ? { at: now } : null;
    if (isCue) {
      this.cueUsed = true;
      this.onEvent({ kind: 'cue', driftMs: null, detail: `cue to ${fmt(targetMs)}` });
      return;
    }
    this.seekCount++;
    this.markCorrection('seek', driftBefore ?? 0);
    this.onEvent({ kind, driftMs: driftBefore, detail });
  }

  private play() {
    if (this.blocked) return;
    this.video.play().then(
      () => {
        this.lastError = null;
      },
      (err: DOMException) => {
        if (err?.name === 'NotAllowedError') {
          this.blocked = true;
          this.onEvent({ kind: 'blocked', driftMs: null, detail: 'autoplay blocked, waiting for a click' });
          this.onChange();
        }
        // AbortError: a pause()/load() interrupted play(); the next tick retries.
      },
    );
  }

  private load(state: PlaybackState) {
    const info = stateVideo(state);
    this.loadedVideoId = state.videoId;
    this.lastError = null;
    this.driftWindow = [];
    this.lastDrift = null;
    this.correcting = false;
    if (!info) {
      this.lastError = `unknown video ${state.videoId}`;
      return;
    }
    this.video.pause();
    this.video.src = mediaUrl(info);
    this.video.playbackRate = 1;
    this.video.load();
    this.onEvent({ kind: 'load', driftMs: null, detail: `loading ${info.title}` });
    this.onChange();
  }

  private setRate(rate: number) {
    if (this.video.playbackRate !== rate) this.video.playbackRate = rate;
  }

  private markCorrection(kind: CorrectionKind, driftMs: number) {
    this.lastCorrection = { kind, atServerTime: Math.round(this.serverNow()), driftMs: Math.round(driftMs) };
  }

  private playerState(): PlayerState {
    const v = this.video;
    if (v.error || this.lastError) return 'error';
    if (this.blocked) return 'blocked';
    if (!this.state || this.loadedVideoId !== this.state.videoId) return 'loading';
    if (v.readyState < HTMLMediaElement.HAVE_FUTURE_DATA || v.seeking) {
      // A paused element at the right frame only needs HAVE_CURRENT_DATA.
      if (v.paused && !v.seeking && v.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) return 'paused';
      return 'loading';
    }
    if (v.ended) return 'ended';
    return v.paused ? 'paused' : 'playing';
  }

  private onMediaEvent = (e: Event) => {
    if (e.type === 'error') {
      const err = this.video.error;
      this.lastError = err ? err.message || `media error ${err.code}` : 'media error';
      this.onEvent({ kind: 'error', driftMs: null, detail: this.lastError });
    }
    // React to the element immediately instead of waiting for the next tick.
    this.tick();
  };
}

const MEDIA_EVENTS = ['loadedmetadata', 'canplay', 'seeked', 'playing', 'pause', 'waiting', 'ended', 'error'] as const;

function fmt(ms: number) {
  return `${(ms / 1000).toFixed(2)} s`;
}

function fmtMs(ms: number) {
  return `${ms > 0 ? '+' : ''}${Math.round(ms)} ms`;
}
