import argparse
from pathlib import Path
import shutil
import subprocess
import sys

# One tuple per video quality level this script will create:
#   (label, width, height, video bitrate in kbps)
REPRESENTATIONS = [
    ("144p",  256,  144,  100),   # Huge pixels, barely watchable.
    ("360p",  640,  360,  400),
    ("720p",  1280, 720,  1500),
    ("1080p", 1920, 1080, 4000),  # Full HD.
    ("1440p", 2560, 1440, 8000),  # "2K". Only reached under Unlimited.
]

AUDIO_BITRATE_KBPS = 128
SEGMENT_SECONDS =  2

def build_ffmpeg_cmd(source_video_path: Path, output_directory: Path) -> list[str]:
    """Build the ffmpeg command as a list of arguments."""
    cmd: list[str] = ["ffmpeg", "-y", "-i", str(source_video_path)]

    # same input video stream once per quality level,
    # plus the input audio stream once.
    for _ in REPRESENTATIONS:
        cmd += ["-map", "0:v:0"]
    cmd += ["-map", "0:a:0"]

    # video encoder settings. These apply to every quality level.
    cmd += [
        "-c:v", "libx264",          # encoder libx264 (implementarea open source a H.264)
        "-profile:v", "main",       # profilul H.264 "main"
        "-pix_fmt", "yuv420p",      # force 8-bit color. The "main" profile cannot read 10-bit input (common on modern phones).
        "-preset", "veryfast",      # speed of encoding
        "-sc_threshold", "0",       # scene_change threshold disabled; we force keyframe on every 2s
        "-force_key_frames", f"expr:gte(t,n_forced*{SEGMENT_SECONDS})"   # place a keyframe every SEGMENT_SECONDS seconds so each segment can decode by itself.
    ]

    # size and bitrate settings for each quality level.
    for representation_index, (_label, width, height, bitrate_kbps) in enumerate(REPRESENTATIONS):
        cmd += [
            f"-s:v:{representation_index}",       f"{width}x{height}",                     # output size
            f"-b:v:{representation_index}",       f"{bitrate_kbps}k",                      # target bitrate
            f"-maxrate:v:{representation_index}", f"{int(bitrate_kbps * 1.25)}k",          # highest allowed bitrate
            f"-bufsize:v:{representation_index}", f"{bitrate_kbps * 2}k",                  # VBV buffer size (smooths spikes)
        ]

    # audio encoder settings. Only one audio track; all video qualities share it.
    cmd += [
        "-c:a", "aac",
        "-b:a", f"{AUDIO_BITRATE_KBPS}k",
        "-ac", "2",                                           # stereo
    ]

    # DASH packaging settings.
    # Two AdaptationSets: one for the video streams, one for the audio stream.
    # Each segment is SEGMENT_SECONDS long. Container is fMP4 (the DASH default).
    cmd += [
        "-f", "dash",
        "-use_template", "1",
        "-use_timeline", "1",
        "-seg_duration", str(SEGMENT_SECONDS),
        "-adaptation_sets", "id=0,streams=v id=1,streams=a",
        str(output_directory / "manifest.mpd"),
    ]
    return cmd


def main() -> int:
    argument_parser = argparse.ArgumentParser(description="Encode a video file into MPEG-DASH.")
    argument_parser.add_argument("--input", default="media/input/input.mp4", help="Path to the source video file.")
    argument_parser.add_argument("--outdir", default="media/dash", help="Folder where the DASH files go.")

    cli_args = argument_parser.parse_args()

    source_video_path = Path(cli_args.input).resolve()
    output_directory  = Path(cli_args.outdir).resolve()

    if not source_video_path.is_file():
        sys.exit(f"ERROR: input not found: {source_video_path}")

    if shutil.which("ffmpeg") is None:
        sys.exit("ERROR: ffmpeg not found on PATH. Install it and retry.")

    # Start clean: remove any previous output and create an empty folder.
    if output_directory.exists():
        shutil.rmtree(output_directory)
    output_directory.mkdir(parents=True)

    ffmpeg_command = build_ffmpeg_cmd(source_video_path, output_directory)
    print("Running:\n " + " ".join(ffmpeg_command) + "\n")

    # Run ffmpeg inside the output directory so segment files are written there.
    ffmpeg_result = subprocess.run(ffmpeg_command, cwd=output_directory)
    if ffmpeg_result.returncode != 0:
        sys.exit(f"FFmpeg failed with exit code {ffmpeg_result.returncode}")

    print(f"\nDone. Manifest: {output_directory / 'manifest.mpd'}")
    return 0

if __name__ == "__main__":
    raise SystemExit(main())


# ffmpeg -y -i C:\...\moto_short.mp4 \
#   
#   # ---- stream mapping: 5 copii video + 1 audio ----
#   -map 0:v:0 \
#   -map 0:v:0 \
#   -map 0:v:0 \
#   -map 0:v:0 \
#   -map 0:v:0 \
#   -map 0:a:0 \
#   
#   # ---- video encoder (comun pentru toate renditiile) ----
#   -c:v libx264 \
#   -profile:v main \
#   -pix_fmt yuv420p \
#   -preset veryfast \
#   -sc_threshold 0 \
#   -force_key_frames expr:gte(t,n_forced*2) \
#   
#   # ---- per-rendition: size + bitrate + maxrate + bufsize ----
#   -s:v:0 256x144    -b:v:0 100k    -maxrate:v:0 125k    -bufsize:v:0 200k    \
#   -s:v:1 640x360    -b:v:1 400k    -maxrate:v:1 500k    -bufsize:v:1 800k    \
#   -s:v:2 1280x720   -b:v:2 1500k   -maxrate:v:2 1875k   -bufsize:v:2 3000k   \
#   -s:v:3 1920x1080  -b:v:3 4000k   -maxrate:v:3 5000k   -bufsize:v:3 8000k   \
#   -s:v:4 2560x1440  -b:v:4 8000k   -maxrate:v:4 10000k  -bufsize:v:4 16000k  \
#   
#   # ---- audio encoder (un singur stream) ----
#   -c:a aac \
#   -b:a 128k \
#   -ac 2 \
#   
#   # ---- DASH packaging ----
#   -f dash \
#   -use_template 1 \
#   -use_timeline 1 \
#   -seg_duration 2 \
#   -adaptation_sets "id=0,streams=v id=1,streams=a" \
#   
#   C:\...\media\dash\manifest.mpd