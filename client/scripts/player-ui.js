// player-ui.js — everything the player shows on the page (status, stats, switch log).

import { PLAYER_CONFIG } from "./config.js";
import { MediaBuffer } from "./media-buffer.js";

const elements = {
  playButton: document.getElementById("play-btn"),
  rebufferingOverlay: document.getElementById("rebuffering"),
  statusPill: document.getElementById("status"),
  statusLabel: document.getElementById("status-label"),
  quality: document.getElementById("stat-quality"),
  throughput: document.getElementById("stat-throughput"),
  buffer: document.getElementById("stat-buffer"),
  stalls: document.getElementById("stat-stalls"),
  switches: document.getElementById("stat-switches"),
};

const STATUS_LABELS = {
  idle: "Idle",
  loading: "Loading",
  playing: "Playing",
  paused: "Paused",
};

export class PlayerUI {
  static #bufferUpdateIntervalId = null;

  static onPlayButtonClick(handler) {
    elements.playButton.addEventListener("click", handler);
  }

  // status: "idle" | "loading" | "playing" | "paused"
  static setStatus(status) {
    elements.statusPill.className = `status status-${status}`;
    elements.statusLabel.textContent = STATUS_LABELS[status] || "Idle";
  }

  static updatePlayButton(videoElement) {
    elements.playButton.textContent = videoElement.paused ? "Play" : "Pause";
  }

  static showRebuffering(isVisible) {
    elements.rebufferingOverlay.classList.toggle("hidden", !isVisible);
  }

  static showQuality(representation) {
    const bitrateKbps = Math.round(representation.bandwidth / 1000);

    elements.quality.textContent = `${representation.height}p @ ${bitrateKbps} kbps`;
  }

  static showError() {
    elements.quality.textContent = "ERROR (see console)";
  }

  static showThroughput(throughputBps) {
    elements.throughput.textContent = PlayerUI.#formatBitrate(throughputBps / 1000);
  }

  static showStalls(stallCount) {
    elements.stalls.textContent = String(stallCount);
  }

  static startBufferUpdates(videoElement) {
    PlayerUI.stopBufferUpdates();

    PlayerUI.#bufferUpdateIntervalId = setInterval(() => {
      elements.buffer.textContent = `${MediaBuffer.getSecondsAhead(videoElement).toFixed(1)} s`;
    }, PLAYER_CONFIG.BUFFER_POLL_INTERVAL_MS);
  }

  static stopBufferUpdates() {
    if (PlayerUI.#bufferUpdateIntervalId !== null) {
      clearInterval(PlayerUI.#bufferUpdateIntervalId);
      PlayerUI.#bufferUpdateIntervalId = null;
    }
  }

  static renderSwitches(switchHistory) {
    if (switchHistory.length === 0) {
      elements.switches.innerHTML = `<div class="empty">No switches yet.</div>`;
      return;
    }

    elements.switches.innerHTML = switchHistory
      .map(qualitySwitch => {
        const isUpgrade = qualitySwitch.direction === "UP";

        const directionClass = isUpgrade ? "sw-up" : "sw-down";
        const directionArrow = isUpgrade ? "&uarr;" : "&darr;";

        return `
          <div class="sw ${directionClass}">
            <span class="sw-icon">${directionArrow}</span>
            <span class="sw-main">${qualitySwitch.fromHeight}p &rarr; ${qualitySwitch.toHeight}p</span>
            <span class="sw-tp">${PlayerUI.#formatBitrate(qualitySwitch.throughputAtSwitchKbps)}</span>
            <span class="sw-time">${qualitySwitch.time}</span>
          </div>
        `;
      })
      .join("");
  }

  static #formatBitrate(bitrateKbps) {
    return bitrateKbps >= 1000
      ? `${(bitrateKbps / 1000).toFixed(1)} Mbps`
      : `${Math.round(bitrateKbps)} kbps`;
  }
}
