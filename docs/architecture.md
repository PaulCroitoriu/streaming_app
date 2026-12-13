# Architecture

This document describes the design of the streaming project — enough to turn
each section into a slide.

## 1. System overview

```
                 PHONE  (Chrome on Android)                  LAPTOP  (Python)
    ┌─────────────────────────────────────────┐       ┌────────────────────────────┐
    │  index.html                             │       │  server.py  (aiohttp)      │
    │  ├── player.js   (orchestration)        │  HTTP │  ├── /               HTML  │
    │  ├── manifest.js (parse MPD)            │ ◄────►│  ├── /dash/{file}    DASH  │
    │  ├── abr.js      (EWMA + hysteresis)    │       │  │     └── TokenBucket    │
    │  └── control.js  (rate panel)           │       │  └── /control/cap    API  │
    │      ▲                                   │       │                            │
    │      │  MSE                              │       │  media/dash/              │
    │      ▼                                   │       │  ├── manifest.mpd         │
    │  <video> (browser decodes H.264 + AAC)  │       │  ├── init-stream*.m4s     │
    └─────────────────────────────────────────┘       │  └── chunk-stream*.m4s    │
                                                       └────────────────────────────┘
                                                             ▲
                                                             │  one-shot, offline
                                                       ┌─────┴──────┐
                                                       │  encode.py │
                                                       │  (FFmpeg)  │
                                                       └─────┬──────┘
                                                             │
                                                       media/input/input.mp4
```

The server is intentionally **dumb** — static HTTP file serving plus one
throttle layer. All streaming intelligence (parsing, buffering, ABR) lives
in the browser client. This is the MPEG-DASH architectural contract.

## 2. DASH packaging (`server/encode.py`)

One FFmpeg invocation produces everything:

| Property | Value | Why |
|---|---|---|
| Video codec | H.264 main profile | Widest hardware-decode support |
| Audio codec | AAC-LC 128 kbps stereo | Standard for DASH |
| Container | fMP4 (fragmented MP4) | Required by MSE |
| Segment duration | 2 s | Balance of switch granularity vs. HTTP overhead |
| GOP | Forced keyframe every 2 s (`-force_key_frames`) | Each segment starts with a keyframe -> independently decodable |
| Renditions | 360p @ 400 kbps, 720p @ 1500 kbps, 1080p @ 4000 kbps | Three clearly distinct quality steps |
| AdaptationSets | Two (video + audio separate) | Cleaner MSE: two SourceBuffers; audio unaffected by video switches |
| Rate control | CBR-ish (`maxrate = bitrate * 1.25`, `bufsize = bitrate * 2`) | Uniform bitrate per rendition -> client measures throughput precisely |

The manifest (`.mpd`) is XML, uses `SegmentTemplate` + `SegmentTimeline`, and
references segments by `$RepresentationID$` / `$Number%05d$` templates.

## 3. Server (`server/server.py`)

aiohttp application, six routes:

| Method + path | Handler | Purpose |
|---|---|---|
| `GET /` | `handle_index` | Serve the player page |
| `GET /ping` | `handle_ping` | Liveness check |
| `GET /static/*` | `web.static` | Serve `client/` assets (JS, CSS) |
| `GET /dash/{file}` | `handle_dash_file` | Serve manifest + segments **through the rate limiter** |
| `GET /control/cap` | `handle_get_cap` | Return current cap as JSON |
| `POST /control/cap` | `handle_set_cap` | Update cap in-memory |

Global state: one `app["current_cap_bps"]`. `None` means unlimited. Changes
through `POST /control/cap` take effect on the **next** incoming request
(in-flight transfers keep their original bucket).

**Binding to `0.0.0.0`** is what lets a phone on the same Wi-Fi connect.
LAN IP is detected via the "UDP-connect to 8.8.8.8" trick — no packet is
sent (UDP is connectionless); the OS just reports which interface it
*would* use.

## 4. Rate control: token bucket (`server/rate_limiter.py`)

Classic algorithm from traffic shaping, specified in RFC 2697 / 2698 and
implemented as Linux `tc tbf`:

```
           fill rate = max_bits_per_second / 8  (bytes/second)
                                 │
                                 ▼
                        ┌─────────────────┐
                        │  bucket         │
                        │  capacity =     │
                        │  bucket_capacity_bytes │
                        │  current =      │
                        │  available_bytes│
                        └────────┬────────┘
                                 │
                                 ▼
                  consume(N) : take N bytes, wait if not enough
```

Implementation details:

- **Lazy refill**: `_refill()` computes elapsed time × fill rate on every
  call. No background task, no timers.
- **Monotonic clock**: `time.monotonic()` — immune to NTP/DST jumps during
  a demo.
- **Async wait**: `consume()` uses `await asyncio.sleep()` — cooperative,
  does not block other connections.
- **Per-connection buckets**: each HTTP response gets its own bucket,
  seeded with the current global cap. Two concurrent clients both at
  "500 kbps" each get 500 kbps, not 250 — matches the "transmission rate
  control" interpretation from the project brief.
- **Initial fill = capacity**: the first bytes go out immediately; sustained
  rate converges to the average after the burst is exhausted.

Integration point — one line inside the streaming handler:

```python
await bucket.consume(len(chunk))
await response.write(chunk)
```

## 5. Client — manifest parsing (`client/scripts/manifest.js`)

`DOMParser` on the XML. Extracts per-Representation:
`id`, `bandwidth`, `mimeType`, `codecs`, `width`, `height`, plus the
`SegmentTemplate`: `initialization`, `media`, `startNumber`, `timescale`.
Segment count is derived from `<SegmentTimeline><S d="..." r="N"/></...>`
entries.

Video representations are sorted ascending by bandwidth so ABR can index
by step (0 = lowest, length-1 = highest).

## 6. Client — Media Source Extensions

```
  fetch(segmentURL)
        │
        ▼
    ArrayBuffer  ────►  SourceBuffer.appendBuffer(data)
                              │
                              ▼
                         browser decodes H.264 / AAC
                              │
                              ▼
                        <video>  renders
```

Two SourceBuffers are created, one per AdaptationSet (video, audio). We
wrap `appendBuffer` in a Promise so we can `await` serial appends cleanly.
Switching video representation is done by appending the **new init segment**
to the same SourceBuffer; MSE handles the codec-params reset because all
reps share the same H.264 codec family.

## 7. Client — buffer management (`player.js`)

Three thresholds, in seconds:

| Name | Value | Role |
|---|---|---|
| `TARGET_BUFFER_S` | 15 | Comfortable fill level; download loop idles above this |
| `MIN_BUFFER_TO_START` | 4 | Prebuffer before first `video.play()` |
| `POLL_INTERVAL_MS` | 250 | Download-loop idle sleep when above target |

Download loop is a simple while loop:

```
while segments_left:
    if bufferedAhead > TARGET:
        await sleep(POLL_INTERVAL)
        continue
    fetch_and_append(next video segment)
    fetch_and_append(next audio segment)
    if prebuffer_reached_once:
        video.play()
```

This is a basic **feedback control loop**: the more empty the buffer, the
more aggressively we download; when full, we rest.

**Stall / rebuffering** detection is delegated to the browser:
- `video.addEventListener("waiting", ...)` fires when playback stops due
  to empty buffer. We show the "Rebuffering..." overlay and increment
  `stallCount`.
- `video.addEventListener("playing", ...)` fires when playback resumes.
  We hide the overlay.

## 8. Client — ABR with hysteresis (`client/scripts/abr.js`)

Three rules, evaluated in order on each segment:

| Priority | Rule | Trigger | Action |
|---|---|---|---|
| 1 | **PANIC** | `bufferedAhead < 5 s` | step DOWN immediately |
| 2 | **DOWN** | `ewmaThroughput < currentBitrate * 0.9` | step DOWN immediately |
| 3 | **UP** | `ewmaThroughput > nextBitrate * 1.5` AND `bufferedAhead > 10 s`, for 2 consecutive samples | step UP |

Throughput is measured per segment (`bytes * 8 / downloadTime`), smoothed
by an EWMA with α = 0.3:

```
ewma = (1 - α) * ewma_prev + α * sample
```

Key design points:

- **Asymmetric response**: cheap/fast to drop, slow/conservative to raise.
  Prevents oscillation ("flapping").
- **Safety factors (0.9, 1.5)**: never exactly on the edge of the bitrate.
- **Confirmation count (2)**: one good sample isn't enough to risk an
  up-switch; two in a row is.
- **Buffer threshold for up (10 s)**: switching up temporarily increases
  per-segment bytes, so we need headroom to absorb the risk.
- **Panic rule distinct from Down**: throughput may *look* fine but the
  buffer can drain for other reasons (one slow segment, TCP hiccup) — the
  buffer is the ground truth.

## 9. Client — stats overlay

The live panel in the top-right of the video renders:

- **Quality**: `WIDTHp @ BITRATE kbps` for the current representation
- **Throughput**: EWMA of per-segment throughput, in kbps
- **Buffer**: `bufferedAhead` in seconds, refreshed 4x per second
  (independent of the download loop — important so the number keeps
  updating while a slow segment is in flight)
- **Stalls**: cumulative count since page load
- **Switches**: rolling log of last 6 ABR decisions, formatted as
  `HH:MM:SS DIRECTION fromP -> toP (throughput kbps)`

## 10. Trade-offs and limitations

- **VOD only, not live.** The manifest is `type="static"`. Live DASH would
  require a different `SegmentTimeline` strategy and manifest refresh.
- **Serial downloads.** We fetch video then audio per segment. Pipelining
  both at once is possible and would reduce per-segment latency, at the
  cost of code complexity.
- **Single ABR policy.** Our rules are fixed. Production players (dash.js,
  Shaka) have multiple algorithms (throughput-based, buffer-based, BOLA, …)
  and switch between them based on state.
- **Per-connection throttling.** Changing the cap mid-transfer doesn't
  affect already-running responses. A production design might propagate
  the change live via a shared mutable reference.
- **Fixed codec.** Switching only works because all reps share H.264 main.
  Mixing codecs would require `SourceBuffer.changeType()`.
- **No DRM.** Public content only. Encrypted streams need Common Encryption
  (CENC) + EME, out of scope here.
- **No CORS.** Server and client share the same origin (laptop IP:8080).
  A CDN-fronted production deployment would need CORS headers.

## 11. Summary table for the slide deck

| Layer | What we do | Where in code |
|---|---|---|
| Codec / source | H.264 + AAC, forced 2 s keyframes | `encode.py` |
| Packaging | DASH fMP4, SegmentTemplate + Timeline | `encode.py` (FFmpeg `-f dash`) |
| Transport | HTTP/1.1 over TCP | aiohttp defaults |
| Rate control | Hand-written token bucket, per-connection | `rate_limiter.py` + `server.py` |
| Client parsing | DOMParser on MPD | `manifest.js` |
| Decode | Browser (MSE) | `<video>` + SourceBuffers |
| Buffer | While loop with target + sleep + stall events | `player.js` |
| ABR | EWMA + hysteresis, 3 rules | `abr.js` |
| UX | Stats overlay, rebuffering indicator | `index.html` + `style.css` |
