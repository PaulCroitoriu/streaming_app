# Audio-Video Streaming Project (MPEG-DASH)

A small end-to-end streaming system built for a master's course in multimedia
communication. The server packages one input video into MPEG-DASH with three
quality levels, serves the manifest + segments over HTTP with a hand-rolled
**token-bucket rate limiter** per connection, and exposes a `/control/cap`
endpoint to change the cap at runtime. The client is a single HTML page with
plain JavaScript that parses the DASH manifest itself, feeds segments to the
browser through **Media Source Extensions**, maintains a buffer, and drives
**adaptive bitrate (ABR) switching with hysteresis**.

No external streaming libraries (no dash.js, no hls.js). Only `aiohttp` on
the server. FFmpeg does the one-shot offline encoding.

## Requirements

- **Windows 10 / 11** (the instructions below use PowerShell; adapt as needed for Linux/macOS)
- **Python 3.11+** on `PATH`
- **FFmpeg** on `PATH`
- A Wi-Fi network that both the laptop and an Android phone can join
- Chrome on Android (desktop Chrome works too)

## Install

### 1. Python

```powershell
winget install --id Python.Python.3.12 -e --source winget
```

Close and reopen PowerShell. Then:

```powershell
python --version        # expect 3.11+ / 3.12+
where.exe python        # should NOT point at WindowsApps
```

If `where.exe python` prints a `WindowsApps\python.exe` entry, disable it:
Settings → Apps → Advanced app settings → App execution aliases → turn off
`python.exe` and `python3.exe`.

### 2. FFmpeg

```powershell
winget install --id Gyan.FFmpeg -e --source winget
```

Close and reopen PowerShell (or restart VS Code entirely — its terminals
cache the PATH from when VS Code started). Verify:

```powershell
ffmpeg -version          # note: one dash, not two
```

### 3. Project dependencies

From the project root:

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install --upgrade pip
pip install -r requirements.txt
```

If `Activate.ps1` is blocked:
```powershell
Set-ExecutionPolicy -Scope CurrentUser RemoteSigned
```

## Prepare the input video

Put any `.mp4` / `.mov` file at `media\input\input.mp4`. A short clip
(20-60 seconds, landscape, with audio) works best for demos.

No video on hand? Big Buck Bunny, the standard streaming test clip:

```powershell
Invoke-WebRequest `
  -Uri "https://test-videos.co.uk/vids/bigbuckbunny/mp4/h264/1080/Big_Buck_Bunny_1080_30s_30MB.mp4" `
  -OutFile media\input\input.mp4
```

## Encode into MPEG-DASH

```powershell
python -m server.encode
```

If your file has a different name/path:

```powershell
python -m server.encode --input .\media\input\my_video.mov
```

Output goes to `media\dash\`: one `manifest.mpd` plus 4 init segments
(`init-stream0.m4s` ... `init-stream3.m4s`) and many `chunk-streamN-NNNNN.m4s`
media segments (2 seconds each, 3 video renditions at 360p/720p/1080p, one
AAC audio track).

Encoding is one-shot and offline. Re-run only when you want to change the
source video or the rendition settings.

## Run the server

```powershell
python -m server.server
```

The server prints:

```
  Local:   http://localhost:8080/
  LAN:     http://192.168.1.XX:8080/     <-- open this on your phone
  Ping:    http://localhost:8080/ping
  Dash:    http://localhost:8080/dash/manifest.mpd
```

**Windows Firewall**: on the first launch Windows will ask to allow
Python inbound traffic. Click **Allow** on Private networks (your Wi-Fi).
If you missed the dialog, open the rule manually in an admin PowerShell:

```powershell
New-NetFirewallRule -DisplayName "Python Streaming Server" `
  -Direction Inbound -Protocol TCP -LocalPort 8080 -Action Allow
```

## Open the player

- **Laptop** (dev): `http://localhost:8080/`
- **Phone** (same Wi-Fi): the LAN URL printed at startup

Click **Play**. The page is self-contained: live stats overlay (quality,
throughput, buffer, stall count, switch log) sits on top of the video,
and the rate control panel is embedded below.

## Running the live demo

See [`docs/demo_script.md`](docs/demo_script.md) for the full walkthrough.
Short version:

1. Set cap to **Unlimited** — playback starts at 720p and ABR climbs to 1080p.
2. Set cap to **500 kbps** — throughput drops, ABR switches to 360p **without a stall**.
3. Set cap back to **Unlimited** — ABR climbs back to 1080p after 2 confirmed-good samples.

The switch log in the stats overlay shows each ABR decision live.

## Project layout

```
streaming_project/
├── server/
│   ├── encode.py          FFmpeg wrapper -> DASH
│   ├── server.py          aiohttp app (routes + throttling)
│   └── rate_limiter.py    TokenBucket (classic algorithm, RFC 2697)
├── client/
│   ├── index.html         Single page: player + stats + rate control
│   ├── style/style.css
│   └── scripts/
│       ├── player.js      Entry point (MSE orchestration)
│       ├── manifest.js    MPD parser
│       ├── abr.js         ABR controller (EWMA + hysteresis)
│       └── control.js     Rate control panel wiring
├── media/
│   ├── input/             Place your source video here
│   └── dash/              FFmpeg output (generated by encode.py)
├── docs/
│   ├── architecture.md    Design writeup for the slides
│   └── demo_script.md     Live demo walkthrough
├── requirements.txt       aiohttp pin
└── README.md              This file
```

## Troubleshooting

**`ModuleNotFoundError: No module named 'aiohttp'`** — `.venv` isn't
activated in this shell. Run `.\.venv\Scripts\Activate.ps1`.

**`ffmpeg` not found** — your current terminal has a stale PATH. Close
and reopen it (VS Code: restart the whole app, not just the terminal).

**Phone can't reach the LAN URL** — the firewall blocked Python on first
run. See the firewall section above.

**Encode fails with "Stream map '' matches no streams"** — your input
file has no audio track. Record a new clip with audio, or let me know
and we add a silent-audio fallback to `encode.py`.

**Video looks squished/stretched** — the input is portrait but the
renditions are landscape. Film in landscape, or flip the `w` and `h`
columns in `REPRESENTATIONS` inside `server/encode.py`.
