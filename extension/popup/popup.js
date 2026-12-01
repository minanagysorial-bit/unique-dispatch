document.addEventListener("DOMContentLoaded", async () => {
  const portalUrlInput = document.getElementById("portal-url");
  const apiKeyInput = document.getElementById("api-key");
  const shiftSelect = document.getElementById("shift-select");
  const autoSyncToggle = document.getElementById("auto-sync-toggle");
  const pickupAlertInput = document.getElementById("pickup-alert-mins");
  const deliveryAlertInput = document.getElementById("delivery-alert-mins");
  const alertSoundSelect = document.getElementById("alert-sound-style");
  const statusBadge = document.getElementById("status-badge");
  const statusText = document.getElementById("status-text");
  const lastSyncTimeEl = document.getElementById("last-sync-time");
  const alertBox = document.getElementById("alert-box");

  const btnSave = document.getElementById("btn-save");
  const btnSyncNow = document.getElementById("btn-sync-now");
  const btnReplaceNow = document.getElementById("btn-replace-now");
  const btnClearBoard = document.getElementById("btn-clear-board");

  /**
   * Helper: Normalize user-entered Portal URL to prevent CORS preflight redirect errors
   */
  function normalizePortalUrl(rawUrl) {
    let url = (rawUrl || "https://www.uniquedispatch.com").trim();
    if (!url.startsWith("http://") && !url.startsWith("https://")) {
      if (url.includes("localhost") || url.startsWith("127.0.0.1")) {
        url = `http://${url}`;
      } else {
        url = `https://${url}`;
      }
    }
    // Upgrade http to https for remote domains
    if (url.startsWith("http://") && !url.includes("localhost") && !url.includes("127.0.0.1")) {
      url = url.replace(/^http:\/\//i, "https://");
    }
    // Enforce www. for uniquedispatch.com to avoid Vercel 308 Permanent Redirect on POST requests
    if (url.includes("uniquedispatch.com") && !url.includes("www.uniquedispatch.com")) {
      url = url.replace("uniquedispatch.com", "www.uniquedispatch.com");
    }
    return url.replace(/\/$/, "");
  }

  // Load stored configuration & sanitize immediately
  const config = await chrome.storage.local.get([
    "portalUrl",
    "apiKey",
    "currentShift",
    "autoSyncEnabled",
    "pickupAlertMinutes",
    "deliveryAlertMinutes",
    "alertSoundStyle",
    "lastSyncRecord",
    "lastDetectedTours",
  ]);

  const cleanPortalUrl = normalizePortalUrl(config.portalUrl || "https://www.uniquedispatch.com");
  portalUrlInput.value = cleanPortalUrl;
  const popupOpenPortalLink = document.getElementById("popup-open-portal");
  if (popupOpenPortalLink) popupOpenPortalLink.href = `${cleanPortalUrl}/portal`;
  apiKeyInput.value = config.apiKey || "ud_live_sync_8892f038c1a9";
  shiftSelect.value = config.currentShift || "morning";
  autoSyncToggle.checked = config.autoSyncEnabled !== false;
  if (pickupAlertInput) pickupAlertInput.value = String(config.pickupAlertMinutes || 210);
  if (deliveryAlertInput) deliveryAlertInput.value = String(config.deliveryAlertMinutes || 30);
  if (alertSoundSelect) alertSoundSelect.value = config.alertSoundStyle || "soft_chime";

  // Persist cleaned URL back to storage immediately if needed
  if (config.portalUrl !== cleanPortalUrl) {
    await chrome.storage.local.set({ portalUrl: cleanPortalUrl });
  }

  if (config.lastSyncRecord && config.lastSyncRecord.lastSyncedAt) {
    const d = new Date(config.lastSyncRecord.lastSyncedAt);
    lastSyncTimeEl.innerText = `${d.toLocaleTimeString()} (${config.lastSyncRecord.totalLoads || 0} loads)`;
  }

  if (Array.isArray(config.lastDetectedTours) && config.lastDetectedTours.length > 0) {
    renderDetectedTours(config.lastDetectedTours);
  }

  // Test Connectivity
  function checkConnectivity() {
    statusBadge.className = "badge badge-checking";
    statusText.innerText = "Checking...";

    const cleanUrl = normalizePortalUrl(portalUrlInput.value);

    try {
      chrome.runtime.sendMessage(
        {
          type: "TEST_CONNECTION",
          portalUrl: cleanUrl,
          apiKey: apiKeyInput.value.trim(),
        },
        (res) => {
          const err = chrome.runtime.lastError;
          if (!err && res && res.success && res.data && (res.data.status === 200 || res.data.ok)) {
            statusBadge.className = "badge badge-connected";
            statusText.innerText = "Connected 🟢";
          } else {
            statusBadge.className = "badge badge-disconnected";
            statusText.innerText = "Offline 🔴";
          }
        }
      );
    } catch (e) {
      statusBadge.className = "badge badge-disconnected";
      statusText.innerText = "Offline 🔴";
    }
  }

  checkConnectivity();

  function showAlert(msg, isSuccess = true) {
    alertBox.innerText = msg;
    alertBox.className = `alert-box ${isSuccess ? "alert-success" : "alert-error"}`;
    setTimeout(() => {
      alertBox.className = "alert-box hidden";
    }, 4500);
  }

  // Save Settings
  btnSave.addEventListener("click", async () => {
    const portalUrl = normalizePortalUrl(portalUrlInput.value);
    const apiKey = apiKeyInput.value.trim();
    const currentShift = shiftSelect.value;
    const autoSyncEnabled = autoSyncToggle.checked;
    const pickupAlertMinutes = Math.max(5, Math.min(1440, parseInt(pickupAlertInput?.value || "210", 10) || 210));
    const deliveryAlertMinutes = Math.max(1, Math.min(360, parseInt(deliveryAlertInput?.value || "30", 10) || 30));
    const alertSoundStyle = alertSoundSelect?.value || "soft_chime";

    portalUrlInput.value = portalUrl;
    const popupOpenPortalLink = document.getElementById("popup-open-portal");
    if (popupOpenPortalLink) popupOpenPortalLink.href = `${portalUrl}/portal`;

    await chrome.storage.local.set({
      portalUrl,
      apiKey,
      currentShift,
      autoSyncEnabled,
      pickupAlertMinutes,
      deliveryAlertMinutes,
      alertSoundStyle,
    });

    showAlert("✓ Configuration & alert windows saved!");
    checkConnectivity();
  });

  // Render detected tours preview
  function renderDetectedTours(tours) {
    const listEl = document.getElementById("detected-tours-list");
    const countBadge = document.getElementById("detected-count-badge");
    if (!listEl || !countBadge) return;

    if (!Array.isArray(tours) || tours.length === 0) {
      countBadge.innerText = "0 Captured";
      countBadge.style.color = "#94a3b8";
      listEl.innerHTML = `<div style="color:#64748b; font-style:italic;">No active tours captured on the Relay screen.</div>`;
      return;
    }

    countBadge.innerText = `${tours.length} Captured`;
    countBadge.style.color = "#38bdf8";

    listEl.innerHTML = tours
      .map((t, idx) => {
        const pDate = new Date(t.pickupTime);
        const isTomorrow = pDate.getDate() === new Date(Date.now() + 24 * 3600 * 1000).getDate();
        const dateTag = isTomorrow ? "Tomorrow" : `${pDate.getMonth() + 1}/${pDate.getDate()}`;
        const stopsBadge = t.stops && t.stops.length > 2 ? `<span style="color:#fb923c; font-weight:800; font-size:8px;">⚡ ${t.stops.length} Stops</span>` : "";

        return `
        <div style="background:#050914; padding:6px 8px; border-radius:6px; border:1px solid #1e293b; display:flex; justify-content:space-between; align-items:center;">
          <div style="display:flex; align-items:center; gap:6px;">
            <span style="background:#ea580c; color:#fff; font-weight:900; font-size:9px; padding:1px 5px; border-radius:4px;">#${idx + 1}</span>
            <div>
              <div style="font-family:monospace; font-weight:800; color:#fb923c;">${t.vrid}</div>
              <div style="font-size:9px; color:#94a3b8;">${t.originFacilityCode || t.originCity} ➔ ${t.destFacilityCode || t.destCity}</div>
            </div>
          </div>
          <div style="text-align:right;">
            <div style="color:#34d399; font-weight:800;">${t.rateUSD > 0 ? `$${t.rateUSD.toLocaleString()}` : "TBD"}</div>
            <div style="display:flex; gap:4px; justify-content:flex-end; align-items:center;">
              ${stopsBadge}
              <span style="font-size:8px; color:#38bdf8; font-weight:700;">📅 ${dateTag}</span>
            </div>
          </div>
        </div>
      `;
      })
      .join("");
  }

  // Poll detected tours from active Amazon Relay tab & service worker cache
  async function fetchActiveRelayTours() {
    try {
      // 1. Check background service worker cache first
      chrome.runtime.sendMessage({ type: "GET_LATEST_CACHED_TOURS" }, (res) => {
        const err = chrome.runtime.lastError;
        if (!err && res && Array.isArray(res.tours) && res.tours.length > 0) {
          renderDetectedTours(res.tours);
        }
      });

      // 2. Query active Amazon Relay tab
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab && tab.id && tab.url && (tab.url.includes("relay.amazon") || tab.url.includes("amazon.com/relay") || tab.url.includes("amazon.com/carrier"))) {
        chrome.tabs.sendMessage(tab.id, { type: "GET_DETECTED_TOURS" }, (res) => {
          const err = chrome.runtime.lastError;
          if (!err && res && Array.isArray(res.tours) && res.tours.length > 0) {
            renderDetectedTours(res.tours);
          }
        });
      }
    } catch (e) {}
  }

  fetchActiveRelayTours();

  // Reusable Extract & Dispatch Helper
  async function executeExtraction(mode = "upsert") {
    const isReplace = mode === "replace_all";
    const targetBtn = isReplace ? btnReplaceNow : btnSyncNow;
    if (targetBtn) {
      targetBtn.disabled = true;
      targetBtn.innerText = isReplace ? "Replacing..." : "Extracting...";
    }

    const finishButton = () => {
      if (btnSyncNow) {
        btnSyncNow.disabled = false;
        btnSyncNow.innerText = "⚡ Sync Active Relay Screen";
      }
      if (btnReplaceNow) {
        btnReplaceNow.disabled = false;
        btnReplaceNow.innerText = "🔄 Replace All";
      }
    };

    try {
      let targetTab = null;

      try {
        const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (activeTab && activeTab.url && (activeTab.url.includes("relay.amazon") || activeTab.url.includes("amazon.com/relay") || activeTab.url.includes("amazon.com/carrier"))) {
          targetTab = activeTab;
        }
      } catch (tabErr) {}

      if (!targetTab) {
        try {
          const relayTabs = await chrome.tabs.query({ url: ["https://relay.amazon.com/*", "https://*.relay.amazon.com/*", "https://*.amazon.com/*"] });
          const match = relayTabs.find((t) => t.url && (t.url.includes("relay.amazon") || t.url.includes("/tours") || t.url.includes("/trips") || t.url.includes("/loadboard") || t.url.includes("/carrier")));
          if (match) {
            targetTab = match;
          } else if (relayTabs.length > 0) {
            targetTab = relayTabs[0];
          }
        } catch (tabErr2) {}
      }

      if (!targetTab) {
        finishButton();
        showAlert("⚠️ No open Amazon Relay tab found. Please open https://relay.amazon.com/trips or /tours first.", false);
        return;
      }

      chrome.tabs.sendMessage(targetTab.id, { type: "EXTRACT_NOW", mode: mode }, async (res) => {
        const lastErr = chrome.runtime.lastError;
        const hasError = Boolean(lastErr) || !res;

        if (hasError) {
          if (chrome.scripting && typeof chrome.scripting.executeScript === "function") {
            try {
              await chrome.scripting.executeScript({
                target: { tabId: targetTab.id, allFrames: true },
                files: ["content/content-script.js"],
              });
              setTimeout(() => {
                chrome.tabs.sendMessage(targetTab.id, { type: "EXTRACT_NOW", mode: mode }, (res2) => {
                  finishButton();
                  if (res2 && Array.isArray(res2.tours) && res2.tours.length > 0) {
                    renderDetectedTours(res2.tours);
                    showAlert(`✓ Synced ${res2.count || 0} tours from Amazon Relay!`);
                  } else {
                    showAlert("⚠️ Please refresh (F5) the Amazon Relay tab once to attach sync.", false);
                  }
                });
              }, 400);
            } catch (injErr) {
              finishButton();
              showAlert("⚠️ Please refresh (F5) the Amazon Relay tab once to attach sync.", false);
            }
          } else {
            finishButton();
            showAlert("⚠️ Please refresh (F5) the Amazon Relay tab once to attach sync.", false);
          }
        } else {
          finishButton();
          if (res && Array.isArray(res.tours)) {
            renderDetectedTours(res.tours);
          }
          const count = res?.count || 0;
          if (count > 0) {
            const actionMsg = isReplace ? "Replaced all tours in portal with" : "Synced";
            showAlert(`✓ ${actionMsg} ${count} active Relay tours!`);
          } else {
            showAlert("ℹ️ 0 active tours detected on screen. Open https://relay.amazon.com/trips", false);
          }
        }

        setTimeout(async () => {
          const updated = await chrome.storage.local.get(["lastSyncRecord"]);
          if (updated.lastSyncRecord && updated.lastSyncRecord.lastSyncedAt) {
            const d = new Date(updated.lastSyncRecord.lastSyncedAt);
            lastSyncTimeEl.innerText = `${d.toLocaleTimeString()} (${updated.lastSyncRecord.totalLoads || 0} loads)`;
          }
        }, 800);
      });
    } catch (e) {
      finishButton();
      showAlert("⚠️ Please refresh (F5) the Amazon Relay tab once.", false);
    }
  }

  // 1. Manual Sync (Upsert)
  btnSyncNow.addEventListener("click", () => executeExtraction("upsert"));

  // 2. Replace All (Purge missing loads)
  if (btnReplaceNow) {
    btnReplaceNow.addEventListener("click", () => executeExtraction("replace_all"));
  }

  // 3. Clear Board
  if (btnClearBoard) {
    btnClearBoard.addEventListener("click", async () => {
      if (!confirm("Are you sure you want to clear all loads from the Unique Dispatch Operations Board?")) {
        return;
      }
      btnClearBoard.disabled = true;
      btnClearBoard.innerText = "Clearing...";

      chrome.runtime.sendMessage({ type: "CLEAR_ALL_PORTAL_LOADS" }, (res) => {
        btnClearBoard.disabled = false;
        btnClearBoard.innerText = "🗑️ Clear Board";
        const err = chrome.runtime.lastError;
        if (!err && res && res.success) {
          lastSyncTimeEl.innerText = "Board cleared";
          renderDetectedTours([]);
          showAlert("✓ Cleared all loads from Operations Board!");
        } else {
          showAlert("⚠️ Failed to clear board. Check portal connection.", false);
        }
      });
    });
  }
});
