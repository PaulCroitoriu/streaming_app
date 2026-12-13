// player.js — DASH player entry point: drives the streaming loop and reacts
// to playback events. Downloading, MSE plumbing and the UI live in their own modules.

import { parseManifest } from "./manifest.js";
import { AbrController } from "./abr.js";
import { initControl } from "./control.js";
import { PLAYER_CONFIG } from "./config.js";
import { MediaBuffer } from "./media-buffer.js";
import { SegmentDownloader } from "./segment-downloader.js";
import { PlayerUI } from "./player-ui.js";

const videoElement = document.getElementById("video");
const abrController = new AbrController();

let stallCount = 0;
let isPipelineStarted = false;
let isRebuffering = false;
let stallAbortTimerId = null;

// everything the streaming loop knows about the current session
const stream = {
  videoRepresentations: [],
  audioRepresentation: null,
  currentIndex: 0,

  videoSegmentIndex: 0,
  audioSegmentIndex: 0,
  totalVideoSegments: 0,
  totalAudioSegments: 0,

  hasPlaybackStarted: false,

  // seek target outside the buffer
  pendingSeekTime: null,
  // after a seek, the buffer is empty on purpose: behave like startup until it refills
  isRecoveringFromSeek: false,

  mediaSource: null,
  videoSourceBuffer: null,
  audioSourceBuffer: null,
};

const VIDEO_SEGMENT_RESULT = Object.freeze({
  DOWNLOADED: "downloaded",
  ABORTED: "aborted",
  NONE_LEFT: "none-left",
});

function log(...args) {
  console.log("[player]", ...args);
}

function currentVideoRepresentation() {
  return stream.videoRepresentations[stream.currentIndex];
}

function audioBitrateBps() {
  return stream.audioRepresentation?.bandwidth ?? 0;
}

function hasSegmentsLeft() {
  return stream.videoSegmentIndex < stream.totalVideoSegments
    || stream.audioSegmentIndex < stream.totalAudioSegments;
}

function isInSteadyPlayback() {
  return stream.hasPlaybackStarted && !stream.isRecoveringFromSeek;
}

// move the download position to the segment containing the seek target
function applyPendingSeek() {
  if (stream.pendingSeekTime === null) {
    return;
  }

  const segmentIndex = Math.floor(stream.pendingSeekTime / PLAYER_CONFIG.SEGMENT_DURATION_SECONDS);

  stream.videoSegmentIndex = Math.min(segmentIndex - 1, stream.totalAudioSegments - 1);

  // audio segments are not exactly 2 s long; start one earlier, so the target is covered
  stream.audioSegmentIndex = Math.max(0, Math.min(segmentIndex - 1, stream.totalAudioSegments - 1));

  log(`Seek applied: ${stream.pendingSeekTime.toFixed(1)}s → segment ${segmentIndex}`);

  stream.pendingSeekTime = null;
}

function updateSeekRecovery() {
  if (stream.isRecoveringFromSeek
    && MediaBuffer.getSecondsAhead(videoElement) > PLAYER_CONFIG.MIN_STARTUP_BUFFER_SECONDS) {
    stream.isRecoveringFromSeek = false;
  }
}


// =========================================================================
// Streaming pipeline
// =========================================================================

async function startStreaming() {
  await openStream();

  // each iteration adds one segment (2 s) of video and audio to the buffer
  while (hasSegmentsLeft()) {
    await MediaBuffer.waitForCapacity(videoElement);

    applyPendingSeek();

    const videoResult = await downloadNextVideoSegment();

    // retry the same segment (now at a lower quality, or at the new seek position) before anything else
    if (videoResult === VIDEO_SEGMENT_RESULT.ABORTED) {
      continue;
    }

    await downloadNextAudioSegment();

    if (videoResult === VIDEO_SEGMENT_RESULT.DOWNLOADED) {
      await selectNextQuality();
    }

    await tryStartPlayback();
    updateSeekRecovery();
  }

  stream.mediaSource.endOfStream();
  log("All media segments downloaded.");
}

// read the manifest, attach a MediaSource and append the init segments
async function openStream() {
  log("Loading DASH manifest...");

  const { videoRepresentations, audioRepresentation, videoDurationSeconds } =
    await parseManifest(PLAYER_CONFIG.MANIFEST_URL);

  if (videoRepresentations.length === 0) {
    throw new Error("No video representations found.");
  }

  log(`Found ${videoRepresentations.length} video representations.`);

  for (const representation of videoRepresentations) {
    log(`${representation.height}p @ ${representation.bandwidth} bps`);
  }

  stream.videoRepresentations = videoRepresentations;
  stream.audioRepresentation = audioRepresentation;
  stream.currentIndex = Math.min(
    PLAYER_CONFIG.INITIAL_REPRESENTATION_INDEX,
    videoRepresentations.length - 1
  );

  const initialRepresentation = currentVideoRepresentation();

  stream.videoSegmentIndex = 0;
  stream.audioSegmentIndex = 0;
  stream.totalVideoSegments = initialRepresentation.segmentCount;
  stream.totalAudioSegments = audioRepresentation?.segmentCount ?? 0;
  stream.hasPlaybackStarted = false;
  stream.pendingSeekTime = null;
  stream.isRecoveringFromSeek = false;

  PlayerUI.showQuality(initialRepresentation);

  // separate audio/video SourceBuffers
  Object.assign(
    stream,
    await MediaBuffer.createMediaSource(videoElement, initialRepresentation, audioRepresentation)
  );

  // the full length lets the native controls show the real timeline
  if (videoDurationSeconds) {
    stream.mediaSource.duration = videoDurationSeconds;
  }

  PlayerUI.startBufferUpdates(videoElement);

  log("Loading initialization segments...");

  await SegmentDownloader.appendInitSegment(initialRepresentation, stream.videoSourceBuffer);

  if (stream.audioSourceBuffer) {
    await SegmentDownloader.appendInitSegment(audioRepresentation, stream.audioSourceBuffer);
  }
}

async function downloadNextVideoSegment() {
  if (stream.videoSegmentIndex >= stream.totalVideoSegments) {
    return VIDEO_SEGMENT_RESULT.NONE_LEFT;
  }

  const representation = currentVideoRepresentation();
  const segmentNumber = representation.startNumber + stream.videoSegmentIndex;

  const download = await SegmentDownloader.downloadAndAppend(
    representation.getMediaSegmentUrl(segmentNumber),
    stream.videoSourceBuffer,
    {
      // the lowest quality has nothing to fall back to
      abortable: stream.currentIndex > 0,
      context: {
        videoElement,
        currentRepresentation: representation,
        lowestRepresentation: stream.videoRepresentations[0],
        audioBitrateBps: audioBitrateBps(),
        isPlaybackStarted: isInSteadyPlayback(),

        // approximate segment size using the nominal bitrate
        estimatedSegmentBytes: (representation.bandwidth * 2) / 8,
      },
    }
  );

  if (download.wasAborted) {
    if (stream.pendingSeekTime === null) {
      await handleAbortedVideoDownload(segmentNumber, download);
    }
    return VIDEO_SEGMENT_RESULT.ABORTED;
  }

  stream.videoSegmentIndex++;
  recordThroughputSample(download.measuredThroughputBps);

  return VIDEO_SEGMENT_RESULT.DOWNLOADED;
}

// drop quality so the same segment can be retried
async function handleAbortedVideoDownload(segmentNumber, download) {
  log(`Video segment ${segmentNumber} aborted: ${download.abortReason}`);

  // the partial download is evidence of reduced throughput
  if (download.measuredThroughputBps > 0) {
    recordThroughputSample(download.measuredThroughputBps);
  }

  const lowerIndex = abrController.selectEmergencyRepresentationIndex(
    stream.currentIndex,
    stream.videoRepresentations,
    audioBitrateBps()
  );

  if (lowerIndex < stream.currentIndex) {
    await switchVideoRepresentation(lowerIndex);
  }
}

async function downloadNextAudioSegment() {
  if (!stream.audioSourceBuffer || stream.audioSegmentIndex >= stream.totalAudioSegments) {
    return;
  }

  const segmentNumber = stream.audioRepresentation.startNumber + stream.audioSegmentIndex;

  await SegmentDownloader.downloadAndAppend(
    stream.audioRepresentation.getMediaSegmentUrl(segmentNumber),
    stream.audioSourceBuffer,
    { abortable: false }
  );

  stream.audioSegmentIndex++;
}

function recordThroughputSample(measuredThroughputBps) {
  const estimatedThroughputBps = abrController.updateThroughputEstimate(measuredThroughputBps);

  PlayerUI.showThroughput(estimatedThroughputBps);
}

// let the ABR controller pick the quality of the next video segment
async function selectNextQuality() {
  if (stream.videoSegmentIndex >= stream.totalVideoSegments) {
    return;
  }

  const nextIndex = abrController.selectRepresentationIndex(
    stream.currentIndex,
    stream.videoRepresentations,
    MediaBuffer.getSecondsAhead(videoElement),
    isInSteadyPlayback(),
    audioBitrateBps()
  );

  if (nextIndex !== stream.currentIndex) {
    await switchVideoRepresentation(nextIndex);
  }
}

// the next segments come from another representation: append its init segment first
async function switchVideoRepresentation(nextIndex) {
  const previousRepresentation = currentVideoRepresentation();
  const nextRepresentation = stream.videoRepresentations[nextIndex];

  await SegmentDownloader.appendInitSegment(nextRepresentation, stream.videoSourceBuffer);

  stream.currentIndex = nextIndex;

  const qualitySwitch = abrController.recordQualitySwitch(previousRepresentation, nextRepresentation);

  PlayerUI.showQuality(nextRepresentation);
  PlayerUI.renderSwitches(abrController.qualitySwitchHistory);

  log(
    `SWITCH ${qualitySwitch.direction}: ` +
    `${qualitySwitch.fromHeight}p → ${qualitySwitch.toHeight}p ` +
    `(${qualitySwitch.throughputAtSwitchKbps} kbps)`
  );
}

async function tryStartPlayback() {
  if (stream.hasPlaybackStarted) {
    return;
  }

  if (MediaBuffer.getSecondsAhead(videoElement) <= PLAYER_CONFIG.MIN_STARTUP_BUFFER_SECONDS) {
    return;
  }

  try {
    await videoElement.play();
    stream.hasPlaybackStarted = true;
  } catch (error) {
    log("Unable to start playback:", error);
  }
}


// =========================================================================
// Stall recovery
// =========================================================================

// if a stall lasts too long, abort the active download so it can be retried lower
function scheduleStallRecovery() {
  clearStallRecoveryTimer();

  stallAbortTimerId = setTimeout(() => {
    stallAbortTimerId = null;

    if (isRebuffering && SegmentDownloader.abortActive()) {
      log("prolonged stall: aborted active segment download");
    }
  }, PLAYER_CONFIG.STALL_ABORT_TIMEOUT_MS);
}

function clearStallRecoveryTimer() {
  if (stallAbortTimerId !== null) {
    clearTimeout(stallAbortTimerId);
    stallAbortTimerId = null;
  }
}

function endRebuffering() {
  isRebuffering = false;

  clearStallRecoveryTimer();
  PlayerUI.showRebuffering(false);
}


// =========================================================================
// Playback events
// =========================================================================

function registerPlaybackEvents() {
  videoElement.addEventListener("waiting", () => {
    if (videoElement.paused || videoElement.ended || isRebuffering) {
      return;
    }

    isRebuffering = true;
    PlayerUI.showRebuffering(true);
    PlayerUI.setStatus("loading");

    if (videoElement.seeking) {
      log("Seeking — loading the new position.");
      return;
    }

    stallCount++;
    PlayerUI.showStalls(stallCount);
    scheduleStallRecovery();

    log(`Stall #${stallCount} — rebuffering.`);
  });

  videoElement.addEventListener("playing", () => {
    endRebuffering();

    PlayerUI.setStatus("playing");
    PlayerUI.updatePlayButton(videoElement);

    log("Playback resumed.");
  });

  videoElement.addEventListener("play", () => {
    PlayerUI.updatePlayButton(videoElement);

    if (videoElement.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) {
      PlayerUI.setStatus("playing");
    }
  });

  videoElement.addEventListener("pause", () => {
    endRebuffering();

    PlayerUI.updatePlayButton(videoElement);

    if (isPipelineStarted && !videoElement.ended) {
      PlayerUI.setStatus("paused");
    }
  });

  videoElement.addEventListener("ended", () => {
    endRebuffering();

    PlayerUI.setStatus("paused");
    PlayerUI.updatePlayButton(videoElement);

    log("Playback ended.");
  });

  videoElement.addEventListener("seeking", () => {
    if (!stream.hasPlaybackStarted) {
      return;
    }

    stream.isRecoveringFromSeek = true;

    if (MediaBuffer.getSecondsAhead(videoElement) > 0) {
      return;
    }

    stream.pendingSeekTime = videoElement.currentTime;
    SegmentDownloader.abortActive();

    log(`Seek to ${videoElement.currentTime.toFixed(1)}s (outside the buffer).`);
  });
}


// =========================================================================
// Initialization
// =========================================================================

// first click starts the pipeline; later clicks toggle play/pause
async function handlePlayButtonClick() {
  if (!isPipelineStarted) {
    isPipelineStarted = true;
    PlayerUI.setStatus("loading");

    try {
      await startStreaming();
    } catch (error) {
      log("Streaming error:", error);

      isPipelineStarted = false;
      endRebuffering();
      PlayerUI.stopBufferUpdates();
      PlayerUI.showError();
      PlayerUI.setStatus("idle");
    }

    return;
  }

  if (!videoElement.paused) {
    videoElement.pause();
    return;
  }

  if (videoElement.ended) {
    videoElement.currentTime = 0;
  }

  try {
    await videoElement.play();
  } catch (error) {
    log("Unable to resume playback:", error);
  }
}

function initializePlayer() {
  initControl();
  registerPlaybackEvents();
  PlayerUI.onPlayButtonClick(handlePlayButtonClick);

  log("Player initialized. Waiting for playback.");
}

initializePlayer();
