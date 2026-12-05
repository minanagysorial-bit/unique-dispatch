/**
 * Unique Dispatch - Amazon Relay Enterprise Content Script
 * Extracts 100% authentic Amazon Relay Block Tours, Multi-Leg Sub-Trips, 
 * Full 6+ Stop progression lines, Driver Names, Contract Codes, and Exact Dates.
 */

(function () {
  "use strict";

  window.__ud_content_script_initialized = true;
  window.__ud_version = "3.6.0";

  console.log("🚚 [Unique Dispatch] Relay Ops Controller & CPT Engine v3.6 Active in frame:", window.location.href);

  const capturedApiToursMap = new Map();
  const masterToursMap = new Map();
  let latestOrderedTours = [];
  let isSyncing = false;
  let pendingDualTabSync = false;
  let pendingDualTabIsManual = false;
  let pendingDualTabMode = "upsert";

  function persistNextSyncTimestamp(ts) {
    nextSyncTimestamp = ts;
    try {
      if (isExtensionValid() && chrome.storage && chrome.storage.local) {
        chrome.storage.local.set({ nextSyncTimestamp: ts });
      }
    } catch (e) {}
  }

  let acknowledgedAlertKeys = new Set();
  let chimedAlertKeys = new Set();
  let evaluatedTourResults = [];
  let evaluatedStats = {
    totalLoads: 0,
    actionRequired: 0,
    unacknowledgedAlerts: 0,
    delaysRaised: 0,
    checkins35h: 0,
    delivery30m: 0,
    inTransit: 0,
    plannedUpcoming: 0,
    historyLoads: 0,
  };
  let activeFilterTab = "all"; // 'all', 'upcoming', 'in_transit', 'history'
  let activeDateFilter = "";   // 'YYYY-MM-DD' or empty for all
  let activeDateMode = "single"; // 'single' or 'range'
  let searchQuery = "";
  let isSidebarCollapsed = false;
  let autoSyncEnabled = true;
  let currentTheme = "light"; // 'light' (default matching competitor) or 'dark'
  let currentPanelWidth = 380; // 380 (standard) or 460 (wide)
  let pickupAlertMinutes = 210; // Default 3.5 hours (210 min)
  let deliveryAlertMinutes = 30; // Default 30 minutes
  let alertSoundStyle = "soft_chime"; // 'soft_chime' | 'gentle_bell' | 'classic_siren'
  let alertVolume = 0.14; // Gentle default volume (0.05 - 0.5)
  let configuredPortalUrl = "https://www.uniquedispatch.com";
  let isSettingsOpen = false;

  function normalizePortalUrl(rawUrl) {
    let url = (rawUrl || "https://www.uniquedispatch.com").trim();
    if (!url.startsWith("http://") && !url.startsWith("https://")) {
      url = (url.includes("localhost") || url.startsWith("127.0.0.1")) ? `http://${url}` : `https://${url}`;
    }
    if (url.startsWith("http://") && !url.includes("localhost") && !url.includes("127.0.0.1")) {
      url = url.replace(/^http:\/\//i, "https://");
    }
    if (url.includes("uniquedispatch.com") && !url.includes("www.uniquedispatch.com")) {
      url = url.replace("uniquedispatch.com", "www.uniquedispatch.com");
    }
    return url.replace(/\/$/, "");
  }

  function updateOpenPortalLink() {
    const link = document.getElementById("ud-open-portal-link");
    if (link) {
      link.href = `${normalizePortalUrl(configuredPortalUrl)}/portal`;
    }
  }

  function mergeTourSafely(existing, incoming) {
    if (!existing) return incoming;
    if (!incoming) return existing;
    const validDriver = (name) => name && name !== "Assigned Driver";

    // Prevent generic "upcoming" defaults from overwriting confirmed in_transit/delayed/delivered phase
    const rankStatus = (st) => {
      const s = String(st || "upcoming").toLowerCase();
      if (s === "cancelled" || s === "delivered" || s === "completed") return 4;
      if (s === "delayed") return 3;
      if (s === "in_transit" || s === "at_pickup" || s === "at_delivery") return 2;
      return 1; // upcoming
    };
    const mergedStatus =
      rankStatus(incoming.status) >= rankStatus(existing.status)
        ? incoming.status || existing.status
        : existing.status;

    return {
      ...existing,
      ...incoming,
      status: mergedStatus,
      driverName: validDriver(incoming.driverName) ? incoming.driverName : existing.driverName,
      pickupTime:
        incoming.hasAuthenticPickupTime !== false && incoming.pickupTime
          ? incoming.pickupTime
          : existing.pickupTime || incoming.pickupTime,
      deliveryTime:
        incoming.hasAuthenticDeliveryTime !== false && incoming.deliveryTime
          ? incoming.deliveryTime
          : existing.deliveryTime || incoming.deliveryTime,
      rateUSD: incoming.rateUSD > 0 ? incoming.rateUSD : existing.rateUSD,
      distanceMiles: incoming.distanceMiles || existing.distanceMiles,
      originFacilityCode: incoming.originFacilityCode || existing.originFacilityCode,
      destFacilityCode: incoming.destFacilityCode || existing.destFacilityCode,
      stops:
        incoming.stops && incoming.stops.length > (existing.stops ? existing.stops.length : 0)
          ? incoming.stops
          : existing.stops || incoming.stops,
      totalStopsCount: Math.max(incoming.totalStopsCount || 0, existing.totalStopsCount || 0) || undefined,
      subTrips:
        incoming.subTrips && incoming.subTrips.length > (existing.subTrips ? existing.subTrips.length : 0)
          ? incoming.subTrips
          : existing.subTrips || incoming.subTrips,
      subTripsCount: Math.max(incoming.subTripsCount || 0, existing.subTripsCount || 0) || undefined,
    };
  }

  function formatDurationShort(mins) {
    const m = Math.max(1, Math.round(Number(mins) || 0));
    if (m >= 60) {
      const hrs = m / 60;
      return Number.isInteger(hrs) ? `${hrs}H` : `${hrs.toFixed(1)}H`;
    }
    return `${m}M`;
  }

  const SYNC_INTERVAL_MS = 30 * 60 * 1000; // 30 Minutes
  let nextSyncTimestamp = Date.now() + SYNC_INTERVAL_MS;
  let countdownInterval = null;

  function isExtensionValid() {
    try {
      return Boolean(typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.id);
    } catch (e) {
      return false;
    }
  }

  let storageHydrated = false;
  // Unified asynchronous storage loader
  const storageReadyPromise = new Promise((resolve) => {
    try {
      if (isExtensionValid() && chrome.storage && chrome.storage.local) {
        chrome.storage.local.get(
          [
            "udMasterToursPool",
            "acknowledgedAlertKeys",
            "udChimedAlertKeys",
            "sidebarCollapsed",
            "autoSyncEnabled",
            "uiTheme",
            "panelWidth",
            "nextSyncTimestamp",
            "pickupAlertMinutes",
            "deliveryAlertMinutes",
            "alertSoundStyle",
            "alertVolume",
            "portalUrl",
          ],
          (data) => {
            if (data && Array.isArray(data.udMasterToursPool) && data.udMasterToursPool.length > 0) {
              data.udMasterToursPool.forEach((t) => {
                if (t && t.vrid) masterToursMap.set(t.vrid, mergeTourSafely(masterToursMap.get(t.vrid), t));
              });
              latestOrderedTours = Array.from(masterToursMap.values());
            }
            if (data && Array.isArray(data.acknowledgedAlertKeys)) {
              data.acknowledgedAlertKeys.forEach((k) => acknowledgedAlertKeys.add(k));
            }
            if (data && Array.isArray(data.udChimedAlertKeys)) {
              data.udChimedAlertKeys.forEach((k) => chimedAlertKeys.add(k));
            }
            storageHydrated = true;
            if (data && typeof data.sidebarCollapsed === "boolean") isSidebarCollapsed = data.sidebarCollapsed;
            if (data && typeof data.autoSyncEnabled === "boolean") autoSyncEnabled = data.autoSyncEnabled;
            if (data && (data.uiTheme === "light" || data.uiTheme === "dark")) currentTheme = data.uiTheme;
            if (data && (data.panelWidth === 380 || data.panelWidth === 460)) currentPanelWidth = data.panelWidth;
            if (data && typeof data.pickupAlertMinutes === "number" && data.pickupAlertMinutes >= 5) {
              pickupAlertMinutes = data.pickupAlertMinutes;
            }
            if (data && typeof data.deliveryAlertMinutes === "number" && data.deliveryAlertMinutes >= 1) {
              deliveryAlertMinutes = data.deliveryAlertMinutes;
            }
            if (data && ["soft_chime", "gentle_bell", "classic_siren"].includes(data.alertSoundStyle)) {
              alertSoundStyle = data.alertSoundStyle;
            }
            if (data && typeof data.alertVolume === "number" && data.alertVolume >= 0.02 && data.alertVolume <= 0.6) {
              alertVolume = data.alertVolume;
            }
            if (data && typeof data.portalUrl === "string" && data.portalUrl.trim()) {
              configuredPortalUrl = normalizePortalUrl(data.portalUrl);
              updateOpenPortalLink();
            }
            if (data && typeof data.nextSyncTimestamp === "number" && data.nextSyncTimestamp > 0) {
              nextSyncTimestamp = data.nextSyncTimestamp;
            } else {
              persistNextSyncTimestamp(Date.now() + SYNC_INTERVAL_MS);
            }
            resolve();
            if (typeof updateDockedSidebarUI === "function") {
              updateDockedSidebarUI();
            }
          }
        );
      } else {
        resolve();
      }
    } catch (e) {
      resolve();
    }
  });

  // Cross-tab real-time sync via storage listener
  try {
    if (isExtensionValid() && chrome.storage && chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener((changes, areaName) => {
        if (areaName !== "local") return;
        let needsUiRefresh = false;

        if (changes.udMasterToursPool) {
          const newPool = changes.udMasterToursPool.newValue;
          if (Array.isArray(newPool)) {
            newPool.forEach((t) => {
              if (t && t.vrid) {
                if (masterToursMap.has(t.vrid)) {
                  const existing = masterToursMap.get(t.vrid);
                  masterToursMap.set(t.vrid, { ...existing, ...t });
                } else {
                  masterToursMap.set(t.vrid, t);
                }
              }
            });
            latestOrderedTours = Array.from(masterToursMap.values());
            needsUiRefresh = true;
          }
        }

        if (changes.acknowledgedAlertKeys && Array.isArray(changes.acknowledgedAlertKeys.newValue)) {
          acknowledgedAlertKeys = new Set(changes.acknowledgedAlertKeys.newValue);
          needsUiRefresh = true;
        }
        if (changes.pickupAlertMinutes && typeof changes.pickupAlertMinutes.newValue === "number") {
          pickupAlertMinutes = changes.pickupAlertMinutes.newValue;
          needsUiRefresh = true;
        }
        if (changes.deliveryAlertMinutes && typeof changes.deliveryAlertMinutes.newValue === "number") {
          deliveryAlertMinutes = changes.deliveryAlertMinutes.newValue;
          needsUiRefresh = true;
        }
        if (changes.alertSoundStyle && typeof changes.alertSoundStyle.newValue === "string") {
          alertSoundStyle = changes.alertSoundStyle.newValue;
        }
        if (changes.alertVolume && typeof changes.alertVolume.newValue === "number") {
          alertVolume = changes.alertVolume.newValue;
        }
        if (changes.autoSyncEnabled && typeof changes.autoSyncEnabled.newValue === "boolean") {
          autoSyncEnabled = changes.autoSyncEnabled.newValue;
        }
        if (changes.portalUrl && typeof changes.portalUrl.newValue === "string") {
          configuredPortalUrl = normalizePortalUrl(changes.portalUrl.newValue);
          updateOpenPortalLink();
        }

        if (needsUiRefresh && typeof updateDockedSidebarUI === "function") {
          updateDockedSidebarUI();
        }
      });
    }
  } catch (e) {}

  // Master Tours Pool Persister: Merges with persistent storage so Upcoming & Transit NEVER overwrite each other
  function persistMasterTours(triggerSync = false, replacePool = false) {
    if (!isExtensionValid() || !chrome.storage || !chrome.storage.local) return;
    try {
      chrome.storage.local.get(["udMasterToursPool"], (data) => {
        const pool = new Map();
        // 1. Keep existing stored tours from other tabs unless replace_all requested
        if (!replacePool && data && Array.isArray(data.udMasterToursPool)) {
          data.udMasterToursPool.forEach((t) => {
            if (t && t.vrid) pool.set(t.vrid, t);
          });
        }
        // 2. Merge all current in-memory master tours cleanly
        masterToursMap.forEach((t, vrid) => {
          pool.set(vrid, mergeTourSafely(pool.get(vrid), t));
        });
        // 3. Keep in-memory master map fully aligned with the master pool
        masterToursMap.clear();
        pool.forEach((t, vrid) => masterToursMap.set(vrid, t));
        latestOrderedTours = Array.from(masterToursMap.values());

        // 4. Save combined pool (always preserve already-loaded storage pool unless explicitly cleared)
        chrome.storage.local.set({
          udMasterToursPool: latestOrderedTours,
          lastDetectedTours: latestOrderedTours,
        });

        if (typeof updateDockedSidebarUI === "function") {
          updateDockedSidebarUI();
        }
        if (triggerSync && latestOrderedTours.length > 0) {
          extractAndSyncAll(false, replacePool ? "replace_all" : "upsert");
        }
      });
    } catch (e) {}
  }

  // 1. Listen for messages from Main-World API Interceptor & Sister Tab Scanner
  window.addEventListener("message", (event) => {
    if (event.source !== window || !event.data) return;

    if (event.data.type === "UD_RELAY_RAW_API_TOURS" && Array.isArray(event.data.tours)) {
      console.log(`🚚 [Unique Dispatch] Ingested ${event.data.tours.length} authentic tours from API`);
      event.data.tours.forEach((tour) => {
        if (tour && tour.vrid) {
          capturedApiToursMap.set(tour.vrid, tour);
          if (masterToursMap.has(tour.vrid)) {
            const existing = masterToursMap.get(tour.vrid);
            masterToursMap.set(tour.vrid, {
              ...existing,
              ...tour,
              status: tour.status || existing.status,
              driverName: (tour.driverName && tour.driverName !== "Assigned Driver") ? tour.driverName : existing.driverName,
              stops: (tour.stops && tour.stops.length > (existing.stops ? existing.stops.length : 0)) ? tour.stops : existing.stops,
              subTrips: (tour.subTrips && tour.subTrips.length > (existing.subTrips ? existing.subTrips.length : 0)) ? tour.subTrips : existing.subTrips,
            });
          } else {
            masterToursMap.set(tour.vrid, tour);
          }
        }
      });

      // Local sidebar & storage update only; remote portal sync runs strictly on 30-min cycle or manual Sync
      persistMasterTours(false);
    }

    if (event.data.type === "UD_SYNC_IFRAME_TOURS" && Array.isArray(event.data.tours)) {
      console.log(`🚚 [Unique Dispatch] Auto-ingested ${event.data.tours.length} tours from sister Relay tab in background`);
      event.data.tours.forEach((tour) => {
        if (tour && tour.vrid) {
          if (masterToursMap.has(tour.vrid)) {
            masterToursMap.set(tour.vrid, mergeTourSafely(masterToursMap.get(tour.vrid), tour));
          } else {
            masterToursMap.set(tour.vrid, tour);
          }
        }
      });

      const shouldSyncNow = pendingDualTabSync;
      const syncManualFlag = pendingDualTabIsManual;
      const syncMode = pendingDualTabMode || "upsert";
      pendingDualTabSync = false;
      pendingDualTabIsManual = false;
      pendingDualTabMode = "upsert";
      persistMasterTours(false);
      if (shouldSyncNow && masterToursMap.size > 0) {
        extractAndSyncAll(syncManualFlag, syncMode, true);
      }
    }
  });

  // 2. High-Precision Date & Time Parser
  const TZ_OFFSETS = {
    EDT: "-04:00",
    EST: "-05:00",
    CDT: "-05:00",
    CST: "-06:00",
    MDT: "-06:00",
    MST: "-07:00",
    PDT: "-07:00",
    PST: "-08:00",
    UTC: "Z",
    GMT: "Z",
  };

  function parseRelayDateTime(dateString, isDelivery = false, startsIn = undefined) {
    if (!dateString) {
      if (!isDelivery && startsIn) {
        const hm = String(startsIn).match(/(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?/i);
        if (hm && (hm[1] || hm[2])) {
          const h = hm[1] ? parseInt(hm[1], 10) : 0;
          const m = hm[2] ? parseInt(hm[2], 10) : 0;
          const offsetMs = (h * 60 + m) * 60 * 1000;
          if (offsetMs >= 0) {
            return new Date(Date.now() + offsetMs).toISOString();
          }
        }
      }
      const fallback = new Date();
      fallback.setHours(fallback.getHours() + (isDelivery ? 16 : 2));
      return fallback.toISOString();
    }

    const now = new Date();
    const text = String(dateString).trim();
    const lower = text.toLowerCase();

    // Check for explicit Month + Day format first: e.g. "Tue, Oct 20, 11:45 CDT" or "Thu, Oct 22, 01:30 CDT"
    const fullDateMatch = text.match(/\b(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),?\s+)?(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+(\d{1,2})(?:st|nd|rd|th)?(?:\s*,?\s*(\d{4}))?,?\s+(\d{1,2}):(\d{2})\s*(AM|PM)?(?:\s*([A-Z]{3}))?\b/i)
      || text.match(/\b(\d{1,2})\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*(?:\s*,?\s*(\d{4}))?,?\s+(\d{1,2}):(\d{2})\s*(AM|PM)?(?:\s*([A-Z]{3}))?\b/i);

    if (fullDateMatch) {
      const months = {
        jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
        jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
      };
      const rawM = isNaN(parseInt(fullDateMatch[1], 10)) ? fullDateMatch[1] : fullDateMatch[2];
      const rawD = isNaN(parseInt(fullDateMatch[1], 10)) ? fullDateMatch[2] : fullDateMatch[1];
      const monthNum = months[rawM.toLowerCase().slice(0, 3)];
      const dayNum = parseInt(rawD, 10);
      const yearNum = fullDateMatch[3] ? parseInt(fullDateMatch[3], 10) : now.getFullYear();

      let hours = parseInt(fullDateMatch[4], 10);
      const minutes = parseInt(fullDateMatch[5], 10);
      const meridian = fullDateMatch[6] ? fullDateMatch[6].toUpperCase() : null;
      if (meridian === "PM" && hours < 12) hours += 12;
      if (meridian === "AM" && hours === 12) hours = 0;

      const tzStr = fullDateMatch[7] ? fullDateMatch[7].toUpperCase() : null;
      const tzOffset = tzStr && TZ_OFFSETS[tzStr] ? TZ_OFFSETS[tzStr] : null;

      if (tzOffset) {
        const isoWithOffset = `${yearNum}-${String(monthNum + 1).padStart(2, "0")}-${String(dayNum).padStart(2, "0")}T${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:00${tzOffset}`;
        const parsed = new Date(isoWithOffset);
        if (!isNaN(parsed.getTime())) {
          return parsed.toISOString();
        }
      }

      const target = new Date(yearNum, monthNum, dayNum, hours, minutes, 0, 0);
      return target.toISOString();
    }

    // Check for Numeric MM/DD or MM/DD/YYYY with time: e.g. "11/28, 10:54 PM" or "11/30/2026 14:54 CST"
    const numericDateMatch = text.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?,?\s+(\d{1,2}):(\d{2})\s*(AM|PM)?(?:\s*([A-Z]{3}))?\b/i);
    if (numericDateMatch) {
      const monthNum = Math.max(0, Math.min(11, parseInt(numericDateMatch[1], 10) - 1));
      const dayNum = parseInt(numericDateMatch[2], 10);
      let yearNum = now.getFullYear();
      if (numericDateMatch[3]) {
        const rawYear = parseInt(numericDateMatch[3], 10);
        yearNum = rawYear < 100 ? 2000 + rawYear : rawYear;
      } else {
        // Handle year boundary cleanly (e.g. parsing Dec date in Jan or Jan date in Dec)
        const cand = new Date(yearNum, monthNum, dayNum);
        const diffDays = (cand.getTime() - now.getTime()) / (24 * 3600 * 1000);
        if (diffDays > 180) yearNum -= 1;
        else if (diffDays < -180) yearNum += 1;
      }

      let hours = parseInt(numericDateMatch[4], 10);
      const minutes = parseInt(numericDateMatch[5], 10);
      const meridian = numericDateMatch[6] ? numericDateMatch[6].toUpperCase() : null;
      if (meridian === "PM" && hours < 12) hours += 12;
      if (meridian === "AM" && hours === 12) hours = 0;

      const tzStr = numericDateMatch[7] ? numericDateMatch[7].toUpperCase() : null;
      const tzOffset = tzStr && TZ_OFFSETS[tzStr] ? TZ_OFFSETS[tzStr] : null;
      if (tzOffset) {
        const isoWithOffset = `${yearNum}-${String(monthNum + 1).padStart(2, "0")}-${String(dayNum).padStart(2, "0")}T${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:00${tzOffset}`;
        const parsed = new Date(isoWithOffset);
        if (!isNaN(parsed.getTime())) {
          return parsed.toISOString();
        }
      }

      return new Date(yearNum, monthNum, dayNum, hours, minutes, 0, 0).toISOString();
    }

    // Check for Relative Today/Tomorrow/Yesterday + time: e.g. "Today, 01:39 PM"
    const relativeMatch = text.match(/\b(today|tomorrow|yesterday),?\s*(\d{1,2}):(\d{2})\s*(AM|PM)?(?:\s*([A-Z]{3}))?\b/i);
    if (relativeMatch) {
      const relWord = relativeMatch[1].toLowerCase();
      const target = new Date(now);
      if (relWord === "tomorrow") target.setDate(target.getDate() + 1);
      else if (relWord === "yesterday") target.setDate(target.getDate() - 1);

      let hours = parseInt(relativeMatch[2], 10);
      const minutes = parseInt(relativeMatch[3], 10);
      const meridian = relativeMatch[4] ? relativeMatch[4].toUpperCase() : null;
      if (meridian === "PM" && hours < 12) hours += 12;
      if (meridian === "AM" && hours === 12) hours = 0;

      target.setHours(hours, minutes, 0, 0);
      return target.toISOString();
    }

    // If explicit calendar date was not in string, and startsIn is provided for pickup
    if (!isDelivery && startsIn) {
      const hm = String(startsIn).match(/(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?/i);
      if (hm && (hm[1] || hm[2])) {
        const h = hm[1] ? parseInt(hm[1], 10) : 0;
        const m = hm[2] ? parseInt(hm[2], 10) : 0;
        const offsetMs = (h * 60 + m) * 60 * 1000;
        if (offsetMs >= 0) {
          return new Date(Date.now() + offsetMs).toISOString();
        }
      }
    }

    // Only check "tomorrow" / "in 1 day" if no calendar month was present in string!
    let targetDate = new Date(now);
    if (lower.includes("tomorrow") || lower.includes("in 1 day") || lower.includes("in 24 hours")) {
      targetDate.setDate(targetDate.getDate() + 1);
    } else if (lower.includes("in 2 days") || lower.includes("in 48 hours")) {
      targetDate.setDate(targetDate.getDate() + 2);
    } else if (lower.includes("in 3 days")) {
      targetDate.setDate(targetDate.getDate() + 3);
    } else if (lower.includes("yesterday")) {
      targetDate.setDate(targetDate.getDate() - 1);
    }

    // Clock Time (e.g. "12:05", "18:03", "04:07", "17:30", "00:30")
    const timeMatch = text.match(/\b(\d{1,2}):(\d{2})\s*(AM|PM)?\b/i);
    if (timeMatch) {
      let hours = parseInt(timeMatch[1], 10);
      const minutes = parseInt(timeMatch[2], 10);
      const meridian = timeMatch[3] ? timeMatch[3].toUpperCase() : null;

      if (meridian === "PM" && hours < 12) hours += 12;
      if (meridian === "AM" && hours === 12) hours = 0;

      targetDate.setHours(hours, minutes, 0, 0);
    } else {
      if (isDelivery) {
        targetDate.setHours(targetDate.getHours() + 14);
      } else {
        targetDate.setHours(targetDate.getHours() + 2);
      }
    }

    return targetDate.toISOString();
  }

  // 3. Extract Driver Name from Dropdown, Inputs, Buttons, Cells, or Text
  function extractDriverName(node, text) {
    if (!node && !text) return "Assigned Driver";

    const cleanCand = (raw) => {
      if (!raw) return "";
      return String(raw)
        .replace(/\s*[BCT]-[A-Za-z0-9]{9}\b.*/i, "")
        .replace(/\s*C-[0-9A-Za-z]{9}\b.*/i, "")
        .replace(/\s*(?:Solo|Team|53'|Trailer|CDL|BNSF|UIIA|Drop|Hook).*/i, "")
        .trim();
    };

    const isBadDriver = (cand) => {
      if (!cand) return true;
      const cleaned = cleanCand(cand);
      if (cleaned.length < 3 || cleaned.length > 30) return true;
      const lower = cleaned.toLowerCase();
      return (
        /select|assign|choose|driver|search|filter|^none$|action|detail|track|relay|amazon|contract|trailer|solo|team|starts|expires|hours|miles|drop|hook|cdl|fast|uiia|bnsf|epa|twic|load|trip|tour|upcoming|transit|history|export|bulk|accept|sort/i.test(
          lower
        )
      );
    };

    // 1. Inspect elements inside node (AWSUI / Cloudscape Select dropdown, Autosuggest inputs, triggers)
    if (node && node.querySelectorAll) {
      // Inputs (Cloudscape Autosuggest / Combobox where driver name is stored in input.value)
      const inputs = Array.from(node.querySelectorAll('input, [role="combobox"]'));
      for (const inp of inputs) {
        const val = cleanCand((inp.value || inp.getAttribute("value") || "").trim());
        if (!isBadDriver(val)) {
          const m =
            val.match(/\b([A-Z]\.\s*[A-Za-z]{2,}(?:-[A-Za-z]+)?)\b/) ||
            val.match(/\b([A-Za-z][a-z]{1,15}\s+[A-Za-z][a-z]{1,15})\b/);
          if (m && !isBadDriver(m[1])) return cleanCand(m[1]);
          if (/^[A-Za-z\s\.\-]{3,30}$/.test(val) && !isBadDriver(val)) return val;
        }
      }

      // Direct select element
      const selectEl = node.querySelector("select");
      if (selectEl) {
        const selectedOpt = selectEl.options[selectEl.selectedIndex];
        const optText = cleanCand((selectedOpt ? selectedOpt.text : selectEl.value || "").trim());
        if (!isBadDriver(optText)) {
          return optText;
        }
      }

      // Dropdown buttons / triggers
      const triggerButtons = Array.from(
        node.querySelectorAll(
          'button[aria-haspopup="listbox"], button[class*="trigger"], [class*="awsui-select"] button, [class*="awsui_select"] button, [class*="select"] button, [class*="driver"] button, [aria-label*="driver" i], [class*="selected-option"], [class*="trigger-content"]'
        )
      );
      for (const btn of triggerButtons) {
        const bText = cleanCand((btn.innerText || btn.textContent || "").trim());
        if (!isBadDriver(bText)) {
          const m =
            bText.match(/\b([A-Z]\.\s*[A-Za-z]{2,}(?:-[A-Za-z]+)?)\b/) ||
            bText.match(/\b([A-Za-z][a-z]{1,15}\s+[A-Za-z][a-z]{1,15})\b/);
          if (m && !isBadDriver(m[1])) return cleanCand(m[1]);
          if (/^[A-Za-z\s\.\-]{3,30}$/.test(bText) && !isBadDriver(bText)) return bText;
        }
      }

      // Check cells from right to left (driver is always in one of the rightmost columns)
      const cells = Array.from(node.querySelectorAll('td, [role="cell"], [role="gridcell"]'));
      if (cells.length >= 4) {
        for (let c = cells.length - 1; c >= 3; c--) {
          const cText = cleanCand((cells[c].innerText || cells[c].textContent || "").trim());
          if (isBadDriver(cText)) continue;
          const dMatch =
            cText.match(/\b([A-Z]\.\s*[A-Za-z]{2,}(?:-[A-Za-z]+)?)\b/) ||
            cText.match(/\b([A-Za-z][a-z]{1,15}\s+[A-Za-z][a-z]{1,15})\b/);
          if (dMatch && !isBadDriver(dMatch[1])) {
            return cleanCand(dMatch[1]);
          }
        }
      }
    }

    // 2. Pre-process spaced text ONLY before uppercase initial (prevents "Phone. Call" -> "e. Call")
    const spaced = (text || "").replace(/([A-Za-z0-9_])([A-Z]\.\s*)/g, "$1 $2");
    const nameMatch = spaced.match(/\b([A-Z]\.\s*[A-Za-z]{2,20}(?:-[A-Za-z]+)?)\b/);
    if (nameMatch && nameMatch[1]) {
      const cand = cleanCand(nameMatch[1]);
      if (!isBadDriver(cand)) {
        return cand;
      }
    }

    // Full name format e.g. "John Smith"
    const fullNameMatch = spaced.match(/\b([A-Za-z][a-z]{1,15}\s+[A-Za-z][a-z]{1,15})\b/);
    if (fullNameMatch && fullNameMatch[1]) {
      const cand = cleanCand(fullNameMatch[1]);
      if (!isBadDriver(cand)) {
        return cand;
      }
    }

    return "Assigned Driver";
  }

  // 4. Deep Multi-Stop & Sub-Leg Extractor for Amazon Relay Blocks
  function extractBlockTourStructure(node, text, siblingNodes = [], startsIn = undefined, currentTripId = "", parentDriverName = "Assigned Driver") {
    const cells = node && node.querySelectorAll ? Array.from(node.querySelectorAll('td, [role="cell"], [role="gridcell"]')) : [];

    // Pre-process text safely: Mask Tour IDs (B-..., T-..., C-...) so their substrings are NEVER mangled or matched as facility codes
    const tourIdMap = new Map();
    let maskCounter = 0;
    const maskedText = (text || "").replace(/\b([BCT]-[A-Za-z0-9]{9})\b/g, (match) => {
      const key = `__TOUR_ID_TOKEN_${maskCounter++}__`;
      tourIdMap.set(key, match);
      return key;
    });

    const preprocessedText = maskedText
      .replace(/([0-9])([A-Z]{3,4}[0-9]{1,2})/g, "$1 $2")
      .replace(/(CDT|CST|EDT|EST|PDT|PST|MDT|MST)([A-Z])/g, "$1 $2")
      .replace(/(\d{5})([A-Z][a-z]{2})/g, "$1 $2")
      .replace(/__TOUR_ID_TOKEN_\d+__/g, (key) => tourIdMap.get(key) || key);

    // 1. Extract Parent Start and End Times (Month-name, Numeric MM/DD, and Today/Tomorrow formats)
    const dateMatches = Array.from(
      preprocessedText.matchAll(/(?:(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),?\s+)?(?:(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2}|\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*)(?:st|nd|rd|th)?(?:\s*,?\s*\d{4})?|\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?|\b(?:Today|Tomorrow|Yesterday)),?\s+\d{1,2}:\d{2}\s*(?:AM|PM)?(?:\s*[A-Z]{3})?/gi)
    );

    const parentPickupTime = dateMatches[0]
      ? parseRelayDateTime(dateMatches[0][0], false, startsIn)
      : parseRelayDateTime(preprocessedText, false, startsIn);
    const lastDateToken = dateMatches.length >= 2 ? dateMatches[dateMatches.length - 1][0] : null;
    const parentDeliveryTime = lastDateToken
      ? parseRelayDateTime(lastDateToken, true)
      : parseRelayDateTime(preprocessedText, true);

    // 2. Extract Authentic Multi-Leg Sub-Trips using 3 complementary extraction layers
    const subTrips = [];
    const seenSubIds = new Set();

    const addSubTrip = (item) => {
      if (!item || !item.id) return;
      const cleanId = String(item.id).trim().toUpperCase();
      if (seenSubIds.has(cleanId)) return;
      if (currentTripId && cleanId === currentTripId.toUpperCase()) return;
      if (cleanId.startsWith("B-")) return;
      seenSubIds.add(cleanId);
      subTrips.push({
        id: cleanId,
        legIndex: subTrips.length + 1,
        fromSeq: item.fromSeq || subTrips.length + 1,
        fromFacility: item.fromFacility || "SAT41",
        toSeq: item.toSeq || subTrips.length + 2,
        toFacility: item.toFacility || "SAT9",
        miles: item.miles || 0,
        duration: item.duration || undefined,
        equipment: item.equipment || "53' Trailer",
        action: item.action || "Drop",
        driver: item.driver || (parentDriverName !== "Assigned Driver" ? parentDriverName : undefined),
      });
    };

    // Layer 1: Inspect Sibling DOM Rows and Child Rows directly
    const isBadFac = (f) => {
      if (!f) return true;
      const s = String(f).trim();
      if (/^11[A-Z0-9]{7}$/i.test(s) || /^[BTC]-[A-Z0-9]{9}$/i.test(s)) return true;
      if (/^\d+(?:mi|h|m|hrs|min|am|pm)?$/i.test(s)) return true;
      return /^(Contract|Starts|Expires|Solo|Team|Trailer|Driver|Action|Report|Delay|Drop|Hook|Live|Miles|Hour|Hours|Appointment|CDL|BNSF|UIIA|TWIC|FAST|San|Antonio|Buda|Austin|Upcoming|Transit|History|Completed|Cancelled|Bobtail)$/i.test(s);
    };

    const nodesToInspect = [];
    if (Array.isArray(siblingNodes)) nodesToInspect.push(...siblingNodes);
    if (node && node.querySelectorAll) {
      const childSubRows = Array.from(node.querySelectorAll('tr, [role="row"], li, [class*="sub-trip"], [class*="leg"]'));
      nodesToInspect.push(...childSubRows);
    }

    for (const el of nodesToInspect) {
      const elText = (el.innerText || el.textContent || "").trim();
      const idMatch = elText.match(/\b(11[A-Z0-9]{7}|T-[A-Z0-9]{9})\b/i);
      if (idMatch && (!currentTripId || idMatch[1].toUpperCase() !== currentTripId.toUpperCase())) {
        const subId = idMatch[1].toUpperCase();
        if (subId.startsWith("B-") || subId.startsWith("C-")) continue;

        const facMatches = Array.from(elText.matchAll(/\b([A-Za-z0-9_]{3,24})\b/g))
          .map((m) => m[1])
          .filter((f) => !["CDT", "CST", "EDT", "EST", "PDT", "PST", "MDT", "MST", "UTC", "CDL", "TWIC", "FAST", "TTA", "LCV"].includes(f.toUpperCase()))
          .filter((f) => !isBadFac(f));

        const seqMatches = Array.from(elText.matchAll(/(?:\((\d{1,2})\)|\b(\d{1,2})\b)\s*(?:[A-Za-z0-9_]{3,24})/g))
          .map((m) => parseInt(m[1] || m[2], 10));

        const milesMatch = elText.match(/\b(\d+)\s*mi\b/i);
        const durMatch = elText.match(/\b(\d+h\s*\d+m|\d+h|\d+m)\b/i);
        const equipMatch = elText.match(/(53'\s*Trailer|Trailer|Dry\s*Van)/i);
        const actMatch = elText.match(/\b(Live\/Drop|Drop|Live|Hook|Pickup)\b/i);
        const driverCand = extractDriverName(el, elText);

        if (facMatches.length >= 2) {
          addSubTrip({
            id: subId,
            fromSeq: seqMatches[0] || subTrips.length + 1,
            fromFacility: facMatches[0] || "SAT41",
            toSeq: seqMatches[1] || (seqMatches[0] ? seqMatches[0] + 1 : subTrips.length + 2),
            toFacility: facMatches[1] || facMatches[0] || "SAT9",
            miles: milesMatch ? parseInt(milesMatch[1], 10) : 0,
            duration: durMatch ? durMatch[1] : undefined,
            equipment: equipMatch ? equipMatch[1] : "53' Trailer",
            action: actMatch ? actMatch[1] : "Drop",
            driver: driverCand !== "Assigned Driver" ? driverCand : undefined,
          });
        }
      }
    }

    // Layer 2: Flexible Regex Matching on full row text
    // Handles with or without parentheses, with or without arrow: e.g. "114WPVJWK (1) SAT41 -> (2) SAT3 8 mi 0h 25m 53' Trailer Drop O. Lechhabi"
    const flexibleSubRegex = /\b(11[A-Z0-9]{7}|T-[A-Z0-9]{9})\b[^\n\r\w]*?(?:\(?(\d{1,2})\)?\s+)?([A-Za-z0-9_]{3,24})\s*(?:➔|->|→|to|—|–|>|\s+)\s*(?:\(?(\d{1,2})\)?\s+)?([A-Za-z0-9_]{3,24})([^\n\r]*)/gi;
    let flexMatch;
    while ((flexMatch = flexibleSubRegex.exec(text)) !== null) {
      const subId = flexMatch[1].trim().toUpperCase();
      const fromSeq = flexMatch[2] ? parseInt(flexMatch[2], 10) : undefined;
      const fromFac = flexMatch[3].trim();
      const toSeq = flexMatch[4] ? parseInt(flexMatch[4], 10) : undefined;
      const toFac = flexMatch[5].trim();
      const remainder = flexMatch[6] || "";

      if (isBadFac(fromFac) || isBadFac(toFac)) continue;

      const milesMatch = remainder.match(/\b(\d+)\s*mi\b/i);
      const durMatch = remainder.match(/\b(\d+h\s*\d+m|\d+h|\d+m)\b/i);
      const equipMatch = remainder.match(/(53'\s*Trailer|Trailer|Dry\s*Van)/i);
      const actMatch = remainder.match(/\b(Live\/Drop|Drop|Live|Hook|Pickup)\b/i);
      const dMatch = remainder.match(/\b([A-Z]\.\s*[A-Za-z0-9\-]+)\b/);

      addSubTrip({
        id: subId,
        fromSeq,
        fromFacility: fromFac,
        toSeq,
        toFacility: toFac,
        miles: milesMatch ? parseInt(milesMatch[1], 10) : 0,
        duration: durMatch ? durMatch[1] : undefined,
        equipment: equipMatch ? equipMatch[1] : "53' Trailer",
        action: actMatch ? actMatch[1] : "Drop",
        driver: dMatch ? dMatch[1] : undefined,
      });
    }

    // Layer 3: Chunk-based Token Fallback for any 11[A-Z0-9]{7} token found in text
    const allSubIds = Array.from(text.matchAll(/\b(11[A-Z0-9]{7})\b/gi)).map((m) => m[1].toUpperCase());
    for (const sid of allSubIds) {
      if (seenSubIds.has(sid)) continue;
      if (currentTripId && sid === currentTripId.toUpperCase()) continue;
      const idx = text.indexOf(sid);
      if (idx !== -1) {
        const chunk = text.slice(idx, idx + 180);
        const facs = Array.from(chunk.matchAll(/\b([A-Za-z0-9_]{3,24})\b/g))
          .map((m) => m[1])
          .filter((f) => f.toUpperCase() !== sid)
          .filter((f) => !["CDT", "CST", "EDT", "EST", "PDT", "PST", "MDT", "MST", "UTC"].includes(f.toUpperCase()))
          .filter((f) => !isBadFac(f));
        if (facs.length >= 2) {
          const milesMatch = chunk.match(/\b(\d+)\s*mi\b/i);
          const durMatch = chunk.match(/\b(\d+h\s*\d+m|\d+h|\d+m)\b/i);
          const actMatch = chunk.match(/\b(Live\/Drop|Drop|Live|Hook|Pickup)\b/i);
          const dMatch = chunk.match(/\b([A-Z]\.\s*[A-Za-z0-9\-]+)\b/);
          addSubTrip({
            id: sid,
            fromFacility: facs[0],
            toFacility: facs[1],
            miles: milesMatch ? parseInt(milesMatch[1], 10) : 0,
            duration: durMatch ? durMatch[1] : undefined,
            action: actMatch ? actMatch[1] : "Drop",
            driver: dMatch ? dMatch[1] : undefined,
          });
        }
      }
    }

    // 3. Extract Clean Addresses e.g. "111 Gembler Rd, San Antonio, TX 78219" or "2956 MAIN ST BUDA, BUDA, TX 78610"
    const addressRegex = /((?:PVT\s+ST\s+AT\s+)?\d+\s+[A-Za-z0-9\s\.\-]{2,45}(?:Rd|St|Ave|Dr|Blvd|Way|Ct|Ln|Hwy|Pkwy|Highway\s*\d+|Loop\s*\d+|Parkway|Boulevard|Lane|Drive|Road|Street))[,\s\n\r]+([A-Za-z\s]{3,20}),\s*([A-Z]{2})(?:\s+(\d{5}))?/gi;
    const foundAddresses = [];
    let addrMatch;
    while ((addrMatch = addressRegex.exec(text)) !== null) {
      let rawStreet = addrMatch[1].trim();
      const cleanStreet = rawStreet
        .replace(/^[\s\S]*?(?:Report delay|delay|CDT|CST|EDT|EST)\s*/i, "")
        .replace(/^[\s\S]*?\b(\d+\s+[A-Za-z0-9\s\.\-]+(?:Rd|St|Ave|Dr|Blvd|Way|Ct|Ln|Hwy|Pkwy|Highway\s*\d+|Loop\s*\d+|Parkway|Boulevard|Lane|Drive|Road|Street))/i, "$1")
        .trim();

      foundAddresses.push({
        street: cleanStreet || rawStreet,
        city: addrMatch[2].trim(),
        state: addrMatch[3].trim(),
        zip: addrMatch[4] ? addrMatch[4].trim() : undefined,
      });
    }

    // 4. Extract Expanded Stop Times & Schedule Windows
    const expandedStopRegex = /(?:^|\n)\s*(\d{1,2})\s+([A-Za-z0-9_]{3,24})[^\n\r]*(?:Tractor\s*ID[^\n\r]*?(bobtail|[A-Za-z0-9\-]+))?[^\n\r]*?Sch\.\s*(\d{1,2}\s+[A-Za-z]{3},?\s+\d{1,2}:\d{2}\s*(?:AM|PM)?[A-Z]{0,4})[^\n\r]*?Sch\.\s*(\d{1,2}\s+[A-Za-z]{3},?\s+\d{1,2}:\d{2}\s*(?:AM|PM)?[A-Z]{0,4})?/gi;
    const stopDetailsMap = new Map();
    let expMatch;
    while ((expMatch = expandedStopRegex.exec(text)) !== null) {
      const seq = parseInt(expMatch[1], 10);
      const fac = expMatch[2];
      const tractor = expMatch[3];
      const arrTime = expMatch[4] ? parseRelayDateTime(expMatch[4], false) : undefined;
      const depTime = expMatch[5] ? parseRelayDateTime(expMatch[5], false) : undefined;
      stopDetailsMap.set(seq, { fac, tractor, arrTime, depTime });
    }

    // 5. Extract ARN numbers & Reference IDs
    const arnMatches = Array.from(text.matchAll(/ARN\s*#?\s*(\d{8,14})/gi)).map((m) => m[1]);
    const apptMatch = text.match(/Appointment\s*Id\s*(\d{8,16})/i);
    const appointmentId = apptMatch ? apptMatch[1] : undefined;

    // 6. Extract CPT (Critical Pull Time)
    const cptMatch = text.match(/CPT\s+([A-Za-z0-9\s,:]+(?:AM|PM|CDT|CST|EDT|EST)?)/i);
    const cptTime = cptMatch ? cptMatch[1].trim() : undefined;

    // 7. Extract Total Miles (sum of legs or stated miles)
    let totalMiles = 0;
    if (subTrips.length > 0) {
      totalMiles = subTrips.reduce((acc, l) => acc + (l.miles || 0), 0);
    }
    if (totalMiles === 0) {
      const milesMatch = text.match(/([0-9,]+)\s*mi\b/i);
      if (milesMatch) totalMiles = parseInt(milesMatch[1].replace(/,/g, ""), 10);
    }

    // 8. Build Ordered Stops Array (Sequential stops 1 through N)
    const stopsList = [];
    const cityStateMatches = Array.from(preprocessedText.matchAll(/([A-Za-z\s\.\-]{3,24}),\s*([A-Z]{2})(?:\s+(\d{5}))?/g));

    if (subTrips.length > 0) {
      // Add Origin Stop (Stop 1)
      const firstLeg = subTrips[0];
      const firstDetails = stopDetailsMap.get(firstLeg.fromSeq);
      const addr1 = foundAddresses[0];
      const oCity = addr1?.city || (cityStateMatches[0] && cityStateMatches[0][1].trim()) || "San Antonio";
      const oState = addr1?.state || (cityStateMatches[0] && cityStateMatches[0][2].trim()) || "TX";

      stopsList.push({
        sequenceNumber: firstLeg.fromSeq || 1,
        type: "pickup",
        activity: "pickup",
        facilityCode: firstLeg.fromFacility,
        city: oCity,
        state: oState,
        postalCode: addr1?.zip || "78219",
        address: addr1?.street ? `${addr1.street}, ${oCity}, ${oState}` : `Amazon Logistics Facility [${firstLeg.fromFacility}] - ${oCity}, ${oState}`,
        appointmentTime: firstDetails?.arrTime || parentPickupTime,
        departureTime: firstDetails?.depTime || undefined,
        tractorId: firstDetails?.tractor || (/bobtail/i.test(text) ? "bobtail" : undefined),
        subTripId: firstLeg.id,
        arnNumber: arnMatches[0] || undefined,
        cptTime: cptTime || undefined,
        isBobtail: /bobtail/i.test(text),
        status: "pending",
        notes: `Sub-Trip #${firstLeg.id} (Leg 1 Origin - ${firstLeg.fromFacility})`,
      });

      // Add Destination of each sub-trip leg (Stops 2..N)
      subTrips.forEach((leg, idx) => {
        const isLast = idx === subTrips.length - 1;
        const legDetails = stopDetailsMap.get(leg.toSeq);
        const addr = foundAddresses[idx + 1] || (isLast ? (foundAddresses[foundAddresses.length - 1] || addr1) : undefined);
        const legCityMatch = (cityStateMatches[idx + 1] && cityStateMatches[idx + 1][1].trim()) || (cityStateMatches[cityStateMatches.length - 1] && cityStateMatches[cityStateMatches.length - 1][1].trim());
        const legStateMatch = (cityStateMatches[idx + 1] && cityStateMatches[idx + 1][2].trim()) || (cityStateMatches[cityStateMatches.length - 1] && cityStateMatches[cityStateMatches.length - 1][2].trim());
        const dCity = addr?.city || legCityMatch || (leg.toFacility.startsWith("SAT") ? "San Antonio" : leg.toFacility.startsWith("AUS") ? "Austin" : leg.toFacility.startsWith("BTR") ? "Baton Rouge" : leg.toFacility);
        const dState = addr?.state || legStateMatch || (leg.toFacility.startsWith("BTR") ? "LA" : "TX");

        const stepEstimatedTime = new Date(new Date(parentPickupTime).getTime() + (idx + 1) * 2 * 3600000).toISOString();
        const legArn = arnMatches[idx] || (arnMatches.length === 1 ? arnMatches[0] : undefined);

        stopsList.push({
          sequenceNumber: leg.toSeq || idx + 2,
          type: isLast ? "delivery" : "intermediate",
          activity: leg.action || (isLast ? "delivery" : "drop_hook"),
          facilityCode: leg.toFacility,
          city: dCity,
          state: dState,
          postalCode: addr?.zip || undefined,
          address: addr?.street ? `${addr.street}, ${dCity}, ${dState}` : `Amazon Facility [${leg.toFacility}] - ${dCity}, ${dState}`,
          appointmentTime: isLast ? parentDeliveryTime : (legDetails?.arrTime || stepEstimatedTime),
          departureTime: legDetails?.depTime || undefined,
          tractorId: legDetails?.tractor || undefined,
          subTripId: leg.id,
          legIndex: leg.legIndex,
          legMiles: leg.miles,
          legDuration: leg.duration,
          legAction: leg.action,
          arnNumber: legArn,
          isBobtail: /bobtail/i.test(text),
          status: "pending",
          notes: `Sub-Trip #${leg.id} (Leg ${leg.legIndex}: ${leg.fromFacility} ➔ ${leg.toFacility}${leg.miles > 0 ? ` • ${leg.miles} mi` : ""}${leg.action ? ` • ${leg.action}` : ""})`,
        });
      });
    } else {
      // Direct 2-stop summary extraction from row columns
      let cellOriginText = cells[2] ? (cells[2].innerText || cells[2].textContent || "").trim() : "";
      let cellDestText = cells[3] ? (cells[3].innerText || cells[3].textContent || "").trim() : "";

      const facilityMatches = Array.from(preprocessedText.matchAll(/(?:\[([A-Z0-9]{3,6})\]|\b([A-Z]{3,4}[0-9]{1,2})\b)/g));
      const cleanFacilities = facilityMatches
        .map((m) => m[1] || m[2])
        .filter((f) => {
          const upper = f.toUpperCase();
          if (["POST", "TRIP", "TOUR", "LOAD", "TYPE", "RATE", "TIME", "STOP", "CITY", "DEST", "FROM", "AUTO", "VIEW", "INFO", "COST", "FEES", "PAID", "DAYS", "EDIT", "DATE", "USER", "MORE", "SHOW", "HIDE", "NAME", "PAGE", "NEXT", "BACK", "SAVE", "EXIT", "HELP", "TEAM", "UNIT", "TEST", "WARN", "ROLE", "LIVE", "DOCK", "GATE", "SEMI", "VANS", "FLAT", "REEF", "AMZN", "SYNC", "MENU", "AMAZON", "RELAY", "TOTAL", "DROP", "HOOK", "MILES", "HOUR", "HOURS", "WEEK", "CDT", "CST", "EDT", "EST", "PDT", "PST", "MDT", "MST", "UTC", "CDL", "TWIC", "FAST", "TTA", "LCV", "NC"].includes(upper)) return false;
          // Substring protection against VRID (e.g. XMB06 inside B-56T3XMB06)
          if (currentTripId && currentTripId.toUpperCase().includes(upper)) return false;
          return true;
        });

      const oFac = (cellOriginText.match(/\b([A-Z]{3,4}[0-9]{1,2})\b/)?.[1]) || cleanFacilities[0] || undefined;
      const oMatch = (cellOriginText && cellOriginText.match(/([A-Za-z\s\.\-]{3,24}),\s*([A-Z]{2})(?:\s+(\d{5}))?/)) || cityStateMatches[0];
      const oCity = (oMatch && oMatch[1].trim()) || (foundAddresses[0] && foundAddresses[0].city) || (oFac ? `Facility ${oFac}` : "San Antonio");
      const oState = (oMatch && oMatch[2].trim()) || (foundAddresses[0] && foundAddresses[0].state) || "TX";
      const oZip = (oMatch && oMatch[3]) || (foundAddresses[0] && foundAddresses[0].zip) || undefined;

      const dFac = (cellDestText.match(/\b([A-Z]{3,4}[0-9]{1,2})\b/)?.[1]) || (cleanFacilities.length > 1 ? cleanFacilities[cleanFacilities.length - 1] : undefined) || oFac;
      const dMatch = (cellDestText && cellDestText.match(/([A-Za-z\s\.\-]{3,24}),\s*([A-Z]{2})(?:\s+(\d{5}))?/)) || (cityStateMatches.length > 1 ? cityStateMatches[cityStateMatches.length - 1] : cityStateMatches[0]);
      const dCity = (dMatch && dMatch[1].trim()) || (foundAddresses[1] && foundAddresses[1].city) || oCity;
      const dState = (dMatch && dMatch[2].trim()) || (foundAddresses[1] && foundAddresses[1].state) || oState;
      const dZip = (dMatch && dMatch[3]) || (foundAddresses[1] && foundAddresses[1].zip) || undefined;

      stopsList.push({
        sequenceNumber: 1,
        type: "pickup",
        activity: "pickup",
        facilityCode: oFac,
        city: oCity,
        state: oState,
        postalCode: oZip,
        address: foundAddresses[0] ? `${foundAddresses[0].street}, ${foundAddresses[0].city}, ${foundAddresses[0].state}` : (oFac ? `Amazon Facility [${oFac}] - ${oCity}, ${oState}` : `${oCity}, ${oState}`),
        appointmentTime: parentPickupTime,
        arnNumber: arnMatches[0] || undefined,
        cptTime: cptTime || undefined,
        isBobtail: /bobtail/i.test(text),
        status: "pending",
      });

      stopsList.push({
        sequenceNumber: 2,
        type: "delivery",
        activity: "delivery",
        facilityCode: dFac,
        city: dCity,
        state: dState,
        postalCode: dZip,
        address: foundAddresses[1] ? `${foundAddresses[1].street}, ${foundAddresses[1].city}, ${foundAddresses[1].state}` : (dFac ? `Amazon Facility [${dFac}] - ${dCity}, ${dState}` : `${dCity}, ${dState}`),
        appointmentTime: parentDeliveryTime,
        arnNumber: arnMatches[1] || arnMatches[0] || undefined,
        isBobtail: /bobtail/i.test(text),
        status: "pending",
      });
    }

    const firstStop = stopsList[0] || {};
    const lastStop = stopsList[stopsList.length - 1] || firstStop;

    return {
      stops: stopsList,
      subTrips,
      subTripsCount: subTrips.length,
      originCity: firstStop.city || "San Antonio",
      originState: firstStop.state || "TX",
      originFacilityCode: firstStop.facilityCode,
      originAddress: firstStop.address,
      pickupTime: parentPickupTime,
      destCity: lastStop.city || firstStop.city || "San Antonio",
      destState: lastStop.state || firstStop.state || "TX",
      destFacilityCode: lastStop.facilityCode,
      destAddress: lastStop.address,
      deliveryTime: parentDeliveryTime,
      distanceMiles: totalMiles > 0 ? totalMiles : undefined,
      subLegsCount: subTrips.length,
      subLegsIds: subTrips.map((l) => l.id),
      arnNumbers: arnMatches,
      appointmentId,
      cptTime,
    };
  }

  // 5. Targeted Screen Scanner strictly preserving vertical top-to-bottom Relay Screen Order
  function scanDomForTours(options = {}) {
    const foundTours = [];
    const seenIds = new Set();
    let currentScreenIndex = 0;

    const blockIdRegex = /\b(B-[A-Za-z0-9]{9})\b/i;
    const singleIdRegex = /\b(T-[A-Za-z0-9]{9})\b/i;

    // 1. Collect all table rows and card rows across Amazon Relay
    const rowSelectors = [
      'table tbody tr:not([class*="header" i])',
      'table tr:not([class*="header" i])',
      'div[role="row"]:not([role="columnheader" i])',
      'li[class*="awsui-cards-card-item" i]',
      'div[class*="awsui_card_" i]',
      '[class*="trip-card" i]',
      '[class*="block-tour" i]',
      '[class*="tour-card" i]',
      '[class*="awsui-table-row" i]',
    ];

    const candidateRows = [];
    const seenRowNodes = new Set();

    // A. Discover rows via standard table/card selectors
    document.querySelectorAll(rowSelectors.join(", ")).forEach((row) => {
      if (row === document.body || row === document.documentElement || (row.id && row.id.includes("ud-"))) return;
      const rowText = (row.innerText || row.textContent || "").trim();
      if (blockIdRegex.test(rowText) || singleIdRegex.test(rowText)) {
        if (!seenRowNodes.has(row)) {
          seenRowNodes.add(row);
          candidateRows.push(row);
        }
      }
    });

    // B. Discover any rows containing Tour ID links that might have escaped the selectors
    const idLinks = Array.from(document.querySelectorAll('a[href*="/trips/"], a[href*="/tours/"], [class*="tour-id"], [class*="trip-id"]'));
    for (const link of idLinks) {
      const row = link.closest('tr:not([class*="header" i]), [role="row"]:not([role="columnheader" i]), li, [class*="card" i]');
      if (row && !seenRowNodes.has(row) && row !== document.body && row !== document.documentElement) {
        seenRowNodes.add(row);
        candidateRows.push(row);
      }
    }

    // C. Deep Element Search: Find elements containing Tour IDs and resolve to their true table row or card
    const allIdElements = Array.from(
      document.querySelectorAll('a, button, span, div, p, strong, td, th')
    ).filter((el) => {
      if (el.id && el.id.includes("ud-")) return false;
      const t = (el.innerText || el.textContent || "").trim();
      return blockIdRegex.test(t) || singleIdRegex.test(t);
    });

    for (const el of allIdElements) {
      // Find the true enclosing TR or Card container (supporting Cloudscape Enhanced cards)
      const startEl = el.parentElement || el;
      let row =
        startEl.closest('table tbody tr:not([class*="header" i]), table tr:not([class*="header" i]), div[role="row"]:not([role="columnheader" i]), li[class*="awsui-cards-card-item" i], div[class*="awsui_card_" i], [class*="trip-card" i], [class*="tour-card" i], [class*="awsui-table-row" i]') ||
        startEl.closest('tr, [role="row"]');
      if (!row) {
        // Climb ancestors until hitting a multi-tour wrapper or page body
        let cur = startEl;
        while (cur && cur.parentElement && cur.parentElement !== document.body && cur.parentElement !== document.documentElement) {
          const pTxt = (cur.parentElement.innerText || cur.parentElement.textContent || "").trim();
          const bCount = new Set((pTxt.match(/\bB-[A-Za-z0-9]{9}\b/gi) || []).map((x) => x.toUpperCase())).size;
          if (bCount > 1 || pTxt.length > 2500) break;
          cur = cur.parentElement;
        }
        row = cur;
      }
      if (row && !seenRowNodes.has(row) && row !== document.body && row !== document.documentElement) {
        seenRowNodes.add(row);
        candidateRows.push(row);
      }
    }

    // 2. Select the most complete enclosing container for each unique Tour ID
    // Filter out parent wrappers holding multiple tours, and among candidates for a given Tour ID,
    // select the one with the maximum text content (full table row or card) to retain dates, driver, and stops.
    const tourRowMap = new Map();

    for (const r of candidateRows) {
      if (!r || r === document.body || r === document.documentElement) continue;
      const t = (r.innerText || r.textContent || "").trim();
      const bMatches = t.match(/\b(B-[A-Za-z0-9]{9})\b/gi) || [];
      const tMatches = t.match(/\b(T-[A-Za-z0-9]{9})\b/gi) || [];

      // If it contains multiple B- tours, it's a multi-tour table/container, skip it
      if (bMatches.length > 1) continue;
      if (bMatches.length === 0 && tMatches.length > 1) continue;

      const primaryId = bMatches.length === 1 ? bMatches[0].toUpperCase() : (tMatches.length === 1 ? tMatches[0].toUpperCase() : null);
      if (!primaryId) continue;

      const existing = tourRowMap.get(primaryId);
      if (!existing || t.length > (existing.innerText || existing.textContent || "").trim().length) {
        tourRowMap.set(primaryId, r);
      }
    }

    // 3. Sort candidate rows strictly by vertical visual position
    const validCandidateRows = Array.from(tourRowMap.values());
    validCandidateRows.sort((a, b) => {
      const rectA = a.nodeType === 1 ? a.getBoundingClientRect() : { top: 0, left: 0 };
      const rectB = b.nodeType === 1 ? b.getBoundingClientRect() : { top: 0, left: 0 };
      const topA = rectA.top + (window.scrollY || window.pageYOffset || 0);
      const topB = rectB.top + (window.scrollY || window.pageYOffset || 0);
      if (Math.abs(topA - topB) > 3) {
        return topA - topB;
      }
      return rectA.left - rectB.left;
    });

    // 4. Block-First Priority:
    // On Carrier Trips pages, or if ANY Block Tours (B-...) exist on this screen, only B-... rows are primary tours.
    const hasBlockTours = validCandidateRows.some((r) => blockIdRegex.test(r.innerText || r.textContent || ""));
    const isCarrierTripsPage =
      window.location.href.includes("/trips") ||
      window.location.href.includes("/tours") ||
      window.location.href.includes("/carrier");

    const requireBlockTours = hasBlockTours || isCarrierTripsPage;

    // 5. Extract tours from each row
    for (let i = 0; i < validCandidateRows.length; i++) {
      const node = validCandidateRows[i];
      const rowRawText = (node.innerText || node.textContent || "").trim();

      const match = requireBlockTours
        ? rowRawText.match(blockIdRegex)
        : (rowRawText.match(blockIdRegex) || rowRawText.match(singleIdRegex));

      if (!match) continue; // Skip sub-leg rows or non-matching rows

      let tripId = match[1].toUpperCase();
      if (tripId.length === 12 && tripId.endsWith("C")) tripId = tripId.slice(0, 11);
      if (seenIds.has(tripId)) continue;
      seenIds.add(tripId);

      // Extract driver directly from primary row BEFORE appending any sibling text
      let driverName = extractDriverName(node, rowRawText);

      // Build row text including input values (Cloudscape Autosuggest / inputs)
      let text = rowRawText;
      if (node.querySelectorAll) {
        const inputs = Array.from(node.querySelectorAll("input, select, textarea, [role='combobox']"));
        const inputVals = inputs
          .map((inp) => (inp.value || inp.getAttribute("value") || "").trim())
          .filter(Boolean);
        if (inputVals.length > 0) text += " " + inputVals.join(" ");

        const buttons = Array.from(node.querySelectorAll("button, [role='button'], [class*='trigger'], [class*='select']"));
        const btnTexts = buttons
          .map((btn) => (btn.innerText || btn.textContent || "").trim())
          .filter(Boolean);
        if (btnTexts.length > 0) text += " " + btnTexts.join(" ");
      }

      // If driver was not detected from rowRawText, try with extended node text
      if (driverName === "Assigned Driver") {
        const fallbackDriver = extractDriverName(node, text);
        if (fallbackDriver !== "Assigned Driver") driverName = fallbackDriver;
      }

      // Check if subsequent sibling rows are expanded sub-legs for this tour
      const siblingNodes = [];
      let sib = node.nextElementSibling;
      while (sib) {
        const sibText = (sib.innerText || sib.textContent || "").trim();
        // If sib contains another primary Tour ID, stop immediately!
        if (requireBlockTours && blockIdRegex.test(sibText)) break;
        if (!requireBlockTours && (blockIdRegex.test(sibText) || singleIdRegex.test(sibText))) break;

        siblingNodes.push(sib);
        text += "\n" + sibText;
        if (sib.querySelectorAll) {
          const sibInputs = Array.from(sib.querySelectorAll("input, select"))
            .map((inp) => (inp.value || inp.getAttribute("value") || "").trim())
            .filter(Boolean);
          if (sibInputs.length > 0) text += " " + sibInputs.join(" ");
        }
        sib = sib.nextElementSibling;
      }

      // If driver is still Assigned Driver, check if any sibling row has the driver
      if (driverName === "Assigned Driver") {
        for (const sNode of siblingNodes) {
          const sText = (sNode.innerText || sNode.textContent || "").trim();
          const cand = extractDriverName(sNode, sText);
          if (cand !== "Assigned Driver") {
            driverName = cand;
            break;
          }
        }
      }

      try {
        // Extract Starts in / Expires in first so it can anchor pickupTime
        const startsMatch = text.match(/Starts\s*in\s*(\d+h\s*\d+m|\d+h|\d+m)/i);
        const startsIn = startsMatch ? startsMatch[1] : undefined;

        const expiresMatch = text.match(/Expires\s*in\s*(\d+h\s*\d+m|\d+h|\d+m)/i);
        const expiresIn = expiresMatch ? expiresMatch[1] : undefined;

        // Extract Multi-Leg Structure & All Stops
        const blockStructure = extractBlockTourStructure(node, text, siblingNodes, startsIn, tripId, driverName);

        // Extract Contract Code
        const contractMatch = text.match(/\b(C-[0-9A-Za-z]{9})\b/) || text.match(/(C-[0-9A-Za-z]{9})/);
        const contractCode = contractMatch ? contractMatch[1] : "C-0003CJ8P7";

        // Extract Driver Mode (e.g. Solo 38h, Solo 14h, Team)
        const driverModeMatch = text.match(/\b(Solo|Team)\s*(?:👤|👤👤)?\s*(\d{1,2}h)?\b/i);
        const driverMode = driverModeMatch ? `${driverModeMatch[1]} ${driverModeMatch[2] || ""}`.trim() : "Solo 14h";

        // Extract Endorsements / Requirements
        const endorsements = [];
        if (/\bCDL\b/i.test(text)) endorsements.push("CDL");
        if (/\bBNSF_UIIA_EPA\b/i.test(text)) endorsements.push("BNSF_UIIA_EPA");
        if (/\bUIIA_MC\b/i.test(text)) endorsements.push("UIIA_MC");
        if (/\bTWIC\b/i.test(text)) endorsements.push("TWIC");
        if (/\bFAST\b/i.test(text)) endorsements.push("FAST");
        if (/\bTTA\b/i.test(text)) endorsements.push("TTA");
        if (/\bLCV\b/i.test(text)) endorsements.push("LCV");

        const isAcceptable = /Accept\b/.test(text) && !/Accepted\b/.test(text);
        const acceptanceStatus = isAcceptable ? "pending_acceptance" : "confirmed";

        // Status (Check Delay/Cancelled BEFORE In-Transit so delayed active loads trigger urgent alerts!)
        let status = "upcoming";
        const textWithoutReportBtn = text.replace(/report\s*(?:a\s*)?delay/gi, "");
        if (/\b(?:cancelled|canceled|void)\b/i.test(textWithoutReportBtn)) {
          status = "cancelled";
        } else if (/\b(?:delayed|delay\s*reported|at\s*risk|disrupted)\b/i.test(textWithoutReportBtn)) {
          status = "delayed";
        } else if (/\b(?:delivered|completed)\b/i.test(textWithoutReportBtn)) {
          status = "delivered";
        } else if (/in\s*transit|en\s*route|on\s*road/i.test(textWithoutReportBtn)) {
          status = "in_transit";
        } else if (/at\s*pickup|arrived\s*at\s*origin/i.test(textWithoutReportBtn)) {
          status = "at_pickup";
        } else if (/at\s*delivery|arrived\s*at\s*dest/i.test(textWithoutReportBtn)) {
          status = "at_delivery";
        }

        const tourObj = {
          vrid: tripId,
          source: "amazon_relay",
          equipment: /53'\s*Trailer/i.test(text) ? "53' Trailer" : "Dry Van (53')",
          rateUSD: 0,
          weightLbs: 38000,
          distanceMiles: blockStructure.distanceMiles,
          originCity: blockStructure.originCity,
          originState: blockStructure.originState,
          originAddress: blockStructure.originAddress,
          originFacilityCode: blockStructure.originFacilityCode,
          pickupTime: blockStructure.pickupTime,
          destCity: blockStructure.destCity,
          destState: blockStructure.destState,
          destAddress: blockStructure.destAddress,
          destFacilityCode: blockStructure.destFacilityCode,
          deliveryTime: blockStructure.deliveryTime,
          stops: blockStructure.stops,
          totalStopsCount: blockStructure.stops.length,
          subTrips: blockStructure.subTrips && blockStructure.subTrips.length > 0 ? blockStructure.subTrips : undefined,
          subTripsCount: blockStructure.subTripsCount > 0 ? blockStructure.subTripsCount : undefined,
          contractCode,
          arnNumbers: blockStructure.arnNumbers,
          appointmentId: blockStructure.appointmentId,
          cptTime: blockStructure.cptTime,
          driverMode,
          endorsements: endorsements.length > 0 ? endorsements : undefined,
          acceptanceStatus,
          startsIn,
          expiresIn,
          isBobtail: /bobtail/i.test(text),
          status,
          screenIndex: currentScreenIndex++,
          driverName: driverName,
          driverPhone: "+1 (555) 000-0000",
          tractorNumber: "UD-AMZ",
          trailerNumber: "TR-5300",
          carrierName: "Chism Tracking / Unique Dispatch",
          carrierMcDot: contractCode,
          notes: `Amazon Relay Contract: ${contractCode} | Sub-Trips: ${blockStructure.subTripsCount > 0 ? blockStructure.subTrips.map(s => s.id).join(", ") : "Direct"} | Screen #${currentScreenIndex}${blockStructure.arnNumbers && blockStructure.arnNumbers.length > 0 ? ` | ARN: ${blockStructure.arnNumbers.join(", ")}` : ""}`,
        };

        // Merge with API captured tour if available
        const apiTour = capturedApiToursMap.get(tripId);
        if (apiTour) {
          if (tourObj.driverName === "Assigned Driver" && apiTour.driverName && apiTour.driverName !== "Assigned Driver") {
            tourObj.driverName = apiTour.driverName;
          }
          if (apiTour.stops && apiTour.stops.length > (tourObj.stops ? tourObj.stops.length : 0)) {
            tourObj.stops = apiTour.stops;
            tourObj.totalStopsCount = apiTour.stops.length;
          }
          if (apiTour.subTrips && apiTour.subTrips.length > (tourObj.subTrips ? tourObj.subTrips.length : 0)) {
            tourObj.subTrips = apiTour.subTrips;
            tourObj.subTripsCount = apiTour.subTrips.length;
          }
          if (apiTour.distanceMiles && !tourObj.distanceMiles) {
            tourObj.distanceMiles = apiTour.distanceMiles;
          }
          if (apiTour.rateUSD > 0 && tourObj.rateUSD === 0) {
            tourObj.rateUSD = apiTour.rateUSD;
          }
          if (apiTour.originFacilityCode && !tourObj.originFacilityCode) {
            tourObj.originFacilityCode = apiTour.originFacilityCode;
          }
          if (apiTour.destFacilityCode && !tourObj.destFacilityCode) {
            tourObj.destFacilityCode = apiTour.destFacilityCode;
          }
        }

        foundTours.push(tourObj);
      } catch (err) {
        console.warn("Tour parse warning:", err);
      }
    }

    // 6. Merge found tours into persistent masterToursMap (check both URL & active Relay tab DOM)
    const hrefLower = window.location.href.toLowerCase();
    const activeTabEls = Array.from(
      document.querySelectorAll('[role="tab"][aria-selected="true"], [aria-current="page"], [class*="tab"][class*="active"], button[aria-pressed="true"]')
    ).filter((el) => !el.closest?.("#ud-relay-ops-panel"));
    const activeTabText = activeTabEls.map((el) => (el.innerText || el.textContent || "").toLowerCase()).join(" ");

    const isTransitPage =
      hrefLower.includes("in-transit") ||
      hrefLower.includes("in_transit") ||
      /\bin[\s-]*transit\b/i.test(activeTabText);
    const isUpcomingPage =
      hrefLower.includes("upcoming") ||
      (!isTransitPage && /\bupcoming\b/i.test(activeTabText));

    foundTours.forEach((tour) => {
      if (!tour || !tour.vrid) return;
      if (isTransitPage && tour.status !== "delayed" && tour.status !== "delivered") {
        tour.status = "in_transit";
      } else if (isUpcomingPage && tour.status !== "delayed" && tour.status !== "in_transit" && tour.status !== "delivered") {
        tour.status = "upcoming";
      }

      if (masterToursMap.has(tour.vrid)) {
        masterToursMap.set(tour.vrid, mergeTourSafely(masterToursMap.get(tour.vrid), tour));
      } else {
        masterToursMap.set(tour.vrid, tour);
      }
    });

    // 7. Also merge any captured API tours safely (never overwrite DOM driver/timestamps with fallback data)
    if (capturedApiToursMap.size > 0) {
      capturedApiToursMap.forEach((apiTour, vrid) => {
        if (apiTour && vrid) {
          if (masterToursMap.has(vrid)) {
            masterToursMap.set(vrid, mergeTourSafely(masterToursMap.get(vrid), apiTour));
          } else if (!requireBlockTours || vrid.startsWith("B-")) {
            apiTour.screenIndex = currentScreenIndex++;
            masterToursMap.set(vrid, apiTour);
          }
        }
      });
    }

    // 8. Compile ordered tours from master map (Always preserves both Upcoming & In Transit)
    latestOrderedTours = Array.from(masterToursMap.values());
    persistMasterTours(false, Boolean(options?.replacePool));

    return latestOrderedTours;
  }

  // ==========================================
  // 6. Web Audio Siren Synthesizer Engine
  // ==========================================
  let userGestureDetected = false;

  class SirenAudioEngine {
    constructor() {
      this.audioCtx = null;
      this.oscillator = null;
      this.gainNode = null;
      this.timer = null;
      this.isPlaying = false;
      this.isMuted = false;
      this.pendingAlertAlarm = false;
    }

    init() {
      if (!userGestureDetected || window.self !== window.top) return false;
      try {
        if (!this.audioCtx) {
          const AudioContextClass = window.AudioContext || window.webkitAudioContext;
          if (AudioContextClass) {
            this.audioCtx = new AudioContextClass();
          }
        }
        if (this.audioCtx && this.audioCtx.state === "suspended") {
          this.audioCtx.resume().catch(() => {});
        }
        return Boolean(this.audioCtx);
      } catch (e) {
        return false;
      }
    }

    playPulse() {
      if (!this.audioCtx || this.isMuted) return;
      try {
        const now = this.audioCtx.currentTime;
        const vol = Math.max(0.02, Math.min(0.6, Number(alertVolume) || 0.14));

        if (alertSoundStyle === "classic_siren") {
          // Milder triangle pulse for urgent mode (far softer than raw sawtooth)
          const osc = this.audioCtx.createOscillator();
          const gain = this.audioCtx.createGain();
          osc.type = "triangle";
          osc.frequency.setValueAtTime(660, now);
          osc.frequency.linearRampToValueAtTime(520, now + 0.35);
          gain.gain.setValueAtTime(0.001, now);
          gain.gain.linearRampToValueAtTime(vol, now + 0.04);
          gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.55);
          osc.connect(gain);
          gain.connect(this.audioCtx.destination);
          osc.start(now);
          osc.stop(now + 0.6);
          return;
        }

        if (alertSoundStyle === "gentle_bell") {
          // Single quiet warm bell tone
          const osc = this.audioCtx.createOscillator();
          const gain = this.audioCtx.createGain();
          osc.type = "sine";
          osc.frequency.setValueAtTime(587.33, now); // D5
          gain.gain.setValueAtTime(0.0005, now);
          gain.gain.linearRampToValueAtTime(vol * 0.75, now + 0.03);
          gain.gain.exponentialRampToValueAtTime(0.0001, now + 1.1);
          osc.connect(gain);
          gain.connect(this.audioCtx.destination);
          osc.start(now);
          osc.stop(now + 1.15);
          return;
        }

        // Default: "soft_chime" — calm two-note marimba-like chime (C5 -> E5)
        const notes = [
          { freq: 523.25, delay: 0, dur: 0.7 },
          { freq: 659.25, delay: 0.22, dur: 0.9 },
        ];
        notes.forEach((n) => {
          const osc = this.audioCtx.createOscillator();
          const gain = this.audioCtx.createGain();
          osc.type = "sine";
          osc.frequency.setValueAtTime(n.freq, now + n.delay);
          gain.gain.setValueAtTime(0.0005, now + n.delay);
          gain.gain.linearRampToValueAtTime(vol, now + n.delay + 0.03);
          gain.gain.exponentialRampToValueAtTime(0.0001, now + n.delay + n.dur);
          osc.connect(gain);
          gain.connect(this.audioCtx.destination);
          osc.start(now + n.delay);
          osc.stop(now + n.delay + n.dur + 0.05);
        });
      } catch (e) {}
    }

    start() {
      // One-shot non-looping notification burst: plays only when a NEW action alert triggers, never continuously forever
      if (this.isPlaying || this.isMuted || window.self !== window.top) return;

      if (!userGestureDetected) {
        this.pendingAlertAlarm = true;
        this.updatePendingUiBanner();
        return;
      }

      this.init();
      if (!this.audioCtx || this.audioCtx.state === "suspended") {
        this.pendingAlertAlarm = true;
        this.updatePendingUiBanner();
        return;
      }

      try {
        this.isPlaying = true;
        this.pendingAlertAlarm = false;
        this.updatePendingUiBanner();

        // Play clean 2-chime notification burst once, then stop automatically
        this.playPulse();
        setTimeout(() => {
          if (!this.isMuted) this.playPulse();
          this.isPlaying = false;
        }, 1250);
      } catch (e) {
        this.isPlaying = false;
      }
    }

    stop() {
      this.pendingAlertAlarm = false;
      this.updatePendingUiBanner();
      if (!this.isPlaying) return;
      this.isPlaying = false;
      if (this.timer) {
        clearInterval(this.timer);
        this.timer = null;
      }
      if (this.oscillator) {
        try {
          this.oscillator.stop();
          this.oscillator.disconnect();
        } catch (e) {}
        this.oscillator = null;
      }
      if (this.gainNode) {
        try {
          this.gainNode.disconnect();
        } catch (e) {}
        this.gainNode = null;
      }
    }

    toggleMute() {
      this.isMuted = !this.isMuted;
      if (this.isMuted) {
        this.stop();
      }
      return this.isMuted;
    }

    testSiren(durationMs = 2500) {
      userGestureDetected = true;
      this.start();
      setTimeout(() => {
        if (!hasActiveUnacknowledgedAlerts()) {
          this.stop();
        }
      }, durationMs);
    }

    updatePendingUiBanner() {
      try {
        const banner = document.getElementById("ud-audio-gesture-banner");
        if (banner) {
          banner.style.display = (this.pendingAlertAlarm && !this.isPlaying && !this.isMuted) ? "block" : "none";
        }
      } catch (e) {}
    }
  }

  const siren = new SirenAudioEngine();

  // Unlock AudioContext and trigger queued alarm once on first user interaction anywhere
  const unlockAudioOnGesture = () => {
    userGestureDetected = true;
    siren.init();
    if (siren.pendingAlertAlarm) {
      siren.start();
      evaluatedTourResults.forEach((item) => {
        item.alerts.forEach((a) => {
          if (!a.isAcknowledged) chimedAlertKeys.add(a.key);
        });
      });
      try {
        if (isExtensionValid() && chrome.storage && chrome.storage.local) {
          chrome.storage.local.set({ udChimedAlertKeys: Array.from(chimedAlertKeys).slice(-300) });
        }
      } catch (e) {}
    }
  };

  ["click", "pointerdown", "keydown", "touchstart"].forEach((evt) => {
    window.addEventListener(evt, unlockAudioOnGesture, { capture: true, passive: true });
    document.addEventListener(evt, unlockAudioOnGesture, { capture: true, passive: true });
  });

  // ==========================================
  // 7. Active Alerts Check
  // ==========================================

  function hasActiveUnacknowledgedAlerts() {
    return evaluatedStats.unacknowledgedAlerts > 0;
  }

  // ==========================================
  // 8. Priority & Milestone Evaluator
  // ==========================================
  function evaluateTourPriorities(tours) {
    const now = Date.now();
    let delayCount = 0;
    let checkin35hCount = 0;
    let delivery30mCount = 0;
    let latePickupCount = 0;
    let overdueDeliveryCount = 0;
    let inTransitCount = 0;
    let upcomingCount = 0;
    let historyCount = 0;
    let unacknowledgedAlertsCount = 0;

    const evaluated = tours.map((tour) => {
      const pickupMs = tour.pickupTime ? new Date(tour.pickupTime).getTime() : 0;
      const deliveryMs = tour.deliveryTime ? new Date(tour.deliveryTime).getTime() : 0;

      const minutesToPickup = pickupMs > 0 ? Math.floor((pickupMs - now) / 60000) : 999999;
      const minutesToDelivery = deliveryMs > 0 ? Math.floor((deliveryMs - now) / 60000) : 999999;

      const status = (tour.status || "").toLowerCase();
      const isDelivered = status === "delivered" || status === "completed" || status === "cancelled";
      const isDelayed =
        status === "delayed" ||
        /delayed|delay|at\s*risk|disrupted|late/i.test(tour.notes || "") ||
        /delayed|delay|disrupted/i.test(tour.acceptanceStatus || "");

      // Mutually exclusive clear phase assignment:
      const isInTransit = (status === "in_transit" || status === "at_pickup" || status === "at_delivery" || status.includes("transit") || status.includes("rolling")) && !isDelivered;
      const isUpcoming = !isInTransit && !isDelivered;

      const alerts = [];

      // Priority 1: Critical Delay / Disruption Raised (Applies to both Upcoming and In Transit)
      if (isDelayed && !isDelivered) {
        delayCount++;
        const alertKey = `${tour.vrid}_delay`;
        const isAck = acknowledgedAlertKeys.has(alertKey);
        if (!isAck) unacknowledgedAlertsCount++;

        alerts.push({
          key: alertKey,
          vrid: tour.vrid,
          phase: isInTransit ? "in_transit" : "upcoming",
          type: "delay",
          priorityRank: 1,
          isAcknowledged: isAck,
          badgeText: "🚨 DELAY RAISED",
          badgeColor: "#dc2626",
          badgeBg: "rgba(220, 38, 38, 0.12)",
          title: "Critical Relay Delay / Disruption Flagged",
          desc: "Tour marked as delayed or disrupted. Contact Amazon Relay Support & verify driver status immediately.",
          actionLabel: "Call Driver & Notify Amazon",
          suggestedMsg: `URGENT: Tour #${tour.vrid} (${tour.originFacilityCode || tour.originCity} to ${tour.destFacilityCode || tour.destCity}) has a disruption reported. Dispatcher is monitoring. Driver ${tour.driverName || ""}, please check in immediately.`,
          tour: tour,
        });
      }

      // Priority 2: Upcoming Milestones & Late Departures
      const pickupWindowMins = Math.max(5, Number(pickupAlertMinutes) || 210);
      const pickupWindowLabel = formatDurationShort(pickupWindowMins);
      if (isUpcoming) {
        // Milestone: Configurable Check-in Due (Default: 3.5h / 210m before pickup)
        if (minutesToPickup > 0 && minutesToPickup <= pickupWindowMins) {
          checkin35hCount++;
          const alertKey = `${tour.vrid}_pickup_3.5h`;
          const isAck = acknowledgedAlertKeys.has(alertKey);
          if (!isAck) unacknowledgedAlertsCount++;

          const h = Math.floor(minutesToPickup / 60);
          const m = minutesToPickup % 60;
          const timeStr = h > 0 ? `${h}h ${m}m` : `${m}m`;

          alerts.push({
            key: alertKey,
            vrid: tour.vrid,
            phase: "upcoming",
            type: "pickup_3.5h",
            priorityRank: 2,
            isAcknowledged: isAck,
            badgeText: `⚠️ ${pickupWindowLabel} CHECK-IN DUE`,
            badgeColor: "#d97706",
            badgeBg: "rgba(217, 119, 6, 0.12)",
            title: `Pickup in ${timeStr} • Driver Check-in Required`,
            desc: `Tour departs soon from ${tour.originFacilityCode || tour.originCity}. Send driver message to confirm on-time rolling status.`,
            actionLabel: "Send Driver Message",
            suggestedMsg: `Hello ${tour.driverName || "Driver"}, Unique Dispatch checking in. Your Amazon Relay Tour #${tour.vrid} pickup starts in ${timeStr} at ${tour.originFacilityCode || tour.originCity}. Please confirm you are on schedule with equipment ready. Thank you!`,
            tour: tour,
          });
        } else if (minutesToPickup <= 0 && pickupMs > 0 && !isDelayed) {
          // Late Departure Alert
          latePickupCount++;
          const alertKey = `${tour.vrid}_late_pickup`;
          const isAck = acknowledgedAlertKeys.has(alertKey);
          if (!isAck) unacknowledgedAlertsCount++;

          alerts.push({
            key: alertKey,
            vrid: tour.vrid,
            phase: "upcoming",
            type: "late_pickup",
            priorityRank: 1,
            isAcknowledged: isAck,
            badgeText: "🚨 LATE DEPARTURE",
            badgeColor: "#dc2626",
            badgeBg: "rgba(220, 38, 38, 0.12)",
            title: `Pickup Overdue by ${Math.abs(minutesToPickup)}m • Action Required`,
            desc: `Tour scheduled departure at ${tour.originFacilityCode || tour.originCity} has passed. Contact driver immediately.`,
            actionLabel: "Call Driver Urgently",
            suggestedMsg: `URGENT: Tour #${tour.vrid} scheduled pickup at ${tour.originFacilityCode || tour.originCity} is overdue by ${Math.abs(minutesToPickup)} minutes. Driver ${tour.driverName || ""}, please report status immediately.`,
            tour: tour,
          });
        }
      }

      // Priority 3: In-Transit Milestones & Overdue Deliveries
      const deliveryWindowMins = Math.max(1, Number(deliveryAlertMinutes) || 30);
      const deliveryWindowLabel = formatDurationShort(deliveryWindowMins);
      if (isInTransit) {
        // Milestone: Configurable Delivery Confirmation (Default: 30m before delivery)
        if (minutesToDelivery > 0 && minutesToDelivery <= deliveryWindowMins) {
          delivery30mCount++;
          const alertKey = `${tour.vrid}_delivery_30m`;
          const isAck = acknowledgedAlertKeys.has(alertKey);
          if (!isAck) unacknowledgedAlertsCount++;

          alerts.push({
            key: alertKey,
            vrid: tour.vrid,
            phase: "in_transit",
            type: "delivery_30m",
            priorityRank: 3,
            isAcknowledged: isAck,
            badgeText: `📞 ${deliveryWindowLabel} DELIVERY CONFIRMATION`,
            badgeColor: "#0284c7",
            badgeBg: "rgba(2, 132, 199, 0.12)",
            title: `Delivery in ${minutesToDelivery}m • Call Driver Now`,
            desc: `Approaching destination ${tour.destFacilityCode || tour.destCity}. Call driver to ensure smooth gate arrival & guard check-in.`,
            actionLabel: "Call Driver Immediately",
            suggestedMsg: `Hello ${tour.driverName || "Driver"}, Unique Dispatch here. Tour #${tour.vrid} final delivery at ${tour.destFacilityCode || tour.destCity} is scheduled in ${minutesToDelivery} minutes. Please call dispatch or confirm arrival once at the guard shack.`,
            tour: tour,
          });
        } else if (minutesToDelivery <= 0 && deliveryMs > 0 && !isDelayed) {
          // Overdue Delivery Alert
          overdueDeliveryCount++;
          const alertKey = `${tour.vrid}_overdue_delivery`;
          const isAck = acknowledgedAlertKeys.has(alertKey);
          if (!isAck) unacknowledgedAlertsCount++;

          alerts.push({
            key: alertKey,
            vrid: tour.vrid,
            phase: "in_transit",
            type: "overdue_delivery",
            priorityRank: 1,
            isAcknowledged: isAck,
            badgeText: "🚨 OVERDUE DELIVERY",
            badgeColor: "#dc2626",
            badgeBg: "rgba(220, 38, 38, 0.12)",
            title: `Delivery Overdue by ${Math.abs(minutesToDelivery)}m`,
            desc: `Arrival at ${tour.destFacilityCode || tour.destCity} is past scheduled time. Call driver and check arrival status.`,
            actionLabel: "Call Driver Immediately",
            suggestedMsg: `URGENT: Tour #${tour.vrid} delivery at ${tour.destFacilityCode || tour.destCity} is overdue by ${Math.abs(minutesToDelivery)} minutes. Driver ${tour.driverName || ""}, please confirm your current ETA or gate status.`,
            tour: tour,
          });
        }
      }

      if (isDelivered) historyCount++;
      else if (isInTransit) inTransitCount++;
      else if (isUpcoming) upcomingCount++;

      let minRank = 4;
      let hasUnack = false;
      if (alerts.length > 0) {
        minRank = Math.min(...alerts.map((a) => a.priorityRank));
        hasUnack = alerts.some((a) => !a.isAcknowledged);
      }

      return {
        tour: tour,
        alerts: alerts,
        minRank: minRank,
        hasUnacknowledgedAlerts: hasUnack,
        minutesToPickup: minutesToPickup,
        minutesToDelivery: minutesToDelivery,
        isDelayed: isDelayed,
        isInTransit: isInTransit,
        isUpcoming: isUpcoming,
        isDelivered: isDelivered,
      };
    });

    // Sort order: Unacknowledged alerts first, then Rank 1 -> 2 -> 3 -> 4, then Screen Index
    evaluated.sort((a, b) => {
      if (a.hasUnacknowledgedAlerts !== b.hasUnacknowledgedAlerts) {
        return a.hasUnacknowledgedAlerts ? -1 : 1;
      }
      if (a.minRank !== b.minRank) {
        return a.minRank - b.minRank;
      }
      return (a.tour.screenIndex || 0) - (b.tour.screenIndex || 0);
    });

    evaluatedTourResults = evaluated;
    evaluatedStats = {
      totalLoads: tours.length,
      actionRequired: delayCount + checkin35hCount + delivery30mCount + latePickupCount + overdueDeliveryCount,
      unacknowledgedAlerts: unacknowledgedAlertsCount,
      delaysRaised: delayCount + latePickupCount + overdueDeliveryCount,
      checkins35h: checkin35hCount,
      delivery30m: delivery30mCount,
      inTransit: inTransitCount,
      plannedUpcoming: upcomingCount,
      historyLoads: historyCount,
    };

    // One-shot chime rule: Ring ONLY when a NEW unacknowledged action appears (never continuously forever!)
    if (!storageHydrated) {
      return { evaluated: evaluatedTourResults, stats: evaluatedStats };
    }
    const unackedKeys = [];
    evaluatedTourResults.forEach((item) => {
      item.alerts.forEach((a) => {
        if (!a.isAcknowledged) unackedKeys.push(a.key);
      });
    });

    const newlyTriggeredKeys = unackedKeys.filter((k) => !chimedAlertKeys.has(k));
    if (newlyTriggeredKeys.length > 0) {
      siren.start();
      if (userGestureDetected) {
        newlyTriggeredKeys.forEach((k) => chimedAlertKeys.add(k));
        try {
          if (isExtensionValid() && chrome.storage && chrome.storage.local) {
            chrome.storage.local.set({ udChimedAlertKeys: Array.from(chimedAlertKeys).slice(-300) });
          }
        } catch (e) {}
      }
    } else if (unacknowledgedAlertsCount === 0) {
      siren.stop();
    }

    return { evaluated: evaluatedTourResults, stats: evaluatedStats };
  }

  function acknowledgeAlert(alertKey) {
    acknowledgedAlertKeys.add(alertKey);
    // Also acknowledge the direct phase escalation sibling for this tour so an acknowledged check-in doesn't immediately re-alarm on page reload
    const parts = String(alertKey).split("_");
    const vrid = parts[0];
    if (vrid) {
      if (alertKey.endsWith("_pickup_3.5h")) acknowledgedAlertKeys.add(`${vrid}_late_pickup`);
      if (alertKey.endsWith("_delivery_30m")) acknowledgedAlertKeys.add(`${vrid}_overdue_delivery`);
    }
    try {
      if (isExtensionValid() && chrome.storage && chrome.storage.local) {
        chrome.storage.local.set({
          acknowledgedAlertKeys: Array.from(acknowledgedAlertKeys),
        });
      }
    } catch (e) {}

    let remainingUnack = 0;
    evaluatedTourResults.forEach((item) => {
      item.alerts.forEach((alert) => {
        if (!acknowledgedAlertKeys.has(alert.key)) remainingUnack++;
      });
    });

    if (remainingUnack === 0) {
      siren.stop();
      showToast("✓ Alert marked seen & permanently silenced.");
    } else {
      showToast(`✓ Marked seen. (${remainingUnack} unacknowledged alert(s) remaining)`);
    }

    updateDockedSidebarUI();
  }

  function silenceAndAcknowledgeAll() {
    evaluatedTourResults.forEach((item) => {
      item.alerts.forEach((alert) => {
        acknowledgedAlertKeys.add(alert.key);
      });
    });
    try {
      if (isExtensionValid() && chrome.storage && chrome.storage.local) {
        chrome.storage.local.set({
          acknowledgedAlertKeys: Array.from(acknowledgedAlertKeys),
        });
      }
    } catch (e) {}
    siren.stop();
    showToast("✓ All active alerts acknowledged. Siren stopped.");
    updateDockedSidebarUI();
  }

  // ==========================================
  // 9. Autonomous Dual-Tab Background Scanner
  // ==========================================
  function triggerAutonomousDualTabScan(syncAfter = false, isManual = false, mode = "upsert") {
    if (window.self !== window.top) return; // Only parent frame coordinates

    if (syncAfter) {
      pendingDualTabSync = true;
      pendingDualTabIsManual = Boolean(isManual);
      pendingDualTabMode = mode || "upsert";
    }

    const href = window.location.href.toLowerCase();
    const isTransit = href.includes("in-transit");
    const isUpcoming = href.includes("upcoming");
    const routeRoot = href.includes("/trips") ? "/trips" : "/tours";

    let targetPath = "";
    if (isUpcoming) {
      targetPath = `${routeRoot}/in-transit?ref=ud_auto_sync&t=${Date.now()}`;
    } else if (isTransit) {
      targetPath = `${routeRoot}/upcoming?ref=ud_auto_sync&t=${Date.now()}`;
    } else {
      targetPath = `${routeRoot}/in-transit?ref=ud_auto_sync&t=${Date.now()}`;
    }

    let frame = document.getElementById("ud-bg-tab-scanner");
    if (!frame) {
      frame = document.createElement("iframe");
      frame.id = "ud-bg-tab-scanner";
      // Give iframe desktop dimensions off-screen so Cloudscape virtualized tables render all In-Transit / Upcoming rows
      frame.style.cssText = "position:fixed; top:-10000px; left:-10000px; width:1280px; height:900px; opacity:0; pointer-events:none; border:none; z-index:-1;";
      document.body.appendChild(frame);
    }
    frame.src = targetPath;

    // Fallback: if iframe was blocked by X-Frame-Options or slow, use chrome.tabs background tab scan so BOTH Upcoming & In Transit sync!
    if (syncAfter) {
      setTimeout(() => {
        if (pendingDualTabSync) {
          const modeFallback = pendingDualTabMode || "upsert";
          const manualFallback = pendingDualTabIsManual;
          pendingDualTabSync = false;
          pendingDualTabIsManual = false;
          pendingDualTabMode = "upsert";

          const absTargetUrl = `${window.location.origin}${targetPath.split("?")[0]}`;
          if (isExtensionValid() && chrome.runtime && chrome.runtime.sendMessage) {
            try {
              chrome.runtime.sendMessage(
                { type: "SCAN_SISTER_TAB", targetUrl: absTargetUrl },
                (res) => {
                  const err = chrome.runtime.lastError;
                  if (!err && res && Array.isArray(res.tours)) {
                    res.tours.forEach((t) => {
                      if (t && t.vrid) {
                        masterToursMap.set(t.vrid, mergeTourSafely(masterToursMap.get(t.vrid), t));
                      }
                    });
                    persistMasterTours(false);
                  }
                  if (masterToursMap.size > 0) {
                    extractAndSyncAll(manualFallback, modeFallback, true);
                  }
                }
              );
              return;
            } catch (e) {}
          }

          if (masterToursMap.size > 0) {
            extractAndSyncAll(manualFallback, modeFallback, true);
          }
        }
      }, 4000);
    }
  }

  // If executing inside background sync iframe, scan and transmit to parent
  if (window.self !== window.top) {
    setTimeout(() => {
      try {
        const iframeTours = scanDomForTours();
        window.parent.postMessage(
          {
            type: "UD_SYNC_IFRAME_TOURS",
            tours: Array.isArray(iframeTours) ? iframeTours : [],
            url: window.location.href,
          },
          "*"
        );
      } catch (e) {}
    }, 2800);
  }

  // ==========================================
  // 10. In-Page Docked Operations Sidebar UI
  // ==========================================
  function injectDockedSidebar() {
    if (window.self !== window.top) return;
    if (document.getElementById("ud-relay-ops-panel")) return;

    // Inject custom CSS styles with theme variables
    if (!document.getElementById("ud-docked-styles")) {
      const styleTag = document.createElement("style");
      styleTag.id = "ud-docked-styles";
      styleTag.textContent = `
        @keyframes udPulseSiren {
          0%, 100% { background: #dc2626; box-shadow: 0 0 16px rgba(220,38,38,0.7); }
          50% { background: #991b1b; box-shadow: 0 0 4px rgba(220,38,38,0.3); }
        }
        @keyframes udBadgeGlow {
          0%, 100% { transform: scale(1); }
          50% { transform: scale(1.02); }
        }

        #ud-relay-ops-panel {
          --ud-bg: #f8fafc;
          --ud-header-bg: #ffffff;
          --ud-surface: #ffffff;
          --ud-border: #e2e8f0;
          --ud-border-strong: #cbd5e1;
          --ud-text-primary: #0f172a;
          --ud-text-secondary: #64748b;
          --ud-card-bg: #ffffff;
          --ud-card-shadow: 0 1px 3px rgba(0,0,0,0.06), 0 1px 2px rgba(0,0,0,0.04);
          --ud-input-bg: #ffffff;
        }

        #ud-relay-ops-panel.ud-dark {
          --ud-bg: #090e17;
          --ud-header-bg: #0f172a;
          --ud-surface: #0f172a;
          --ud-border: #1e293b;
          --ud-border-strong: #334155;
          --ud-text-primary: #f8fafc;
          --ud-text-secondary: #94a3b8;
          --ud-card-bg: #0f172a;
          --ud-card-shadow: 0 4px 12px rgba(0,0,0,0.35);
          --ud-input-bg: #090e17;
        }

        #ud-relay-ops-panel * {
          box-sizing: border-box;
        }

        #ud-relay-ops-panel ::-webkit-scrollbar {
          width: 6px;
          height: 6px;
        }
        #ud-relay-ops-panel ::-webkit-scrollbar-track {
          background: var(--ud-bg);
        }
        #ud-relay-ops-panel ::-webkit-scrollbar-thumb {
          background: #cbd5e1;
          border-radius: 4px;
        }
        #ud-relay-ops-panel.ud-dark ::-webkit-scrollbar-thumb {
          background: #334155;
        }
        #ud-relay-ops-panel ::-webkit-scrollbar-thumb:hover {
          background: #ea580c;
        }

        .ud-btn-hover {
          transition: all 0.15s ease;
        }
        .ud-btn-hover:hover {
          filter: brightness(1.08);
          transform: translateY(-1px);
        }
        .ud-btn-hover:active {
          transform: translateY(0);
        }

        .ud-tour-card {
          transition: all 0.2s ease;
        }
        .ud-tour-card:hover {
          border-color: #ea580c !important;
          box-shadow: 0 4px 14px rgba(234,88,12,0.12) !important;
        }
        @keyframes udLocatePulse {
          0%, 100% {
            outline: 3px solid #ea580c;
            box-shadow: 0 0 0 4px rgba(234, 88, 12, 0.35), 0 0 24px rgba(234, 88, 12, 0.45);
            background-color: rgba(251, 146, 60, 0.18);
          }
          50% {
            outline: 3px solid #dc2626;
            box-shadow: 0 0 0 8px rgba(220, 38, 38, 0.22), 0 0 32px rgba(220, 38, 38, 0.55);
            background-color: rgba(254, 215, 170, 0.32);
          }
        }
        .ud-relay-locate-highlight {
          animation: udLocatePulse 1.1s ease-in-out infinite !important;
          border-radius: 6px !important;
          position: relative !important;
          z-index: 50 !important;
        }
      `;
      document.head.appendChild(styleTag);
    }

    // 1. Docked Sidebar Container
    const panel = document.createElement("div");
    panel.id = "ud-relay-ops-panel";
    if (currentTheme === "dark") panel.classList.add("ud-dark");

    panel.style.cssText = `
      position: fixed;
      top: 0;
      right: 0;
      width: ${currentPanelWidth}px;
      height: 100vh;
      z-index: 2147483640;
      background: var(--ud-bg);
      color: var(--ud-text-primary);
      border-left: 1px solid var(--ud-border);
      box-shadow: -8px 0 30px rgba(0, 0, 0, 0.25);
      display: flex;
      flex-direction: column;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
      transition: transform 0.3s cubic-bezier(0.4, 0, 0.2, 1), width 0.2s ease;
      box-sizing: border-box;
    `;

    panel.innerHTML = `
      <!-- Top Title Bar -->
      <div id="ud-panel-topbar" style="background:var(--ud-header-bg); border-bottom:1px solid var(--ud-border); padding:10px 14px; display:flex; align-items:center; justify-content:space-between; user-select:none;">
        <div style="display:flex; align-items:center; gap:8px;">
          <span style="font-size:18px;">🚚</span>
          <div>
            <div style="font-weight:900; font-size:12px; color:#ea580c; letter-spacing:0.4px;">UNIQUE DISPATCH</div>
            <div style="font-size:9px; color:var(--ud-text-secondary); font-weight:600;">Action Center v3.6</div>
          </div>
        </div>
        <div style="display:flex; align-items:center; gap:5px;">
          <button id="ud-settings-toggle-btn" class="ud-btn-hover" style="background:transparent; border:1px solid var(--ud-border); color:var(--ud-text-primary); padding:4px 7px; border-radius:6px; font-size:11px; cursor:pointer;" title="Alert Timing & Sound Settings">⚙️</button>
          <button id="ud-theme-toggle-btn" class="ud-btn-hover" style="background:transparent; border:1px solid var(--ud-border); color:var(--ud-text-primary); padding:4px 7px; border-radius:6px; font-size:11px; cursor:pointer;" title="Toggle Light / Dark Mode">${currentTheme === "dark" ? "☀️" : "🌙"}</button>
          <button id="ud-width-toggle-btn" class="ud-btn-hover" style="background:transparent; border:1px solid var(--ud-border); color:var(--ud-text-primary); padding:4px 7px; border-radius:6px; font-size:11px; cursor:pointer;" title="Toggle Standard (380px) / Wide (460px)">↔</button>
          <button id="ud-sound-toggle-btn" class="ud-btn-hover" style="background:transparent; border:1px solid var(--ud-border); color:var(--ud-text-primary); padding:4px 7px; border-radius:6px; font-size:11px; cursor:pointer;" title="Toggle Sound / Sound Test">🔊</button>
          <button id="ud-minimize-btn" class="ud-btn-hover" style="background:transparent; border:1px solid var(--ud-border); color:var(--ud-text-secondary); padding:4px 8px; border-radius:6px; font-size:11px; font-weight:800; cursor:pointer;" title="Minimize to edge tab">_</button>
          <button id="ud-close-btn" class="ud-btn-hover" style="background:transparent; border:1px solid var(--ud-border); color:var(--ud-text-secondary); padding:4px 8px; border-radius:6px; font-size:11px; font-weight:800; cursor:pointer;" title="Close Docked Panel">✕</button>
        </div>
      </div>

      <!-- Inline User Settings Drawer (Alert Windows & Calm Sound) -->
      <div id="ud-settings-drawer" style="display:none; background:var(--ud-surface); border-bottom:1px solid var(--ud-border); padding:10px 12px; font-size:10px; box-shadow:0 4px 12px rgba(0,0,0,0.08);">
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
          <span style="font-weight:900; font-size:11px; color:#ea580c; text-transform:uppercase; letter-spacing:0.4px;">⚙️ Alert &amp; Sound Preferences</span>
          <button id="ud-settings-close-btn" style="background:transparent; border:none; color:var(--ud-text-secondary); font-weight:800; cursor:pointer; font-size:12px;">✕</button>
        </div>

        <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px; margin-bottom:8px;">
          <div>
            <label style="display:block; font-weight:700; color:var(--ud-text-secondary); margin-bottom:3px;">Upcoming Alert (min before pickup)</label>
            <input type="number" id="ud-setting-pickup-mins" min="5" max="1440" value="${pickupAlertMinutes}" style="width:100%; background:var(--ud-input-bg); color:var(--ud-text-primary); border:1px solid var(--ud-border-strong); border-radius:5px; padding:4px 6px; font-size:11px;">
            <div style="display:flex; gap:3px; margin-top:4px;">
              <button type="button" class="ud-pickup-preset" data-mins="60" style="flex:1; border:1px solid var(--ud-border); background:transparent; color:var(--ud-text-secondary); border-radius:4px; padding:2px; font-size:9px; cursor:pointer;">1h</button>
              <button type="button" class="ud-pickup-preset" data-mins="120" style="flex:1; border:1px solid var(--ud-border); background:transparent; color:var(--ud-text-secondary); border-radius:4px; padding:2px; font-size:9px; cursor:pointer;">2h</button>
              <button type="button" class="ud-pickup-preset" data-mins="210" style="flex:1; border:1px solid var(--ud-border); background:transparent; color:var(--ud-text-secondary); border-radius:4px; padding:2px; font-size:9px; cursor:pointer;">3.5h</button>
              <button type="button" class="ud-pickup-preset" data-mins="240" style="flex:1; border:1px solid var(--ud-border); background:transparent; color:var(--ud-text-secondary); border-radius:4px; padding:2px; font-size:9px; cursor:pointer;">4h</button>
            </div>
          </div>

          <div>
            <label style="display:block; font-weight:700; color:var(--ud-text-secondary); margin-bottom:3px;">Delivery Alert (min before arrival)</label>
            <input type="number" id="ud-setting-delivery-mins" min="1" max="360" value="${deliveryAlertMinutes}" style="width:100%; background:var(--ud-input-bg); color:var(--ud-text-primary); border:1px solid var(--ud-border-strong); border-radius:5px; padding:4px 6px; font-size:11px;">
            <div style="display:flex; gap:3px; margin-top:4px;">
              <button type="button" class="ud-delivery-preset" data-mins="15" style="flex:1; border:1px solid var(--ud-border); background:transparent; color:var(--ud-text-secondary); border-radius:4px; padding:2px; font-size:9px; cursor:pointer;">15m</button>
              <button type="button" class="ud-delivery-preset" data-mins="30" style="flex:1; border:1px solid var(--ud-border); background:transparent; color:var(--ud-text-secondary); border-radius:4px; padding:2px; font-size:9px; cursor:pointer;">30m</button>
              <button type="button" class="ud-delivery-preset" data-mins="45" style="flex:1; border:1px solid var(--ud-border); background:transparent; color:var(--ud-text-secondary); border-radius:4px; padding:2px; font-size:9px; cursor:pointer;">45m</button>
              <button type="button" class="ud-delivery-preset" data-mins="60" style="flex:1; border:1px solid var(--ud-border); background:transparent; color:var(--ud-text-secondary); border-radius:4px; padding:2px; font-size:9px; cursor:pointer;">60m</button>
            </div>
          </div>
        </div>

        <div style="display:grid; grid-template-columns:1fr 1fr; gap:8px; margin-bottom:8px;">
          <div>
            <label style="display:block; font-weight:700; color:var(--ud-text-secondary); margin-bottom:3px;">Alert Tone</label>
            <select id="ud-setting-sound-style" style="width:100%; background:var(--ud-input-bg); color:var(--ud-text-primary); border:1px solid var(--ud-border-strong); border-radius:5px; padding:4px 6px; font-size:10px;">
              <option value="soft_chime" ${alertSoundStyle === "soft_chime" ? "selected" : ""}>Soft Chime (Calm)</option>
              <option value="gentle_bell" ${alertSoundStyle === "gentle_bell" ? "selected" : ""}>Gentle Bell (Quiet)</option>
              <option value="classic_siren" ${alertSoundStyle === "classic_siren" ? "selected" : ""}>Urgent Pulse</option>
            </select>
          </div>
          <div>
            <label style="display:block; font-weight:700; color:var(--ud-text-secondary); margin-bottom:3px;">Volume (<span id="ud-setting-vol-label">${Math.round((alertVolume / 0.5) * 100)}%</span>)</label>
            <input type="range" id="ud-setting-volume" min="0.04" max="0.45" step="0.02" value="${alertVolume}" style="width:100%; accent-color:#ea580c; margin-top:4px;">
          </div>
        </div>

        <div style="display:flex; gap:6px; margin-bottom:8px;">
          <button id="ud-settings-test-sound-btn" type="button" class="ud-btn-hover" style="flex:1; background:transparent; border:1px solid var(--ud-border-strong); color:var(--ud-text-primary); padding:5px; border-radius:6px; font-size:10px; font-weight:700; cursor:pointer;">🔊 Test Sound</button>
          <button id="ud-settings-save-btn" type="button" class="ud-btn-hover" style="flex:2; background:#ea580c; border:none; color:#ffffff; padding:5px; border-radius:6px; font-size:10px; font-weight:800; cursor:pointer;">💾 Save Preferences</button>
        </div>

        <div style="display:flex; gap:6px; padding-top:8px; border-top:1px solid var(--ud-border);">
          <button id="ud-expand-all-btn" type="button" class="ud-btn-hover" style="flex:1; background:transparent; border:1px solid var(--ud-border-strong); color:var(--ud-text-secondary); padding:4px 6px; border-radius:5px; font-size:9.5px; font-weight:700; cursor:pointer;" title="Expand all rows on Relay screen">📂 Expand Rows</button>
          <button id="ud-replace-all-btn" type="button" class="ud-btn-hover" style="flex:1; background:transparent; border:1px solid var(--ud-border-strong); color:#0284c7; padding:4px 6px; border-radius:5px; font-size:9.5px; font-weight:700; cursor:pointer;" title="Replace all portal loads from current Relay view">🔄 Replace Portal Loads</button>
        </div>
      </div>

      <!-- Scrollable Main Content (Action-Required Only Layout) -->
      <div id="ud-panel-scrollable" style="flex:1; overflow-y:auto; padding:10px 12px; display:flex; flex-direction:column; gap:10px;">
        
        <!-- 1. Compact Operational Status Banner -->
        <div id="ud-ops-status-container"></div>

        <!-- 2. Slim Sync Bar -->
        <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; background:var(--ud-surface); border:1px solid var(--ud-border); border-radius:8px; padding:7px 10px; box-shadow:var(--ud-card-shadow);">
          <div style="display:flex; flex-direction:column; gap:1px;">
            <span style="font-size:11px; color:var(--ud-text-primary); font-weight:700;">Auto-Sync: <b id="ud-header-countdown" style="color:#0284c7; font-family:monospace;">30:00</b></span>
            <span id="ud-autosync-indicator" style="font-size:10px; color:#059669; font-weight:700;">● Every 30m (or Manual)</span>
          </div>
          <button id="ud-fetch-relay-btn" class="ud-btn-hover" style="
            background: linear-gradient(135deg, #1d4ed8 0%, #0369a1 100%);
            color: #ffffff;
            border: 1px solid #38bdf8;
            border-radius: 7px;
            padding: 7px 12px;
            font-size: 12px;
            font-weight: 800;
            cursor: pointer;
            display: flex;
            align-items: center;
            gap: 5px;
            white-space: nowrap;
          ">
            <span>⚡ Sync Now</span>
          </button>
        </div>

        <!-- Audio Gesture Unlock Banner (Shown only when sound is queued before first user gesture) -->
        <div id="ud-audio-gesture-banner" style="
          display: none;
          background: #dc2626;
          border: 1px solid #ef4444;
          color: #ffffff;
          padding: 9px 10px;
          border-radius: 7px;
          font-size: 12px;
          font-weight: 800;
          text-align: center;
          cursor: pointer;
          box-shadow: 0 4px 12px rgba(220,38,38,0.35);
          animation: udPulseSiren 1.5s infinite;
        ">
          🔔 ALERT ACTIVE: Click here to enable chime sound
        </div>

        <!-- 4. PRIORITY ACTION QUEUE (Only Loads Requiring Action) -->
        <div id="ud-priority-alert-queue" style="display:flex; flex-direction:column; gap:8px;">
          <!-- Populated dynamically -->
        </div>

      </div>

      <!-- Panel Footer -->
      <div id="ud-panel-footer" style="background:var(--ud-header-bg); border-top:1px solid var(--ud-border); padding:9px 14px; display:flex; justify-content:space-between; align-items:center; font-size:11px; color:var(--ud-text-secondary);">
        <span style="font-weight:700; color:var(--ud-text-secondary);">Action Alerts Only</span>
        <a id="ud-open-portal-link" href="${normalizePortalUrl(configuredPortalUrl)}/portal" target="_blank" style="color:#0284c7; text-decoration:none; font-weight:800;">Open Full Portal ↗</a>
      </div>
    `;

    document.body.appendChild(panel);

    // 2. Collapsed Edge Launcher
    const launcher = document.createElement("div");
    launcher.id = "ud-collapsed-launcher";
    launcher.style.cssText = `
      position: fixed;
      top: 140px;
      right: 0;
      z-index: 2147483645;
      background: #0f172a;
      color: #ffffff;
      border: 1px solid #ea580c;
      border-right: none;
      border-radius: 8px 0 0 8px;
      padding: 9px 12px;
      cursor: pointer;
      box-shadow: -4px 4px 18px rgba(0,0,0,0.55);
      display: none;
      align-items: center;
      gap: 8px;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      font-size: 11px;
      user-select: none;
      transition: all 0.2s ease;
    `;
    launcher.innerHTML = `
      <span style="font-size:14px;">🚚</span>
      <span style="font-weight:900; color:#fb923c;">UD OPS</span>
      <span id="ud-launcher-status" style="background:#059669; color:#fff; font-size:9px; font-weight:800; padding:2px 7px; border-radius:9999px;">0 Loads</span>
      <span id="ud-launcher-countdown" style="font-size:9px; color:#cbd5e1; font-family:monospace;">30:00</span>
    `;
    document.body.appendChild(launcher);

    // Setup Event Listeners
    setupDockedSidebarEvents();

    // Set initial collapse state
    toggleSidebar(isSidebarCollapsed);
  }

  function toggleSidebar(collapsed) {
    isSidebarCollapsed = collapsed;
    const panel = document.getElementById("ud-relay-ops-panel");
    const launcher = document.getElementById("ud-collapsed-launcher");

    if (collapsed) {
      if (panel) panel.style.transform = `translateX(${currentPanelWidth + 20}px)`;
      if (launcher) launcher.style.display = "flex";
      document.body.style.marginRight = "0px";
    } else {
      if (panel) {
        panel.style.transform = "translateX(0)";
        panel.style.display = "flex";
        panel.style.width = `${currentPanelWidth}px`;
      }
      if (launcher) launcher.style.display = "none";
      document.body.style.marginRight = `${currentPanelWidth}px`;
    }

    try {
      if (isExtensionValid() && chrome.storage && chrome.storage.local) {
        chrome.storage.local.set({ sidebarCollapsed: isSidebarCollapsed });
      }
    } catch (e) {}
  }

  function setupDockedSidebarEvents() {
    const minBtn = document.getElementById("ud-minimize-btn");
    const closeBtn = document.getElementById("ud-close-btn");
    const settingsBtn = document.getElementById("ud-settings-toggle-btn");
    const settingsDrawer = document.getElementById("ud-settings-drawer");
    const settingsCloseBtn = document.getElementById("ud-settings-close-btn");
    const pickupMinsInput = document.getElementById("ud-setting-pickup-mins");
    const deliveryMinsInput = document.getElementById("ud-setting-delivery-mins");
    const soundStyleSelect = document.getElementById("ud-setting-sound-style");
    const volumeSlider = document.getElementById("ud-setting-volume");
    const volumeLabel = document.getElementById("ud-setting-vol-label");
    const testSoundBtn = document.getElementById("ud-settings-test-sound-btn");
    const saveSettingsBtn = document.getElementById("ud-settings-save-btn");
    const soundBtn = document.getElementById("ud-sound-toggle-btn");
    const themeBtn = document.getElementById("ud-theme-toggle-btn");
    const widthBtn = document.getElementById("ud-width-toggle-btn");
    const launcher = document.getElementById("ud-collapsed-launcher");
    const fetchBtn = document.getElementById("ud-fetch-relay-btn");
    const expandBtn = document.getElementById("ud-expand-all-btn");
    const replaceBtn = document.getElementById("ud-replace-all-btn");

    const toggleSettingsDrawer = (forceState) => {
      isSettingsOpen = typeof forceState === "boolean" ? forceState : !isSettingsOpen;
      if (settingsDrawer) {
        settingsDrawer.style.display = isSettingsOpen ? "block" : "none";
      }
      if (isSettingsOpen) {
        if (pickupMinsInput) pickupMinsInput.value = String(pickupAlertMinutes);
        if (deliveryMinsInput) deliveryMinsInput.value = String(deliveryAlertMinutes);
        if (soundStyleSelect) soundStyleSelect.value = alertSoundStyle;
        if (volumeSlider) volumeSlider.value = String(alertVolume);
        if (volumeLabel) volumeLabel.innerText = `${Math.round((alertVolume / 0.5) * 100)}%`;
      }
    };

    if (settingsBtn) settingsBtn.addEventListener("click", () => toggleSettingsDrawer());
    if (settingsCloseBtn) settingsCloseBtn.addEventListener("click", () => toggleSettingsDrawer(false));

    document.querySelectorAll(".ud-pickup-preset").forEach((b) => {
      b.addEventListener("click", () => {
        if (pickupMinsInput) pickupMinsInput.value = b.getAttribute("data-mins") || "210";
      });
    });
    document.querySelectorAll(".ud-delivery-preset").forEach((b) => {
      b.addEventListener("click", () => {
        if (deliveryMinsInput) deliveryMinsInput.value = b.getAttribute("data-mins") || "30";
      });
    });

    if (volumeSlider) {
      volumeSlider.addEventListener("input", () => {
        const v = parseFloat(volumeSlider.value) || 0.14;
        if (volumeLabel) volumeLabel.innerText = `${Math.round((v / 0.5) * 100)}%`;
      });
    }

    if (testSoundBtn) {
      testSoundBtn.addEventListener("click", () => {
        if (soundStyleSelect) alertSoundStyle = soundStyleSelect.value;
        if (volumeSlider) alertVolume = parseFloat(volumeSlider.value) || 0.14;
        siren.stop();
        siren.testSiren(1800);
      });
    }

    if (saveSettingsBtn) {
      saveSettingsBtn.addEventListener("click", () => {
        const newPickup = Math.max(5, Math.min(1440, parseInt(pickupMinsInput?.value || "210", 10) || 210));
        const newDelivery = Math.max(1, Math.min(360, parseInt(deliveryMinsInput?.value || "30", 10) || 30));
        const newStyle = soundStyleSelect?.value || "soft_chime";
        const newVol = Math.max(0.04, Math.min(0.45, parseFloat(volumeSlider?.value || "0.14") || 0.14));

        pickupAlertMinutes = newPickup;
        deliveryAlertMinutes = newDelivery;
        alertSoundStyle = newStyle;
        alertVolume = newVol;

        try {
          if (isExtensionValid() && chrome.storage && chrome.storage.local) {
            chrome.storage.local.set({
              pickupAlertMinutes: newPickup,
              deliveryAlertMinutes: newDelivery,
              alertSoundStyle: newStyle,
              alertVolume: newVol,
            });
          }
        } catch (e) {}

        siren.stop();
        toggleSettingsDrawer(false);
        updateDockedSidebarUI();
        showToast(`✓ Alert settings saved (Pickup: ${formatDurationShort(newPickup)}, Delivery: ${formatDurationShort(newDelivery)})`);
      });
    }

    if (minBtn) minBtn.addEventListener("click", () => toggleSidebar(true));
    if (closeBtn) closeBtn.addEventListener("click", () => toggleSidebar(true));
    if (launcher) launcher.addEventListener("click", () => toggleSidebar(false));

    if (themeBtn) {
      themeBtn.addEventListener("click", () => {
        const panel = document.getElementById("ud-relay-ops-panel");
        currentTheme = currentTheme === "light" ? "dark" : "light";
        if (panel) {
          if (currentTheme === "dark") panel.classList.add("ud-dark");
          else panel.classList.remove("ud-dark");
        }
        themeBtn.innerText = currentTheme === "dark" ? "☀️" : "🌙";
        try {
          if (isExtensionValid() && chrome.storage && chrome.storage.local) {
            chrome.storage.local.set({ uiTheme: currentTheme });
          }
        } catch (e) {}
        updateDockedSidebarUI();
      });
    }

    if (widthBtn) {
      widthBtn.addEventListener("click", () => {
        currentPanelWidth = currentPanelWidth === 380 ? 460 : 380;
        const panel = document.getElementById("ud-relay-ops-panel");
        if (panel) panel.style.width = `${currentPanelWidth}px`;
        if (!isSidebarCollapsed) {
          document.body.style.marginRight = `${currentPanelWidth}px`;
        }
        try {
          if (isExtensionValid() && chrome.storage && chrome.storage.local) {
            chrome.storage.local.set({ panelWidth: currentPanelWidth });
          }
        } catch (e) {}
        showToast(`Layout width set to ${currentPanelWidth}px`);
      });
    }

    if (soundBtn) {
      soundBtn.addEventListener("click", () => {
        const isMuted = siren.toggleMute();
        soundBtn.innerText = isMuted ? "🔇" : "🔊";
        soundBtn.style.color = isMuted ? "#dc2626" : "var(--ud-text-primary)";
        if (!isMuted && !hasActiveUnacknowledgedAlerts()) {
          siren.testSiren(2000);
        }
        showToast(isMuted ? "Siren Muted" : "Siren Sound Enabled (2s Test)");
      });
    }

    const gestureBanner = document.getElementById("ud-audio-gesture-banner");
    if (gestureBanner) {
      gestureBanner.addEventListener("click", () => {
        userGestureDetected = true;
        siren.init();
        siren.start();
      });
    }

    if (fetchBtn) {
      fetchBtn.addEventListener("click", () => {
        persistNextSyncTimestamp(Date.now() + SYNC_INTERVAL_MS);
        window.postMessage({ type: "UD_RESET_SISTER_THROTTLE" }, "*");
        showToast("⚡ Syncing Upcoming & In Transit tours...");
        expandAllRelayRows(false).then(() => {
          extractAndSyncAll(true, "upsert");
          triggerAutonomousDualTabScan(true, true, "upsert");
        });
      });
    }

    if (expandBtn) {
      expandBtn.addEventListener("click", () => {
        expandAllRelayRows(false);
      });
    }

    if (replaceBtn) {
      replaceBtn.addEventListener("click", () => {
        persistNextSyncTimestamp(Date.now() + SYNC_INTERVAL_MS);
        window.postMessage({ type: "UD_RESET_SISTER_THROTTLE" }, "*");
        showToast("🔄 Scanning Upcoming & In Transit before replacing portal loads...");
        expandAllRelayRows(false).then(() => {
          // Scan current tab cleanly first, then merge sister tab, THEN send replace_all so neither tab is lost!
          masterToursMap.clear();
          scanDomForTours({ replacePool: true });
          triggerAutonomousDualTabScan(true, true, "replace_all");
        });
      });
    }
  }

  // ==========================================
  // 11. Render & Update Operations Controller
  // ==========================================
  function updateDockedSidebarUI() {
    if (window.self !== window.top) return;
    if (!document.getElementById("ud-relay-ops-panel")) {
      injectDockedSidebar();
    }

    const { evaluated, stats } = evaluateTourPriorities(latestOrderedTours);
    siren.updatePendingUiBanner();

    // 1. Operational Status Banner (Clear Summary & Larger Font)
    const statusContainer = document.getElementById("ud-ops-status-container");
    if (statusContainer) {
      if (stats.unacknowledgedAlerts > 0) {
        const sirenStatusLabel = userGestureDetected ? "ALERT ACTIVE" : "ALERT QUEUED (CLICK TO ENABLE SOUND)";
        const sirenSubText = userGestureDetected
          ? "Calm chime active until you acknowledge all pending issues."
          : "Click anywhere or on the banner to enable alert chime.";
        statusContainer.innerHTML = `
          <div style="background:#dc2626; border:1px solid #ef4444; border-radius:8px; padding:10px 12px; animation: udPulseSiren 1.8s infinite; color:#ffffff; box-shadow: 0 4px 12px rgba(220,38,38,0.3);">
            <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
              <div style="font-weight:900; font-size:12px; display:flex; align-items:center; gap:6px;">
                <span>🔔</span>
                <span>${sirenStatusLabel} • ${stats.unacknowledgedAlerts} ISSUE(S)</span>
              </div>
              <button id="ud-silence-all-btn" class="ud-btn-hover" style="background:#ffffff; color:#dc2626; border:none; padding:5px 10px; border-radius:6px; font-size:10px; font-weight:900; cursor:pointer; white-space:nowrap;">✓ Silence All</button>
            </div>
            <div style="font-size:10px; color:#fee2e2; margin-top:4px; line-height:1.35;">${sirenSubText}</div>
          </div>
        `;
        const silenceBtn = document.getElementById("ud-silence-all-btn");
        if (silenceBtn) silenceBtn.addEventListener("click", silenceAndAcknowledgeAll);
      } else if (stats.actionRequired > 0) {
        statusContainer.innerHTML = `
          <div style="background:rgba(217,119,6,0.12); border:1px solid #f59e0b; border-radius:8px; padding:9px 12px; color:#d97706;">
            <div style="font-weight:800; font-size:12px; display:flex; align-items:center; gap:6px;">
              <span>⚠️</span>
              <span>${stats.actionRequired} Issue(s) Acknowledged • Monitoring</span>
            </div>
          </div>
        `;
      } else {
        statusContainer.innerHTML = `
          <div style="background:rgba(5,150,105,0.1); border:1px solid rgba(5,150,105,0.3); border-radius:8px; padding:10px 12px; color:#059669;">
            <div style="font-weight:900; font-size:12.5px;">🟢 Everything Under Control</div>
            <div style="font-size:11px; color:#059669; margin-top:2px;">Zero actions needed right now. All load details are synced to the Portal.</div>
          </div>
        `;
      }
    }

    // 2. Launcher Badge
    const launcherStatus = document.getElementById("ud-launcher-status");
    if (launcherStatus) {
      if (stats.unacknowledgedAlerts > 0) {
        launcherStatus.style.background = "#dc2626";
        launcherStatus.innerText = `🚨 ${stats.unacknowledgedAlerts} ALERTS`;
      } else {
        launcherStatus.style.background = "#059669";
        launcherStatus.innerText = `${stats.totalLoads} Loads`;
      }
    }

    // 4. Render Priority Action Alert Cards Only
    renderPriorityAlertCards();
  }

  function renderPriorityAlertCards() {
    const queue = document.getElementById("ud-priority-alert-queue");
    if (!queue) return;

    const allAlerts = [];
    evaluatedTourResults.forEach((item) => {
      item.alerts.forEach((alert) => {
        allAlerts.push(alert);
      });
    });

    const activeAlerts = allAlerts.filter((a) => !a.isAcknowledged);
    const ackedAlerts = allAlerts.filter((a) => a.isAcknowledged);

    if (activeAlerts.length === 0) {
      const ackNote =
        ackedAlerts.length > 0
          ? `<div style="margin-top:8px; font-size:10px; color:var(--ud-text-secondary); font-weight:700;">✓ ${ackedAlerts.length} alert(s) marked as seen &amp; silenced.</div>`
          : "";
      queue.innerHTML = `
        <div style="background:var(--ud-surface); border:1px dashed var(--ud-border-strong); border-radius:8px; padding:16px 12px; text-align:center;">
          <div style="font-size:13px; font-weight:800; color:#059669;">✅ No Unread Actions Required</div>
          <div style="font-size:11px; color:var(--ud-text-secondary); margin-top:4px; line-height:1.45;">All tracked Upcoming and In-Transit loads are handled. View all loads in the Operations Portal.</div>
          ${ackNote}
        </div>
      `;
      return;
    }

    const isDark = currentTheme === "dark";

    queue.innerHTML = `
      <div style="display:flex; justify-content:space-between; align-items:center; margin-top:2px;">
        <span style="font-size:12px; font-weight:900; color:#ea580c; text-transform:uppercase; letter-spacing:0.4px;">
          Action Required (${activeAlerts.length})
        </span>
        <span style="font-size:10px; color:var(--ud-text-secondary); font-weight:600;">Click card to locate on Relay</span>
      </div>
    ` + activeAlerts.map((alert) => {
      const isAck = alert.isAcknowledged;
      const borderCol = isAck ? (isDark ? "#334155" : "#e2e8f0") : alert.badgeColor;
      const bgCol = isAck ? (isDark ? "#0f172a" : "#ffffff") : alert.badgeBg;
      const titleCol = isDark ? "#f8fafc" : "#0f172a";
      const descCol = isDark ? "#cbd5e1" : "#334155";
      const phaseBadge = alert.phase === "upcoming"
        ? `<span style="background:#0284c7; color:#ffffff; font-size:10px; font-weight:800; padding:2px 6px; border-radius:4px; letter-spacing:0.3px;">UPCOMING</span>`
        : `<span style="background:#059669; color:#ffffff; font-size:10px; font-weight:800; padding:2px 6px; border-radius:4px; letter-spacing:0.3px;">IN TRANSIT</span>`;

      return `
        <div class="ud-alert-card" data-vrid="${alert.vrid}" data-phase="${alert.phase}" style="background:${bgCol}; border:1.5px solid ${borderCol}; border-radius:9px; padding:11px 12px; display:flex; flex-direction:column; gap:6px; box-shadow:var(--ud-card-shadow); cursor:pointer;" title="Click to locate ${alert.vrid} in Amazon Relay">
          <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:6px;">
            <div style="display:flex; align-items:center; gap:5px; flex-wrap:wrap;">
              ${phaseBadge}
              <span style="background:${alert.badgeColor}; color:#ffffff; font-size:10px; font-weight:900; padding:2px 7px; border-radius:4px;">${alert.badgeText}</span>
            </div>
            <div style="display:flex; align-items:center; gap:4px; shrink:0;">
              <button class="ud-locate-btn ud-btn-hover" data-vrid="${alert.vrid}" data-phase="${alert.phase}" style="background:var(--ud-surface); border:1px solid var(--ud-border-strong); color:#ea580c; padding:4px 8px; border-radius:5px; font-size:10px; font-weight:800; cursor:pointer;" title="Highlight this load on Amazon Relay">📍 Locate</button>
              ${isAck
                ? `<span style="font-size:10px; font-weight:800; color:#059669;">✓ Ack</span>`
                : `<button class="ud-ack-btn ud-btn-hover" data-key="${alert.key}" style="background:#ea580c; color:#ffffff; border:none; padding:5px 9px; border-radius:5px; font-size:10px; font-weight:900; cursor:pointer;">✓ Done</button>`
              }
            </div>
          </div>

          <div style="display:flex; align-items:center; justify-content:space-between; gap:8px;">
            <span style="font-family:monospace; font-weight:900; color:#ea580c; font-size:14px;">${alert.vrid}</span>
            <span style="font-size:11px; color:var(--ud-text-secondary); font-weight:700;">${alert.tour.originFacilityCode || alert.tour.originCity} ➔ ${alert.tour.destFacilityCode || alert.tour.destCity}</span>
          </div>

          <div style="font-size:13px; font-weight:800; color:${titleCol}; line-height:1.3;">
            ${alert.title}
          </div>

          <div style="font-size:11.5px; color:${descCol}; line-height:1.45;">
            ${alert.desc}
          </div>

          <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:6px; color:var(--ud-text-secondary); font-size:11px; border-top:1px solid var(--ud-border); padding-top:7px; margin-top:2px;">
            <span>Driver: <b style="color:#059669;">${alert.tour.driverName || "Assigned Driver"}</b></span>
            <div style="display:flex; gap:5px;">
              <button class="ud-copy-msg-btn ud-btn-hover" data-msg="${encodeURIComponent(alert.suggestedMsg)}" style="background:var(--ud-surface); border:1px solid var(--ud-border); color:#0284c7; padding:4px 8px; border-radius:5px; font-size:10px; font-weight:800; cursor:pointer;">📋 Copy</button>
              <a href="https://wa.me/?text=${encodeURIComponent(alert.suggestedMsg)}" target="_blank" class="ud-btn-hover ud-stop-prop" style="background:#059669; color:#ffffff; text-decoration:none; padding:4px 8px; border-radius:5px; font-size:10px; font-weight:800; display:inline-block;">💬 WhatsApp</a>
              <a href="tel:${alert.tour.driverPhone || "+15550000000"}" class="ud-btn-hover ud-stop-prop" style="background:var(--ud-surface); border:1px solid var(--ud-border); color:var(--ud-text-primary); text-decoration:none; padding:4px 8px; border-radius:5px; font-size:10px; font-weight:800; display:inline-block;">📞 Call</a>
            </div>
          </div>
        </div>
      `;
    }).join("");

    queue.querySelectorAll(".ud-ack-btn").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const key = btn.getAttribute("data-key");
        if (key) acknowledgeAlert(key);
      });
    });

    queue.querySelectorAll(".ud-copy-msg-btn").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const msg = decodeURIComponent(btn.getAttribute("data-msg") || "");
        copyTextToClipboard(msg);
      });
    });

    queue.querySelectorAll(".ud-stop-prop").forEach((el) => {
      el.addEventListener("click", (e) => e.stopPropagation());
    });

    queue.querySelectorAll(".ud-locate-btn").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const vrid = btn.getAttribute("data-vrid");
        const phase = btn.getAttribute("data-phase");
        if (vrid) locateTourInRelay(vrid, phase);
      });
    });

    queue.querySelectorAll(".ud-alert-card").forEach((card) => {
      card.addEventListener("click", () => {
        const vrid = card.getAttribute("data-vrid");
        const phase = card.getAttribute("data-phase");
        if (vrid) locateTourInRelay(vrid, phase);
      });
    });
  }

  // Locate and spotlight a tour row inside the main Amazon Relay DOM
  let activeLocateClearTimer = null;
  function findRelayRowByVrid(vrid) {
    if (!vrid) return null;
    const upperVrid = String(vrid).trim().toUpperCase();
    const isIgnoredNode = (el) =>
      !el ||
      (el.id && el.id.includes("ud-")) ||
      Boolean(el.closest?.("#ud-relay-ops-panel")) ||
      Boolean(el.closest?.("#ud-active-toast"));

    const selectors = [
      'table tbody tr:not([class*="header" i])',
      'div[role="row"]:not([role="columnheader" i])',
      'li[class*="awsui-cards-card-item" i]',
      'div[class*="awsui_card_" i]',
      '[class*="trip-card" i]',
      '[class*="block-tour" i]',
      '[class*="tour-card" i]',
      '[class*="awsui-table-row" i]',
      'table tr:not([class*="header" i])',
    ];
    const candidates = Array.from(document.querySelectorAll(selectors.join(", ")));
    let bestMatch = null;
    let bestLen = Infinity;

    for (const el of candidates) {
      if (isIgnoredNode(el)) continue;
      const txt = (el.innerText || el.textContent || "").toUpperCase();
      if (txt.includes(upperVrid) && txt.length < bestLen) {
        bestMatch = el;
        bestLen = txt.length;
      }
    }
    if (bestMatch) return bestMatch;

    // Layer 2: Deep Element Search for React/Cloudscape hashed classes (Enhanced Relay view)
    const leafCandidates = Array.from(
      document.querySelectorAll('a[href*="/trips/"], a[href*="/tours/"], a, button, span, strong, p, td, div')
    );
    let innerMatch = null;
    let innerLen = Infinity;
    for (const el of leafCandidates) {
      if (isIgnoredNode(el)) continue;
      const txt = (el.innerText || el.textContent || "").toUpperCase();
      if (txt.includes(upperVrid) && txt.length < innerLen) {
        innerMatch = el;
        innerLen = txt.length;
      }
    }
    if (!innerMatch) return null;

    // Climb to nearest logical single-tour row/card container (skipping the inline ID span/link itself)
    const startClimb = innerMatch.parentElement || innerMatch;
    const structuralParent =
      startClimb.closest('tr:not([class*="header" i]), [role="row"]:not([role="columnheader" i]), li[class*="card" i], [class*="awsui-cards-card" i]') ||
      startClimb.closest('[class*="trip-card" i], [class*="tour-card" i], [class*="block-tour" i], [class*="row" i], [class*="card" i]');
    if (structuralParent && !isIgnoredNode(structuralParent)) {
      const pTxt = (structuralParent.innerText || structuralParent.textContent || "").toUpperCase();
      const bIds = pTxt.match(/\bB-[A-Z0-9]{9}\b/g) || [];
      if (new Set(bIds).size <= 1) return structuralParent;
    }

    let cur = innerMatch;
    while (cur && cur.parentElement && cur.parentElement !== document.body) {
      const parent = cur.parentElement;
      const pTxt = (parent.innerText || parent.textContent || "").toUpperCase();
      const bIds = pTxt.match(/\bB-[A-Z0-9]{9}\b/g) || [];
      if (new Set(bIds).size > 1 || pTxt.length > 2200) break;
      cur = parent;
    }
    return cur;
  }

  function tryFillRelaySearch(vrid) {
    const findVisibleSearchInput = () => {
      const inputs = Array.from(
        document.querySelectorAll(
          'input[type="search"], input[placeholder*="Search" i], input[placeholder*="VRID" i], input[placeholder*="Trip" i], input[placeholder*="Block" i], input[placeholder*="ID" i], input[aria-label*="Search" i]'
        )
      ).filter((inp) => !inp.closest?.("#ud-relay-ops-panel") && !inp.disabled);
      return inputs.find((inp) => {
        const r = inp.getBoundingClientRect?.();
        return !r || (r.width > 40 && r.height > 15);
      }) || inputs[0] || null;
    };

    const setReactInputValue = (inputEl, val) => {
      try {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
        if (setter) setter.call(inputEl, val);
        else inputEl.value = val;
        inputEl.focus?.();
        inputEl.dispatchEvent(new Event("input", { bubbles: true }));
        inputEl.dispatchEvent(new Event("change", { bubbles: true }));
        inputEl.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true }));
        inputEl.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true }));
        return true;
      } catch (e) {
        return false;
      }
    };

    let searchInp = findVisibleSearchInput();
    if (searchInp) {
      return setReactInputValue(searchInp, vrid);
    }

    // Check if Advanced Search toggle exists and open it
    const advBtn = Array.from(document.querySelectorAll('button, a, [role="button"]')).find(
      (el) => !el.closest?.("#ud-relay-ops-panel") && /advanced\s*search/i.test(el.innerText || el.textContent || "")
    );
    if (advBtn) {
      advBtn.click();
      setTimeout(() => {
        const revealed = findVisibleSearchInput();
        if (revealed) {
          setReactInputValue(revealed, vrid);
        }
      }, 350);
      return true;
    }
    return false;
  }

  function spotlightRelayRow(row, vrid) {
    document.querySelectorAll(".ud-relay-locate-highlight").forEach((el) => {
      el.classList.remove("ud-relay-locate-highlight");
    });
    if (activeLocateClearTimer) clearTimeout(activeLocateClearTimer);

    row.scrollIntoView({ behavior: "smooth", block: "center" });
    row.classList.add("ud-relay-locate-highlight");

    // Auto-expand the located row if collapsed so the dispatcher immediately sees full stop/sub-trip details
    try {
      const expandBtn = row.querySelector(
        'button[aria-expanded="false"], button[aria-label*="expand" i], button[aria-label*="detail" i], [class*="expand-toggle"], [class*="chevron-right"], svg[data-icon="angle-right"], svg[data-icon="chevron-right"]'
      );
      if (expandBtn) {
        expandBtn.click();
      } else {
        const clickableCell = row.querySelector('td:not(:last-child), [role="gridcell"]:not(:last-child)');
        if (clickableCell && !clickableCell.querySelector("input, select, button, a")) {
          clickableCell.click();
        }
      }
    } catch (e) {}

    showToast(`🎯 Located ${vrid} & expanded details on Amazon Relay!`);

    activeLocateClearTimer = setTimeout(() => {
      row.classList.remove("ud-relay-locate-highlight");
    }, 6500);
  }

  function locateTourInRelay(vrid, phaseHint = "") {
    if (!vrid) return;
    const row = findRelayRowByVrid(vrid);
    if (row) {
      spotlightRelayRow(row, vrid);
      return;
    }

    // If tour belongs to another Relay tab (Upcoming vs In Transit vs History), switch to it automatically
    const href = window.location.href.toLowerCase();
    const routeRoot = href.includes("/trips") ? "/trips" : "/tours";
    let targetPath = "";
    let tabKeywords = [];

    if (phaseHint === "in_transit" && !href.includes("in-transit")) {
      targetPath = `${routeRoot}/in-transit`;
      tabKeywords = ["in transit", "in-transit"];
    } else if (phaseHint === "upcoming" && !href.includes("upcoming")) {
      targetPath = `${routeRoot}/upcoming`;
      tabKeywords = ["upcoming"];
    } else if (phaseHint === "history" && !href.includes("history")) {
      targetPath = `${routeRoot}/history`;
      tabKeywords = ["history"];
    }

    if (targetPath) {
      try {
        if (isExtensionValid() && chrome.storage && chrome.storage.local) {
          chrome.storage.local.set({ udPendingLocateVrid: vrid, udPendingLocateTs: Date.now() });
        }
      } catch (e) {}

      // Try clicking native Relay tab link/button first for fast SPA navigation
      const navCandidates = Array.from(document.querySelectorAll('a, button, [role="tab"]')).filter(
        (el) => !el.closest?.("#ud-relay-ops-panel")
      );
      const tabEl = navCandidates.find((el) => {
        const elHref = (el.getAttribute("href") || "").toLowerCase();
        const elText = (el.innerText || el.textContent || "").trim().toLowerCase();
        return (elHref && elHref.includes(targetPath)) || tabKeywords.some((kw) => elText.startsWith(kw));
      });

      showToast(`🔎 Switching to ${phaseHint.replace("_", " ").toUpperCase()} tab to locate ${vrid}...`);
      if (tabEl) {
        tabEl.click();
        setTimeout(() => checkPendingLocate(), 1400);
      } else {
        window.location.href = `${window.location.origin}${targetPath}`;
      }
      return;
    }

    // Try Relay's Search / Advanced Search if load is paginated (Page 2+) or hidden
    copyTextToClipboard(vrid, true);
    const searched = tryFillRelaySearch(vrid);
    if (searched) {
      showToast(`🔎 Filtering Relay for ${vrid}...`);
      setTimeout(() => {
        const afterSearchRow = findRelayRowByVrid(vrid);
        if (afterSearchRow) {
          spotlightRelayRow(afterSearchRow, vrid);
        } else {
          showToast(`📋 ${vrid} copied! Check Relay Search or next page.`);
        }
      }, 1200);
      return;
    }

    // Fallback if filtered or paginated on current screen
    showToast(`📋 ${vrid} copied to clipboard! Paste in Relay Search (Ctrl+V) to view.`);
  }

  function checkPendingLocate() {
    try {
      if (!isExtensionValid() || !chrome.storage || !chrome.storage.local) return;
      chrome.storage.local.get(["udPendingLocateVrid", "udPendingLocateTs"], (data) => {
        const vrid = data?.udPendingLocateVrid;
        const ts = Number(data?.udPendingLocateTs || 0);
        if (!vrid || Date.now() - ts > 25000) return;

        const row = findRelayRowByVrid(vrid);
        if (row) {
          spotlightRelayRow(row, vrid);
          chrome.storage.local.remove(["udPendingLocateVrid", "udPendingLocateTs"]);
        } else {
          // Retry once more in case Amazon Relay table is still rendering
          setTimeout(() => {
            const retryRow = findRelayRowByVrid(vrid);
            if (retryRow) {
              spotlightRelayRow(retryRow, vrid);
            }
            chrome.storage.local.remove(["udPendingLocateVrid", "udPendingLocateTs"]);
          }, 1800);
        }
      });
    } catch (e) {}
  }

  function copyTextToClipboard(text, silent = false) {
    if (!text) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => {
        if (!silent) showToast("✓ Message copied to clipboard!");
      }).catch(() => {
        fallbackCopy(text, silent);
      });
    } else {
      fallbackCopy(text, silent);
    }
  }

  function fallbackCopy(text, silent = false) {
    const el = document.createElement("textarea");
    el.value = text;
    el.style.position = "fixed";
    el.style.opacity = "0";
    document.body.appendChild(el);
    el.select();
    try {
      document.execCommand("copy");
      if (!silent) showToast("✓ Message copied to clipboard!");
    } catch (e) {
      showToast("⚠️ Could not copy message.");
    }
    el.remove();
  }

  // ==========================================
  // 12. Expand All Multi-Leg Rows
  // ==========================================
  async function expandAllRelayRows(autoSync = true) {
    const expandSelectors = [
      'button[aria-expanded="false"]',
      'button[aria-label*="expand" i]',
      'button[aria-label*="detail" i]',
      '[class*="expand-toggle"]',
      '[class*="chevron-right"]',
      '[class*="expandable"] button',
      'tr[class*="awsui"] button[aria-expanded="false"]',
      '[data-testid*="expand"]',
      'svg[data-icon="angle-right"]',
      'svg[data-icon="chevron-right"]',
      '[aria-label*="open" i]',
    ];

    showToast("📂 Expanding all tours on screen to reveal multi-leg sub-trips...");

    const rows = Array.from(
      document.querySelectorAll(
        'table tbody tr:not([class*="header" i]), [role="row"]:not([role="columnheader" i]), li[class*="awsui-cards-card-item" i], div[class*="card"]'
      )
    );

    let clicked = 0;
    for (const row of rows) {
      const rowText = (row.innerText || row.textContent || "").trim();
      if (!/\b(B-[A-Za-z0-9]{9})\b/i.test(rowText)) continue;

      const btn = row.querySelector(expandSelectors.join(", "));
      if (btn) {
        try {
          btn.click();
          clicked++;
          await new Promise((r) => setTimeout(r, 70));
        } catch (e) {}
      } else {
        const clickable = row.querySelector('td:not(:last-child), [role="gridcell"]:not(:last-child)');
        if (clickable && !clickable.querySelector("input, select, button, a")) {
          try {
            clickable.click();
            clicked++;
            await new Promise((r) => setTimeout(r, 60));
          } catch (e) {}
        }
      }
    }

    showToast(`✓ Expanded ${clicked > 0 ? clicked : "all"} tours! Extracting multi-leg sub-trips...`);
    await new Promise((r) => setTimeout(r, 1200));

    scanDomForTours();
    updateDockedSidebarUI();
    if (autoSync) {
      extractAndSyncAll(true, "upsert");
    }
  }

  // ==========================================
  // 13. Extraction & Dispatch Pipeline
  // ==========================================
  function extractAndSyncAll(isManual = false, mode = "upsert", preservePoolOnDualTab = false) {
    if (isSyncing) return;
    isSyncing = true;

    const replacePool = mode === "replace_all" && !preservePoolOnDualTab;
    if (replacePool) {
      masterToursMap.clear();
      try {
        if (isExtensionValid() && chrome.storage && chrome.storage.local) {
          chrome.storage.local.set({ udMasterToursPool: [] });
        }
      } catch (e) {}
    }

    const tours = scanDomForTours({ replacePool });
    evaluateTourPriorities(tours);
    updateDockedSidebarUI();

    if (tours.length === 0) {
      isSyncing = false;
      if (isManual) {
        showToast("ℹ️ No active Relay tours found on screen. Open https://relay.amazon.com/tours");
      }
      return;
    }

    // Ensure every payload tour carries valid ISO timestamps before backend sync
    const sanitizedTours = tours.map((t) => ({
      ...t,
      pickupTime: t.pickupTime || new Date(Date.now() + 2 * 3600 * 1000).toISOString(),
      deliveryTime: t.deliveryTime || new Date(Date.now() + 16 * 3600 * 1000).toISOString(),
    }));

    dispatchToursToBackground(sanitizedTours, isManual, mode);
  }

  function dispatchToursToBackground(tours, isManual = false, mode = "upsert") {
    if (!isExtensionValid()) {
      isSyncing = false;
      return;
    }
    try {
      chrome.runtime.sendMessage(
        {
          type: "RELAY_TOURS_DETECTED",
          payload: tours,
          mode: mode,
          isManual: isManual,
        },
        (response) => {
          const err = chrome.runtime.lastError;
          isSyncing = false;
          if (!err && response && response.success) {
            if (isManual) {
              const modeLabel = mode === "replace_all" ? "(Replaced All Tours)" : "";
              showToast(`✓ Synced ${tours.length} exact Block tours with full multi-stop itineraries! ${modeLabel}`);
            }
          } else if (isManual) {
            showToast(`⚠️ Sync notice: ${response?.error || "Check portal connection."}`);
          }
        }
      );
    } catch (e) {
      isSyncing = false;
    }
  }

  // Toast notification (single active toast prevents overlapping messages)
  let activeToastRemoveTimer = null;
  function showToast(msg) {
    if (window.self !== window.top) return;
    const prevToast = document.getElementById("ud-active-toast");
    if (prevToast) prevToast.remove();
    if (activeToastRemoveTimer) clearTimeout(activeToastRemoveTimer);

    const toast = document.createElement("div");
    toast.id = "ud-active-toast";
    toast.innerText = msg;
    toast.style.cssText = `
      position: fixed;
      top: 24px;
      right: ${currentPanelWidth + 20}px;
      z-index: 2147483647;
      background: #0f172a;
      color: #ffffff;
      padding: 10px 16px;
      border-radius: 8px;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      font-size: 11px;
      font-weight: 700;
      box-shadow: 0 10px 30px rgba(0,0,0,0.6);
      border: 1px solid #ea580c;
      transition: opacity 0.35s ease;
      user-select: none;
      max-width: 420px;
    `;
    document.body.appendChild(toast);
    activeToastRemoveTimer = setTimeout(() => {
      toast.style.opacity = "0";
      setTimeout(() => toast.remove(), 350);
    }, 3500);
  }

  // ==========================================
  // 14. Runtime Messages & API Interop
  // ==========================================
  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.type === "EXTRACT_NOW") {
      const mode = request.mode || "upsert";
      const isManualReq = request.isManual !== false;
      persistNextSyncTimestamp(Date.now() + SYNC_INTERVAL_MS);
      window.postMessage({ type: "UD_RESET_SISTER_THROTTLE" }, "*");
      if (mode === "replace_all") {
        masterToursMap.clear();
        scanDomForTours({ replacePool: true });
        triggerAutonomousDualTabScan(true, isManualReq, "replace_all");
      } else {
        extractAndSyncAll(isManualReq, mode);
        triggerAutonomousDualTabScan(true, isManualReq, mode);
      }
      sendResponse({ status: "done", count: latestOrderedTours.length, tours: latestOrderedTours });
      return false;
    } else if (request.type === "GET_DETECTED_TOURS") {
      const tours = scanDomForTours();
      sendResponse({ count: tours.length, tours: tours });
      return false;
    } else if (request.type === "CLEAR_CAPTURED_POOL") {
      capturedApiToursMap.clear();
      masterToursMap.clear();
      latestOrderedTours = [];
      updateDockedSidebarUI();
      try {
        chrome.storage.local.set({ lastDetectedTours: [], udMasterToursPool: [] });
      } catch (e) {}
      sendResponse({ status: "cleared", count: 0 });
      return false;
    }
  });

  window.__ud_trigger_scan = () => {
    scanDomForTours();
    updateDockedSidebarUI();
  };

  // ==========================================
  // 15. 30-Minute Interval & 1-Second Countdown
  // ==========================================
  function startCountdownTimer() {
    if (countdownInterval) clearInterval(countdownInterval);
    countdownInterval = setInterval(() => {
      const remainingMs = Math.max(0, nextSyncTimestamp - Date.now());
      const totalSecs = Math.floor(remainingMs / 1000);
      const mins = Math.floor(totalSecs / 60);
      const secs = totalSecs % 60;
      const timeStr = `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;

      const headerCd = document.getElementById("ud-header-countdown");
      const launcherCd = document.getElementById("ud-launcher-countdown");

      if (headerCd) headerCd.innerText = timeStr;
      if (launcherCd) launcherCd.innerText = timeStr;

      // Re-evaluate local alert thresholds once per minute (0 network cost) so imminent check-in/delivery alerts fire immediately
      if (totalSecs > 0 && totalSecs % 60 === 0 && latestOrderedTours.length > 0) {
        updateDockedSidebarUI();
      }

      if (remainingMs <= 0) {
        persistNextSyncTimestamp(Date.now() + SYNC_INTERVAL_MS);
        if (autoSyncEnabled) {
          triggerAutoSyncCycle();
        }
      }
    }, 1000);
  }

  async function triggerAutoSyncCycle() {
    if (!isExtensionValid() || isSyncing) return;
    try {
      const tours = scanDomForTours();
      evaluateTourPriorities(tours);
      updateDockedSidebarUI();
      window.postMessage({ type: "UD_RESET_SISTER_THROTTLE" }, "*");
      triggerAutonomousDualTabScan(true, false);
      if (tours.length > 0) {
        extractAndSyncAll(false, "upsert");
      }
    } catch (e) {}
  }

  // ==========================================
  // 16. Startup & Strict 30-Min Schedule (No Constant Polling)
  // ==========================================
  let lastScannedHref = window.location.href;

  setTimeout(async () => {
    await storageReadyPromise;
    injectDockedSidebar();
    scanDomForTours();
    updateDockedSidebarUI();
    startCountdownTimer();
    checkPendingLocate();

    // Only run full dual-tab review & remote sync if the 30-min timer has expired
    if (autoSyncEnabled && Date.now() >= nextSyncTimestamp) {
      persistNextSyncTimestamp(Date.now() + SYNC_INTERVAL_MS);
      triggerAutoSyncCycle();
    }
  }, 1000);

  // Lightweight local-only scan ONLY when user navigates between Relay tabs (Upcoming / In Transit / History)
  function checkSpaRouteChange() {
    if (window.location.href !== lastScannedHref) {
      lastScannedHref = window.location.href;
      setTimeout(() => {
        scanDomForTours();
        updateDockedSidebarUI();
        checkPendingLocate();
      }, 1200);
    }
  }

  window.addEventListener("popstate", checkSpaRouteChange);
  window.addEventListener("hashchange", checkSpaRouteChange);
  document.addEventListener("click", () => setTimeout(checkSpaRouteChange, 300), true);
})();
