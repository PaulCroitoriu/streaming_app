# Live demo script

A ~5-minute walkthrough to run during the oral presentation. Assumes:

- Encoding is already done (`media/dash/manifest.mpd` + segments exist).
- Server is already running (`python -m server.server`).
- Laptop and phone are on the same Wi-Fi; LAN URL is reachable.
- The phone is projected / mirrored, or the audience can see it directly.

The player page is a single page (`/`) with:
- The video stage with a live stats overlay (top-right).
- A rebuffering indicator that only appears when the buffer runs dry.
- The rate control panel embedded below the player.

## Phase 0 — Opening (30 s)

**Say:** "This is a streaming system that packages a video into MPEG-DASH,
serves it with a server I wrote that can throttle itself, and plays it in
a browser client I wrote that adapts to the bandwidth it measures. There's
no dash.js, no hls.js — the client parses the manifest and drives Media
Source Extensions directly."

**Show:**
1. The project tree in VS Code (one-file glance at `server/`, `client/`, `docs/`).
2. Open `http://<LAN-IP>:8080/` on the phone. The page loads.
3. The rate control panel shows **Current server cap: Unlimited**.

## Phase 1 — Unlimited (45 s)

**Click Play on the phone.**

**Narrate what happens in the stats overlay:**
- `Quality` starts at **720p @ 1500 kbps** (the configured initial rep).
- `Buffer` climbs rapidly from 0s toward 15s.
- `Throughput` shows a large number (tens of Mbps — the real Wi-Fi).
- After ~4 seconds of prebuffer, playback starts.
- After 2 more segments confirming good throughput, the ABR switches up:
  **UP 720p -> 1080p** appears in the Switches log.

**Say:** "The player measured bandwidth on each 2-second segment. Since the
measured throughput is well above 1080p's bitrate for two consecutive
samples and my buffer is healthy, the ABR algorithm promoted to 1080p."

## Phase 2 — Drop the server cap to 500 kbps (90 s)

**On the embedded rate control panel, click `500 kbps`.**

The `Current server cap` display updates to **500 kbps**. The server's
terminal also prints `[control] cap -> 500000`.

**Narrate the cascade in the stats overlay:**
1. `Throughput` drops (smoothed by EWMA, takes ~3 s to settle).
2. First switch fires: **DOWN 1080p -> 720p**. But 720p still wants
   1.5 Mbps — we only have 500 — the buffer starts draining faster than
   it fills.
3. `Buffer` ticks down: 15s → 12s → 9s → ...
4. Second switch: **DOWN 720p -> 360p**. Now bitrate (400 kbps) is below
   the available bandwidth (500 kbps). The buffer stabilizes, then
   starts climbing again.
5. `Stalls` remains **0** (or at most 1 very brief one during the second
   downshift).

**Say:** "The server deliberately simulated a slow connection using a
token-bucket rate limiter I wrote — that's the same algorithm defined in
RFC 2697 and implemented as `tc tbf` in Linux. The client didn't know
anything changed on the server side; it just saw its measured throughput
drop and adapted."

## Phase 3 — Restore Unlimited (60 s)

**Click `Unlimited`.**

**Narrate:**
1. `Throughput` climbs (again lagged by EWMA, ~3 s).
2. First switch: **UP 360p -> 720p** — after two consecutive samples
   above `720p × 1.5` = 2.25 Mbps and buffer > 10s.
3. Second switch: **UP 720p -> 1080p** — same conditions, next quality.
4. The video continues playing throughout — no visible freeze.

**Say:** "Up-switches are slower than down-switches by design — we require
two consecutive good samples instead of one, and we need a healthy buffer.
This is called hysteresis: the system reacts fast to bad news, slowly to
good news. It prevents oscillation around a bitrate boundary."

## Phase 4 — Walk through the stats overlay and switch log (30 s)

Point at the overlay on the phone:

- **Quality** — the representation currently being requested.
- **Throughput** — smoothed per-segment measurement (EWMA, α = 0.3).
- **Buffer** — seconds of media buffered ahead of playback. Our target is 15.
- **Stalls** — how many times playback stopped for lack of data.
- **Switches** — rolling log of the last 6 ABR decisions with timestamp.

**Say:** "Every line in the Switches log corresponds to a decision made
by my ABR algorithm. You can see the full timeline of what the player
'thought' during the demo — and it matches exactly what I claimed was
happening."

## Phase 5 — (Optional) custom cap (20 s)

If there's time, enter `750` in the Custom (kbps) field and apply.

Observe that the ABR settles on 360p (because 750 < 1500 for 720p). This
demonstrates that the system scales to arbitrary bandwidth values, not just
presets.

## Phase 6 — Close (15 s)

**Say:** "To recap: the server does 2-second DASH segments with 3 bitrates;
the token-bucket limiter simulates bandwidth per connection; the browser
client parses the manifest, feeds MSE, maintains a 15-second buffer, and
adapts quality using EWMA-smoothed throughput plus hysteresis. All the
intelligence is on the client. All the throttling is on the server. Both
are small, visible, and the full stack is working end-to-end on this phone."

## Common pitfalls during the live demo

- **Wi-Fi roaming** — if the phone switches to a different AP mid-demo,
  the LAN IP can become unreachable. Keep the phone close to the laptop.
- **Caching** — if you edited files since the last run, hard-refresh with
  `Ctrl+Shift+R` on the laptop before starting. On the phone, close and
  reopen the tab.
- **Autoplay** — if `video.play()` is blocked, the player logs
  `video.play rejected`; just tap Play again on the phone.
- **Phone screen lock** — Chrome on Android pauses backgrounded tabs.
  Keep the screen on during the demo (hold the phone, or raise brightness).
