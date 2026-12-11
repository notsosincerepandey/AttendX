import crypto from "crypto";
import * as XLSX from "xlsx";
import {
  AttendanceCategory,
  ExcelSheetDiagnostic,
  ExtractedPdfSlot,
  ExtractedPdfTimetable,
  PdfValidationIssue,
  PublishedTimetableVersion,
  TimetableSubject,
  UniversityPdfImportPreview,
} from "@/types";
import {
  BRANCH_NAMES_MAP,
  BRANCH_SECTIONS_MAP,
  normalizeSection,
} from "@/data/extractedTimetables";
import {
  PERIOD_TIME_DEFAULTS,
  STANDARD_DAYS,
  extractFacultyAbbreviationsFromText,
  findSubjectCodeInText,
  inferYearFromSemester,
  isNonAcademicSlotCode,
  normalizeCodeKey,
  normalizeRomanOrDigitSemester,
  parseBranchFromHeaderText,
  parseStructuredCellEntry,
  registerDerivedFacultyInitialsFromNames,
  validateUniversityPdfImport,
} from "@/lib/universityPdfTimetableParser";

const ROMAN_PERIOD_MAP: Record<string, number> = {
  I: 1,
  II: 2,
  III: 3,
  IV: 4,
  V: 5,
  VI: 6,
  VII: 7,
  VIII: 8,
};

interface ExcelPeriodColumn {
  period: number;
  colStart: number;
  colEnd: number;
  startTime: string;
  endTime: string;
}

interface ExcelCellRegion {
  key: string;
  sRow: number;
  sCol: number;
  eRow: number;
  eCol: number;
  text: string;
}

function normalizeExcelTime(raw: string): string {
  const cleaned = raw.trim().replace(".", ":");
  const m = cleaned.match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return cleaned;
  let hr = parseInt(m[1], 10);
  const min = m[2];
  if (hr >= 1 && hr <= 6) hr += 12;
  return `${String(hr).padStart(2, "0")}:${min}`;
}

function normalizeSessionYearPair(sessionStr: string): number {
  const m = sessionStr.match(/(20\d{2})/);
  return m ? parseInt(m[1], 10) : 0;
}

function normalizeExcelDayLabel(raw: string): {
  day: string | null;
  note?: string;
} {
  const clean = raw.replace(/\s+/g, "").trim().toLowerCase();
  if (!clean) return { day: null };
  if (/^(monday|mon)$/.test(clean)) return { day: "Monday" };
  if (/^(tuesday|tue|tues)$/.test(clean)) return { day: "Tuesday" };
  if (/^(wednesday|wed)$/.test(clean)) return { day: "Wednesday" };
  if (/^(thursday|thu|thur|thurs)$/.test(clean)) return { day: "Thursday" };
  if (/^(friday|fri)$/.test(clean)) return { day: "Friday" };
  if (clean === "saturday" || clean === "sat") return { day: "Saturday" };
  // Recover source typo such as "SatuSKRay" (Find/Replace artifact on "Saturday")
  if (/^satu[a-z]*ray$/.test(clean)) {
    return {
      day: "Saturday",
      note: `Normalized misspelled day label "${raw.trim()}" to "Saturday".`,
    };
  }
  return { day: null };
}

function preprocessExcelCellText(
  raw: string,
  subjectMap?: Map<string, TimetableSubject>
): string {
  let out = raw
    .replace(/\\/g, "/")
    .replace(/\bP\s*([1-4])\s*\/+/gi, "P/$1/")
    .replace(/\b([A-Z]{2,5})\s*-\s*(\d{2,4}[A-Z]?)\b/gi, "$1-$2")
    .replace(/\b([A-Z]{2,5}-?\d{2,4})(?=I?TRC-?\d)/gi, "$1/")
    .replace(/\s+/g, " ")
    .trim();

  if (subjectMap && subjectMap.size > 0) {
    // Split concatenated "BEE-159VP" -> "BEE-159/VP" when prefix is an exact legend code
    out = out.replace(/\b([A-Z]{2,5}-?[A-Z]?\d{2,4}[A-Z]?)([A-Z]{2,5})\b/g, (full, codePart, suffixPart) => {
      if (subjectMap.has(codePart.toUpperCase()) || subjectMap.has(normalizeCodeKey(codePart))) {
        return `${codePart}/${suffixPart}`;
      }
      return full;
    });
  }
  return out;
}

/**
 * Returns true if an Excel workbook is a multi-sheet university workbook OR uses MMMUT
 * stacked/merged Day/Period grid blocks rather than the simple single-scope List/Matrix template.
 */
export function isUniversityMasterExcelWorkbook(buffer: Buffer): boolean {
  try {
    const workbook = XLSX.read(buffer, { type: "buffer" });
    if (!workbook.SheetNames || workbook.SheetNames.length === 0) return false;
    if (workbook.SheetNames.length > 1) return true;

    const ws = workbook.Sheets[workbook.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: "" }) as any[][];
    let dayPeriodHeaders = 0;
    for (let r = 0; r < rows.length; r++) {
      const firstCell = String(rows[r]?.[0] || "").trim();
      const joined = (rows[r] || []).map((c) => String(c || "").trim()).join(" ");
      if (/day\s*\/\s*period/i.test(firstCell)) {
        dayPeriodHeaders++;
      }
      if (
        /M\.?\s*M\.?\s*M\.?\s*University|Branch\s*:|Session\s+20\d{2}/i.test(joined) ||
        /\b(?:I|II|III)\s*\(\s*\d{1,2}[:.]\d{2}\s*[-–]\s*\d{1,2}[:.]\d{2}\s*\)/i.test(joined)
      ) {
        return true;
      }
    }
    return dayPeriodHeaders >= 1;
  } catch {
    return false;
  }
}

function buildMergeLookup(ws: XLSX.WorkSheet): {
  merges: XLSX.Range[];
  coordToMerge: Map<string, XLSX.Range>;
} {
  const merges: XLSX.Range[] = (ws["!merges"] || []) as XLSX.Range[];
  const coordToMerge = new Map<string, XLSX.Range>();
  for (const m of merges) {
    for (let r = m.s.r; r <= m.e.r; r++) {
      for (let c = m.s.c; c <= m.e.c; c++) {
        coordToMerge.set(`${r},${c}`, m);
      }
    }
  }
  return { merges, coordToMerge };
}

function extractSheetBlockRegions(
  rows: any[][],
  coordToMerge: Map<string, XLSX.Range>,
  rMin: number,
  rMax: number,
  cMin = 0,
  cMax = 40
): ExcelCellRegion[] {
  const seen = new Set<string>();
  const out: ExcelCellRegion[] = [];
  for (let r = rMin; r <= rMax && r < rows.length; r++) {
    const row = rows[r] || [];
    const limitC = Math.min(cMax, Math.max(row.length - 1, 18));
    for (let c = cMin; c <= limitC; c++) {
      const m = coordToMerge.get(`${r},${c}`);
      const sRow = m ? m.s.r : r;
      const sCol = m ? m.s.c : c;
      const eRow = m ? m.e.r : r;
      const eCol = m ? m.e.c : c;
      const key = `${sRow},${sCol},${eRow},${eCol}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const rawVal = rows[sRow]?.[sCol];
      const text = rawVal === undefined || rawVal === null ? "" : String(rawVal).replace(/\s+/g, " ").trim();
      if (!text) continue;
      out.push({ key, sRow, sCol, eRow, eCol, text });
    }
  }
  return out;
}

function parseExcelPeriodColumns(
  rows: any[][],
  coordToMerge: Map<string, XLSX.Range>,
  headerRow: number
): ExcelPeriodColumn[] {
  const headerRegions = extractSheetBlockRegions(rows, coordToMerge, headerRow, headerRow, 1, 30);
  const cols: ExcelPeriodColumn[] = [];
  const tokenRx =
    /\b(VIII|VII|VI|IV|V|III|II|I|P[1-8]|[1-8])\s*\(\s*(\d{1,2}[:.]\d{2})\s*[-–]\s*(\d{1,2}[:.]\d{2})\s*\)/i;

  for (const reg of headerRegions) {
    const m = reg.text.match(tokenRx);
    let pNum = 0;
    let startTime = "";
    let endTime = "";

    if (m) {
      const lbl = m[1].toUpperCase().replace(/^P/, "");
      pNum = ROMAN_PERIOD_MAP[lbl] || parseInt(lbl, 10);
      startTime = normalizeExcelTime(m[2]);
      endTime = normalizeExcelTime(m[3]);
    } else {
      const simple = reg.text.match(/^(?:Period\s*)?(VIII|VII|VI|IV|V|III|II|I|P[1-8])$/i);
      if (simple) {
        const lbl = simple[1].toUpperCase().replace(/^P/, "");
        pNum = ROMAN_PERIOD_MAP[lbl] || parseInt(lbl, 10);
        const def = PERIOD_TIME_DEFAULTS[pNum];
        if (def) {
          startTime = def.startTime;
          endTime = def.endTime;
        }
      }
    }

    if (pNum >= 1 && pNum <= 8 && !cols.some((c) => c.period === pNum)) {
      cols.push({
        period: pNum,
        colStart: reg.sCol,
        colEnd: reg.eCol,
        startTime,
        endTime,
      });
    }
  }

  cols.sort((a, b) => a.period - b.period);
  return cols;
}

function parseExcelBlockHeader(
  headerLines: string[],
  defaultSession: string
): {
  degree: string;
  branch: string;
  branchCode: string;
  section: string;
  room: string;
  session: string;
  semester: string;
  academicYear: string;
  missingScopeFields: string[];
  ambiguousScope: boolean;
  isOutdatedSession: boolean;
  notes: string[];
  rawHeaderText: string;
} {
  const rawHeaderText = headerLines.join("\n");
  const notes: string[] = [];

  // 1. Session
  const sessionMatch = rawHeaderText.match(/Session\s*[:\-]?\s*(20\d{2}\s*[-–]\s*\d{2,4})/i);
  const session = sessionMatch
    ? sessionMatch[1].replace(/\s+/g, "").replace("–", "-")
    : defaultSession;
  if (!sessionMatch) {
    notes.push(`Session omitted in sheet header; defaulted to "${defaultSession}".`);
  }

  const headerYear = normalizeSessionYearPair(session);
  const targetYear = normalizeSessionYearPair(defaultSession);
  const isOutdatedSession = headerYear > 0 && targetYear > 0 && headerYear < targetYear;
  if (isOutdatedSession) {
    notes.push(`Outdated session "${session}" (expected current "${defaultSession}").`);
  }

  // 2. Semester
  let semester = "";
  const semMatch =
    rawHeaderText.match(/\bSem(?:ester)?\s*[:.\-]?\s*(VIII|VII|VI|IV|V|III|II|I|[1-8])\b/i) ||
    rawHeaderText.match(/\b(VIII|VII|VI|IV|V|III|II|I|[1-8])(?:st|nd|rd|th)?\s*Sem(?:ester)?\b/i);
  if (semMatch) {
    semester = normalizeRomanOrDigitSemester(semMatch[1]);
  }
  const academicYear = semester ? inferYearFromSemester(semester) : "";
  if (academicYear) {
    notes.push(`Inferred Academic Year (${academicYear}) from ${semester}.`);
  }

  // 3. Branch / Degree
  const branchInfo = parseBranchFromHeaderText(rawHeaderText);
  if (branchInfo.branchCode === "MCA") {
    branchInfo.degree = "MCA";
    branchInfo.branch = "Master of Computer Applications";
  }

  // 4. Section — NEVER guess or fabricate a missing section
  let section = "";
  const secMatch =
    rawHeaderText.match(/\bSEC(?:TION)?\s*[-:\s]?\s*([A-E])\b/i) ||
    rawHeaderText.match(/\bSection\s*[:\-]?\s*([A-E])\b/i);
  if (secMatch) {
    section = normalizeSection(secMatch[1]);
  }

  // 5. Default Room
  let room = "";
  const roomLabeled = rawHeaderText.match(
    /Room\s*(?:No\.?|Number)?\s*[:\-]?\s*([A-Z]{1,5}-?\d{2,4}[A-Z]?)/i
  );
  if (roomLabeled) {
    const clean = roomLabeled[1].toUpperCase();
    const rm = clean.match(/^(TL|LH|LT|CR|CL|CH|BB|LAB|L)-?(\d{1,4}[A-Z]?)$/);
    room = rm ? `${rm[1]}-${rm[2]}` : clean;
  } else {
    const standalone = rawHeaderText.match(
      /\b(TL-?\d{2,4}|LH-?\d{2,4}|LT-?\d{1,3}|CR-?\d{2,4}|L-?\d{2,4}|CH-?\d{2,4})\b/i
    );
    if (standalone) {
      const clean = standalone[1].toUpperCase();
      const rm = clean.match(/^(TL|LH|LT|CR|CL|CH|BB|LAB|L)-?(\d{1,4}[A-Z]?)$/);
      room = rm ? `${rm[1]}-${rm[2]}` : clean;
    }
  }

  const missingScopeFields: string[] = [];
  if (!branchInfo.branchCode) missingScopeFields.push("branchCode");
  if (!semester) missingScopeFields.push("semester");
  if (!academicYear) missingScopeFields.push("academicYear");
  if (!section) missingScopeFields.push("section");

  const ambiguousScope = missingScopeFields.length > 0;
  if (!section) {
    notes.push(
      `Section not explicitly printed in header (${branchInfo.branchCode || "Branch"}): will not assume a missing section.`
    );
  }

  return {
    degree: branchInfo.degree,
    branch: branchInfo.branch || BRANCH_NAMES_MAP[branchInfo.branchCode] || branchInfo.branchCode,
    branchCode: branchInfo.branchCode,
    section,
    room,
    session,
    semester,
    academicYear,
    missingScopeFields,
    ambiguousScope,
    isOutdatedSession,
    notes,
    rawHeaderText,
  };
}

function parseExcelLegendRows(
  rows: any[][],
  coordToMerge: Map<string, XLSX.Range>,
  rStart: number,
  rEnd: number
): {
  subjects: TimetableSubject[];
  subjectMap: Map<string, TimetableSubject>;
  facultyLegend: Record<string, string>;
} {
  const subjects: TimetableSubject[] = [];
  const subjectMap = new Map<string, TimetableSubject>();
  const facultyLegend: Record<string, string> = {};

  for (let r = rStart; r <= rEnd && r < rows.length; r++) {
    const regions = extractSheetBlockRegions(rows, coordToMerge, r, r, 0, 25);
    // Keep only regions anchored cleanly on this row (sRow === r)
    const rowRegions = regions.filter((reg) => reg.sRow === r).sort((a, b) => a.sCol - b.sCol);
    if (rowRegions.length === 0) continue;

    const fullRowText = rowRegions.map((reg) => reg.text).join(" ");
    if (/O\/C\s+Timetable|Dean\s+UG/i.test(fullRowText)) break;
    if (/Subject\s+Code/i.test(fullRowText) && /Subject\s+Name|Faculty/i.test(fullRowText)) {
      continue;
    }

    // Locate subject code cell inside columns 0..8
    let codeReg: ExcelCellRegion | null = null;
    let cleanCode = "";
    for (const reg of rowRegions) {
      if (reg.sCol > 8) continue;
      const stripped = reg.text.replace(/\s+SEC\*?$/i, "").replace(/\s*-\s*/g, "-").trim();
      const m = stripped.match(/^([A-Z]{2,5}-?[A-Z]?\d{2,4}[A-Z]{0,2})$/i);
      if (m && !/^(?:TL|CL|LH|LT|CR|CH|L|P[1-4]|T[1-4])/i.test(m[1])) {
        codeReg = reg;
        cleanCode = m[1].toUpperCase();
        break;
      }
    }

    if (!codeReg || !cleanCode) continue;

    const nameParts: string[] = [];
    const creditParts: string[] = [];
    const facultyParts: string[] = [];

    for (const reg of rowRegions) {
      if (reg === codeReg) continue;
      const txt = reg.text.trim();
      if (!txt) continue;

      if (/^(?:THEORY(?:\s+AND\s+PRACTICAL)?|PRACTICAL|AND)$/i.test(txt)) continue;

      // L T P triple like "3 1 0"
      const ltp = txt.match(/^([0-6])\s+([0-6])\s+([0-6])$/);
      if (ltp) {
        creditParts.push(ltp[1], ltp[2], ltp[3]);
        continue;
      }

      // Single credit number (cols 4..8)
      if (/^[0-6]$/.test(txt) && reg.sCol >= 4 && reg.sCol <= 9) {
        if (creditParts.length === 0) creditParts.push(txt);
        continue;
      }

      // Columns <= 5 before credits/faculty are typically Subject Name (supports swapped Name | Code order like EED!)
      const looksLikeFaculty =
        reg.sCol >= 8 ||
        /\b(?:Dr|Prof|Mr|Mrs|Ms|Miss|Km)\.?\s+[A-Za-z]/i.test(txt) ||
        (/^[A-Z]{2,5}\s*[=-]/.test(txt) && reg.sCol >= 5) ||
        /^[A-Z]{2,4}[+/][A-Z]{2,4}$/i.test(txt);

      if (reg.sCol <= 5 && !looksLikeFaculty && creditParts.length === 0) {
        nameParts.push(txt);
      } else {
        facultyParts.push(txt);
      }
    }

    const name = nameParts.join(" ").replace(/\s+/g, " ").trim() || cleanCode;
    const credits =
      creditParts.length === 3
        ? creditParts.join("-")
        : creditParts.length === 1
        ? creditParts[0]
        : "3-0-0";
    const facultyRaw = facultyParts.join(" ").replace(/\s+/g, " ").trim();

    if (facultyRaw) {
      extractFacultyAbbreviationsFromText(facultyRaw, facultyLegend);
      registerDerivedFacultyInitialsFromNames(facultyRaw, facultyLegend);
    }

    const subj: TimetableSubject = {
      code: cleanCode,
      name,
      credits,
      faculty: facultyRaw || "Faculty",
    };

    if (!subjectMap.has(cleanCode)) {
      subjects.push(subj);
      subjectMap.set(cleanCode, subj);
      subjectMap.set(normalizeCodeKey(cleanCode), subj);
    }
  }

  return { subjects, subjectMap, facultyLegend };
}

/**
 * Splits column-bounded cells inside one (day, period) into either:
 * - Separate parallel batch entries (e.g. stacked P1/P2/P3/P4 practical rows), OR
 * - Combined horizontal/vertical split cards (e.g. top="L | SUB-CODE", bottom="FAC | ROOM", or "ECA-II" + "CSA").
 */
function parseSinglePeriodCells(params: {
  regions: ExcelCellRegion[];
  day: string;
  dayStart: number;
  dayEnd: number;
  periodCol: ExcelPeriodColumn;
  defaultRoom: string;
  subjectMap: Map<string, TimetableSubject>;
  facultyLegend: Record<string, string>;
  blockId: string;
  blockIndex: number;
  slotCounterRef: { value: number };
}): ExtractedPdfSlot[] {
  const {
    regions,
    day,
    dayStart,
    dayEnd,
    periodCol,
    defaultRoom,
    subjectMap,
    facultyLegend,
    blockId,
    blockIndex,
    slotCounterRef,
  } = params;

  if (regions.length === 0) return [];

  // Group regions by visual row index (sRow)
  const rowMap = new Map<number, ExcelCellRegion[]>();
  for (const reg of regions) {
    const list = rowMap.get(reg.sRow) || [];
    list.push(reg);
    rowMap.set(reg.sRow, list);
  }

  const orderedRows = Array.from(rowMap.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([rowIdx, regs]) => ({
      rowIdx,
      regs: [...regs].sort((a, b) => a.sCol - b.sCol),
      lineText: [...regs]
        .sort((a, b) => a.sCol - b.sCol)
        .map((r) => r.text)
        .join(" "),
    }));

  const hasBatchLabPrefix = (t: string) =>
    /^(?:<*-*\s*)?(?:P\s*\/?\s*[1-4]|T\s*\/?\s*[1-4])\s*\//i.test(preprocessExcelCellText(t));

  // If ANY row uses explicit slash lab/tutorial batch syntax (P/1/..., P1/..., T1/...), each row is an independent slot
  const rowHasExplicitBatch = orderedRows.filter((r) => hasBatchLabPrefix(r.lineText));

  const midRow = dayStart + Math.ceil((dayEnd - dayStart + 1) / 2);
  const topRows = orderedRows.filter((r) => r.rowIdx < midRow);
  const botRows = orderedRows.filter((r) => r.rowIdx >= midRow);

  const emitSlot = (rawJoined: string): ExtractedPdfSlot | null => {
    const prepped = preprocessExcelCellText(rawJoined, subjectMap);
    if (!prepped || /^LUNCH$/i.test(prepped)) return null;

    // Special case: bare "L" / "T1" without subject code -> flag missing subject code explicitly
    if (/^(?:L|T\s*[1-4]?)$/i.test(prepped)) {
      return {
        id: `${blockId}-slot-${++slotCounterRef.value}`,
        day,
        period: periodCol.period,
        startTime: periodCol.startTime,
        endTime: periodCol.endTime,
        subjectCode: "",
        subjectName: "",
        category: /^T/i.test(prepped) ? "Tutorial" : "Theory",
        batch: /^T([1-4])/i.test(prepped) ? `P${prepped.match(/^T([1-4])/i)![1]}` : "ALL",
        room: defaultRoom || "Room-TBD",
        sourcePage: blockIndex,
        rawCellText: rawJoined,
        confidence: "low",
        needsReview: true,
        reviewReason: `Incomplete lecture/tutorial entry "${rawJoined}" — subject code is missing.`,
      };
    }

    const parsed = parseStructuredCellEntry(
      prepped,
      defaultRoom,
      subjectMap,
      facultyLegend
    );

    if (!parsed.subjectCode && parsed.subjectName === prepped) {
      // Check if an unmapped bare code or pure non-academic text
    }

    return {
      id: `${blockId}-slot-${++slotCounterRef.value}`,
      day,
      period: periodCol.period,
      startTime: periodCol.startTime,
      endTime: periodCol.endTime,
      subjectCode: parsed.subjectCode,
      subjectName: parsed.subjectName,
      category: parsed.category,
      batch: parsed.batch,
      room: parsed.room,
      faculty: parsed.faculty,
      sourcePage: blockIndex,
      rawCellText: rawJoined,
      confidence: parsed.confidence,
      needsReview: parsed.needsReview,
      reviewReason: parsed.reviewReason,
    };
  };

  // Case 1: Stacked parallel batch labs/tutorials on separate rows (P1/P2/P3/P4)
  if (rowHasExplicitBatch.length >= 1 && (orderedRows.length > 1 || rowHasExplicitBatch.length === orderedRows.length)) {
    // Check if top row is T1/T2 + BIT-159 while bottom row is ONLY faculty initials (without batch/subject prefix)
    if (
      orderedRows.length === 2 &&
      rowHasExplicitBatch.length === 1 &&
      !hasBatchLabPrefix(orderedRows[1].lineText) &&
      !/[A-Z]{2,5}-?\d{2,4}/i.test(orderedRows[1].lineText)
    ) {
      const slot = emitSlot(`${orderedRows[0].lineText} ${orderedRows[1].lineText}`);
      return slot ? [slot] : [];
    }
    return orderedRows
      .map((r) => emitSlot(r.lineText))
      .filter((s): s is ExtractedPdfSlot => s !== null);
  }

  // Case 2: Standard 2x2 split Lecture/Tutorial/ECA card (top band + bottom band in one period column)
  if (topRows.length > 0 && botRows.length > 0) {
    // Verify topRows and botRows belong to ONE card (bottom does NOT introduce a second subject code)
    const botHasSubject = botRows.some((r) =>
      Boolean(findSubjectCodeInText(preprocessExcelCellText(r.lineText, subjectMap), subjectMap))
    );
    if (!botHasSubject) {
      const combined = `${topRows.map((r) => r.lineText).join(" ")} ${botRows
        .map((r) => r.lineText)
        .join(" ")}`.trim();
      const slot = emitSlot(combined);
      return slot ? [slot] : [];
    }
  }

  // Case 3: Fallback — join top/bottom or emit individual lines
  if (orderedRows.length === 1) {
    const slot = emitSlot(orderedRows[0].lineText);
    return slot ? [slot] : [];
  }

  return orderedRows
    .map((r) => emitSlot(r.lineText))
    .filter((s): s is ExtractedPdfSlot => s !== null);
}

/**
 * Parses an entire multi-sheet / multi-section university Excel (.xlsx/.xls) workbook,
 * preserving Excel merge spans, per-sheet diagnostics, stale/hidden sheet flags,
 * missing/ambiguous section detection, and cross-sheet conflict checks.
 */
export async function parseUniversityExcelWorkbook(
  buffer: Buffer,
  options?: {
    fileName?: string;
    fileSizeBytes?: number;
    defaultSession?: string;
    existingVersions?: PublishedTimetableVersion[];
  }
): Promise<UniversityPdfImportPreview> {
  const fileName = options?.fileName || "university-timetable.xlsx";
  const fileSizeBytes = options?.fileSizeBytes ?? buffer.length;
  const defaultSession = options?.defaultSession || "2026-27";
  const workbook = XLSX.read(buffer, { type: "buffer" });

  if (!workbook.SheetNames || workbook.SheetNames.length === 0) {
    throw new Error("Excel workbook contains no readable worksheets.");
  }

  const sheetMetaList = workbook.Workbook?.Sheets || [];
  const extractedTimetables: ExtractedPdfTimetable[] = [];
  const sheetDiagnostics: ExcelSheetDiagnostic[] = [];
  const parserIssues: PdfValidationIssue[] = [];
  let issueSeed = 1;
  const nextIssueId = () => `xlsx-iss-${issueSeed++}`;

  let globalBlockIndex = 0;

  for (let sheetIdx = 0; sheetIdx < workbook.SheetNames.length; sheetIdx++) {
    const sheetName = workbook.SheetNames[sheetIdx];
    const ws = workbook.Sheets[sheetName];
    const metaInfo = sheetMetaList[sheetIdx] as { Hidden?: number } | undefined;
    const isHidden = Boolean(metaInfo && (metaInfo.Hidden === 1 || metaInfo.Hidden === 2));

    const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: "" }) as any[][];
    const { coordToMerge } = buildMergeLookup(ws);

    // Find every "Day/Period" grid header row in this sheet
    const headerRowIndices: number[] = [];
    for (let r = 0; r < rows.length; r++) {
      const firstCell = String(rows[r]?.[0] || "").trim();
      const rowJoined = (rows[r] || []).map((c) => String(c || "").trim()).join(" ");
      if (
        /day\s*\/?\s*period/i.test(firstCell) ||
        (/day/i.test(firstCell) && /\bI\s*\(\s*\d{1,2}[:.]\d{2}/.test(rowJoined))
      ) {
        headerRowIndices.push(r);
      }
    }

    const sheetDiag: ExcelSheetDiagnostic = {
      sheetName,
      hidden: isHidden,
      blocksDetected: headerRowIndices.length,
      slotsExtracted: 0,
      sessions: [],
      semesters: [],
      branches: [],
      sections: [],
      status: headerRowIndices.length === 0 ? "empty" : "parsed",
      notes: [],
    };

    if (isHidden) {
      sheetDiag.notes.push("Worksheet is hidden in the Excel workbook.");
    }

    if (headerRowIndices.length === 0) {
      sheetDiag.notes.push("No recognizable Day/Period timetable grid header found in sheet.");
      sheetDiagnostics.push(sheetDiag);
      continue;
    }

    for (let bIdx = 0; bIdx < headerRowIndices.length; bIdx++) {
      globalBlockIndex++;
      const rHeader = headerRowIndices[bIdx];
      const prevHeader = bIdx > 0 ? headerRowIndices[bIdx - 1] : -1;

      // Determine block top row (start right after prior O/C Timetable or max 6 rows above Day/Period)
      let rBlockStart = Math.max(prevHeader + 1, rHeader - 6);
      for (let r = rHeader - 1; r >= Math.max(0, prevHeader + 1); r--) {
        const line = (rows[r] || []).map((c) => String(c || "").trim()).join(" ");
        if (/O\/C\s+Timetable/i.test(line)) {
          rBlockStart = r + 1;
          break;
        }
        if (/M\.?\s*M\.?\s*M\.?\s*University/i.test(line)) {
          rBlockStart = r;
          break;
        }
      }

      // Determine block bottom row (up to next block's MMM header or Day/Period - 6)
      const nextHeader = bIdx + 1 < headerRowIndices.length ? headerRowIndices[bIdx + 1] : rows.length;
      let rBlockEnd = bIdx + 1 < headerRowIndices.length ? Math.max(rHeader + 1, nextHeader - 6) : rows.length - 1;
      for (let r = rHeader + 1; r < nextHeader; r++) {
        const line = (rows[r] || []).map((c) => String(c || "").trim()).join(" ");
        if (/M\.?\s*M\.?\s*M\.?\s*University/i.test(line)) {
          rBlockEnd = r - 1;
          break;
        }
      }

      const headerLines: string[] = [];
      for (let r = rBlockStart; r < rHeader; r++) {
        const vals = (rows[r] || []).map((c) => String(c || "").trim()).filter(Boolean);
        if (vals.length > 0) headerLines.push(vals.join(" | "));
      }

      const scope = parseExcelBlockHeader(headerLines, defaultSession);
      const periodCols = parseExcelPeriodColumns(rows, coordToMerge, rHeader);
      const maxMappedCol = periodCols.reduce((mx, p) => Math.max(mx, p.colEnd), 0);

      // Locate day bands below rHeader
      const dayBands: { day: string; sRow: number; eRow: number }[] = [];
      for (let r = rHeader + 1; r <= rBlockEnd; r++) {
        const col0 = String(rows[r]?.[0] || "").trim();
        if (!col0) continue;
        if (/subject\s*code|o\/c\s*timetable/i.test(col0)) break;

        const dayMatch = normalizeExcelDayLabel(col0);
        if (dayMatch.day) {
          if (dayMatch.note) scope.notes.push(dayMatch.note);
          const m = coordToMerge.get(`${r},0`);
          const sRow = m ? m.s.r : r;
          const eRow = m ? m.e.r : r + 3;
          if (!dayBands.some((d) => d.day === dayMatch.day)) {
            dayBands.push({ day: dayMatch.day, sRow, eRow });
          }
          r = eRow;
        }
      }

      // Clamp any overlapping day band ends safely
      for (let i = 0; i < dayBands.length; i++) {
        if (i + 1 < dayBands.length && dayBands[i].eRow >= dayBands[i + 1].sRow) {
          dayBands[i].eRow = dayBands[i + 1].sRow - 1;
        }
      }

      const lastGridRow =
        dayBands.length > 0 ? dayBands[dayBands.length - 1].eRow : Math.min(rBlockEnd, rHeader + 24);
      const legend = parseExcelLegendRows(rows, coordToMerge, lastGridRow + 1, rBlockEnd);

      const blockId = `xlsx-tt-${globalBlockIndex}-${(scope.branchCode || sheetName)
        .toLowerCase()
        .replace(/[^a-z0-9]/g, "")}-${(scope.section || "unassigned")
        .toLowerCase()
        .replace(/[^a-z0-9]/g, "")}`;

      const slots: ExtractedPdfSlot[] = [];
      const slotCounterRef = { value: 0 };

      for (const band of dayBands) {
        const dayRegions = extractSheetBlockRegions(
          rows,
          coordToMerge,
          band.sRow,
          band.eRow,
          1,
          30
        ).filter((reg) => reg.sRow >= band.sRow && reg.sRow <= band.eRow);

        // Identify stray cells strictly outside mapped period columns (e.g. unlabelled extra column 17)
        const outsideRegions = dayRegions.filter((reg) => maxMappedCol > 0 && reg.sCol > maxMappedCol);
        if (outsideRegions.length > 0) {
          const textSummary = outsideRegions.map((r) => r.text).join(" / ");
          parserIssues.push({
            id: nextIssueId(),
            severity: "warning",
            category: "layout",
            message: `Sheet "${sheetName}" (${scope.branchCode || "?"} ${scope.section || ""} ${band.day}): Cell(s) found outside mapped Period I–${periodCols[periodCols.length - 1]?.period || "VII"} columns ("${textSummary}") — skipped rather than assigning an unverified period.`,
            timetableId: blockId,
            pageNumber: globalBlockIndex,
          });
        }

        // Partition regions covering multiple period columns vs single-period columns
        const multiPeriodRegs: { reg: ExcelCellRegion; overlapped: ExcelPeriodColumn[] }[] = [];
        const singlePeriodRegs = new Map<number, ExcelCellRegion[]>();

        for (const reg of dayRegions) {
          if (maxMappedCol > 0 && reg.sCol > maxMappedCol) continue;
          const overlapped = periodCols.filter(
            (pc) => reg.sCol <= pc.colEnd && reg.eCol >= pc.colStart
          );
          if (overlapped.length === 0) continue; // e.g., LUNCH column (col 9)

          if (overlapped.length >= 2) {
            multiPeriodRegs.push({ reg, overlapped });
          } else {
            const p = overlapped[0].period;
            const list = singlePeriodRegs.get(p) || [];
            list.push(reg);
            singlePeriodRegs.set(p, list);
          }
        }

        // Emit linked slots for multi-period practical/merged blocks
        for (const { reg, overlapped } of multiPeriodRegs) {
          const prepped = preprocessExcelCellText(reg.text, legend.subjectMap);
          if (!prepped || /^LUNCH$/i.test(prepped)) continue;
          const parsed = parseStructuredCellEntry(
            prepped,
            scope.room,
            legend.subjectMap,
            legend.facultyLegend
          );
          const groupId = `${blockId}-grp-${band.day}-${overlapped[0].period}-${++slotCounterRef.value}`;

          for (const pc of overlapped) {
            slots.push({
              id: `${blockId}-slot-${++slotCounterRef.value}`,
              day: band.day,
              period: pc.period,
              startTime: pc.startTime,
              endTime: pc.endTime,
              subjectCode: parsed.subjectCode,
              subjectName: parsed.subjectName,
              category: parsed.category,
              batch: parsed.batch,
              room: parsed.room,
              faculty: parsed.faculty,
              sourcePage: globalBlockIndex,
              rawCellText: reg.text,
              spanPeriods: overlapped.length,
              mergedGroupId: groupId,
              confidence: parsed.confidence,
              needsReview: parsed.needsReview,
              reviewReason: parsed.reviewReason,
            });
          }
        }

        // Emit slots for single-period columns
        for (const pc of periodCols) {
          const regs = singlePeriodRegs.get(pc.period);
          if (!regs || regs.length === 0) continue;
          const periodSlots = parseSinglePeriodCells({
            regions: regs,
            day: band.day,
            dayStart: band.sRow,
            dayEnd: band.eRow,
            periodCol: pc,
            defaultRoom: scope.room,
            subjectMap: legend.subjectMap,
            facultyLegend: legend.facultyLegend,
            blockId,
            blockIndex: globalBlockIndex,
            slotCounterRef,
          });
          slots.push(...periodSlots);
        }
      }

      const batchesDetected = Array.from(
        new Set(slots.map((s) => s.batch).filter((b) => b && b !== "ALL"))
      ).sort();
      const reviewReasons = Array.from(new Set(scope.notes));
      const requiresManualReview =
        scope.ambiguousScope ||
        scope.isOutdatedSession ||
        isHidden ||
        slots.length === 0 ||
        slots.some((s) => s.needsReview);

      const extractedTt: ExtractedPdfTimetable = {
        id: blockId,
        pageNumber: globalBlockIndex,
        pageNumbers: [globalBlockIndex],
        degree: scope.degree,
        branch: scope.branch,
        branchCode: scope.branchCode,
        section: scope.section,
        room: scope.room,
        session: scope.session,
        academicYear: scope.academicYear,
        semester: scope.semester,
        batches: batchesDetected.length > 0 ? batchesDetected : ["P1", "P2"],
        subjects: legend.subjects,
        facultyLegend: legend.facultyLegend,
        slots,
        scopeConfidence: scope.ambiguousScope ? "low" : "high",
        missingScopeFields: scope.missingScopeFields,
        requiresManualReview,
        reviewReasons,
        isPartialSchedule: false,
        importMode: "REPLACE_SCOPE",
        targetBatch: "ALL",
        layoutType: "standard_grid",
        rawHeaderText: `[Sheet: ${sheetName}${isHidden ? " (HIDDEN)" : ""}]\n${scope.rawHeaderText}`,
        sourceType: "xlsx",
        sourceSheetName: sheetName,
        sourceSheetHidden: isHidden,
        sourceBlockIndex: bIdx + 1,
        isOutdatedSession: scope.isOutdatedSession,
        ambiguousScope: scope.ambiguousScope,
      };

      extractedTimetables.push(extractedTt);

      // Update sheet diagnostic summary
      sheetDiag.slotsExtracted += slots.length;
      if (scope.session && !sheetDiag.sessions.includes(scope.session)) sheetDiag.sessions.push(scope.session);
      if (scope.semester && !sheetDiag.semesters.includes(scope.semester)) sheetDiag.semesters.push(scope.semester);
      if (scope.branchCode && !sheetDiag.branches.includes(scope.branchCode)) sheetDiag.branches.push(scope.branchCode);
      if (scope.section && !sheetDiag.sections.includes(scope.section)) sheetDiag.sections.push(scope.section);
      if (scope.notes.length > 0) {
        scope.notes.forEach((n) => {
          if (!sheetDiag.notes.includes(n)) sheetDiag.notes.push(n);
        });
      }
    }

    // Derive overall sheet diagnostic status
    const sheetBlocks = extractedTimetables.filter((t) => t.sourceSheetName === sheetName);
    if (sheetBlocks.some((b) => b.isOutdatedSession) && sheetDiag.slotsExtracted === 0) {
      sheetDiag.status = "stale_empty";
    } else if (sheetBlocks.some((b) => b.isOutdatedSession)) {
      sheetDiag.status = "stale";
    } else if (sheetDiag.slotsExtracted === 0) {
      sheetDiag.status = "empty";
    } else if (sheetBlocks.some((b) => b.ambiguousScope)) {
      sheetDiag.status = "ambiguous";
    } else {
      sheetDiag.status = "parsed";
    }
    sheetDiagnostics.push(sheetDiag);
  }

  // Coverage analysis: never fabricate missing sections; explicitly surface absent sections / stale sheets
  const coverageWarnings: string[] = [];
  for (const diag of sheetDiagnostics) {
    if (diag.status === "stale_empty" || diag.status === "stale") {
      const desc = `Worksheet "${diag.sheetName}"${diag.hidden ? " [HIDDEN]" : ""} is outdated (Session ${diag.sessions.join(", ") || "Unknown"}, ${diag.semesters.join(", ") || "Unknown Sem"}) with ${diag.slotsExtracted} class slots and was flagged as non-publishable.`;
      coverageWarnings.push(desc);
    }
  }

  // Check expected IT section coverage vs current sheets (explicit guard for missing IT SEC-B or stale IT sheets)
  const currentItBlocks = extractedTimetables.filter(
    (t) =>
      t.branchCode === "IT" &&
      !t.isOutdatedSession &&
      t.slots.length > 0 &&
      t.section
  );
  const currentItSections = new Set(currentItBlocks.map((t) => normalizeSection(t.section)));
  if (
    extractedTimetables.some((t) => t.branchCode === "IT") &&
    !currentItSections.has("SEC-B")
  ) {
    const msg =
      "Missing Section Coverage: No current (active-session) IT SEC-B schedule was found in this workbook (only stale/other sections exist). SEC-B will NOT be assumed or fabricated.";
    coverageWarnings.push(msg);
    parserIssues.push({
      id: nextIssueId(),
      severity: "warning",
      category: "scope",
      field: "section",
      message: msg,
    });
  }

  // Validate all extracted scopes cleanly through shared validator
  const validation = validateUniversityPdfImport(
    extractedTimetables,
    options?.existingVersions || []
  );

  // Merge non-duplicating parser issues
  const allIssues = [...parserIssues, ...validation.issues];
  const errCount = allIssues.filter((i) => i.severity === "error").length;
  const warnCount = allIssues.filter((i) => i.severity === "warning").length;
  const infoCount = allIssues.filter((i) => i.severity === "info").length;

  const sheetStatuses = validation.enrichedTimetables.map((tt) => {
    const blockErrs = allIssues.filter((i) => i.timetableId === tt.id && i.severity === "error").length;
    return {
      pageNumber: tt.pageNumber,
      status: (blockErrs > 0 ? "error" : tt.requiresManualReview ? "manual_review" : "parsed") as
        | "parsed"
        | "manual_review"
        | "error"
        | "empty",
      timetablesDetected: 1,
      entriesExtracted: tt.slots.length,
      isScanned: false,
      message: `${tt.sourceSheetName || "Sheet"} — ${tt.branchCode || "?"} ${tt.section || "(Missing Section)"} (${tt.session} ${tt.semester})`,
      pageWidth: 1000,
      pageHeight: 800,
    };
  });

  return {
    importSessionId: crypto.randomUUID(),
    fileName,
    fileSizeBytes,
    extractedAt: new Date().toISOString(),
    totalPages: validation.enrichedTimetables.length,
    pagesProcessed: validation.enrichedTimetables.length,
    pageStatuses: sheetStatuses,
    timetables: validation.enrichedTimetables,
    issues: allIssues,
    summary: {
      ...validation.summary,
      errorCount: errCount,
      warningCount: warnCount,
      infoCount,
    },
    sourceType: "xlsx",
    sheetDiagnostics,
    coverageWarnings,
  };
}
