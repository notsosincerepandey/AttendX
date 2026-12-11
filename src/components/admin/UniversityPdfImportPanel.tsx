"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  FileText,
  Upload,
  Sparkles,
  CheckCircle2,
  AlertTriangle,
  XCircle,
  Info,
  Loader2,
  RefreshCw,
  Trash2,
  Plus,
  Eye,
  ShieldCheck,
  Layers,
  Filter,
  ArrowRight,
  CheckSquare,
  Square,
} from "lucide-react";
import {
  AttendanceCategory,
  ExtractedPdfSlot,
  ExtractedPdfTimetable,
  NormalizedBoundingBox,
  PdfImportBatchRecord,
  PdfValidationIssue,
  UniversityPdfImportPreview,
} from "@/types";
import { VALID_ACADEMIC_YEARS, VALID_BRANCHES, normalizeAcademicYear } from "@/lib/studentImportTypes";
import { getBranchFullName, normalizeSection } from "@/data/extractedTimetables";
import { getSessionToken } from "@/lib/auth";
import {
  MAX_DIRECT_MULTIPART_PDF_BYTES,
  formatPdfLimitLabel,
  getMaxTimetablePdfBytes,
  hasPdfMagicHeaderBytes,
  isValidPdfFileMetadata,
} from "@/lib/pdfUploadConfig";
import PdfPagePreviewCanvas from "@/components/admin/PdfPagePreviewCanvas";

interface LiveProgressState {
  stage: string;
  totalPages: number;
  pagesProcessed: number;
  timetablesDetected: number;
  entriesExtracted: number;
  pagesRequiringManualReview: number;
  message: string;
}

interface UniversityPdfImportPanelProps {
  onPublishSuccess?: (batch: PdfImportBatchRecord) => void;
  externalPreview?: UniversityPdfImportPreview | null;
  onResetExternal?: () => void;
}

const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const BATCH_OPTIONS = ["ALL", "P1", "P2", "P3", "P4"];
const SEMESTER_OPTIONS = [
  "Semester I",
  "Semester II",
  "Semester III",
  "Semester IV",
  "Semester V",
  "Semester VI",
  "Semester VII",
  "Semester VIII",
];

export default function UniversityPdfImportPanel({
  onPublishSuccess,
  externalPreview,
  onResetExternal,
}: UniversityPdfImportPanelProps) {
  const [pdfFile, setPdfFile] = useState<File | null>(null);
  const [defaultSession, setDefaultSession] = useState("2026-27");
  const [stage, setStage] = useState<"upload" | "processing" | "review" | "published">("upload");
  const [progress, setProgress] = useState<LiveProgressState | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [preview, setPreview] = useState<UniversityPdfImportPreview | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [activeTimetableId, setActiveTimetableId] = useState<string | null>(null);
  const [reviewSubTab, setReviewSubTab] = useState<"editor" | "issues" | "summary">("editor");

  // Filters
  const [filterYear, setFilterYear] = useState("ALL");
  const [filterSemester, setFilterSemester] = useState("ALL");
  const [filterBranch, setFilterBranch] = useState("ALL");
  const [filterSection, setFilterSection] = useState("ALL");
  const [filterBatch, setFilterBatch] = useState("ALL");
  const [filterDay, setFilterDay] = useState("ALL");
  const [onlyReviewItems, setOnlyReviewItems] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [issueSeverityFilter, setIssueSeverityFilter] = useState<"all" | "error" | "warning" | "info">("all");

  // Side-by-side PDF canvas preview state
  const [previewPageNumber, setPreviewPageNumber] = useState<number>(1);
  const [highlightBox, setHighlightBox] = useState<NormalizedBoundingBox | null>(null);
  const [highlightLabel, setHighlightLabel] = useState<string | undefined>(undefined);

  // Confirm & Publish state
  const [revalidating, setRevalidating] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [confirmPublish, setConfirmPublish] = useState(false);
  const [publishedBatch, setPublishedBatch] = useState<PdfImportBatchRecord | null>(null);

  // Direct Storage upload limit, progress, retry & cancellation state
  const [maxUploadBytes, setMaxUploadBytes] = useState<number>(() => getMaxTimetablePdfBytes());
  const [uploadProgress, setUploadProgress] = useState<{
    loadedBytes: number;
    totalBytes: number;
    percent: number;
  } | null>(null);
  const [canRetryUpload, setCanRetryUpload] = useState(false);

  const uploadInFlightRef = useRef(false);
  const publishingInFlightRef = useRef(false);
  const activeXhrRef = useRef<XMLHttpRequest | null>(null);
  const activeAbortCtrlRef = useRef<AbortController | null>(null);
  const userCancelledRef = useRef(false);
  const pendingUploadRef = useRef<{ storagePath: string; uploadTicket: string } | null>(null);

  const configuredLimitLabel = useMemo(
    () => formatPdfLimitLabel(maxUploadBytes),
    [maxUploadBytes]
  );

  useEffect(() => {
    let active = true;
    const token = getSessionToken();
    if (!token) return;

    fetch("/api/admin/timetable/upload-pdf/init", {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!active || !data?.success) return;
        const serverLimit = data.directStorageEnabled
          ? Number(data.maxStorageBytes)
          : Number(data.maxDirectBytes || MAX_DIRECT_MULTIPART_PDF_BYTES);
        if (Number.isFinite(serverLimit) && serverLimit > 0) {
          setMaxUploadBytes(serverLimit);
        }
      })
      .catch(() => undefined);

    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!externalPreview) return;
    setPreview(externalPreview);
    const errorIds = new Set(
      externalPreview.issues.filter((i) => i.severity === "error" && i.timetableId).map((i) => i.timetableId!)
    );
    const initialSelected = new Set(
      externalPreview.timetables
        .filter(
          (tt) =>
            tt.layoutType !== "scanned" &&
            tt.layoutType !== "unrecognized" &&
            tt.slots.length > 0 &&
            !tt.isOutdatedSession &&
            !tt.ambiguousScope &&
            !tt.sourceSheetHidden &&
            !errorIds.has(tt.id)
        )
        .map((tt) => tt.id)
    );
    setSelectedIds(initialSelected);
    const firstValid =
      externalPreview.timetables.find((t) => initialSelected.has(t.id)) ||
      externalPreview.timetables[0];
    if (firstValid) {
      setActiveTimetableId(firstValid.id);
      setPreviewPageNumber(firstValid.pageNumber);
    }
    setConfirmPublish(false);
    setPublishedBatch(null);
    setErrorMsg(null);
    setStage("review");
  }, [externalPreview]);

  const cleanupPendingStorageUpload = async (
    pending: { storagePath: string; uploadTicket: string } | null,
    token: string | null
  ) => {
    if (!pending || !token) return;
    await fetch("/api/admin/timetable/upload-pdf/init", {
      method: "DELETE",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(pending),
    }).catch(() => undefined);
  };

  const uploadToSignedUrlWithProgress = (
    signedUrl: string,
    file: File,
    onProgress: (loadedBytes: number, totalBytes: number) => void
  ): Promise<void> => {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      activeXhrRef.current = xhr;

      const formData = new FormData();
      formData.append("cacheControl", "3600");
      formData.append("", file);

      xhr.upload.onprogress = (evt) => {
        if (evt.lengthComputable && evt.total > 0) {
          onProgress(evt.loaded, evt.total);
        }
      };

      xhr.onload = () => {
        activeXhrRef.current = null;
        if (xhr.status >= 200 && xhr.status < 300) {
          onProgress(file.size, file.size);
          resolve();
          return;
        }
        let message = `Direct storage upload failed with status ${xhr.status}`;
        try {
          const parsed = JSON.parse(xhr.responseText || "{}");
          if (parsed?.message || parsed?.error) {
            message = parsed.message || parsed.error;
          }
        } catch {
          // Keep status message fallback
        }
        reject(new Error(message));
      };

      xhr.onerror = () => {
        activeXhrRef.current = null;
        reject(new Error("Network error while uploading PDF to storage. You can retry without reselecting."));
      };

      xhr.onabort = () => {
        activeXhrRef.current = null;
        reject(new Error("Upload cancelled."));
      };

      xhr.open("PUT", signedUrl, true);
      xhr.setRequestHeader("x-upsert", "false");
      xhr.send(formData);
    });
  };

  const handleSelectFile = async (selected: File | null) => {
    if (uploadInFlightRef.current || stage === "processing") return;
    setErrorMsg(null);
    setCanRetryUpload(false);
    setUploadProgress(null);

    if (!selected) {
      setPdfFile(null);
      return;
    }
    if (!isValidPdfFileMetadata(selected.name, selected.type)) {
      setErrorMsg("Please select a valid PDF (.pdf) university timetable file.");
      return;
    }
    if (selected.size === 0) {
      setErrorMsg("The selected PDF file is empty.");
      return;
    }
    if (selected.size > maxUploadBytes) {
      setErrorMsg(`Selected PDF exceeds the ${configuredLimitLabel} upload limit.`);
      return;
    }

    try {
      const headerSlice = await selected.slice(0, 5).arrayBuffer();
      if (!hasPdfMagicHeaderBytes(new Uint8Array(headerSlice))) {
        setErrorMsg("Invalid PDF file: file header does not start with %PDF-.");
        return;
      }
    } catch {
      setErrorMsg("Unable to read selected PDF header. Please try selecting the file again.");
      return;
    }

    setPdfFile(selected);
  };

  const handleCancelProcessing = async () => {
    userCancelledRef.current = true;
    activeXhrRef.current?.abort();
    activeAbortCtrlRef.current?.abort();
    const token = getSessionToken();
    const pending = pendingUploadRef.current;
    pendingUploadRef.current = null;
    await cleanupPendingStorageUpload(pending, token);
  };

  const handleExtractPdf = async () => {
    if (!pdfFile || uploadInFlightRef.current || stage === "processing") return;

    uploadInFlightRef.current = true;
    userCancelledRef.current = false;
    pendingUploadRef.current = null;
    setErrorMsg(null);
    setCanRetryUpload(false);
    setStage("processing");
    setConfirmPublish(false);
    setPublishedBatch(null);
    setHighlightBox(null);
    setUploadProgress({ loadedBytes: 0, totalBytes: pdfFile.size, percent: 0 });
    setProgress({
      stage: "authorizing",
      totalPages: 0,
      pagesProcessed: 0,
      timetablesDetected: 0,
      entriesExtracted: 0,
      pagesRequiringManualReview: 0,
      message: "Authorizing secure administrator upload session...",
    });

    const token = getSessionToken();
    const abortCtrl = new AbortController();
    activeAbortCtrlRef.current = abortCtrl;

    try {
      if (!token) {
        throw new Error("Administrator session missing. Please sign in again.");
      }

      // 1. Initialize direct upload via tiny JSON control call
      const initRes = await fetch("/api/admin/timetable/upload-pdf/init", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          fileName: pdfFile.name,
          fileSizeBytes: pdfFile.size,
          contentType: pdfFile.type || "application/pdf",
        }),
        signal: abortCtrl.signal,
      });

      const initData = await initRes.json().catch(() => ({}));
      if (!initRes.ok || !initData.success) {
        throw new Error(initData.error || `Failed to authorize PDF upload (${initRes.status}).`);
      }

      let res: Response;

      if (initData.mode === "signed-storage" && initData.signedUrl) {
        const pending = {
          storagePath: String(initData.path),
          uploadTicket: String(initData.uploadTicket),
        };
        pendingUploadRef.current = pending;

        setProgress((prev) => ({
          ...(prev || {
            totalPages: 0,
            pagesProcessed: 0,
            timetablesDetected: 0,
            entriesExtracted: 0,
            pagesRequiringManualReview: 0,
          }),
          stage: "uploading",
          message: `Uploading ${(pdfFile.size / (1024 * 1024)).toFixed(2)} MB PDF directly to encrypted private storage...`,
        }));

        try {
          await uploadToSignedUrlWithProgress(
            initData.signedUrl,
            pdfFile,
            (loadedBytes, totalBytes) => {
              const percent = totalBytes > 0 ? Math.min(100, Math.round((loadedBytes / totalBytes) * 100)) : 0;
              setUploadProgress({ loadedBytes, totalBytes, percent });
            }
          );
        } catch (uploadErr) {
          // Immediately clean up aborted/partial upload target
          pendingUploadRef.current = null;
          await cleanupPendingStorageUpload(pending, token);
          throw uploadErr;
        }

        if (userCancelledRef.current) {
          pendingUploadRef.current = null;
          await cleanupPendingStorageUpload(pending, token);
          throw new Error("Upload cancelled.");
        }

        setUploadProgress({ loadedBytes: pdfFile.size, totalBytes: pdfFile.size, percent: 100 });
        setProgress((prev) => ({
          ...(prev || {
            totalPages: 0,
            pagesProcessed: 0,
            timetablesDetected: 0,
            entriesExtracted: 0,
            pagesRequiringManualReview: 0,
          }),
          stage: "analyzing",
          message: "Upload complete. Running visual grid extractor on stored PDF...",
        }));

        // 2. Trigger server processing using lightweight storage reference (no PDF body sent)
        res = await fetch("/api/admin/timetable/upload-pdf?stream=true", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            storagePath: pending.storagePath,
            uploadTicket: pending.uploadTicket,
            fileName: pdfFile.name,
            session: defaultSession,
          }),
          signal: abortCtrl.signal,
        });

        pendingUploadRef.current = null;
      } else {
        // Non-production offline fallback for <= 4 MB files when Supabase Storage isn't configured
        setProgress((prev) => ({
          ...(prev || {
            totalPages: 0,
            pagesProcessed: 0,
            timetablesDetected: 0,
            entriesExtracted: 0,
            pagesRequiringManualReview: 0,
          }),
          stage: "uploading",
          message: "Uploading university PDF and initializing visual grid extractor...",
        }));

        const formData = new FormData();
        formData.append("file", pdfFile);
        formData.append("session", defaultSession);

        res = await fetch("/api/admin/timetable/upload-pdf?stream=true", {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
          body: formData,
          signal: abortCtrl.signal,
        });
      }

      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}));
        throw new Error(errJson.error || `PDF processing failed with status ${res.status}`);
      }

      const contentType = res.headers.get("content-type") || "";
      let extractedPreview: UniversityPdfImportPreview | null = null;

      if (contentType.includes("application/x-ndjson") && res.body) {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() || "";

          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            const evt = JSON.parse(trimmed);
            if (evt.type === "progress" && evt.progress) {
              setProgress(evt.progress);
            } else if (evt.type === "complete" && evt.preview) {
              extractedPreview = evt.preview;
            } else if (evt.type === "error") {
              throw new Error(evt.error || "PDF extraction failed.");
            }
          }
        }
      } else {
        const data = await res.json();
        if (!data.success || !data.preview) {
          throw new Error(data.error || "Failed to parse university PDF.");
        }
        extractedPreview = data.preview;
      }

      if (!extractedPreview) {
        throw new Error("PDF stream completed without returning extracted timetable preview.");
      }

      setPreview(extractedPreview);
      const errIds = new Set(
        extractedPreview.issues.filter((i) => i.severity === "error" && i.timetableId).map((i) => i.timetableId!)
      );
      const initialSelected = new Set(
        extractedPreview.timetables
          .filter(
            (tt) =>
              tt.layoutType !== "scanned" &&
              tt.slots.length > 0 &&
              !tt.isOutdatedSession &&
              !tt.ambiguousScope &&
              !errIds.has(tt.id)
          )
          .map((tt) => tt.id)
      );
      setSelectedIds(initialSelected);
      const firstTt = extractedPreview.timetables[0];
      if (firstTt) {
        setActiveTimetableId(firstTt.id);
        setPreviewPageNumber(firstTt.pageNumber);
      }
      setStage("review");
    } catch (err: any) {
      if (pendingUploadRef.current) {
        const orphaned = pendingUploadRef.current;
        pendingUploadRef.current = null;
        await cleanupPendingStorageUpload(orphaned, token);
      }
      const message = userCancelledRef.current
        ? "Upload cancelled. Your selected PDF is still attached — click Retry when ready."
        : err?.message || "Failed to process university timetable PDF.";
      setErrorMsg(message);
      setCanRetryUpload(Boolean(pdfFile));
      setStage("upload");
    } finally {
      uploadInFlightRef.current = false;
      activeXhrRef.current = null;
      activeAbortCtrlRef.current = null;
    }
  };

  const runServerRevalidation = async (updatedTimetables: ExtractedPdfTimetable[]) => {
    if (!preview) return;
    setRevalidating(true);
    try {
      const token = getSessionToken();
      const res = await fetch("/api/admin/timetable/publish-pdf", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          action: "revalidate",
          timetables: updatedTimetables,
        }),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        setPreview((prev) =>
          prev
            ? {
                ...prev,
                timetables: data.timetables,
                issues: data.issues,
                summary: data.summary,
              }
            : prev
        );
      }
    } catch {
      // Keep local edits even if background revalidation hiccups
    } finally {
      setRevalidating(false);
    }
  };

  const updateTimetableScopeField = (
    ttId: string,
    patch: Partial<ExtractedPdfTimetable>,
    revalidate = true
  ) => {
    if (!preview) return;
    const next = preview.timetables.map((tt) => {
      if (tt.id !== ttId) return tt;
      const merged = { ...tt, ...patch };
      if (patch.branchCode) {
        merged.branch = getBranchFullName(patch.branchCode);
      }
      if (patch.section) {
        merged.section = normalizeSection(patch.section);
      }
      if (patch.academicYear) {
        merged.academicYear = normalizeAcademicYear(patch.academicYear);
      }
      return merged;
    });
    setPreview({ ...preview, timetables: next });
    if (revalidate) {
      void runServerRevalidation(next);
    }
  };

  const updateSlotField = (
    ttId: string,
    slotId: string,
    patch: Partial<ExtractedPdfSlot>,
    revalidateNow = false
  ) => {
    if (!preview) return;
    const next = preview.timetables.map((tt) => {
      if (tt.id !== ttId) return tt;
      return {
        ...tt,
        slots: tt.slots.map((s) => (s.id === slotId ? { ...s, ...patch } : s)),
      };
    });
    setPreview({ ...preview, timetables: next });
    if (
      revalidateNow ||
      patch.day !== undefined ||
      patch.period !== undefined ||
      patch.batch !== undefined
    ) {
      void runServerRevalidation(next);
    }
  };

  const deleteSlot = (ttId: string, slotId: string) => {
    if (!preview) return;
    const next = preview.timetables.map((tt) => {
      if (tt.id !== ttId) return tt;
      return {
        ...tt,
        slots: tt.slots.filter((s) => s.id !== slotId),
      };
    });
    setPreview({ ...preview, timetables: next });
    void runServerRevalidation(next);
  };

  const addManualSlot = (ttId: string) => {
    if (!preview) return;
    const target = preview.timetables.find((t) => t.id === ttId);
    if (!target) return;
    const newSlot: ExtractedPdfSlot = {
      id: `manual-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      day: "Monday",
      period: 1,
      startTime: "09:30",
      endTime: "10:20",
      subjectCode: target.subjects[0]?.code || "SUB-101",
      subjectName: target.subjects[0]?.name || "Subject",
      faculty: Object.values(target.facultyLegend)[0] || "TBA",
      room: target.room || "Room TBA",
      category: "Theory",
      batch: "ALL",
      sourcePage: target.pageNumber,
      confidence: "high",
      needsReview: false,
    };
    const next = preview.timetables.map((tt) =>
      tt.id === ttId ? { ...tt, slots: [...tt.slots, newSlot] } : tt
    );
    setPreview({ ...preview, timetables: next });
    void runServerRevalidation(next);
  };

  // Distinct filter options derived from preview
  const filterOptions = useMemo(() => {
    if (!preview) {
      return { years: [], semesters: [], branches: [], sections: [] };
    }
    const years = Array.from(new Set(preview.timetables.map((t) => t.academicYear || "Unassigned"))).sort();
    const semesters = Array.from(new Set(preview.timetables.map((t) => t.semester || "Unassigned"))).sort();
    const branches = Array.from(new Set(preview.timetables.map((t) => t.branchCode || "UNKNOWN"))).sort();
    const sections = Array.from(new Set(preview.timetables.map((t) => t.section || "UNKNOWN"))).sort();
    return { years, semesters, branches, sections };
  }, [preview]);

  const filteredTimetables = useMemo(() => {
    if (!preview) return [];
    const q = searchQuery.trim().toLowerCase();
    return preview.timetables.filter((tt) => {
      if (filterYear !== "ALL" && tt.academicYear !== filterYear) return false;
      if (filterSemester !== "ALL" && tt.semester !== filterSemester) return false;
      if (filterBranch !== "ALL" && tt.branchCode !== filterBranch) return false;
      if (filterSection !== "ALL" && tt.section !== filterSection) return false;
      if (filterBatch !== "ALL" && !tt.slots.some((s) => s.batch === filterBatch || (filterBatch === "ALL"))) {
        return false;
      }
      if (onlyReviewItems) {
        const hasIssue = preview.issues.some((i) => i.timetableId === tt.id && i.severity !== "info");
        if (!tt.requiresManualReview && !hasIssue) return false;
      }
      if (q) {
        const hay = `${tt.branchCode} ${tt.branch} ${tt.section} ${tt.room} ${tt.academicYear} ${tt.semester} ${tt.slots
          .map((s) => `${s.subjectCode} ${s.subjectName} ${s.faculty} ${s.room}`)
          .join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [preview, filterYear, filterSemester, filterBranch, filterSection, filterBatch, onlyReviewItems, searchQuery]);

  const activeTimetable = useMemo(() => {
    if (!preview) return null;
    return (
      filteredTimetables.find((t) => t.id === activeTimetableId) ||
      preview.timetables.find((t) => t.id === activeTimetableId) ||
      filteredTimetables[0] ||
      null
    );
  }, [preview, filteredTimetables, activeTimetableId]);

  const activeFilteredSlots = useMemo(() => {
    if (!activeTimetable) return [];
    const q = searchQuery.trim().toLowerCase();
    return activeTimetable.slots.filter((slot) => {
      if (filterBatch !== "ALL" && slot.batch !== filterBatch) return false;
      if (filterDay !== "ALL" && slot.day !== filterDay) return false;
      if (onlyReviewItems) {
        const hasSlotIssue = preview?.issues.some((i) => i.slotId === slot.id && i.severity !== "info");
        if (!slot.needsReview && !hasSlotIssue) return false;
      }
      if (q) {
        const hay = `${slot.subjectCode} ${slot.subjectName} ${slot.faculty} ${slot.room} ${slot.day}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [activeTimetable, filterBatch, filterDay, onlyReviewItems, searchQuery, preview]);

  const selectedTimetables = useMemo(() => {
    if (!preview) return [];
    return preview.timetables.filter((t) => selectedIds.has(t.id));
  }, [preview, selectedIds]);

  // Issues affecting currently SELECTED scopes (determines blocking)
  const selectedBlockingErrors = useMemo(() => {
    if (!preview) return [];
    const selectedSet = selectedIds;
    return preview.issues.filter(
      (i) => i.severity === "error" && (!i.timetableId || selectedSet.has(i.timetableId))
    );
  }, [preview, selectedIds]);

  const visibleIssues = useMemo(() => {
    if (!preview) return [];
    return preview.issues.filter((i) => {
      if (issueSeverityFilter !== "all" && i.severity !== issueSeverityFilter) return false;
      if (filterBranch !== "ALL" || filterYear !== "ALL" || filterSemester !== "ALL" || filterSection !== "ALL") {
        const tt = preview.timetables.find((t) => t.id === i.timetableId);
        if (tt) {
          if (filterYear !== "ALL" && tt.academicYear !== filterYear) return false;
          if (filterSemester !== "ALL" && tt.semester !== filterSemester) return false;
          if (filterBranch !== "ALL" && tt.branchCode !== filterBranch) return false;
          if (filterSection !== "ALL" && tt.section !== filterSection) return false;
        }
      }
      return true;
    });
  }, [preview, issueSeverityFilter, filterYear, filterSemester, filterBranch, filterSection]);

  // Hierarchical tree grouping for selected scopes
  const hierarchicalTree = useMemo(() => {
    const map = new Map<
      string,
      Map<
        string,
        Map<
          string,
          {
            branchName: string;
            sections: ExtractedPdfTimetable[];
          }
        >
      >
    >();

    for (const tt of selectedTimetables) {
      const yr = tt.academicYear || "Unassigned Year";
      const sem = tt.semester || "Unassigned Sem";
      const br = tt.branchCode || "UNKNOWN";
      if (!map.has(yr)) map.set(yr, new Map());
      const semMap = map.get(yr)!;
      if (!semMap.has(sem)) semMap.set(sem, new Map());
      const brMap = semMap.get(sem)!;
      if (!brMap.has(br)) brMap.set(br, { branchName: tt.branch || getBranchFullName(br), sections: [] });
      brMap.get(br)!.sections.push(tt);
    }

    return map;
  }, [selectedTimetables]);

  const toggleSelectAllFiltered = () => {
    const next = new Set(selectedIds);
    const allFilteredSelected = filteredTimetables.every((t) => next.has(t.id));
    for (const t of filteredTimetables) {
      if (allFilteredSelected) next.delete(t.id);
      else next.add(t.id);
    }
    setSelectedIds(next);
  };

  const handlePublishSelected = async () => {
    if (
      !preview ||
      !confirmPublish ||
      selectedTimetables.length === 0 ||
      publishingInFlightRef.current ||
      publishing
    ) {
      return;
    }
    publishingInFlightRef.current = true;
    setErrorMsg(null);
    setPublishing(true);

    try {
      const token = getSessionToken();
      const res = await fetch("/api/admin/timetable/publish-pdf", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          fileName: preview.fileName,
          totalPages: preview.totalPages,
          timetables: preview.timetables,
          selectedTimetableIds: Array.from(selectedIds),
          confirmed: true,
          versionLabelPrefix: preview.sourceType === "xlsx" ? "xlsx" : "pdf",
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        if (data.validationIssues && data.summary) {
          setPreview((prev) =>
            prev
              ? { ...prev, issues: data.validationIssues, summary: data.summary }
              : prev
          );
        }
        throw new Error(data.error || "Safe publication failed.");
      }

      setPublishedBatch(data.batch);
      setStage("published");
      onPublishSuccess?.(data.batch);
    } catch (err: any) {
      setErrorMsg(err?.message || "Failed to publish selected timetables.");
    } finally {
      publishingInFlightRef.current = false;
      setPublishing(false);
    }
  };

  return (
    <div className="space-y-5">
      {/* STAGE 1: UPLOAD */}
      {stage === "upload" && (
        <div className="space-y-4">
          <div className="p-4 rounded-2xl bg-indigo-50/70 dark:bg-indigo-950/30 border border-indigo-200 dark:border-indigo-900/50 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-start gap-3">
              <Sparkles className="w-5 h-5 text-indigo-600 dark:text-indigo-400 shrink-0 mt-0.5" />
              <div>
                <h4 className="text-sm font-bold text-zinc-900 dark:text-white">
                  University-Wide Multi-Page PDF Extractor
                </h4>
                <p className="text-xs text-zinc-600 dark:text-zinc-400 mt-0.5">
                  Upload an entire university timetable PDF covering multiple years, semesters, departments,
                  sections, faculty legends, multi-period labs, and practical batches. Nothing is saved to
                  production until you review, resolve conflicts, and confirm publication.
                </p>
              </div>
            </div>
            <div className="shrink-0">
              <label className="block text-[10px] font-bold uppercase tracking-wider text-zinc-500 mb-1">
                Default Session
              </label>
              <input
                type="text"
                value={defaultSession}
                onChange={(e) => setDefaultSession(e.target.value)}
                className="w-28 px-2.5 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-xs font-bold"
              />
            </div>
          </div>

          <div
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              if (uploadInFlightRef.current) return;
              const dropped = e.dataTransfer.files?.[0] || null;
              void handleSelectFile(dropped);
            }}
            className="border-2 border-dashed border-indigo-300 dark:border-indigo-800 hover:border-indigo-500 transition-colors rounded-3xl p-8 text-center bg-zinc-50/60 dark:bg-zinc-950/40"
          >
            <FileText className="w-10 h-10 text-indigo-600 dark:text-indigo-400 mx-auto mb-3" />
            <p className="text-sm font-bold text-zinc-900 dark:text-white">
              {pdfFile ? pdfFile.name : "Drop University Timetable PDF here, or browse"}
            </p>
            <p className="text-xs text-zinc-500 mt-1">
              {pdfFile
                ? `${(pdfFile.size / (1024 * 1024)).toFixed(2)} MB PDF ready for direct upload & visual grid analysis (max ${configuredLimitLabel})`
                : `Supports multi-page visual grids, colored/merged cells, transposed layouts & tables (up to ${configuredLimitLabel} via direct encrypted upload)`}
            </p>

            <div className="mt-4 flex flex-wrap items-center justify-center gap-3">
              <label className="px-4 py-2 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 text-xs font-bold text-zinc-800 dark:text-zinc-200 cursor-pointer hover:bg-zinc-100 dark:hover:bg-zinc-800">
                Browse PDF File
                <input
                  type="file"
                  accept=".pdf,application/pdf"
                  className="hidden"
                  onChange={(e) => {
                    void handleSelectFile(e.target.files?.[0] || null);
                  }}
                />
              </label>

              {pdfFile && (
                <button
                  type="button"
                  disabled={uploadInFlightRef.current || publishing}
                  onClick={handleExtractPdf}
                  className="px-5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 disabled:cursor-not-allowed text-white text-xs font-bold flex items-center gap-2 shadow-sm cursor-pointer"
                >
                  {canRetryUpload ? (
                    <RefreshCw className="w-3.5 h-3.5" />
                  ) : (
                    <Upload className="w-3.5 h-3.5" />
                  )}
                  {canRetryUpload ? "Retry Upload & Extract" : "Extract & Analyze University PDF"}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* STAGE 2: DIRECT UPLOAD & STREAMING EXTRACTION PROGRESS */}
      {stage === "processing" && progress && (
        <div className="rounded-3xl border border-indigo-200 dark:border-indigo-900/50 bg-indigo-50/50 dark:bg-indigo-950/20 p-6 space-y-5">
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <div className="flex items-center gap-3">
              <Loader2 className="w-6 h-6 text-indigo-600 animate-spin shrink-0" />
              <div>
                <h4 className="text-sm font-bold text-zinc-900 dark:text-white">
                  {progress.stage === "authorizing"
                    ? "Authorizing Direct PDF Upload..."
                    : progress.stage === "uploading"
                    ? "Uploading University Timetable PDF..."
                    : "Analyzing University Timetable PDF..."}
                </h4>
                <p className="text-xs text-zinc-600 dark:text-zinc-400">{progress.message}</p>
              </div>
            </div>
            <div className="flex items-center gap-2.5">
              <span className="text-xs font-mono font-bold text-indigo-700 dark:text-indigo-300">
                {progress.stage === "uploading" && uploadProgress
                  ? `${uploadProgress.percent}% (${(uploadProgress.loadedBytes / (1024 * 1024)).toFixed(2)} / ${(uploadProgress.totalBytes / (1024 * 1024)).toFixed(2)} MB)`
                  : progress.totalPages > 0
                  ? `${Math.round((progress.pagesProcessed / progress.totalPages) * 100)}%`
                  : progress.stage === "analyzing"
                  ? "Starting extractor..."
                  : "Authorizing"}
              </span>
              <button
                type="button"
                onClick={handleCancelProcessing}
                className="px-2.5 py-1 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-[11px] font-bold text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 cursor-pointer"
              >
                Cancel
              </button>
            </div>
          </div>

          <div className="w-full h-2.5 rounded-full bg-zinc-200 dark:bg-zinc-800 overflow-hidden">
            <div
              className="h-full bg-indigo-600 transition-all duration-300"
              style={{
                width:
                  progress.stage === "uploading" && uploadProgress
                    ? `${Math.max(4, uploadProgress.percent)}%`
                    : progress.totalPages > 0
                    ? `${Math.min(100, Math.round((progress.pagesProcessed / progress.totalPages) * 100))}%`
                    : "15%",
              }}
            />
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="p-3 rounded-2xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800">
              <div className="text-[10px] font-bold uppercase text-zinc-400">Pages Processed</div>
              <div className="text-lg font-extrabold text-zinc-900 dark:text-white">
                {progress.pagesProcessed} / {progress.totalPages || "?"}
              </div>
            </div>
            <div className="p-3 rounded-2xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800">
              <div className="text-[10px] font-bold uppercase text-zinc-400">Grids Detected</div>
              <div className="text-lg font-extrabold text-indigo-600">{progress.timetablesDetected}</div>
            </div>
            <div className="p-3 rounded-2xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800">
              <div className="text-[10px] font-bold uppercase text-zinc-400">Entries Extracted</div>
              <div className="text-lg font-extrabold text-emerald-600">{progress.entriesExtracted}</div>
            </div>
            <div className="p-3 rounded-2xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800">
              <div className="text-[10px] font-bold uppercase text-zinc-400">Manual Review</div>
              <div className="text-lg font-extrabold text-amber-600">
                {progress.pagesRequiringManualReview}
              </div>
            </div>
          </div>
        </div>
      )}

      {errorMsg && (
        <div className="p-3.5 rounded-2xl bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800 flex items-center justify-between gap-3 flex-wrap text-xs font-semibold text-rose-700 dark:text-rose-300">
          <div className="flex items-center gap-2.5 min-w-0">
            <XCircle className="w-4 h-4 shrink-0" />
            <span>{errorMsg}</span>
          </div>
          {canRetryUpload && pdfFile && stage === "upload" && (
            <button
              type="button"
              onClick={handleExtractPdf}
              className="px-3 py-1.5 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-[11px] font-bold flex items-center gap-1.5 shrink-0 cursor-pointer"
            >
              <RefreshCw className="w-3 h-3" />
              Retry Upload
            </button>
          )}
        </div>
      )}

      {/* STAGE 3 - 7: INTERACTIVE PREVIEW, VALIDATION, MANUAL FIX & SAFE PUBLISH */}
      {stage === "review" && preview && (
        <div className="space-y-5">
          {/* Header & Action Strip */}
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 p-4 rounded-2xl bg-zinc-50 dark:bg-zinc-950/60 border border-zinc-200 dark:border-zinc-800">
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-sm font-extrabold text-zinc-900 dark:text-white">
                  {preview.fileName}
                </span>
                <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-indigo-100 text-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300">
                  {preview.summary.totalPagesProcessed} pages •{" "}
                  {preview.summary.totalTimetableGridsDetected} timetables •{" "}
                  {preview.summary.totalBranchesAffected} branches
                </span>
              </div>
              <p className="text-xs text-zinc-500 mt-0.5">
                {selectedIds.size} of {preview.timetables.length} scopes selected for publish •{" "}
                {preview.summary.totalScheduleEntriesExtracted} classes extracted
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => runServerRevalidation(preview.timetables)}
                disabled={revalidating}
                className="px-3 py-1.5 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 text-xs font-bold flex items-center gap-1.5 hover:bg-zinc-100 dark:hover:bg-zinc-800 cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${revalidating ? "animate-spin" : ""}`} />
                Re-Validate Cross-PDF Conflicts
              </button>
              <button
                type="button"
                onClick={() => {
                  setStage("upload");
                  setPreview(null);
                  setConfirmPublish(false);
                  setCanRetryUpload(false);
                  setUploadProgress(null);
                  setErrorMsg(null);
                  onResetExternal?.();
                }}
                className="px-3 py-1.5 rounded-xl bg-zinc-200/70 dark:bg-zinc-800 text-xs font-bold text-zinc-700 dark:text-zinc-300 hover:bg-zinc-300/70 cursor-pointer"
              >
                {preview.sourceType === "xlsx" ? "Upload Another Workbook" : "Upload Another PDF"}
              </button>
            </div>
          </div>

          {/* KPI Summary Strip */}
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
            <div className="p-3 rounded-2xl bg-zinc-50 dark:bg-zinc-950/50 border border-zinc-200 dark:border-zinc-800">
              <div className="text-[10px] font-bold uppercase text-zinc-400">Branches / Sections</div>
              <div className="text-base font-extrabold text-zinc-900 dark:text-white">
                {preview.summary.totalBranchesAffected} / {preview.summary.totalSectionsAffected}
              </div>
            </div>
            <div className="p-3 rounded-2xl bg-zinc-50 dark:bg-zinc-950/50 border border-zinc-200 dark:border-zinc-800">
              <div className="text-[10px] font-bold uppercase text-zinc-400">Create / Replace</div>
              <div className="text-base font-extrabold text-indigo-600">
                {preview.summary.totalEntriesToCreate} / {preview.summary.totalEntriesToReplace}
              </div>
            </div>
            <div className="p-3 rounded-2xl bg-rose-50/70 dark:bg-rose-950/20 border border-rose-200 dark:border-rose-900/40">
              <div className="text-[10px] font-bold uppercase text-rose-600">Blocking Errors</div>
              <div className="text-base font-extrabold text-rose-700 dark:text-rose-400">
                {selectedBlockingErrors.length} (all: {preview.summary.errorCount})
              </div>
            </div>
            <div className="p-3 rounded-2xl bg-amber-50/70 dark:bg-amber-950/20 border border-amber-200 dark:border-amber-900/40">
              <div className="text-[10px] font-bold uppercase text-amber-600">Warnings</div>
              <div className="text-base font-extrabold text-amber-700 dark:text-amber-400">
                {preview.summary.warningCount}
              </div>
            </div>
            <div className="p-3 rounded-2xl bg-sky-50/70 dark:bg-sky-950/20 border border-sky-200 dark:border-sky-900/40">
              <div className="text-[10px] font-bold uppercase text-sky-600">Manual Review</div>
              <div className="text-base font-extrabold text-sky-700 dark:text-sky-400">
                {preview.summary.entriesRequiringManualReview} slots ({preview.summary.pagesRequiringManualReview} pgs)
              </div>
            </div>
            <div className="p-3 rounded-2xl bg-emerald-50/70 dark:bg-emerald-950/20 border border-emerald-200 dark:border-emerald-900/40">
              <div className="text-[10px] font-bold uppercase text-emerald-600">Batches Detected</div>
              <div className="text-base font-extrabold text-emerald-700 dark:text-emerald-400">
                {preview.summary.totalBatchesAffected}
              </div>
            </div>
          </div>

          {/* Filter Toolbar */}
          <div className="p-3 rounded-2xl bg-zinc-50 dark:bg-zinc-950/50 border border-zinc-200 dark:border-zinc-800 grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-2 items-center">
            <select
              value={filterYear}
              onChange={(e) => setFilterYear(e.target.value)}
              className="px-2.5 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-xs font-semibold"
            >
              <option value="ALL">All Years</option>
              {filterOptions.years.map((y) => (
                <option key={y} value={y}>{y}</option>
              ))}
            </select>
            <select
              value={filterSemester}
              onChange={(e) => setFilterSemester(e.target.value)}
              className="px-2.5 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-xs font-semibold"
            >
              <option value="ALL">All Semesters</option>
              {filterOptions.semesters.map((s) => (
                <option key={s} value={s}>{s}</option>
              ))}
            </select>
            <select
              value={filterBranch}
              onChange={(e) => setFilterBranch(e.target.value)}
              className="px-2.5 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-xs font-semibold"
            >
              <option value="ALL">All Branches</option>
              {filterOptions.branches.map((b) => (
                <option key={b} value={b}>{b}</option>
              ))}
            </select>
            <select
              value={filterSection}
              onChange={(e) => setFilterSection(e.target.value)}
              className="px-2.5 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-xs font-semibold"
            >
              <option value="ALL">All Sections</option>
              {filterOptions.sections.map((s) => (
                <option key={s} value={s}>{s}</option>
              ))}
            </select>
            <select
              value={filterBatch}
              onChange={(e) => setFilterBatch(e.target.value)}
              className="px-2.5 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-xs font-semibold"
            >
              <option value="ALL">All Batches</option>
              {BATCH_OPTIONS.filter((b) => b !== "ALL").map((b) => (
                <option key={b} value={b}>Batch {b}</option>
              ))}
            </select>
            <select
              value={filterDay}
              onChange={(e) => setFilterDay(e.target.value)}
              className="px-2.5 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-xs font-semibold"
            >
              <option value="ALL">All Days</option>
              {DAYS.map((d) => (
                <option key={d} value={d}>{d}</option>
              ))}
            </select>
            <input
              type="text"
              placeholder="Search code / faculty / room"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="px-2.5 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-xs"
            />
            <button
              type="button"
              onClick={() => setOnlyReviewItems((v) => !v)}
              className={`px-2.5 py-1.5 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 border cursor-pointer ${
                onlyReviewItems
                  ? "bg-amber-100 border-amber-300 text-amber-800 dark:bg-amber-950/60 dark:border-amber-700 dark:text-amber-300"
                  : "bg-white dark:bg-zinc-900 border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300"
              }`}
            >
              <Filter className="w-3.5 h-3.5" />
              Needs Review
            </button>
          </div>

          {/* Review Sub-Tabs */}
          <div className="flex flex-wrap items-center gap-2 border-b border-zinc-200 dark:border-zinc-800 pb-2">
            <button
              type="button"
              onClick={() => setReviewSubTab("editor")}
              className={`px-3.5 py-1.5 rounded-xl text-xs font-bold cursor-pointer ${
                reviewSubTab === "editor"
                  ? "bg-indigo-600 text-white"
                  : "bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300"
              }`}
            >
              1. Side-by-Side Scope & Slot Editor ({filteredTimetables.length})
            </button>
            <button
              type="button"
              onClick={() => setReviewSubTab("issues")}
              className={`px-3.5 py-1.5 rounded-xl text-xs font-bold cursor-pointer ${
                reviewSubTab === "issues"
                  ? "bg-indigo-600 text-white"
                  : "bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300"
              }`}
            >
              2. Cross-PDF Validation & Conflicts ({preview.issues.length})
            </button>
            <button
              type="button"
              onClick={() => setReviewSubTab("summary")}
              className={`px-3.5 py-1.5 rounded-xl text-xs font-bold cursor-pointer ${
                reviewSubTab === "summary"
                  ? "bg-indigo-600 text-white"
                  : "bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300"
              }`}
            >
              3. Hierarchical Import Summary & Publish ({selectedTimetables.length})
            </button>
          </div>

          {/* SUB-TAB 1: SIDE-BY-SIDE SCOPE & SLOT EDITOR */}
          {reviewSubTab === "editor" && (
            <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 items-start">
              {/* Detected Scopes List */}
              <div className="xl:col-span-3 rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden">
                <div className="px-3 py-2.5 border-b border-zinc-200 dark:border-zinc-800 flex items-center justify-between bg-zinc-50 dark:bg-zinc-950/40">
                  <span className="text-xs font-bold text-zinc-800 dark:text-zinc-100">
                    Detected Scopes ({filteredTimetables.length})
                  </span>
                  <button
                    type="button"
                    onClick={toggleSelectAllFiltered}
                    className="text-[11px] font-bold text-indigo-600 hover:underline cursor-pointer"
                  >
                    Toggle Filtered
                  </button>
                </div>
                <div className="max-h-[620px] overflow-y-auto divide-y divide-zinc-100 dark:divide-zinc-800">
                  {filteredTimetables.map((tt) => {
                    const isChecked = selectedIds.has(tt.id);
                    const isActive = activeTimetable?.id === tt.id;
                    const scopeErrors = preview.issues.filter(
                      (i) => i.timetableId === tt.id && i.severity === "error"
                    ).length;
                    const scopeWarnings = preview.issues.filter(
                      (i) => i.timetableId === tt.id && i.severity === "warning"
                    ).length;

                    return (
                      <div
                        key={tt.id}
                        className={`p-2.5 flex items-start gap-2 cursor-pointer transition-colors ${
                          isActive
                            ? "bg-indigo-50/80 dark:bg-indigo-950/40"
                            : "hover:bg-zinc-50 dark:hover:bg-zinc-800/40"
                        }`}
                        onClick={() => {
                          setActiveTimetableId(tt.id);
                          setPreviewPageNumber(tt.pageNumber);
                          setHighlightBox(null);
                        }}
                      >
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            const next = new Set(selectedIds);
                            if (next.has(tt.id)) next.delete(tt.id);
                            else next.add(tt.id);
                            setSelectedIds(next);
                          }}
                          className="mt-0.5 text-indigo-600 cursor-pointer shrink-0"
                          title="Include/Exclude scope from publish"
                        >
                          {isChecked ? <CheckSquare className="w-4 h-4" /> : <Square className="w-4 h-4 text-zinc-400" />}
                        </button>

                        <div className="min-w-0 flex-1">
                          <div className="flex items-center justify-between gap-1">
                            <span className="text-xs font-extrabold text-zinc-900 dark:text-white truncate">
                              {tt.branchCode || "?"} • {tt.section || "?"}
                            </span>
                            <span className="text-[10px] font-mono text-zinc-400 shrink-0">
                              Pg {tt.pageNumber}
                            </span>
                          </div>
                          <div className="text-[11px] text-zinc-500 truncate">
                            {tt.academicYear || "Missing Year"} • {tt.semester || "Missing Sem"} • {tt.slots.length} slots
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-1">
                            <span
                              className={`px-1.5 py-0.5 rounded text-[9px] font-bold uppercase ${
                                tt.importMode === "MERGE_PARTIAL"
                                  ? "bg-sky-100 text-sky-700 dark:bg-sky-950/60 dark:text-sky-300"
                                  : "bg-zinc-100 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300"
                              }`}
                            >
                              {tt.importMode === "MERGE_PARTIAL" ? "Merge Partial" : "Replace Scope"}
                            </span>
                            {scopeErrors > 0 && (
                              <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-rose-100 text-rose-700">
                                {scopeErrors} err
                              </span>
                            )}
                            {scopeWarnings > 0 && (
                              <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-amber-100 text-amber-700">
                                {scopeWarnings} warn
                              </span>
                            )}
                            {tt.layoutType === "scanned" && (
                              <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-rose-100 text-rose-700">
                                Scanned
                              </span>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Manual Correction & Slots Editor */}
              <div className="xl:col-span-5 space-y-3">
                {activeTimetable ? (
                  <>
                    {/* Editable Scope Header */}
                    <div className="p-3.5 rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 space-y-3">
                      <div className="flex items-center justify-between gap-2">
                        <div>
                          <h4 className="text-xs font-extrabold text-zinc-900 dark:text-white">
                            Scope Metadata (Page {activeTimetable.pageNumber})
                          </h4>
                          <p className="text-[11px] text-zinc-500">
                            Layout: {activeTimetable.layoutType} • Confidence: {activeTimetable.scopeConfidence}
                            {activeTimetable.existingMatch
                              ? ` • Replaces ${activeTimetable.existingMatch.slotCount} existing (${activeTimetable.existingMatch.source})`
                              : ""}
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() => addManualSlot(activeTimetable.id)}
                          className="px-2.5 py-1.5 rounded-xl bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 text-[11px] font-bold flex items-center gap-1 hover:bg-indigo-100 cursor-pointer"
                        >
                          <Plus className="w-3.5 h-3.5" /> Add Slot
                        </button>
                      </div>

                      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                        <div>
                          <label className="block text-[10px] font-bold text-zinc-400 uppercase mb-0.5">
                            Academic Year
                          </label>
                          <select
                            value={activeTimetable.academicYear}
                            onChange={(e) =>
                              updateTimetableScopeField(activeTimetable.id, { academicYear: e.target.value })
                            }
                            className="w-full px-2 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 text-xs font-semibold"
                          >
                            <option value="">-- Select Year --</option>
                            {VALID_ACADEMIC_YEARS.map((y) => (
                              <option key={y} value={y}>{y}</option>
                            ))}
                          </select>
                        </div>
                        <div>
                          <label className="block text-[10px] font-bold text-zinc-400 uppercase mb-0.5">
                            Semester
                          </label>
                          <select
                            value={activeTimetable.semester}
                            onChange={(e) =>
                              updateTimetableScopeField(activeTimetable.id, { semester: e.target.value })
                            }
                            className="w-full px-2 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 text-xs font-semibold"
                          >
                            <option value="">-- Select Sem --</option>
                            {SEMESTER_OPTIONS.map((s) => (
                              <option key={s} value={s}>{s}</option>
                            ))}
                          </select>
                        </div>
                        <div>
                          <label className="block text-[10px] font-bold text-zinc-400 uppercase mb-0.5">
                            Branch Code
                          </label>
                          <select
                            value={activeTimetable.branchCode}
                            onChange={(e) =>
                              updateTimetableScopeField(activeTimetable.id, { branchCode: e.target.value })
                            }
                            className="w-full px-2 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 text-xs font-semibold"
                          >
                            <option value="">-- Branch --</option>
                            {VALID_BRANCHES.map((b) => (
                              <option key={b} value={b}>{b}</option>
                            ))}
                            {!VALID_BRANCHES.includes(activeTimetable.branchCode as any) &&
                              activeTimetable.branchCode && (
                                <option value={activeTimetable.branchCode}>
                                  {activeTimetable.branchCode}
                                </option>
                              )}
                          </select>
                        </div>
                        <div>
                          <label className="block text-[10px] font-bold text-zinc-400 uppercase mb-0.5">
                            Section
                          </label>
                          <input
                            type="text"
                            value={activeTimetable.section}
                            onChange={(e) =>
                              updateTimetableScopeField(activeTimetable.id, { section: e.target.value }, false)
                            }
                            onBlur={() => runServerRevalidation(preview.timetables)}
                            className="w-full px-2 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 text-xs font-semibold"
                          />
                        </div>
                        <div>
                          <label className="block text-[10px] font-bold text-zinc-400 uppercase mb-0.5">
                            Default Room
                          </label>
                          <input
                            type="text"
                            value={activeTimetable.room}
                            onChange={(e) =>
                              updateTimetableScopeField(activeTimetable.id, { room: e.target.value }, false)
                            }
                            className="w-full px-2 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 text-xs font-semibold"
                          />
                        </div>
                        <div>
                          <label className="block text-[10px] font-bold text-zinc-400 uppercase mb-0.5">
                            Publish Strategy
                          </label>
                          <select
                            value={activeTimetable.importMode}
                            onChange={(e) =>
                              updateTimetableScopeField(activeTimetable.id, {
                                importMode: e.target.value as "REPLACE_SCOPE" | "MERGE_PARTIAL",
                              })
                            }
                            className="w-full px-2 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 text-xs font-semibold"
                          >
                            <option value="REPLACE_SCOPE">Replace Scope Completely</option>
                            <option value="MERGE_PARTIAL">Merge Partial Update</option>
                          </select>
                        </div>
                      </div>

                      {activeTimetable.reviewReasons.length > 0 && (
                        <div className="p-2 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 text-[11px] text-amber-800 dark:text-amber-300">
                          {activeTimetable.reviewReasons.join(" ")}
                        </div>
                      )}
                    </div>

                    {/* Editable Extracted Slots */}
                    <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden">
                      <div className="px-3 py-2 border-b border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950/40 flex items-center justify-between">
                        <span className="text-xs font-bold text-zinc-800 dark:text-zinc-100">
                          Extracted Classes ({activeFilteredSlots.length})
                        </span>
                        <span className="text-[10px] text-zinc-400">
                          Click eye icon to highlight exact cell on PDF
                        </span>
                      </div>

                      <div className="max-h-[460px] overflow-y-auto divide-y divide-zinc-100 dark:divide-zinc-800">
                        {activeFilteredSlots.map((slot) => {
                          const slotIssues = preview.issues.filter((i) => i.slotId === slot.id);
                          const hasErr = slotIssues.some((i) => i.severity === "error");

                          return (
                            <div
                              key={slot.id}
                              className={`p-2.5 space-y-2 ${
                                hasErr
                                  ? "bg-rose-50/40 dark:bg-rose-950/15"
                                  : slot.needsReview
                                  ? "bg-amber-50/40 dark:bg-amber-950/15"
                                  : ""
                              }`}
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className="flex items-center gap-1.5 flex-wrap">
                                  <select
                                    value={slot.day}
                                    onChange={(e) =>
                                      updateSlotField(activeTimetable.id, slot.id, {
                                        day: e.target.value,
                                      })
                                    }
                                    className="px-1.5 py-1 rounded border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 text-[11px] font-bold"
                                  >
                                    {DAYS.map((d) => (
                                      <option key={d} value={d}>{d}</option>
                                    ))}
                                  </select>
                                  <input
                                    type="number"
                                    min={1}
                                    max={9}
                                    value={slot.period}
                                    onChange={(e) =>
                                      updateSlotField(activeTimetable.id, slot.id, {
                                        period: Math.max(1, Math.min(9, Number(e.target.value) || 1)),
                                      })
                                    }
                                    className="w-12 px-1.5 py-1 rounded border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 text-[11px] font-bold text-center"
                                    title="Period"
                                  />
                                  <select
                                    value={slot.batch}
                                    onChange={(e) =>
                                      updateSlotField(activeTimetable.id, slot.id, {
                                        batch: e.target.value,
                                      })
                                    }
                                    className="px-1.5 py-1 rounded border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 text-[11px] font-bold"
                                  >
                                    {BATCH_OPTIONS.map((b) => (
                                      <option key={b} value={b}>{b}</option>
                                    ))}
                                  </select>
                                  <select
                                    value={slot.category}
                                    onChange={(e) =>
                                      updateSlotField(activeTimetable.id, slot.id, {
                                        category: e.target.value as AttendanceCategory,
                                      })
                                    }
                                    className="px-1.5 py-1 rounded border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-950 text-[11px] font-bold"
                                  >
                                    <option value="Theory">Theory</option>
                                    <option value="Lab">Lab</option>
                                    <option value="Tutorial">Tutorial</option>
                                  </select>
                                </div>

                                <div className="flex items-center gap-1">
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setPreviewPageNumber(slot.sourcePage);
                                      setHighlightBox(slot.boundingBox || null);
                                      setHighlightLabel(`${slot.subjectCode} (${slot.day} P${slot.period})`);
                                    }}
                                    className="p-1.5 rounded-lg bg-indigo-50 dark:bg-indigo-950/50 text-indigo-600 hover:bg-indigo-100 cursor-pointer"
                                    title="Locate & highlight cell in PDF page"
                                  >
                                    <Eye className="w-3.5 h-3.5" />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => deleteSlot(activeTimetable.id, slot.id)}
                                    className="p-1.5 rounded-lg bg-rose-50 dark:bg-rose-950/40 text-rose-600 hover:bg-rose-100 cursor-pointer"
                                    title="Delete slot"
                                  >
                                    <Trash2 className="w-3.5 h-3.5" />
                                  </button>
                                </div>
                              </div>

                              <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
                                <input
                                  type="text"
                                  value={slot.subjectCode}
                                  placeholder="Code"
                                  onChange={(e) =>
                                    updateSlotField(activeTimetable.id, slot.id, {
                                      subjectCode: e.target.value,
                                      needsReview: false,
                                    })
                                  }
                                  className="px-2 py-1 rounded border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-[11px] font-bold"
                                />
                                <input
                                  type="text"
                                  value={slot.subjectName}
                                  placeholder="Subject Name"
                                  onChange={(e) =>
                                    updateSlotField(activeTimetable.id, slot.id, {
                                      subjectName: e.target.value,
                                    })
                                  }
                                  className="px-2 py-1 rounded border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-[11px] sm:col-span-2"
                                />
                                <input
                                  type="text"
                                  value={slot.room}
                                  placeholder="Room"
                                  onChange={(e) =>
                                    updateSlotField(activeTimetable.id, slot.id, {
                                      room: e.target.value,
                                    })
                                  }
                                  className="px-2 py-1 rounded border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-[11px]"
                                />
                              </div>

                              <div className="grid grid-cols-3 gap-1.5">
                                <input
                                  type="text"
                                  value={slot.faculty}
                                  placeholder="Faculty"
                                  onChange={(e) =>
                                    updateSlotField(activeTimetable.id, slot.id, {
                                      faculty: e.target.value,
                                    })
                                  }
                                  className="px-2 py-1 rounded border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-[11px] col-span-2"
                                />
                                <div className="flex items-center gap-1">
                                  <input
                                    type="text"
                                    value={slot.startTime || ""}
                                    placeholder="09:30"
                                    onChange={(e) =>
                                      updateSlotField(activeTimetable.id, slot.id, {
                                        startTime: e.target.value,
                                      })
                                    }
                                    className="w-1/2 px-1.5 py-1 rounded border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-[10px] font-mono"
                                  />
                                  <input
                                    type="text"
                                    value={slot.endTime || ""}
                                    placeholder="10:20"
                                    onChange={(e) =>
                                      updateSlotField(activeTimetable.id, slot.id, {
                                        endTime: e.target.value,
                                      })
                                    }
                                    className="w-1/2 px-1.5 py-1 rounded border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-950 text-[10px] font-mono"
                                  />
                                </div>
                              </div>

                              {slotIssues.length > 0 && (
                                <div className="text-[10px] space-y-0.5">
                                  {slotIssues.map((iss) => (
                                    <div
                                      key={iss.id}
                                      className={
                                        iss.severity === "error"
                                          ? "text-rose-600 font-semibold"
                                          : "text-amber-600 font-medium"
                                      }
                                    >
                                      • {iss.message}
                                    </div>
                                  ))}
                                </div>
                              )}
                            </div>
                          );
                        })}
                        {activeFilteredSlots.length === 0 && (
                          <div className="p-6 text-center text-xs text-zinc-500">
                            No extracted slots match the active filters for this scope.
                          </div>
                        )}
                      </div>
                    </div>
                  </>
                ) : (
                  <div className="p-8 text-center rounded-2xl border border-zinc-200 dark:border-zinc-800 text-xs text-zinc-500">
                    Select a detected timetable scope on the left to inspect and edit its entries.
                  </div>
                )}
              </div>

              {/* Side-by-Side Original PDF Page Canvas OR Workbook Sheet Diagnostics */}
              <div className="xl:col-span-4">
                {preview.sourceType === "xlsx" && !pdfFile ? (
                  <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-4 space-y-3">
                    <div className="text-xs font-extrabold uppercase tracking-wider text-zinc-800 dark:text-zinc-200">
                      Workbook Sheet Diagnostics ({preview.sheetDiagnostics?.length || 0} Sheets)
                    </div>
                    {preview.coverageWarnings && preview.coverageWarnings.length > 0 && (
                      <div className="space-y-1.5">
                        {preview.coverageWarnings.map((w, idx) => (
                          <div
                            key={idx}
                            className="p-2.5 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 text-[11px] text-amber-800 dark:text-amber-300 font-medium"
                          >
                            {w}
                          </div>
                        ))}
                      </div>
                    )}
                    <div className="max-h-[460px] overflow-y-auto space-y-2 pr-1">
                      {(preview.sheetDiagnostics || []).map((sd) => (
                        <div
                          key={sd.sheetName}
                          className="p-2.5 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950/60 space-y-1"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-bold text-zinc-900 dark:text-white truncate">
                              {sd.sheetName}
                            </span>
                            <div className="flex items-center gap-1 shrink-0">
                              {sd.hidden && (
                                <span className="px-1.5 py-0.5 rounded bg-zinc-200 dark:bg-zinc-800 text-[9px] font-bold uppercase text-zinc-700 dark:text-zinc-300">
                                  Hidden
                                </span>
                              )}
                              <span
                                className={`px-1.5 py-0.5 rounded text-[9px] font-bold uppercase ${
                                  sd.status === "parsed"
                                    ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300"
                                    : sd.status === "ambiguous"
                                    ? "bg-amber-100 text-amber-700 dark:bg-amber-950/50 dark:text-amber-300"
                                    : "bg-rose-100 text-rose-700 dark:bg-rose-950/50 dark:text-rose-300"
                                }`}
                              >
                                {sd.status.replace("_", " ")}
                              </span>
                            </div>
                          </div>
                          <div className="text-[11px] text-zinc-600 dark:text-zinc-400">
                            {sd.blocksDetected} block(s) • {sd.slotsExtracted} slots •{" "}
                            {sd.sessions.join(", ") || "No session"}
                          </div>
                          <div className="text-[10px] text-zinc-500">
                            Branches: {sd.branches.join(", ") || "?"} | Sections:{" "}
                            {sd.sections.join(", ") || "(Missing)"}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                ) : (
                  <PdfPagePreviewCanvas
                    file={pdfFile}
                    pageNumber={previewPageNumber}
                    totalPages={preview.totalPages}
                    highlightBox={highlightBox}
                    highlightLabel={highlightLabel}
                    pageStatus={preview.pageStatuses.find((p) => p.pageNumber === previewPageNumber)}
                    onPageChange={(nextPage) => {
                      setPreviewPageNumber(nextPage);
                      setHighlightBox(null);
                    }}
                  />
                )}
              </div>
            </div>
          )}

          {/* SUB-TAB 2: VALIDATION & CONFLICT CONSOLE */}
          {reviewSubTab === "issues" && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                {(["all", "error", "warning", "info"] as const).map((sev) => (
                  <button
                    key={sev}
                    type="button"
                    onClick={() => setIssueSeverityFilter(sev)}
                    className={`px-3 py-1 rounded-xl text-xs font-bold uppercase cursor-pointer ${
                      issueSeverityFilter === sev
                        ? "bg-indigo-600 text-white"
                        : "bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300"
                    }`}
                  >
                    {sev}
                  </button>
                ))}
              </div>

              <div className="max-h-[500px] overflow-y-auto rounded-2xl border border-zinc-200 dark:border-zinc-800 divide-y divide-zinc-100 dark:divide-zinc-800 bg-white dark:bg-zinc-900">
                {visibleIssues.slice(0, 250).map((iss: PdfValidationIssue) => (
                  <div key={iss.id} className="p-3 flex items-center justify-between gap-3">
                    <div className="flex items-start gap-2.5">
                      {iss.severity === "error" ? (
                        <XCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                      ) : iss.severity === "warning" ? (
                        <AlertTriangle className="w-4 h-4 text-amber-500 shrink-0 mt-0.5" />
                      ) : (
                        <Info className="w-4 h-4 text-sky-500 shrink-0 mt-0.5" />
                      )}
                      <div>
                        <div className="text-xs font-semibold text-zinc-900 dark:text-white">
                          {iss.message}
                        </div>
                        <div className="text-[10px] text-zinc-400 uppercase mt-0.5">
                          {iss.severity} • {iss.category}
                          {iss.pageNumber ? ` • Page ${iss.pageNumber}` : ""}
                        </div>
                      </div>
                    </div>

                    {iss.timetableId && (
                      <button
                        type="button"
                        onClick={() => {
                          setActiveTimetableId(iss.timetableId!);
                          if (iss.pageNumber) setPreviewPageNumber(iss.pageNumber);
                          const tt = preview.timetables.find((t) => t.id === iss.timetableId);
                          const slot = tt?.slots.find((s) => s.id === iss.slotId);
                          setHighlightBox(slot?.boundingBox || null);
                          setHighlightLabel(slot ? `${slot.subjectCode} (${slot.day} P${slot.period})` : undefined);
                          setReviewSubTab("editor");
                        }}
                        className="px-2.5 py-1 rounded-lg bg-indigo-50 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-300 text-[11px] font-bold shrink-0 flex items-center gap-1 hover:bg-indigo-100 cursor-pointer"
                      >
                        Fix <ArrowRight className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                ))}
                {visibleIssues.length === 0 && (
                  <div className="p-6 text-center text-xs text-zinc-500">
                    No validation issues in this filter!
                  </div>
                )}
              </div>
            </div>
          )}

          {/* SUB-TAB 3: HIERARCHICAL IMPORT SUMMARY & SAFE PUBLICATION */}
          {reviewSubTab === "summary" && (
            <div className="space-y-4">
              <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-4 space-y-3">
                <div className="flex items-center gap-2">
                  <Layers className="w-4 h-4 text-indigo-600" />
                  <h4 className="text-xs font-extrabold uppercase tracking-wider text-zinc-800 dark:text-zinc-200">
                    Hierarchical Scope Breakdown (Year → Semester → Branch → Section → Batch)
                  </h4>
                </div>

                {Array.from(hierarchicalTree.entries()).map(([year, semMap]) => (
                  <div key={year} className="rounded-xl border border-zinc-200 dark:border-zinc-800 p-3 space-y-2">
                    <div className="text-xs font-extrabold text-indigo-700 dark:text-indigo-400">
                      {year}
                    </div>
                    {Array.from(semMap.entries()).map(([sem, branchMap]) => (
                      <div key={sem} className="pl-3 border-l-2 border-indigo-200 dark:border-indigo-900 space-y-2">
                        <div className="text-[11px] font-bold text-zinc-700 dark:text-zinc-300">{sem}</div>
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                          {Array.from(branchMap.entries()).map(([branchCode, info]) => (
                            <div
                              key={branchCode}
                              className="p-2.5 rounded-xl bg-zinc-50 dark:bg-zinc-950/60 border border-zinc-200 dark:border-zinc-800 space-y-1.5"
                            >
                              <div className="text-xs font-bold text-zinc-900 dark:text-white">
                                {branchCode} — {info.branchName}
                              </div>
                              {info.sections.map((secTt) => (
                                <div
                                  key={secTt.id}
                                  className="flex items-center justify-between text-[11px] text-zinc-600 dark:text-zinc-400 bg-white dark:bg-zinc-900 px-2 py-1 rounded-lg border border-zinc-100 dark:border-zinc-800"
                                >
                                  <span>
                                    <strong className="text-zinc-800 dark:text-zinc-200">{secTt.section}</strong> • Batches:{" "}
                                    {secTt.batches.join(", ")}
                                  </span>
                                  <span className="font-mono">
                                    +{secTt.slots.length} ({secTt.importMode === "MERGE_PARTIAL" ? "Merge" : "Replace"}{" "}
                                    {secTt.existingMatch?.slotCount || 0})
                                  </span>
                                </div>
                              ))}
                            </div>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                ))}
              </div>

              {/* Safety Confirmation & Publish */}
              <div className="rounded-2xl border border-indigo-200 dark:border-indigo-900/50 bg-indigo-50/50 dark:bg-indigo-950/20 p-4 space-y-3">
                {selectedBlockingErrors.length > 0 && (
                  <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-xs text-rose-700 dark:text-rose-300 font-semibold">
                    Publishing is blocked because {selectedBlockingErrors.length} blocking error(s) remain
                    in selected scopes. Resolve them in the Editor / Conflicts tab or uncheck those scopes.
                  </div>
                )}

                <label className="flex items-start gap-2.5 text-xs text-zinc-800 dark:text-zinc-200 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={confirmPublish}
                    onChange={(e) => setConfirmPublish(e.target.checked)}
                    className="mt-0.5 rounded border-zinc-300"
                  />
                  <span>
                    I confirm publishing <strong>{selectedTimetables.length}</strong> timetable scope(s) from{" "}
                    <strong>{preview.fileName}</strong>. Existing active versions for matched scopes will be
                    safely archived with 1-click batch rollback support, and all uncommitted changes will roll
                    back atomically on error.
                  </span>
                </label>

                <button
                  type="button"
                  disabled={!confirmPublish || selectedBlockingErrors.length > 0 || selectedTimetables.length === 0 || publishing}
                  onClick={handlePublishSelected}
                  className="px-5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-45 text-white text-xs font-extrabold flex items-center gap-2 cursor-pointer"
                >
                  {publishing ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <ShieldCheck className="w-4 h-4" />
                  )}
                  Publish Selected University Timetables ({selectedTimetables.length})
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* PUBLISHED CONFIRMATION BANNER */}
      {stage === "published" && publishedBatch && (
        <div className="rounded-3xl border border-emerald-200 dark:border-emerald-900/50 bg-emerald-50/70 dark:bg-emerald-950/25 p-6 space-y-4">
          <div className="flex items-start gap-3">
            <CheckCircle2 className="w-6 h-6 text-emerald-600 shrink-0 mt-0.5" />
            <div>
              <h4 className="text-sm font-extrabold text-zinc-900 dark:text-white">
                {preview?.sourceType === "xlsx"
                  ? "University-Wide Workbook Timetables Published Safely!"
                  : "University-Wide PDF Timetables Published Safely!"}
              </h4>
              <p className="text-xs text-zinc-600 dark:text-zinc-300 mt-1">
                Batch ID <code className="font-mono font-bold">{publishedBatch.batchId}</code> imported{" "}
                <strong>{publishedBatch.totalSchedulesImported}</strong> scoped timetable(s) from{" "}
                <strong>{publishedBatch.fileName}</strong>. You can audit or roll back the entire batch
                anytime in the Version History tab.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => {
              setStage("upload");
              setPdfFile(null);
              setPreview(null);
              setPublishedBatch(null);
              setCanRetryUpload(false);
              setUploadProgress(null);
              setErrorMsg(null);
              onResetExternal?.();
            }}
            className="px-4 py-2 rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 text-xs font-bold text-zinc-800 dark:text-zinc-100 hover:bg-zinc-100 cursor-pointer"
          >
            Start New Import
          </button>
        </div>
      )}
    </div>
  );
}
