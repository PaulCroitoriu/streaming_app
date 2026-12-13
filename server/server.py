from pathlib import Path
import socket

from aiohttp import web

from server.rate_limiter import TokenBucket

PROJECT_ROOT = Path(__file__).resolve().parent.parent
CLIENT_DIR   = PROJECT_ROOT / "client"
DASH_DIR     = PROJECT_ROOT / "media" / "dash"

CHUNK_BYTES = 16 * 1024

# ---- page handlers --------------------------------------------------------

async def handle_index(request: web.Request) -> web.Response:
    """Serve the player page (index.html)."""
    return web.FileResponse(CLIENT_DIR / "index.html")


async def handle_ping(request: web.Request) -> web.Response:
    """Simple health check. Returns "pong"."""
    return web.Response(text="pong")


# ---- control API ----------------------------------------------------------

async def handle_get_cap(request: web.Request) -> web.Response:
    """Return the current bandwidth cap as JSON. null means no limit."""
    return web.json_response({"rate_bps": request.app["current_cap_bps"]})

async def handle_set_cap(request: web.Request) -> web.Response:
    """Set the bandwidth cap. Expects JSON like {"rate_bps": 500000} or {"rate_bps": null}."""
    try:
        request_body = await request.json()
    except ValueError:
        return web.json_response({"error": "invalid JSON"}, status=400)

    requested_rate_bps = request_body.get("rate_bps")
    if requested_rate_bps is not None:
        if not isinstance(requested_rate_bps, (int, float)) or requested_rate_bps <= 0:
            return web.json_response(
                {"error": "rate_bps must be a positive number or null"},
                status=400,
            )
        requested_rate_bps = int(requested_rate_bps)

    request.app["current_cap_bps"] = requested_rate_bps
    print(f"[control] cap -> {requested_rate_bps if requested_rate_bps is not None else 'unlimited'}")
    return web.json_response({"rate_bps": requested_rate_bps})


# ---- DASH serving with rate limiting --------------------------------------

async def handle_dash_file(request: web.Request) -> web.StreamResponse:
    """Serve a DASH file (manifest or segment) through the token-bucket limiter."""
    requested_filename = request.match_info["filename"]

    # Reject path traversal attempts like "../secret.txt".
    resolved_file_path = (DASH_DIR / requested_filename).resolve()
    try:
        resolved_file_path.relative_to(DASH_DIR.resolve())
    except ValueError:
        raise web.HTTPNotFound()
    if not resolved_file_path.is_file():
        raise web.HTTPNotFound()

    content_type = (
        "application/dash+xml" if requested_filename.endswith(".mpd")
        else "video/mp4"       if requested_filename.endswith(".m4s")
        else "application/octet-stream"
    )

    response = web.StreamResponse(
        status=200,
        headers={"Content-Type": content_type},
    )
    response.content_length = resolved_file_path.stat().st_size
    await response.prepare(request)

    # one bucket per request, seeded from the current global cap.
    rate_bucket = TokenBucket(max_bits_per_second=request.app["current_cap_bps"])

    with open(resolved_file_path, "rb") as source_file:
        while True:
            next_chunk = source_file.read(CHUNK_BYTES)
            if not next_chunk:
                break
            
            # follow cap changes made while this file is being sent
            rate_bucket.set_rate(request.app["current_cap_bps"])
            await rate_bucket.consume(len(next_chunk))
            await response.write(next_chunk)

    await response.write_eof()
    return response


# ---- helpers / main -------------------------------------------------------

def detect_lan_ip() -> str:
    """Find the LAN IP this machine would use to reach the internet."""
    # UDP connect() sends no packet; the OS still picks an outbound interface
    # and its local address, which we read back with getsockname().
    probe_socket = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        probe_socket.connect(("8.8.8.8", 80))
        return probe_socket.getsockname()[0]
    except OSError:
        return "127.0.0.1"
    finally:
        probe_socket.close()


def main() -> None:
    app = web.Application()

    # Current bandwidth cap in bits/second. None means "no limit".
    app["current_cap_bps"] = None

    app.add_routes([
        web.get ("/",                handle_index),
        web.get ("/ping",            handle_ping),
        web.get ("/control/cap",     handle_get_cap),
        web.post("/control/cap",     handle_set_cap),
        web.get ("/dash/{filename}", handle_dash_file),
        web.static("/static", CLIENT_DIR, show_index=False),
    ])

    port = 8080
    lan_ip = detect_lan_ip()
    print()
    print(f"  Local:   http://localhost:{port}/")
    print(f"  LAN:     http://{lan_ip}:{port}/     <-- open this on your phone")
    print(f"  Ping:    http://localhost:{port}/ping")
    print(f"  Dash:    http://localhost:{port}/dash/manifest.mpd")
    print()

    # Listen on 0.0.0.0 so a phone on the same Wi-Fi can connect.
    web.run_app(app, host="0.0.0.0", port=port, access_log=None)


if __name__ == "__main__":
    main()
