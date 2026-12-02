/**
 * Comprehensive Automated Verification Suite: University-Wide PDF Timetable Import
 *
 * Tests:
 * 1. Multi-year / multi-semester / multi-branch / multi-section extraction & scope isolation
 * 2. Multi-period merged cells, batch practicals (P1/P2/T1/T2) & faculty legend mapping
 * 3. Transposed grid & Tabular timetable layout fallbacks
 * 4. Scanned / image-only & missing-scope page flagging
 * 5. Cross-PDF Room Conflict, Faculty Conflict, Batch Overlap & Duplicate detection
 * 6. Partial PDF Merge (MERGE_PARTIAL) vs Full Replacement (REPLACE_SCOPE)
 * 7. Confirmation Gate, Blocking Error Gate, Atomic Failure Rollback & 1-Click Batch Rollback
 * 8. Backward compatibility with existing Excel (.xlsx) timetable importer
 * 9. Real 20-page University PDF end-to-end validation (if present locally)
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import * as XLSX from "xlsx";

// Guarantee offline isolated test execution (never mutates remote DB)
process.env.SUPABASE_SERVICE_ROLE_KEY = "";
process.env.NEXT_PUBLIC_SUPABASE_URL = "";

import {
  extractUniversityPdfTimetables,
  validateUniversityPdfImport,
} from "../src/lib/universityPdfTimetableParser";
import {
  mergePartialTimetableSlotsSafe,
  serverAdminStore,
  serverGetPdfImportBatches,
  serverGetTimetables,
  serverPublishTimetable,
  serverPublishUniversityPdfTimetables,
  serverRollbackPdfImportBatch,
} from "../src/lib/serverAdmin";
import { selectActivePublishedTimetable } from "../src/lib/timetableActiveResolver";
import { parseExcelTimetable } from "../src/lib/timetableImportParser";
import { createServerSessionToken, seedUserForTesting } from "../src/lib/serverAuth";
import { POST as uploadPdfRoutePost } from "../src/app/api/admin/timetable/upload-pdf/route";
import {
  GET as uploadPdfInitGet,
  POST as uploadPdfInitPost,
  DELETE as uploadPdfInitDelete,
} from "../src/app/api/admin/timetable/upload-pdf/init/route";
import { setTestPdfStorageBackendForTesting } from "../src/lib/pdfStorageServer";
import { ensureNodePdfGeometryGlobals } from "../src/lib/pdfNodePolyfills";
import {
  GET as publishPdfRouteGet,
  POST as publishPdfRoutePost,
  PUT as publishPdfRoutePut,
} from "../src/app/api/admin/timetable/publish-pdf/route";
import { NextRequest } from "next/server";
import { ExtractedPdfTimetable, PublishedTimetableVersion, TimetableSlot, UserAccount } from "../src/types";

const ADMIN_USER: UserAccount = {
  id: "c70936b3-ffe8-4baa-908d-f92fbd62ca9a",
  fullName: "Shubh Pandey",
  email: "admin@attendx.ac.in",
  role: "admin",
  rollNumber: "202501001",
  degree: "B.Tech.",
  branch: "Information Technology",
  branchCode: "IT",
  section: "SEC-B",
  batch: "P1",
  academicSession: "2026-27",
  semester: "Semester I",
  attendanceThreshold: 75,
  activeTimetableId: "it-sec-b",
};

// ---------------------------------------------------------------------------
// Minimal Pure-TypeScript Multi-Page PDF 1.4 Builder (no external dependencies)
// ---------------------------------------------------------------------------
interface PdfDrawText {
  x: number;
  y: number;
  text: string;
  fontSize?: number;
  bold?: boolean;
}

interface PdfDrawRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

function escapePdfText(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

function buildSyntheticPdf(
  pages: {
    width?: number;
    height?: number;
    texts: PdfDrawText[];
    rects?: PdfDrawRect[];
    lines?: { x1: number; y1: number; x2: number; y2: number }[];
    hasInlineImage?: boolean;
  }[]
): Buffer {
  // Objects:
  // 1: Catalog, 2: Pages, 3: Helvetica Font, 4: Helvetica-Bold Font
  // Per page i: 5 + i*2 = Page obj, 6 + i*2 = Content stream obj
  const objects: string[] = [];
  const pageObjNums: number[] = [];

  for (let i = 0; i < pages.length; i++) {
    pageObjNums.push(5 + i * 2);
  }

  objects.push(`1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n`);
  objects.push(
    `2 0 obj\n<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(" ")}] /Count ${pages.length} >>\nendobj\n`
  );
  objects.push(
    `3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n`
  );
  objects.push(
    `4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj\n`
  );

  for (let i = 0; i < pages.length; i++) {
    const p = pages[i];
    const w = p.width || 842;
    const h = p.height || 595;
    const pageNum = 5 + i * 2;
    const contentNum = 6 + i * 2;

    const ops: string[] = [];
    if (p.hasInlineImage) {
      ops.push("q 200 0 0 100 100 300 cm BI /W 2 /H 2 /BPC 8 /CS /G ID ABCD EI Q");
    }
    if (p.rects) {
      ops.push("0.6 w 0.2 0.2 0.2 RG");
      for (const r of p.rects) {
        ops.push(`${r.x.toFixed(1)} ${r.y.toFixed(1)} ${r.w.toFixed(1)} ${r.h.toFixed(1)} re S`);
      }
    }
    if (p.lines) {
      ops.push("0.6 w 0.2 0.2 0.2 RG");
      for (const l of p.lines) {
        ops.push(`${l.x1.toFixed(1)} ${l.y1.toFixed(1)} m ${l.x2.toFixed(1)} ${l.y2.toFixed(1)} l S`);
      }
    }
    for (const t of p.texts) {
      const font = t.bold ? "/F2" : "/F1";
      const size = t.fontSize || 9;
      ops.push(`BT ${font} ${size} Tf 1 0 0 1 ${t.x.toFixed(1)} ${t.y.toFixed(1)} Tm (${escapePdfText(t.text)}) Tj ET`);
    }

    const streamStr = ops.join("\n");
    objects.push(
      `${pageNum} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentNum} 0 R >>\nendobj\n`
    );
    objects.push(
      `${contentNum} 0 obj\n<< /Length ${Buffer.byteLength(streamStr, "latin1")} >>\nstream\n${streamStr}\nendstream\nendobj\n`
    );
  }

  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, "latin1"));
    pdf += obj;
  }
  const xrefPos = Buffer.byteLength(pdf, "latin1");
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += "0000000000 65535 f \n";
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

function buildStandardGridPage(opts: {
  header: string;
  subHeader: string;
  mondayP1: string;
  mondayP2: string;
  tuesdayP2LabRightEdgeSpan?: boolean;
  tuesdayP2: string;
  wednesdayP1?: string;
  legend: string[];
}) {
  const texts: PdfDrawText[] = [
    { x: 180, y: 560, text: opts.header, fontSize: 12, bold: true },
    { x: 160, y: 540, text: opts.subHeader, fontSize: 10, bold: true },
  ];

  // Grid columns: Day (40..100), I (100..210), II (210..320), III (320..430), IV (430..540)
  // Grid rows (PDF y increases upward): Header (480..515), Mon (425..480), Tue (370..425), Wed (315..370)
  const colXs = [40, 100, 210, 320, 430, 540];
  const rowYs = [515, 480, 425, 370, 315];
  const rects: PdfDrawRect[] = [];
  for (let r = 0; r < rowYs.length - 1; r++) {
    const top = rowYs[r];
    const bot = rowYs[r + 1];
    for (let c = 0; c < colXs.length - 1; c++) {
      // Skip separate boxes for P2-P3 on Tue if merged wide lab cell
      if (opts.tuesdayP2LabRightEdgeSpan && r === 2 && (c === 2 || c === 3)) continue;
      rects.push({ x: colXs[c], y: bot, w: colXs[c + 1] - colXs[c], h: top - bot });
    }
  }
  if (opts.tuesdayP2LabRightEdgeSpan) {
    // 2-period wide merged cell across P2 and P3 (col 2..4 -> x=210..430)
    rects.push({ x: 210, y: 370, w: 220, h: 55 });
  }

  // Header row labels
  texts.push({ x: 50, y: 495, text: "Day/Period", bold: true });
  texts.push({ x: 112, y: 495, text: "I (09:30-10:20)", bold: true });
  texts.push({ x: 222, y: 495, text: "II (10:20-11:10)", bold: true });
  texts.push({ x: 332, y: 495, text: "III (11:10-12:00)", bold: true });
  texts.push({ x: 442, y: 495, text: "IV (12:00-12:50)", bold: true });

  // Days
  texts.push({ x: 48, y: 452, text: "Monday", bold: true });
  texts.push({ x: 48, y: 397, text: "Tuesday", bold: true });
  texts.push({ x: 48, y: 342, text: "Wednesday", bold: true });

  // Entries
  texts.push({ x: 110, y: 452, text: opts.mondayP1 });
  texts.push({ x: 220, y: 452, text: opts.mondayP2 });
  if (opts.tuesdayP2LabRightEdgeSpan) {
    texts.push({ x: 220, y: 404, text: "P/1/BCS-351/LAB-1/AK <------->" });
    texts.push({ x: 220, y: 386, text: "P/2/BCS-352/LAB-2/RS <------->" });
  } else {
    texts.push({ x: 220, y: 397, text: opts.tuesdayP2 });
  }
  if (opts.wednesdayP1) {
    texts.push({ x: 110, y: 342, text: opts.wednesdayP1 });
  }

  // Legend below grid
  let ly = 260;
  for (const line of opts.legend) {
    texts.push({ x: 45, y: ly, text: line, fontSize: 8.5 });
    ly -= 16;
  }

  return { texts, rects };
}

async function runTests() {
  console.log("Running University-Wide PDF Timetable Import Verification Suite...\n");
  serverAdminStore.resetToDefaults();

  // -------------------------------------------------------------------------
  // TEST 1: Multi-Page, Multi-Year, Multi-Branch, Merged Lab, Batches,
  //         Transposed Grid, Tabular Fallback & Scanned Page Detection
  // -------------------------------------------------------------------------
  // Page 1: B.Tech 2nd Year Sem III CSE SEC-A
  const page1 = buildStandardGridPage({
    header: "B.Tech. 2nd Year, Semester III (Session 2026-27)",
    subHeader: "Computer Science & Engineering (CSE) SEC-A  Room: CR-201",
    mondayP1: "BCS-301 CR-201 AK",
    mondayP2: "BCS-302 CR-201 RS",
    tuesdayP2LabRightEdgeSpan: true,
    tuesdayP2: "",
    wednesdayP1: "T1/BCS-301/AK/CR-201",
    legend: [
      "BCS-301: Data Structures & Algorithms -- Dr. Anurag Kumar (AK)",
      "BCS-302: Computer Organization -- Prof. Ritu Sharma (RS)",
      "BCS-351: Data Structures Lab -- Dr. Anurag Kumar (AK)",
      "BCS-352: Digital Logic Lab -- Prof. Ritu Sharma (RS)",
    ],
  });

  // Page 2 shares Room CR-201 AND Faculty AK on Monday Period 1
  const page2 = buildStandardGridPage({
    header: "B.Tech. 3rd Year, Semester V (Session 2026-27)",
    subHeader: "Information Technology (IT) SEC-B  Room: CR-202",
    mondayP1: "BIT-501 CR-201 AK",
    mondayP2: "BIT-502 CR-201 MK", // Room CR-201 conflict with Page 1 CSE SEC-A!
    tuesdayP2: "BIT-503 CR-202 MK",
    legend: [
      "BIT-501: Software Engineering -- Dr. Anurag Kumar (AK)",
      "BIT-502: Operating Systems -- Dr. Manoj Kumar (MK)",
      "BIT-503: Database Management -- Dr. Manoj Kumar (MK)",
    ],
  });

  // Page 3: Transposed grid (Periods as rows, Days as columns) for ECE 1st Year Sem I SEC-A
  const page3Texts: PdfDrawText[] = [
    { x: 150, y: 560, text: "B.Tech. 1st Year Semester I Department of Electronics (ECE) SEC-A Room: TL-301", fontSize: 11, bold: true },
    { x: 50, y: 505, text: "Time / Day", bold: true },
    { x: 160, y: 505, text: "Monday", bold: true },
    { x: 280, y: 505, text: "Tuesday", bold: true },
    { x: 400, y: 505, text: "Wednesday", bold: true },
    { x: 50, y: 455, text: "I (09:30-10:20)", bold: true },
    { x: 160, y: 455, text: "BEC-101 (VP)" },
    { x: 280, y: 455, text: "BSM-101 (SK)" },
    { x: 50, y: 405, text: "II (10:20-11:10)", bold: true },
    { x: 160, y: 405, text: "BSM-101 (SK)" },
    { x: 400, y: 405, text: "BEC-101 (VP)" },
    { x: 50, y: 280, text: "BEC-101: Basic Electronics -- Dr. Vivek Pandey (VP)" },
    { x: 50, y: 262, text: "BSM-101: Engineering Mathematics -- Dr. Suresh Kumar (SK)" },
  ];

  // Page 4: Tabular schedule text (no explicit grid boxes)
  const page4Texts: PdfDrawText[] = [
    { x: 140, y: 560, text: "BBA 1st Year Semester I Section A Room: BB-101", fontSize: 11, bold: true },
    { x: 50, y: 500, text: "Monday Period 1 BBA-101 Principles of Management (PK) BB-101" },
    { x: 50, y: 475, text: "Tuesday Period 2 BBA-102 Financial Accounting (NS) BB-101" },
    { x: 50, y: 340, text: "BBA-101: Principles of Management -- Dr. Pooja Kapoor (PK)" },
    { x: 50, y: 322, text: "BBA-102: Financial Accounting -- Prof. Nitin Saxena (NS)" },
  ];

  // Page 5: Scanned / image-only page (empty selectable text, embedded raster image!)
  const page5Texts: PdfDrawText[] = [];

  const syntheticPdf = buildSyntheticPdf([
    page1,
    page2,
    { texts: page3Texts },
    { texts: page4Texts },
    { texts: page5Texts, hasInlineImage: true },
  ]);

  let progressEvents = 0;
  const preview = await extractUniversityPdfTimetables(syntheticPdf, {
    fileName: "University_Master_2026_Test.pdf",
    fileSizeBytes: syntheticPdf.length,
    onProgress: () => {
      progressEvents++;
    },
  });

  assert.ok(progressEvents >= 5, "Streaming progress callbacks should fire for every page");
  assert.equal(preview.totalPages, 5, "Should detect all 5 pages");
  assert.equal(preview.timetables.length, 5, "Should emit 5 page records (4 parsed + 1 scanned review)");

  const tt1 = preview.timetables.find((t) => t.pageNumber === 1)!;
  assert.equal(tt1.academicYear, "2nd Year");
  assert.equal(tt1.semester, "Semester III");
  assert.equal(tt1.branchCode, "CSE");
  assert.equal(tt1.section, "SEC-A");

  // Faculty legend resolution
  const monP1Cse = tt1.slots.find((s) => s.day === "Monday" && s.period === 1);
  assert.ok(monP1Cse, "CSE Monday P1 extracted");
  assert.equal(monP1Cse.subjectCode, "BCS-301");
  assert.equal(monP1Cse.subjectName, "Data Structures & Algorithms");
  assert.ok(
    monP1Cse.faculty?.includes("Dr. Anurag Kumar"),
    `Expected Dr. Anurag Kumar in faculty, got: ${JSON.stringify(monP1Cse)}`
  );

  // Merged 2-period Tuesday lab span for both P1 and P2 batches
  const tueLabs = tt1.slots.filter((s) => s.day === "Tuesday" && (s.period === 2 || s.period === 3));
  assert.equal(tueLabs.length, 4, "Merged 2-period lab across P1 & P2 must produce P1(P2,P3) and P2(P2,P3)");
  assert.ok(tueLabs.some((s) => s.batch === "P1" && s.period === 3 && s.subjectCode === "BCS-351"));
  assert.ok(tueLabs.some((s) => s.batch === "P2" && s.period === 3 && s.subjectCode === "BCS-352"));

  // Tutorial T1 normalization -> P1 so student attendance filters match cleanly
  const wedT1 = tt1.slots.find((s) => s.day === "Wednesday" && s.period === 1);
  assert.ok(wedT1, "Wednesday T1 tutorial extracted");
  assert.equal(wedT1.batch, "P1");
  assert.equal(wedT1.category, "Tutorial");

  // Page 2 scope isolation
  const tt2 = preview.timetables.find((t) => t.pageNumber === 2)!;
  assert.equal(tt2.academicYear, "3rd Year");
  assert.equal(tt2.semester, "Semester V");
  assert.equal(tt2.branchCode, "IT");
  assert.equal(tt2.section, "SEC-B");

  // Page 3 transposed grid verification
  const tt3 = preview.timetables.find((t) => t.pageNumber === 3)!;
  assert.equal(tt3.layoutType, "transposed_grid");
  assert.equal(tt3.branchCode, "ECE");
  assert.ok(tt3.slots.some((s) => s.day === "Monday" && s.period === 1 && s.subjectCode === "BEC-101"));
  assert.ok(tt3.slots.some((s) => s.day === "Wednesday" && s.period === 2 && s.subjectCode === "BEC-101"));

  // Page 4 tabular verification
  const tt4 = preview.timetables.find((t) => t.pageNumber === 4)!;
  assert.equal(tt4.layoutType, "tabular");
  assert.equal(tt4.branchCode, "BBA");
  assert.ok(tt4.slots.length >= 2, "Tabular layout rows extracted");

  // Page 5 scanned page detection
  const tt5 = preview.timetables.find((t) => t.pageNumber === 5)!;
  assert.equal(tt5.layoutType, "scanned");
  assert.equal(tt5.requiresManualReview, true);

  // Cross-PDF Conflict Checks: Room CR-201 (Mon P2 CSE vs IT) & Faculty Dr. Anurag Kumar (Mon P1 CSE vs IT)
  const roomConflict = preview.issues.find(
    (i) => i.category === "conflict" && i.message.includes("Room CR-201")
  );
  const facultyConflict = preview.issues.find(
    (i) =>
      i.category === "conflict" &&
      i.message.includes("Faculty Scheduling Conflict") &&
      i.message.includes("Dr. Anurag Kumar")
  );
  assert.ok(roomConflict, "Cross-PDF room double-booking detected");
  assert.ok(facultyConflict, "Cross-PDF faculty double-booking detected");
  console.log("  PASS: Multi-year/branch extraction, merged lab, transposed/tabular/scanned & cross-PDF conflicts");

  // -------------------------------------------------------------------------
  // TEST 2: Missing/Ambiguous Scope Blocking Gate & Partial Merge vs Replace
  // -------------------------------------------------------------------------
  // Seed an existing 2nd Year CSE SEC-A schedule first so we test REPLACE vs MERGE_PARTIAL & rollback
  const existingPublish = await serverPublishTimetable(ADMIN_USER, {
    branchCode: "CSE",
    section: "SEC-A",
    scope: "ALL_BATCHES",
    academicYear: "2nd Year",
    semester: "Semester III",
    versionLabel: "pre-pdf-cse-v1",
    timetable: {
      id: "seed-cse-sec-a",
      pageNumber: 1,
      degree: "B.Tech.",
      branch: "Computer Science & Engineering",
      branchCode: "CSE",
      section: "SEC-A",
      room: "CR-201",
      session: "2026-27",
      academicYear: "2nd Year",
      semester: "Semester III",
      batches: ["ALL", "P1", "P2"],
      isVerified: true,
      subjects: [],
      slots: [
        {
          id: "seed-1",
          day: "Monday",
          period: 1,
          subjectCode: "OLD-101",
          subjectName: "Legacy Subject",
          faculty: "Old Prof",
          room: "CR-201",
          category: "Theory",
          batch: "ALL",
        },
        {
          id: "seed-2",
          day: "Friday",
          period: 4,
          subjectCode: "KEEP-999",
          subjectName: "Preserved Friday Elective",
          faculty: "Dr. Keep",
          room: "CR-201",
          category: "Theory",
          batch: "ALL",
        },
      ],
    },
  });
  assert.ok(existingPublish.success && existingPublish.version);
  const priorVersionId = existingPublish.version.id;

  // Attempt 1: Publish unconfirmed -> must be rejected!
  const cleanSelectable = [tt1, tt2, tt3, tt4];
  const unconfirmed = await serverPublishUniversityPdfTimetables(ADMIN_USER, {
    fileName: "University_Master_2026_Test.pdf",
    totalPages: 5,
    timetables: cleanSelectable,
    confirmed: false,
  });
  assert.equal(unconfirmed.success, false, "Unconfirmed publish must be rejected");

  // Attempt 2: Publish with scanned/missing-scope page 5 included -> blocked by errorCount > 0!
  const blockedPublish = await serverPublishUniversityPdfTimetables(ADMIN_USER, {
    fileName: "University_Master_2026_Test.pdf",
    totalPages: 5,
    timetables: preview.timetables,
    confirmed: true,
  });
  assert.equal(blockedPublish.success, false, "Publish must be blocked when blocking error exists");

  // Attempt 3: Atomic failure rollback mid-batch (simulate failure at index 1)
  const failedBatch = await serverPublishUniversityPdfTimetables(ADMIN_USER, {
    fileName: "University_Master_2026_Test.pdf",
    totalPages: 5,
    timetables: cleanSelectable,
    confirmed: true,
    simulateFailureAtIndex: 1,
  });
  assert.equal(failedBatch.success, false);
  assert.equal(failedBatch.rolledBack, true, "Simulated mid-batch failure must trigger automatic rollback");
  const afterFailVers = await serverGetTimetables(ADMIN_USER, { status: "active" });
  assert.ok(
    afterFailVers.timetables.some((v) => v.id === priorVersionId && v.isActive),
    "Prior CSE SEC-A version must remain active after atomic rollback"
  );

  // Attempt 4: Partial PDF Merge on CSE SEC-A (preserve Friday KEEP-999, update Monday P1)
  const partialCse: ExtractedPdfTimetable = {
    ...tt1,
    importMode: "MERGE_PARTIAL",
    slots: [tt1.slots.find((s) => s.day === "Monday" && s.period === 1)!],
  };

  const publishedOk = await serverPublishUniversityPdfTimetables(ADMIN_USER, {
    fileName: "University_Master_2026_Test.pdf",
    totalPages: 5,
    timetables: [partialCse, tt2, tt3, tt4],
    confirmed: true,
  });
  assert.equal(publishedOk.success, true, `Clean publish should succeed: ${publishedOk.error}`);
  assert.equal(publishedOk.publishedVersions?.length, 4);

  const cseMerged = publishedOk.publishedVersions!.find((v) => v.branchCode === "CSE")!;
  assert.ok(
    cseMerged.timetableData.slots.some((s: TimetableSlot) => s.subjectCode === "BCS-301" && s.day === "Monday" && s.period === 1),
    "Partial merge updated Monday P1"
  );
  assert.ok(
    cseMerged.timetableData.slots.some((s: TimetableSlot) => s.subjectCode === "KEEP-999" && s.day === "Friday"),
    "Partial merge preserved existing non-conflicting Friday slot"
  );
  assert.ok(
    !cseMerged.timetableData.slots.some((s: TimetableSlot) => s.subjectCode === "OLD-101"),
    "Partial merge replaced overlapping Monday P1 slot"
  );

  // Traceable batch history & 1-click full batch rollback
  const batchesRes = await serverGetPdfImportBatches(ADMIN_USER);
  assert.equal(batchesRes.success, true);
  assert.equal(batchesRes.batches.length, 1);
  assert.equal(batchesRes.batches[0].status, "active");

  const rbRes = await serverRollbackPdfImportBatch(ADMIN_USER, batchesRes.batches[0].batchId);
  assert.equal(rbRes.success, true);
  assert.equal(rbRes.archivedCount, 4);
  assert.equal(rbRes.restoredCount, 1);

  const afterBatchRollback = await serverGetTimetables(ADMIN_USER, { status: "active" });
  assert.ok(
    afterBatchRollback.timetables.some((v) => v.id === priorVersionId && v.isActive),
    "Batch rollback must restore prior CSE SEC-A version as active"
  );
  assert.ok(
    !afterBatchRollback.timetables.some((v) => v.id === cseMerged.id),
    "Batch rollback must deactivate newly imported versions"
  );

  // Repeated rollback idempotency test (calling twice MUST fail safely with zero corruption)
  const secondRollback = await serverRollbackPdfImportBatch(ADMIN_USER, batchesRes.batches[0].batchId);
  assert.equal(secondRollback.success, false, "Second rollback of same batch must be rejected");
  assert.ok(
    secondRollback.error?.includes("already been rolled back"),
    `Expected idempotent error message, got: ${secondRollback.error}`
  );
  console.log("  PASS: Partial merge, confirmation gate, atomic failure rollback, batch rollback & idempotency (in-memory harness)");

  // -------------------------------------------------------------------------
  // TEST 2B: MERGE_PARTIAL Safe Batch Merging (ALL->P1, ALL->P2, P1->ALL,
  //          P1+P2->ALL, Multi-period practicals & Ambiguity blocking)
  // -------------------------------------------------------------------------
  const baseSlots: TimetableSlot[] = [
    { id: "b1", day: "Monday", period: 1, subjectCode: "CS-101", subjectName: "CS Theory", category: "Theory", batch: "ALL", room: "CR-1" },
    { id: "b2", day: "Monday", period: 2, subjectCode: "CS-102", subjectName: "Math Theory", category: "Theory", batch: "ALL", room: "CR-1" },
    { id: "b3", day: "Tuesday", period: 1, subjectCode: "CS-103", subjectName: "Physics", category: "Theory", batch: "P1", room: "L-1" },
    { id: "b4", day: "Tuesday", period: 1, subjectCode: "CS-104", subjectName: "Chem", category: "Theory", batch: "P2", room: "L-2" },
    { id: "b5", day: "Wednesday", period: 5, subjectCode: "CS-105P", subjectName: "Lab", category: "Lab", batch: "P2", room: "Lab-2" },
  ];

  // Case 1: ALL -> P1 update must preserve sibling batch P2!
  const mAllToP1 = mergePartialTimetableSlotsSafe(baseSlots, [
    { id: "n1", day: "Monday", period: 1, subjectCode: "LAB-P1", subjectName: "Special P1 Lab", category: "Lab", batch: "P1", room: "Lab-1" },
  ]);
  assert.equal(mAllToP1.conflicts.length, 0);
  assert.ok(
    mAllToP1.slots.some((s) => s.day === "Monday" && s.period === 1 && s.batch === "P1" && s.subjectCode === "LAB-P1"),
    "ALL->P1 updated P1"
  );
  assert.ok(
    mAllToP1.slots.some((s) => s.day === "Monday" && s.period === 1 && s.batch === "P2" && s.subjectCode === "CS-101"),
    "CRITICAL: ALL->P1 split preserved P2's existing CS-101 class!"
  );

  // Case 2: ALL -> P2 multi-period update must preserve sibling batch P1 on both periods
  const mAllToP2Multi = mergePartialTimetableSlotsSafe(baseSlots, [
    { id: "n2a", day: "Monday", period: 1, subjectCode: "LAB-P2", subjectName: "P2 Lab", category: "Lab", batch: "P2", room: "Lab-2" },
    { id: "n2b", day: "Monday", period: 2, subjectCode: "LAB-P2", subjectName: "P2 Lab", category: "Lab", batch: "P2", room: "Lab-2" },
  ]);
  assert.equal(mAllToP2Multi.conflicts.length, 0);
  assert.ok(
    mAllToP2Multi.slots.some((s) => s.day === "Monday" && s.period === 1 && s.batch === "P1" && s.subjectCode === "CS-101") &&
    mAllToP2Multi.slots.some((s) => s.day === "Monday" && s.period === 2 && s.batch === "P1" && s.subjectCode === "CS-102"),
    "ALL->P2 multi-period update preserved P1 across both periods"
  );

  // Case 3: P1 + P2 -> ALL supersedes both partial entries cleanly
  const mBatchToAll = mergePartialTimetableSlotsSafe(baseSlots, [
    { id: "n3", day: "Tuesday", period: 1, subjectCode: "UNIFIED-101", subjectName: "Joint Seminar", category: "Theory", batch: "ALL", room: "Audi" },
  ]);
  assert.equal(mBatchToAll.conflicts.length, 0);
  const tueP1Slots = mBatchToAll.slots.filter((s) => s.day === "Tuesday" && s.period === 1);
  assert.equal(tueP1Slots.length, 1);
  assert.equal(tueP1Slots[0].batch, "ALL");
  assert.equal(tueP1Slots[0].subjectCode, "UNIFIED-101");

  // Case 4: Ambiguous merge (incoming supplies ALL and P1 in same day+period) is blocked
  const mAmbiguous = mergePartialTimetableSlotsSafe(baseSlots, [
    { id: "bad1", day: "Monday", period: 1, subjectCode: "A", subjectName: "A", category: "Theory", batch: "ALL", room: "R1" },
    { id: "bad2", day: "Monday", period: 1, subjectCode: "B", subjectName: "B", category: "Lab", batch: "P1", room: "R2" },
  ]);
  assert.ok(mAmbiguous.conflicts.length > 0, "Ambiguous merge combining ALL and P1 must produce conflicts");
  console.log("  PASS: MERGE_PARTIAL safety (ALL->P1, ALL->P2 multi-period, P1+P2->ALL & ambiguity block)");

  // -------------------------------------------------------------------------
  // TEST 2C: Duplicate-Scope Blocking, Stale Rollback Rejection, Mid-Rollback
  //          Failure Recovery & Concurrency Serialization
  // -------------------------------------------------------------------------
  const dupValidation = validateUniversityPdfImport([tt3, { ...tt3, id: "dup-ece", pageNumber: 9 }]);
  assert.ok(
    dupValidation.issues.some((i) => i.severity === "error" && i.category === "scope" && i.message.includes("Duplicate timetable scope")),
    "validateUniversityPdfImport must reject duplicate scope in one PDF"
  );
  const dupPublish = await serverPublishUniversityPdfTimetables(ADMIN_USER, {
    fileName: "Duplicate_Scope.pdf",
    totalPages: 2,
    timetables: [tt3, { ...tt3, id: "dup-ece", pageNumber: 9 }],
    confirmed: true,
  });
  assert.equal(dupPublish.success, false, "Publish must block duplicate scopes in one upload");

  // Stale Rollback Rejection after newer batch published
  serverAdminStore.resetToDefaults();
  const batchA = await serverPublishUniversityPdfTimetables(ADMIN_USER, {
    fileName: "Batch_A.pdf",
    totalPages: 2,
    timetables: [tt3, tt4],
    confirmed: true,
  });
  assert.equal(batchA.success, true);
  const batchB = await serverPublishUniversityPdfTimetables(ADMIN_USER, {
    fileName: "Batch_B_Supersede_ECE.pdf",
    totalPages: 1,
    timetables: [{ ...tt3, id: "ece-v2-batchb", room: "TL-999" }],
    confirmed: true,
  });
  assert.equal(batchB.success, true);

  const staleRb = await serverRollbackPdfImportBatch(ADMIN_USER, batchA.batch!.batchId);
  assert.equal(staleRb.success, false, "Stale rollback of Batch A after Batch B updated ECE must fail");
  assert.ok(staleRb.error?.includes("Stale rollback rejected"), `Got: ${staleRb.error}`);

  // Verify Batch B's newer ECE and Batch A's untouched BBA both remain active!
  const activeAfterStale = await serverGetTimetables(ADMIN_USER, { status: "active" });
  assert.ok(
    activeAfterStale.timetables.some((v) => v.id === batchB.publishedVersions![0].id && v.isActive),
    "Batch B newer ECE version must remain intact after rejected stale rollback"
  );
  assert.ok(
    activeAfterStale.timetables.some((v) => v.branchCode === "BBA" && v.isActive),
    "Batch A unrelated BBA scope must remain untouched"
  );

  // Mid-rollback failure recovery on Batch B
  const failRb = await serverRollbackPdfImportBatch(ADMIN_USER, batchB.batch!.batchId, {
    simulateRollbackFailureAtIndex: 0,
  });
  assert.equal(failRb.success, false);
  assert.equal(failRb.rolledBackOnError, true);
  const afterFailRb = await serverGetTimetables(ADMIN_USER, { status: "active" });
  assert.ok(
    afterFailRb.timetables.some((v) => v.id === batchB.publishedVersions![0].id && v.isActive),
    "Failed mid-rollback must leave Batch B version active"
  );

  // Concurrent rollback requests on Batch B: strictly 1 succeeds, 1 rejects cleanly
  const [concRb1, concRb2] = await Promise.all([
    serverRollbackPdfImportBatch(ADMIN_USER, batchB.batch!.batchId),
    serverRollbackPdfImportBatch(ADMIN_USER, batchB.batch!.batchId),
  ]);
  const rbSuccesses = [concRb1, concRb2].filter((r) => r.success).length;
  assert.equal(rbSuccesses, 1, "Concurrent duplicate rollbacks must allow strictly 1 success");

  // Concurrent publish requests for the same scope: mutex & snapshot check prevents dual active versions
  const [concPub1, concPub2] = await Promise.all([
    serverPublishUniversityPdfTimetables(ADMIN_USER, {
      fileName: "Conc_1.pdf",
      totalPages: 1,
      timetables: [{ ...tt3, id: "conc-1" }],
      confirmed: true,
    }),
    serverPublishUniversityPdfTimetables(ADMIN_USER, {
      fileName: "Conc_2.pdf",
      totalPages: 1,
      timetables: [{ ...tt3, id: "conc-2" }],
      confirmed: true,
    }),
  ]);
  const pubSuccesses = [concPub1, concPub2].filter((r) => r.success).length;
  assert.equal(pubSuccesses, 1, "Concurrent same-scope publishes must commit strictly 1 version and reject stale concurrent writer");
  console.log("  PASS: Duplicate-scope gate, stale rollback rejection, mid-rollback recovery & concurrent locking");

  // -------------------------------------------------------------------------
  // TEST 2D: Active Timetable Deterministic Resolver (Multi-Version)
  // -------------------------------------------------------------------------
  const multiVersions: PublishedTimetableVersion[] = [
    {
      id: "v-sem3-all",
      branchCode: "CSE",
      section: "SEC-A",
      batch: "ALL",
      academicSession: "2026-27",
      academicYear: "2nd Year",
      semester: "Semester III",
      versionLabel: "v1",
      publishedBy: ADMIN_USER.id,
      publishedByEmail: ADMIN_USER.email,
      publishedAt: "2026-12-01T10:00:00Z",
      timetableData: { id: "v-sem3-all", degree: "B.Tech.", branch: "CSE", branchCode: "CSE", section: "SEC-A", room: "CR-1", session: "2026-27", semester: "Semester III", batches: ["ALL"], isVerified: true, subjects: [], slots: [], pageNumber: 1 },
      slotCount: 1,
      isActive: true,
      status: "active",
    },
    {
      id: "v-sem3-p2-only",
      branchCode: "CSE",
      section: "SEC-A",
      batch: "P2",
      academicSession: "2026-27",
      academicYear: "2nd Year",
      semester: "Semester III",
      versionLabel: "v2-p2",
      publishedBy: ADMIN_USER.id,
      publishedByEmail: ADMIN_USER.email,
      publishedAt: "2026-12-01T12:00:00Z",
      timetableData: { id: "v-sem3-p2-only", degree: "B.Tech.", branch: "CSE", branchCode: "CSE", section: "SEC-A", room: "CR-1", session: "2026-27", semester: "Semester III", batches: ["P2"], isVerified: true, subjects: [], slots: [], pageNumber: 1 },
      slotCount: 1,
      isActive: true,
      status: "active",
    },
    {
      id: "v-sem4-all",
      branchCode: "CSE",
      section: "SEC-A",
      batch: "ALL",
      academicSession: "2026-27",
      academicYear: "2nd Year",
      semester: "Semester IV",
      versionLabel: "v3-sem4",
      publishedBy: ADMIN_USER.id,
      publishedByEmail: ADMIN_USER.email,
      publishedAt: "2026-12-01T14:00:00Z",
      timetableData: { id: "v-sem4-all", degree: "B.Tech.", branch: "CSE", branchCode: "CSE", section: "SEC-A", room: "CR-1", session: "2026-27", semester: "Semester IV", batches: ["ALL"], isVerified: true, subjects: [], slots: [], pageNumber: 1 },
      slotCount: 1,
      isActive: true,
      status: "active",
    },
  ];
  const p1Resolved = selectActivePublishedTimetable(multiVersions, {
    academicYear: "2nd Year",
    semester: "Semester III",
    branchCode: "CSE",
    section: "A",
    batch: "P1",
  });
  assert.equal(p1Resolved?.id, "v-sem3-all", "P1 student gets Sem III ALL (not newer P2-only or Sem IV)");
  const p2Resolved = selectActivePublishedTimetable(multiVersions, {
    academicYear: "2nd Year",
    semester: "Semester III",
    branchCode: "CSE",
    section: "SEC-A",
    batch: "P2",
  });
  assert.equal(p2Resolved?.id, "v-sem3-p2-only", "P2 student gets newer Sem III P2-specific version");
  console.log("  PASS: Deterministic active timetable resolution with multiple active versions");

  // -------------------------------------------------------------------------
  // TEST 2E: Upload API Security Hardening (Offset-0 %PDF-, 4 MB limit, 403 RBAC)
  // -------------------------------------------------------------------------
  seedUserForTesting({ ...ADMIN_USER, isActive: true, status: "ACTIVE" } as any);
  const studentUser: UserAccount = { ...ADMIN_USER, id: "stu-test-1", email: "stu@mmmut.ac.in", role: "student" };
  seedUserForTesting({ ...studentUser, isActive: true, status: "ACTIVE" } as any);

  const adminToken = createServerSessionToken(ADMIN_USER);
  const studentToken = createServerSessionToken(studentUser);

  const buildUploadReq = (fileBytes: Uint8Array, fileName: string, token: string, contentLengthOverride?: number) => {
    const form = new FormData();
    form.append("file", new File([Buffer.from(fileBytes)], fileName, { type: "application/pdf" }));
    const req = new NextRequest("http://localhost:3000/api/admin/timetable/upload-pdf", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        ...(contentLengthOverride ? { "content-length": String(contentLengthOverride) } : {}),
      },
      body: form,
    });
    return req;
  };

  // Non-admin blocked with 403
  const r403 = await uploadPdfRoutePost(buildUploadReq(new Uint8Array(syntheticPdf), "t.pdf", studentToken));
  assert.equal(r403.status, 403, "Non-admin upload must return HTTP 403");

  // Spoofed signature at byte offset 10 (not offset 0) rejected cleanly with 400
  const spoofBytes = Buffer.from("0123456789%PDF-1.4\n%%EOF");
  const rOffsetSpoof = await uploadPdfRoutePost(buildUploadReq(new Uint8Array(spoofBytes), "spoof.pdf", adminToken));
  assert.equal(rOffsetSpoof.status, 400, "%PDF- not at byte offset 0 must return HTTP 400");

  // Oversized payload > 4 MB rejected cleanly with 413
  const bigBytes = new Uint8Array(4 * 1024 * 1024 + 1024);
  bigBytes.set(Buffer.from("%PDF-1.4\n"), 0);
  const r413 = await uploadPdfRoutePost(buildUploadReq(bigBytes, "huge.pdf", adminToken));
  assert.equal(r413.status, 413, "PDF > 4 MB must return HTTP 413");

  // Missing Wednesday label + Wednesday/Thursday boundary isolation synthetic test
  const missingWedGrid = buildStandardGridPage({
    header: "B.Tech. 2nd Year, Semester III (Session 2026-27)",
    subHeader: "Mechanical Engineering (ME) SEC-B  Room: TL-205",
    mondayP1: "BME-201 CR-201 AK",
    mondayP2: "BME-202 CR-201 RS",
    tuesdayP2: "BME-203 CR-201 MK",
    wednesdayP1: "T2/BME-204/RS/TL-205",
    legend: [],
  });
  // Shift Wednesday entry close to Wednesday/Thursday border (PDF y=322 -> top-down 273) & add Thursday row below it (PDF y=260..315)
  missingWedGrid.texts = missingWedGrid.texts
    .filter((t) => t.text !== "Wednesday")
    .map((t) => (t.text === "T2/BME-204/RS/TL-205" ? { ...t, y: 322 } : t));
  missingWedGrid.rects!.push(
    { x: 40, y: 260, w: 60, h: 55 },
    { x: 100, y: 260, w: 110, h: 55 },
    { x: 210, y: 260, w: 110, h: 55 },
    { x: 320, y: 260, w: 110, h: 55 },
    { x: 430, y: 260, w: 110, h: 55 }
  );
  missingWedGrid.texts.push(
    { x: 48, y: 287, text: "Thursday", bold: true },
    { x: 220, y: 287, text: "BME-201 CR-201 AK" },
    { x: 45, y: 215, text: "BME-201: Thermodynamics -- Dr. Anurag Kumar (AK)", fontSize: 8.5 },
    { x: 45, y: 199, text: "BME-202: Fluid Mechanics -- Prof. Ritu Sharma (RS)", fontSize: 8.5 },
    { x: 45, y: 183, text: "BME-203: Material Science -- Dr. Manoj Kumar (MK)", fontSize: 8.5 },
    { x: 45, y: 167, text: "BME-204: Applied Mechanics -- Prof. Ritu Sharma (RS)", fontSize: 8.5 }
  );
  const wedMissingPdf = buildSyntheticPdf([missingWedGrid]);
  const wedPreview = await extractUniversityPdfTimetables(wedMissingPdf, {
    fileName: "missing_wednesday.pdf",
    fileSizeBytes: wedMissingPdf.length,
  });
  assert.ok(
    wedPreview.timetables[0].slots.some((s) => s.day === "Wednesday" && s.subjectCode === "BME-204"),
    "Omitted Wednesday label must interpolate Wednesday row and capture bottom-edge tutorial cleanly"
  );
  assert.ok(
    !wedPreview.timetables[0].slots.some((s) => s.day === "Thursday" && s.subjectCode === "BME-204"),
    "Wednesday tutorial must NOT bleed across horizontal divider into Thursday"
  );
  console.log("  PASS: Upload API hardening (403, offset-0 %PDF-, 4 MB 413 cap), omitted Wednesday interpolation & Wed/Thu isolation");

  // -------------------------------------------------------------------------
  // TEST 2F: Complete End-to-End Route Handler Chain
  //          (upload -> parse -> preview -> revalidate -> publish -> active lookup -> rollback)
  // -------------------------------------------------------------------------
  serverAdminStore.resetToDefaults();
  seedUserForTesting({ ...ADMIN_USER, isActive: true, status: "ACTIVE" } as any);

  // Step 1: Upload + parse via POST /api/admin/timetable/upload-pdf
  const e2eUploadRes = await uploadPdfRoutePost(buildUploadReq(new Uint8Array(wedMissingPdf), "e2e_me.pdf", adminToken));
  assert.equal(e2eUploadRes.status, 200, "E2E valid PDF upload must return 200");
  const e2eUploadJson: any = await e2eUploadRes.json();
  assert.equal(e2eUploadJson.success, true);
  assert.equal(e2eUploadJson.preview.timetables.length, 1);

  // Step 2: Re-validate edited/parsed preview via POST /api/admin/timetable/publish-pdf (action: revalidate)
  const e2eRevalRes = await publishPdfRoutePost(
    new NextRequest("http://localhost:3000/api/admin/timetable/publish-pdf", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        action: "revalidate",
        timetables: e2eUploadJson.preview.timetables,
      }),
    })
  );
  assert.equal(e2eRevalRes.status, 200);
  const e2eRevalJson: any = await e2eRevalRes.json();
  assert.equal(e2eRevalJson.summary.errorCount, 0);

  // Step 3: Confirmed publish via POST /api/admin/timetable/publish-pdf
  const e2ePubRes = await publishPdfRoutePost(
    new NextRequest("http://localhost:3000/api/admin/timetable/publish-pdf", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        fileName: e2eUploadJson.preview.fileName,
        totalPages: e2eUploadJson.preview.totalPages,
        timetables: e2eRevalJson.timetables,
        selectedTimetableIds: [e2eRevalJson.timetables[0].id],
        confirmed: true,
      }),
    })
  );
  assert.equal(e2ePubRes.status, 200, "E2E confirmed publish must succeed");
  const e2ePubJson: any = await e2ePubRes.json();
  assert.equal(e2ePubJson.success, true);
  const e2eBatchId = e2ePubJson.batch.batchId;

  // Step 4: Verify active timetable lookup resolves the published ME 2nd Year SEC-B schedule
  const e2eActive = selectActivePublishedTimetable(serverAdminStore.getAllPublishedTimetables(), {
    academicYear: "2nd Year",
    semester: "Semester III",
    branchCode: "ME",
    section: "SEC-B",
    batch: "P2",
  });
  assert.ok(e2eActive, "Active resolver must return newly published ME 2nd Year SEC-B timetable");
  assert.equal(e2eActive.id, e2ePubJson.publishedVersions[0].id);

  // Step 5: Rollback via PUT /api/admin/timetable/publish-pdf and confirm GET batches shows rolled_back
  const e2eRbRes = await publishPdfRoutePut(
    new NextRequest("http://localhost:3000/api/admin/timetable/publish-pdf", {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ action: "rollback", batchId: e2eBatchId }),
    })
  );
  assert.equal(e2eRbRes.status, 200);
  const e2eAfterRbActive = selectActivePublishedTimetable(serverAdminStore.getAllPublishedTimetables(), {
    academicYear: "2nd Year",
    semester: "Semester III",
    branchCode: "ME",
    section: "SEC-B",
    batch: "P2",
  });
  assert.equal(e2eAfterRbActive, null, "Rolled-back timetable must no longer resolve as active");

  const e2eHistoryRes = await publishPdfRouteGet(
    new NextRequest("http://localhost:3000/api/admin/timetable/publish-pdf", {
      method: "GET",
      headers: { Authorization: `Bearer ${adminToken}` },
    })
  );
  const e2eHistoryJson: any = await e2eHistoryRes.json();
  assert.equal(e2eHistoryJson.batches[0].status, "rolled_back");
  console.log("  PASS: End-to-end route flow (upload -> parse -> revalidate -> publish -> lookup -> rollback)");

  // -------------------------------------------------------------------------
  // TEST 2G: Rollback Scope/Batch Integrity, Tampered IDs, ALL/P1/P2 Coexistence & Superseded Protection
  // -------------------------------------------------------------------------
  const waitTick = () => new Promise((r) => setTimeout(r, 15));
  const makePdfSlot = (
    slot: Partial<ExtractedPdfTimetable["slots"][number]> & { id: string; day: TimetableSlot["day"]; period: number }
  ): ExtractedPdfTimetable["slots"][number] => ({
    subjectCode: "CS-301",
    subjectName: "Algorithms",
    faculty: "Dr. A. Kumar",
    room: "CR-201",
    category: "Theory",
    batch: "ALL",
    sourcePage: 1,
    confidence: "high",
    needsReview: false,
    ...slot,
  });
  const makePdfCandidate = (overrides: Partial<ExtractedPdfTimetable> = {}): ExtractedPdfTimetable => ({
    id: `pdf-tt-${Math.random().toString(36).slice(2, 8)}`,
    pageNumber: 1,
    pageNumbers: [1],
    degree: "B.Tech.",
    academicYear: "2nd Year",
    semester: "Semester III",
    branchCode: "CSE",
    branch: "Computer Science & Engineering",
    section: "SEC-A",
    room: "CR-201",
    session: "2026-27",
    targetBatch: "ALL",
    importMode: "MERGE_PARTIAL",
    layoutType: "standard_grid",
    scopeConfidence: "high",
    missingScopeFields: [],
    requiresManualReview: false,
    reviewReasons: [],
    isPartialSchedule: true,
    batches: ["ALL"],
    subjects: [],
    slots: [makePdfSlot({ id: "g-mon-1", day: "Monday", period: 1 })],
    facultyLegend: { AK: "Dr. A. Kumar" },
    ...overrides,
  });

  // 2G-1: Rollback restores ONLY versions belonging to the affected scope
  serverAdminStore.resetToDefaults();
  const unrelatedArchivedMe: PublishedTimetableVersion = {
    id: "unrelated-archived-me-sec-a",
    versionLabel: "Legacy ME Archived",
    branchCode: "ME",
    section: "SEC-A",
    batch: "ALL",
    academicSession: "2026-27",
    academicYear: "2nd Year",
    semester: "Semester III",
    publishedBy: ADMIN_USER.id,
    publishedByEmail: ADMIN_USER.email,
    publishedAt: "2026-11-01T10:00:00Z",
    timetableData: {
      id: "unrelated-archived-me-sec-a",
      degree: "B.Tech.",
      branch: "ME",
      branchCode: "ME",
      section: "SEC-A",
      room: "ME-101",
      session: "2026-27",
      semester: "Semester III",
      batches: ["ALL"],
      isVerified: true,
      subjects: [],
      slots: [],
      pageNumber: 1,
    },
    slotCount: 0,
    isActive: false,
    status: "archived",
  };
  serverAdminStore.setPublishedTimetable(unrelatedArchivedMe);

  const cseSeed1 = await serverPublishTimetable(ADMIN_USER, {
    branchCode: "CSE",
    section: "SEC-A",
    scope: "ALL_BATCHES",
    academicYear: "2nd Year",
    semester: "Semester III",
    versionLabel: "CSE Base 1",
    timetable: {
      id: "cse-base-1",
      degree: "B.Tech.",
      branch: "CSE",
      branchCode: "CSE",
      section: "SEC-A",
      room: "CR-201",
      session: "2026-27",
      academicYear: "2nd Year",
      semester: "Semester III",
      batches: ["ALL"],
      isVerified: true,
      pageNumber: 1,
      subjects: [],
      slots: [{ id: "f1", day: "Friday", period: 3, subjectCode: "KEEP-FRI", subjectName: "Keep Fri", room: "CR-201", category: "Theory", batch: "ALL" }],
    },
  });
  assert.ok(cseSeed1.success && cseSeed1.version);
  await waitTick();

  const scopeIsoPublish = await serverPublishUniversityPdfTimetables(ADMIN_USER, {
    fileName: "scope-isolation.pdf",
    totalPages: 1,
    timetables: [makePdfCandidate({ id: "pdf-scope-iso", importMode: "REPLACE_SCOPE", targetBatch: "ALL" })],
    confirmed: true,
  });
  assert.equal(scopeIsoPublish.success, true);
  const scopeIsoRb = await serverRollbackPdfImportBatch(ADMIN_USER, scopeIsoPublish.batch!.batchId);
  assert.equal(scopeIsoRb.success, true, `Scope rollback should succeed: ${scopeIsoRb.error}`);
  const afterIsoVersions = serverAdminStore.getAllPublishedTimetables();
  assert.equal(
    afterIsoVersions.find((v) => v.id === cseSeed1.version!.id)?.isActive,
    true,
    "Rollback must restore the affected CSE SEC-A version"
  );
  assert.equal(
    afterIsoVersions.find((v) => v.id === unrelatedArchivedMe.id)?.isActive,
    false,
    "Unrelated archived ME version must remain archived after CSE rollback"
  );
  assert.equal(
    afterIsoVersions.find((v) => v.id === unrelatedArchivedMe.id)?.status,
    "archived",
    "Unrelated archived ME status must remain archived"
  );

  // 2G-2: Tampered / unrelated / wrong-provenance archived IDs cannot be reactivated
  const scopeIsoPublish2 = await serverPublishUniversityPdfTimetables(ADMIN_USER, {
    fileName: "tamper-guard.pdf",
    totalPages: 1,
    timetables: [makePdfCandidate({ id: "pdf-tamper-guard", importMode: "REPLACE_SCOPE", targetBatch: "ALL" })],
    confirmed: true,
  });
  assert.equal(scopeIsoPublish2.success, true);
  const tamperBatchId = scopeIsoPublish2.batch!.batchId;
  const origTamperBatch = JSON.parse(JSON.stringify(serverAdminStore.getImportBatch(tamperBatchId)!));
  const patchBatchMetadata = (nextBatch: typeof origTamperBatch) => {
    serverAdminStore.setImportBatch(nextBatch);
    for (const id of nextBatch.importedVersionIds) {
      const row = serverAdminStore.getAllPublishedTimetables().find((v) => v.id === id);
      if (row) {
        serverAdminStore.setPublishedTimetable({
          ...row,
          timetableData: { ...(row.timetableData as any), _importBatch: nextBatch },
        });
      }
    }
  };

  // Tamper A: Inject unrelated-scope archived ID into top-level previousVersionIds
  patchBatchMetadata({
    ...origTamperBatch,
    previousVersionIds: [...origTamperBatch.previousVersionIds, unrelatedArchivedMe.id],
  });
  const tamperRejectTop = await serverRollbackPdfImportBatch(ADMIN_USER, tamperBatchId);
  assert.equal(tamperRejectTop.success, false, "Rollback must reject unrelated archived ID in previousVersionIds");
  assert.equal(
    serverAdminStore.getAllPublishedTimetables().find((v) => v.id === unrelatedArchivedMe.id)?.isActive,
    false,
    "Unrelated archived ID must NOT be reactivated on tampered previousVersionIds"
  );
  assert.equal(
    serverAdminStore.getAllPublishedTimetables().find((v) => v.id === scopeIsoPublish2.publishedVersions![0].id)?.isActive,
    true,
    "Active imported version must stay active when tampered rollback fails"
  );

  // Tamper B: Wrong-provenance archived ID inside the SAME scope (archived by an earlier batch)
  const sameScopeStaleArchived: PublishedTimetableVersion = {
    ...cseSeed1.version!,
    id: "same-scope-stale-archived",
    publishedAt: "2026-10-01T10:00:00Z",
    isActive: false,
    status: "archived",
    timetableData: { ...(cseSeed1.version!.timetableData as any), _archivedByBatchId: "older-unrelated-batch" },
  };
  serverAdminStore.setPublishedTimetable(sameScopeStaleArchived);
  patchBatchMetadata({
    ...origTamperBatch,
    previousVersionIds: [...origTamperBatch.previousVersionIds, sameScopeStaleArchived.id],
    scopesAffected: origTamperBatch.scopesAffected.map((s: any, idx: number) =>
      idx === 0 ? { ...s, archivedPreviousIds: [...(s.archivedPreviousIds || []), sameScopeStaleArchived.id] } : s
    ),
  });
  const tamperRejectProvenance = await serverRollbackPdfImportBatch(ADMIN_USER, tamperBatchId);
  assert.equal(tamperRejectProvenance.success, false, "Rollback must reject same-scope archived ID not archived by this batch");
  assert.equal(
    serverAdminStore.getAllPublishedTimetables().find((v) => v.id === sameScopeStaleArchived.id)?.isActive,
    false,
    "Wrong-provenance archived row must NOT be reactivated"
  );

  // Restore clean batch metadata and roll back legitimately
  patchBatchMetadata(origTamperBatch);
  const cleanTamperRb = await serverRollbackPdfImportBatch(ADMIN_USER, tamperBatchId);
  assert.equal(cleanTamperRb.success, true);

  // 2G-3: Batch-specific (P1) publishing and rollback while coexisting P2 remains active
  serverAdminStore.resetToDefaults();
  const p1Seed = await serverPublishTimetable(ADMIN_USER, {
    branchCode: "CSE",
    section: "SEC-A",
    scope: "P1_ONLY",
    academicYear: "2nd Year",
    semester: "Semester III",
    versionLabel: "CSE P1 Base",
    timetable: {
      id: "cse-p1-base",
      degree: "B.Tech.",
      branch: "CSE",
      branchCode: "CSE",
      section: "SEC-A",
      room: "CR-201",
      session: "2026-27",
      academicYear: "2nd Year",
      semester: "Semester III",
      batches: ["P1"],
      isVerified: true,
      pageNumber: 1,
      subjects: [],
      slots: [{ id: "p1-keep", day: "Friday", period: 2, subjectCode: "P1-FRI", subjectName: "P1 Fri", room: "CR-201", category: "Theory", batch: "P1" }],
    },
  });
  await waitTick();
  const p2Seed = await serverPublishTimetable(ADMIN_USER, {
    branchCode: "CSE",
    section: "SEC-A",
    scope: "P2_ONLY",
    academicYear: "2nd Year",
    semester: "Semester III",
    versionLabel: "CSE P2 Base",
    timetable: {
      id: "cse-p2-base",
      degree: "B.Tech.",
      branch: "CSE",
      branchCode: "CSE",
      section: "SEC-A",
      room: "CR-202",
      session: "2026-27",
      academicYear: "2nd Year",
      semester: "Semester III",
      batches: ["P2"],
      isVerified: true,
      pageNumber: 1,
      subjects: [],
      slots: [{ id: "p2-only", day: "Monday", period: 1, subjectCode: "P2-LAB", subjectName: "P2 Lab", room: "CR-202", category: "Lab", batch: "P2" }],
    },
  });
  assert.ok(p1Seed.success && p1Seed.version && p2Seed.success && p2Seed.version);
  await waitTick();

  const p1PdfPublish = await serverPublishUniversityPdfTimetables(ADMIN_USER, {
    fileName: "p1-only-update.pdf",
    totalPages: 1,
    timetables: [
      makePdfCandidate({
        id: "pdf-p1-only",
        targetBatch: "P1",
        importMode: "MERGE_PARTIAL",
        batches: ["P1"],
        slots: [makePdfSlot({ id: "p1-m1", day: "Monday", period: 1, subjectCode: "P1-NEW", subjectName: "P1 New", category: "Lab", batch: "P1" })],
      }),
    ],
    confirmed: true,
  });
  assert.equal(p1PdfPublish.success, true, `P1 batch publish should succeed: ${p1PdfPublish.error}`);
  const p1PdfId = p1PdfPublish.publishedVersions![0].id;
  assert.equal(p1PdfPublish.publishedVersions![0].batch, "P1");

  // Coexisting P2 must remain active while P1 was updated
  let midBatchVersions = serverAdminStore.getAllPublishedTimetables();
  assert.equal(midBatchVersions.find((v) => v.id === p2Seed.version!.id)?.isActive, true, "Coexisting P2 must stay active on P1 publish");
  assert.equal(midBatchVersions.find((v) => v.id === p1Seed.version!.id)?.isActive, false, "Old P1 archived");
  assert.equal(midBatchVersions.find((v) => v.id === p1PdfId)?.isActive, true, "New P1 active");

  // Rollback P1 batch MUST succeed even though sibling P2 row is active in same scope
  const p1PdfRollback = await serverRollbackPdfImportBatch(ADMIN_USER, p1PdfPublish.batch!.batchId);
  assert.equal(p1PdfRollback.success, true, `P1 rollback must succeed alongside coexisting P2: ${p1PdfRollback.error}`);
  midBatchVersions = serverAdminStore.getAllPublishedTimetables();
  assert.equal(midBatchVersions.find((v) => v.id === p1Seed.version!.id)?.isActive, true, "Old P1 restored on rollback");
  assert.equal(midBatchVersions.find((v) => v.id === p1PdfId)?.isActive, false, "P1 PDF version deactivated on rollback");
  assert.equal(midBatchVersions.find((v) => v.id === p2Seed.version!.id)?.isActive, true, "Coexisting P2 untouched on P1 rollback");

  // 2G-4: ALL / P1 / P2 coexistence (ALL base + P1_ONLY + P2_ONLY + batch & ALL partial updates + rollback)
  serverAdminStore.resetToDefaults();
  const coexAll = await serverPublishTimetable(ADMIN_USER, {
    branchCode: "CSE",
    section: "SEC-A",
    scope: "ALL_BATCHES",
    academicYear: "2nd Year",
    semester: "Semester III",
    versionLabel: "ALL Base",
    timetable: {
      id: "coex-all-base",
      degree: "B.Tech.",
      branch: "CSE",
      branchCode: "CSE",
      section: "SEC-A",
      room: "CR-201",
      session: "2026-27",
      academicYear: "2nd Year",
      semester: "Semester III",
      batches: ["ALL"],
      isVerified: true,
      pageNumber: 1,
      subjects: [],
      slots: [{ id: "a1", day: "Tuesday", period: 2, subjectCode: "ALL-TUE", subjectName: "All Tue", room: "CR-201", category: "Theory", batch: "ALL" }],
    },
  });
  await waitTick();
  const coexP1 = await serverPublishTimetable(ADMIN_USER, {
    branchCode: "CSE",
    section: "SEC-A",
    scope: "P1_ONLY",
    academicYear: "2nd Year",
    semester: "Semester III",
    versionLabel: "P1 Base",
    timetable: {
      id: "coex-p1-base",
      degree: "B.Tech.",
      branch: "CSE",
      branchCode: "CSE",
      section: "SEC-A",
      room: "Lab-1",
      session: "2026-27",
      academicYear: "2nd Year",
      semester: "Semester III",
      batches: ["P1"],
      isVerified: true,
      pageNumber: 1,
      subjects: [],
      slots: [{ id: "cp1", day: "Monday", period: 5, subjectCode: "P1-BASE", subjectName: "P1 Base Lab", room: "Lab-1", category: "Lab", batch: "P1" }],
    },
  });
  await waitTick();
  const coexP2 = await serverPublishTimetable(ADMIN_USER, {
    branchCode: "CSE",
    section: "SEC-A",
    scope: "P2_ONLY",
    academicYear: "2nd Year",
    semester: "Semester III",
    versionLabel: "P2 Base",
    timetable: {
      id: "coex-p2-base",
      degree: "B.Tech.",
      branch: "CSE",
      branchCode: "CSE",
      section: "SEC-A",
      room: "Lab-2",
      session: "2026-27",
      academicYear: "2nd Year",
      semester: "Semester III",
      batches: ["P2"],
      isVerified: true,
      pageNumber: 1,
      subjects: [],
      slots: [{ id: "cp2", day: "Monday", period: 5, subjectCode: "P2-BASE", subjectName: "P2 Base Lab", room: "Lab-2", category: "Lab", batch: "P2" }],
    },
  });
  assert.ok(coexAll.version && coexP1.version && coexP2.version);
  await waitTick();

  // Partial update on ALL must keep P1 and P2 coexisting and active
  const mergeAllWhileBatchExists = await serverPublishUniversityPdfTimetables(ADMIN_USER, {
    fileName: "coex-merge-all.pdf",
    totalPages: 1,
    timetables: [
      makePdfCandidate({
        id: "coex-pdf-all",
        targetBatch: "ALL",
        importMode: "MERGE_PARTIAL",
        slots: [makePdfSlot({ id: "ca-new", day: "Wednesday", period: 1, subjectCode: "ALL-WED", subjectName: "All Wed", category: "Theory", batch: "ALL" })],
      }),
    ],
    confirmed: true,
  });
  assert.equal(mergeAllWhileBatchExists.success, true);
  let coexVersions = serverAdminStore.getAllPublishedTimetables();
  assert.equal(coexVersions.find((v) => v.id === mergeAllWhileBatchExists.publishedVersions![0].id)?.isActive, true);
  assert.equal(coexVersions.find((v) => v.id === coexP1.version!.id)?.isActive, true, "MERGE_PARTIAL on ALL preserved P1");
  assert.equal(coexVersions.find((v) => v.id === coexP2.version!.id)?.isActive, true, "MERGE_PARTIAL on ALL preserved P2");
  assert.equal(coexVersions.find((v) => v.id === coexAll.version!.id)?.isActive, false, "MERGE_PARTIAL on ALL archived old ALL only");

  // Simultaneous P1 + P2 partial batch import inside one PDF batch also preserves ALL
  await waitTick();
  const multiBatchPdf = await serverPublishUniversityPdfTimetables(ADMIN_USER, {
    fileName: "coex-p1-p2-same-batch.pdf",
    totalPages: 2,
    timetables: [
      makePdfCandidate({
        id: "coex-pdf-p1",
        pageNumber: 1,
        pageNumbers: [1],
        targetBatch: "P1",
        importMode: "MERGE_PARTIAL",
        batches: ["P1"],
        slots: [makePdfSlot({ id: "mp1", day: "Monday", period: 5, subjectCode: "P1-UPDATED", subjectName: "P1 Updated", category: "Lab", batch: "P1" })],
      }),
      makePdfCandidate({
        id: "coex-pdf-p2",
        pageNumber: 2,
        pageNumbers: [2],
        targetBatch: "P2",
        importMode: "MERGE_PARTIAL",
        batches: ["P2"],
        slots: [makePdfSlot({ id: "mp2", sourcePage: 2, day: "Monday", period: 5, subjectCode: "P2-UPDATED", subjectName: "P2 Updated", category: "Lab", batch: "P2" })],
      }),
    ],
    confirmed: true,
  });
  assert.equal(multiBatchPdf.success, true, `Simultaneous P1+P2 batch import should succeed: ${multiBatchPdf.error}`);
  coexVersions = serverAdminStore.getAllPublishedTimetables();
  const p1CoexPdf = multiBatchPdf.publishedVersions!.find((v) => v.batch === "P1")!;
  const p2CoexPdf = multiBatchPdf.publishedVersions!.find((v) => v.batch === "P2")!;
  assert.equal(
    selectActivePublishedTimetable(coexVersions, { academicYear: "2nd Year", semester: "Semester III", branchCode: "CSE", section: "SEC-A", batch: "P1" })?.id,
    p1CoexPdf.id,
    "P1 student resolves P1-specific timetable"
  );
  assert.equal(
    selectActivePublishedTimetable(coexVersions, { academicYear: "2nd Year", semester: "Semester III", branchCode: "CSE", section: "SEC-A", batch: "P2" })?.id,
    p2CoexPdf.id,
    "P2 student resolves P2-specific timetable"
  );
  assert.equal(
    selectActivePublishedTimetable(coexVersions, { academicYear: "2nd Year", semester: "Semester III", branchCode: "CSE", section: "SEC-A", batch: "ALL" })?.id,
    mergeAllWhileBatchExists.publishedVersions![0].id,
    "ALL query resolves active ALL timetable"
  );

  // Roll back the P1+P2 batch, then roll back the ALL MERGE_PARTIAL batch cleanly
  const multiBatchRb = await serverRollbackPdfImportBatch(ADMIN_USER, multiBatchPdf.batch!.batchId);
  assert.equal(multiBatchRb.success, true);
  const allMergeRb = await serverRollbackPdfImportBatch(ADMIN_USER, mergeAllWhileBatchExists.batch!.batchId);
  assert.equal(allMergeRb.success, true);
  coexVersions = serverAdminStore.getAllPublishedTimetables();
  assert.equal(coexVersions.find((v) => v.id === coexAll.version!.id)?.isActive, true, "Original ALL restored");
  assert.equal(coexVersions.find((v) => v.id === coexP1.version!.id)?.isActive, true, "Original P1 intact");
  assert.equal(coexVersions.find((v) => v.id === coexP2.version!.id)?.isActive, true, "Original P2 intact");

  // 2G-5: Superseded imports remain protected (both same-batch & newer-ALL superseding)
  await waitTick();
  const p1Batch1 = await serverPublishUniversityPdfTimetables(ADMIN_USER, {
    fileName: "superseded-b1.pdf",
    totalPages: 1,
    timetables: [makePdfCandidate({ id: "sup-p1-b1", targetBatch: "P1", importMode: "MERGE_PARTIAL" })],
    confirmed: true,
  });
  assert.equal(p1Batch1.success, true);
  await waitTick();

  // Case A: Superseded by a newer P1 import
  const p1Batch2 = await serverPublishUniversityPdfTimetables(ADMIN_USER, {
    fileName: "superseded-b2.pdf",
    totalPages: 1,
    timetables: [makePdfCandidate({ id: "sup-p1-b2", targetBatch: "P1", importMode: "MERGE_PARTIAL" })],
    confirmed: true,
  });
  assert.equal(p1Batch2.success, true);
  const staleRbSameBatch = await serverRollbackPdfImportBatch(ADMIN_USER, p1Batch1.batch!.batchId);
  assert.equal(staleRbSameBatch.success, false, "Superseded P1 batch 1 rollback must be rejected");
  assert.equal(
    serverAdminStore.getAllPublishedTimetables().find((v) => v.id === p1Batch2.publishedVersions![0].id)?.isActive,
    true,
    "Newer P1 batch 2 must remain active after stale batch 1 rollback attempt"
  );

  // Case B: P1 batch 2 superseded by a newer REPLACE_SCOPE ALL import
  await waitTick();
  const fullReplaceAfterP1 = await serverPublishUniversityPdfTimetables(ADMIN_USER, {
    fileName: "superseding-all-replace.pdf",
    totalPages: 1,
    timetables: [makePdfCandidate({ id: "sup-all-final", targetBatch: "ALL", importMode: "REPLACE_SCOPE" })],
    confirmed: true,
  });
  assert.equal(fullReplaceAfterP1.success, true);
  const staleRbUnderNewAll = await serverRollbackPdfImportBatch(ADMIN_USER, p1Batch2.batch!.batchId);
  assert.equal(staleRbUnderNewAll.success, false, "P1 batch 2 superseded by newer REPLACE_SCOPE ALL must be rejected");
  assert.equal(
    serverAdminStore.getAllPublishedTimetables().find((v) => v.id === fullReplaceAfterP1.publishedVersions![0].id)?.isActive,
    true,
    "Superseding ALL version must remain active"
  );
  console.log("  PASS: Rollback scope/batch isolation, tampered ID rejection, ALL/P1/P2 coexistence & superseded protection");

  // -------------------------------------------------------------------------
  // TEST 2H: Signed Direct Storage PDF Upload (>4 MB, <4 MB, Security, Abort Cleanup & Retry)
  // -------------------------------------------------------------------------
  const fakeObjects = new Map<string, Buffer>();
  fakeObjects.set(`imports/${ADMIN_USER.id}/${Date.now() - 3 * 60 * 60 * 1000}-stale.pdf`, Buffer.from("%PDF-1.4\nstale"));
  let bucketCreatedPrivate = false;

  setTestPdfStorageBackendForTesting({
    async ensurePrivateBucket(maxBytes) {
      assert.ok(maxBytes >= 50 * 1024 * 1024, "Configured bucket limit should be >= 50 MB");
      bucketCreatedPrivate = true;
    },
    async createSignedUploadUrl(objectPath) {
      return {
        signedUrl: `https://example.supabase.co/storage/v1/object/upload/sign/timetable-imports/${objectPath}?token=test-token`,
        token: "test-token",
        path: objectPath,
      };
    },
    async downloadPdfBuffer(objectPath) {
      const buf = fakeObjects.get(objectPath);
      if (!buf) throw new Error("Object not found in storage");
      return buf;
    },
    async removeObjects(paths) {
      for (const p of paths) fakeObjects.delete(p);
    },
    async cleanupStaleTempObjects(maxAgeMs) {
      let cleaned = 0;
      const cutoff = Date.now() - maxAgeMs;
      for (const key of Array.from(fakeObjects.keys())) {
        const m = key.match(/\/(\d{13})-/);
        if (m && Number(m[1]) < cutoff) {
          fakeObjects.delete(key);
          cleaned++;
        }
      }
      return cleaned;
    },
  });

  try {
    // 1. Unauthenticated / non-admin blocked from GET/POST/DELETE init and JSON storage processing
    const unauthInit = await uploadPdfInitPost(
      new NextRequest("http://localhost:3000/api/admin/timetable/upload-pdf/init", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fileName: "uni.pdf", fileSizeBytes: 5 * 1024 * 1024, contentType: "application/pdf" }),
      })
    );
    assert.equal(unauthInit.status, 401, "Unauthenticated upload init must return 401");

    const studentInit = await uploadPdfInitPost(
      new NextRequest("http://localhost:3000/api/admin/timetable/upload-pdf/init", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${studentToken}` },
        body: JSON.stringify({ fileName: "uni.pdf", fileSizeBytes: 5 * 1024 * 1024, contentType: "application/pdf" }),
      })
    );
    assert.equal(studentInit.status, 403, "Non-admin upload init must return 403");

    const adminLimitGet = await uploadPdfInitGet(
      new NextRequest("http://localhost:3000/api/admin/timetable/upload-pdf/init", {
        method: "GET",
        headers: { Authorization: `Bearer ${adminToken}` },
      })
    );
    const adminLimitJson: any = await adminLimitGet.json();
    assert.equal(adminLimitGet.status, 200);
    assert.equal(adminLimitJson.directStorageEnabled, true);
    assert.equal(adminLimitJson.maxStorageBytes, 50 * 1024 * 1024);

    // 2. Above configured 50 MB cap rejected cleanly (413), wrong MIME rejected (400)
    const overMaxInit = await uploadPdfInitPost(
      new NextRequest("http://localhost:3000/api/admin/timetable/upload-pdf/init", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ fileName: "massive.pdf", fileSizeBytes: 55 * 1024 * 1024, contentType: "application/pdf" }),
      })
    );
    assert.equal(overMaxInit.status, 413, "> 50 MB must be rejected with 413");

    const badMimeInit = await uploadPdfInitPost(
      new NextRequest("http://localhost:3000/api/admin/timetable/upload-pdf/init", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ fileName: "notes.txt", fileSizeBytes: 1024, contentType: "text/plain" }),
      })
    );
    assert.equal(badMimeInit.status, 400, "Non-PDF MIME/extension must be rejected with 400");

    // 3. Interrupted upload + explicit DELETE cleanup + stale sweep
    const abortInitRes = await uploadPdfInitPost(
      new NextRequest("http://localhost:3000/api/admin/timetable/upload-pdf/init", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ fileName: "aborted.pdf", fileSizeBytes: 6 * 1024 * 1024, contentType: "application/pdf" }),
      })
    );
    assert.equal(abortInitRes.status, 200);
    const abortInitJson: any = await abortInitRes.json();
    assert.equal(bucketCreatedPrivate, true);
    assert.equal(fakeObjects.size, 0, "Stale >2h object was swept during init");
    assert.ok(abortInitJson.path.startsWith(`imports/${ADMIN_USER.id}/`), "Storage path scoped to admin user");
    assert.ok(!abortInitJson.path.includes("aborted.pdf"), "User filename never trusted as storage path");

    // Simulate partial/aborted upload stored, then client cancels via DELETE
    fakeObjects.set(abortInitJson.path, Buffer.from("%PDF-1.4\npartial"));
    const delAbortRes = await uploadPdfInitDelete(
      new NextRequest("http://localhost:3000/api/admin/timetable/upload-pdf/init", {
        method: "DELETE",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ storagePath: abortInitJson.path, uploadTicket: abortInitJson.uploadTicket }),
      })
    );
    assert.equal(delAbortRes.status, 200);
    assert.equal(fakeObjects.has(abortInitJson.path), false, "Aborted upload object deleted immediately");

    // Missing object (e.g. failed network upload) returns 404 cleanly on process attempt
    const missingObjRes = await uploadPdfRoutePost(
      new NextRequest("http://localhost:3000/api/admin/timetable/upload-pdf", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({
          storagePath: abortInitJson.path,
          uploadTicket: abortInitJson.uploadTicket,
          fileName: "aborted.pdf",
        }),
      })
    );
    assert.equal(missingObjRes.status, 404, "Missing storage object must return 404 cleanly");

    // 4. Malformed non-PDF object in storage is rejected (400) AND removed from storage
    const malformedInitRes = await uploadPdfInitPost(
      new NextRequest("http://localhost:3000/api/admin/timetable/upload-pdf/init", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ fileName: "fake.pdf", fileSizeBytes: 1024, contentType: "application/pdf" }),
      })
    );
    const malformedInitJson: any = await malformedInitRes.json();
    fakeObjects.set(malformedInitJson.path, Buffer.from("NOT_A_PDF_HEADER"));
    const malformedProcRes = await uploadPdfRoutePost(
      new NextRequest("http://localhost:3000/api/admin/timetable/upload-pdf", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({
          storagePath: malformedInitJson.path,
          uploadTicket: malformedInitJson.uploadTicket,
          fileName: "fake.pdf",
        }),
      })
    );
    assert.equal(malformedProcRes.status, 400, "Spoofed stored bytes without %PDF- rejected with 400");
    assert.equal(fakeObjects.has(malformedInitJson.path), false, "Malformed stored object cleaned up automatically");

    // 5. Path traversal / forged ticket rejected (403)
    const tamperedPathProc = await uploadPdfRoutePost(
      new NextRequest("http://localhost:3000/api/admin/timetable/upload-pdf", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({
          storagePath: "imports/other-user/1700000000000-00000000-0000-4000-8000-000000000000.pdf",
          uploadTicket: malformedInitJson.uploadTicket,
          fileName: "evil.pdf",
        }),
      })
    );
    assert.equal(tamperedPathProc.status, 403, "Cross-admin / tampered storagePath must return 403");

    // 6. Retry > 4 MB valid PDF (> 5 MB padded PDF) succeeds end-to-end AND cleans up storage object
    const paddedLargePdf = Buffer.concat([
      wedMissingPdf,
      Buffer.from(`\n% ${"A".repeat(5 * 1024 * 1024)}\n`),
    ]);
    assert.ok(paddedLargePdf.length > 5 * 1024 * 1024, "Test PDF must exceed 4 MB serverless cap");

    const largeInitRes = await uploadPdfInitPost(
      new NextRequest("http://localhost:3000/api/admin/timetable/upload-pdf/init", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({
          fileName: "University_Large_Master.pdf",
          fileSizeBytes: paddedLargePdf.length,
          contentType: "application/pdf",
        }),
      })
    );
    assert.equal(largeInitRes.status, 200);
    const largeInitJson: any = await largeInitRes.json();
    assert.equal(largeInitJson.mode, "signed-storage");
    fakeObjects.set(largeInitJson.path, paddedLargePdf);

    const largeProcRes = await uploadPdfRoutePost(
      new NextRequest("http://localhost:3000/api/admin/timetable/upload-pdf", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({
          storagePath: largeInitJson.path,
          uploadTicket: largeInitJson.uploadTicket,
          fileName: "University_Large_Master.pdf",
        }),
      })
    );
    assert.equal(largeProcRes.status, 200, "> 4 MB direct-storage PDF must extract cleanly");
    const largeProcJson: any = await largeProcRes.json();
    assert.equal(largeProcJson.success, true);
    assert.equal(largeProcJson.preview.timetables.length, 1);
    assert.equal(fakeObjects.has(largeInitJson.path), false, "Processed >4 MB temp object deleted after extraction");

    // 7. Also verify < 4 MB PDF via signed storage flow + NDJSON stream mode
    const smallInitRes = await uploadPdfInitPost(
      new NextRequest("http://localhost:3000/api/admin/timetable/upload-pdf/init", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({
          fileName: "University_Small.pdf",
          fileSizeBytes: wedMissingPdf.length,
          contentType: "application/pdf",
        }),
      })
    );
    const smallInitJson: any = await smallInitRes.json();
    fakeObjects.set(smallInitJson.path, Buffer.from(wedMissingPdf));
    const smallStreamRes = await uploadPdfRoutePost(
      new NextRequest("http://localhost:3000/api/admin/timetable/upload-pdf?stream=true", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({
          storagePath: smallInitJson.path,
          uploadTicket: smallInitJson.uploadTicket,
          fileName: "University_Small.pdf",
        }),
      })
    );
    assert.equal(smallStreamRes.status, 200);
    const ndjsonText = await smallStreamRes.text();
    assert.ok(ndjsonText.includes('"type":"complete"') && ndjsonText.includes('"success":true'), "NDJSON stream returns complete preview");

    // 8. Verify Node DOMMatrix W3C geometry polyfill & 5.98 MB PDF via streaming storage upload
    const savedDomMatrix = (globalThis as any).DOMMatrix;
    delete (globalThis as any).DOMMatrix;
    await ensureNodePdfGeometryGlobals();
    assert.equal(typeof (globalThis as any).DOMMatrix, "function", "ensureNodePdfGeometryGlobals must define DOMMatrix");
    const polyMatrix = new (globalThis as any).DOMMatrix([2, 0, 0, -2, 10, 500])
      .preMultiplySelf(new (globalThis as any).DOMMatrix([1, 0, 0, 1, 5, 10]))
      .translate(3, 4)
      .scale(2, -1);
    assert.deepEqual(
      [polyMatrix.a, polyMatrix.b, polyMatrix.c, polyMatrix.d, polyMatrix.e, polyMatrix.f],
      [4, 0, 0, 2, 21, 502],
      "Polyfilled DOMMatrix must execute exact W3C 2D affine transforms"
    );
    if (savedDomMatrix) (globalThis as any).DOMMatrix = savedDomMatrix;

    const target598Bytes = Math.round(5.98 * 1024 * 1024);
    const pad598 = Buffer.from(`\n% ${"P".repeat(Math.max(0, target598Bytes - wedMissingPdf.length))}\n`);
    const pdf598 = Buffer.concat([wedMissingPdf, pad598]);
    assert.ok(pdf598.length >= target598Bytes, "5.98 MB PDF fixture must be ~5.98 MB");

    const init598Res = await uploadPdfInitPost(
      new NextRequest("http://localhost:3000/api/admin/timetable/upload-pdf/init", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({
          fileName: "University_5_98MB.pdf",
          fileSizeBytes: pdf598.length,
          contentType: "application/pdf",
        }),
      })
    );
    assert.equal(init598Res.status, 200);
    const init598Json: any = await init598Res.json();
    fakeObjects.set(init598Json.path, pdf598);

    const stream598Res = await uploadPdfRoutePost(
      new NextRequest("http://localhost:3000/api/admin/timetable/upload-pdf?stream=true", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({
          storagePath: init598Json.path,
          uploadTicket: init598Json.uploadTicket,
          fileName: "University_5_98MB.pdf",
        }),
      })
    );
    assert.equal(stream598Res.status, 200);
    const lines598 = (await stream598Res.text()).trim().split("\n").map((l) => JSON.parse(l));
    const done598 = lines598.find((e) => e.type === "complete");
    assert.ok(done598?.success && done598.preview.timetables.length === 1, "5.98 MB PDF extracted cleanly");
    const slot598 = done598.preview.timetables[0].slots[0];
    assert.ok(
      slot598?.boundingBox &&
        slot598.boundingBox.x >= 0 &&
        slot598.boundingBox.y >= 0 &&
        slot598.boundingBox.width > 0 &&
        slot598.boundingBox.height > 0,
      "5.98 MB PDF preserves normalized boundingBox coordinates"
    );
    assert.equal(fakeObjects.size, 0, "No orphan objects remain in storage after test suite");
    console.log("  PASS: Signed storage upload (<4 MB & >4 MB), auth guards, malformed/tamper blocking, abort cleanup & retry");
  } finally {
    setTestPdfStorageBackendForTesting(null);
  }

  // -------------------------------------------------------------------------
  // TEST 3: Existing Excel (.xlsx) Importer Backward Compatibility
  // -------------------------------------------------------------------------
  const ws = XLSX.utils.json_to_sheet([
    {
      Day: "Monday",
      Period: 1,
      "Subject Code": "BIT-101",
      "Subject Name": "Intro to IT",
      Batch: "ALL",
      Room: "TL-203",
      Category: "Theory",
    },
    {
      Day: "Monday",
      Period: 2,
      "Subject Code": "BIT-102P",
      "Subject Name": "IT Workshop Lab",
      Batch: "P1",
      Room: "LAB-1",
      Category: "Lab",
    },
  ]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Timetable");
  const xlsxBuffer = XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
  const excelResult = await parseExcelTimetable(xlsxBuffer, {
    academicYear: "1st Year",
    semester: "Semester I",
    branchCode: "IT",
    section: "SEC-B",
    batch: "ALL",
  });
  assert.equal(excelResult.isValid, true);
  assert.equal(excelResult.slotCount, 2);
  console.log("  PASS: Existing Excel (.xlsx) timetable importer backward compatibility verified");

  // -------------------------------------------------------------------------
  // TEST 4: Real 20-Page MMMUT University PDF Validation (if available)
  // -------------------------------------------------------------------------
  const realPdfPath =
    "C:/Users/Shubh Pandey/.gemini/antigravity/brain/bc1d9168-53cb-42bf-b39e-cb48eca86f6b/.user_uploaded/media_1794045442457_17948049.pdf";
  if (fs.existsSync(realPdfPath)) {
    const realBuf = fs.readFileSync(realPdfPath);
    const realPreview = await extractUniversityPdfTimetables(realBuf, {
      fileName: path.basename(realPdfPath),
      fileSizeBytes: realBuf.length,
    });
    assert.equal(realPreview.totalPages, 20, "Real PDF has 20 pages");
    assert.equal(realPreview.timetables.length, 20, "Real PDF extracts all 20 scopes");
    assert.equal(realPreview.summary.totalBranchesAffected, 10, "Real PDF covers 10 branches");
    assert.equal(realPreview.summary.totalSectionsAffected, 20, "Real PDF covers 20 sections");

    // Page 4 CSE SEC-B: verify Monday top-line classes no longer clipped
    const cseB = realPreview.timetables.find((t) => t.pageNumber === 4)!;
    assert.ok(cseB.slots.some((s) => s.day === "Monday" && s.period === 1 && s.subjectCode === "BSM-110"), "P4 Monday P1 BSM-110 recovered");
    assert.ok(cseB.slots.some((s) => s.day === "Monday" && s.period === 2 && s.subjectCode === "BCS-110"), "P4 Monday P2 BCS-110 recovered");
    assert.ok(cseB.slots.some((s) => s.day === "Monday" && s.period === 6 && s.subjectCode === "BHS-101"), "P4 Monday P6 BHS-101 recovered");
    assert.equal(realPreview.issues.filter((i) => i.timetableId === cseB.id && i.severity === "error").length, 0, "P4 CSE SEC-B has 0 errors");

    // Page 11 ME SEC-B: verify interpolated Wednesday recovered and Tuesday bleed eliminated
    const meB = realPreview.timetables.find((t) => t.pageNumber === 11)!;
    assert.ok(meB.slots.some((s) => s.day === "Wednesday" && s.subjectCode === "BHS-102"), "P11 Wednesday BHS-102 recovered");
    assert.equal(realPreview.issues.filter((i) => i.timetableId === meB.id && i.severity === "error").length, 0, "P11 ME SEC-B has 0 errors");

    // Page 15 ECE SEC-B: verify Wednesday rows isolated cleanly from Thursday & genuine Thursday overlap still surfaced
    const eceB = realPreview.timetables.find((t) => t.pageNumber === 15)!;
    assert.ok(eceB.slots.some((s) => s.day === "Wednesday" && s.period === 1 && s.subjectCode === "BEE-110"), "P15 Wednesday slots intact");

    // Page 20 PHARM SEC-A: verify Monday P5-7 P1 lab recovered, faculty/rooms parsed cleanly, LIBRARY warnings non-blocking
    const pharm = realPreview.timetables.find((t) => t.pageNumber === 20)!;
    assert.ok(
      pharm.slots.some((s) => s.day === "Monday" && s.period === 5 && s.batch === "P1" && s.subjectCode === "BPT109P"),
      "P20 Monday P5 P1 BPT109P recovered"
    );
    const bpt107 = pharm.slots.find((s) => s.day === "Monday" && s.period === 5 && s.batch === "P4" && s.subjectCode === "BPT107P");
    assert.ok(bpt107?.room.includes("p'ceutic lab GF"), `Expected clean room on BPT107P, got ${bpt107?.room}`);
    assert.ok(Object.keys(pharm.facultyLegend).length >= 15, "P20 Pharmacy derived faculty initials populated");
    assert.equal(realPreview.issues.filter((i) => i.timetableId === pharm.id && i.severity === "error").length, 0, "P20 Pharmacy has 0 blocking errors");

    assert.ok(
      realPreview.summary.totalScheduleEntriesExtracted >= 680,
      `Expected >= 680 slots in real 20-page PDF, got ${realPreview.summary.totalScheduleEntriesExtracted}`
    );
    console.log(
      `  PASS: Real 20-page university PDF extracted ${realPreview.summary.totalScheduleEntriesExtracted} classes across ${realPreview.summary.totalBranchesAffected} branches & ${realPreview.summary.totalSectionsAffected} sections (P4, P11, P20 verified)`
    );
  } else {
    console.log("  SKIP: Real 20-page PDF attachment not present on disk.");
  }

  // -------------------------------------------------------------------------
  // TEST 5: Multi-Page Stitching, Header Bleed Guard, Incomplete Safeguard,
  //         Swapped Legend, Tutorial/Lab/Room Fixes & 21-Page MMMUT PDF Regression
  // -------------------------------------------------------------------------
  // 5A. Synthetic Cross-Page Stitching + Header Room Bleed Guard + Incomplete Safeguard
  const splitPage1Texts: PdfDrawText[] = [
    { x: 250, y: 560, text: "Session 2025-26 (Even sem)", fontSize: 10 },
    { x: 40, y: 540, text: "Branch: B.Tech (Civil Engineering) Sem: II SEC-B TL-206", fontSize: 10, bold: true },
    { x: 40, y: 515, text: "Day/Period", bold: true },
    { x: 110, y: 515, text: "I (9.30-10.20)", bold: true },
    { x: 245, y: 515, text: "II (10.20-11.10)", bold: true },
    { x: 380, y: 515, text: "III (11.10-12.00)", bold: true },
    { x: 515, y: 515, text: "IV (12.00-12.50)", bold: true },
    { x: 45, y: 465, text: "Monday", bold: true },
    { x: 110, y: 472, text: "L BSM-160" },
    { x: 245, y: 472, text: "L BEE-160" },
    { x: 380, y: 472, text: "ECA-II CSA" },
    { x: 515, y: 472, text: "LIBARY" },
  ];
  const splitPage2Texts: PdfDrawText[] = [
    // Orphan tail for Monday + Tuesday..Saturday continuation without Day/Period header + Legend (including "(AKPE)")
    { x: 110, y: 575, text: "SL TL-206" },
    { x: 45, y: 540, text: "Tuesday", bold: true },
    { x: 110, y: 540, text: "T/2/BHS-152/TL206/SG" },
    { x: 245, y: 540, text: "T1 BIT-159 TB TL-115" },
    { x: 380, y: 540, text: "P/1/BCS-160/Dr SS/TRC-01" },
    { x: 45, y: 495, text: "Wednesday", bold: true },
    { x: 110, y: 495, text: "L BSM-160 SL TL-206" },
    { x: 45, y: 450, text: "Thursday", bold: true },
    { x: 110, y: 450, text: "L BEE-160 PT TL-206" },
    { x: 45, y: 405, text: "Friday", bold: true },
    { x: 110, y: 405, text: "L BHS-152 SG TL-206" },
    { x: 45, y: 360, text: "Saturday", bold: true },
    { x: 110, y: 360, text: "L BSM-160 SL TL-206" },
    // Swapped legend arrangement (Subject Name | Code | Type | L T P | Faculty with (AKPE) and =)
    { x: 40, y: 290, text: "Engineering Mathematics II" },
    { x: 220, y: 290, text: "BSM-160" },
    { x: 300, y: 290, text: "THEORY" },
    { x: 430, y: 290, text: "3 1 0" },
    { x: 480, y: 290, text: "Dr. Sajjan Lal (SL) & Dr Anil Kumar Pal (AKPE)" },
    { x: 40, y: 270, text: "Basic Electrical Engineering" },
    { x: 220, y: 270, text: "BEE-160" },
    { x: 300, y: 270, text: "THEORY" },
    { x: 430, y: 270, text: "3 0 2" },
    { x: 480, y: 270, text: "PT = Prof. P. Tiwari" },
    { x: 40, y: 250, text: "Technical Writing" },
    { x: 220, y: 250, text: "BHS-152" },
    { x: 300, y: 250, text: "THEORY" },
    { x: 430, y: 250, text: "2 1 2" },
    { x: 480, y: 250, text: "SG-DR.SHIVANGI GAUTAM" },
  ];
  const splitPage3Texts: PdfDrawText[] = [
    // Prefix tail from an overlapping TL-109 table above a brand new SEC-C header (must NOT bleed TL-109 into TL-201!)
    { x: 110, y: 580, text: "L BCS-160 TL-109" },
    { x: 45, y: 555, text: "O/C Timetable" },
    { x: 250, y: 515, text: "Session 2025-26 (Even sem)" },
    { x: 40, y: 495, text: "Branch: B.Tech (Computer Sc. & Engineering) Sem: II TL-201 SEC-C", bold: true },
    { x: 40, y: 470, text: "Day/Period", bold: true },
    { x: 110, y: 470, text: "I (9.30-10.20)", bold: true },
    { x: 245, y: 470, text: "II (10.20-11.10)", bold: true },
    { x: 380, y: 470, text: "III (11.10-12.00)", bold: true },
    { x: 515, y: 470, text: "IV (12.00-12.50)", bold: true },
    { x: 45, y: 425, text: "Monday", bold: true },
    { x: 110, y: 425, text: "L BSM-160" },
    { x: 45, y: 385, text: "Tuesday", bold: true },
    { x: 110, y: 385, text: "L BSM-160" },
    { x: 45, y: 345, text: "Wednesday", bold: true },
    { x: 110, y: 345, text: "L BSM-160" },
    { x: 45, y: 305, text: "Thursday", bold: true },
    { x: 110, y: 305, text: "L BSM-160" },
  ];

  const syntheticFixesPdf = buildSyntheticPdf([
    {
      texts: splitPage1Texts,
      lines: [
        { x1: 35, y1: 500, x2: 640, y2: 500 },
        { x1: 35, y1: 445, x2: 640, y2: 445 },
      ],
    },
    {
      texts: splitPage2Texts,
      lines: [
        { x1: 35, y1: 560, x2: 640, y2: 560 },
        { x1: 35, y1: 520, x2: 640, y2: 520 },
        { x1: 35, y1: 475, x2: 640, y2: 475 },
        { x1: 35, y1: 430, x2: 640, y2: 430 },
        { x1: 35, y1: 385, x2: 640, y2: 385 },
        { x1: 35, y1: 340, x2: 640, y2: 340 },
      ],
    },
    {
      texts: splitPage3Texts,
      lines: [
        { x1: 35, y1: 455, x2: 640, y2: 455 },
        { x1: 35, y1: 405, x2: 640, y2: 405 },
        { x1: 35, y1: 365, x2: 640, y2: 365 },
        { x1: 35, y1: 325, x2: 640, y2: 325 },
        { x1: 35, y1: 285, x2: 640, y2: 285 },
      ],
    },
  ]);

  const synFixPreview = await extractUniversityPdfTimetables(syntheticFixesPdf, {
    fileName: "synthetic_fixes.pdf",
    fileSizeBytes: syntheticFixesPdf.length,
    existingVersions: [],
  });

  // Assert no bogus AKPE/UNKNOWN grid emitted for continuation page 2
  assert.equal(synFixPreview.timetables.length, 2, "Continuation page 2 stitched into CE SEC-B cleanly (2 scopes total, no AKPE)");
  assert.ok(!synFixPreview.timetables.some((t) => t.branchCode === "AKPE" || !t.branchCode), "No bogus AKPE or empty branch created");

  const stitchedCeB = synFixPreview.timetables.find((t) => t.branchCode === "CE" && t.section === "SEC-B")!;
  assert.deepEqual(stitchedCeB.pageNumbers, [1, 2], "CE SEC-B tracks stitched pageNumbers [1, 2]");
  assert.equal(stitchedCeB.subjects.length, 3, "Swapped legend columns on continuation page parsed all 3 subjects");
  assert.equal(stitchedCeB.importMode, "REPLACE_SCOPE", "Complete 6-day Mon-Sat schedule with legend eligible for REPLACE_SCOPE");

  // Re-enriched Monday P1 slot inherits SL faculty + swapped legend subject name
  const ceMonP1 = stitchedCeB.slots.find((s) => s.day === "Monday" && s.period === 1)!;
  assert.equal(ceMonP1.subjectName, "Engineering Mathematics II");
  assert.ok(ceMonP1.faculty?.includes("Dr. Sajjan Lal"), `Expected SL re-enrichment on stitched tail, got ${ceMonP1.faculty}`);

  // ECA-II CSA and LIBARY recognized non-blocking without academic subject errors
  const ceMonP3 = stitchedCeB.slots.find((s) => s.day === "Monday" && s.period === 3)!;
  const ceMonP4 = stitchedCeB.slots.find((s) => s.day === "Monday" && s.period === 4)!;
  assert.equal(ceMonP3.subjectCode, "ECA-II");
  assert.equal(ceMonP4.subjectCode, "LIBRARY");
  assert.equal(synFixPreview.issues.filter((i) => i.timetableId === stitchedCeB.id && i.severity === "error").length, 0);

  // Tutorial T/2 batch -> P2, space tutorial T1 -> Tutorial, /TRC-01 -> ITRC-01, TL206 -> TL-206
  const tueT2 = stitchedCeB.slots.find((s) => s.day === "Tuesday" && s.period === 1)!;
  assert.equal(tueT2.category, "Tutorial");
  assert.equal(tueT2.batch, "P2", "T/2/ must normalize to P2, not P1");
  assert.equal(tueT2.room, "TL-206", "TL206 must normalize to TL-206");
  const tueSpaceTut = stitchedCeB.slots.find((s) => s.day === "Tuesday" && s.period === 2)!;
  assert.equal(tueSpaceTut.category, "Tutorial", "T1 BIT-159 must be classified as Tutorial");
  assert.ok(!/\bT1\b/.test(tueSpaceTut.faculty || ""), `Faculty should not contain T1 prefix: ${tueSpaceTut.faculty}`);
  const tueItrc = stitchedCeB.slots.find((s) => s.day === "Tuesday" && s.period === 3)!;
  assert.equal(tueItrc.room, "ITRC-01", "/TRC-01 must normalize to ITRC-01 without hardcoded lab override");

  // Header bleed guard & Incomplete schedule safeguard on Grid 2 (Page 3 CSE SEC-C Mon-Thu only, 0 legend -> MUST be MERGE_PARTIAL!)
  const partialCseC = synFixPreview.timetables.find((t) => t.branchCode === "CSE" && t.section === "SEC-C")!;
  assert.equal(partialCseC.room, "TL-201", "CSE SEC-C must keep TL-201 and not bleed TL-109 from above header");
  assert.equal(partialCseC.isPartialSchedule, true, "Incomplete 4-day legend-less grid must be marked isPartialSchedule");
  assert.equal(partialCseC.importMode, "MERGE_PARTIAL", "Incomplete schedule must NEVER default to REPLACE_SCOPE");

  console.log("  PASS: Synthetic cross-page stitching, header bleed guard, swapped legend, tutorials, ECA/LIBARY, ITRC-01 & MERGE_PARTIAL safeguard");

  // 5B. Ground-Truth 21-Page MMMUT PDF (sy_191225061555.pdf) Comprehensive Regression Suite
  const mm21Path =
    "C:/Users/Shubh Pandey/.gemini/antigravity/brain/bc1d9168-53cb-42bf-b39e-cb48eca86f6b/.user_uploaded/media_1796243399793_29006c40.pdf";
  if (fs.existsSync(mm21Path)) {
    const mmBuf = fs.readFileSync(mm21Path);
    const mmPrev = await extractUniversityPdfTimetables(mmBuf, {
      fileName: "sy_191225061555.pdf",
      fileSizeBytes: mmBuf.length,
      existingVersions: [],
    });

    assert.equal(mmPrev.totalPages, 21);
    assert.equal(mmPrev.timetables.length, 20, "All 21 pages resolve cleanly into the exact 20 timetables (no AKPE/UNKNOWN splits)");
    assert.equal(mmPrev.summary.totalBranchesAffected, 10, "Exactly 10 real branches (AKPE eliminated)");
    assert.equal(mmPrev.summary.totalSectionsAffected, 20, "All 20 sections present");
    assert.ok(!mmPrev.timetables.some((t) => t.branchCode === "AKPE" || t.branchCode === "UNKNOWN" || !t.branchCode));

    // Only the 4 genuine source-PDF duplicate errors may remain; 0 parser-induced errors
    const mmErrors = mmPrev.issues.filter((i) => i.severity === "error");
    assert.equal(mmErrors.length, 4, `Expected only 4 genuine duplicate source-PDF errors, got: ${mmErrors.map((e) => e.message).join(" | ")}`);
    assert.ok(mmErrors.every((e) => e.category === "duplicate"), "All remaining errors are genuine source duplicates");

    // Cross-page continuations (p4-5, p7-8, p10-11, p11-12, p12-13, p17-18, p18-19)
    const byScope = (b: string, s: string) => mmPrev.timetables.find((t) => t.branchCode === b && t.section === s)!;
    const ceB21 = byScope("CE", "SEC-B");
    assert.deepEqual(ceB21.pageNumbers, [4, 5]);
    assert.equal(ceB21.slots.length, 43);
    assert.equal(ceB21.subjects.length, 6);

    const cseB21 = byScope("CSE", "SEC-B");
    assert.deepEqual(cseB21.pageNumbers, [7, 8]);
    assert.equal(cseB21.slots.length, 43);
    assert.equal(cseB21.subjects.length, 6);
    assert.ok(cseB21.slots.some((s) => s.day === "Friday") && cseB21.slots.some((s) => s.day === "Saturday"));

    const cseC21 = byScope("CSE", "SEC-C");
    assert.deepEqual(cseC21.pageNumbers, [8]);
    assert.equal(cseC21.room, "TL-201", "CSE SEC-C must use TL-201 instead of bleeding TL-109");
    assert.equal(cseC21.slots.length, 42);
    assert.equal(mmPrev.issues.filter((i) => i.timetableId === cseC21.id && i.severity === "error").length, 0);

    const eceA21 = byScope("ECE", "SEC-A");
    assert.deepEqual(eceA21.pageNumbers, [10, 11]);
    assert.equal(eceA21.subjects.length, 6);

    const eceB21 = byScope("ECE", "SEC-B");
    assert.deepEqual(eceB21.pageNumbers, [11, 12]);
    assert.equal(eceB21.slots.length, 40);
    assert.equal(eceB21.subjects.length, 6);

    const eceC21 = byScope("ECE", "SEC-C");
    assert.deepEqual(eceC21.pageNumbers, [12, 13]);
    assert.equal(eceC21.room, "TL-204", "ECE SEC-C must use TL-204 instead of bleeding TL-207");
    assert.equal(eceC21.academicYear, "1st Year");
    assert.equal(eceC21.semester, "Semester II");
    assert.equal(eceC21.slots.length, 39);
    assert.equal(eceC21.subjects.length, 6);

    const itA21 = byScope("IT", "SEC-A");
    assert.deepEqual(itA21.pageNumbers, [17, 18]);
    assert.equal(itA21.subjects.length, 6);

    const itB21 = byScope("IT", "SEC-B");
    assert.deepEqual(itB21.pageNumbers, [18, 19]);
    assert.equal(itB21.slots.length, 43);
    assert.equal(itB21.subjects.length, 6);
    assert.equal(mmPrev.issues.filter((i) => i.timetableId === itB21.id && i.severity === "error").length, 0);

    // BBA SEC-B Wed P3-P4 split + GPM faculty
    const bbaB21 = byScope("BBA", "SEC-B");
    assert.equal(bbaB21.slots.find((s) => s.day === "Wednesday" && s.period === 3)?.batch, "P1");
    assert.equal(bbaB21.slots.find((s) => s.day === "Wednesday" && s.period === 4)?.batch, "P2");
    assert.ok(bbaB21.slots.find((s) => s.day === "Wednesday" && s.period === 4)?.faculty?.includes("Gyan Prakash Mishra"));

    // PHARM SEC-A P4-P7 4-period labs, Tutorials, non-blocking LIBARY, and preserved Sat duplicates
    const pharm21 = byScope("PHARM", "SEC-A");
    for (const batch of ["P1", "P2", "P3"]) {
      for (const per of [4, 5, 6, 7]) {
        assert.ok(
          pharm21.slots.some((s) => s.day === "Monday" && s.period === per && s.batch === batch && s.category === "Lab"),
          `PHARM Monday P${per} ${batch} lab must be extracted`
        );
      }
    }
    assert.ok(pharm21.slots.some((s) => s.day === "Friday" && s.period === 5 && s.subjectCode === "BP204T" && s.category === "Tutorial"));
    assert.ok(pharm21.slots.some((s) => s.day === "Wednesday" && s.period === 6 && s.subjectCode === "LIBRARY"));
    assert.ok(!pharm21.slots.some((s) => s.room === "Chemistry Lab" || s.room === "Physics Lab"), "Do not fabricate hardcoded lab rooms");

    // CHE SEC-A T/2 batch mapping
    const che21 = byScope("CHE", "SEC-A");
    assert.equal(che21.slots.find((s) => s.day === "Thursday" && s.period === 5 && /T\/2/.test(s.rawCellText || ""))?.batch, "P2");
    assert.equal(che21.slots.find((s) => s.day === "Friday" && s.period === 6 && /T\/2/.test(s.rawCellText || ""))?.batch, "P2");

    // EE SEC-A & EE SEC-B swapped legend, ITRC-01 & TL-202 GY wraps, preserved Fri duplicates
    const eeA21 = byScope("EE", "SEC-A");
    const eeB21 = byScope("EE", "SEC-B");
    assert.equal(eeA21.subjects.length, 6);
    assert.equal(eeB21.subjects.length, 6);
    assert.equal(eeA21.slots.find((s) => s.day === "Monday" && s.period === 5 && s.batch === "P1")?.room, "ITRC-01");
    assert.equal(eeA21.slots.find((s) => s.day === "Tuesday" && s.period === 7)?.room, "TL-202");
    assert.ok(eeA21.slots.find((s) => s.day === "Tuesday" && s.period === 7)?.faculty?.includes("GY"));

    // ME SEC-A & ME SEC-B 4-period <---- BME-157 labs across P1-P4
    const meA21 = byScope("ME", "SEC-A");
    const meB21 = byScope("ME", "SEC-B");
    for (const p of [1, 2, 3, 4]) {
      assert.ok(meA21.slots.some((s) => s.day === "Monday" && s.period === p && s.batch === "P1" && s.subjectCode === "BME-157"));
      assert.ok(meA21.slots.some((s) => s.day === "Tuesday" && s.period === p && s.batch === "P2" && s.subjectCode === "BME-157"));
      assert.ok(meB21.slots.some((s) => s.day === "Thursday" && s.period === p && s.batch === "P1" && s.subjectCode === "BME-157"));
    }

    // ECE(IOT) genuine BCS-160I typo still surfaced as warning, genuine room conflicts preserved
    assert.ok(mmPrev.issues.some((i) => i.severity === "warning" && i.message.includes("BCS-160I")));
    assert.ok(mmPrev.issues.filter((i) => i.category === "conflict").length >= 150, "Genuine PDF room conflicts preserved");

    // All 20 complete stitched scopes are valid REPLACE_SCOPE; if truncated to 4 or 5 days they downgrade to MERGE_PARTIAL
    assert.ok(mmPrev.timetables.every((t) => !t.isPartialSchedule && t.importMode === "REPLACE_SCOPE"));
    const truncatedValidation = validateUniversityPdfImport(
      [
        { ...cseB21, slots: cseB21.slots.filter((s) => s.day !== "Friday" && s.day !== "Saturday"), subjects: [] },
        { ...itB21, slots: itB21.slots.filter((s) => s.day !== "Saturday"), subjects: [] },
        ceB21,
      ],
      []
    );
    assert.equal(truncatedValidation.enrichedTimetables[0].importMode, "MERGE_PARTIAL");
    assert.equal(truncatedValidation.enrichedTimetables[1].importMode, "MERGE_PARTIAL");
    assert.equal(truncatedValidation.enrichedTimetables[2].importMode, "REPLACE_SCOPE");

    console.log(
      `  PASS: Real 21-page MMMUT PDF extracted ${mmPrev.summary.totalScheduleEntriesExtracted} classes across ${mmPrev.timetables.length} complete scopes (4 genuine source duplicates preserved, 0 parser errors)`
    );
  } else {
    console.log("  SKIP: Real 21-page MMMUT PDF attachment not present on disk.");
  }

  console.log("\nALL UNIVERSITY-WIDE PDF TIMETABLE IMPORT TESTS PASSED!");
}

runTests().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
