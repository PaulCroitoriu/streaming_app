// abr.js — adaptive bitrate decisions.

// ABR policy uses hysteresis: downgrade immediately when necessary,
// but upgrade only after consecutive favourable throughput estimates.
export const ABR_CONFIG = {
  BANDWIDTH_SAFETY_FACTOR: 0.85,
  UPGRADE_THRESHOLD_RATIO: 1.5,
  REQUIRED_UPGRADE_SAMPLES: 2,
  MIN_UPGRADE_BUFFER_SECONDS: 10,
  CRITICAL_BUFFER_SECONDS: 5,

  EWMA_ALPHA_DECREASE: 0.8,
  EWMA_ALPHA_INCREASE: 0.3,

  MAX_SWITCH_HISTORY_SIZE: 6
};

export class AbrController {
  constructor() {
    this.estimatedThroughputBps = 0;
    this.consecutiveUpgradeSamples = 0;
    this.qualitySwitchHistory = [];
  }

  updateThroughputEstimate(measuredThroughputBps) {
    if (this.estimatedThroughputBps === 0) {
      this.estimatedThroughputBps = measuredThroughputBps;
      return this.estimatedThroughputBps;
    }

    const isThroughputDecresing = measuredThroughputBps < this.estimatedThroughputBps;

    const alpha = isThroughputDecresing
      ? ABR_CONFIG.EWMA_ALPHA_DECREASE
      : ABR_CONFIG.EWMA_ALPHA_INCREASE;

    // EWMA: Sₜ = α × xₜ + (1 − α) × Sₜ₋₁
    this.estimatedThroughputBps = alpha * measuredThroughputBps + (1 - alpha) * this.estimatedThroughputBps;

    return this.estimatedThroughputBps;
  }

  #findSustainableRepresentationIndex(
    representations,
    audioBitrateBps = 0
  ) {
    const availableBandwidthBps = this.estimatedThroughputBps * ABR_CONFIG.BANDWIDTH_SAFETY_FACTOR;

    for (let index = representations.length - 1; index >= 0; index--) {
      const totalBitrateBps = representations[index].bandwidth + audioBitrateBps;

      if (totalBitrateBps <= availableBandwidthBps) {
        return index;
      }
    }

    return 0;
  }

  selectEmergencyRepresentationIndex(
    currentIndex,
    representations,
    audioBitrateBps = 0
  ) {
    this.consecutiveUpgradeSamples = 0;

    // drop at least one level, or further if throughput cannot sustain it
    const sustainableIndex = this.#findSustainableRepresentationIndex(representations, audioBitrateBps);
    return Math.max(0, Math.min(currentIndex - 1, sustainableIndex));
  }

  selectRepresentationIndex(
    currentIndex,
    representations,
    bufferedSecondsAhead,
    isPlaybackStarted,
    audioBitrateBps = 0
  ) {
    const canDowgrade = currentIndex > 0;
    const canUpgrade = currentIndex < representations.length - 1;

    // 1. emergency downgrade: playback buffer is critically low
    // skipped during startup, when a small buffer is expected
    const isBufferCritical = bufferedSecondsAhead < ABR_CONFIG.CRITICAL_BUFFER_SECONDS;

    if (canDowgrade && isPlaybackStarted && isBufferCritical) {
      return this.selectEmergencyRepresentationIndex(currentIndex, representations, audioBitrateBps);
    }

    // 2. downgrade directly to the highest sustainable quality
    const sustainableIndex = this.#findSustainableRepresentationIndex(representations, audioBitrateBps);

    if (sustainableIndex < currentIndex) {
      this.consecutiveUpgradeSamples = 0;
      return sustainableIndex;
    }

    // 3. check if an upgrade is possible
    const hasSufficientBuffer = bufferedSecondsAhead > ABR_CONFIG.MIN_UPGRADE_BUFFER_SECONDS;
    if (!canUpgrade || !hasSufficientBuffer) {
      this.consecutiveUpgradeSamples = 0;
      return currentIndex;
    }

    // 4. check whether the throughput can sustain the next quality level 
    const nextRepresentation = representations[currentIndex + 1];
    const requiredThroughputBps = (nextRepresentation.bandwidth + audioBitrateBps) * ABR_CONFIG.UPGRADE_THRESHOLD_RATIO;
    const hasSufficientThroughput = this.estimatedThroughputBps > requiredThroughputBps;

    if (!hasSufficientThroughput) {
      this.consecutiveUpgradeSamples = 0;
      return currentIndex;
    }

    // 5. require consecutive favorable samples before continue
    this.consecutiveUpgradeSamples++;

    if (this.consecutiveUpgradeSamples < ABR_CONFIG.REQUIRED_UPGRADE_SAMPLES) {
      return currentIndex;
    }

    this.consecutiveUpgradeSamples = 0;

    return currentIndex + 1;
  }

  recordQualitySwitch(previousRepresentation, newRepresentation) {
    const switchEntry = {
      time: new Date().toLocaleTimeString(),
      direction: newRepresentation.bandwidth > previousRepresentation.bandwidth ? "UP" : "DOWN",
      fromHeight: previousRepresentation.height,
      toHeight: newRepresentation.height,
      throughputAtSwitchKbps: Math.round(this.estimatedThroughputBps / 1000),
    };

    this.qualitySwitchHistory.push(switchEntry);

    if (this.qualitySwitchHistory.length > ABR_CONFIG.MAX_SWITCH_HISTORY_SIZE) {
      this.qualitySwitchHistory.shift();
    }

    return switchEntry;
  }
}
