// segment-downloader.js — segment downloads with throughput measurement and
// early abort of downloads that would empty the playback buffer.

import { PLAYER_CONFIG } from "./config.js";
import { MediaBuffer } from "./media-buffer.js";

function log(...args) {
  console.log("[player]", ...args);
}

export class SegmentDownloader {
  // the download that stall recovery is allowed to abort (null when none)
  static activeController = null;

  // abort the active abortable download; returns whether there was one
  static abortActive() {
    if (!SegmentDownloader.activeController) {
      return false;
    }

    SegmentDownloader.activeController.abort();
    return true;
  }

  // download a segment while monitoring its progress and throughput.
  // `context` (video segments only) enables the abort monitor.
  static async download(segmentUrl, { abortable = true, context = null } = {}) {
    const abortController = new AbortController();

    const progress = {
      downloadedBytes: 0,
      totalBytes: 0,
      startTime: performance.now(),
      consecutiveRiskChecks: 0,
      abortReason: null,
    };

    let monitorIntervalId = null;

    if (abortable) {
      SegmentDownloader.activeController = abortController;
    }

    try {
      const response = await fetch(segmentUrl, { signal: abortController.signal });

      if (!response.ok) {
        throw new Error(`HTTP ${response.status} on ${segmentUrl}`);
      }

      // prefer the actual segment size provided by the server
      const contentLength = Number(response.headers.get("Content-Length"));

      progress.totalBytes = contentLength > 0
        ? contentLength
        : context?.estimatedSegmentBytes ?? 0;

      // monitor video downloads that can be retried at a lower quality
      if (abortable && context && progress.totalBytes > 0) {
        monitorIntervalId = setInterval(
          () => SegmentDownloader.#checkProgress(progress, context, abortController),
          PLAYER_CONFIG.DOWNLOAD_MONITOR_INTERVAL_MS
        );
      }

      const segmentBytes = await SegmentDownloader.#readBody(response, progress);

      return {
        segmentBytes,
        measuredThroughputBps: SegmentDownloader.#measureThroughput(progress),
        wasAborted: false,
        abortReason: null,
      };
    } catch (error) {
      if (abortController.signal.aborted) {
        return {
          segmentBytes: null,
          measuredThroughputBps: SegmentDownloader.#measureThroughput(progress),
          wasAborted: true,
          abortReason: progress.abortReason ?? "stall-recovery",
        };
      }

      throw error;
    } finally {
      if (monitorIntervalId !== null) {
        clearInterval(monitorIntervalId);
      }

      if (SegmentDownloader.activeController === abortController) {
        SegmentDownloader.activeController = null;
      }
    }
  }

  static async downloadAndAppend(segmentUrl, sourceBuffer, options = {}) {
    const downloadResult = await SegmentDownloader.download(segmentUrl, options);

    if (!downloadResult.wasAborted) {
      await MediaBuffer.append(sourceBuffer, downloadResult.segmentBytes);
    }

    return downloadResult;
  }

  // initialization segments carry codec and track metadata; never aborted
  static async appendInitSegment(representation, sourceBuffer) {
    await SegmentDownloader.downloadAndAppend(
      representation.getInitializationSegmentUrl(),
      sourceBuffer,
      { abortable: false }
    );
  }

  // -----------------------------------------------------------------------
  // internals
  // -----------------------------------------------------------------------

  // read the response progressively, so the monitor sees bytes as they arrive
  static async #readBody(response, progress) {
    const reader = response.body.getReader();
    const chunks = [];

    while (true) {
      const { done, value } = await reader.read();

      if (done) {
        break;
      }

      chunks.push(value);
      progress.downloadedBytes += value.byteLength;
    }

    // combine all downloaded chunks into a single buffer
    const segmentBytes = new Uint8Array(progress.downloadedBytes);
    let offset = 0;

    for (const chunk of chunks) {
      segmentBytes.set(chunk, offset);
      offset += chunk.byteLength;
    }

    return segmentBytes;
  }

  static #measureThroughput(progress) {
    const elapsedSeconds = (performance.now() - progress.startTime) / 1000;

    return (progress.downloadedBytes * 8) / Math.max(elapsedSeconds, 0.001);
  }

  // runs every DOWNLOAD_MONITOR_INTERVAL_MS while a video segment downloads
  static #checkProgress(progress, context, abortController) {
    const elapsedSeconds = (performance.now() - progress.startTime) / 1000;

    if (elapsedSeconds < PLAYER_CONFIG.MIN_DOWNLOAD_SAMPLE_SECONDS) {
      return;
    }

    if (progress.downloadedBytes >= progress.totalBytes) {
      return;
    }

    const measuredThroughputBps = (progress.downloadedBytes * 8) / elapsedSeconds;
    const isStartup = !context.isPlaybackStarted;

    // after startup, a paused video is not consuming its playback buffer
    if (!isStartup && context.videoElement.paused) {
      return;
    }

    const bufferedSecondsAhead = MediaBuffer.getSecondsAhead(context.videoElement);

    const isDownloadAtRisk = isStartup
      ? SegmentDownloader.#isStartupTooSlow(progress, measuredThroughputBps, elapsedSeconds)
      : SegmentDownloader.#isBufferAtRisk(progress, measuredThroughputBps, context, bufferedSecondsAhead);

    if (!isDownloadAtRisk) {
      progress.consecutiveRiskChecks = 0;
      return;
    }

    progress.consecutiveRiskChecks++;

    // startup and a nearly empty buffer cannot wait; otherwise the risk must persist,
    // so a short bandwidth dip is absorbed by the buffer
    const isBufferLow = bufferedSecondsAhead < PLAYER_CONFIG.LOW_BUFFER_SECONDS;

    const requiredRiskChecks = isStartup || isBufferLow
      ? 1
      : PLAYER_CONFIG.ABORT_CONFIRMATION_CHECKS;

    if (progress.consecutiveRiskChecks < requiredRiskChecks) {
      return;
    }

    progress.abortReason = isStartup ? "slow-startup" : "buffer-risk";

    log(
      `Abandoning slow download (${progress.abortReason}): ` +
      `${Math.round(measuredThroughputBps / 1000)} kbps, ` +
      `${bufferedSecondsAhead.toFixed(1)}s buffered, ` +
      `${progress.consecutiveRiskChecks} risky checks`
    );

    abortController.abort();
  }

  // would finishing this download empty the buffer, while a retry at the
  // lowest quality would be faster?
  static #isBufferAtRisk(progress, measuredThroughputBps, context, bufferedSecondsAhead) {
    if (measuredThroughputBps <= 0) {
      return false;
    }

    const remainingBytes = Math.max(0, progress.totalBytes - progress.downloadedBytes);
    const estimatedRemainingSeconds = (remainingBytes * 8) / measuredThroughputBps;

    // estimate the size of the same segment at the lowest quality
    const bitrateRatio = context.lowestRepresentation.bandwidth / context.currentRepresentation.bandwidth;
    const estimatedLowerSegmentBytes = progress.totalBytes * bitrateRatio;
    const estimatedRetrySeconds = (estimatedLowerSegmentBytes * 8) / measuredThroughputBps;

    // estimate the time required to download the next audio segment
    const estimatedAudioDownloadSeconds = (context.audioBitrateBps * 2) / measuredThroughputBps;

    const availableDownloadSeconds = Math.max(
      0,
      bufferedSecondsAhead - PLAYER_CONFIG.DOWNLOAD_SAFETY_MARGIN_SECONDS
    );

    const isBufferAtRisk = estimatedRemainingSeconds + estimatedAudioDownloadSeconds > availableDownloadSeconds;
    const isRetryFaster = estimatedRetrySeconds < estimatedRemainingSeconds;

    return isBufferAtRisk && isRetryFaster;
  }

  // during startup the buffer is not being consumed yet, so the only concern
  // is startup delay: abandon a segment that would take too long to arrive
  static #isStartupTooSlow(progress, measuredThroughputBps, elapsedSeconds) {
    if (measuredThroughputBps <= 0) {
      return false;
    }

    const remainingBytes = Math.max(0, progress.totalBytes - progress.downloadedBytes);
    const estimatedRemainingSeconds = (remainingBytes * 8) / measuredThroughputBps;

    return elapsedSeconds + estimatedRemainingSeconds > PLAYER_CONFIG.STARTUP_MAX_SEGMENT_SECONDS;
  }
}
