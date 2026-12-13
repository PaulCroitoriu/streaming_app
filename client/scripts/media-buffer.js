// media-buffer.js — Media Source Extensions plumbing and buffer measurements.

import { PLAYER_CONFIG } from "./config.js";

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export class MediaBuffer {
  // attach a MediaSource to the <video> element and create one SourceBuffer per track
  static async createMediaSource(videoElement, videoRepresentation, audioRepresentation) {
    const mediaSource = new MediaSource();

    const sourceOpenPromise = new Promise(resolve => {
      mediaSource.addEventListener("sourceopen", resolve, { once: true });
    });

    videoElement.src = URL.createObjectURL(mediaSource);

    await sourceOpenPromise;

    const videoSourceBuffer = mediaSource.addSourceBuffer(videoRepresentation.getSourceBufferMimeType());
    const audioSourceBuffer = audioRepresentation
      ? mediaSource.addSourceBuffer(audioRepresentation.getSourceBufferMimeType())
      : null;

    return { mediaSource, videoSourceBuffer, audioSourceBuffer };
  }

  // SourceBuffer.appendBuffer() is asynchronous but does not return a Promise.
  static append(sourceBuffer, segmentBytes) {
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        sourceBuffer.removeEventListener("updateend", onUpdateEnd);
        sourceBuffer.removeEventListener("error", onError);
        sourceBuffer.removeEventListener("abort", onAbort);
      };
      const onUpdateEnd = () => { cleanup(); resolve(); };
      const onError = (e) => { cleanup(); reject(e); };
      const onAbort = (e) => { cleanup(); reject(e); };

      sourceBuffer.addEventListener("updateend", onUpdateEnd);
      sourceBuffer.addEventListener("error", onError);
      sourceBuffer.addEventListener("abort", onAbort);

      try {
        sourceBuffer.appendBuffer(segmentBytes);
      } catch (e) {
        cleanup();
        reject(e);
      }
    });
  }

  // playable buffer duration ahead of the current playback position
  static getSecondsAhead(videoElement) {
    const currentTime = videoElement.currentTime;
    const bufferedRanges = videoElement.buffered;

    for (let i = 0; i < bufferedRanges.length; i++) {
      const rangeStart = bufferedRanges.start(i);
      const rangeEnd = bufferedRanges.end(i);

      if (currentTime >= rangeStart && currentTime < rangeEnd) {
        return rangeEnd - currentTime;
      }
    }

    return 0;
  }

  // resolve once the buffer has room for another segment
  static async waitForCapacity(videoElement) {
    while (MediaBuffer.getSecondsAhead(videoElement) >= PLAYER_CONFIG.TARGET_BUFFER_SECONDS) {
      await delay(PLAYER_CONFIG.BUFFER_POLL_INTERVAL_MS);
    }
  }
}
