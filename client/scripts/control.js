// control.js — bandwidth limit configuration and UI synchronization.

// =========================================================================
// Configuration
// =========================================================================

const CONTROL_CONFIG = {
  API_URL: "/control/cap",
  MIN_BANDWIDTH_KBPS: 100,
  REFRESH_INTERVAL_MS: 2000,
};


// =========================================================================
// DOM references
// =========================================================================

const bandwidthDisplay = document.getElementById("cap-display");
const customBandwidthInput = document.getElementById("custom-kbps");
const applyCustomButton = document.getElementById("apply-custom");
const presetButtons = document.querySelectorAll("button[data-rate]");


// =========================================================================
// API communication
// =========================================================================

async function fetchBandwidthLimit() {
  const response = await fetch(CONTROL_CONFIG.API_URL);

  if (!response.ok) {
    throw new Error(`Failed to fetch bandwidth limit: HTTP ${response.status}`);
  }

  const responseBody = await response.json();

  return responseBody.rate_bps;
}

async function setBandwidthLimit(bandwidthLimitBps) {
  const response = await fetch(CONTROL_CONFIG.API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      rate_bps: bandwidthLimitBps
    }),
  });

  if (!response.ok) {
    throw new Error(`Failed to set bandwidth limit: HTTP ${response.status}`);
  }
}


// =========================================================================
// UI updates
// =========================================================================

function formatBandwidthLimit(bandwidthLimitBps) {
  if (bandwidthLimitBps === null) {
    return "Unlimited";
  }

  if (bandwidthLimitBps >= 1_000_000) {
    return `${(bandwidthLimitBps / 1_000_000).toFixed(2)} Mbps`;
  }

  return `${Math.round(bandwidthLimitBps / 1000)} kbps`;
}

function updateActivePreset(bandwidthLimitBps) {
  const activeRateValue = String(bandwidthLimitBps);

  for (const presetButton of presetButtons) {
    const isActive = presetButton.dataset.rate === activeRateValue;

    presetButton.classList.toggle("active", isActive);
  }
}

function updateBandwidthDisplay(bandwidthLimitBps) {
  bandwidthDisplay.textContent = formatBandwidthLimit(bandwidthLimitBps);

  updateActivePreset(bandwidthLimitBps);
}

async function refreshBandwidthLimit() {
  try {
    const bandwidthLimitBps = await fetchBandwidthLimit();

    updateBandwidthDisplay(bandwidthLimitBps);
  } catch (error) {
    console.error("[control] Failed to refresh bandwidth limit:", error);
  }
}

async function applyBandwidthLimit(bandwidthLimitBps) {
  try {
    await setBandwidthLimit(bandwidthLimitBps);
    await refreshBandwidthLimit();
  } catch (error) {
    console.error("[control] Failed to apply bandwidth limit:", error);
  }
}


// =========================================================================
// Event handling
// =========================================================================

function registerPresetButtonEvents() {
  for (const presetButton of presetButtons) {
    presetButton.addEventListener("click", () => {
      const rateValue = presetButton.dataset.rate;

      const bandwidthLimitBps = rateValue === "null" ? null : Number(rateValue);

      applyBandwidthLimit(bandwidthLimitBps);
    });
  }
}

function handleCustomBandwidthSubmit() {
  const bandwidthLimitKbps = customBandwidthInput.valueAsNumber;

  const isValidBandwidth =
    Number.isFinite(bandwidthLimitKbps) &&
    Number.isInteger(bandwidthLimitKbps) &&
    bandwidthLimitKbps >= CONTROL_CONFIG.MIN_BANDWIDTH_KBPS;

  if (!isValidBandwidth) {
    customBandwidthInput.focus();
    customBandwidthInput.select();
    return;
  }

  const bandwidthLimitBps = bandwidthLimitKbps * 1000;

  applyBandwidthLimit(bandwidthLimitBps);
}

function registerCustomBandwithEvents() {
  applyCustomButton.addEventListener("click", handleCustomBandwidthSubmit);
  customBandwidthInput.addEventListener("keydown", e => {
    if (e.key === "Enter") {
      handleCustomBandwidthSubmit();
    }
  })
}


// =========================================================================
// Initialization
// =========================================================================

export function initControl() {
  registerPresetButtonEvents();
  registerCustomBandwithEvents();

  // load the current bandwidth from server
  refreshBandwidthLimit();

  // update UI made by other clients
  window.setInterval(
    refreshBandwidthLimit,
    CONTROL_CONFIG.REFRESH_INTERVAL_MS
  );
}
