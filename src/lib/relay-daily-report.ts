import ExcelJS from "exceljs";

export type DailyReportStatus = "COMPLETED" | "IN PROGRESS" | "UPCOMING" | "CANCELLED";
export type DailyReportSolo = "Solo1" | "Solo2" | "Team" | "";
export type PrePostTripValue = "Yes" | "No" | "";

export interface DailyReportRow {
  id: string;
  driverAssigned: string;
  tripDate: string;
  status: DailyReportStatus;
  blockId: string;
  tripId: string;
  loadsId: string; // newline-separated Load IDs
  solo: DailyReportSolo;
  truck: string;
  preTrip: PrePostTripValue;
  postTrip: PrePostTripValue;
  stop1SchArrival: string;
  actualCheckInWith: string;
  schFinalArrivalHy: string;
  finalArrivalHy: string;
  fuelPercentEnd: string;
  comments: string;
  // Auxiliary metadata extracted from CSV (not exported to Excel, used for sorting & smart hints)
  sourceStage?: string;
  amazonTractorId?: string;
  operatorId?: string;
  routeSummary?: string;
  loadCount?: number;
}

export const DEFAULT_TRUCK_PRESETS = [
  "124067",
  "124042",
  "322114",
  "FLD260191",
  "FLD260178",
  "FLD260182",
  "124072",
  "124066",
  "124064",
  "FLD260166",
];

/**
 * RFC-4180 compliant CSV parser that strips UTF-8 BOM and handles quoted commas/newlines.
 */
function parseCsvRecords(rawText: string): string[][] {
  const text = rawText.replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ",") {
        row.push(field);
        field = "";
      } else if (ch === "\r" || ch === "\n") {
        if (ch === "\r" && text[i + 1] === "\n") {
          i++;
        }
        row.push(field);
        if (row.some((c) => c.trim() !== "")) {
          rows.push(row);
        }
        row = [];
        field = "";
      } else {
        field += ch;
      }
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.some((c) => c.trim() !== "")) {
      rows.push(row);
    }
  }

  return rows;
}

function normalizeHeader(h: string): string {
  return h.replace(/\s+/g, " ").trim().toLowerCase();
}

interface RawCsvLeg {
  blockId: string;
  tripId: string;
  blockOrTrip: string;
  tripStage: string;
  loadId: string;
  facilitySeq: string;
  loadStatus: string;
  transitOperatorType: string;
  driverName: string;
  tractorVehicleId: string;
  operatorId: string;
  crId: string;
  contractId: string;
  stop1PlannedArrivalDate: string;
  stop1PlannedArrivalTime: string;
  stop1ActualCheckInTime: string;
  stop2PlannedArrivalDate: string;
  stop2PlannedArrivalTime: string;
  stop2PlannedDepartureTime: string;
  stop2ActualCheckInTime: string;
}

function toRawLeg(row: string[], colIndex: Map<string, number>): RawCsvLeg {
  const get = (name: string): string => {
    const idx = colIndex.get(name.toLowerCase());
    if (idx === undefined) return "";
    return (row[idx] ?? "").trim();
  };

  return {
    blockId: get("block id"),
    tripId: get("trip id"),
    blockOrTrip: get("block/trip"),
    tripStage: get("trip stage"),
    loadId: get("load id"),
    facilitySeq: get("facility sequence"),
    loadStatus: get("load execution status"),
    transitOperatorType: get("transit operator type"),
    driverName: get("driver name"),
    tractorVehicleId: get("tractor vehicle id"),
    operatorId: get("operator id"),
    crId: get("cr_id"),
    contractId: get("contract id"),
    stop1PlannedArrivalDate: get("stop 1 planned arrival date"),
    stop1PlannedArrivalTime: get("stop 1 planned arrival time"),
    stop1ActualCheckInTime: get("stop 1 actual check-in time"),
    stop2PlannedArrivalDate: get("stop 2 planned arrival date"),
    stop2PlannedArrivalTime: get("stop 2 planned arrival time"),
    stop2PlannedDepartureTime: get("stop 2 planned departure time"),
    stop2ActualCheckInTime: get("stop 2 actual check-in time"),
  };
}

function stagePriority(stage: string): number {
  const s = stage.toLowerCase();
  if (s.includes("completed")) return 4;
  if (s.includes("transit") || s.includes("progress")) return 3;
  if (s.includes("upcoming")) return 2;
  if (s.includes("cancel")) return 1;
  return 0;
}

function extractSolo(operatorId: string, transitType: string, contractId: string): DailyReportSolo {
  const combined = `${operatorId} ${transitType}`.toLowerCase();
  if (combined.includes("team")) return "Team";
  if (combined.includes("solo1") || combined.includes("solo_1") || combined.includes("solo 1")) return "Solo1";
  if (combined.includes("solo2") || combined.includes("solo_2") || combined.includes("solo 2")) return "Solo2";
  // Known contract mappings observed in fleet CSVs
  if (contractId === "C-0003DGLBY") return "Solo1";
  if (contractId === "C-0003DGLB6" || contractId === "C-0003DDB5M") return "Solo2";
  return "";
}

function deriveStatus(legs: RawCsvLeg[]): DailyReportStatus {
  const primaryStage = legs.find((l) => l.tripStage)?.tripStage.toLowerCase() ?? "";
  if (primaryStage.includes("completed")) return "COMPLETED";
  if (primaryStage.includes("cancel")) return "CANCELLED";

  const statuses = legs.map((l) => l.loadStatus.toLowerCase()).filter(Boolean);
  if (statuses.length > 0) {
    const nonCancelled = statuses.filter((s) => !s.includes("cancel"));
    if (nonCancelled.length === 0) return "CANCELLED";
    if (nonCancelled.every((s) => s === "completed")) return "COMPLETED";
    if (
      primaryStage.includes("transit") ||
      nonCancelled.some((s) => s === "in progress" || s === "completed")
    ) {
      return "IN PROGRESS";
    }
  }

  if (primaryStage.includes("transit")) return "IN PROGRESS";
  return "UPCOMING";
}

function deriveSmartComment(legs: RawCsvLeg[], status: DailyReportStatus): string {
  const cancelled = legs.filter((l) => l.loadStatus.toLowerCase().includes("cancel") && l.loadId);
  const notableCr = legs.filter((l) => {
    const cr = l.crId.toLowerCase();
    if (!cr) return false;
    // Ignore standard operational repopulation tags unless a leg was also cancelled or flagged Shortage/HOS
    return (
      cr.includes("shortage") ||
      cr.includes("hos") ||
      cr.includes("weather") ||
      cr.includes("delay") ||
      cr.includes("bobtail") ||
      cr.includes("reject")
    );
  });

  if (cancelled.length > 0 || notableCr.length > 0) {
    const parts: string[] = [];
    if (cancelled.length > 0) {
      const sampleIds = cancelled.slice(0, 3).map((c) => c.loadId).join(", ");
      const more = cancelled.length > 3 ? ` +${cancelled.length - 3} more` : "";
      parts.push(`Cancelled: ${sampleIds}${more}`);
    }
    if (notableCr.length > 0) {
      const reasons = Array.from(
        new Set(notableCr.map((c) => (c.loadId ? `${c.loadId} (${c.crId})` : c.crId)))
      ).slice(0, 3);
      parts.push(`Flags: ${reasons.join("; ")}`);
    }
    return parts.join(" | ");
  }

  if (status === "COMPLETED") {
    return "no issues reported";
  }

  return "";
}

function parseDateTimeKey(dateStr: string, timeStr: string): number {
  if (!dateStr) return Number.MAX_SAFE_INTEGER;
  const parsed = Date.parse(`${dateStr} ${timeStr || "00:00"}`);
  return Number.isNaN(parsed) ? Number.MAX_SAFE_INTEGER : parsed;
}

/**
 * Parses one or more Amazon Relay Trips CSV exports into grouped Daily Report rows.
 * Automatically merges duplicate Block IDs uploaded across Upcoming / In Transit / Completed files,
 * preferring the most advanced Trip Stage and richest actual timestamp data.
 */
export function parseAmazonRelayCsvFiles(
  csvContents: string[],
  tractorUnitMap: Record<string, string> = {}
): DailyReportRow[] {
  // Group per Block ID per stage-snapshot, deduplicating legs across uploaded files
  const snapshotsByBlock = new Map<string, Map<string, Map<string, RawCsvLeg>>>();

  for (const rawText of csvContents) {
    const matrix = parseCsvRecords(rawText);
    if (matrix.length < 2) continue;

    let colIndex: Map<string, number> | null = null;

    for (const row of matrix) {
      const firstCell = (row[0] ?? "").replace(/^\uFEFF/, "").trim().toLowerCase();
      if (firstCell === "block id") {
        colIndex = new Map<string, number>();
        row.forEach((h, idx) => {
          const norm = normalizeHeader(h);
          if (norm && !colIndex!.has(norm)) {
            colIndex!.set(norm, idx);
          }
        });
        continue;
      }

      if (!colIndex) continue;

      const leg = toRawLeg(row, colIndex);
      if (!leg.blockId) continue;

      const stageKey = leg.tripStage || "Unknown";
      const legKey =
        leg.loadId ||
        `${leg.facilitySeq}|${leg.stop1PlannedArrivalDate}|${leg.stop1PlannedArrivalTime}`;

      if (!snapshotsByBlock.has(leg.blockId)) {
        snapshotsByBlock.set(leg.blockId, new Map());
      }
      const stageMap = snapshotsByBlock.get(leg.blockId)!;
      if (!stageMap.has(stageKey)) {
        stageMap.set(stageKey, new Map());
      }
      const legMap = stageMap.get(stageKey)!;
      const prevLeg = legMap.get(legKey);
      if (!prevLeg) {
        legMap.set(legKey, leg);
      } else {
        // Merge preferring non-empty actual timestamps, tractor ID, CR_ID, and latest loadStatus
        legMap.set(legKey, {
          ...prevLeg,
          ...leg,
          tractorVehicleId: leg.tractorVehicleId || prevLeg.tractorVehicleId,
          stop1ActualCheckInTime: leg.stop1ActualCheckInTime || prevLeg.stop1ActualCheckInTime,
          stop2ActualCheckInTime: leg.stop2ActualCheckInTime || prevLeg.stop2ActualCheckInTime,
          crId: leg.crId || prevLeg.crId,
          loadStatus: leg.loadStatus || prevLeg.loadStatus,
        });
      }
    }
  }

  const rows: DailyReportRow[] = [];

  for (const [blockId, stageMap] of snapshotsByBlock.entries()) {
    // Pick the snapshot with highest Trip Stage priority (Completed > In Transit > Upcoming)
    let chosenLegs: RawCsvLeg[] = [];
    let bestScore = -1;

    for (const [stageName, legMap] of stageMap.entries()) {
      const legs = Array.from(legMap.values());
      const hasActuals = legs.some((l) => l.stop1ActualCheckInTime || l.stop2ActualCheckInTime) ? 0.5 : 0;
      const score = stagePriority(stageName) * 10 + hasActuals + Math.min(legs.length, 20) * 0.01;
      if (score > bestScore) {
        bestScore = score;
        chosenLegs = legs;
      }
    }

    if (chosenLegs.length === 0) continue;

    const firstLeg = chosenLegs[0];
    const activeLegs = chosenLegs.filter((l) => !l.loadStatus.toLowerCase().includes("cancel"));
    const lastRelevantLeg = activeLegs.length > 0 ? activeLegs[activeLegs.length - 1] : chosenLegs[chosenLegs.length - 1];

    const driverAssigned = chosenLegs.find((l) => l.driverName)?.driverName || "";
    const tripId = chosenLegs.find((l) => l.tripId)?.tripId || "";
    const loadIds = chosenLegs.map((l) => l.loadId).filter(Boolean);

    const amazonTractorId =
      chosenLegs.find((l) => l.tractorVehicleId)?.tractorVehicleId || "";
    const mappedTruck = amazonTractorId ? tractorUnitMap[amazonTractorId] || "" : "";

    const operatorId = chosenLegs.find((l) => l.operatorId)?.operatorId || "";
    const transitType = chosenLegs.find((l) => l.transitOperatorType)?.transitOperatorType || "";
    const contractId = chosenLegs.find((l) => l.contractId)?.contractId || "";

    const status = deriveStatus(chosenLegs);
    const solo = extractSolo(operatorId, transitType, contractId);

    const stop1SchArrival = firstLeg.stop1PlannedArrivalTime || "";
    const actualCheckInWith = firstLeg.stop1ActualCheckInTime || "";
    const schFinalArrivalHy =
      lastRelevantLeg.stop2PlannedArrivalTime ||
      lastRelevantLeg.stop2PlannedDepartureTime ||
      "";
    const finalArrivalHy = lastRelevantLeg.stop2ActualCheckInTime || "";

    const originStop = chosenLegs[0]?.facilitySeq?.split("->")[0] || "";
    const destStop = lastRelevantLeg?.facilitySeq?.split("->").pop() || "";

    rows.push({
      id: blockId,
      driverAssigned,
      tripDate: firstLeg.stop1PlannedArrivalDate || "",
      status,
      blockId,
      tripId,
      loadsId: loadIds.join("\n"),
      solo,
      truck: mappedTruck,
      preTrip: "",
      postTrip: "",
      stop1SchArrival,
      actualCheckInWith,
      schFinalArrivalHy,
      finalArrivalHy,
      fuelPercentEnd: "",
      comments: deriveSmartComment(chosenLegs, status),
      sourceStage: firstLeg.tripStage,
      amazonTractorId,
      operatorId,
      routeSummary: originStop && destStop ? `${originStop} → ${destStop}` : "",
      loadCount: loadIds.length,
    });
  }

  // Sort chronologically by Trip Date + Stop 1 Scheduled Arrival
  rows.sort((a, b) => {
    const ka = parseDateTimeKey(a.tripDate, a.stop1SchArrival);
    const kb = parseDateTimeKey(b.tripDate, b.stop1SchArrival);
    if (ka !== kb) return ka - kb;
    return a.driverAssigned.localeCompare(b.driverAssigned);
  });

  return rows;
}

const DAILY_REPORT_HEADERS = [
  "Driver assigned",
  "Trip Date",
  "Status",
  "Block ID",
  "Trip ID",
  "Loads' ID",
  "solo",
  "Truck",
  "Pre Trip",
  "Post Trip",
  "Stop 1 sch arrival",
  "Actual check in with",
  "Sch final arrival to the HY",
  "Final arrival at the HY",
  "Fuel % at the end of the",
  "Comments",
];

function getStatusColors(status: DailyReportStatus): { fill: string; font: string } {
  switch (status) {
    case "COMPLETED":
      return { fill: "FFD9EAD3", font: "FF1E4620" };
    case "IN PROGRESS":
      return { fill: "FFE2E8F0", font: "FF1E293B" };
    case "UPCOMING":
      return { fill: "FFCFE2F3", font: "FF0C4A6E" };
    case "CANCELLED":
      return { fill: "FFF4CCCC", font: "FF991B1B" };
    default:
      return { fill: "FFFFFFFF", font: "FF1E293B" };
  }
}

function getSoloColors(solo: DailyReportSolo): { fill: string; font: string } | null {
  switch (solo) {
    case "Solo1":
      return { fill: "FFCFE2F3", font: "FF1D4ED8" };
    case "Solo2":
      return { fill: "FFE6D8F5", font: "FF6D28D9" };
    case "Team":
      return { fill: "FFFCE5CD", font: "FF9A3412" };
    default:
      return null;
  }
}

function getPrePostColors(val: PrePostTripValue): { fill: string; font: string } {
  if (val === "Yes") return { fill: "FFD9EAD3", font: "FF1E4620" };
  if (val === "No") return { fill: "FFF4CCCC", font: "FF991B1B" };
  return { fill: "FFE2E8F0", font: "FF475569" };
}

/**
 * Generates and downloads a styled .xlsx workbook matching the exact Daily Report template.
 */
export async function exportDailyReportToXlsx(
  rows: DailyReportRow[],
  reportTitle = "Daily Report",
  fileName?: string
): Promise<void> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Unique Dispatch Portal";
  workbook.created = new Date();

  const sheet = workbook.addWorksheet("Daily Report", {
    views: [{ state: "frozen", ySplit: 2 }],
  });

  // Row 1: Merged Title Banner (A1:P1)
  sheet.mergeCells("A1:P1");
  const titleCell = sheet.getCell("A1");
  titleCell.value = reportTitle;
  titleCell.font = { name: "Arial", size: 12, bold: true, color: { argb: "FF0F172A" } };
  titleCell.alignment = { vertical: "middle", horizontal: "center" };
  titleCell.fill = {
    type: "pattern",
    pattern: "solid",
    fgColor: { argb: "FFA6B1C2" },
  };
  titleCell.border = {
    top: { style: "thin", color: { argb: "FF475569" } },
    left: { style: "thin", color: { argb: "FF475569" } },
    bottom: { style: "thin", color: { argb: "FF475569" } },
    right: { style: "thin", color: { argb: "FF475569" } },
  };
  sheet.getRow(1).height = 28;

  // Row 2: Column Headers
  const headerRow = sheet.getRow(2);
  headerRow.height = 44;
  DAILY_REPORT_HEADERS.forEach((title, i) => {
    const cell = headerRow.getCell(i + 1);
    cell.value = title;
    cell.font = { name: "Arial", size: 10, bold: true, color: { argb: "FF0F172A" } };
    cell.alignment = { vertical: "middle", horizontal: "center", wrapText: true };
    cell.fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FFB4C6E7" },
    };
    cell.border = {
      top: { style: "thin", color: { argb: "FF475569" } },
      left: { style: "thin", color: { argb: "FF475569" } },
      bottom: { style: "thin", color: { argb: "FF475569" } },
      right: { style: "thin", color: { argb: "FF475569" } },
    };
  });

  // Column widths matching the Daily Report screenshot
  const widths = [24, 13, 16, 15, 15, 16, 11, 14, 11, 11, 13, 13, 15, 14, 15, 62];
  widths.forEach((w, idx) => {
    sheet.getColumn(idx + 1).width = w;
  });

  // Data Rows
  rows.forEach((r, rowIdx) => {
    const excelRow = sheet.getRow(rowIdx + 3);
    const fuelDisplay =
      r.fuelPercentEnd && !r.fuelPercentEnd.includes("%")
        ? `${r.fuelPercentEnd}%`
        : r.fuelPercentEnd;

    const values = [
      r.driverAssigned,
      r.tripDate,
      r.status,
      r.blockId,
      r.tripId,
      r.loadsId,
      r.solo,
      r.truck,
      r.preTrip,
      r.postTrip,
      r.stop1SchArrival,
      r.actualCheckInWith,
      r.schFinalArrivalHy,
      r.finalArrivalHy,
      fuelDisplay,
      r.comments,
    ];

    const loadLines = r.loadsId ? r.loadsId.split(/\r?\n/).length : 1;
    const commentLines = r.comments ? Math.ceil(r.comments.length / 56) : 1;
    const maxLines = Math.max(loadLines, commentLines, 1);
    excelRow.height = Math.max(24, maxLines * 14 + 8);

    values.forEach((val, colIdx) => {
      const cell = excelRow.getCell(colIdx + 1);
      cell.value = val ?? "";
      cell.font = { name: "Arial", size: 9.5, color: { argb: "FF0F172A" } };
      cell.alignment = {
        vertical: "middle",
        horizontal: colIdx === 15 ? "center" : "center",
        wrapText: colIdx === 5 || colIdx === 15,
      };
      cell.border = {
        top: { style: "dotted", color: { argb: "FF94A3B8" } },
        left: { style: "thin", color: { argb: "FFCBD5E1" } },
        bottom: { style: "dotted", color: { argb: "FF94A3B8" } },
        right: { style: "thin", color: { argb: "FFCBD5E1" } },
      };

      // Column-specific formatting matching screenshot
      if (colIdx === 1) {
        // Trip Date bold
        cell.font = { name: "Arial", size: 9.5, bold: true, color: { argb: "FF0F172A" } };
      } else if (colIdx === 2) {
        // Status pill fill
        const sc = getStatusColors(r.status);
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: sc.fill } };
        cell.font = { name: "Arial", size: 9, bold: true, color: { argb: sc.font } };
      } else if (colIdx === 6) {
        // solo fill
        const soloColors = getSoloColors(r.solo);
        if (soloColors) {
          cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: soloColors.fill } };
          cell.font = { name: "Arial", size: 9.5, bold: true, color: { argb: soloColors.font } };
        }
      } else if (colIdx === 7) {
        // Truck fill
        if (r.truck) {
          cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFD9E1F2" } };
          cell.font = { name: "Arial", size: 9.5, bold: true, color: { argb: "FF1E293B" } };
        }
      } else if (colIdx === 8) {
        // Pre Trip fill
        const ptc = getPrePostColors(r.preTrip);
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: ptc.fill } };
        cell.font = { name: "Arial", size: 9.5, bold: r.preTrip === "Yes", color: { argb: ptc.font } };
      } else if (colIdx === 9) {
        // Post Trip fill
        const ptc = getPrePostColors(r.postTrip);
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: ptc.fill } };
        cell.font = { name: "Arial", size: 9.5, bold: r.postTrip === "Yes", color: { argb: ptc.font } };
      } else if (colIdx === 10 || colIdx === 11 || colIdx === 12 || colIdx === 13) {
        cell.font = { name: "Arial", size: 9.5, bold: colIdx === 10, color: { argb: "FF0F172A" } };
      }
    });
  });

  const buffer = await workbook.xlsx.writeBuffer();
  const blob = new Blob([buffer], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  const dateStamp = new Date().toISOString().slice(0, 10);
  a.href = url;
  a.download = fileName || `Unique_Dispatch_Daily_Report_${dateStamp}.xlsx`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
