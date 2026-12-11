import crypto from "crypto";
import path from "path";
import { pathToFileURL } from "url";
import {
  AttendanceCategory,
  ExtractedPdfSlot,
  ExtractedPdfTimetable,
  NormalizedBoundingBox,
  PdfImportBatchSummaryGroup,
  PdfPageExtractionStatus,
  PdfValidationIssue,
  PublishedTimetableVersion,
  TimetableSubject,
  UniversityPdfImportPreview,
  UniversityPdfImportSummary,
} from "@/types";
import {
  BRANCH_NAMES_MAP,
  BRANCH_SECTIONS_MAP,
  UNIVERSITY_DATABASE,
  normalizeSection,
} from "@/data/extractedTimetables";
import {
  defaultSemesterForYear,
  normalizeAcademicYear,
  normalizeBranchCode,
} from "@/lib/studentImportTypes";
import { ensureNodePdfGeometryGlobals } from "@/lib/pdfNodePolyfills";

export const STANDARD_DAYS = [
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

export const PERIOD_TIME_DEFAULTS: Record<number, { startTime: string; endTime: string; roman: string }> = {
  1: { startTime: "09:10", endTime: "10:00", roman: "I" },
  2: { startTime: "10:00", endTime: "10:50", roman: "II" },
  3: { startTime: "10:50", endTime: "11:40", roman: "III" },
  4: { startTime: "11:40", endTime: "12:30", roman: "IV" },
  5: { startTime: "14:00", endTime: "14:45", roman: "V" },
  6: { startTime: "14:45", endTime: "15:30", roman: "VI" },
  7: { startTime: "15:30", endTime: "16:15", roman: "VII" },
  8: { startTime: "16:15", endTime: "17:00", roman: "VIII" },
};

const EXTENDED_BRANCH_ALIASES: Record<string, string> = {
  cse: "CSE",
  "computer science": "CSE",
  "computer sc": "CSE",
  "computer sc & engineering": "CSE",
  "computer sc. & engineering": "CSE",
  "computer science & engineering": "CSE",
  "computer science and engineering": "CSE",
  it: "IT",
  "information technology": "IT",
  ece: "ECE",
  "electronics & comm": "ECE",
  "electronics & comm.": "ECE",
  "electronics & comm. engineering": "ECE",
  "electronics and communication": "ECE",
  "electronics and communication engineering": "ECE",
  "electronics & communication engineering": "ECE",
  "ece(iot)": "ECE(IOT)",
  "ece (iot)": "ECE(IOT)",
  "ece,ece(iot)": "ECE(IOT)",
  iot: "ECE(IOT)",
  "internet of things": "ECE(IOT)",
  ee: "EE",
  "electrical engineering": "EE",
  "electrical engg": "EE",
  me: "ME",
  "mechanical engineering": "ME",
  "mechanical engg": "ME",
  ce: "CE",
  "civil engineering": "CE",
  "civil engg": "CE",
  che: "CHE",
  "chemical engineering": "CHE",
  "chemical engg": "CHE",
  bba: "BBA",
  "bachelor of business administration": "BBA",
  pharm: "PHARM",
  "b.pharm": "PHARM",
  "b pharm": "PHARM",
  pharmacy: "PHARM",
  mca: "MCA",
  "master of computer applications": "MCA",
  mba: "MBA",
};

const ROMAN_TO_NUM: Record<string, number> = {
  I: 1,
  II: 2,
  III: 3,
  IV: 4,
  V: 5,
  VI: 6,
  VII: 7,
  VIII: 8,
  IX: 9,
  X: 10,
};

const NUM_TO_ROMAN: Record<number, string> = {
  1: "I",
  2: "II",
  3: "III",
  4: "IV",
  5: "V",
  6: "VI",
  7: "VII",
  8: "VIII",
};

export interface PdfExtractionProgress {
  stage: "loading" | "extracting" | "validating" | "complete";
  pageNumber: number;
  totalPages: number;
  timetablesDetected: number;
  entriesExtracted: number;
  pagesRequiringReview: number;
  message: string;
}

interface PositionedTextItem {
  str: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

interface VectorRectBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
  fillColor: string;
  isFilled: boolean;
}

interface PeriodColumnAnchor {
  period: number;
  xCenter: number;
  xHeaderLeft: number;
  xHeaderRight: number;
  xLeft: number;
  xRight: number;
  startTime: string;
  endTime: string;
}

interface DayRowBand {
  day: string;
  yCenter: number;
  yTop: number;
  yBottom: number;
}

// -----------------------------------------------------------------------------
// Matrix & Geometry Helpers for pdfjs-dist Vector Operators
// -----------------------------------------------------------------------------

function multiplyMatrix(m1: number[], m2: number[]): number[] {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

function applyMatrix(x: number, y: number, m: number[]): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

function normalizeColorHex(color: unknown): string {
  if (typeof color === "string") return color.toLowerCase();
  if (Array.isArray(color) && color.length >= 3) {
    const [r, g, b] = color.map((v) => Math.max(0, Math.min(255, Math.round(Number(v) || 0))));
    return `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b.toString(16).padStart(2, "0")}`;
  }
  return "#000000";
}

function isColoredCellFill(hex: string): boolean {
  const c = hex.toLowerCase();
  return c !== "#000000" && c !== "#ffffff" && c !== "#fff" && c !== "#000" && c.startsWith("#");
}

let cachedPdfJsPromise: Promise<any> | null = null;

async function loadPdfJs() {
  if (!cachedPdfJsPromise) {
    cachedPdfJsPromise = (async () => {
      // Ensure spec-compliant DOMMatrix/DOMPoint/DOMRect globals exist in Node before pdf.mjs evaluates SCALE_MATRIX
      await ensureNodePdfGeometryGlobals();

      const pdfjsLib: any = await import("pdfjs-dist/legacy/build/pdf.mjs");
      try {
        // Preload worker module explicitly so serverless file tracers bundle it and PDF.js uses main-thread fake worker cleanly
        const workerMod: any = await import("pdfjs-dist/legacy/build/pdf.worker.mjs");
        if (workerMod?.WorkerMessageHandler && !(globalThis as any).pdfjsWorker) {
          (globalThis as any).pdfjsWorker = workerMod;
        }
      } catch {
        // Fall back to workerSrc file resolution below
      }

      try {
        const workerPath = path.resolve(process.cwd(), "node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs");
        if (pdfjsLib.GlobalWorkerOptions) {
          pdfjsLib.GlobalWorkerOptions.workerSrc = pathToFileURL(workerPath).href;
        }
      } catch {
        // Fallback cleanly if workerSrc is already configured or disabled
      }
      return pdfjsLib;
    })();
  }

  return cachedPdfJsPromise.catch((err) => {
    cachedPdfJsPromise = null;
    throw err;
  });
}

async function extractPageFeatures(
  page: any,
  OPS: Record<string, number>
): Promise<{
  pageWidth: number;
  pageHeight: number;
  textItems: PositionedTextItem[];
  vectorBoxes: VectorRectBox[];
  hLines: { y: number; x1: number; x2: number }[];
  vLines: { x: number; y1: number; y2: number }[];
  hasImages: boolean;
}> {
  const vp = page.getViewport({ scale: 1.0 });
  const textContent = await page.getTextContent();
  const textItems: PositionedTextItem[] = [];

  for (const item of textContent.items || []) {
    if (!("str" in item)) continue;
    const trimmed = String(item.str || "").trim();
    if (!trimmed) continue;
    const x = item.transform?.[4] ?? 0;
    const rawY = item.transform?.[5] ?? 0;
    const y = vp.height - rawY;
    const width = Math.max(2, Number(item.width) || trimmed.length * 4.5);
    const height = Math.max(6, Number(item.height) || Math.abs(item.transform?.[3] || 9));
    textItems.push({ str: trimmed, x, y, width, height });
  }

  textItems.sort((a, b) => a.y - b.y || a.x - b.x);

  const ops = await page.getOperatorList();
  const OPS_REV: Record<number, string> = {};
  for (const [k, v] of Object.entries(OPS)) {
    OPS_REV[v] = k;
  }

  let ctm = [...vp.transform];
  const stack: { ctm: number[]; fillColor: string }[] = [];
  let fillColor = "#000000";
  const vectorBoxes: VectorRectBox[] = [];
  const hLines: { y: number; x1: number; x2: number }[] = [];
  const vLines: { x: number; y1: number; y2: number }[] = [];
  let hasImages = false;

  for (let i = 0; i < (ops.fnArray?.length || 0); i++) {
    const fnName = OPS_REV[ops.fnArray[i]];
    const args = ops.argsArray[i];

    if (fnName === "save") {
      stack.push({ ctm: [...ctm], fillColor });
    } else if (fnName === "restore") {
      const prev = stack.pop();
      if (prev) {
        ctm = prev.ctm;
        fillColor = prev.fillColor;
      }
    } else if (fnName === "transform" && Array.isArray(args)) {
      ctm = multiplyMatrix(ctm, args);
    } else if (fnName === "setFillRGBColor" && args) {
      fillColor = normalizeColorHex(args[0]);
    } else if (
      fnName === "paintImageXObject" ||
      fnName === "paintInlineImageXObject" ||
      fnName === "paintImageMaskXObject"
    ) {
      hasImages = true;
    } else if (fnName === "constructPath" && Array.isArray(args)) {
      const [subOpNum, pathData, minMax] = args;
      const subOpName = OPS_REV[subOpNum] || "";
      const arr = pathData && pathData[0] ? Array.from(pathData[0] as Iterable<number>) : [];

      // Parse explicit line segments from path primitives when small/medium
      let idx = 0;
      let curX = 0;
      let curY = 0;
      while (idx < arr.length) {
        const opCode = arr[idx];
        if (opCode === 0 && idx + 2 < arr.length) {
          // moveTo
          curX = arr[idx + 1];
          curY = arr[idx + 2];
          idx += 3;
        } else if (opCode === 1 && idx + 2 < arr.length) {
          // lineTo
          const nx = arr[idx + 1];
          const ny = arr[idx + 2];
          const [tx1, ty1] = applyMatrix(curX, curY, ctm);
          const [tx2, ty2] = applyMatrix(nx, ny, ctm);
          if (Math.abs(ty1 - ty2) <= 2 && Math.abs(tx1 - tx2) >= 10) {
            hLines.push({
              y: (ty1 + ty2) / 2,
              x1: Math.min(tx1, tx2),
              x2: Math.max(tx1, tx2),
            });
          } else if (Math.abs(tx1 - tx2) <= 2 && Math.abs(ty1 - ty2) >= 8) {
            vLines.push({
              x: (tx1 + tx2) / 2,
              y1: Math.min(ty1, ty2),
              y2: Math.max(ty1, ty2),
            });
          }
          curX = nx;
          curY = ny;
          idx += 3;
        } else if (opCode === 2 && idx + 6 < arr.length) {
          // curveTo
          curX = arr[idx + 5];
          curY = arr[idx + 6];
          idx += 7;
        } else if (opCode === 3) {
          // closePath
          idx += 1;
        } else if (opCode === 4 && idx + 4 < arr.length) {
          // rectangle
          const rx = arr[idx + 1];
          const ry = arr[idx + 2];
          const rw = arr[idx + 3];
          const rh = arr[idx + 4];
          const [tx1, ty1] = applyMatrix(rx, ry, ctm);
          const [tx2, ty2] = applyMatrix(rx + rw, ry + rh, ctm);
          const left = Math.min(tx1, tx2);
          const right = Math.max(tx1, tx2);
          const top = Math.min(ty1, ty2);
          const bottom = Math.max(ty1, ty2);
          const w = right - left;
          const h = bottom - top;
          if (w <= 3 && h >= 8) {
            vLines.push({ x: (left + right) / 2, y1: top, y2: bottom });
          } else if (h <= 3 && w >= 12) {
            hLines.push({ y: (top + bottom) / 2, x1: left, x2: right });
          } else if (w >= 18 && h >= 8 && w < vp.width * 0.96) {
            const isFilled = subOpName === "fill" || subOpName === "eoFill" || subOpName === "fillStroke";
            if (!isFilled || isColoredCellFill(fillColor)) {
              vectorBoxes.push({
                left,
                top,
                right,
                bottom,
                width: w,
                height: h,
                fillColor,
                isFilled,
              });
            }
          }
          idx += 5;
        } else {
          break;
        }
      }

      // Also check minMax bounding box when constructPath draws a single simple filled cell rect
      if (minMax && minMax.length >= 4 && arr.length <= 16) {
        const [x1, y1] = applyMatrix(minMax[0], minMax[1], ctm);
        const [x2, y2] = applyMatrix(minMax[2], minMax[3], ctm);
        const left = Math.min(x1, x2);
        const right = Math.max(x1, x2);
        const top = Math.min(y1, y2);
        const bottom = Math.max(y1, y2);
        const w = right - left;
        const h = bottom - top;

        if (w <= 3 && h >= 8) {
          vLines.push({ x: (left + right) / 2, y1: top, y2: bottom });
        } else if (h <= 3 && w >= 12) {
          hLines.push({ y: (top + bottom) / 2, x1: left, x2: right });
        } else if (w >= 20 && h >= 8 && w < vp.width * 0.95 && isColoredCellFill(fillColor)) {
          const exists = vectorBoxes.some(
            (b) => Math.abs(b.left - left) < 2 && Math.abs(b.top - top) < 2 && Math.abs(b.right - right) < 2
          );
          if (!exists) {
            vectorBoxes.push({
              left,
              top,
              right,
              bottom,
              width: w,
              height: h,
              fillColor,
              isFilled: true,
            });
          }
        }
      }
    }
  }

  return {
    pageWidth: vp.width,
    pageHeight: vp.height,
    textItems,
    vectorBoxes,
    hLines,
    vLines,
    hasImages,
  };
}

// -----------------------------------------------------------------------------
// Scope Inference Helpers (Year, Session, Semester, Branch, Section, Room)
// -----------------------------------------------------------------------------

export function normalizeRomanOrDigitSemester(raw?: string): string {
  if (!raw) return "";
  const cleaned = raw.trim().toUpperCase().replace(/^SEM(ESTER)?[\s:.\-]*/i, "").trim();
  if (ROMAN_TO_NUM[cleaned]) {
    const n = ROMAN_TO_NUM[cleaned];
    if (n >= 1 && n <= 8) return `Semester ${NUM_TO_ROMAN[n]}`;
  }
  const digitMatch = cleaned.match(/^([1-8])$/);
  if (digitMatch) {
    const n = parseInt(digitMatch[1], 10);
    return `Semester ${NUM_TO_ROMAN[n]}`;
  }
  return "";
}

export function inferYearFromSemester(semester: string): string {
  const upper = semester.toUpperCase();
  if (/\b(I|II|1|2)\b$/.test(upper)) return "1st Year";
  if (/\b(III|IV|3|4)\b$/.test(upper)) return "2nd Year";
  if (/\b(V|VI|5|6)\b$/.test(upper)) return "3rd Year";
  if (/\b(VII|VIII|7|8)\b$/.test(upper)) return "4th Year";
  return "";
}

export function parseBranchFromHeaderText(headerText: string): {
  degree: string;
  branch: string;
  branchCode: string;
  confidence: "high" | "medium" | "low";
} {
  let degree = "B.Tech";
  if (/\bB\.?\s*Pharm\b/i.test(headerText)) degree = "B.Pharm";
  else if (/\bBBA\b/i.test(headerText)) degree = "BBA";
  else if (/\bM\.?\s*Tech\b/i.test(headerText)) degree = "M.Tech";
  else if (/\bMCA\b/i.test(headerText)) degree = "MCA";
  else if (/\bMBA\b/i.test(headerText)) degree = "MBA";

  // Check explicit "Branch: ..." line first
  const branchLineMatch = headerText.match(/Branch\s*:\s*:?\s*([^\n|]+)/i);
  const candidate = (branchLineMatch ? branchLineMatch[1] : headerText).replace(/\s+/g, " ").trim();
  const candidateLower = candidate.toLowerCase();
  const normalizedHeader = headerText.replace(/\s+/g, " ");

  // Check ECE(IOT) specifically before generic ECE
  if (/ece\s*\(?\s*iot\s*\)?|internet\s+of\s+things/i.test(candidate)) {
    return {
      degree,
      branch: BRANCH_NAMES_MAP["ECE(IOT)"] || "ECE (Internet of Things)",
      branchCode: "ECE(IOT)",
      confidence: "high",
    };
  }

  for (const [alias, code] of Object.entries(EXTENDED_BRANCH_ALIASES)) {
    if (alias.length <= 3) {
      const rx = new RegExp(`\\b${alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
      if (rx.test(candidate)) {
        return {
          degree,
          branch: BRANCH_NAMES_MAP[code] || code,
          branchCode: code,
          confidence: "high",
        };
      }
    } else if (candidateLower.includes(alias)) {
      return {
        degree,
        branch: BRANCH_NAMES_MAP[code] || code,
        branchCode: code,
        confidence: "high",
      };
    }
  }

  // Fallback across whole headerText
  for (const [alias, code] of Object.entries(EXTENDED_BRANCH_ALIASES)) {
    if (alias.length > 3 && normalizedHeader.toLowerCase().includes(alias)) {
      return {
        degree,
        branch: BRANCH_NAMES_MAP[code] || code,
        branchCode: code,
        confidence: "medium",
      };
    }
  }

  // Extract parenthesized branch name ONLY when explicit Branch/Degree context exists and token is not short uppercase faculty initials like "(AKPE)"
  const parenMatch = candidate.match(/\(([^)]{3,40})\)/);
  if (
    parenMatch &&
    (/\b(?:Branch|Dept|Department|B\.?\s*Tech|M\.?\s*Tech|Engineering|Engg)\b/i.test(headerText) ||
      /\s/.test(parenMatch[1].trim()))
  ) {
    const rawName = parenMatch[1].trim();
    if (!/^[A-Z]{2,6}$/.test(rawName)) {
      const normalized = normalizeBranchCode(rawName);
      const derivedCode =
        normalized.length <= 10
          ? normalized
          : rawName
              .split(/\s+/)
              .filter((w) => !["and", "&", "of", "the", "engineering"].includes(w.toLowerCase()))
              .map((w) => w[0]?.toUpperCase() || "")
              .join("") || rawName.slice(0, 6).toUpperCase();
      return {
        degree,
        branch: rawName,
        branchCode: derivedCode,
        confidence: "medium",
      };
    }
  }

  return {
    degree,
    branch: "",
    branchCode: "",
    confidence: "low",
  };
}

function parseHeaderScope(
  headerItems: PositionedTextItem[],
  allPageItems: PositionedTextItem[]
): {
  degree: string;
  branch: string;
  branchCode: string;
  section: string;
  room: string;
  session: string;
  semester: string;
  academicYear: string;
  scopeConfidence: "high" | "medium" | "low";
  missingScopeFields: string[];
  notes: string[];
  rawHeaderText: string;
} {
  // Group header items by y line for clean parsing
  const sorted = [...headerItems].sort((a, b) => a.y - b.y || a.x - b.x);
  const lines: string[] = [];
  let curY = -999;
  let curLine: string[] = [];
  for (const it of sorted) {
    if (Math.abs(it.y - curY) > 6) {
      if (curLine.length > 0) lines.push(curLine.join(" "));
      curLine = [it.str];
      curY = it.y;
    } else {
      curLine.push(it.str);
    }
  }
  if (curLine.length > 0) lines.push(curLine.join(" "));
  const rawHeaderText = lines.join("\n");

  // Also check bottom footer items for session if missing in top header
  const fullText = allPageItems.map((i) => i.str).join(" ");

  // 1. Session
  const sessionMatch =
    rawHeaderText.match(/Session\s*[:\-]?\s*(20\d{2}\s*[-–]\s*\d{2,4})/i) ||
    fullText.match(/Session\s*[:\-]?\s*(20\d{2}\s*[-–]\s*\d{2,4})/i) ||
    rawHeaderText.match(/\b(202[4-9]-\d{2})\b/);
  const session = sessionMatch ? sessionMatch[1].replace(/\s+/g, "").replace("–", "-") : "2026-27";

  // 2. Semester
  let semester = "";
  const semMatch =
    rawHeaderText.match(/\bSem(?:ester)?\s*[:.\-]?\s*(VIII|VII|VI|IV|V|III|II|I|[1-8])\b/i) ||
    rawHeaderText.match(/\b(VIII|VII|VI|IV|V|III|II|I|[1-8])(?:st|nd|rd|th)?\s*Sem(?:ester)?\b/i);
  if (semMatch) {
    semester = normalizeRomanOrDigitSemester(semMatch[1]);
  }

  // 3. Academic Year
  let academicYear = "";
  const yearMatch = rawHeaderText.match(
    /\b(1st\s*Year|2nd\s*Year|3rd\s*Year|4th\s*Year|First\s*Year|Second\s*Year|Third\s*Year|Fourth\s*Year|Final\s*Year|Year\s*[:\-]?\s*[1-4]|(?:I|II|III|IV)\s*Year)\b/i
  );
  const notes: string[] = [];
  if (yearMatch) {
    const rawYr = yearMatch[1];
    if (/\bIV\b|final|4/i.test(rawYr)) academicYear = "4th Year";
    else if (/\bIII\b|3/i.test(rawYr)) academicYear = "3rd Year";
    else if (/\bII\b|2/i.test(rawYr)) academicYear = "2nd Year";
    else academicYear = normalizeAcademicYear(rawYr, "1st Year");
  } else if (semester) {
    academicYear = inferYearFromSemester(semester);
    if (academicYear) {
      notes.push(`Inferred Academic Year (${academicYear}) from ${semester}.`);
    }
  }

  // 4. Degree & Branch
  const branchInfo = parseBranchFromHeaderText(rawHeaderText);

  // 5. Section
  let section = "";
  const secMatch =
    rawHeaderText.match(/\bSEC(?:TION)?\s*[-:\s]?\s*([A-E])\b/i) ||
    rawHeaderText.match(/\bSection\s*[:\-]?\s*([A-E])\b/i);
  if (secMatch) {
    section = normalizeSection(secMatch[1]);
  } else if (branchInfo.branchCode) {
    const knownSections = BRANCH_SECTIONS_MAP[branchInfo.branchCode];
    if (knownSections && knownSections.length === 1) {
      section = knownSections[0];
      notes.push(`Defaulted single-section branch ${branchInfo.branchCode} to ${section}.`);
    }
  }

  // 6. Room (normalize TL204 -> TL-204, prioritize explicit Room label or Branch header line before scanning)
  let room = "";
  const normalizeHeaderRoom = (tok: string): string => {
    const clean = tok.trim().toUpperCase();
    const m = clean.match(/^(TL|LH|LT|CR|CL|CH|BB|LAB)-?(\d{1,4}[A-Z]?)$/i);
    if (m) return `${m[1].toUpperCase()}-${m[2].toUpperCase()}`;
    return clean;
  };
  const roomLabeledMatch = rawHeaderText.match(/Room\s*(?:No\.?|Number)?\s*[:\-]?\s*([A-Z]{1,5}-?\d{2,4}[A-Z]?)/i);
  if (roomLabeledMatch) {
    room = normalizeHeaderRoom(roomLabeledMatch[1]);
  } else {
    const branchOrSemLine = lines.find((l) => /\b(?:Branch|Sem(?:ester)?)\s*:/i.test(l));
    const roomSearchTarget = branchOrSemLine ? `${branchOrSemLine}\n${rawHeaderText}` : rawHeaderText;
    const standaloneRoomMatch = roomSearchTarget.match(/\b(TL-?\d{2,4}|LH-?\d{2,4}|LT-?\d{1,3}|CR-?\d{2,4}|L-?\d{2,4}|CH-?\d{2,4})\b/i);
    if (standaloneRoomMatch) {
      room = normalizeHeaderRoom(standaloneRoomMatch[1]);
    }
  }

  const missingScopeFields: string[] = [];
  if (!branchInfo.branchCode) missingScopeFields.push("branchCode");
  if (!semester) {
    if (academicYear) {
      semester = defaultSemesterForYear(academicYear);
      notes.push(`Defaulted Semester to ${semester} for ${academicYear}.`);
    } else {
      missingScopeFields.push("semester");
    }
  }
  if (!academicYear) missingScopeFields.push("academicYear");
  if (!section) missingScopeFields.push("section");

  let scopeConfidence: "high" | "medium" | "low" = branchInfo.confidence;
  if (missingScopeFields.length > 0) {
    scopeConfidence = "low";
  } else if (branchInfo.confidence === "high" && section && semester && academicYear) {
    scopeConfidence = "high";
  } else {
    scopeConfidence = "medium";
  }

  return {
    degree: branchInfo.degree,
    branch: branchInfo.branch,
    branchCode: branchInfo.branchCode,
    section,
    room: room || "TBD",
    session,
    semester,
    academicYear,
    scopeConfidence,
    missingScopeFields,
    notes,
    rawHeaderText,
  };
}

// -----------------------------------------------------------------------------
// Legend Parser (Subject Codes, Names, Credits, Faculty Abbreviations)
// -----------------------------------------------------------------------------

function dedupeOrderedStrings(parts: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of parts) {
    const clean = raw.replace(/\s+/g, " ").trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

export function registerDerivedFacultyInitialsFromNames(
  facultyRaw: string,
  legend: Record<string, string>
) {
  const names = facultyRaw
    .split(/[/,&+]+/)
    .map((n) => n.replace(/\([^)]*\)/g, "").trim())
    .filter((n) => n.length >= 4 && /[A-Za-z]{2,}/.test(n));

  const candidateMap = new Map<string, Set<string>>();
  for (const fullName of names) {
    const stripped = fullName
      .replace(/^(?:Dr|Mr|Mrs|Ms|Miss|Prof|Km)\.?\s+/gi, "")
      .trim();
    const words = stripped
      .split(/\s+/)
      .map((w) => w.replace(/[^A-Za-z]/g, ""))
      .filter((w) => w.length > 0);
    if (words.length < 2) continue;

    const derived = new Set<string>();
    // Standard First+Last / First+Middle+Last initials: e.g. Smriti Ojha -> SO, Pratik Kumar Vishwakarma -> PKV
    derived.add(words.map((w) => w[0].toUpperCase()).join(""));
    if (words.length >= 3) {
      derived.add(`${words[0][0]}${words[words.length - 1][0]}`.toUpperCase());
    }
    // Common Dr/Mr prefix initial convention e.g. "Dr Saba Parveen" -> DSP
    if (/^Dr\.?\s+/i.test(fullName)) {
      derived.add(`D${words.map((w) => w[0].toUpperCase()).join("")}`);
    }

    for (const abbr of derived) {
      if (abbr.length < 2 || abbr.length > 4) continue;
      if (!candidateMap.has(abbr)) candidateMap.set(abbr, new Set());
      candidateMap.get(abbr)!.add(fullName);
    }
  }

  for (const [abbr, matchedNames] of candidateMap.entries()) {
    if (!legend[abbr] && matchedNames.size === 1) {
      legend[abbr] = Array.from(matchedNames)[0];
    }
  }
}

export function normalizeCodeKey(code: string): string {
  return code.trim().toUpperCase().replace(/[\s\-_]+/g, "");
}

export function extractFacultyAbbreviationsFromText(facultyText: string, legend: Record<string, string>) {
  // Pattern 1: "Dr. Mohammad Hasan (MH) & Miss. Uzma Faiz (UF)"
  const parenRegex = /([A-Za-z.\s']+?)\s*\(([A-Za-z]{2,6})\)/g;
  let m: RegExpExecArray | null;
  while ((m = parenRegex.exec(facultyText)) !== null) {
    const rawName = m[1]
      .replace(/^[\s&+,/]+|[\s&+,/]+$/g, "")
      .replace(/^(?:THEORY(?:\s+AND\s+PRACTICAL)?|PRACTICAL)(?:\s+\d+)*/i, "")
      .replace(/^\d+(?:\s+\d+)*\s+/, "")
      .trim();
    const abbr = m[2].trim().toUpperCase();
    if (rawName.length >= 3 && abbr.length >= 2) {
      legend[abbr] = rawName;
    }
  }

  // Pattern 2: "TK = MS. TANYA KUMARI", "GY= MS. GARIMA YADAV", "SP-DR.SUSHAMA PANDEY", "SG-DR.SHIVANGI GAUTAM"
  const eqRegex = /(?:^|[/,;.]\s*|\s+)([A-Z]{2,5})\s*(?:=|-)\s*((?:Dr|Prof|Mr|Mrs|Ms|Miss|Km)\.?\s*[A-Za-z.\s']+?)(?=(?:\s+[A-Z]{2,5}\s*(?:=|-)|[/,;]|$))/gi;
  while ((m = eqRegex.exec(facultyText)) !== null) {
    const abbr = m[1].trim().toUpperCase();
    const rawName = m[2].replace(/\s+/g, " ").replace(/[.]+$/, "").trim();
    if (abbr.length >= 2 && rawName.length >= 4 && !legend[abbr]) {
      legend[abbr] = rawName;
    }
  }
}

const ROOM_PREFIX_REGEX = /^(TL|LH|LT|CR|CL|I?TRC|CH|BB|L|LAB)-?\d{1,4}[A-Z]?$/i;

function isRoomCodeToken(token: string): boolean {
  return ROOM_PREFIX_REGEX.test(token.trim().replace(/^\/+/, ""));
}

export function normalizeExtractedRoomToken(rawRoom: string): string {
  const cleaned = rawRoom.trim().replace(/^\/+/, "").replace(/\s+/g, " ");
  const trcMatch = cleaned.match(/^(?:I?TRC)-?0*(\d{1,3})([A-Z]?)$/i);
  if (trcMatch) {
    const num = trcMatch[1].padStart(2, "0");
    return `ITRC-${num}${trcMatch[2].toUpperCase()}`;
  }
  const stdMatch = cleaned.match(/^(TL|CL|LH|LT|CH|CR|BB|LAB)-?(\d{1,4}[A-Z]?)$/i);
  if (stdMatch) {
    const prefix = stdMatch[1].toUpperCase();
    return `${prefix}-${stdMatch[2].toUpperCase()}`;
  }
  if (/^\d{3}$/.test(cleaned)) return cleaned;
  return cleaned;
}

const CELL_ROOM_REGEX =
  /(?:^|[\s/])((?:TL|CL|LH|LT|CH|CR|BB|L)-?\d{3}[A-Z]?|(?:TL|CL|LH|LT|CH|CR|BB|L)-\d{2,4}[A-Z]?|(?:I?TRC)-?\d{1,4}[A-Z]?|LAB-?\d{1,4}|(?:p['’]?ceutic|micro|chemistry|physics|hap|[A-Za-z]+)\s*Lab(?:\s*(?:GF|FF|SF))?)(?=$|[\s/,]|[A-Za-z]{2,5}(?:$|[\s/,]))/i;

export function extractRoomFromCellText(text: string): { room: string; rawMatchText: string } {
  const m = text.match(CELL_ROOM_REGEX);
  if (!m) return { room: "", rawMatchText: "" };
  const rawTok = m[1].trim();
  return {
    room: normalizeExtractedRoomToken(rawTok),
    rawMatchText: rawTok,
  };
}

export function findSubjectCodeInText(text: string, subjectMap?: Map<string, TimetableSubject>): string {
  const regex = /(?:^|[\s\/\-–:]|[PT]\/?[1-4])([A-Z]{2,5}-?[A-Z]?\d{2,4}[A-Z]{0,2})\b/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(text)) !== null) {
    const candidate = m[1].toUpperCase();
    if (isRoomCodeToken(candidate)) continue;
    // Prefer exact match in legend if available
    if (subjectMap && (subjectMap.has(candidate) || subjectMap.has(normalizeCodeKey(candidate)))) {
      return candidate;
    }
  }
  regex.lastIndex = 0;
  while ((m = regex.exec(text)) !== null) {
    const candidate = m[1].toUpperCase();
    if (!isRoomCodeToken(candidate)) {
      return candidate;
    }
  }
  // Handle concatenated subject code + faculty initials (e.g., "BPT111PGS" when "BPT111P" is in subjectMap)
  if (subjectMap && subjectMap.size > 0) {
    const tokens = text.split(/[^A-Za-z0-9-]+/).filter(Boolean);
    for (const tok of tokens) {
      const upperTok = tok.toUpperCase();
      if (isRoomCodeToken(upperTok)) continue;
      for (const subj of subjectMap.values()) {
        const cleanCode = subj.code.toUpperCase();
        if (upperTok.startsWith(cleanCode) && upperTok.length > cleanCode.length && upperTok.length <= cleanCode.length + 4) {
          const suffix = upperTok.slice(cleanCode.length);
          if (/^[A-Z]{1,4}$/.test(suffix)) {
            return subj.code;
          }
        }
      }
    }
  }
  return "";
}

function parsePageLegend(
  legendItems: PositionedTextItem[]
): {
  subjects: TimetableSubject[];
  subjectMap: Map<string, TimetableSubject>;
  facultyLegend: Record<string, string>;
} {
  const subjects: TimetableSubject[] = [];
  const subjectMap = new Map<string, TimetableSubject>();
  const facultyLegend: Record<string, string> = {};

  if (legendItems.length === 0) {
    return { subjects, subjectMap, facultyLegend };
  }

  // Group legend items into rows by y coordinate
  const sorted = [...legendItems].sort((a, b) => a.y - b.y || a.x - b.x);
  const rows: PositionedTextItem[][] = [];
  let currentRow: PositionedTextItem[] = [];
  let rowY = -999;

  for (const item of sorted) {
    if (/O\/C\s*Timetable|Dean\s*UGS|M\.M\.M\.|Session\s*20\d{2}|Head\s*(?:of|,)/i.test(item.str)) continue;
    if (Math.abs(item.y - rowY) > 6) {
      if (currentRow.length > 0) rows.push(currentRow);
      currentRow = [item];
      rowY = item.y;
    } else {
      currentRow.push(item);
    }
  }
  if (currentRow.length > 0) rows.push(currentRow);

  const codePattern = /^([A-Z]{2,5}[-\s]?[A-Z]?\d{2,4}[A-Z]{0,2})$/;

  for (const row of rows) {
    // Sort horizontally left-to-right BEFORE inspecting row[0] so faculty lines 1px higher don't displace the code!
    row.sort((a, b) => a.x - b.x);
    const rowFullText = row.map((r) => r.str).join(" ").trim();
    const colonLegendMatch = rowFullText.match(
      /^([A-Z]{2,5}[-\s]?[A-Z]?\d{2,4}[A-Z]{0,2})\s*[:\-–]\s*(.+)$/
    );
    if (colonLegendMatch) {
      const code = colonLegendMatch[1].trim().replace(/\s+/g, "").toUpperCase();
      if (!isRoomCodeToken(code)) {
        const rhs = colonLegendMatch[2].trim();
        const dashSplit = rhs.split(/\s+(?:—|–|--|-)\s+/);
        const name = (dashSplit[0] || code).trim();
        const facultyRaw = (dashSplit.slice(1).join(" - ") || "").trim();
        if (facultyRaw) {
          extractFacultyAbbreviationsFromText(facultyRaw, facultyLegend);
        }
        const subj: TimetableSubject = {
          code,
          name,
          credits: "3-0-0",
          faculty: facultyRaw || "Faculty",
        };
        if (!subjectMap.has(code)) {
          subjects.push(subj);
          subjectMap.set(code, subj);
          subjectMap.set(normalizeCodeKey(code), subj);
        }
        continue;
      }
    }

    const codeItemIdx = row.findIndex((r) => {
      const tok = r.str.trim().replace(/:$/, "").replace(/\s+/g, "");
      return r.x < 310 && codePattern.test(tok) && !isRoomCodeToken(tok);
    });
    if (codeItemIdx === -1) {
      // Check standalone "ABBR + ABBR2" -> "Name1 + Name2" or "Name (ABBR)" or "ABBR = Name" line in legend
      extractFacultyAbbreviationsFromText(rowFullText, facultyLegend);
      continue;
    }

    const code = row[codeItemIdx].str.trim().replace(/:$/, "").replace(/\s+/g, "").toUpperCase();
    const before = row.slice(0, codeItemIdx);
    const rest = row.slice(codeItemIdx + 1);
    const isSwappedColumnOrder =
      before.some((b) => /[A-Za-z]{3,}/.test(b.str) && !/^[0-6]$/.test(b.str.trim())) &&
      row[codeItemIdx].x >= 120;

    // Support both standard (Code | Subject Name | Type | L T P | Faculty)
    // and swapped arrangement (Subject Name | Code | Cr | Type | L T P | Faculty, e.g. EE SEC-A / SEC-B)
    const nameParts: string[] = [];
    const creditParts: string[] = [];
    const facultyParts: string[] = [];
    const isLegendTypeToken = (s: string) =>
      /^(?:THEORY(?:\s+AND\s+PRACTICAL)?|PRACTICAL|AND)$/i.test(s.trim());

    if (isSwappedColumnOrder) {
      for (const b of before) {
        if (!/^[0-6]$/.test(b.str.trim()) && !isLegendTypeToken(b.str)) {
          nameParts.push(b.str);
        }
      }
    }

    for (const item of rest) {
      const trimmedStr = item.str.trim();
      const looksLikeFacultyList =
        /\b(?:Dr|Mr|Mrs|Ms|Miss|Prof)\.?\s+[A-Za-z]/i.test(trimmedStr) &&
        (trimmedStr.includes("/") || trimmedStr.includes("+"));
      const multiCreditMatch = trimmedStr.match(/^([0-6])\s+([0-6])\s+([0-6])$/);
      if (multiCreditMatch && creditParts.length === 0) {
        creditParts.push(multiCreditMatch[1], multiCreditMatch[2], multiCreditMatch[3]);
      } else if (/^[0-6]$/.test(trimmedStr) && item.x >= 200 && item.x <= 460 && creditParts.length < 3) {
        // In swapped legends (e.g. EE), a standalone total-credit digit sits around x=273 BEFORE L T P at x>=420;
        // in standard legends, a standalone total-credit digit before "THEORY"/"PRACTICAL" sits at x < 260
        if (isSwappedColumnOrder && item.x < 340) continue;
        if (!isSwappedColumnOrder && item.x < 245 && rest.some((r) => isLegendTypeToken(r.str))) continue;
        creditParts.push(trimmedStr);
      } else if (isLegendTypeToken(trimmedStr)) {
        continue;
      } else if (!isSwappedColumnOrder && item.x < 275 && creditParts.length === 0 && !looksLikeFacultyList) {
        nameParts.push(item.str);
      } else {
        facultyParts.push(item.str);
      }
    }

    const name = dedupeOrderedStrings(nameParts).join(" ").trim() || code;
    const credits = creditParts.length === 3 ? creditParts.join("-") : "3-0-0";
    const facultyRaw = dedupeOrderedStrings(facultyParts).join(" ").trim();

    if (facultyRaw) {
      extractFacultyAbbreviationsFromText(facultyRaw, facultyLegend);

      // Handle "BKP  Prof. B.K. Pandey" (standalone uppercase abbr cell paired with faculty name)
      if (facultyParts.length >= 2 && /^[A-Z]{2,5}$/.test(facultyParts[0].trim())) {
        const loneAbbr = facultyParts[0].trim().toUpperCase();
        const loneName = facultyParts.slice(1).join(" ").trim();
        if (!facultyLegend[loneAbbr] && /\b(?:Dr|Prof|Mr|Mrs|Ms|Miss)\b/i.test(loneName)) {
          facultyLegend[loneAbbr] = loneName;
        }
      }

      // Handle "NiH + AK  Ms. Niharika Singh + Mr. Anand Kumar"
      const plusSplit = facultyParts.filter((p) => p.includes("+") || p.includes("/"));
      if (plusSplit.length >= 2) {
        const abbrs = plusSplit[0].split(/[+/]/).map((s) => s.trim().toUpperCase()).filter((s) => /^[A-Z]{2,6}$/.test(s));
        const names = plusSplit[1].split(/[+/]/).map((s) => s.trim()).filter(Boolean);
        if (abbrs.length === names.length && abbrs.length > 0) {
          abbrs.forEach((abbr, idx) => {
            if (!facultyLegend[abbr]) facultyLegend[abbr] = names[idx];
          });
        }
      }
    }

    const subj: TimetableSubject = {
      code,
      name,
      credits,
      faculty: facultyRaw || "Faculty",
    };

    if (!subjectMap.has(code)) {
      subjects.push(subj);
      subjectMap.set(code, subj);
      subjectMap.set(normalizeCodeKey(code), subj);
    }
  }

  // Secondary legend enrichment: derive unambiguous initials for legend tables that omit "(ABBR)" markers
  for (const subj of subjects) {
    if (subj.faculty && subj.faculty !== "Faculty") {
      registerDerivedFacultyInitialsFromNames(subj.faculty, facultyLegend);
    }
  }

  return { subjects, subjectMap, facultyLegend };
}

// -----------------------------------------------------------------------------
// Grid Header & Row Boundary Detection
// -----------------------------------------------------------------------------

function detectPeriodColumns(
  headerRowItems: PositionedTextItem[],
  pageWidth: number
): PeriodColumnAnchor[] {
  const anchors: { period: number; xCenter: number; xLeft: number; xRight: number; startTime: string; endTime: string }[] = [];

  // Regex matching period headings like "I (9.10-10.00)", "III (10.50-11.40)", "VIII (4:15-5:00)", "P1", "1 (9:00-10:00)"
  const tokenRegex =
    /\b(VIII|VII|VI|IV|V|III|II|I|P[1-8]|[1-8])\s*\(\s*(\d{1,2}[:.]\d{2})\s*[-–]\s*(\d{1,2}[:.]\d{2})\s*\)/gi;

  for (const item of headerRowItems) {
    if (/Day\/Period/i.test(item.str)) continue;
    const matches = Array.from(item.str.matchAll(tokenRegex));
    if (matches.length >= 1) {
      const totalChars = Math.max(1, item.str.length);
      for (const m of matches) {
        const label = m[1].toUpperCase().replace(/^P/, "");
        const pNum = ROMAN_TO_NUM[label] || parseInt(label, 10);
        if (!pNum || pNum < 1 || pNum > 8) continue;
        const startIdx = m.index ?? 0;
        const endIdx = startIdx + m[0].length;
        const fracStart = startIdx / totalChars;
        const fracEnd = endIdx / totalChars;
        const subLeft = item.x + fracStart * item.width;
        const subRight = item.x + fracEnd * item.width;
        const startTime = m[2].replace(".", ":").padStart(5, "0");
        const endTime = m[3].replace(".", ":").padStart(5, "0");

        if (!anchors.some((a) => a.period === pNum)) {
          anchors.push({
            period: pNum,
            xCenter: (subLeft + subRight) / 2,
            xLeft: subLeft,
            xRight: subRight,
            startTime,
            endTime,
          });
        }
      }
      continue;
    }

    // Fallback: standalone Roman numeral or P1..P8 or "Period I".."Period VIII" header item
    const simpleMatch = item.str.match(/^(?:Period\s*)?(VIII|VII|VI|IV|V|III|II|I|P[1-8])$/i);
    if (simpleMatch) {
      const label = simpleMatch[1].toUpperCase().replace(/^P/, "");
      const pNum = ROMAN_TO_NUM[label] || parseInt(label, 10);
      if (pNum >= 1 && pNum <= 8 && !anchors.some((a) => a.period === pNum)) {
        const def = PERIOD_TIME_DEFAULTS[pNum];
        anchors.push({
          period: pNum,
          xCenter: item.x + item.width / 2,
          xLeft: item.x,
          xRight: item.x + item.width,
          startTime: def.startTime,
          endTime: def.endTime,
        });
      }
    }
  }

  anchors.sort((a, b) => a.period - b.period);
  if (anchors.length < 3) return [];

  // Compute exact column boundaries using midpoints (respecting Recess gap between P4 and P5)
  const columns: PeriodColumnAnchor[] = [];
  for (let i = 0; i < anchors.length; i++) {
    const cur = anchors[i];
    const prev = i > 0 ? anchors[i - 1] : null;
    const next = i < anchors.length - 1 ? anchors[i + 1] : null;

    const avgWidth =
      prev && next
        ? Math.min(cur.xCenter - prev.xCenter, next.xCenter - cur.xCenter)
        : next
        ? next.xCenter - cur.xCenter
        : prev
        ? cur.xCenter - prev.xCenter
        : 70;

    let xLeft = prev ? (prev.xCenter + cur.xCenter) / 2 : Math.max(40, cur.xLeft - 18);
    let xRight = next ? (cur.xCenter + next.xCenter) / 2 : Math.min(pageWidth - 10, cur.xRight + 22);

    // Handle Lunch / Recess gap between Period 4 and Period 5 so neither column swallows the Lunch strip
    if (cur.period === 4 && next && next.period === 5) {
      const gap = next.xLeft - cur.xRight;
      if (gap > 35) {
        xRight = cur.xRight + Math.min(18, gap * 0.28);
      }
    }
    if (cur.period === 5 && prev && prev.period === 4) {
      const gap = cur.xLeft - prev.xRight;
      if (gap > 35) {
        xLeft = cur.xLeft - Math.min(18, gap * 0.28);
      }
    }

    // Clamp overly wide edge boundaries
    xLeft = Math.max(xLeft, cur.xCenter - Math.max(55, avgWidth * 0.65));
    xRight = Math.min(xRight, cur.xCenter + Math.max(55, avgWidth * 0.65));

    columns.push({
      period: cur.period,
      xCenter: cur.xCenter,
      xHeaderLeft: cur.xLeft,
      xHeaderRight: cur.xRight,
      xLeft,
      xRight,
      startTime: cur.startTime,
      endTime: cur.endTime,
    });
  }

  return columns;
}

function detectDayRows(
  gridItems: PositionedTextItem[],
  dayLabelMaxX: number,
  gridHeaderY: number,
  maxRowBottomY: number,
  hLines: { y: number; x1: number; x2: number }[] = [],
  pageWidth = 792
): DayRowBand[] {
  const dayNames = gridItems.filter((item) => {
    if (item.y <= gridHeaderY || item.y >= maxRowBottomY) return false;
    if (item.x > dayLabelMaxX) return false;
    return /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Mon|Tue|Wed|Thu|Fri|Sat)$/i.test(
      item.str
    );
  });

  const normalizedDays: { day: string; yCenter: number }[] = [];
  for (const d of dayNames) {
    const matched = STANDARD_DAYS.find(
      (sd) => sd.toLowerCase() === d.str.toLowerCase() || sd.toLowerCase().startsWith(d.str.toLowerCase())
    );
    if (matched && !normalizedDays.some((x) => x.day === matched)) {
      normalizedDays.push({ day: matched, yCenter: d.y });
    }
  }

  normalizedDays.sort((a, b) => a.yCenter - b.yCenter);
  if (normalizedDays.length === 0) return [];

  // Calculate baseline step between consecutive adjacent weekdays to detect omitted day labels (e.g. missing "Wednesday")
  const adjacentSteps: number[] = [];
  for (let i = 1; i < normalizedDays.length; i++) {
    const prevIdx = STANDARD_DAYS.indexOf(normalizedDays[i - 1].day as any);
    const curIdx = STANDARD_DAYS.indexOf(normalizedDays[i].day as any);
    if (prevIdx !== -1 && curIdx === prevIdx + 1) {
      adjacentSteps.push(normalizedDays[i].yCenter - normalizedDays[i - 1].yCenter);
    }
  }
  const sortedSteps = [...adjacentSteps].sort((a, b) => a - b);
  const medianRowStep =
    sortedSteps.length > 0 ? sortedSteps[Math.floor(sortedSteps.length / 2)] : 48;

  // Interpolate missing intermediate weekday labels when a gap matches the canonical weekday span
  const completedDays: { day: string; yCenter: number }[] = [];
  for (let i = 0; i < normalizedDays.length; i++) {
    const cur = normalizedDays[i];
    if (i > 0) {
      const prev = normalizedDays[i - 1];
      const prevIdx = STANDARD_DAYS.indexOf(prev.day as any);
      const curIdx = STANDARD_DAYS.indexOf(cur.day as any);
      const dayGap = curIdx - prevIdx;
      const yGap = cur.yCenter - prev.yCenter;
      if (prevIdx !== -1 && curIdx !== -1 && dayGap > 1 && yGap >= medianRowStep * (dayGap - 0.35)) {
        const step = yGap / dayGap;
        for (let k = 1; k < dayGap; k++) {
          const missingDay = STANDARD_DAYS[prevIdx + k];
          if (missingDay && !normalizedDays.some((d) => d.day === missingDay)) {
            completedDays.push({
              day: missingDay,
              yCenter: prev.yCenter + step * k,
            });
          }
        }
      }
    }
    completedDays.push(cur);
  }

  // Detect first legend subject code row below the last Day label so Saturday's bottom never swallows the legend
  const lastDayY = completedDays[completedDays.length - 1].yCenter;
  const legendStartCandidate = gridItems.find((item) => {
    if (item.y <= lastDayY + 12) return false;
    const tok = item.str.trim().replace(/:$/, "").replace(/\s+/g, "");
    if (item.x <= dayLabelMaxX && /^[A-Z]{2,5}-?[A-Z]?\d{2,4}[A-Z]{0,2}$/.test(tok) && !isRoomCodeToken(tok)) {
      return true;
    }
    if (/^O\/C\s*Timetable$/i.test(item.str.trim()) && item.x <= dayLabelMaxX + 40) {
      return true;
    }
    if (/^THEORY(?:\s+AND\s+PRACTICAL)?$|^PRACTICAL$/i.test(item.str.trim()) && item.x >= 250) {
      return true;
    }
    return false;
  });
  // For swapped-column legends (Subject Name at left, Code at x~215), walk backwards from legend row y to include row's left items
  const legendRowBoundaryY = legendStartCandidate
    ? Math.min(
        ...gridItems
          .filter((it) => Math.abs(it.y - legendStartCandidate.y) <= 5)
          .map((it) => it.y)
      )
    : undefined;
  const effectiveMaxBottomY = legendRowBoundaryY
    ? Math.min(maxRowBottomY, legendRowBoundaryY - 4)
    : maxRowBottomY;

  // Deduplicated horizontal grid divider lines spanning at least 22% of page width
  const dividerYs = Array.from(
    new Set(
      hLines
        .filter((l) => l.x2 - l.x1 >= pageWidth * 0.22)
        .map((l) => Math.round(l.y))
    )
  ).sort((a, b) => a - b);

  const findDividerBetween = (minY: number, maxY: number, fallbackY: number): number => {
    const candidates = dividerYs.filter((y) => y >= minY && y <= maxY);
    if (candidates.length === 0) return fallbackY;
    // Choose divider closest to expected midpoint/fallback
    return candidates.reduce((best, cur) =>
      Math.abs(cur - fallbackY) < Math.abs(best - fallbackY) ? cur : best
    );
  };

  const avgRowHeight =
    completedDays.length >= 2
      ? (completedDays[completedDays.length - 1].yCenter - completedDays[0].yCenter) /
        (completedDays.length - 1)
      : medianRowStep;

  return completedDays.map((cur, idx) => {
    const prev = idx > 0 ? completedDays[idx - 1] : null;
    const next = idx < completedDays.length - 1 ? completedDays[idx + 1] : null;

    const fallbackTop = prev
      ? (prev.yCenter + cur.yCenter) / 2
      : Math.max(gridHeaderY >= 0 ? gridHeaderY + 3 : 0, cur.yCenter - avgRowHeight * 0.52);
    const fallbackBottom = next
      ? (cur.yCenter + next.yCenter) / 2
      : Math.min(effectiveMaxBottomY, cur.yCenter + avgRowHeight * 0.52);

    // For first row on grid (gridHeaderY >= 0), anchor to header bottom border;
    // on continuation fragments (gridHeaderY < 0), look for top row divider above cur.yCenter
    let yTop: number;
    if (prev) {
      yTop = findDividerBetween(prev.yCenter + 4, cur.yCenter - 4, fallbackTop);
    } else if (gridHeaderY < 0) {
      yTop = findDividerBetween(
        Math.max(0, cur.yCenter - avgRowHeight * 0.72),
        cur.yCenter - 6,
        fallbackTop
      );
    } else {
      const headerBottomCandidates = dividerYs.filter(
        (y) => y >= gridHeaderY + 1 && y <= Math.min(cur.yCenter - 8, gridHeaderY + 11)
      );
      yTop =
        headerBottomCandidates.length > 0
          ? headerBottomCandidates[0]
          : Math.min(fallbackTop, gridHeaderY + 4);
    }

    const yBottom = next
      ? findDividerBetween(cur.yCenter + 4, next.yCenter - 4, fallbackBottom)
      : Math.min(
          effectiveMaxBottomY,
          findDividerBetween(cur.yCenter + 1, effectiveMaxBottomY, fallbackBottom)
        );

    return {
      day: cur.day,
      yCenter: cur.yCenter,
      yTop,
      yBottom,
    };
  });
}

// -----------------------------------------------------------------------------
// Cell Token & Semantic Entry Parser
// -----------------------------------------------------------------------------

function normalizeTimeStr(t: string): string {
  const cleaned = t.trim().replace(".", ":");
  const m = cleaned.match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return t;
  let hr = parseInt(m[1], 10);
  const min = m[2];
  // Afternoon university periods 1..5 -> 13:00..17:00 in 24h
  if (hr >= 1 && hr <= 6) hr += 12;
  return `${String(hr).padStart(2, "0")}:${min}`;
}

function resolveFacultyDisplay(rawFaculty: string, legend: Record<string, string>): {
  facultyText: string;
  unrecognizedAbbrs: string[];
} {
  if (!rawFaculty || !rawFaculty.trim()) {
    return { facultyText: "", unrecognizedAbbrs: [] };
  }
  const cleaned = rawFaculty.replace(/^-+|-+$/g, "").trim();
  if (!cleaned) return { facultyText: "", unrecognizedAbbrs: [] };

  const tokens = cleaned
    .split(/[/,&+]+/)
    .map((t) => t.trim())
    .filter(Boolean);
  const resolved: string[] = [];
  const unrecognizedAbbrs: string[] = [];

  for (const tok of tokens) {
    const upper = tok.toUpperCase();
    if (legend[upper]) {
      resolved.push(`${legend[upper]} (${tok})`);
    } else {
      resolved.push(tok);
      if (/^[A-Za-z]{2,5}$/.test(tok) && Object.keys(legend).length > 0) {
        unrecognizedAbbrs.push(tok);
      }
    }
  }

  return {
    facultyText: resolved.join(" / "),
    unrecognizedAbbrs,
  };
}

function normalizeBatchToken(rawBatch: string): { batch: string; incompatible: boolean } {
  const b = rawBatch.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (b === "ALL" || b === "") return { batch: "ALL", incompatible: false };
  if (/^P[1-4]$/.test(b)) return { batch: b, incompatible: false };
  if (/^T([1-4])$/.test(b)) {
    // Map Tutorial batches T1..T4 -> P1..P4 so student batch filtering works seamlessly
    return { batch: `P${b.slice(1)}`, incompatible: false };
  }
  if (/^[1-4]$/.test(b)) return { batch: `P${b}`, incompatible: false };
  return { batch: b, incompatible: true };
}

function inferCategoryFromCodeOrText(code: string, text: string): AttendanceCategory {
  if (/^P\s*\/\s*[1-4]/i.test(text) || /\bLab\b|\bPractical\b/i.test(text) || /P$/i.test(code)) {
    return "Lab";
  }
  if (/^T\s*\/?\s*[1-4]\b/i.test(text) || /^T\s*\/+/i.test(text) || /\bTut(orial)?\b/i.test(text)) {
    return "Tutorial";
  }
  return "Theory";
}

export function isNonAcademicSlotCode(code: string): boolean {
  return /^(LIBRARY|LIBARY|SPORTS|YOGA|NSS|NCC|MENTORING|FREE|ACTIVITY|ECA(?:-[IVX1-4]+)?(?:\s+CSA)?)$/i.test(
    (code || "").trim()
  );
}

export function parseStructuredCellEntry(
  rawText: string,
  defaultRoom: string,
  subjectMap: Map<string, TimetableSubject>,
  facultyLegend: Record<string, string>
): {
  subjectCode: string;
  subjectName: string;
  category: AttendanceCategory;
  batch: string;
  room: string;
  faculty?: string;
  unrecognizedSubject: boolean;
  unrecognizedFaculty: string[];
  needsReview: boolean;
  reviewReason?: string;
  confidence: "high" | "medium" | "low";
  incompatibleBatch: boolean;
} {
  // Clean arrow markers like "<----------------" or "-------->"
  const cleanedText = rawText
    .replace(/<-{2,}|-{2,}>/g, " ")
    .replace(/-\s*\n\s*/g, "-")
    .replace(/\s+/g, " ")
    .trim();

  // Check for special non-course cell keywords (including ECA / ECA-II CSA co-curricular & PDF spelling LIBARY)
  if (/^(LIBRARY|LIBARY|SPORTS|YOGA|NSS|NCC|MENTORING|FREE|ACTIVITY|ECA(?:\s*-\s*[IVX1-4]+)?(?:\s+CSA)?)$/i.test(cleanedText)) {
    const upper = cleanedText.toUpperCase().replace(/\s+/g, " ");
    const isLibrary = upper === "LIBRARY" || upper === "LIBARY";
    const isEca = /^ECA\b/i.test(upper);
    const ecaCode = upper.startsWith("ECA-II") ? "ECA-II" : upper.startsWith("ECA-I") ? "ECA-I" : "ECA";
    const subjectCode = isLibrary ? "LIBRARY" : isEca ? ecaCode : upper;
    const friendly = isLibrary
      ? "Library / Self-Study"
      : isEca
      ? /CSA/i.test(upper)
        ? "Extra Curricular Activity (CSA)"
        : "Extra Curricular Activity"
      : `${upper[0]}${upper.slice(1).toLowerCase()} Period`;
    const reviewReason =
      upper === "LIBARY"
        ? `Non-academic slot "LIBARY" (source PDF spelling of LIBRARY) flagged for admin review.`
        : `Non-academic or special slot "${upper}" flagged for admin review.`;
    return {
      subjectCode,
      subjectName: friendly,
      category: "Theory",
      batch: "ALL",
      room: isLibrary ? "Library" : isEca && /CSA/i.test(upper) ? "Activity / CSA" : defaultRoom || "TBD",
      unrecognizedSubject: false,
      unrecognizedFaculty: [],
      needsReview: true,
      reviewReason,
      confidence: "medium",
      incompatibleBatch: false,
    };
  }

  let subjectCode = "";
  let subjectName = "";
  let category: AttendanceCategory = "Theory";
  let batch = "ALL";
  let incompatibleBatch = false;
  let room = "";
  let rawFaculty = "";
  let needsReview = false;
  let reviewReason: string | undefined;

  // Match genuine subject code inside entry (explicitly excluding room prefixes like TL-206, L-104, ITRC-02, TRC-01)
  subjectCode = findSubjectCodeInText(cleanedText, subjectMap);

  // Case 1: Lab slash syntax: P/1/BIT-104/..., P/2/BSM-131/, or missing post-digit slash P/1BHS-152/LL/SP
  const labPrefixMatch =
    cleanedText.match(/^P\s*\/\s*([1-4])\s*(?:\/+|(?=[A-Z]{2,5}))(.*)$/i) ||
    cleanedText.match(/^P\s*\/\s*([A-Z0-9]+)\s*\/(.*)$/i);
  if (labPrefixMatch) {
    category = "Lab";
    const batchRes = normalizeBatchToken(`P${labPrefixMatch[1]}`);
    batch = batchRes.batch;
    incompatibleBatch = batchRes.incompatible;

    const segments = labPrefixMatch[2]
      .split("/")
      .map((s) => s.trim())
      .filter(Boolean);

    const facParts: string[] = [];

    for (const seg of segments) {
      if (subjectCode) {
        const cleanSeg = seg.toUpperCase().replace(/[^A-Z0-9]/g, "");
        const cleanCode = normalizeCodeKey(subjectCode);
        if (cleanSeg === cleanCode) continue;
        // Handle typo where subject code and faculty initials were concatenated without slash (e.g. "BPT111PGS")
        if (cleanSeg.startsWith(cleanCode) && cleanSeg.length > cleanCode.length && cleanSeg.length <= cleanCode.length + 5) {
          const suffixFac = cleanSeg.slice(cleanCode.length);
          if (/^[A-Z]{2,5}$/.test(suffixFac)) {
            facParts.push(suffixFac);
            continue;
          }
        }
      }
      const { room: extractedSegRoom, rawMatchText } = extractRoomFromCellText(seg);
      if (extractedSegRoom && !room) {
        room = extractedSegRoom;
        const leftover = seg.replace(rawMatchText, "").replace(/^[-:\s]+|[-:\s'’]+$/g, "").trim();
        if (leftover && /^[A-Za-z,\s&]{2,20}$/.test(leftover)) {
          facParts.push(leftover);
        }
        continue;
      }
      // If segment matches a legend subject name, skip treating it as faculty
      const legendSubj = subjectCode ? subjectMap.get(normalizeCodeKey(subjectCode)) : undefined;
      if (legendSubj && seg.toLowerCase().includes(legendSubj.name.slice(0, 8).toLowerCase())) {
        continue;
      }
      if (/^[A-Za-z0-9,\s&.+()]{1,35}$/.test(seg) && !/\bEngineering\b|\bDesign\b|\bChemistry\b/i.test(seg)) {
        facParts.push(seg);
      }
    }
    rawFaculty = facParts.join(" / ");
  } else {
    // Case 2: Tutorial slash syntax: T1/BSM-110/UF/TL-206, T2//BSM-110/RK/TL-206, or T/2/BHS-152/TL-110/MRA/SG
    const tutMatch = cleanedText.match(/^T(?:\s*\/?\s*([1-4])\b)?\s*\/+(.*)$/i);
    if (tutMatch) {
      category = "Tutorial";
      const bTok = tutMatch[1] ? `T${tutMatch[1]}` : "T1";
      const batchRes = normalizeBatchToken(bTok);
      batch = batchRes.batch;
      incompatibleBatch = batchRes.incompatible;

      const segments = tutMatch[2]
        .split("/")
        .map((s) => s.trim())
        .filter(Boolean);
      const facParts: string[] = [];
      for (const seg of segments) {
        if (subjectCode && normalizeCodeKey(seg) === normalizeCodeKey(subjectCode)) continue;
        const { room: extractedSegRoom, rawMatchText } = extractRoomFromCellText(seg);
        if (extractedSegRoom && !room) {
          room = extractedSegRoom;
          const leftover = seg.replace(rawMatchText, "").replace(/^[-:\s]+|[-:\s]+$/g, "").trim();
          if (leftover && /^[A-Za-z,\s&]{2,15}$/.test(leftover)) {
            facParts.push(leftover);
          }
          continue;
        }
        if (/^[A-Za-z,\s&]{2,20}$/.test(seg)) {
          facParts.push(seg);
        }
      }
      rawFaculty = facParts.join(" / ");
    } else {
      // Case 3: Standard Theory / Space-or-dash Tutorial: "L BSM-110 TL-206 VB", "T1 BIT-159 TB TL-115", "T1 – BP204T"
      category = inferCategoryFromCodeOrText(subjectCode, cleanedText);
      const batchHint = cleanedText.match(/\b(P[1-4]|T[1-4])\b/i);
      if (batchHint) {
        const batchRes = normalizeBatchToken(batchHint[1]);
        batch = batchRes.batch;
        incompatibleBatch = batchRes.incompatible;
      }

      const { room: extractedCellRoom, rawMatchText } = extractRoomFromCellText(cleanedText);
      if (extractedCellRoom) {
        room = extractedCellRoom;
      }

      // Extract short faculty initials left over after stripping L, T1..T4, subjectCode, room, time ranges
      let remainder = cleanedText
        .replace(/^\bL\b\s*/i, "")
        .replace(/^(?:T\s*\/?\s*[1-4]|P\s*\/?\s*[1-4])\b[\s\-–:]*/i, "")
        .replace(/\b\d{1,2}[:.]\d{2}\s*[-–]\s*\d{1,2}[:.]\d{2}\b/g, "")
        .replace(subjectCode ? new RegExp(subjectCode.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i") : "", "")
        .replace(rawMatchText ? new RegExp(rawMatchText.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i") : "", "")
        .replace(/\b(P[1-4]|T[1-4])\b/gi, "")
        .trim();
      remainder = remainder.replace(/^[/\-–,:\s]+|[/\-–,:\s]+$/g, "").trim();
      if (remainder && /^[A-Za-z0-9\s/,&+.]{1,25}$/.test(remainder)) {
        rawFaculty = remainder;
      }
    }
  }

  // Lookup Subject Name & Faculty in Legend (or reverse-lookup by subject name when code was omitted in cell)
  let legendSubject = subjectCode
    ? subjectMap.get(subjectCode) || subjectMap.get(normalizeCodeKey(subjectCode))
    : undefined;

  if (!legendSubject && !subjectCode) {
    const cleanLookup = cleanedText.replace(/^L\s+/i, "").toLowerCase();
    for (const subj of subjectMap.values()) {
      if (subj.name.length >= 6 && cleanLookup.includes(subj.name.toLowerCase())) {
        legendSubject = subj;
        subjectCode = subj.code;
        needsReview = false;
        reviewReason = undefined;
        break;
      }
    }
  }

  let unrecognizedSubject = false;
  if (legendSubject) {
    subjectCode = legendSubject.code;
    subjectName =
      category === "Lab" && !legendSubject.name.toLowerCase().includes("lab") && !legendSubject.name.toLowerCase().includes("practical")
        ? `${legendSubject.name} Lab`
        : category === "Tutorial"
        ? `${legendSubject.name} (Tutorial)`
        : legendSubject.name;
  } else {
    unrecognizedSubject = Boolean(subjectCode);
    subjectName = subjectCode || cleanedText;
    if (!subjectCode) {
      needsReview = true;
      reviewReason = `Could not identify a valid subject code from cell text "${cleanedText}".`;
    }
  }

  // Respect explicit cell room; otherwise fall back to header default room or Room-TBD (never fabricate Physics/Chemistry Lab)
  if (!room) {
    room = defaultRoom || "Room-TBD";
  }

  const { facultyText, unrecognizedAbbrs } = resolveFacultyDisplay(rawFaculty, facultyLegend);

  let confidence: "high" | "medium" | "low" = "high";
  if (needsReview || !subjectCode) {
    confidence = "low";
  } else if (unrecognizedSubject || unrecognizedAbbrs.length > 0 || room === "Room-TBD" || room === "TBD") {
    confidence = "medium";
  }

  return {
    subjectCode,
    subjectName,
    category,
    batch,
    room,
    faculty: facultyText || undefined,
    unrecognizedSubject,
    unrecognizedFaculty: unrecognizedAbbrs,
    needsReview,
    reviewReason,
    confidence,
    incompatibleBatch,
  };
}

// -----------------------------------------------------------------------------
// Standard Grid Slot Extractor
// -----------------------------------------------------------------------------

interface TextLineGroup {
  y: number;
  xLeft: number;
  xRight: number;
  text: string;
  items: PositionedTextItem[];
}

function groupItemsIntoVisualLines(items: PositionedTextItem[], yTol = 4.5): TextLineGroup[] {
  const sorted = [...items].sort((a, b) => a.y - b.y || a.x - b.x);
  const lines: TextLineGroup[] = [];
  for (const item of sorted) {
    const existing = lines.find((l) => Math.abs(l.y - item.y) <= yTol);
    if (existing) {
      existing.items.push(item);
      existing.xLeft = Math.min(existing.xLeft, item.x);
      existing.xRight = Math.max(existing.xRight, item.x + item.width);
      existing.y = (existing.y + item.y) / 2;
    } else {
      lines.push({
        y: item.y,
        xLeft: item.x,
        xRight: item.x + item.width,
        text: item.str,
        items: [item],
      });
    }
  }
  for (const line of lines) {
    line.items.sort((a, b) => a.x - b.x);
    line.text = line.items.map((i) => i.str).join(" ");
  }
  lines.sort((a, b) => a.y - b.y);
  return lines;
}

function splitHorizontalLineIntoCellSegments(
  line: TextLineGroup,
  columns: PeriodColumnAnchor[]
): TextLineGroup[] {
  if (line.items.length <= 1) return [line];

  const segments: TextLineGroup[] = [];
  let curItems: PositionedTextItem[] = [line.items[0]];

  for (let i = 1; i < line.items.length; i++) {
    const prev = curItems[curItems.length - 1];
    const cur = line.items[i];
    const gap = cur.x - (prev.x + prev.width);
    const curText = cur.str.trim();
    const startsNewCellToken =
      /^(L$|P\s*\/\s*[1-4]|T\s*\/?\s*[1-4](?:\b|\/)|<-{2,}|ECA\b|LIBRARY\b|LIBARY\b)/i.test(curText);

    const prevCols = findOverlappingPeriods(prev.x, prev.x + prev.width, columns, true);
    const curCols = findOverlappingPeriods(cur.x, cur.x + cur.width, columns, true);
    const crossedColumn = prevCols[0] !== curCols[0];
    const curBlockIsSpanningLab = /^((?:<-{2,}\s*)?P\s*\/\s*[1-4]|<-{2,})/i.test(
      curItems.map((it) => it.str).join(" ").trim()
    );

    if (
      (crossedColumn && startsNewCellToken && gap > 3) ||
      (crossedColumn && gap > 20 && !curBlockIsSpanningLab) ||
      gap > 42
    ) {
      segments.push({
        y: line.y,
        xLeft: curItems[0].x,
        xRight: prev.x + prev.width,
        text: curItems.map((it) => it.str).join(" "),
        items: curItems,
      });
      curItems = [cur];
    } else {
      curItems.push(cur);
    }
  }

  const last = curItems[curItems.length - 1];
  segments.push({
    y: line.y,
    xLeft: curItems[0].x,
    xRight: last.x + last.width,
    text: curItems.map((it) => it.str).join(" "),
    items: curItems,
  });

  return segments;
}

function findOverlappingPeriods(
  xLeft: number,
  xRight: number,
  columns: PeriodColumnAnchor[],
  allowBoundarySpan = false
): number[] {
  const matched: number[] = [];
  const xCenter = (xLeft + xRight) / 2;

  for (const col of columns) {
    const overlapLeft = Math.max(xLeft, col.xLeft + 3);
    const overlapRight = Math.min(xRight, col.xRight - 3);
    const overlapWidth = overlapRight - overlapLeft;
    const colWidth = col.xRight - col.xLeft;

    if (overlapWidth > Math.min(10, colWidth * 0.16) || (xCenter >= col.xLeft && xCenter <= col.xRight)) {
      matched.push(col.period);
    }
  }

  if (matched.length === 0 && allowBoundarySpan) {
    // Nearest column fallback
    let bestP = columns[0]?.period || 1;
    let bestDist = Infinity;
    for (const col of columns) {
      const dist = Math.abs(col.xCenter - xCenter);
      if (dist < bestDist) {
        bestDist = dist;
        bestP = col.period;
      }
    }
    return [bestP];
  }

  return matched.sort((a, b) => a - b);
}

function extractSlotsFromStandardGrid(params: {
  pageNumber: number;
  pageWidth: number;
  pageHeight: number;
  gridItems: PositionedTextItem[];
  vectorBoxes: VectorRectBox[];
  vLines?: { x: number; y1: number; y2: number }[];
  columns: PeriodColumnAnchor[];
  dayRows: DayRowBand[];
  orphanTailDay?: string;
  defaultRoom: string;
  subjectMap: Map<string, TimetableSubject>;
  facultyLegend: Record<string, string>;
}): ExtractedPdfSlot[] {
  const {
    pageNumber,
    pageWidth,
    pageHeight,
    gridItems,
    vectorBoxes,
    vLines = [],
    columns,
    dayRows,
    orphanTailDay,
    defaultRoom,
    subjectMap,
    facultyLegend,
  } = params;

  const firstColLeft = (columns[0]?.xLeft ?? 65) - 6;
  const extractedSlots: ExtractedPdfSlot[] = [];

  // Check whether this grid uses interior vertical border rules (used to verify merged multi-period cells)
  const longVLines = vLines.filter((v) => v.y2 - v.y1 >= 8);
  let interiorDividerMatches = 0;
  for (let i = 0; i < columns.length - 1; i++) {
    const c1 = columns[i];
    const c2 = columns[i + 1];
    if (c2.xLeft - c1.xRight > 30) continue; // skip Lunch gap
    const midMinX = Math.min(c1.xHeaderRight, c1.xRight) - 10;
    const midMaxX = Math.max(c2.xHeaderLeft, c2.xLeft) + 10;
    if (longVLines.some((v) => v.x >= midMinX && v.x <= midMaxX)) {
      interiorDividerMatches++;
    }
  }
  const gridHasInteriorVLines = interiorDividerMatches >= 2;

  const resolveVLineMergedPeriods = (
    line: TextLineGroup,
    allRowItems: PositionedTextItem[]
  ): number[] => {
    const textPeriods = findOverlappingPeriods(line.xLeft, line.xRight, columns);
    if (!gridHasInteriorVLines) return textPeriods;

    const crossingXs = Array.from(
      new Set(
        longVLines
          .filter((v) => v.y1 <= line.y + 1.5 && v.y2 >= line.y - 1.5)
          .map((v) => v.x)
      )
    ).sort((a, b) => a - b);
    if (crossingXs.length < 2) return textPeriods;

    const leftBorders = crossingXs.filter(
      (vx) => vx <= line.xLeft + 8 && vx >= firstColLeft - 14
    );
    const rightBorders = crossingXs.filter((vx) => vx >= line.xRight - 8);
    const leftBorder = leftBorders[leftBorders.length - 1];
    const rightBorder = rightBorders[0];
    if (leftBorder === undefined || rightBorder === undefined || rightBorder - leftBorder < 28) {
      return textPeriods;
    }

    const cellPeriods = findOverlappingPeriods(leftBorder + 4, rightBorder - 4, columns);
    if (cellPeriods.length <= textPeriods.length) return textPeriods;
    // Never bridge across Lunch gap automatically unless text itself spans both sides
    if (
      cellPeriods.some((p, idx) => idx > 0 && p === 5 && cellPeriods[idx - 1] === 4) &&
      !(textPeriods.includes(4) && textPeriods.includes(5))
    ) {
      return textPeriods;
    }

    const isArrow = /<-{2,}|-{2,}>/.test(line.text);
    if (!isArrow) {
      // Ensure no unrelated horizontal peer sits in a different period inside [leftBorder, rightBorder] at the exact same baseline
      const lineSet = new Set(line.items);
      const hasSameBaselinePeer = allRowItems.some((it) => {
        if (lineSet.has(it) || Math.abs(it.y - line.y) > 7) return false;
        const cx = it.x + it.width / 2;
        if (cx <= leftBorder + 3 || cx >= rightBorder - 3) return false;
        const pCols = findOverlappingPeriods(it.x, it.x + it.width, columns);
        return pCols.some((p) => !textPeriods.includes(p));
      });
      if (hasSameBaselinePeer) return textPeriods;
    }

    return cellPeriods;
  };

  const absorbWrappedContinuations = (
    baseText: string,
    candidatePool: PositionedTextItem[],
    consumedItemSet: Set<PositionedTextItem>,
    spanLeft: number,
    spanRight: number,
    minY: number,
    maxY: number
  ): string => {
    const extras = candidatePool
      .filter((extra) => {
        if (consumedItemSet.has(extra)) return false;
        const cx = extra.x + extra.width / 2;
        if (cx < spanLeft - 5 || cx > spanRight + 5) return false;
        if (extra.y <= minY || extra.y > maxY) return false;
        const t = extra.str.trim();
        if (!t || /^(LUNCH|RECESS|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday)$/i.test(t)) return false;
        if (/^(P\s*\/?\s*[1-4]|T\s*\/?\s*[1-4]|L\b|<-{2,}|ECA\b|LIBRARY\b|LIBARY\b)/i.test(t)) return false;
        if (findSubjectCodeInText(t, subjectMap)) return false;
        const hasRoom = Boolean(extractRoomFromCellText(t).room);
        const looksLikeFacultyWrap =
          hasRoom ||
          /^[A-Za-z0-9.,/&+\s()-]{1,40}$/.test(t);
        return looksLikeFacultyWrap;
      })
      .sort((a, b) => a.y - b.y || a.x - b.x);

    let out = baseText.trim();
    for (const extra of extras) {
      consumedItemSet.add(extra);
      const part = extra.str.trim();
      out = /[-/]$/.test(out) ? `${out}${part}` : `${out} ${part}`;
    }
    return out;
  };

  // Build list of bands to extract: optional orphan split tail above dayRows[0].yTop + standard dayRows
  const bandsToProcess: (DayRowBand & { isLastDay: boolean })[] = [];
  if (orphanTailDay && dayRows.length > 0 && dayRows[0].yTop > 18) {
    bandsToProcess.push({
      day: orphanTailDay,
      yCenter: dayRows[0].yTop / 2,
      yTop: 0,
      yBottom: dayRows[0].yTop - 0.5,
      isLastDay: false,
    });
  }
  dayRows.forEach((d, idx) => {
    bandsToProcess.push({ ...d, isLastDay: idx === dayRows.length - 1 });
  });

  for (const dayBand of bandsToProcess) {
    const isLastDay = dayBand.isLastDay;
    // Filter items strictly inside this Day row (excluding day label column, LUNCH text, and legend below last day)
    const rowItems = gridItems.filter((it) => {
      const bottomLimit = isLastDay ? dayBand.yBottom : dayBand.yBottom + 1;
      if (it.y < dayBand.yTop - 1 || it.y > bottomLimit) return false;
      if (it.x + it.width < firstColLeft + 4) return false;
      if (/^(LUNCH|RECESS)$/i.test(it.str)) return false;
      if (/^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday)$/i.test(it.str)) return false;
      return true;
    });

    if (rowItems.length === 0) continue;

    // Step 1: Identify colored / explicit vector cell boxes belonging to this Day band
    const rowBoxes = vectorBoxes.filter((b) => {
      const boxCenterY = (b.top + b.bottom) / 2;
      const vertOverlap = Math.min(b.bottom, dayBand.yBottom) - Math.max(b.top, dayBand.yTop);
      return (
        vertOverlap >= Math.min(10, dayBand.yBottom - dayBand.yTop) * 0.45 &&
        b.right > firstColLeft + 10 &&
        b.width < pageWidth * 0.92 &&
        (boxCenterY >= dayBand.yTop - 4 && boxCenterY <= dayBand.yBottom + 4)
      );
    });

    const consumedItemSet = new Set<PositionedTextItem>();

    // Step 2: Process multi-column or single-cell vector boxes top-to-bottom (nested child boxes first if enclosed)
    const sortedBoxes = [...rowBoxes].sort((a, b) => {
      const aInB = a.left >= b.left - 2 && a.right <= b.right + 2 && a.top >= b.top - 2 && a.bottom <= b.bottom + 2;
      const bInA = b.left >= a.left - 2 && b.right <= a.right + 2 && b.top >= a.top - 2 && b.bottom <= a.bottom + 2;
      if (aInB && !bInA) return -1;
      if (bInA && !aInB) return 1;
      return a.top - b.top || a.left - b.left || a.width * a.height - b.width * b.height;
    });

    for (const box of sortedBoxes) {
      const boxPeriods = findOverlappingPeriods(box.left + 4, box.right - 4, columns);
      if (boxPeriods.length <= 1) continue; // Single-column cells handled cleanly column-by-column below

      const insideItems = rowItems.filter((it) => {
        if (consumedItemSet.has(it)) return false;
        const cx = it.x + it.width / 2;
        const cy = it.y - it.height * 0.3;
        return cx >= box.left - 3 && cx <= box.right + 3 && cy >= box.top - 4 && cy <= box.bottom + 4;
      });

      if (insideItems.length === 0) continue;

      // Group lines inside this wide spanning box, splitting horizontal column segments cleanly!
      const rawLines = groupItemsIntoVisualLines(insideItems);
      const lines: TextLineGroup[] = [];
      for (const rl of rawLines) {
        lines.push(...splitHorizontalLineIntoCellSegments(rl, columns));
      }

      const entryBlocks: TextLineGroup[][] = [];
      for (const line of lines) {
        const startsNewEntry = /^(P\s*\/\s*[1-4]|T\s*\/?\s*[1-4]?|L\b|<-{2,})/i.test(line.text);
        if (entryBlocks.length === 0 || startsNewEntry) {
          entryBlocks.push([line]);
        } else {
          // Only attach wrapped continuation line if horizontally aligned with the block and NOT crossing into a lab line
          const prevBlock = entryBlocks[entryBlocks.length - 1];
          const prevText = prevBlock.map((b) => b.text).join(" ");
          const prevIsRoomOrInitialOnly = !findSubjectCodeInText(prevText, subjectMap) && !/^P\s*\/|<-{2,}/i.test(prevText);
          const prevMinX = Math.min(...prevBlock.map((b) => b.xLeft));
          const prevMaxX = Math.max(...prevBlock.map((b) => b.xRight));
          const horizOverlap = Math.min(line.xRight, prevMaxX + 20) - Math.max(line.xLeft, prevMinX - 20);
          if (horizOverlap > 0 && !prevIsRoomOrInitialOnly) {
            prevBlock.push(line);
          } else {
            entryBlocks.push([line]);
          }
        }
      }

      for (const block of entryBlocks) {
        let combinedText = block.map((l) => l.text).join(" ");
        const minX = Math.min(...block.map((b) => b.xLeft));
        const maxX = Math.max(...block.map((b) => b.xRight));
        const hasLabOrArrow = /^P\s*\/\s*[1-4]|<-{2,}|-{2,}>/i.test(combinedText.replace(/^\s*/, ""));
        const textOverlapCols = findOverlappingPeriods(minX, maxX, columns);
        const isSpanningLab = hasLabOrArrow || textOverlapCols.length > 1;

        if (!hasLabOrArrow && textOverlapCols.length <= 1) continue;
        let spanPeriods = textOverlapCols;
        if (hasLabOrArrow) {
          const syntheticLine: TextLineGroup = {
            y: block[0].y,
            xLeft: minX,
            xRight: maxX,
            text: combinedText,
            items: block.flatMap((b) => b.items),
          };
          const vExpanded = resolveVLineMergedPeriods(syntheticLine, rowItems);
          if (vExpanded.length >= 2) {
            spanPeriods = vExpanded;
          } else if (/<-{2,}|-{2,}>/.test(combinedText)) {
            spanPeriods = boxPeriods.filter((p) => {
              const conflictLecture = entryBlocks.some((other) => {
                if (other === block) return false;
                const oText = other.map((l) => l.text).join(" ");
                if (/^P\s*\/\s*[1-4]|<-{2,}/i.test(oText)) return false;
                const oMinX = Math.min(...other.map((l) => l.xLeft));
                const oMaxX = Math.max(...other.map((l) => l.xRight));
                return findOverlappingPeriods(oMinX, oMaxX, columns).includes(p);
              });
              return !conflictLecture;
            });
            if (spanPeriods.length === 0) spanPeriods = textOverlapCols;
          } else if (textOverlapCols.length === 1 && boxPeriods.length === 2) {
            spanPeriods = boxPeriods;
          }
        }
        if (spanPeriods.length <= 1 && !hasLabOrArrow) continue;

        block.forEach((l) => l.items.forEach((it) => consumedItemSet.add(it)));

        // Consume wrapped faculty/room continuation lines directly beneath this spanning lab block (even across tight sub-rects)
        if (isSpanningLab) {
          const maxBlockY = Math.max(...block.map((b) => b.y));
          const spanLeft = columns.find((c) => c.period === spanPeriods[0])?.xLeft ?? box.left;
          const spanRight = columns.find((c) => c.period === spanPeriods[spanPeriods.length - 1])?.xRight ?? box.right;
          combinedText = absorbWrappedContinuations(
            combinedText,
            rowItems,
            consumedItemSet,
            Math.min(spanLeft, box.left),
            Math.max(spanRight, box.right),
            maxBlockY,
            Math.min(dayBand.yBottom, maxBlockY + 18)
          );
        }

        const parsed = parseStructuredCellEntry(combinedText, defaultRoom, subjectMap, facultyLegend);
        const mergedGroupId = spanPeriods.length > 1 ? `grp-${pageNumber}-${dayBand.day}-${crypto.randomUUID().slice(0, 6)}` : undefined;

        const bbox: NormalizedBoundingBox = {
          x: Math.max(0, box.left / pageWidth),
          y: Math.max(0, box.top / pageHeight),
          width: Math.min(1, box.width / pageWidth),
          height: Math.min(1, box.height / pageHeight),
        };

        for (const pNum of spanPeriods) {
          const colMeta = columns.find((c) => c.period === pNum);
          const defTime = PERIOD_TIME_DEFAULTS[pNum] || { startTime: "09:00", endTime: "10:00" };
          extractedSlots.push({
            id: `pdf-slot-${pageNumber}-${dayBand.day}-p${pNum}-${crypto.randomUUID().slice(0, 8)}`,
            day: dayBand.day,
            period: pNum,
            subjectCode: parsed.subjectCode,
            subjectName: parsed.subjectName,
            category: parsed.category,
            batch: parsed.batch,
            room: parsed.room,
            faculty: parsed.faculty,
            startTime: normalizeTimeStr(colMeta?.startTime || defTime.startTime),
            endTime: normalizeTimeStr(colMeta?.endTime || defTime.endTime),
            sourcePage: pageNumber,
            rawCellText: combinedText,
            boundingBox: bbox,
            cellColor: box.isFilled ? box.fillColor : undefined,
            spanPeriods: spanPeriods.length > 1 ? spanPeriods.length : undefined,
            mergedGroupId,
            confidence: parsed.confidence,
            needsReview: parsed.needsReview || parsed.incompatibleBatch,
            reviewReason: parsed.incompatibleBatch
              ? `Incompatible batch "${parsed.batch}" extracted from "${combinedText}".`
              : parsed.reviewReason,
          });
        }
      }
    }

    // Step 3: Check any remaining wide spanning text items (e.g. centered labs or vLines-merged multi-period cells without colored box)
    const remainingItems = rowItems.filter((it) => !consumedItemSet.has(it));
    const rawRemainingLines = groupItemsIntoVisualLines(remainingItems, 4.0);
    const remainingLines: TextLineGroup[] = [];
    for (const rl of rawRemainingLines) {
      remainingLines.push(...splitHorizontalLineIntoCellSegments(rl, columns));
    }

    for (const line of remainingLines) {
      if (line.items.some((it) => consumedItemSet.has(it))) continue;
      const isLabOrArrowPrefix = /^((<-{2,}\s*)?P\s*\/\s*[1-4]|<-{2,})/i.test(line.text.trim());
      if (!isLabOrArrowPrefix) continue;

      const textCols = findOverlappingPeriods(line.xLeft, line.xRight, columns);
      const vCellCols = resolveVLineMergedPeriods(line, rowItems);
      const spanCols = vCellCols.length >= 2 ? vCellCols : textCols;

      if (spanCols.length >= 2) {
        line.items.forEach((it) => consumedItemSet.add(it));

        const spanLeft = columns.find((c) => c.period === spanCols[0])?.xLeft ?? line.xLeft;
        const spanRight = columns.find((c) => c.period === spanCols[spanCols.length - 1])?.xRight ?? line.xRight;
        const combinedText = absorbWrappedContinuations(
          line.text,
          remainingItems,
          consumedItemSet,
          Math.min(spanLeft, line.xLeft),
          Math.max(spanRight, line.xRight),
          line.y,
          Math.min(dayBand.yBottom, line.y + 18)
        );
        const parsed = parseStructuredCellEntry(combinedText, defaultRoom, subjectMap, facultyLegend);
        const mergedGroupId = `grp-${pageNumber}-${dayBand.day}-${crypto.randomUUID().slice(0, 6)}`;
        const bbox: NormalizedBoundingBox = {
          x: Math.max(0, Math.min(spanLeft, line.xLeft) / pageWidth),
          y: Math.max(0, (line.y - 10) / pageHeight),
          width: Math.min(1, Math.max(20, Math.max(spanRight, line.xRight) - Math.min(spanLeft, line.xLeft)) / pageWidth),
          height: Math.min(1, 22 / pageHeight),
        };

        for (const pNum of spanCols) {
          const colMeta = columns.find((c) => c.period === pNum);
          const defTime = PERIOD_TIME_DEFAULTS[pNum] || { startTime: "09:00", endTime: "10:00" };
          extractedSlots.push({
            id: `pdf-slot-${pageNumber}-${dayBand.day}-p${pNum}-${crypto.randomUUID().slice(0, 8)}`,
            day: dayBand.day,
            period: pNum,
            subjectCode: parsed.subjectCode,
            subjectName: parsed.subjectName,
            category: parsed.category,
            batch: parsed.batch,
            room: parsed.room,
            faculty: parsed.faculty,
            startTime: normalizeTimeStr(colMeta?.startTime || defTime.startTime),
            endTime: normalizeTimeStr(colMeta?.endTime || defTime.endTime),
            sourcePage: pageNumber,
            rawCellText: combinedText,
            boundingBox: bbox,
            spanPeriods: spanCols.length,
            mergedGroupId,
            confidence: parsed.confidence,
            needsReview: parsed.needsReview || parsed.incompatibleBatch,
            reviewReason: parsed.reviewReason,
          });
        }
      }
    }

    // Step 4: Column-by-column extraction for all remaining single-period cells
    for (const col of columns) {
      const colItems = rowItems.filter((it) => {
        if (consumedItemSet.has(it)) return false;
        const cx = it.x + it.width / 2;
        return cx >= col.xLeft && cx <= col.xRight;
      });

      if (colItems.length === 0) continue;

      const lines = groupItemsIntoVisualLines(colItems, 4.5);
      // Merge wrapped continuation lines like "T1/BSM-110/UF/TL-" + "206", "T2/BHS-152/TL-" + "203/SG", or "T2/BHS151/TL20" + "2GY"
      const mergedLines: TextLineGroup[] = [];
      for (const line of lines) {
        const prev = mergedLines[mergedLines.length - 1];
        const prevTrim = prev ? prev.text.trim() : "";
        const lineTrim = line.text.trim();
        const isSplitTokenWrap =
          prev &&
          line.y - prev.y <= 16 &&
          !/^(L\b|T\s*\/?\s*\d|P\s*\/)/i.test(lineTrim) &&
          (/-$|\/$/.test(prevTrim) ||
            (/(?:TL|CL|LH|LT|CH|CR|BB|ITRC)-?\d{1,2}$/i.test(prevTrim) && /^\d/.test(lineTrim)));
        if (prev && isSplitTokenWrap) {
          prev.text = `${prevTrim}${lineTrim}`;
          prev.xLeft = Math.min(prev.xLeft, line.xLeft);
          prev.xRight = Math.max(prev.xRight, line.xRight);
          prev.items.push(...line.items);
        } else {
          mergedLines.push({ ...line, items: [...line.items] });
        }
      }

      // Split into logical cell entries ONLY when multiple subjects/batches are stacked vertically in same period
      const cellEntries: TextLineGroup[][] = [];
      for (const line of mergedLines) {
        const prevBlock = cellEntries[cellEntries.length - 1];
        const curSubCode = findSubjectCodeInText(line.text, subjectMap);
        const looksLikeNewSubjectStart =
          /^L\s+[A-Z]{2,5}-?[A-Z]?\d{2,4}/i.test(line.text) ||
          /^(T\s*\/?\s*[1-4]?|P\s*\/\s*[1-4])/i.test(line.text) ||
          (Boolean(curSubCode) && !isRoomCodeToken(line.text.trim()));

        const prevText = prevBlock ? prevBlock.map((l) => l.text).join(" ") : "";
        const prevSubCode = prevBlock ? findSubjectCodeInText(prevText, subjectMap) : "";

        if (!prevBlock) {
          cellEntries.push([line]);
        } else if (looksLikeNewSubjectStart && prevSubCode && curSubCode && curSubCode !== prevSubCode) {
          cellEntries.push([line]);
        } else if (prevSubCode && line.y - prevBlock[prevBlock.length - 1].y > 16 && /^(L\b|T\s*\/?\s*[1-4]|P\s*\/\s*[1-4])/i.test(line.text)) {
          cellEntries.push([line]);
        } else {
          prevBlock.push(line);
        }
      }

      for (const entryLines of cellEntries) {
        const rawText = entryLines.map((l) => l.text).join(" ").trim();
        if (!rawText || rawText === "-" || rawText === "--" || /^L$/i.test(rawText)) continue;

        const parsed = parseStructuredCellEntry(rawText, defaultRoom, subjectMap, facultyLegend);
        const minY = Math.min(...entryLines.map((l) => l.y)) - 8;
        const maxY = Math.max(...entryLines.map((l) => l.y)) + 8;

        const defTime = PERIOD_TIME_DEFAULTS[col.period] || { startTime: "09:00", endTime: "10:00" };
        const bbox: NormalizedBoundingBox = {
          x: Math.max(0, col.xLeft / pageWidth),
          y: Math.max(0, minY / pageHeight),
          width: Math.min(1, (col.xRight - col.xLeft) / pageWidth),
          height: Math.min(1, Math.max(18, maxY - minY) / pageHeight),
        };

        extractedSlots.push({
          id: `pdf-slot-${pageNumber}-${dayBand.day}-p${col.period}-${crypto.randomUUID().slice(0, 8)}`,
          day: dayBand.day,
          period: col.period,
          subjectCode: parsed.subjectCode,
          subjectName: parsed.subjectName,
          category: parsed.category,
          batch: parsed.batch,
          room: parsed.room,
          faculty: parsed.faculty,
          startTime: normalizeTimeStr(col.startTime || defTime.startTime),
          endTime: normalizeTimeStr(col.endTime || defTime.endTime),
          sourcePage: pageNumber,
          rawCellText: rawText,
          boundingBox: bbox,
          confidence: parsed.confidence,
          needsReview: parsed.needsReview || parsed.incompatibleBatch,
          reviewReason: parsed.incompatibleBatch
            ? `Incompatible batch "${parsed.batch}" extracted from "${rawText}".`
            : parsed.reviewReason,
        });
      }
    }
  }

  return extractedSlots;
}

// -----------------------------------------------------------------------------
// Transposed Grid Extractor (Days as Columns x Periods as Rows)
// -----------------------------------------------------------------------------

function extractSlotsFromTransposedGrid(params: {
  pageNumber: number;
  pageWidth: number;
  pageHeight: number;
  items: PositionedTextItem[];
  defaultRoom: string;
  subjectMap: Map<string, TimetableSubject>;
  facultyLegend: Record<string, string>;
}): { slots: ExtractedPdfSlot[]; headerY: number } | null {
  const { pageNumber, pageWidth, pageHeight, items, defaultRoom, subjectMap, facultyLegend } = params;
  const lines = groupItemsIntoVisualLines(items, 5.0);

  let dayHeaderLine: TextLineGroup | null = null;
  let dayCols: { day: string; xCenter: number; xLeft: number; xRight: number }[] = [];

  for (const line of lines) {
    const matchedDays: { day: string; xCenter: number }[] = [];
    for (const it of line.items) {
      const m = it.str.match(/^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Mon|Tue|Wed|Thu|Fri|Sat)$/i);
      if (m) {
        const std = STANDARD_DAYS.find((d) => d.toLowerCase().startsWith(m[1].toLowerCase()));
        if (std && !matchedDays.some((x) => x.day === std)) {
          matchedDays.push({ day: std, xCenter: it.x + it.width / 2 });
        }
      }
    }
    if (matchedDays.length >= 3) {
      dayHeaderLine = line;
      matchedDays.sort((a, b) => a.xCenter - b.xCenter);
      dayCols = matchedDays.map((cur, idx) => {
        const prev = idx > 0 ? matchedDays[idx - 1] : null;
        const next = idx < matchedDays.length - 1 ? matchedDays[idx + 1] : null;
        const xLeft = prev ? (prev.xCenter + cur.xCenter) / 2 : cur.xCenter - 45;
        const xRight = next ? (cur.xCenter + next.xCenter) / 2 : cur.xCenter + 45;
        return { day: cur.day, xCenter: cur.xCenter, xLeft, xRight };
      });
      break;
    }
  }

  if (!dayHeaderLine || dayCols.length < 3) return null;

  const firstDayLeft = dayCols[0].xLeft;
  const periodRows: { period: number; yCenter: number; yTop: number; yBottom: number; startTime: string; endTime: string }[] = [];
  const periodItems = items.filter((it) => it.y > dayHeaderLine!.y + 4 && it.x < firstDayLeft);

  for (const it of periodItems) {
    const pm = it.str.match(/^(?:Period\s*)?(VIII|VII|VI|IV|V|III|II|I|P?[1-8])\b/i);
    if (pm) {
      const lbl = pm[1].toUpperCase().replace(/^P/, "");
      const pNum = ROMAN_TO_NUM[lbl] || parseInt(lbl, 10);
      if (pNum >= 1 && pNum <= 8 && !periodRows.some((r) => r.period === pNum)) {
        const def = PERIOD_TIME_DEFAULTS[pNum] || { startTime: "09:00", endTime: "10:00" };
        periodRows.push({
          period: pNum,
          yCenter: it.y,
          yTop: it.y - 18,
          yBottom: it.y + 18,
          startTime: def.startTime,
          endTime: def.endTime,
        });
      }
    }
  }

  periodRows.sort((a, b) => a.yCenter - b.yCenter);
  if (periodRows.length === 0) return null;

  for (let i = 0; i < periodRows.length; i++) {
    const prev = i > 0 ? periodRows[i - 1] : null;
    const next = i < periodRows.length - 1 ? periodRows[i + 1] : null;
    periodRows[i].yTop = prev ? (prev.yCenter + periodRows[i].yCenter) / 2 : periodRows[i].yCenter - 20;
    periodRows[i].yBottom = next ? (periodRows[i].yCenter + next.yCenter) / 2 : periodRows[i].yCenter + 20;
  }

  const slots: ExtractedPdfSlot[] = [];
  for (const pRow of periodRows) {
    for (const dCol of dayCols) {
      const cellItems = items.filter(
        (it) =>
          it.y >= pRow.yTop &&
          it.y <= pRow.yBottom &&
          it.x + it.width / 2 >= dCol.xLeft &&
          it.x + it.width / 2 <= dCol.xRight
      );
      if (cellItems.length === 0) continue;
      const cellText = cellItems.map((i) => i.str).join(" ").trim();
      if (!cellText || cellText === "-" || /^L$/i.test(cellText)) continue;

      const parsed = parseStructuredCellEntry(cellText, defaultRoom, subjectMap, facultyLegend);
      slots.push({
        id: `pdf-slot-${pageNumber}-${dCol.day}-p${pRow.period}-${crypto.randomUUID().slice(0, 8)}`,
        day: dCol.day,
        period: pRow.period,
        subjectCode: parsed.subjectCode,
        subjectName: parsed.subjectName,
        category: parsed.category,
        batch: parsed.batch,
        room: parsed.room,
        faculty: parsed.faculty,
        startTime: pRow.startTime,
        endTime: pRow.endTime,
        sourcePage: pageNumber,
        rawCellText: cellText,
        boundingBox: {
          x: Math.max(0, dCol.xLeft / pageWidth),
          y: Math.max(0, pRow.yTop / pageHeight),
          width: Math.min(1, (dCol.xRight - dCol.xLeft) / pageWidth),
          height: Math.min(1, (pRow.yBottom - pRow.yTop) / pageHeight),
        },
        confidence: parsed.confidence,
        needsReview: parsed.needsReview || parsed.incompatibleBatch,
        reviewReason: parsed.reviewReason,
      });
    }
  }

  return { slots, headerY: dayHeaderLine.y };
}

// -----------------------------------------------------------------------------
// Fallback Tabular List Extractor (for non-grid PDFs)
// -----------------------------------------------------------------------------

function extractSlotsFromTabularList(params: {
  pageNumber: number;
  pageWidth: number;
  pageHeight: number;
  items: PositionedTextItem[];
  defaultRoom: string;
  subjectMap: Map<string, TimetableSubject>;
  facultyLegend: Record<string, string>;
}): ExtractedPdfSlot[] {
  const lines = groupItemsIntoVisualLines(params.items, 4.0);
  const slots: ExtractedPdfSlot[] = [];

  for (const line of lines) {
    const dayMatch = line.text.match(/\b(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday)\b/i);
    if (!dayMatch) continue;
    const matchedDay = STANDARD_DAYS.find((d) => d.toLowerCase() === dayMatch[1].toLowerCase());
    if (!matchedDay) continue;

    // Extract period number (1-8 or Roman I-VIII)
    const periodMatch =
      line.text.match(/\bPeriod\s*[:\-]?\s*([1-8])\b/i) ||
      line.text.match(/\bP([1-8])\b/i) ||
      line.text.match(/\s([1-8])\s+[A-Z]{2,5}-?\d{3}/);
    const periodNum = periodMatch ? parseInt(periodMatch[1], 10) : 0;
    if (!periodNum || periodNum < 1 || periodNum > 8) continue;

    const rest = line.text.replace(dayMatch[0], "").replace(periodMatch?.[0] || "", "").trim();
    const parsed = parseStructuredCellEntry(rest, params.defaultRoom, params.subjectMap, params.facultyLegend);
    const defTime = PERIOD_TIME_DEFAULTS[periodNum] || { startTime: "09:00", endTime: "10:00" };

    slots.push({
      id: `pdf-slot-${params.pageNumber}-${matchedDay}-p${periodNum}-${crypto.randomUUID().slice(0, 8)}`,
      day: matchedDay,
      period: periodNum,
      subjectCode: parsed.subjectCode,
      subjectName: parsed.subjectName,
      category: parsed.category,
      batch: parsed.batch,
      room: parsed.room,
      faculty: parsed.faculty,
      startTime: defTime.startTime,
      endTime: defTime.endTime,
      sourcePage: params.pageNumber,
      rawCellText: line.text,
      boundingBox: {
        x: Math.max(0, line.xLeft / params.pageWidth),
        y: Math.max(0, (line.y - 8) / params.pageHeight),
        width: Math.min(1, Math.max(30, line.xRight - line.xLeft) / params.pageWidth),
        height: Math.min(1, 18 / params.pageHeight),
      },
      confidence: parsed.confidence,
      needsReview: parsed.needsReview || !parsed.subjectCode,
      reviewReason: parsed.reviewReason,
    });
  }

  return slots;
}

// -----------------------------------------------------------------------------
// Comprehensive Cross-PDF Validation & Summary Engine
// -----------------------------------------------------------------------------

export function validateUniversityPdfImport(
  timetables: ExtractedPdfTimetable[],
  existingVersions: PublishedTimetableVersion[] = []
): {
  issues: PdfValidationIssue[];
  summary: UniversityPdfImportSummary;
  enrichedTimetables: ExtractedPdfTimetable[];
} {
  const issues: PdfValidationIssue[] = [];
  const enrichedTimetables = timetables.map((tt) => ({ ...tt, reviewReasons: [...tt.reviewReasons] }));

  // Global cross-timetable indexes for room & faculty conflicts
  // Key: `${day}-P${period}-${roomUpper}` -> array of { tt, slot }
  const roomOccupancy = new Map<string, { tt: ExtractedPdfTimetable; slot: ExtractedPdfSlot }[]>();
  // Key: `${day}-P${period}-${facultyUpper}` -> array of { tt, slot }
  const facultyOccupancy = new Map<string, { tt: ExtractedPdfTimetable; slot: ExtractedPdfSlot }[]>();

  let issueCounter = 1;
  const nextIssueId = () => `iss-${issueCounter++}`;
  const seenScopePages = new Map<string, number>();

  const maxStandardGridDays = enrichedTimetables
    .filter((t) => t.layoutType === "standard_grid" && t.slots.length > 0)
    .reduce((mx, t) => Math.max(mx, new Set(t.slots.map((s) => s.day)).size), 0);

  for (const tt of enrichedTimetables) {
    // 1. Existing database/static match check
    const dbMatch = existingVersions.find(
      (v) =>
        v.isActive &&
        (v.academicYear || "1st Year") === tt.academicYear &&
        v.semester === tt.semester &&
        v.branchCode.toUpperCase() === tt.branchCode.toUpperCase() &&
        normalizeSection(v.section) === normalizeSection(tt.section)
    );
    const staticMatch =
      !dbMatch && tt.academicYear === "1st Year"
        ? UNIVERSITY_DATABASE.timetables.find(
            (st) =>
              st.branchCode.toUpperCase() === tt.branchCode.toUpperCase() &&
              normalizeSection(st.section) === normalizeSection(tt.section)
          )
        : undefined;

    tt.existingMatch = dbMatch
      ? {
          versionId: dbMatch.id,
          versionLabel: dbMatch.versionLabel,
          slotCount: dbMatch.slotCount,
          source: "database",
        }
      : staticMatch
      ? {
          versionId: staticMatch.id,
          versionLabel: "static-master",
          slotCount: staticMatch.slots.length,
          source: "static",
        }
      : null;

    // 2. Scope Validation
    if (tt.layoutType === "scanned") {
      issues.push({
        id: nextIssueId(),
        severity: "error",
        category: "layout",
        message: `Page ${tt.pageNumber} appears to be a scanned/image-only page without selectable text. Manual entry or review is required before publishing.`,
        timetableId: tt.id,
        pageNumber: tt.pageNumber,
      });
    } else if (tt.layoutType === "unrecognized") {
      issues.push({
        id: nextIssueId(),
        severity: "error",
        category: "layout",
        message: `Page ${tt.pageNumber} could not be matched to a valid timetable grid or schedule table.`,
        timetableId: tt.id,
        pageNumber: tt.pageNumber,
      });
    } else if (tt.slots.length === 0) {
      const sheetTag = tt.sourceSheetName ? `Sheet "${tt.sourceSheetName}"` : `Page ${tt.pageNumber}`;
      issues.push({
        id: nextIssueId(),
        severity: "error",
        category: "layout",
        message: `${sheetTag} (${tt.branchCode || "Unknown"} ${tt.section || ""}): Timetable grid contains 0 class slots (empty or unpopulated schedule). Incomplete/empty schedules cannot be published or activated.`,
        timetableId: tt.id,
        pageNumber: tt.pageNumber,
      });
    }

    if (tt.sourceSheetHidden) {
      const sheetTag = tt.sourceSheetName ? `Sheet "${tt.sourceSheetName}"` : `Block ${tt.pageNumber}`;
      issues.push({
        id: nextIssueId(),
        severity: tt.slots.length === 0 || tt.isOutdatedSession ? "error" : "warning",
        category: "scope",
        message: `${sheetTag} is marked HIDDEN in the workbook${tt.isOutdatedSession ? ` (stale Session ${tt.session || "Unknown"})` : ""}. Verify before considering it active.`,
        timetableId: tt.id,
        pageNumber: tt.pageNumber,
      });
    }

    if (tt.isOutdatedSession) {
      const sheetTag = tt.sourceSheetName ? `Sheet "${tt.sourceSheetName}"` : `Page ${tt.pageNumber}`;
      issues.push({
        id: nextIssueId(),
        severity: "error",
        category: "scope",
        field: "session",
        message: `${sheetTag} (${tt.branchCode || "?"} ${tt.section || ""}): Outdated academic session "${tt.session}" detected (${tt.semester || "Unknown Sem"}). Stale sheets cannot be activated as current schedules.`,
        timetableId: tt.id,
        pageNumber: tt.pageNumber,
      });
    }

    if (tt.ambiguousScope) {
      const sheetTag = tt.sourceSheetName ? `Sheet "${tt.sourceSheetName}"` : `Page ${tt.pageNumber}`;
      issues.push({
        id: nextIssueId(),
        severity: "error",
        category: "scope",
        message: `${sheetTag} (${tt.branchCode || "?"} ${tt.section || "?"}): Ambiguous or incomplete scope metadata (${(tt.missingScopeFields || []).join(", ") || "verify header"}). Confirm exact scope before publishing.`,
        timetableId: tt.id,
        pageNumber: tt.pageNumber,
      });
    }

    if (!tt.branchCode || !tt.branchCode.trim()) {
      issues.push({
        id: nextIssueId(),
        severity: "error",
        category: "scope",
        field: "branchCode",
        message: `Page ${tt.pageNumber}: Missing Department / Branch code.`,
        timetableId: tt.id,
        pageNumber: tt.pageNumber,
      });
    }
    if (!tt.academicYear || !tt.academicYear.trim()) {
      issues.push({
        id: nextIssueId(),
        severity: "error",
        category: "scope",
        field: "academicYear",
        message: `Page ${tt.pageNumber}: Missing Academic Year.`,
        timetableId: tt.id,
        pageNumber: tt.pageNumber,
      });
    }
    if (!tt.semester || !tt.semester.trim()) {
      issues.push({
        id: nextIssueId(),
        severity: "error",
        category: "scope",
        field: "semester",
        message: `Page ${tt.pageNumber}: Missing Semester.`,
        timetableId: tt.id,
        pageNumber: tt.pageNumber,
      });
    }
    if (!tt.section || !tt.section.trim()) {
      issues.push({
        id: nextIssueId(),
        severity: "error",
        category: "scope",
        field: "section",
        message: `Page ${tt.pageNumber} (${tt.branchCode || "Unknown Branch"}): Missing Section (e.g. SEC-A).`,
        timetableId: tt.id,
        pageNumber: tt.pageNumber,
      });
    } else if (tt.branchCode && tt.academicYear && tt.semester) {
      const scopeBatch = (tt.targetBatch || "ALL").trim().toUpperCase();
      const scopeKey = `${tt.academicYear.trim().toLowerCase()}|${tt.semester.trim().toLowerCase()}|${tt.branchCode.trim().toUpperCase()}|${normalizeSection(tt.section)}|${scopeBatch}`;
      const firstPage = seenScopePages.get(scopeKey);
      if (firstPage !== undefined) {
        issues.push({
          id: nextIssueId(),
          severity: "error",
          category: "scope",
          message: `Duplicate timetable scope in upload: ${tt.academicYear} ${tt.semester} ${tt.branchCode} ${normalizeSection(tt.section)} (${scopeBatch}) appears multiple times (Pages ${firstPage} & ${tt.pageNumber}). Consolidate or exclude duplicate scopes before publishing.`,
          timetableId: tt.id,
          pageNumber: tt.pageNumber,
        });
      } else {
        seenScopePages.set(scopeKey, tt.pageNumber);
      }
    }

    // 3. Partial / incomplete schedule safeguard — never allow incomplete schedules to use REPLACE_SCOPE
    const distinctDays = new Set(tt.slots.map((s) => s.day));
    const missingExpectedSaturday = maxStandardGridDays >= 6 && distinctDays.size < 6;
    const missingGridLegend = tt.layoutType === "standard_grid" && tt.slots.length > 0 && tt.subjects.length === 0;
    tt.isPartialSchedule =
      tt.slots.length > 0 &&
      (tt.slots.length < 10 ||
        distinctDays.size < 5 ||
        (tt.layoutType === "standard_grid" && (missingExpectedSaturday || missingGridLegend)));
    if (tt.isPartialSchedule) {
      tt.importMode = "MERGE_PARTIAL";
      issues.push({
        id: nextIssueId(),
        severity: "warning",
        category: "partial",
        message: `Page ${tt.pageNumber} (${tt.branchCode} ${tt.section}) looks like an incomplete or partial schedule (${tt.slots.length} slots across ${distinctDays.size} days${missingGridLegend ? ", legend missing" : ""}). Defaulted to MERGE_PARTIAL to prevent accidental destructive replacement.`,
        timetableId: tt.id,
        pageNumber: tt.pageNumber,
      });
    }

    // 4. Per-Slot Validation
    const exactSlotMap = new Map<string, ExtractedPdfSlot>();
    const subjectLegendCodes = new Set(tt.subjects.map((s) => normalizeCodeKey(s.code)));

    for (const slot of tt.slots) {
      if (!slot.subjectCode || !slot.subjectCode.trim()) {
        issues.push({
          id: nextIssueId(),
          severity: "error",
          category: "subject",
          field: "subjectCode",
          message: `Page ${slot.sourcePage} (${tt.branchCode} ${tt.section} ${slot.day} P${slot.period}): Missing subject code.`,
          timetableId: tt.id,
          slotId: slot.id,
          pageNumber: slot.sourcePage,
        });
      }

      const isNonAcademicCode = isNonAcademicSlotCode(slot.subjectCode || "");

      if (!slot.subjectName || !slot.subjectName.trim() || slot.subjectName === slot.subjectCode) {
        issues.push({
          id: nextIssueId(),
          severity: "warning",
          category: "subject",
          field: "subjectName",
          message: `Page ${slot.sourcePage} (${tt.branchCode} ${tt.section} ${slot.day} P${slot.period}): Full subject name missing or unmapped for "${slot.subjectCode || "Unknown"}".`,
          timetableId: tt.id,
          slotId: slot.id,
          pageNumber: slot.sourcePage,
        });
      }

      if (!isNonAcademicCode && subjectLegendCodes.size > 0 && slot.subjectCode && !subjectLegendCodes.has(normalizeCodeKey(slot.subjectCode))) {
        issues.push({
          id: nextIssueId(),
          severity: "warning",
          category: "subject",
          field: "subjectCode",
          message: `Page ${slot.sourcePage} (${tt.branchCode} ${tt.section} ${slot.day} P${slot.period}): Subject code "${slot.subjectCode}" was not found in the page legend.`,
          timetableId: tt.id,
          slotId: slot.id,
          pageNumber: slot.sourcePage,
        });
      }

      if (!STANDARD_DAYS.includes(slot.day as any)) {
        issues.push({
          id: nextIssueId(),
          severity: "error",
          category: "period",
          field: "day",
          message: `Page ${slot.sourcePage}: Invalid day "${slot.day}".`,
          timetableId: tt.id,
          slotId: slot.id,
          pageNumber: slot.sourcePage,
        });
      }

      if (!Number.isInteger(slot.period) || slot.period < 1 || slot.period > 8) {
        issues.push({
          id: nextIssueId(),
          severity: "error",
          category: "period",
          field: "period",
          message: `Page ${slot.sourcePage} (${tt.branchCode} ${tt.section} ${slot.day}): Invalid period ${slot.period}. Expected 1–8.`,
          timetableId: tt.id,
          slotId: slot.id,
          pageNumber: slot.sourcePage,
        });
      }

      if (slot.startTime && slot.endTime && slot.startTime >= slot.endTime) {
        issues.push({
          id: nextIssueId(),
          severity: "error",
          category: "time",
          field: "startTime",
          message: `Page ${slot.sourcePage} (${slot.day} P${slot.period}): Invalid time range ${slot.startTime}–${slot.endTime}.`,
          timetableId: tt.id,
          slotId: slot.id,
          pageNumber: slot.sourcePage,
        });
      }

      if (!["ALL", "P1", "P2", "P3", "P4"].includes((slot.batch || "ALL").toUpperCase())) {
        issues.push({
          id: nextIssueId(),
          severity: "error",
          category: "batch",
          field: "batch",
          message: `Page ${slot.sourcePage} (${tt.branchCode} ${tt.section} ${slot.day} P${slot.period}): Incompatible batch "${slot.batch}". Expected ALL, P1, P2, P3, or P4.`,
          timetableId: tt.id,
          slotId: slot.id,
          pageNumber: slot.sourcePage,
        });
      }

      if (!slot.room || slot.room === "TBD" || slot.room === "Room-TBD") {
        issues.push({
          id: nextIssueId(),
          severity: "warning",
          category: "room",
          field: "room",
          message: `Page ${slot.sourcePage} (${tt.branchCode} ${tt.section} ${slot.day} P${slot.period}): Room number missing or unresolved for ${slot.subjectCode}.`,
          timetableId: tt.id,
          slotId: slot.id,
          pageNumber: slot.sourcePage,
        });
      }

      if (slot.needsReview) {
        issues.push({
          id: nextIssueId(),
          severity: "warning",
          category: "layout",
          message:
            slot.reviewReason ||
            `Page ${slot.sourcePage} (${tt.branchCode} ${tt.section} ${slot.day} P${slot.period}): Entry flagged for manual review.`,
          timetableId: tt.id,
          slotId: slot.id,
          pageNumber: slot.sourcePage,
        });
      }

      // Duplicate & batch overlap checks within the same timetable
      const exactKey = `${slot.day}-P${slot.period}-${(slot.batch || "ALL").toUpperCase()}`;
      const allKey = `${slot.day}-P${slot.period}-ALL`;

      if (exactSlotMap.has(exactKey)) {
        const existing = exactSlotMap.get(exactKey)!;
        issues.push({
          id: nextIssueId(),
          severity: "error",
          category: "duplicate",
          message: `Page ${slot.sourcePage} (${tt.branchCode} ${tt.section}): Duplicate / conflicting entry on ${slot.day} Period ${slot.period} Batch ${slot.batch} (${slot.subjectCode} vs ${existing.subjectCode}).`,
          timetableId: tt.id,
          slotId: slot.id,
          pageNumber: slot.sourcePage,
        });
      } else if (slot.batch !== "ALL" && exactSlotMap.has(allKey)) {
        const existing = exactSlotMap.get(allKey)!;
        const isExistingActivity = isNonAcademicSlotCode(existing.subjectCode || "");
        issues.push({
          id: nextIssueId(),
          severity: isExistingActivity ? "warning" : "error",
          category: "batch",
          message: isExistingActivity
            ? `Page ${slot.sourcePage} (${tt.branchCode} ${tt.section}): Non-academic slot (${existing.subjectCode}) runs concurrently with Batch ${slot.batch} (${slot.subjectCode}) on ${slot.day} Period ${slot.period}.`
            : `Page ${slot.sourcePage} (${tt.branchCode} ${tt.section}): Batch ${slot.batch} class (${slot.subjectCode}) overlaps with full-section class (${existing.subjectCode}) on ${slot.day} Period ${slot.period}.`,
          timetableId: tt.id,
          slotId: slot.id,
          pageNumber: slot.sourcePage,
        });
      } else {
        exactSlotMap.set(exactKey, slot);
      }

      // Record room occupancy for cross-class conflict check (physical room cannot host two classes at the same time)
      const cleanRoom = (slot.room || "").trim().toUpperCase();
      if (
        cleanRoom &&
        !["TBD", "ROOM-TBD", "PHYSICS LAB", "CHEMISTRY LAB", "MICRO LAB", "LIBRARY", "ACTIVITY / CSA"].includes(cleanRoom)
      ) {
        const rKey = `${slot.day}|P${slot.period}|${cleanRoom}`;
        const list = roomOccupancy.get(rKey) || [];
        list.push({ tt, slot });
        roomOccupancy.set(rKey, list);
      }

      // Record faculty occupancy for cross-class conflict check (resolved faculty cannot teach two classes simultaneously)
      const cleanFac = (slot.faculty || "").trim().toUpperCase();
      if (cleanFac && cleanFac !== "FACULTY" && cleanFac.length >= 2) {
        // Only match full resolved faculty names to avoid cross-department same-initial false positives
        const resolvedParts = cleanFac.split("/").map((p) => p.trim()).filter((p) => p.includes("("));
        for (const facFull of resolvedParts) {
          const fKey = `${slot.day}|P${slot.period}|${facFull}`;
          const list = facultyOccupancy.get(fKey) || [];
          list.push({ tt, slot });
          facultyOccupancy.set(fKey, list);
        }
      }
    }

    // Check if an ALL slot was added AFTER a batch slot in the same day+period
    for (const slot of tt.slots) {
      if (slot.batch === "ALL") {
        const batchConflict = tt.slots.find(
          (other) => other.id !== slot.id && other.day === slot.day && other.period === slot.period && other.batch !== "ALL"
        );
        if (batchConflict && !issues.some((i) => i.category === "batch" && i.slotId === slot.id)) {
          const isActivity = isNonAcademicSlotCode(slot.subjectCode || "");
          issues.push({
            id: nextIssueId(),
            severity: isActivity ? "warning" : "error",
            category: "batch",
            message: isActivity
              ? `Page ${slot.sourcePage} (${tt.branchCode} ${tt.section}): Non-academic slot (${slot.subjectCode}) runs concurrently with Batch ${batchConflict.batch} (${batchConflict.subjectCode}) on ${slot.day} Period ${slot.period}.`
              : `Page ${slot.sourcePage} (${tt.branchCode} ${tt.section}): Full-section class (${slot.subjectCode}) overlaps with Batch ${batchConflict.batch} (${batchConflict.subjectCode}) on ${slot.day} Period ${slot.period}.`,
            timetableId: tt.id,
            slotId: slot.id,
            pageNumber: slot.sourcePage,
          });
        }
      }
    }

    // Informational summary per timetable
    const multiPeriodLabs = new Set(tt.slots.filter((s) => s.mergedGroupId).map((s) => s.mergedGroupId)).size;
    issues.push({
      id: nextIssueId(),
      severity: "info",
      category: "layout",
      message: `Page ${tt.pageNumber} (${tt.branchCode || "?"} ${tt.section || "?"}): Extracted ${tt.slots.length} slots, ${tt.subjects.length} legend subjects, ${Object.keys(tt.facultyLegend).length} mapped faculty${multiPeriodLabs > 0 ? `, and ${multiPeriodLabs} multi-period practical blocks` : ""}.`,
      timetableId: tt.id,
      pageNumber: tt.pageNumber,
    });
  }

  // 5. Cross-Timetable Room Conflicts
  for (const [, entries] of roomOccupancy.entries()) {
    const distinctScopes = new Map<string, { tt: ExtractedPdfTimetable; slot: ExtractedPdfSlot }>();
    for (const e of entries) {
      const scopeKey = `${e.tt.branchCode}-${e.tt.section}`;
      if (!distinctScopes.has(scopeKey)) distinctScopes.set(scopeKey, e);
    }
    if (distinctScopes.size > 1) {
      const items = Array.from(distinctScopes.values());
      const desc = items.map((i) => `${i.tt.branchCode} ${i.tt.section} (${i.slot.subjectCode})`).join(" vs ");
      issues.push({
        id: nextIssueId(),
        severity: "warning",
        category: "conflict",
        message: `Room Conflict: Room ${items[0].slot.room} is double-booked on ${items[0].slot.day} Period ${items[0].slot.period}: ${desc}.`,
        timetableId: items[0].tt.id,
        slotId: items[0].slot.id,
        pageNumber: items[0].slot.sourcePage,
      });
    }
  }

  // 6. Cross-Timetable Faculty Conflicts
  for (const [, entries] of facultyOccupancy.entries()) {
    const distinctScopes = new Map<string, { tt: ExtractedPdfTimetable; slot: ExtractedPdfSlot }>();
    for (const e of entries) {
      const scopeKey = `${e.tt.branchCode}-${e.tt.section}`;
      if (!distinctScopes.has(scopeKey)) distinctScopes.set(scopeKey, e);
    }
    if (distinctScopes.size > 1) {
      const items = Array.from(distinctScopes.values());
      const desc = items.map((i) => `${i.tt.branchCode} ${i.tt.section}`).join(" & ");
      issues.push({
        id: nextIssueId(),
        severity: "warning",
        category: "conflict",
        message: `Faculty Scheduling Conflict: ${items[0].slot.faculty} is assigned to multiple sections (${desc}) on ${items[0].slot.day} Period ${items[0].slot.period}.`,
        timetableId: items[0].tt.id,
        slotId: items[0].slot.id,
        pageNumber: items[0].slot.sourcePage,
      });
    }
  }

  // 7. Build Grouped Summary (Year -> Semester -> Branch -> Section -> Batch)
  const groupedBreakdown: PdfImportBatchSummaryGroup[] = [];
  const branchesSet = new Set<string>();
  const sectionsSet = new Set<string>();
  const batchesSet = new Set<string>();
  let totalEntriesToCreate = 0;
  let totalEntriesToReplace = 0;

  for (const tt of enrichedTimetables) {
    if (tt.branchCode) branchesSet.add(tt.branchCode);
    if (tt.branchCode && tt.section) sectionsSet.add(`${tt.branchCode}-${tt.section}`);
    const slotBatches = Array.from(new Set(tt.slots.map((s) => s.batch || "ALL")));
    slotBatches.forEach((b) => batchesSet.add(b));

    const ttErrors = issues.filter((i) => i.timetableId === tt.id && i.severity === "error").length;
    const ttWarnings = issues.filter((i) => i.timetableId === tt.id && i.severity === "warning").length;
    const ttReviewSlots = tt.slots.filter((s) => s.needsReview).length;

    const existingCount = tt.existingMatch?.slotCount || 0;
    const entriesCreated = tt.importMode === "REPLACE_SCOPE" ? tt.slots.length : tt.slots.length;
    const entriesReplaced = tt.importMode === "REPLACE_SCOPE" ? existingCount : 0;

    totalEntriesToCreate += entriesCreated;
    totalEntriesToReplace += entriesReplaced;

    if (ttErrors > 0 || ttReviewSlots > 0 || tt.missingScopeFields.length > 0) {
      tt.requiresManualReview = true;
    }

    groupedBreakdown.push({
      academicYear: tt.academicYear || "Unknown Year",
      semester: tt.semester || "Unknown Semester",
      branchCode: tt.branchCode || "UNKNOWN",
      branchName: tt.branch || tt.branchCode || "Unassigned Branch",
      section: tt.section || "UNASSIGNED",
      batches: tt.batches.length > 0 ? tt.batches : slotBatches,
      timetableId: tt.id,
      slotCount: tt.slots.length,
      entriesCreated,
      entriesReplaced,
      importMode: tt.importMode,
      isPartialSchedule: tt.isPartialSchedule,
      errorCount: ttErrors,
      warningCount: ttWarnings,
      needsReviewCount: ttReviewSlots,
    });
  }

  // Sort grouped summary hierarchy cleanly: Year -> Semester -> Branch -> Section
  groupedBreakdown.sort(
    (a, b) =>
      a.academicYear.localeCompare(b.academicYear) ||
      a.semester.localeCompare(b.semester) ||
      a.branchCode.localeCompare(b.branchCode) ||
      a.section.localeCompare(b.section)
  );

  const summary: UniversityPdfImportSummary = {
    totalPagesProcessed: new Set(enrichedTimetables.flatMap((t) => t.pageNumbers)).size,
    totalTimetableGridsDetected: enrichedTimetables.length,
    totalScheduleEntriesExtracted: enrichedTimetables.reduce((acc, t) => acc + t.slots.length, 0),
    totalBranchesAffected: branchesSet.size,
    totalSectionsAffected: sectionsSet.size,
    totalBatchesAffected: batchesSet.size,
    totalEntriesToCreate,
    totalEntriesToReplace,
    errorCount: issues.filter((i) => i.severity === "error").length,
    warningCount: issues.filter((i) => i.severity === "warning").length,
    infoCount: issues.filter((i) => i.severity === "info").length,
    entriesRequiringManualReview: enrichedTimetables.reduce(
      (acc, t) => acc + t.slots.filter((s) => s.needsReview).length,
      0
    ),
    pagesRequiringManualReview: enrichedTimetables.filter((t) => t.requiresManualReview).length,
    groupedBreakdown,
  };

  return { issues, summary, enrichedTimetables };
}

// -----------------------------------------------------------------------------
// Cross-Page Continuation & Tight Header Boundary Helpers
// -----------------------------------------------------------------------------

interface ActiveGridContinuationState {
  tt: ExtractedPdfTimetable;
  columns: PeriodColumnAnchor[];
  dayLabelMaxX: number;
  lastExtractedDay?: string;
}

function findGridHeaderStartY(
  textItems: PositionedTextItem[],
  minSearchY: number,
  gridHeaderY: number
): number {
  const aboveItems = textItems.filter((it) => it.y >= minSearchY && it.y < gridHeaderY - 1);
  if (aboveItems.length === 0) return Math.max(minSearchY, gridHeaderY - 48);

  const lines = groupItemsIntoVisualLines(aboveItems, 5.0).sort((a, b) => b.y - a.y);
  let topY = gridHeaderY - 4;
  let lastMatchedY = gridHeaderY;

  for (const line of lines) {
    const txt = line.text.trim();
    if (!txt) continue;
    // Hard stops separating a prior grid or footer from this grid's header block
    if (/O\/C\s*Timetable|Dean\s*UGS/i.test(txt)) break;
    if (/^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday)\b/i.test(txt)) break;
    if (/\b(?:THEORY(?:\s+AND\s+PRACTICAL)?|PRACTICAL)\b/i.test(txt)) break;
    if (gridHeaderY - line.y > 115) break;
    if (lastMatchedY - line.y > 70) break;

    const looksLikeHeaderMeta =
      /M\.M\.M\.|University|Institute|Timetable|Session\s*20\d{2}|Branch\s*:|Sem(?:ester)?\s*:|Year\s*:|Room\s*(?:No\.?|Number)?|SEC(?:TION)?\s*[-:\s]*[A-E]|B\.?\s*Tech|B\.?\s*Pharm|BBA|Computer|Engineering/i.test(
        txt
      );
    if (!looksLikeHeaderMeta) break;

    topY = Math.min(topY, line.y - 4);
    lastMatchedY = line.y;
  }

  return Math.max(minSearchY, topY);
}

function findContinuationLegendBoundaryY(
  items: PositionedTextItem[],
  dayLabelMaxX: number,
  fallbackBottomY: number
): number {
  const lines = groupItemsIntoVisualLines(items, 5.0);
  let lastWeekdayY = -1;
  for (const line of lines) {
    if (line.items.some((it) => it.x <= dayLabelMaxX + 8 && /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday)$/i.test(it.str.trim()))) {
      lastWeekdayY = Math.max(lastWeekdayY, line.y);
    }
  }

  for (const line of lines) {
    if (lastWeekdayY >= 0 && line.y <= lastWeekdayY + 12) continue;
    const txt = line.text.trim();
    if (/^O\/C\s*Timetable|^Dean\s*UGS/i.test(txt)) {
      return Math.min(fallbackBottomY, line.y - 3);
    }
    const hasLeftCode = line.items.some(
      (it) => it.x < 100 && /^[A-Z]{2,5}[-\s]?[A-Z]?\d{2,4}[A-Z]{0,2}$/.test(it.str.trim().replace(/:$/, "")) && !isRoomCodeToken(it.str)
    );
    const hasSwappedTypeAndCode =
      /\b(?:THEORY(?:\s+AND\s+PRACTICAL)?|PRACTICAL)\b/i.test(txt) &&
      line.items.some((it) => it.x < 310 && /^[A-Z]{2,5}[-\s]?[A-Z]?\d{2,4}[A-Z]{0,2}$/.test(it.str.trim()) && !isRoomCodeToken(it.str));
    const hasColonLegend = /^[A-Z]{2,5}[-\s]?[A-Z]?\d{2,4}[A-Z]{0,2}\s*[:\-–]\s+.+$/i.test(txt);
    const looksLikeStandaloneFacLegend =
      lastWeekdayY < 0 &&
      (/\([A-Z]{2,6}\)/.test(txt) || /^[A-Z]{2,5}\s*[=\-]\s*(?:Dr|Prof|Mr|Ms|Mrs)/i.test(txt)) &&
      !/\b(?:TL|CL|ITRC|LAB)-\d/i.test(txt) &&
      !/^P\s*\/\s*[1-4]|^T\s*\/?\s*[1-4]/i.test(txt);

    if (hasLeftCode || hasSwappedTypeAndCode || hasColonLegend || looksLikeStandaloneFacLegend) {
      return Math.min(fallbackBottomY, line.y - 3);
    }
  }

  return fallbackBottomY;
}

function buildSubjectMapFromList(subjects: TimetableSubject[]): Map<string, TimetableSubject> {
  const m = new Map<string, TimetableSubject>();
  for (const s of subjects) {
    m.set(s.code, s);
    m.set(normalizeCodeKey(s.code), s);
  }
  return m;
}

function reEnrichTimetableSlotsFromLegend(tt: ExtractedPdfTimetable) {
  const subjectMap = buildSubjectMapFromList(tt.subjects);
  for (const slot of tt.slots) {
    const parsed = parseStructuredCellEntry(
      slot.rawCellText || slot.subjectCode || "",
      tt.room,
      subjectMap,
      tt.facultyLegend
    );
    if (parsed.subjectCode) {
      slot.subjectCode = parsed.subjectCode;
      slot.subjectName = parsed.subjectName;
    }
    if (parsed.faculty) {
      slot.faculty = parsed.faculty;
    }
    slot.confidence = parsed.confidence;
    slot.needsReview = parsed.needsReview || parsed.incompatibleBatch;
    slot.reviewReason = parsed.incompatibleBatch
      ? `Incompatible batch "${parsed.batch}" extracted from "${slot.rawCellText}".`
      : parsed.reviewReason;
  }
  const batchesFound = Array.from(
    new Set(tt.slots.map((s) => s.batch).filter((b) => b && b !== "ALL"))
  ).sort();
  if (batchesFound.length > 0) {
    tt.batches = batchesFound;
  }
  tt.requiresManualReview =
    tt.scopeConfidence === "low" ||
    tt.slots.length === 0 ||
    tt.slots.some((s) => s.needsReview);
}

function stitchContinuationSegmentIntoPreviousGrid(params: {
  state: ActiveGridContinuationState;
  pageNumber: number;
  pageWidth: number;
  pageHeight: number;
  regionItems: PositionedTextItem[];
  vectorBoxes: VectorRectBox[];
  hLines: { y: number; x1: number; x2: number }[];
  vLines: { x: number; y1: number; y2: number }[];
}): number {
  const { state, pageNumber, pageWidth, pageHeight, regionItems, vectorBoxes, hLines, vLines } = params;
  const { tt, columns, dayLabelMaxX } = state;
  if (regionItems.length === 0) return 0;

  const regionMaxY = Math.max(...regionItems.map((i) => i.y + i.height)) + 5;
  const legendStartY = findContinuationLegendBoundaryY(regionItems, dayLabelMaxX, regionMaxY);

  const legendItems = regionItems.filter((it) => it.y >= legendStartY);
  const { subjects: newSubjs, facultyLegend: newFac } = parsePageLegend(legendItems);

  for (const s of newSubjs) {
    if (!tt.subjects.some((existing) => normalizeCodeKey(existing.code) === normalizeCodeKey(s.code))) {
      tt.subjects.push(s);
    }
  }
  for (const [abbr, name] of Object.entries(newFac)) {
    if (!tt.facultyLegend[abbr]) {
      tt.facultyLegend[abbr] = name;
    }
  }

  const enrichedSubjectMap = buildSubjectMapFromList(tt.subjects);
  const gridOnlyItems = regionItems.filter((it) => it.y < legendStartY);
  const dayRows = detectDayRows(
    gridOnlyItems,
    dayLabelMaxX,
    -1,
    legendStartY,
    hLines,
    pageWidth
  );

  // Extract continuation slots (including orphaned tail above dayRows[0].yTop mapped to state.lastExtractedDay)
  let addedCount = 0;
  let updatedTailCount = 0;
  if (dayRows.length > 0 || gridOnlyItems.length > 0) {
    const newSlots =
      dayRows.length > 0
        ? extractSlotsFromStandardGrid({
            pageNumber,
            pageWidth,
            pageHeight,
            gridItems: gridOnlyItems,
            vectorBoxes,
            vLines,
            columns,
            dayRows,
            orphanTailDay: state.lastExtractedDay,
            defaultRoom: tt.room,
            subjectMap: enrichedSubjectMap,
            facultyLegend: tt.facultyLegend,
          })
        : [];

    for (const ns of newSlots) {
      // Skip duplicate boundary-split repeat of the exact same class already captured at bottom of previous page
      const isCrossPageRepeat = tt.slots.some(
        (ex) =>
          ex.sourcePage !== pageNumber &&
          ex.day === ns.day &&
          ex.period === ns.period &&
          ex.batch.toUpperCase() === ns.batch.toUpperCase() &&
          ex.subjectCode &&
          ns.subjectCode &&
          normalizeCodeKey(ex.subjectCode) === normalizeCodeKey(ns.subjectCode)
      );
      if (isCrossPageRepeat) continue;

      // If ns is a wrapped tail fragment (no subjectCode) on a boundary day (like orphan Monday tail or repeated Thursday tail),
      // merge it onto an existing parent slot in that exact (day, period) rather than adding an orphan empty-code slot!
      if (!ns.subjectCode) {
        const candidates = tt.slots.filter(
          (ex) => ex.sourcePage !== pageNumber && ex.day === ns.day && ex.period === ns.period
        );
        const parentSlot =
          candidates.find((ex) => /[-/]\s*$/.test(ex.rawCellText || "")) ||
          (candidates.length === 1 ? candidates[0] : undefined);
        if (parentSlot) {
          const tail = (ns.rawCellText || "").trim();
          const base = (parentSlot.rawCellText || "").trim();
          if (tail && !base.includes(tail)) {
            parentSlot.rawCellText = /[-/]$/.test(base) ? `${base}${tail}` : `${base} ${tail}`;
            updatedTailCount++;
          }
          continue;
        }
      }

      tt.slots.push(ns);
      addedCount++;
    }

    if (dayRows.length > 0) {
      state.lastExtractedDay = dayRows[dayRows.length - 1].day;
    }
  }

  const contributedContent =
    addedCount > 0 ||
    updatedTailCount > 0 ||
    newSubjs.length > 0 ||
    Object.keys(newFac).length > 0;
  if (contributedContent && !tt.pageNumbers.includes(pageNumber)) {
    tt.pageNumbers.push(pageNumber);
  }
  reEnrichTimetableSlotsFromLegend(tt);
  return addedCount;
}

// -----------------------------------------------------------------------------
// Main Entry Point: Extract University-Wide Timetables from PDF Buffer
// -----------------------------------------------------------------------------

export async function extractUniversityPdfTimetables(
  buffer: Buffer,
  options: {
    fileName: string;
    fileSizeBytes: number;
    defaultSession?: string;
    existingVersions?: PublishedTimetableVersion[];
    onProgress?: (progress: PdfExtractionProgress) => void;
  }
): Promise<UniversityPdfImportPreview> {
  // Validate %PDF- header bytes
  const magic = buffer.slice(0, 5).toString("ascii");
  if (!magic.startsWith("%PDF-")) {
    throw new Error("Invalid PDF file: Missing %PDF- signature header.");
  }

  const pdfjsLib = await loadPdfJs();
  const loadingTask = pdfjsLib.getDocument({
    data: new Uint8Array(buffer),
    verbosity: 0,
    isEvalSupported: false,
    useWorkerFetch: false,
  });

  const doc = await loadingTask.promise;
  const totalPages = doc.numPages || 0;
  if (totalPages === 0) {
    throw new Error("The uploaded PDF contains 0 pages.");
  }

  const pageStatuses: PdfPageExtractionStatus[] = [];
  const extractedTimetables: ExtractedPdfTimetable[] = [];
  let lastGridState: ActiveGridContinuationState | null = null;

  options.onProgress?.({
    stage: "loading",
    pageNumber: 0,
    totalPages,
    timetablesDetected: 0,
    entriesExtracted: 0,
    pagesRequiringReview: 0,
    message: `Loaded PDF (${totalPages} pages). Initializing layout & grid analyzer...`,
  });

  for (let pageNum = 1; pageNum <= totalPages; pageNum++) {
    try {
      const page = await doc.getPage(pageNum);
      const features = await extractPageFeatures(page, pdfjsLib.OPS || {});
      const { pageWidth, pageHeight, textItems, vectorBoxes, hasImages } = features;

      // Case 1: Scanned / Image-Only page
      if (textItems.length < 4 && hasImages) {
        lastGridState = null;
        const scannedTt: ExtractedPdfTimetable = {
          id: `pdf-tt-p${pageNum}-scanned`,
          pageNumber: pageNum,
          pageNumbers: [pageNum],
          degree: "B.Tech",
          branch: "Unidentified (Scanned Page)",
          branchCode: "",
          section: "",
          room: "TBD",
          session: "2026-27",
          academicYear: "",
          semester: "",
          batches: ["P1", "P2"],
          subjects: [],
          facultyLegend: {},
          slots: [],
          scopeConfidence: "low",
          missingScopeFields: ["branchCode", "section", "academicYear", "semester"],
          requiresManualReview: true,
          reviewReasons: [`Page ${pageNum} is a scanned image without selectable text.`],
          isPartialSchedule: false,
          importMode: "REPLACE_SCOPE",
          layoutType: "scanned",
          rawHeaderText: "",
        };
        extractedTimetables.push(scannedTt);
        pageStatuses.push({
          pageNumber: pageNum,
          status: "manual_review",
          timetablesDetected: 1,
          entriesExtracted: 0,
          isScanned: true,
          message: "Scanned image page detected — flagged for manual review.",
          pageWidth,
          pageHeight,
        });
      } else if (textItems.length < 3) {
        pageStatuses.push({
          pageNumber: pageNum,
          status: "empty",
          timetablesDetected: 0,
          entriesExtracted: 0,
          isScanned: false,
          message: "Blank or minimal text page skipped.",
          pageWidth,
          pageHeight,
        });
      } else {
        // Case 2: Detect all timetable grid headers (supports 1 or multiple grids per page!)
        const headerRows: { y: number; items: PositionedTextItem[] }[] = [];
        const lines = groupItemsIntoVisualLines(textItems, 5.0);
        for (const line of lines) {
          const joined = line.text;
          const periodCount = (joined.match(/\b(VIII|VII|VI|IV|V|III|II|I|P[1-8])\s*\(\s*\d{1,2}[:.]\d{2}/gi) || []).length;
          const explicitPeriodWords = (joined.match(/\bPeriod\s+(?:VIII|VII|VI|IV|V|III|II|I|[1-8])\b/gi) || []).length;
          if (/Day\/Period/i.test(joined) || periodCount >= 3 || explicitPeriodWords >= 3) {
            headerRows.push({ y: line.y, items: line.items });
          }
        }

        if (headerRows.length > 0) {
          let prefixEntriesAdded = 0;
          const firstHdrStartY = findGridHeaderStartY(textItems, 0, headerRows[0].y);

          // If there is an orphan grid tail / legend continuation above grid 0, stitch it into the preceding timetable!
          if (lastGridState && firstHdrStartY > 18) {
            const prefixItems = textItems.filter((it) => it.y < firstHdrStartY);
            const prefixHasOwnBranch = prefixItems.some((it) => /\bBranch\s*:/i.test(it.str));
            if (prefixItems.length > 0 && !prefixHasOwnBranch) {
              prefixEntriesAdded = stitchContinuationSegmentIntoPreviousGrid({
                state: lastGridState,
                pageNumber: pageNum,
                pageWidth,
                pageHeight,
                regionItems: prefixItems,
                vectorBoxes,
                hLines: features.hLines,
                vLines: features.vLines,
              });
            }
          }

          let prevGridEndY = firstHdrStartY;
          for (let gIdx = 0; gIdx < headerRows.length; gIdx++) {
            const hdr = headerRows[gIdx];
            const hdrStartY = gIdx === 0 ? firstHdrStartY : findGridHeaderStartY(textItems, prevGridEndY, hdr.y);
            const nextHdrStartY =
              gIdx < headerRows.length - 1
                ? findGridHeaderStartY(textItems, hdr.y + 40, headerRows[gIdx + 1].y)
                : pageHeight;

            const columns = detectPeriodColumns(hdr.items, pageWidth);
            const dayLabelMaxX = Math.max(70, (columns[0]?.xLeft ?? 75) + 12);
            const scopedItems = textItems.filter((it) => it.y >= hdrStartY && it.y <= nextHdrStartY);
            const dayRows = detectDayRows(
              scopedItems,
              dayLabelMaxX,
              hdr.y,
              nextHdrStartY,
              features.hLines,
              pageWidth
            );

            // Header scope items sit strictly inside this grid's own header metadata block (no prior-grid bleed!)
            const headerScopeItems = textItems.filter(
              (it) => it.y >= hdrStartY && it.y < hdr.y - 2
            );
            const scope = parseHeaderScope(headerScopeItems, textItems);

            // Legend items sit below the Saturday / last day row up to nextHdrStartY
            const lastDayBottomY =
              dayRows.length > 0 ? dayRows[dayRows.length - 1].yBottom : hdr.y + 260;
            const legendItems = textItems.filter(
              (it) => it.y >= lastDayBottomY && it.y <= nextHdrStartY
            );
            const { subjects, subjectMap, facultyLegend } = parsePageLegend(legendItems);

            const slots = extractSlotsFromStandardGrid({
              pageNumber: pageNum,
              pageWidth,
              pageHeight,
              gridItems: scopedItems,
              vectorBoxes,
              vLines: features.vLines,
              columns,
              dayRows,
              defaultRoom: scope.room,
              subjectMap,
              facultyLegend,
            });

            prevGridEndY = nextHdrStartY;

            const batchesFound = Array.from(
              new Set(slots.map((s) => s.batch).filter((b) => b && b !== "ALL"))
            ).sort();

            const reviewReasons = [...scope.notes];
            if (scope.missingScopeFields.length > 0) {
              reviewReasons.push(`Missing scope fields: ${scope.missingScopeFields.join(", ")}`);
            }
            if (slots.length === 0) {
              reviewReasons.push("No class entries extracted from timetable grid.");
            }

            const tt: ExtractedPdfTimetable = {
              id: `pdf-tt-p${pageNum}-g${gIdx + 1}-${crypto.randomUUID().slice(0, 6)}`,
              pageNumber: pageNum,
              pageNumbers: [pageNum],
              degree: scope.degree,
              branch: scope.branch,
              branchCode: scope.branchCode,
              section: scope.section,
              room: scope.room,
              session: scope.session || options.defaultSession || "2026-27",
              academicYear: scope.academicYear,
              semester: scope.semester,
              batches: batchesFound.length > 0 ? batchesFound : ["P1", "P2"],
              subjects,
              facultyLegend,
              slots,
              scopeConfidence: scope.scopeConfidence,
              missingScopeFields: scope.missingScopeFields,
              requiresManualReview:
                scope.scopeConfidence === "low" ||
                slots.length === 0 ||
                slots.some((s) => s.needsReview),
              reviewReasons,
              isPartialSchedule: false,
              importMode: "REPLACE_SCOPE",
              layoutType: "standard_grid",
              rawHeaderText: scope.rawHeaderText,
            };

            extractedTimetables.push(tt);
            lastGridState = {
              tt,
              columns,
              dayLabelMaxX,
              lastExtractedDay: dayRows.length > 0 ? dayRows[dayRows.length - 1].day : undefined,
            };
          }

          const pageSlots =
            extractedTimetables
              .filter((t) => t.pageNumber === pageNum)
              .reduce((acc, t) => acc + t.slots.length, 0) + prefixEntriesAdded;
          const needsRev = extractedTimetables.some(
            (t) => t.pageNumber === pageNum && t.requiresManualReview
          );

          pageStatuses.push({
            pageNumber: pageNum,
            status: needsRev ? "manual_review" : "parsed",
            timetablesDetected: headerRows.length,
            entriesExtracted: pageSlots,
            isScanned: false,
            pageWidth,
            pageHeight,
          });
        } else {
          // Before falling back to transposed/tabular/unrecognized, check if this page is a headerless continuation
          // (e.g. Tue-Sat / Saturday / Legend overflow pages 5, 13, 19) of the preceding standard grid!
          const topText = textItems.slice(0, Math.min(20, textItems.length)).map((i) => i.str).join(" ");
          const hasExplicitBranchHeader = /\bBranch\s*:/i.test(topText);
          const hasContinuationWeekdays = textItems.some(
            (it) =>
              it.x < (lastGridState?.dayLabelMaxX ?? 85) + 10 &&
              /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday)$/i.test(it.str.trim())
          );
          const hasContinuationLegend = textItems.some((it) =>
            /^O\/C\s*Timetable|^[A-Z]{2,5}-?\d{2,4}$/i.test(it.str.trim())
          );

          if (
            lastGridState &&
            !hasExplicitBranchHeader &&
            (hasContinuationWeekdays || hasContinuationLegend)
          ) {
            const added = stitchContinuationSegmentIntoPreviousGrid({
              state: lastGridState,
              pageNumber: pageNum,
              pageWidth,
              pageHeight,
              regionItems: textItems,
              vectorBoxes,
              hLines: features.hLines,
              vLines: features.vLines,
            });
            pageStatuses.push({
              pageNumber: pageNum,
              status: lastGridState.tt.requiresManualReview ? "manual_review" : "parsed",
              timetablesDetected: 0,
              entriesExtracted: added,
              isScanned: false,
              message: `Continuation rows & legend merged into ${lastGridState.tt.branchCode} ${lastGridState.tt.section} (started Page ${lastGridState.tt.pageNumber}).`,
              pageWidth,
              pageHeight,
            });
            continue;
          }

          lastGridState = null;

          // Case 3: Check Transposed Grid (Days across top, Periods vertical) before Tabular fallback
          const headerScopeItems = textItems.slice(0, Math.min(20, textItems.length));
          const scope = parseHeaderScope(headerScopeItems, textItems);
          const { subjects, subjectMap, facultyLegend } = parsePageLegend(textItems);

          const transposed = extractSlotsFromTransposedGrid({
            pageNumber: pageNum,
            pageWidth,
            pageHeight,
            items: textItems,
            defaultRoom: scope.room,
            subjectMap,
            facultyLegend,
          });

          const extractedFallbackSlots =
            transposed && transposed.slots.length > 0
              ? transposed.slots
              : extractSlotsFromTabularList({
                  pageNumber: pageNum,
                  pageWidth,
                  pageHeight,
                  items: textItems,
                  defaultRoom: scope.room,
                  subjectMap,
                  facultyLegend,
                });

          const layoutType =
            transposed && transposed.slots.length > 0
              ? "transposed_grid"
              : extractedFallbackSlots.length > 0
              ? "tabular"
              : "unrecognized";

          const tt: ExtractedPdfTimetable = {
            id: `pdf-tt-p${pageNum}-alt-${crypto.randomUUID().slice(0, 6)}`,
            pageNumber: pageNum,
            pageNumbers: [pageNum],
            degree: scope.degree,
            branch: scope.branch,
            branchCode: scope.branchCode,
            section: scope.section,
            room: scope.room,
            session: scope.session || options.defaultSession || "2026-27",
            academicYear: scope.academicYear,
            semester: scope.semester,
            batches: Array.from(
              new Set(extractedFallbackSlots.map((s) => s.batch).filter((b) => b && b !== "ALL"))
            ).sort(),
            subjects,
            facultyLegend,
            slots: extractedFallbackSlots,
            scopeConfidence: scope.scopeConfidence,
            missingScopeFields: scope.missingScopeFields,
            requiresManualReview: extractedFallbackSlots.length === 0 || scope.scopeConfidence === "low",
            reviewReasons:
              extractedFallbackSlots.length === 0
                ? [`Page ${pageNum} did not match a known grid or tabular timetable format.`]
                : scope.notes,
            isPartialSchedule: false,
            importMode: "REPLACE_SCOPE",
            layoutType,
            rawHeaderText: scope.rawHeaderText,
          };

          extractedTimetables.push(tt);
          pageStatuses.push({
            pageNumber: pageNum,
            status: tt.requiresManualReview ? "manual_review" : "parsed",
            timetablesDetected: extractedFallbackSlots.length > 0 ? 1 : 0,
            entriesExtracted: extractedFallbackSlots.length,
            isScanned: false,
            message:
              layoutType === "transposed_grid"
                ? "Extracted using transposed grid parser."
                : layoutType === "tabular"
                ? "Extracted using tabular fallback parser."
                : "Unrecognized layout — flagged for manual review.",
            pageWidth,
            pageHeight,
          });
        }
      }
    } catch (pageErr: any) {
      // Never let a single page failure block remaining pages
      pageStatuses.push({
        pageNumber: pageNum,
        status: "error",
        timetablesDetected: 0,
        entriesExtracted: 0,
        isScanned: false,
        error: pageErr?.message || "Unexpected error extracting page.",
        pageWidth: 792,
        pageHeight: 612,
      });
    }

    options.onProgress?.({
      stage: "extracting",
      pageNumber: pageNum,
      totalPages,
      timetablesDetected: extractedTimetables.length,
      entriesExtracted: extractedTimetables.reduce((acc, t) => acc + t.slots.length, 0),
      pagesRequiringReview: pageStatuses.filter(
        (p) => p.status === "manual_review" || p.status === "error"
      ).length,
      message: `Processed page ${pageNum} of ${totalPages}...`,
    });
  }

  options.onProgress?.({
    stage: "validating",
    pageNumber: totalPages,
    totalPages,
    timetablesDetected: extractedTimetables.length,
    entriesExtracted: extractedTimetables.reduce((acc, t) => acc + t.slots.length, 0),
    pagesRequiringReview: pageStatuses.filter(
      (p) => p.status === "manual_review" || p.status === "error"
    ).length,
    message: "Running university-wide conflict & validation checks...",
  });

  const { issues, summary, enrichedTimetables } = validateUniversityPdfImport(
    extractedTimetables,
    options.existingVersions || []
  );

  summary.totalPagesProcessed = totalPages;
  summary.pagesRequiringManualReview = pageStatuses.filter(
    (p) => p.status === "manual_review" || p.status === "error"
  ).length;

  const preview: UniversityPdfImportPreview = {
    importSessionId: `pdf-imp-${crypto.randomUUID()}`,
    fileName: options.fileName,
    fileSizeBytes: options.fileSizeBytes,
    extractedAt: new Date().toISOString(),
    totalPages,
    pagesProcessed: pageStatuses.length,
    pageStatuses,
    timetables: enrichedTimetables,
    issues,
    summary,
  };

  options.onProgress?.({
    stage: "complete",
    pageNumber: totalPages,
    totalPages,
    timetablesDetected: summary.totalTimetableGridsDetected,
    entriesExtracted: summary.totalScheduleEntriesExtracted,
    pagesRequiringReview: summary.pagesRequiringManualReview,
    message: "Extraction & validation complete.",
  });

  return preview;
}
