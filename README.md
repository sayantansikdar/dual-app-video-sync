# SyncDeck: Dual-App Video Sync

One **Controller** drives video playback on any number of **Displays** (tabs, windows or devices). A server-side coordination layer holds the authoritative playback state; every Display measures how far it is from where it *should* be and corrects itself, and the Controller shows that drift per Display in milliseconds.

- **Live:** https://sayantansikdar.github.io/dual-app-video-sync/ (`/controller`, `/display`)
- **Demo video (2 min):** https://sayantansikdar.github.io/dual-app-video-sync/demo/SyncDeck-demo.mp4 (recorded against the live deployment; captions explain each step, no audio)
- **Hosting:** the frontend is static on GitHub Pages (built by `.github/workflows/pages.yml`); the realtime server is one Node process on Render (`render.yaml`). The first visit after the server has been idle can take up to a minute while Render's free tier wakes it; the UI says so while it waits.
- **Stack:** TypeScript end to end. React + Vite SPA and a `ws` WebSocket server. State lives in server memory, with an optional Redis store for running several server instances.

[![Watch the 2-minute demo](docs/demo-thumbnail.jpg)](https://sayantansikdar.github.io/dual-app-video-sync/demo/SyncDeck-demo.mp4)

The demo shows one Controller and two Displays side by side: connect, play, pause, seek, then **fault injection** (Display A knocked 3 s ahead is fixed by one hard seek; Display B pushed 450 ms behind catches up at 1.08× with no jump), restart, uploading your own video and playing it in sync, the authoritative state and the event log.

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
npm test             # 78 unit + integration tests (vitest)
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

## Testing

Everything below was run against this code; numbers are measured, not targets.

### Summary

| Check | Result |
|---|---|
| Automated tests (`npm test`, vitest) | ✅ **78 / 78 passed** across 5 files |
| Type check (`npm run typecheck`, strict TypeScript) | ✅ no errors |
| Production build (`npm run build`) | ✅ |
| Dependency audit (`npm audit`, all and production-only) | ✅ 0 vulnerabilities |
| Secret scan (working tree, full git history, built bundle) | ✅ 0 findings |
| Browser end-to-end runs (Chrome via Playwright, local and live) | ✅ all scenarios below passed |
| CI | the GitHub Pages workflow runs the full test suite on every push and deploys only if it passes |

### Automated tests

| File | What it covers | Passed |
|---|---|---|
| `tests/playback.test.ts` | Authoritative timeline: expected-position formula, every command transition, ordering of states. | 15 / 15 |
| `tests/sync.test.ts` | Drift-correction policy, learned latencies, clock sync, merging display updates from different instances. | 17 / 17 |
| `tests/hub.test.ts` | Real WebSockets against **two server instances sharing one store**, controller on one and displays on the other. | 15 / 15 |
| `tests/media.test.ts` | Upload pipeline over real HTTP: storage, range serving, catalog fan-out, playback of uploads, every rejection path. | 11 / 11 |
| `tests/security.test.ts` | Strict schemas, rate limiter and backoff, client-IP handling, headers, generic errors, limits over the wire. | 20 / 20 |
| **Total** | | **78 / 78** |

<details>
<summary>Every test case (78)</summary>

**`tests/playback.test.ts`**

- *expectedPosition*
  - ✅ stays fixed while paused
  - ✅ advances in real time while playing
  - ✅ holds at the anchor position before a scheduled start
  - ✅ clamps at the end of the clip and reports ended
- *applyCommand*
  - ✅ play schedules the start PLAY_LEAD_MS ahead and bumps the version
  - ✅ play while already playing is a no-op (same object, no version bump)
  - ✅ play on an ended clip restarts it from 0
  - ✅ pause captures the expected position at the moment of the command
  - ✅ pause during the start lead keeps the cued position
  - ✅ seek clamps to the clip and keeps play/pause status
  - ✅ restart plays from the beginning
  - ✅ load cues the new clip paused at 0
  - ✅ rejects unknown videos and malformed seeks
- *isNewerState*
  - ✅ orders by version within an epoch
  - ✅ accepts a newer epoch even with a lower version (store was reset)

**`tests/sync.test.ts`**

- *decide (drift correction policy)*
  - ✅ ignores drift inside the deadband
  - ✅ slows down when ahead and speeds up when behind
  - ✅ caps the rate change
  - ✅ uses hysteresis: keeps correcting down to the exit threshold
  - ✅ hard-seeks past the threshold, aiming ahead by the seek latency
  - ✅ respects the seek cooldown
  - ✅ never seeks past the end of the clip
  - ✅ when paused, snaps to the exact frame without cooldown or latency
- *updateSeekLatency*
  - ✅ moves toward the observed lag and stays bounded
- *updateStartLatency*
  - ✅ learns from late and early starts within bounds
- *median*
  - ✅ rejects a single outlier
- *ClockSync*
  - ✅ computes offset from the minimum-RTT sample
  - ✅ discards impossible samples
  - ✅ startFresh keeps the old estimate until a new sample arrives
- *mergeDisplay*
  - ✅ takes newer reports and ignores older ones from the same connection
  - ✅ a disconnect is final for that connection
  - ✅ a newer connection replaces an older one, never the reverse

**`tests/hub.test.ts`**

- *hub across two instances*
  - ✅ answers clock pings immediately with server time
  - ✅ fans a command from a controller on A out to a display on B
  - ✅ computes drift for a display report against the authoritative timeline
  - ✅ serialises concurrent commands from controllers on both instances (CAS)
  - ✅ rejects bad commands with an error ack and does not change state
  - ✅ ignores commands from displays and messages before hello
  - ✅ rejects invalid client IDs
  - ✅ marks a display offline on disconnect
  - ✅ newest connection wins for a duplicated client ID, and the old close does not mark it offline
  - ✅ routes resync and identify to the right display on another instance
  - ✅ forget removes an offline display for every controller
  - ✅ the snapshot carries each display's latest report, not the last persisted one
  - ✅ a late-joining controller gets the current state and display list in its welcome
- *origin allowlist*
  - ✅ accepts listed origins and refuses others when ALLOWED_ORIGINS is set
  - ✅ allows any origin when no allowlist is configured

**`tests/media.test.ts`**

- *container signature check*
  - ✅ recognises MP4/MOV, WebM and Ogg and refuses mismatches
- *uploads*
  - ✅ stores an upload, lists it and pushes the new catalog to controllers
  - ✅ serves uploads with range requests so displays can seek
  - ✅ can be put on air; the state carries its duration for the timeline
  - ✅ refuses to delete the video on air, deletes it otherwise
  - ✅ rejects unsupported types, fake content, bad durations and empty bodies
  - ✅ accepts a JPEG poster and refuses anything else
  - ✅ answers CORS preflight and enforces the origin allowlist on uploads
  - ✅ rebuilds the catalog from disk after a restart
- *upload limits*
  - ✅ refuses files over the size limit
  - ✅ evicts the oldest upload that is not on air

**`tests/security.test.ts`**

- *strict message schemas*
  - ✅ accepts well-formed messages and returns clean copies
  - ✅ rejects unknown keys anywhere
  - ✅ rejects wrong types, formats, lengths and ranges
  - ✅ validates upload titles strictly and derives safe ones from file names
- *rate limiter*
  - ✅ parses "N/seconds" limits and falls back on invalid config
  - ✅ allows the burst, then refuses with a retry hint, then refills
  - ✅ doubles the block for each new violation, from 1 s
  - ✅ never extends a block because the client keeps retrying (no hard lockout)
  - ✅ caps the penalty, resets it after a quiet period, and forgets idle clients
- *client IP*
  - ✅ uses the socket address unless a trusted header is configured
- *HTTP hardening*
  - ✅ sends security headers on JSON, errors and media
  - ✅ answers HEAD on read endpoints like GET, without a body
  - ✅ never leaks internals in errors
  - ✅ keeps internal connection IDs out of the public state
- *rate limits over the wire*
  - ✅ limits uploads per IP with 429 and Retry-After
  - ✅ limits public reads more loosely and independently
  - ✅ limits new WebSocket connections per IP
  - ✅ drops message floods, tells the client, and closes a connection that keeps flooding
  - ✅ limits playback commands per controller and says so in the ack
  - ✅ rejects schema violations over the socket and leaves state untouched

</details>

### End-to-end tests in a real browser

Run with Playwright driving Chrome: one Controller and two Displays as separate pages. Local runs use `npm run dev`; live runs use the deployed GitHub Pages frontend and Render server (round trip ≈ 150–200 ms).

| Scenario | Result |
|---|---|
| Steady-state sync, two Displays (local) | ✅ drift within ±5–15 ms, Display-to-Display spread 1–3 ms |
| Steady-state sync on the **live** deployment | ✅ drift −1 to −7 ms on both Displays despite ~170 ms RTT |
| Start accuracy (play from paused) | ✅ within ±25 ms 0.9 s after Play (−50 ms before the learned pre-roll was added) |
| Fault injection: one Display pushed **+3 s** ahead | ✅ one hard seek (landed +104 ms), then rate-corrected to +9 ms |
| Fault injection: one Display pushed **−300 ms** behind | ✅ rate 1.08× correction, back in the ±40 ms deadband in ~6 s, no seek |
| Pause | ✅ both Displays paused on the same frame (within 10 ms) |
| Seek to 0:42.5 while paused, then Play | ✅ both at exactly 42.500 s, then playing in sync |
| Restart, timeline scrub, switch clip | ✅ all Displays follow; clip switch loads the new source on both |
| Play to the end of a clip | ✅ both Displays end together at the clip duration, status ENDED |
| Server restart mid-playback | ✅ Displays kept playing while disconnected, reconnected in < 1 s, adopted the fresh session |
| Same Display ID opened in a second tab | ✅ old tab shows "open somewhere else"; *Take over* works; closing a tab shows it offline |
| Identify / Resync buttons | ✅ reach only the targeted Display |
| Upload a real video (local) | ✅ thumbnail generated, plays on both Displays at −4 / −5 ms |
| Upload a 15 MB video on the **live** site | ✅ uploaded in ~15 s with progress, played at 0 to −6 ms, seeking inside it works |
| Upload a text file renamed to `.mp4` | ✅ refused in the browser before any upload |
| Remove an upload | ✅ needs a second click to confirm; disabled while the clip is on air |
| A commanded seek vs real drift | ✅ commanded seek logged as a *cue* (0 corrections); injected drift counted as a correction |
| Production build under its Content-Security-Policy | ✅ full flow (play, upload, thumbnails, Worker timers) with **0 CSP violations** |
| Phone width (390 px) | ✅ no horizontal overflow |
| Skip link, seek error message, upload success message, copy-link failure | ✅ present and working |

### Security verification on the live deployment

| Check | Result |
|---|---|
| HTTP → HTTPS | ✅ both GitHub Pages and Render redirect with 301; Pages sends HSTS |
| Spoofed `X-Forwarded-For` / `True-Client-IP` on 45 simultaneous connections | ✅ still treated as one client: 17 accepted, 28 refused with 429 |
| Spoofed `CF-Connecting-IP` | ✅ rejected by Cloudflare's edge (403) before reaching the server |
| Server reads the real client IP | ✅ `/api/health` reports `header:cf-connecting-ip` |
| Security headers on live API, error and media responses | ✅ `nosniff`, HSTS, `no-referrer`, `DENY`, sandboxing CSP on all three |
| Frontend Content-Security-Policy on GitHub Pages | ✅ served, allowing only the site itself and the Render server |

### Bugs found by testing, and fixed

- A background tab's throttled timers made the socket watchdog kill healthy connections; it now times out an *unanswered ping* instead of "no message".
- A Display reaching the end a few ms early kept re-seeking to the end; it now waits for the timeline.
- Paused Displays could rest on adjacent frames (40 ms tolerance); tightened to 10 ms so all show the same frame.
- Starts were consistently ~50 ms late; fixed with a learned start-latency pre-roll.
- Commanded seeks were counted and logged as drift corrections (e.g. "−17257 ms"); they are now cues.
- A replaced thumbnail could be served stale from an immutable cache; poster URLs are now versioned.
- A media file deleted mid-stream emitted an unhandled stream error that would crash the server; it now aborts only that response.
- Retries during a rate-limit block extended the block, which would have locked a whole IP out indefinitely; blocks now grow only per new violation.
- Accumulated floating-point error could refuse a client that waited exactly `Retry-After`; fixed with a tolerance.
- A requirements audit found that a newly opened Controller (and `/api/state`) saw a just-connected Display's status from the throttled store copy, i.e. without its latest report; the server now overlays the live per-connection status, so snapshots always carry the latest report.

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
