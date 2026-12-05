/**
 * Unique Dispatch - Relay Sync Engine Background Service Worker (Manifest V3)
 * Coordinates secure, rate-limited telemetry between Amazon Relay and the Operations Portal.
 */

const DEFAULT_CONFIG = {
  portalUrl: "https://www.uniquedispatch.com",
  apiKey: "ud_live_sync_8892f038c1a9",
  currentShift: "morning",
  autoSyncEnabled: true,
  syncIntervalMinutes: 30,
};

function normalizePortalUrl(rawUrl) {
  let url = (rawUrl || DEFAULT_CONFIG.portalUrl).trim();
  if (!url.startsWith("http://") && !url.startsWith("https://")) {
    if (url.includes("localhost") || url.startsWith("127.0.0.1")) {
      url = `http://${url}`;
    } else {
      url = `https://${url}`;
    }
  }
  if (url.startsWith("http://") && !url.includes("localhost") && !url.includes("127.0.0.1")) {
    url = url.replace(/^http:\/\//i, "https://");
  }
  // Enforce www. for uniquedispatch.com to avoid Vercel 308 Permanent Redirect on POST requests
  if (url.includes("uniquedispatch.com") && !url.includes("www.uniquedispatch.com")) {
    url = url.replace("uniquedispatch.com", "www.uniquedispatch.com");
  }
  return url.replace(/\/$/, "");
}

// Initialize settings on install or reload
chrome.runtime.onInstalled.addListener(async () => {
  const existing = await chrome.storage.local.get(Object.keys(DEFAULT_CONFIG));
  const normalizedUrl = normalizePortalUrl(existing.portalUrl || DEFAULT_CONFIG.portalUrl);
  const toSave = { ...DEFAULT_CONFIG, ...existing, portalUrl: normalizedUrl, syncIntervalMinutes: 30 };
  await chrome.storage.local.set(toSave);

  // Setup periodic sync alarm
  chrome.alarms.create("periodic_relay_sync", {
    periodInMinutes: toSave.syncIntervalMinutes || 30,
  });

  console.log("🚚 [Unique Dispatch Engine] Service Worker Initialized at:", normalizedUrl);
});

// Alarm trigger for periodic refresh check
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === "periodic_relay_sync") {
    const config = await chrome.storage.local.get(["autoSyncEnabled"]);
    if (config.autoSyncEnabled !== false) {
      triggerContentSyncOnActiveTab("upsert", false);
    }
  }
});

// Last synced payload hash & timestamp persisted in chrome.storage.local (survives MV3 Service Worker sleep)
let lastPayloadHash = "";
let lastPortalSyncAt = 0;
const AUTO_SYNC_COOLDOWN_MS = 29 * 60 * 1000; // Strict 30-min cadence for automatic background portal POSTs

function simpleHash(str) {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = (hash << 5) - hash + str.charCodeAt(i);
    hash |= 0;
  }
  return String(hash);
}

// In-memory cache of latest detected tours
let latestCapturedTours = [];

// Message Dispatcher
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === "RELAY_TOURS_DETECTED") {
    if (Array.isArray(message.payload) && message.payload.length > 0) {
      latestCapturedTours = message.payload;
      try {
        chrome.storage.local.set({ lastDetectedTours: latestCapturedTours });
      } catch (e) {}
    }
    handleRelayToursSync(message.payload, message.mode || "upsert", Boolean(message.isManual))
      .then((res) => sendResponse({ success: true, result: res }))
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true; // Keep message channel open for async response
  }

  if (message.type === "GET_LATEST_CACHED_TOURS") {
    sendResponse({ count: latestCapturedTours.length, tours: latestCapturedTours });
    return false;
  }

  if (message.type === "CLEAR_ALL_PORTAL_LOADS") {
    latestCapturedTours = [];
    try {
      chrome.storage.local.set({ lastDetectedTours: [] });
    } catch (e) {}
    clearAllPortalLoads()
      .then((res) => sendResponse({ success: true, result: res }))
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.type === "TEST_CONNECTION") {
    testPortalConnection(message.portalUrl, message.apiKey)
      .then((res) => sendResponse({ success: true, data: res }))
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.type === "TRIGGER_MANUAL_SYNC") {
    triggerContentSyncOnActiveTab(message.mode || "upsert", true)
      .then(() => sendResponse({ success: true }))
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.type === "SCAN_SISTER_TAB") {
    scanSisterRelayTabInBackground(message.targetUrl, sender?.tab?.id)
      .then((res) => sendResponse({ success: true, ...res }))
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }
});

/**
 * Fallback Dual-Tab Scanner via Chrome Tabs API (works even when Amazon blocks same-origin iframes)
 */
async function scanSisterRelayTabInBackground(targetUrl, originTabId) {
  if (!targetUrl) return { scanned: 0 };
  const isSeekingTransit = /in[-_]transit/i.test(targetUrl);
  const existingTabs = await chrome.tabs.query({
    url: ["https://relay.amazon.com/*", "https://*.relay.amazon.com/*"],
  });

  // 1. Check if the sister tab is already open in Chrome
  const openSister = existingTabs.find(
    (t) =>
      t.id &&
      t.id !== originTabId &&
      t.url &&
      (isSeekingTransit ? /in[-_]transit/i.test(t.url) : /upcoming/i.test(t.url))
  );

  if (openSister && openSister.id) {
    return new Promise((resolve) => {
      chrome.tabs.sendMessage(openSister.id, { type: "GET_DETECTED_TOURS" }, (res) => {
        const err = chrome.runtime.lastError;
        resolve({ source: "open_tab", count: !err && res?.count ? res.count : 0, tours: res?.tours || [] });
      });
    });
  }

  // 2. Otherwise open a quiet inactive background tab briefly to read the sister tab's DOM & API, then close it
  const bgTab = await chrome.tabs.create({ url: targetUrl, active: false });
  if (!bgTab?.id) return { count: 0, tours: [] };

  try {
    await new Promise((resolve) => {
      const timeout = setTimeout(resolve, 6000);
      const onUpdated = (tabId, changeInfo) => {
        if (tabId === bgTab.id && changeInfo.status === "complete") {
          chrome.tabs.onUpdated.removeListener(onUpdated);
          clearTimeout(timeout);
          setTimeout(resolve, 2500); // Allow Relay React table to hydrate
        }
      };
      chrome.tabs.onUpdated.addListener(onUpdated);
    });

    const extracted = await new Promise((resolve) => {
      chrome.tabs.sendMessage(bgTab.id, { type: "GET_DETECTED_TOURS" }, (res) => {
        const err = chrome.runtime.lastError;
        resolve(!err && res?.tours ? res.tours : []);
      });
    });

    return { source: "bg_tab", count: extracted.length, tours: extracted };
  } finally {
    try {
      await chrome.tabs.remove(bgTab.id);
    } catch (e) {}
  }
}

/**
 * Clear all loads on portal
 */
async function clearAllPortalLoads() {
  const config = await chrome.storage.local.get(["portalUrl", "apiKey"]);
  const portalUrl = normalizePortalUrl(config.portalUrl);
  const apiKey = config.apiKey || DEFAULT_CONFIG.apiKey;

  const endpoint = `${portalUrl}/api/loads/sync`;
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-unique-dispatch-key": apiKey,
    },
    body: JSON.stringify({ apiKey, action: "clear", mode: "clear" }),
  });

  if (!res.ok) {
    const errorText = await res.text();
    throw new Error(`Portal Clear Error (${res.status}): ${errorText}`);
  }

  lastPayloadHash = "";
  lastPortalSyncAt = 0;
  await chrome.storage.local.set({
    lastSyncRecord: null,
    lastPayloadHash: "",
    lastPortalSyncAt: 0,
  });
  chrome.action.setBadgeText({ text: "" });
  return await res.json();
}

/**
 * Handle and dispatch Relay tour payload to Unique Dispatch portal
 */
async function handleRelayToursSync(loads, mode = "upsert", isManual = false) {
  if (!Array.isArray(loads) || loads.length === 0) {
    return { synced: 0, message: "No active tours detected" };
  }

  const config = await chrome.storage.local.get([
    "portalUrl",
    "apiKey",
    "currentShift",
    "lastPayloadHash",
    "lastPortalSyncAt",
  ]);

  const portalUrl = normalizePortalUrl(config.portalUrl);
  const apiKey = config.apiKey || DEFAULT_CONFIG.apiKey;
  const currentShift = config.currentShift || "morning";
  const storedHash = config.lastPayloadHash || lastPayloadHash || "";
  const storedSyncAt = Number(config.lastPortalSyncAt || lastPortalSyncAt || 0);

  // Comprehensive signature hashing including sub-trips count, stops, driver, and pickup
  const currentHash = simpleHash(
    JSON.stringify(
      loads.map((l) => ({
        id: l.vrid,
        status: l.status,
        pickup: l.pickupTime,
        driver: l.driverName,
        stops: l.stops ? l.stops.length : 0,
        subCount: l.subTrips ? l.subTrips.length : 0,
        subIds: l.subTrips ? l.subTrips.map((s) => s.id) : [],
      }))
    )
  );

  // Skip redundant background uploads if payload hash is unchanged (persisted across SW sleep)
  // or if an automatic sync already succeeded within the cooldown window.
  if (!isManual && mode !== "replace_all") {
    if (currentHash === storedHash) {
      console.log("ℹ️ [Unique Dispatch Engine] Payload unchanged (persisted hash), skipping redundant network request.");
      return { synced: loads.length, unchanged: true };
    }
    if (storedSyncAt > 0 && Date.now() - storedSyncAt < AUTO_SYNC_COOLDOWN_MS) {
      console.log("ℹ️ [Unique Dispatch Engine] Auto-sync cooldown active, skipping burst portal upload.");
      return { synced: loads.length, throttled: true };
    }
  }

  const endpoint = `${portalUrl}/api/loads/sync`;

  const payload = {
    apiKey: apiKey,
    source: "chrome_extension_amazon_relay",
    shift: currentShift,
    mode: mode,
    loads: loads,
  };

  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-unique-dispatch-key": apiKey,
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const errorText = await res.text();
    throw new Error(`Portal API Error (${res.status}): ${errorText}`);
  }

  const data = await res.json();
  lastPayloadHash = currentHash;
  lastPortalSyncAt = Date.now();

  // Save last sync stats + persistent deduplication hash
  const syncRecord = {
    lastSyncedAt: new Date().toISOString(),
    totalLoads: loads.length,
    status: "success",
  };
  await chrome.storage.local.set({
    lastSyncRecord: syncRecord,
    lastPayloadHash: currentHash,
    lastPortalSyncAt: lastPortalSyncAt,
  });

  // Update Extension Badge
  chrome.action.setBadgeText({ text: String(loads.length) });
  chrome.action.setBadgeBackgroundColor({ color: "#ea580c" }); // Orange badge

  console.log("✓ [Unique Dispatch Engine] Synced successfully:", data);
  return data;
}

/**
 * Test connectivity with Portal
 */
async function testPortalConnection(portalUrl, apiKey) {
  const url = normalizePortalUrl(portalUrl);
  const key = apiKey || DEFAULT_CONFIG.apiKey;

  try {
    const res = await fetch(`${url}/api/loads/sync`, {
      method: "GET",
      headers: {
        "x-unique-dispatch-key": key,
      },
    });

    return { status: res.status, ok: res.ok };
  } catch (e) {
    return { status: 500, ok: false, error: e.message };
  }
}

/**
 * Find active Amazon Relay tab and request extraction
 */
async function triggerContentSyncOnActiveTab(mode = "upsert", isManual = true) {
  try {
    const tabs = await chrome.tabs.query({
      url: ["https://relay.amazon.com/*", "https://*.relay.amazon.com/*", "https://*.amazon.com/*"],
    });

    for (const tab of tabs) {
      if (tab.id) {
        chrome.tabs.sendMessage(tab.id, { type: "EXTRACT_NOW", mode: mode, isManual: isManual }, () => {
          const err = chrome.runtime.lastError; // Consume error safely
        });
      }
    }
  } catch (e) {
    console.warn("Trigger sync tabs query error:", e);
  }
}
