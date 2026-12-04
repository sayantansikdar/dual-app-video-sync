# SyncDeck: Dual-App Video Sync

One **Controller** drives video playback on any number of **Displays** (tabs, windows or devices). A server-side coordination layer holds the authoritative playback state; every Display measures how far it is from where it *should* be and corrects itself, and the Controller shows that drift per Display in milliseconds.

- **Live:** https://sayantansikdar.github.io/dual-app-video-sync/ (`/controller`, `/display`)
- **Hosting:** the frontend is static on GitHub Pages (built by `.github/workflows/pages.yml`); the realtime server is one Node process on Render (`render.yaml`). The first visit after the server has been idle can take up to a minute while Render's free tier wakes it; the UI says so while it waits.
- **Stack:** TypeScript end to end. React + Vite SPA and a `ws` WebSocket server. State lives in server memory, with an optional Redis store for running several server instances.

![Controller](docs/controller.png)

Uploading your own video: it appears in the Media Pool for every Controller and plays in sync on every Display.

![Upload](docs/upload.png)

## Quick start

```bash
npm install
npm run dev          # Vite on :5173, realtime server on :8787 (in-memory store)
```

Open http://localhost:5173, click **Open controller**, then **Open display** two or more times (or open `http://localhost:5173/display` anywhere). Put two Displays side by side: the clips carry a burned-in timecode, a sweeping bar and a beep every second, so sync can be judged by eye and ear, not just by the numbers.

```bash
npm test             # 76 unit + integration tests (vitest)
npm run typecheck
npm run build && npm start   # production build + realtime server in one Node process on :3000
REDIS_URL=redis://... npm start   # same, with state in Redis (for several instances)
```

Controller shortcuts: `Space` play/pause, `←/→` ±5 s, `J/L` ±1 s, `Home` restart. Display: `H` HUD, `F` fullscreen, `M` mute.

## Architecture

```
 Controller (React)                         Display (React)  × N
 ├─ commands: load/play/pause/seek/restart  ├─ SyncPlayer: drift loop @ 4 Hz (Worker ticker)
 ├─ drift table, timeline tracks, log       ├─ reports @ 1 Hz + on events
 └─ program monitor (a local SyncPlayer)    └─ HUD: id, connection, position, drift
            │  WebSocket /api/ws (JSON)              │
            ▼                                        ▼
   ┌──────────────────────── Hub (server/hub.ts) ─────────────────────────┐
   │ per-connection ordered queue · CAS command loop · drift computation  │
   │ heartbeat · duplicate-ID takeover · clock pings answered inline      │
   └───────────────┬───────────────────────────────────────┬──────────────┘
                   │ Store interface                       │ bus (pub/sub)
          MemoryStore (local)                   RedisStore (production)
                                     state hash (version CAS via Lua) · display hashes · channel
```

**Why this shape.** GitHub Pages can only serve static files, so the coordination layer runs as a separate long-lived Node process, and the frontend is built with that server's URL (`VITE_WS_URL`). One process is the simplest correct design: its memory *is* the authoritative state, and there is nothing to keep consistent.

The Hub is still written so it does not depend on being alone. The source of truth is a `Store`, every state change is a compare-and-set on a version number, and every event goes through a pub/sub bus that **all** instances (including the sender) consume, so there is exactly one delivery path. With the in-memory store that bus is an in-process emitter. Setting `REDIS_URL` swaps in `RedisStore` (Lua compare-and-set and Redis pub/sub), and several server instances behind a load balancer then share one session. `tests/hub.test.ts` runs two Hubs against one store, with the Controller on one and the Displays on the other, to prove that path.

A single Next.js app would also have worked, but static hosting rules out its server side anyway, and a plain Vite SPA plus one Node server keeps the realtime path explicit and identical between local and deployed.

A single Next.js app would also have worked, but Next has no first-class WebSocket upgrade API; a plain Vite SPA plus one Node function keeps the realtime path explicit and identical between local and deployed.

## The authoritative state

```ts
interface PlaybackState {
  videoId: string;
  video: VideoInfo;          // embedded: duration + source, so uploads need no client-side catalog
  status: 'playing' | 'paused';
  positionMs: number;        // position at the anchor
  anchorServerTime: number;  // server epoch ms at which positionMs holds
  rate: number;              // always 1 today; kept explicit so the formula is complete
  version: number;           // +1 per accepted command
  epoch: string;             // identifies one lifetime of the stored state
  updatedAt, lastAction, updatedBy
}
```

The state does not tick. It is an **anchor**: "at server time `anchorServerTime` the video is at `positionMs`". Anyone with this object and a synchronised clock can compute the expected position at any instant:

```
paused:   expected = positionMs
playing:  expected = positionMs + max(0, serverNow − anchorServerTime) × rate
          clamped to [0, duration]
```

So the expected position keeps advancing while playing and stays fixed while paused without the server sending anything. Displays keep playing correctly through short disconnects, and a 1 Hz status channel is enough.

Commands are pure transitions (`shared/playback.ts → applyCommand`):

| Command | Result |
|---|---|
| `load(videoId)` | new clip, paused at 0 (cue it, let Displays buffer, then play) |
| `play` | `playing`, anchor = now + **350 ms** (start lead); Play on an ended clip restarts it |
| `pause` | `paused` at the expected position at that instant |
| `seek(ms)` | clamped to the clip; keeps play/pause; if playing, anchor = now + 350 ms |
| `restart` | position 0, `playing`, anchor = now + 350 ms |

**The start lead.** Starting playback "when the message arrives" means each Display starts at a different moment (different latency) and then spends seconds catching up. Instead the start is scheduled 350 ms in the future: the message reaches everyone first, each Display seeks to the exact start frame and waits paused, and all of them start at the same server instant. Before the anchor, expected = `positionMs`.

**Ordering and concurrency.** The server applies a command as read → `applyCommand` → compare-and-set on `version` (a Lua script in Redis), retrying on conflict, so concurrent commands from several Controllers on several instances are serialised and every accepted command gets a unique version (tested with 10 concurrent seeks across two instances). Messages on the bus can arrive out of order across instances, so every receiver (server caches and clients) only accepts a state with a higher version. If the store is ever wiped, versions restart at 0 under a new `epoch`, which clients accept instead of ignoring it as "old".

## Clock synchronisation

Expected position is defined in **server time**, so each client estimates its offset to the server clock NTP-style: it sends `t0`, the server answers immediately with `serverTime`, the client receives at `t1`, and `offset = serverTime − (t0 + t1)/2`, with error bounded by RTT/2. A burst of 5 pings on connect and one every 3 s after; the estimate uses the minimum-RTT sample of the last 8 (least queueing, tightest bound). Pings are answered outside the per-connection message queue so storage latency cannot skew them. After a reconnect the old samples are discarded, but only once a new one exists (an empty window would mean offset 0 and every Display would jump).

Across server instances this relies on the instances' own clocks agreeing, which they do to within a few ms with NTP; see trade-offs.

## Drift measurement

```
drift = actualPosition − expectedPosition(state, sampledAt)     (positive = ahead)
```

- **On the Display**, every 250 ms, from `video.currentTime` and `serverNow()`. A median of the last 3 samples feeds the controller, which removes single-sample `currentTime` jitter.
- **On the server**, from each report: the Display sends its position together with the *server-time instant it sampled it* (`sampledAt`), and the server evaluates the authoritative state at that instant. Network latency between sampling and arrival therefore does not show up as drift. This server-computed value is what the Controller shows.

## Correction strategy

Implemented in `shared/sync.ts` (pure, unit-tested) and applied by `src/lib/syncPlayer.ts`:

| \|drift\| | Action | Why |
|---|---|---|
| < 40 ms (exit at 15 ms) | nothing | ~1 frame at 30 fps, roughly where AV offset becomes perceptible. The lower exit threshold is hysteresis, so the controller doesn't flap at the boundary. |
| 40–750 ms | playback rate `1 − drift × 0.5/s`, capped at ±8 % | Proportional control: drift decays exponentially with a 2 s time constant. Invisible, and inaudible because browsers preserve pitch at these rates. Never stalls decoding the way a seek does. |
| ≥ 750 ms | hard seek to `expected + seekLatency`, then 2.5 s cooldown | At the 8 % cap, 750 ms would take ~10 s to absorb; one jump is better. The cooldown avoids the classic seek storm (measuring before the seek settled, seeking again). Commands bypass the cooldown. |
| paused / cued | seek to the exact position if off by > 10 ms | Seeking while paused is cheap, and every screen should show the same frame. |

Two learned latencies make the jumps land well instead of relying on the rate controller to clean up:

- **Seek latency.** A seek while playing takes time to buffer, so the Display seeks to where the timeline *will be*. After each corrective seek it measures how far off it landed and updates an EWMA (bounded to 0–1500 ms).
- **Start latency (pre-roll).** `play()` takes ~30–50 ms to get the media clock running. The Display calls `play()` that much *before* the start anchor and learns the value from each start. Measured locally this moved post-start drift from about −50 ms to within ±25 ms immediately, instead of being absorbed by rate correction over ~3 s.

Measured locally (two Chrome Displays, sync-pattern clip): steady-state drift ±5–15 ms, Display-to-Display spread 1–3 ms; an injected +3 s jump is fixed by one seek plus ~1 s of rate correction; an injected −300 ms offset converges in ~6 s at 1.08×.

## Imperfect networks

- **Reconnects are routine:** hosts restart and proxies drop idle connections, and the free server sleeps when unused. The client reconnects with exponential backoff (250 ms → 5 s, ±30 % jitter), retries immediately on `online` and on tab-visible, and re-sends `hello`. The Display keeps playing from the last known state and clock offset the whole time and shows a "Reconnecting" banner. The server always sends the current state in `welcome`.
- **Half-open sockets** (sleep, NAT timeout, instance gone): the client treats a ping unanswered for 10 s as dead. This is deliberately measured from the unanswered ping rather than from the last message, because background tabs may run timers only once a minute and would otherwise kill healthy sockets. The server pings every 10 s and terminates silent sockets.
- **Disconnect vs reconnect races:** a Display record stores its current `connId`; the close of an old socket marks it offline only if it is still the current connection (atomic in Redis). Controllers merge updates by connection age and recency (`src/lib/mergeDisplay.ts`), and treat a connected Display silent for > 4 s as *stale*.
- **Lost pub/sub messages:** each instance re-reads the state every 5 s and on every new connection; Display records are re-persisted every 3 s.
- **Duplicate IDs** (e.g. "Duplicate tab" copies sessionStorage): the newest connection wins, and the old tab gets close code 4001 and an overlay offering *Take over* or *Open as a new display*.
- **Throttled tabs:** the Display's correction and report loops run on a dedicated Worker timer, which is not subject to the page's background throttling. The report also carries `visible`, and the Controller flags hidden tabs.
- **Autoplay:** Displays start muted, which every browser allows. If `play()` is still rejected, the Display shows "click to start" and reports `blocked`.
- **Validation:** client IDs are `[A-Za-z0-9_-]{1,40}`, messages are capped at 16 KB, roles are enforced (Displays cannot send commands), malformed reports are dropped, and a report whose `sampledAt` is more than 5 s from server time falls back to arrival time.

## Uploading your own videos

The Controller's Media Pool has an **Upload** button (drag and drop works too). The pipeline:

1. **Check in the browser first.** The file is opened in an off-screen `<video>`. If this browser cannot decode it, it is refused before a single byte is uploaded, because it would fail on the Displays too. The same step reads the duration and captures a thumbnail.
2. **Stream to the realtime server** (`POST /api/videos`, raw body, title and duration in the query string). `XMLHttpRequest` is used for upload progress, and the upload can be cancelled. The server streams to disk (never into memory), enforces 200 MB, checks the container signature (MP4/MOV `ftyp`, WebM EBML, Ogg `OggS`) so a renamed non-video is refused, and only then publishes it.
3. **Catalog fan-out.** The server publishes a `catalog` event and every Controller's Media Pool updates.
4. **Play it like any clip.** `load` embeds the upload's `VideoInfo` in the authoritative state, so Displays get the source URL and the duration (needed to clamp the timeline) from the state itself. They stream it from `GET /api/media/:file` with HTTP range support, so seeking and drift correction behave exactly as with the built-in clips.

Guard rails: at most 12 uploads / 1 GB are kept (the oldest one *not on air* is evicted first), the clip on air cannot be removed, titles are sanitised, uploads honour `ALLOWED_ORIGINS`, and seeks that merely obey a command are logged as *cues*, not counted as drift corrections.

## Protocol

JSON over one WebSocket at `/api/ws` (`shared/protocol.ts`):

| Client → server | Server → client |
|---|---|
| `hello {role, clientId}` | `welcome {state, displays, storeMode, connId}` |
| `ping {t0}` | `pong {t0, serverTime}` |
| `command {commandId, command}` (controller) | `ack {commandId, ok, version \| error}` |
| `report {…}` (display, 1 Hz + events) | `state {state}` (broadcast) |
| `resync / identify / forget {clientId}` (controller) | `display {status}`, `display-removed` (to controllers) |
| | `resync`, `identify` (to one display) |
| | `catalog {videos}` (to controllers, after uploads change) |

HTTP: `GET /api/videos` (catalog), `POST /api/videos?title=&durationMs=` (upload), `POST /api/videos/:id/poster`, `DELETE /api/videos/:id`, `GET /api/media/:file` (range-capable). `GET /api/state` returns the authoritative state and all known Displays as JSON, and `GET /api/health` reports which store is active (both CORS-open, read-only). Browser WebSocket origins can be restricted with `ALLOWED_ORIGINS`.

## Project layout

```
shared/     playback model, protocol, correction policy, clock sync, video catalog (used by both sides)
server/     hub (connection + command logic), stores (memory, Redis), media library (uploads), http/ws glue, local server
render.yaml Render blueprint for the realtime server; .github/workflows/pages.yml builds the frontend for Pages
src/        React app: pages/Controller, pages/Display, lib/syncPlayer, lib/realtime, lib/useSession
tests/      playback, policy, clock, two-instance WebSocket, upload pipeline and security tests
scripts/    make-videos.sh: generates the timecoded test clips with ffmpeg
```

## Security

There are no accounts, so there are no passwords, sessions or cookies to protect (see trade-offs). What exists is hardened:

- **Strict input schemas** (`shared/validate.ts`). Every WebSocket message must have exactly the allowed keys with the right types, formats, lengths and ranges, or it is rejected whole; the server only handles objects the parser built, so extra fields (`isAdmin`, `__proto__`) never get through. Upload metadata is held to the same standard: a title with control characters or a malformed duration gets a 400 rather than being cleaned up.
- **Rate limits per endpoint type** (`server/rateLimit.ts`), all configurable as `N/seconds` in the environment (`.env.example`):

  | Limit | Default | Scope |
  |---|---|---|
  | `RATE_UPLOAD` | 8 / 10 min | per IP, strictest (large bodies) |
  | `RATE_MUTATE` | 60 / min | per IP: posters, deletes |
  | `RATE_READ` | 120 / min | per IP: `/api/state`, `/api/videos`, `/api/health` |
  | `RATE_MEDIA` | 1200 / min | per IP: range requests from playing videos |
  | `RATE_WS_CONNECT` | 40 / min | per IP: socket (re)connects |
  | `RATE_WS_MESSAGE` | 60 / 10 s | per socket; a socket that keeps flooding is closed (1008) |
  | `RATE_WS_COMMAND` | 40 / 10 s | per controller; refused commands get an explanatory ack |

  HTTP limits answer `429` with `Retry-After`. Repeat offenders get an exponentially growing block (1 s, 2 s, 4 s … capped at 5 min, reset after 10 quiet minutes) instead of a hard lockout: the block grows only with each *new* violation, and retries during a block never extend it. That matters for WebSockets, where a browser cannot see the 429 and simply retries on its own backoff; if retries extended the block, a whole office behind one IP could be locked out for good. The client IP comes from the socket unless `CLIENT_IP_HEADER` names a header a trusted edge overwrites (on Render: `cf-connecting-ip`), so it cannot be spoofed with `X-Forwarded-For`.
- **Uploads**: type allowlist, 200 MB cap enforced while streaming, container signature check (content, not extension), random server-generated file names (the user's file name is never used on disk), storage outside any web root, strict file-name pattern on the serving route (no path traversal), and every media response carries `nosniff` and a sandboxing CSP so even a crafted file opened directly cannot run script.
- **Headers**: API and media responses send `X-Content-Type-Options`, `Strict-Transport-Security`, `Referrer-Policy`, `X-Frame-Options` and `Content-Security-Policy: default-src 'none'; sandbox`. The frontend ships a CSP `<meta>` (GitHub Pages cannot send headers) allowing only itself and the realtime server; both hosts force HTTPS.
- **Errors**: clients only ever see short generic messages; full errors go to the server log. Media streams that fail mid-response abort that response instead of crashing the process.
- **Data minimisation**: the server keeps a browser family ("Chrome"), not the user agent, and internal connection IDs are stripped from the public `/api/state`.
- **Secrets and dependencies**: no secrets in the tree, the git history or the built bundle (the only build-time value is the public WebSocket URL); `npm audit` reports 0 vulnerabilities.

## Trade-offs and limitations

- **Free hosting sleeps.** Render's free instance stops after ~15 idle minutes; the next connection waits for it to boot. A paid instance (or any always-on host) removes this, and no code changes are needed.
- **Single session.** One global session; rooms would be a `sessionId` prefix on every key and channel.
- **No authentication.** Anyone with the URL can control playback. A shared secret on `hello` for the controller role would be the first step.
- **Last writer wins** between concurrent Controllers. Commands are serialised and versioned, but a Controller does not say "seek relative to the version I saw".
- **Server clocks.** Instances use their own NTP-synced clocks, which agree to a few ms. Tighter needs would require a single time authority.
- **Clip end.** Playback stops at the end of a clip (no loop or playlist).
- **Browser limits.** `currentTime` precision is reduced in some privacy modes (e.g. Firefox `resistFingerprinting`), and Safari on iOS may refuse to change `playbackRate` on low-power devices, which leaves only hard seeks there.
- **Video hosting.** Built-in clips are static files (HTTP range requests, keyframe every 0.5 s for fast seeks), not adaptive streaming.
- **Uploads are not durable on the free host.** They live on the server's disk, which Render's free tier wipes on restart, redeploy or sleep. The in-memory session resets at the same moment, so nothing points at a missing file, but uploads have to be redone. Object storage (S3/R2) for the files is the production fix; the catalog already stores only URLs. With several server instances, uploads need that shared storage too.
- **Uploaded files are played as-is.** No transcoding, so a file with sparse keyframes seeks more slowly (the learned seek latency absorbs part of it), and a codec one Display's browser lacks (e.g. HEVC) fails only there and shows as an error on the Controller.
- **Uploads are unauthenticated**, like the controls. Size and count caps bound the abuse.

## What I would do next

1. Rooms and a controller token.
2. Learn per-Display output latency, i.e. audio/display pipeline delay, with a calibration step (camera or microphone), since that is what humans actually perceive.
3. Use `requestVideoFrameCallback` where available for frame-accurate presentation timestamps instead of `currentTime`.
4. Run a Playwright soak test in CI: N Displays under simulated packet loss and throttling, asserting a drift budget.
5. Have the Controller stage changes (pick clip + position) and commit them as one versioned operation.
