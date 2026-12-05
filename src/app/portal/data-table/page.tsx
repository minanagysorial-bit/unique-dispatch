"use client";

import React, { useState, useEffect, useMemo, useRef } from "react";
import PortalNavbar from "@/components/portal/PortalNavbar";
import {
  DailyReportRow,
  DailyReportStatus,
  DailyReportSolo,
  PrePostTripValue,
  DEFAULT_TRUCK_PRESETS,
  parseAmazonRelayCsvFiles,
  exportDailyReportToXlsx,
} from "@/lib/relay-daily-report";
import { User, ShiftType } from "@/lib/portal-types";
import {
  Upload,
  FileSpreadsheet,
  Download,
  Trash2,
  Plus,
  Search,
  CheckCircle2,
  Clock,
  Truck,
  Sparkles,
  AlertCircle,
  X,
  RefreshCw,
  Maximize2,
  Minimize2,
} from "lucide-react";

const STORAGE_KEY_ROWS = "unique_dispatch_daily_report_rows_v1";
const STORAGE_KEY_TITLE = "unique_dispatch_daily_report_title_v1";
const STORAGE_KEY_TRACTOR_MAP = "unique_dispatch_tractor_unit_map_v1";
const STORAGE_KEY_CUSTOM_TRUCKS = "unique_dispatch_custom_trucks_v1";

function statusPillClasses(status: DailyReportStatus): string {
  switch (status) {
    case "COMPLETED":
      return "bg-[#d9ead3] text-[#1e4620] border-[#b6d7a8]";
    case "IN PROGRESS":
      return "bg-[#e2e8f0] text-[#1e293b] border-[#cbd5e1]";
    case "UPCOMING":
      return "bg-[#cfe2f3] text-[#0c4a6e] border-[#9fc5e8]";
    case "CANCELLED":
      return "bg-[#f4cccc] text-[#991b1b] border-[#ea9999]";
    default:
      return "bg-slate-100 text-slate-800 border-slate-300";
  }
}

function soloPillClasses(solo: DailyReportSolo): string {
  switch (solo) {
    case "Solo1":
      return "bg-[#cfe2f3] text-[#1d4ed8] border-[#9fc5e8]";
    case "Solo2":
      return "bg-[#e6d8f5] text-[#6d28d9] border-[#c4b5fd]";
    case "Team":
      return "bg-[#fce5cd] text-[#9a3412] border-[#f9cb9c]";
    default:
      return "bg-slate-100 text-slate-500 border-slate-300";
  }
}

function prePostPillClasses(val: PrePostTripValue): string {
  if (val === "Yes") return "bg-[#d9ead3] text-[#1e4620] border-[#b6d7a8]";
  if (val === "No") return "bg-[#f4cccc] text-[#991b1b] border-[#ea9999]";
  return "bg-[#e2e8f0] text-[#475569] border-[#cbd5e1]";
}

export default function DataTablePage() {
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [currentShift, setCurrentShift] = useState<ShiftType>("all");
  const [rows, setRows] = useState<DailyReportRow[]>([]);
  const [reportTitle, setReportTitle] = useState("Daily Report");
  const [tractorUnitMap, setTractorUnitMap] = useState<Record<string, string>>({});
  const [customTrucks, setCustomTrucks] = useState<string[]>([]);

  const [searchQuery, setSearchQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<"ALL" | DailyReportStatus>("ALL");
  const [mergeMode, setMergeMode] = useState<"merge" | "replace">("merge");
  const [isDragging, setIsDragging] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [uploadNotice, setUploadNotice] = useState<string | null>(null);
  const [isFullScreen, setIsFullScreen] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Fetch current user for PortalNavbar
  useEffect(() => {
    const fetchUser = async () => {
      try {
        const res = await fetch("/api/auth/me");
        if (res.ok) {
          const data = await res.json();
          setCurrentUser(data.user);
        }
      } catch (e) {
        console.error(e);
      }
    };
    fetchUser();
  }, []);

  // Load saved state from localStorage
  useEffect(() => {
    try {
      const savedRows = localStorage.getItem(STORAGE_KEY_ROWS);
      if (savedRows) {
        const parsed = JSON.parse(savedRows);
        if (Array.isArray(parsed)) setRows(parsed);
      }
      const savedTitle = localStorage.getItem(STORAGE_KEY_TITLE);
      if (savedTitle) setReportTitle(savedTitle);

      const savedMap = localStorage.getItem(STORAGE_KEY_TRACTOR_MAP);
      if (savedMap) setTractorUnitMap(JSON.parse(savedMap));

      const savedTrucks = localStorage.getItem(STORAGE_KEY_CUSTOM_TRUCKS);
      if (savedTrucks) setCustomTrucks(JSON.parse(savedTrucks));
    } catch (e) {
      console.error("Failed loading saved Daily Report state:", e);
    }
  }, []);

  // Persist rows and preferences cleanly to localStorage
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY_ROWS, JSON.stringify(rows));
    } catch (e) {
      console.error(e);
    }
  }, [rows]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY_TITLE, reportTitle);
    } catch (e) {
      console.error(e);
    }
  }, [reportTitle]);

  const allTruckOptions = useMemo(() => {
    const set = new Set<string>([...DEFAULT_TRUCK_PRESETS, ...customTrucks]);
    rows.forEach((r) => {
      if (r.truck.trim()) set.add(r.truck.trim());
    });
    return Array.from(set);
  }, [customTrucks, rows]);

  const handleFilesSelected = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;

    const files = Array.from(fileList);
    const texts: string[] = [];
    const fileNames: string[] = [];

    for (const file of files) {
      fileNames.push(file.name);
      const txt = await file.text();
      texts.push(txt);
    }

    const parsedRows = parseAmazonRelayCsvFiles(texts, tractorUnitMap);
    if (parsedRows.length === 0) {
      setUploadNotice(
        `No valid Amazon Relay Block/Trip rows found in ${fileNames.join(", ")}. Please upload the Trips CSV exported from Amazon Relay.`
      );
      return;
    }

    if (mergeMode === "replace" || rows.length === 0) {
      setRows(parsedRows);
      setUploadNotice(
        `Loaded ${parsedRows.length} blocks from ${fileNames.length} CSV file(s): ${fileNames.join(", ")}.`
      );
    } else {
      // Smart merge: keep manual dispatcher inputs (truck, preTrip, postTrip, fuel, custom comments)
      setRows((prev) => {
        const existingByBlock = new Map(prev.map((r) => [r.blockId, r]));
        let updatedCount = 0;
        let addedCount = 0;

        for (const fresh of parsedRows) {
          const old = existingByBlock.get(fresh.blockId);
          if (old) {
            updatedCount++;
            existingByBlock.set(fresh.blockId, {
              ...fresh,
              truck: old.truck || fresh.truck,
              preTrip: old.preTrip || fresh.preTrip,
              postTrip: old.postTrip || fresh.postTrip,
              fuelPercentEnd: old.fuelPercentEnd || fresh.fuelPercentEnd,
              comments:
                old.comments && old.comments !== "no issues reported"
                  ? old.comments
                  : fresh.comments || old.comments,
              actualCheckInWith: fresh.actualCheckInWith || old.actualCheckInWith,
              finalArrivalHy: fresh.finalArrivalHy || old.finalArrivalHy,
            });
          } else {
            addedCount++;
            existingByBlock.set(fresh.blockId, fresh);
          }
        }

        setUploadNotice(
          `Merged ${fileNames.length} CSV file(s): ${updatedCount} existing block(s) updated, ${addedCount} new block(s) added.`
        );
        return Array.from(existingByBlock.values());
      });
    }

    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
  };

  const updateRowField = <K extends keyof DailyReportRow>(
    id: string,
    field: K,
    value: DailyReportRow[K]
  ) => {
    setRows((prev) =>
      prev.map((row) => {
        if (row.id !== id) return row;
        const updated = { ...row, [field]: value };

        // Auto-adjust default comment when toggling to COMPLETED with blank comments
        if (field === "status" && value === "COMPLETED" && !row.comments.trim()) {
          updated.comments = "no issues reported";
        }

        // Remember custom truck units and Amazon Tractor ID -> Fleet Unit mapping
        if (field === "truck" && typeof value === "string") {
          const cleanTruck = value.trim();
          if (cleanTruck) {
            if (!DEFAULT_TRUCK_PRESETS.includes(cleanTruck) && !customTrucks.includes(cleanTruck)) {
              const nextCustom = [...customTrucks, cleanTruck];
              setCustomTrucks(nextCustom);
              try {
                localStorage.setItem(STORAGE_KEY_CUSTOM_TRUCKS, JSON.stringify(nextCustom));
              } catch {}
            }
            if (row.amazonTractorId) {
              const nextMap = { ...tractorUnitMap, [row.amazonTractorId]: cleanTruck };
              setTractorUnitMap(nextMap);
              try {
                localStorage.setItem(STORAGE_KEY_TRACTOR_MAP, JSON.stringify(nextMap));
              } catch {}
            }
          }
        }

        return updated;
      })
    );
  };

  const handleApplyTractorMapToAll = (amazonTractorId: string, truckUnit: string) => {
    if (!amazonTractorId || !truckUnit) return;
    setRows((prev) =>
      prev.map((r) =>
        r.amazonTractorId === amazonTractorId && !r.truck ? { ...r, truck: truckUnit } : r
      )
    );
  };

  const handleAddManualRow = () => {
    const newRow: DailyReportRow = {
      id: `manual-${Date.now()}`,
      driverAssigned: "",
      tripDate: new Date().toLocaleDateString("en-US"),
      status: "UPCOMING",
      blockId: "",
      tripId: "",
      loadsId: "",
      solo: "Solo1",
      truck: "",
      preTrip: "",
      postTrip: "",
      stop1SchArrival: "",
      actualCheckInWith: "",
      schFinalArrivalHy: "",
      finalArrivalHy: "",
      fuelPercentEnd: "",
      comments: "",
    };
    setRows((prev) => [...prev, newRow]);
  };

  const handleDeleteRow = (id: string) => {
    setRows((prev) => prev.filter((r) => r.id !== id));
  };

  const handleClearAll = () => {
    if (rows.length === 0) return;
    if (!confirm("Clear all rows from the current Daily Report table?")) return;
    setRows([]);
    setUploadNotice("Table cleared. Ready for fresh Amazon Relay CSV upload.");
  };

  const handleExportExcel = async () => {
    if (rows.length === 0) return;
    setIsExporting(true);
    try {
      await exportDailyReportToXlsx(rows, reportTitle);
    } catch (e) {
      console.error("Failed to export Excel:", e);
      alert("Failed to generate .xlsx file. Check console for details.");
    } finally {
      setIsExporting(false);
    }
  };

  const stats = useMemo(() => {
    const total = rows.length;
    const completed = rows.filter((r) => r.status === "COMPLETED").length;
    const inProgress = rows.filter((r) => r.status === "IN PROGRESS").length;
    const upcoming = rows.filter((r) => r.status === "UPCOMING").length;
    const missingManual = rows.filter(
      (r) => !r.truck.trim() || !r.preTrip || !r.postTrip || !r.fuelPercentEnd.trim()
    ).length;
    return { total, completed, inProgress, upcoming, missingManual };
  }, [rows]);

  const filteredRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return rows.filter((r) => {
      if (statusFilter !== "ALL" && r.status !== statusFilter) return false;
      if (!q) return true;
      return (
        r.driverAssigned.toLowerCase().includes(q) ||
        r.blockId.toLowerCase().includes(q) ||
        r.tripId.toLowerCase().includes(q) ||
        r.loadsId.toLowerCase().includes(q) ||
        r.truck.toLowerCase().includes(q) ||
        r.comments.toLowerCase().includes(q)
      );
    });
  }, [rows, searchQuery, statusFilter]);

  return (
    <div className="min-h-screen bg-slate-100 text-slate-900 flex flex-col">
      <PortalNavbar
        currentUser={currentUser}
        currentShift={currentShift}
        onShiftChange={setCurrentShift}
      />

      {/* Hidden Datalist for Fleet Truck Units */}
      <datalist id="truck-presets-list">
        {allTruckOptions.map((unit) => (
          <option key={unit} value={unit} />
        ))}
      </datalist>

      <main
        className={
          isFullScreen
            ? "fixed inset-0 z-50 bg-white flex flex-col w-screen h-screen overflow-hidden"
            : "flex-1 w-full px-2 sm:px-3 py-2 flex flex-col gap-2"
        }
      >
        {/* Compact Full-Width Control Bar & Dropzone */}
        <section
          className={`bg-white border border-slate-200 shadow-sm ${
            isFullScreen ? "rounded-none px-3 py-2 border-x-0 border-t-0" : "rounded-xl p-3 space-y-2.5"
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <div className="p-1.5 rounded-lg bg-blue-600 text-white shadow-sm">
                <FileSpreadsheet className="w-4 h-4" />
              </div>
              <div>
                <h1 className="text-sm sm:text-base font-black text-slate-900 tracking-tight">
                  Daily Report — Amazon Relay Data Table
                </h1>
                {!isFullScreen && rows.length === 0 && (
                  <p className="text-[11px] text-slate-500">
                    Upload one or more Amazon Relay Trips CSV exports to auto-populate the report, fill manual selections (<span className="font-semibold text-slate-700">Truck, Pre/Post Trip, Fuel %, Comments</span>), and export styled Excel (.xlsx).
                  </p>
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {rows.length > 0 && (
                <div className="flex items-center bg-slate-100 rounded-xl p-1 border border-slate-200 text-xs font-bold">
                  <button
                    type="button"
                    onClick={() => setMergeMode("merge")}
                    className={`px-2.5 py-1 rounded-lg transition-all ${
                      mergeMode === "merge"
                        ? "bg-white text-slate-900 shadow-sm"
                        : "text-slate-500 hover:text-slate-800"
                    }`}
                    title="Merge new CSVs with existing rows while keeping your manual Truck/Pre-Trip/Fuel entries"
                  >
                    Merge CSVs
                  </button>
                  <button
                    type="button"
                    onClick={() => setMergeMode("replace")}
                    className={`px-2.5 py-1 rounded-lg transition-all ${
                      mergeMode === "replace"
                        ? "bg-white text-slate-900 shadow-sm"
                        : "text-slate-500 hover:text-slate-800"
                    }`}
                    title="Replace the entire table when uploading new CSVs"
                  >
                    Replace All
                  </button>
                </div>
              )}

              <input
                ref={fileInputRef}
                type="file"
                accept=".csv,text/csv"
                multiple
                className="hidden"
                onChange={(e) => handleFilesSelected(e.target.files)}
              />

              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs sm:text-sm font-bold shadow-sm transition-all active:scale-95"
              >
                <Upload className="w-4 h-4" />
                <span>Upload Relay CSV(s)</span>
              </button>

              <button
                type="button"
                onClick={handleAddManualRow}
                className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs sm:text-sm font-bold border border-slate-300 transition-all"
              >
                <Plus className="w-4 h-4" />
                <span>Add Row</span>
              </button>

              {rows.length > 0 && (
                <button
                  type="button"
                  onClick={handleClearAll}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-red-50 hover:bg-red-100 text-red-700 text-xs sm:text-sm font-bold border border-red-200 transition-all"
                >
                  <Trash2 className="w-4 h-4" />
                  <span>Clear</span>
                </button>
              )}

              <button
                type="button"
                onClick={handleExportExcel}
                disabled={rows.length === 0 || isExporting}
                className={`inline-flex items-center gap-2 px-4 py-2 rounded-xl text-xs sm:text-sm font-black shadow-sm transition-all ${
                  rows.length === 0
                    ? "bg-slate-200 text-slate-400 cursor-not-allowed"
                    : "bg-emerald-600 hover:bg-emerald-700 text-white active:scale-95"
                }`}
              >
                {isExporting ? (
                  <RefreshCw className="w-4 h-4 animate-spin" />
                ) : (
                  <Download className="w-4 h-4" />
                )}
                <span>Download Excel (.xlsx)</span>
              </button>

              {rows.length > 0 && (
                <button
                  type="button"
                  onClick={() => setIsFullScreen((prev) => !prev)}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs sm:text-sm font-bold shadow-sm transition-all"
                  title={isFullScreen ? "Exit Full Screen" : "Expand Sheet to Full Screen"}
                >
                  {isFullScreen ? (
                    <>
                      <Minimize2 className="w-4 h-4" />
                      <span>Exit Full Screen</span>
                    </>
                  ) : (
                    <>
                      <Maximize2 className="w-4 h-4" />
                      <span>Full Screen</span>
                    </>
                  )}
                </button>
              )}
            </div>
          </div>

          {/* Drag & Drop Strip + Quick Stats (hidden in Full Screen for maximum spreadsheet height) */}
          {!isFullScreen && (
            <div
            onDragOver={(e) => {
              e.preventDefault();
              setIsDragging(true);
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setIsDragging(false);
              handleFilesSelected(e.dataTransfer.files);
            }}
            onClick={() => {
              if (rows.length === 0) fileInputRef.current?.click();
            }}
            className={`rounded-xl border-2 border-dashed transition-all px-4 py-3 flex flex-col md:flex-row md:items-center justify-between gap-3 ${
              isDragging
                ? "border-blue-500 bg-blue-50"
                : rows.length === 0
                ? "border-slate-300 bg-slate-50 hover:border-blue-400 hover:bg-blue-50/40 cursor-pointer py-8"
                : "border-slate-200 bg-slate-50/70"
            }`}
          >
            {rows.length === 0 ? (
              <div className="w-full text-center space-y-1.5">
                <Upload className="w-8 h-8 text-blue-500 mx-auto" />
                <p className="text-sm font-bold text-slate-700">
                  Drag &amp; drop Amazon Relay <span className="text-blue-600">Trips_*.csv</span> files here, or click to select multiple files
                </p>
                <p className="text-xs text-slate-500">
                  Supports combining Upcoming + In Transit + Completed exports in one drop — duplicate Block IDs are merged automatically.
                </p>
              </div>
            ) : (
              <>
                <div className="flex flex-wrap items-center gap-2 text-xs font-bold">
                  <span className="px-2.5 py-1 rounded-lg bg-slate-800 text-white">
                    Total Blocks: {stats.total}
                  </span>
                  <span className="px-2.5 py-1 rounded-lg bg-[#d9ead3] text-[#1e4620] border border-[#b6d7a8] flex items-center gap-1">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    Completed: {stats.completed}
                  </span>
                  <span className="px-2.5 py-1 rounded-lg bg-[#e2e8f0] text-[#1e293b] border border-[#cbd5e1] flex items-center gap-1">
                    <Truck className="w-3.5 h-3.5" />
                    In Progress: {stats.inProgress}
                  </span>
                  <span className="px-2.5 py-1 rounded-lg bg-[#cfe2f3] text-[#0c4a6e] border border-[#9fc5e8] flex items-center gap-1">
                    <Clock className="w-3.5 h-3.5" />
                    Upcoming: {stats.upcoming}
                  </span>
                  <span
                    className={`px-2.5 py-1 rounded-lg border flex items-center gap-1 ${
                      stats.missingManual > 0
                        ? "bg-amber-50 text-amber-800 border-amber-200"
                        : "bg-emerald-50 text-emerald-700 border-emerald-200"
                    }`}
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    Needs Manual Input: {stats.missingManual}
                  </span>
                </div>

                {/* Search & Status Filters */}
                <div className="flex flex-wrap items-center gap-2">
                  <div className="relative">
                    <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                    <input
                      type="text"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="Filter driver, block, load, truck..."
                      className="pl-8 pr-3 py-1.5 text-xs bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 w-56"
                    />
                  </div>
                  <select
                    value={statusFilter}
                    onChange={(e) =>
                      setStatusFilter(e.target.value as "ALL" | DailyReportStatus)
                    }
                    className="px-2.5 py-1.5 text-xs font-bold bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
                  >
                    <option value="ALL">All Statuses</option>
                    <option value="COMPLETED">COMPLETED</option>
                    <option value="IN PROGRESS">IN PROGRESS</option>
                    <option value="UPCOMING">UPCOMING</option>
                    <option value="CANCELLED">CANCELLED</option>
                  </select>
                </div>
              </>
            )}
            </div>
          )}

          {uploadNotice && !isFullScreen && (
            <div className="flex items-center justify-between gap-2 px-3.5 py-2 rounded-xl bg-blue-50 border border-blue-200 text-xs font-semibold text-blue-900">
              <div className="flex items-center gap-2">
                <AlertCircle className="w-4 h-4 text-blue-600 shrink-0" />
                <span>{uploadNotice}</span>
              </div>
              <button
                type="button"
                onClick={() => setUploadNotice(null)}
                className="text-blue-500 hover:text-blue-800"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          )}
        </section>

        {/* Daily Report Spreadsheet View — Full-Width & Full-Height */}
        {rows.length > 0 && (
          <section
            className={`bg-white border-slate-300 overflow-hidden flex-1 flex flex-col ${
              isFullScreen ? "border-t rounded-none" : "rounded-xl border shadow-sm"
            }`}
          >
            <div
              className={`overflow-auto flex-1 ${
                isFullScreen ? "h-full max-h-[calc(100vh-58px)]" : "h-[calc(100vh-195px)] min-h-[540px]"
              }`}
            >
              <table className="w-full border-collapse text-[11.5px] leading-tight min-w-[1640px]">
                <thead className="sticky top-0 z-20">
                  {/* Banner Row (A1:P1) */}
                  <tr>
                    <th
                      colSpan={16}
                      className="bg-[#a6b1c2] border-b border-slate-500 py-1.5 px-2 text-center"
                    >
                      <input
                        type="text"
                        value={reportTitle}
                        onChange={(e) => setReportTitle(e.target.value)}
                        className="bg-transparent text-center font-bold text-sm text-slate-900 focus:outline-none focus:bg-white/40 rounded px-2 py-0.5 w-72"
                        title="Edit Daily Report Title Banner"
                      />
                    </th>
                    <th className="bg-[#a6b1c2] border-b border-l border-slate-500 w-9 text-center text-[10px] font-bold text-slate-800">
                      Act
                    </th>
                  </tr>

                  {/* Exact 16 Column Headers */}
                  <tr className="bg-[#b4c6e7] text-slate-950 font-bold text-[11px] border-b-2 border-slate-500">
                    <th className="border-r border-slate-400 px-2 py-2.5 min-w-[155px] text-center">
                      Driver assigned
                    </th>
                    <th className="border-r border-slate-400 px-1.5 py-2.5 w-[92px] text-center">
                      Trip Date
                    </th>
                    <th className="border-r border-slate-400 px-1.5 py-2.5 w-[116px] text-center">
                      Status
                    </th>
                    <th className="border-r border-slate-400 px-1.5 py-2.5 w-[110px] text-center">
                      Block ID
                    </th>
                    <th className="border-r border-slate-400 px-1.5 py-2.5 w-[112px] text-center">
                      Trip ID
                    </th>
                    <th className="border-r border-slate-400 px-1.5 py-2.5 w-[108px] text-center">
                      Loads&apos; ID
                    </th>
                    <th className="border-r border-slate-400 px-1.5 py-2.5 w-[84px] text-center">
                      solo
                    </th>
                    <th className="border-r border-slate-400 px-1.5 py-2.5 w-[112px] text-center">
                      Truck
                    </th>
                    <th className="border-r border-slate-400 px-1.5 py-2.5 w-[78px] text-center">
                      Pre Trip
                    </th>
                    <th className="border-r border-slate-400 px-1.5 py-2.5 w-[78px] text-center">
                      Post Trip
                    </th>
                    <th className="border-r border-slate-400 px-1.5 py-2.5 w-[78px] text-center">
                      Stop 1 sch arrival
                    </th>
                    <th className="border-r border-slate-400 px-1.5 py-2.5 w-[78px] text-center">
                      Actual check in with
                    </th>
                    <th className="border-r border-slate-400 px-1.5 py-2.5 w-[86px] text-center">
                      Sch final arrival to the HY
                    </th>
                    <th className="border-r border-slate-400 px-1.5 py-2.5 w-[84px] text-center">
                      Final arrival at the HY
                    </th>
                    <th className="border-r border-slate-400 px-1.5 py-2.5 w-[84px] text-center">
                      Fuel % at the end of the
                    </th>
                    <th className="border-r border-slate-400 px-2 py-2.5 min-w-[290px] text-center">
                      Comments
                    </th>
                    <th className="px-1 py-2.5 w-9 text-center text-[10px]">Del</th>
                  </tr>
                </thead>

                <tbody className="divide-y divide-dotted divide-slate-400 bg-white">
                  {filteredRows.map((row) => (
                    <tr
                      key={row.id}
                      className="hover:bg-blue-50/30 transition-colors align-middle"
                    >
                      {/* 1. Driver assigned */}
                      <td className="border-r border-slate-300 px-1.5 py-1 text-center">
                        <input
                          type="text"
                          value={row.driverAssigned}
                          onChange={(e) =>
                            updateRowField(row.id, "driverAssigned", e.target.value)
                          }
                          className="w-full text-center bg-transparent font-medium text-slate-900 focus:outline-none focus:bg-white focus:ring-1 focus:ring-blue-400 rounded px-1 py-0.5"
                          placeholder="Driver Name"
                        />
                        {row.routeSummary && (
                          <div className="text-[9px] text-slate-400 font-medium truncate">
                            {row.routeSummary}
                          </div>
                        )}
                      </td>

                      {/* 2. Trip Date */}
                      <td className="border-r border-slate-300 px-1 py-1 text-center">
                        <input
                          type="text"
                          value={row.tripDate}
                          onChange={(e) => updateRowField(row.id, "tripDate", e.target.value)}
                          className="w-full text-center font-bold bg-transparent text-slate-900 focus:outline-none focus:bg-white focus:ring-1 focus:ring-blue-400 rounded px-1 py-0.5"
                          placeholder="MM/DD/YYYY"
                        />
                      </td>

                      {/* 3. Status */}
                      <td className="border-r border-slate-300 px-1.5 py-1 text-center bg-slate-50/40">
                        <select
                          value={row.status}
                          onChange={(e) =>
                            updateRowField(
                              row.id,
                              "status",
                              e.target.value as DailyReportStatus
                            )
                          }
                          className={`w-full rounded-full border px-1.5 py-1 text-[10px] font-bold text-center cursor-pointer focus:outline-none ${statusPillClasses(
                            row.status
                          )}`}
                        >
                          <option value="COMPLETED">COMPLETED</option>
                          <option value="IN PROGRESS">IN PROGRESS</option>
                          <option value="UPCOMING">UPCOMING</option>
                          <option value="CANCELLED">CANCELLED</option>
                        </select>
                      </td>

                      {/* 4. Block ID */}
                      <td className="border-r border-slate-300 px-1.5 py-1 text-center font-mono text-[10.5px]">
                        <input
                          type="text"
                          value={row.blockId}
                          onChange={(e) => updateRowField(row.id, "blockId", e.target.value)}
                          className="w-full text-center bg-transparent font-semibold text-slate-800 focus:outline-none focus:bg-white focus:ring-1 focus:ring-blue-400 rounded px-0.5 py-0.5"
                          placeholder="B-..."
                        />
                      </td>

                      {/* 5. Trip ID */}
                      <td className="border-r border-slate-300 px-1.5 py-1 text-center font-mono text-[10.5px]">
                        <input
                          type="text"
                          value={row.tripId}
                          onChange={(e) => updateRowField(row.id, "tripId", e.target.value)}
                          className="w-full text-center bg-transparent text-slate-800 focus:outline-none focus:bg-white focus:ring-1 focus:ring-blue-400 rounded px-0.5 py-0.5"
                          placeholder="T-..."
                        />
                      </td>

                      {/* 6. Loads' ID (multiline) */}
                      <td className="border-r border-slate-300 px-1.5 py-1 text-center font-mono text-[10px]">
                        <textarea
                          value={row.loadsId}
                          rows={Math.min(
                            6,
                            Math.max(2, row.loadsId ? row.loadsId.split(/\r?\n/).length : 2)
                          )}
                          onChange={(e) => updateRowField(row.id, "loadsId", e.target.value)}
                          className="w-full text-center bg-transparent text-slate-800 leading-[1.25] resize-none focus:outline-none focus:bg-white focus:ring-1 focus:ring-blue-400 rounded px-0.5 py-0.5"
                          placeholder="Loads..."
                        />
                      </td>

                      {/* 7. solo */}
                      <td className="border-r border-slate-300 px-1 py-1 text-center">
                        <select
                          value={row.solo}
                          onChange={(e) =>
                            updateRowField(row.id, "solo", e.target.value as DailyReportSolo)
                          }
                          className={`w-full rounded-full border px-1 py-1 text-[10px] font-bold text-center cursor-pointer focus:outline-none ${soloPillClasses(
                            row.solo
                          )}`}
                        >
                          <option value="">--</option>
                          <option value="Solo1">Solo1</option>
                          <option value="Solo2">Solo2</option>
                          <option value="Team">Team</option>
                        </select>
                      </td>

                      {/* 8. Truck (Manual selection + remembered Amazon Tractor mapping) */}
                      <td className="border-r border-slate-300 px-1 py-1 text-center">
                        <div className="space-y-0.5">
                          <input
                            type="text"
                            list="truck-presets-list"
                            value={row.truck}
                            onChange={(e) => updateRowField(row.id, "truck", e.target.value)}
                            onBlur={(e) => {
                              if (row.amazonTractorId && e.target.value.trim()) {
                                handleApplyTractorMapToAll(
                                  row.amazonTractorId,
                                  e.target.value.trim()
                                );
                              }
                            }}
                            placeholder="Select/Type"
                            className={`w-full rounded-full border px-2 py-1 text-[10.5px] font-bold text-center focus:outline-none focus:ring-1 focus:ring-blue-500 ${
                              row.truck.trim()
                                ? "bg-[#d9e1f2] text-slate-900 border-[#a4b8de]"
                                : "bg-amber-50/70 text-slate-700 border-amber-300"
                            }`}
                          />
                          {row.amazonTractorId && !row.truck.trim() && (
                            <div
                              className="text-[9px] text-slate-400 font-mono truncate"
                              title={`Amazon Relay Tractor Vehicle ID: ${row.amazonTractorId}. Enter fleet unit once to remember this tractor automatically.`}
                            >
                              AMZ:{row.amazonTractorId}
                            </div>
                          )}
                        </div>
                      </td>

                      {/* 9. Pre Trip */}
                      <td className="border-r border-slate-300 px-1 py-1 text-center">
                        <select
                          value={row.preTrip}
                          onChange={(e) =>
                            updateRowField(
                              row.id,
                              "preTrip",
                              e.target.value as PrePostTripValue
                            )
                          }
                          className={`w-full rounded-full border px-1 py-1 text-[10px] font-bold text-center cursor-pointer focus:outline-none ${prePostPillClasses(
                            row.preTrip
                          )}`}
                        >
                          <option value="">--</option>
                          <option value="Yes">Yes</option>
                          <option value="No">No</option>
                        </select>
                      </td>

                      {/* 10. Post Trip */}
                      <td className="border-r border-slate-300 px-1 py-1 text-center">
                        <select
                          value={row.postTrip}
                          onChange={(e) =>
                            updateRowField(
                              row.id,
                              "postTrip",
                              e.target.value as PrePostTripValue
                            )
                          }
                          className={`w-full rounded-full border px-1 py-1 text-[10px] font-bold text-center cursor-pointer focus:outline-none ${prePostPillClasses(
                            row.postTrip
                          )}`}
                        >
                          <option value="">--</option>
                          <option value="Yes">Yes</option>
                          <option value="No">No</option>
                        </select>
                      </td>

                      {/* 11. Stop 1 sch arrival */}
                      <td className="border-r border-slate-300 px-1 py-1 text-center">
                        <input
                          type="text"
                          value={row.stop1SchArrival}
                          onChange={(e) =>
                            updateRowField(row.id, "stop1SchArrival", e.target.value)
                          }
                          className="w-full text-center font-bold bg-transparent text-slate-900 focus:outline-none focus:bg-white focus:ring-1 focus:ring-blue-400 rounded px-0.5 py-0.5"
                          placeholder="--:--"
                        />
                      </td>

                      {/* 12. Actual check in with */}
                      <td className="border-r border-slate-300 px-1 py-1 text-center">
                        <input
                          type="text"
                          value={row.actualCheckInWith}
                          onChange={(e) =>
                            updateRowField(row.id, "actualCheckInWith", e.target.value)
                          }
                          className="w-full text-center bg-transparent text-slate-800 focus:outline-none focus:bg-white focus:ring-1 focus:ring-blue-400 rounded px-0.5 py-0.5"
                          placeholder="--:--"
                        />
                      </td>

                      {/* 13. Sch final arrival to the HY */}
                      <td className="border-r border-slate-300 px-1 py-1 text-center">
                        <input
                          type="text"
                          value={row.schFinalArrivalHy}
                          onChange={(e) =>
                            updateRowField(row.id, "schFinalArrivalHy", e.target.value)
                          }
                          className="w-full text-center bg-transparent text-slate-800 focus:outline-none focus:bg-white focus:ring-1 focus:ring-blue-400 rounded px-0.5 py-0.5"
                          placeholder="--:--"
                        />
                      </td>

                      {/* 14. Final arrival at the HY */}
                      <td className="border-r border-slate-300 px-1 py-1 text-center">
                        <input
                          type="text"
                          value={row.finalArrivalHy}
                          onChange={(e) =>
                            updateRowField(row.id, "finalArrivalHy", e.target.value)
                          }
                          className="w-full text-center bg-transparent text-slate-800 focus:outline-none focus:bg-white focus:ring-1 focus:ring-blue-400 rounded px-0.5 py-0.5"
                          placeholder="--:--"
                        />
                      </td>

                      {/* 15. Fuel % at the end of the */}
                      <td className="border-r border-slate-300 px-1 py-1 text-center">
                        <input
                          type="text"
                          value={row.fuelPercentEnd}
                          onChange={(e) =>
                            updateRowField(row.id, "fuelPercentEnd", e.target.value)
                          }
                          onBlur={(e) => {
                            const v = e.target.value.trim();
                            if (v && /^\d+(\.\d+)?$/.test(v)) {
                              updateRowField(row.id, "fuelPercentEnd", `${v}%`);
                            }
                          }}
                          className={`w-full text-center rounded px-1 py-1 focus:outline-none focus:ring-1 focus:ring-blue-500 ${
                            row.fuelPercentEnd.trim()
                              ? "bg-transparent font-semibold text-slate-900"
                              : "bg-amber-50/70 text-slate-600"
                          }`}
                          placeholder="e.g. 86%"
                        />
                      </td>

                      {/* 16. Comments */}
                      <td className="border-r border-slate-300 px-1.5 py-1 text-center">
                        <textarea
                          value={row.comments}
                          rows={2}
                          onChange={(e) => updateRowField(row.id, "comments", e.target.value)}
                          placeholder="Enter delay / ROC / shortage / no issues reported..."
                          className="w-full text-center bg-transparent text-slate-800 text-[10.5px] leading-snug resize-y focus:outline-none focus:bg-white focus:ring-1 focus:ring-blue-400 rounded px-1 py-0.5"
                        />
                      </td>

                      {/* Row Delete */}
                      <td className="px-1 py-1 text-center">
                        <button
                          type="button"
                          onClick={() => handleDeleteRow(row.id)}
                          className="p-1 rounded text-slate-400 hover:text-red-600 hover:bg-red-50 transition-colors"
                          title="Remove row"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}
      </main>
    </div>
  );
}
