import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import * as XLSX from "xlsx";
import { NextRequest } from "next/server";
import { createServerSessionToken } from "../src/lib/serverAuth";
import {
  isUniversityMasterExcelWorkbook,
  parseExcelTimetable,
  parseUniversityExcelWorkbook,
  validateTimetableSlots,
} from "../src/lib/timetableImportParser";
import {
  serverActivateTimetable,
  serverAdminStore,
  serverPublishTimetable,
} from "../src/lib/serverAdmin";
import { POST as uploadExcelPost } from "../src/app/api/admin/timetable/upload/route";
import { POST as publishMultiScopePost } from "../src/app/api/admin/timetable/publish-pdf/route";
import { UniversityTimetable, UserAccount } from "../src/types";

const ADMIN_USER: UserAccount = {
  id: "11111111-1111-4111-8111-111111111111",
  fullName: "Dr. Admin",
  email: "admin@attendx.ac.in",
  role: "admin",
  rollNumber: "ADMIN001",
  degree: "B.Tech",
  branch: "Administration",
  branchCode: "IT",
  section: "ALL",
  batch: "ALL",
  semester: "N/A",
  academicSession: "2026-27",
  academicYear: "1st Year",
  attendanceThreshold: 75,
  activeTimetableId: "",
};

const STUDENT_USER: UserAccount = {
  id: "22222222-2222-4222-8222-222222222222",
  fullName: "Student User",
  email: "student@mmmut.ac.in",
  role: "student",
  rollNumber: "2026001",
  degree: "B.Tech",
  branch: "Information Technology",
  branchCode: "IT",
  section: "SEC-A",
  batch: "P1",
  semester: "Semester II",
  academicSession: "2026-27",
  academicYear: "1st Year",
  attendanceThreshold: 75,
  activeTimetableId: "",
};

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function findRealWorkbookPath(): string {
  const candidates = [
    path.resolve(
      "C:/Users/Shubh Pandey/.gemini/antigravity/brain/bc1d9168-53cb-42bf-b39e-cb48eca86f6b/.user_uploaded/media_1796986739822_d5b7a3c6.xlsx"
    ),
    path.resolve("C:/Users/Shubh Pandey/Downloads/Tentative_UG_1st  Year_EVEN_ 2026-27_09.12.2026.xlsx"),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error("Target 12-sheet MMMUT workbook not found on disk.");
}

async function runTests() {
  // Isolate offline store without mutating live Supabase DB
  process.env.SUPABASE_SERVICE_ROLE_KEY = "";
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "";

  console.log("=== Excel Multi-Sheet Timetable Import Regression Tests ===");

  // -------------------------------------------------------------------------
  // 1. Single-scope Excel uploader preservation + SUB-101 hallucination fix
  // -------------------------------------------------------------------------
  const singleWs = XLSX.utils.json_to_sheet([
    {
      Day: "Monday",
      Period: 1,
      "Subject Code": "BIT-154",
      "Subject Name": "OOP with C++",
      Category: "Theory",
      Batch: "ALL",
      Room: "TL-203",
      Faculty: "Prof. SPS",
    },
    {
      Day: "Tuesday",
      Period: 2,
      "Subject Code": "BSM-160",
      "Subject Name": "Engineering Mathematics II",
      Category: "Tutorial",
      Batch: "P1",
      Room: "TL-203",
    },
  ]);
  const singleWb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(singleWb, singleWs, "SingleScope");
  const singleBuf = XLSX.write(singleWb, { type: "buffer", bookType: "xlsx" }) as Buffer;

  assert.equal(
    isUniversityMasterExcelWorkbook(singleBuf),
    false,
    "Simple tabular list workbook must stay on single-scope importer path"
  );

  const singleRes = await parseExcelTimetable(singleBuf, {
    academicYear: "1st Year",
    semester: "Semester II",
    branchCode: "IT",
    section: "SEC-A",
  });
  assert.equal(singleRes.isValid, true);
  assert.equal(singleRes.slotCount, 2);
  assert.equal(singleRes.timetable.slots[0].subjectCode, "BIT-154");
  assert.equal(singleRes.timetable.slots[1].batch, "P1");

  // Ensure list sheet missing Subject Code column NEVER fabricates "SUB-101"
  const noCodeWs = XLSX.utils.json_to_sheet([
    { Day: "Monday", Period: 1, "Subject Name": "Unknown Course", Room: "TL-203" },
  ]);
  const noCodeWb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(noCodeWb, noCodeWs, "NoCode");
  const noCodeBuf = XLSX.write(noCodeWb, { type: "buffer", bookType: "xlsx" }) as Buffer;
  const noCodeRes = await parseExcelTimetable(noCodeBuf, {
    academicYear: "1st Year",
    semester: "Semester II",
    branchCode: "IT",
    section: "SEC-A",
  });
  assert.equal(
    noCodeRes.timetable.slots.some((s) => s.subjectCode === "SUB-101"),
    false,
    "Single-scope parser must NEVER synthesize SUB-101 when code column is missing"
  );
  assert.equal(noCodeRes.isValid, false, "Missing subject code must fail validation");
  console.log("  PASS: Single-scope Excel preservation & zero SUB-101 fabrication");

  // -------------------------------------------------------------------------
  // 2. Real 12-sheet MMMUT workbook verification
  // -------------------------------------------------------------------------
  const workbookPath = findRealWorkbookPath();
  const realBuffer = fs.readFileSync(workbookPath);
  assert.equal(isUniversityMasterExcelWorkbook(realBuffer), true);

  const preview = await parseUniversityExcelWorkbook(realBuffer, {
    fileName: "Tentative_UG_1st  Year_EVEN_ 2026-27_09.12.2026.xlsx",
    fileSizeBytes: realBuffer.length,
    defaultSession: "2026-27",
  });

  // Zero bogus SUB-101 slots anywhere in 837 classes
  const bogusSub101Count = preview.timetables.reduce(
    (sum, t) => sum + t.slots.filter((s) => s.subjectCode === "SUB-101").length,
    0
  );
  assert.equal(bogusSub101Count, 0, "Zero SUB-101 hallucinated slots allowed across entire workbook");

  assert.equal(preview.sheetDiagnostics?.length, 12, "All 12 worksheets inspected");
  assert.equal(preview.timetables.length, 23, "All 23 section blocks detected across 12 sheets");
  assert.equal(preview.summary.totalScheduleEntriesExtracted, 837, "Exact 837 slots extracted across workbook");

  // Verify per-sheet / per-scope counts & key metadata
  const expectedScopes: {
    sheet: string;
    branchCode: string;
    section: string;
    year: string;
    sem: string;
    room: string;
    slots: number;
    subjects: number;
    errors: number;
  }[] = [
    { sheet: "CED", branchCode: "CE", section: "SEC-A", year: "1st Year", sem: "Semester II", room: "TL-206", slots: 43, subjects: 6, errors: 0 },
    { sheet: "CED", branchCode: "CE", section: "SEC-B", year: "1st Year", sem: "Semester II", room: "TL-206", slots: 43, subjects: 6, errors: 0 },
    { sheet: "CSED", branchCode: "CSE", section: "SEC-A", year: "1st Year", sem: "Semester II", room: "TL-109", slots: 43, subjects: 6, errors: 0 },
    { sheet: "CSED", branchCode: "CSE", section: "SEC-B", year: "1st Year", sem: "Semester II", room: "TL-109", slots: 43, subjects: 6, errors: 0 },
    { sheet: "CSED", branchCode: "CSE", section: "SEC-C", year: "1st Year", sem: "Semester II", room: "TL-201", slots: 42, subjects: 6, errors: 0 },
    { sheet: "CSED", branchCode: "CSE", section: "SEC-D", year: "1st Year", sem: "Semester II", room: "TL-201", slots: 43, subjects: 6, errors: 0 },
    { sheet: "CHED", branchCode: "CHE", section: "", year: "1st Year", sem: "Semester II", room: "TL-110", slots: 39, subjects: 6, errors: 2 },
    { sheet: "EED", branchCode: "EE", section: "SEC-A", year: "1st Year", sem: "Semester II", room: "TL-202", slots: 40, subjects: 6, errors: 0 },
    { sheet: "EED", branchCode: "EE", section: "SEC-B", year: "1st Year", sem: "Semester II", room: "TL-202", slots: 40, subjects: 6, errors: 0 },
    { sheet: "ECED", branchCode: "ECE", section: "SEC-A", year: "1st Year", sem: "Semester II", room: "TL-207", slots: 40, subjects: 6, errors: 0 },
    { sheet: "ECED", branchCode: "ECE", section: "SEC-B", year: "1st Year", sem: "Semester II", room: "TL-207", slots: 40, subjects: 6, errors: 0 },
    { sheet: "ECED", branchCode: "ECE", section: "SEC-C", year: "1st Year", sem: "Semester II", room: "TL-204", slots: 39, subjects: 6, errors: 0 },
    { sheet: "ECE(IOT)", branchCode: "ECE(IOT)", section: "SEC-A", year: "1st Year", sem: "Semester II", room: "TL-204", slots: 39, subjects: 6, errors: 0 },
    { sheet: "MED", branchCode: "ME", section: "SEC-A", year: "1st Year", sem: "Semester II", room: "TL-205", slots: 37, subjects: 6, errors: 0 },
    { sheet: "MED", branchCode: "ME", section: "SEC-B", year: "1st Year", sem: "Semester II", room: "TL-205", slots: 37, subjects: 6, errors: 0 },
    { sheet: "BBA", branchCode: "BBA", section: "SEC-A", year: "1st Year", sem: "Semester II", room: "TL-113", slots: 28, subjects: 6, errors: 1 },
    { sheet: "BBA", branchCode: "BBA", section: "SEC-B", year: "1st Year", sem: "Semester II", room: "TL-114", slots: 27, subjects: 6, errors: 0 },
    { sheet: "IT", branchCode: "IT", section: "SEC-A", year: "4th Year", sem: "Semester VII", room: "", slots: 0, subjects: 0, errors: 3 },
    { sheet: "IT", branchCode: "IT", section: "SEC-B", year: "4th Year", sem: "Semester VII", room: "", slots: 0, subjects: 0, errors: 3 },
    { sheet: "MCA", branchCode: "MCA", section: "", year: "3rd Year", sem: "Semester V", room: "", slots: 0, subjects: 0, errors: 5 },
    { sheet: "B.Pharm Updated", branchCode: "PHARM", section: "", year: "1st Year", sem: "Semester II", room: "TL-115", slots: 88, subjects: 12, errors: 2 },
    { sheet: "ITCA Updated", branchCode: "IT", section: "SEC-A", year: "1st Year", sem: "Semester II", room: "TL-203", slots: 43, subjects: 6, errors: 0 },
    { sheet: "ITCA Updated", branchCode: "IT", section: "SEC-B", year: "1st Year", sem: "Semester II", room: "TL-203", slots: 43, subjects: 6, errors: 0 },
  ];

  expectedScopes.forEach((exp, idx) => {
    const actual = preview.timetables[idx];
    const errs = preview.issues.filter((i) => i.timetableId === actual.id && i.severity === "error");
    assert.equal(actual.sourceSheetName, exp.sheet, `Scope #${idx + 1} sheet match`);
    assert.equal(actual.branchCode, exp.branchCode, `${exp.sheet} branchCode`);
    assert.equal(actual.section, exp.section, `${exp.sheet} section`);
    assert.equal(actual.academicYear, exp.year, `${exp.sheet} ${exp.section} year`);
    assert.equal(actual.semester, exp.sem, `${exp.sheet} ${exp.section} sem`);
    assert.equal(actual.room, exp.room, `${exp.sheet} ${exp.section} default room`);
    assert.equal(actual.slots.length, exp.slots, `${exp.sheet} ${exp.section} slot count`);
    assert.equal(actual.subjects.length, exp.subjects, `${exp.sheet} ${exp.section} subject legend count`);
    assert.equal(errs.length, exp.errors, `${exp.sheet} ${exp.section} blocking error count`);
  });

  // Spot-check exact merged cells, batches, rooms & edge cases
  const ceA = preview.timetables[0];
  assert.ok(
    ceA.slots.some((s) => s.day === "Monday" && s.period === 1 && s.subjectCode === "BHS-152" && s.batch === "P2" && s.category === "Lab") &&
      ceA.slots.some((s) => s.day === "Monday" && s.period === 2 && s.subjectCode === "BHS-152" && s.batch === "P2"),
    "CE SEC-A Monday P1-P2 multi-period lab extracted accurately"
  );
  assert.ok(
    ceA.slots.some((s) => s.day === "Monday" && s.period === 6 && s.subjectCode === "BSM-190" && s.batch === "P1") &&
      ceA.slots.some((s) => s.day === "Monday" && s.period === 7 && s.subjectCode === "BSM-190" && s.batch === "P1"),
    "CE SEC-A Monday P6-P7 multi-period lab extracted accurately"
  );
  assert.ok(
    ceA.slots.some((s) => s.day === "Thursday" && s.period === 7 && s.subjectCode === "ECA-II"),
    "CE SEC-A Thursday P7 ECA-II CSA recognized without error"
  );

  // CSED SEC-C Friday merged cell overlapping col 9 (LUNCH border) -> Period 5 BSM-190 P2
  const cseC = preview.timetables[4];
  assert.ok(
    cseC.slots.some((s) => s.day === "Friday" && s.period === 5 && s.subjectCode === "BSM-190" && s.batch === "P2"),
    "CSED SEC-C Friday P5 P/2/BSM-190/NK recovered despite merge starting in Lunch column"
  );

  // EED reversed legend + concatenated subject/faculty (BEE-159VP -> BEE-159, BEE-161RB -> BEE-161)
  const eeA = preview.timetables[7];
  assert.ok(
    eeA.slots.some((s) => s.day === "Tuesday" && s.period === 1 && s.subjectCode === "BEE-159" && s.batch === "P2") &&
      eeA.slots.some((s) => s.day === "Tuesday" && s.period === 1 && s.subjectCode === "BEE-161" && s.batch === "P1") &&
      eeA.slots.some((s) => s.day === "Monday" && s.period === 5 && s.subjectCode === "BCS-160" && s.room === "ITRC-02"),
    "EED reversed legend, concatenated BEE-159VP/BEE-161RB, and ITRC-02 room extracted cleanly"
  );

  // ECE(IOT) BCS-160ITRC2 split without eating 'I' from ITRC2
  const iotA = preview.timetables[12];
  assert.ok(
    iotA.slots.some(
      (s) => s.day === "Tuesday" && s.period === 3 && s.subjectCode === "BCS-160" && s.batch === "P2" && s.room === "ITRC-02"
    ),
    "ECE(IOT) BCS-160ITRC2 splits cleanly to BCS-160 + ITRC-02"
  );

  // B.Pharm Updated: SatuSKRay -> Saturday, 3-period P5-P7 labs across P1..P4, off-grid col 17 warning
  const pharm = preview.timetables[20];
  assert.equal(pharm.section, "", "B.Pharm missing section header must NOT be silently assumed");
  assert.ok(
    pharm.slots.some((s) => s.day === "Saturday" && s.period === 1 && s.subjectCode === "BPT203T") &&
      pharm.slots.some((s) => s.day === "Saturday" && s.period === 3 && s.subjectCode === "BPT212P" && s.batch === "P3") &&
      pharm.slots.some((s) => s.day === "Monday" && s.period === 7 && s.subjectCode === "BPT207P" && s.batch === "P1") &&
      pharm.slots.some((s) => s.day === "Monday" && s.period === 7 && s.subjectCode === "BPT210P" && s.batch === "P4"),
    "B.Pharm Updated Saturday typo recovery & 3-period parallel P1..P4 labs extracted"
  );
  assert.ok(
    preview.issues.some((i) => i.timetableId === pharm.id && /outside mapped Period/i.test(i.message)),
    "B.Pharm stray col 17 cell outside P1-P7 produces explicit layout warning"
  );

  // ITCA Updated SEC-A & SEC-B + stale hidden IT / MCA blocking
  const itUpdatedA = preview.timetables[21];
  const itUpdatedB = preview.timetables[22];
  assert.ok(
    itUpdatedA.slots.some((s) => s.day === "Saturday" && s.period === 1 && s.subjectCode === "BIT-154" && s.room === "L-110"),
    "ITCA Updated SEC-A Saturday P1 preserves explicit L-110 room override"
  );
  assert.equal(itUpdatedB.slots.length, 43, "ITCA Updated SEC-B complete 43-slot schedule extracted");

  const itStaleDiag = preview.sheetDiagnostics?.find((d) => d.sheetName === "IT");
  const mcaStaleDiag = preview.sheetDiagnostics?.find((d) => d.sheetName === "MCA");
  assert.equal(itStaleDiag?.hidden, true);
  assert.equal(itStaleDiag?.status, "stale_empty");
  assert.equal(mcaStaleDiag?.hidden, true);
  assert.equal(mcaStaleDiag?.status, "stale_empty");
  console.log("  PASS: All 12 sheets, 23 scopes, and 837 classes verified against ground-truth workbook");

  // -------------------------------------------------------------------------
  // 3. Missing Section Coverage Check: Absent current IT SEC-B
  // -------------------------------------------------------------------------
  const partialWb = XLSX.read(realBuffer, { type: "buffer" });
  const itcaWs = partialWb.Sheets["ITCA Updated"];
  const itcaRows = XLSX.utils.sheet_to_json(itcaWs, { header: 1, defval: "" }) as any[][];
  const secAOnlyRows = itcaRows.slice(0, 37);
  const newItcaWs = XLSX.utils.aoa_to_sheet(secAOnlyRows);
  newItcaWs["!merges"] = (itcaWs["!merges"] || []).filter((m) => m.e.r <= 36);
  partialWb.Sheets["ITCA Updated"] = newItcaWs;
  const partialBuf = XLSX.write(partialWb, { type: "buffer", bookType: "xlsx" }) as Buffer;

  const missingSecBPreview = await parseUniversityExcelWorkbook(partialBuf, {
    fileName: "missing-it-secb.xlsx",
  });
  const activeItSecB = missingSecBPreview.timetables.filter(
    (t) => t.branchCode === "IT" && t.section === "SEC-B" && !t.isOutdatedSession && t.slots.length > 0
  );
  assert.equal(activeItSecB.length, 0, "Parser must NEVER assume or synthesize missing current IT SEC-B");
  assert.ok(
    missingSecBPreview.coverageWarnings?.some((w) => /IT SEC-B/i.test(w)),
    "Absence of current IT SEC-B must be explicitly flagged in coverageWarnings"
  );
  console.log("  PASS: Absent current IT SEC-B explicitly flagged and never synthesized");

  // -------------------------------------------------------------------------
  // 4. UUID fix & Activation/Publish Blocking Guards
  // -------------------------------------------------------------------------
  const validTt: UniversityTimetable = {
    id: "custom-tt-legacy-non-uuid",
    pageNumber: 1,
    degree: "B.Tech",
    branch: "Information Technology",
    branchCode: "IT",
    section: "SEC-A",
    room: "TL-203",
    session: "2026-27",
    academicYear: "1st Year",
    semester: "Semester II",
    batches: ["P1", "P2"],
    isVerified: true,
    subjects: [{ code: "BIT-154", name: "OOP with C++", credits: "2-0-4", faculty: "Prof. SPS" }],
    slots: [
      {
        day: "Monday",
        period: 1,
        subjectCode: "BIT-154",
        subjectName: "OOP with C++",
        category: "Theory",
        batch: "ALL",
        room: "TL-203",
      },
    ],
  };

  const pubOk = await serverPublishTimetable(ADMIN_USER, {
    branchCode: "IT",
    section: "SEC-A",
    scope: "ALL_BATCHES",
    academicYear: "1st Year",
    semester: "Semester II",
    timetable: validTt,
  });
  assert.equal(pubOk.success, true);
  assert.ok(
    pubOk.version && UUID_REGEX.test(pubOk.version.id),
    `Published version id must be a strict PostgreSQL UUID (got ${pubOk.version?.id})`
  );
  assert.equal(
    pubOk.version?.id.startsWith("ver-"),
    false,
    "Non-UUID 'ver-...' identifier must never be generated"
  );
  assert.ok(
    UUID_REGEX.test(pubOk.version!.timetableData.id),
    "Stored timetableData.id normalized to UUID"
  );

  // Incomplete / missing scope / conflicting schedule must be BLOCKED
  const emptyBlock = await serverPublishTimetable(ADMIN_USER, {
    branchCode: "IT",
    section: "SEC-A",
    scope: "ALL_BATCHES",
    academicYear: "1st Year",
    semester: "Semester II",
    timetable: { ...validTt, slots: [] },
  });
  assert.equal(emptyBlock.success, false, "Empty timetable must be blocked from activation");

  const missingSecBlock = await serverPublishTimetable(ADMIN_USER, {
    branchCode: "CHE",
    section: "",
    scope: "ALL_BATCHES",
    academicYear: "1st Year",
    semester: "Semester II",
    timetable: { ...validTt, section: "" },
  });
  assert.equal(missingSecBlock.success, false, "Ambiguous/missing section must be blocked");

  // Legacy ver-... ID must be safely rejected on activate rather than crashing Postgres UUID syntax
  const badActivate = await serverActivateTimetable(ADMIN_USER, "ver-1234567-abc");
  assert.equal(badActivate.success, false, "Invalid ver-... versionId safely rejected on activate");

  // Tampered store version with empty slots must be blocked from activation
  const badStoreId = "33333333-3333-4333-8333-333333333333";
  serverAdminStore.setPublishedTimetable({
    ...pubOk.version!,
    id: badStoreId,
    isActive: false,
    status: "archived",
    slotCount: 0,
    timetableData: { ...pubOk.version!.timetableData, slots: [] },
  });
  const emptyActivate = await serverActivateTimetable(ADMIN_USER, badStoreId);
  assert.equal(emptyActivate.success, false, "Empty schedule cannot be activated");
  console.log("  PASS: PostgreSQL UUID version IDs & server activation guards verified");

  // -------------------------------------------------------------------------
  // 5. End-to-End Upload & Multi-Scope Publish API Route Tests
  // -------------------------------------------------------------------------
  const adminToken = createServerSessionToken(ADMIN_USER);
  const studentToken = createServerSessionToken(STUDENT_USER);

  // Unauthorized check
  const fdUnauth = new FormData();
  fdUnauth.append("file", new File([realBuffer], "workbook.xlsx", { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }));
  const unauthRes = await uploadExcelPost(
    new NextRequest("http://localhost:3000/api/admin/timetable/upload", {
      method: "POST",
      headers: { Authorization: `Bearer ${studentToken}` },
      body: fdUnauth,
    })
  );
  assert.equal(unauthRes.status, 403, "Non-admin upload rejected with 403");

  // Admin upload returns university-multi-sheet preview even if old single dropdown metadata was sent
  const fdAdmin = new FormData();
  fdAdmin.append("file", new File([realBuffer], "Tentative_UG_1st  Year_EVEN_ 2026-27_09.12.2026.xlsx"));
  fdAdmin.append("academicYear", "1st Year");
  fdAdmin.append("semester", "Semester I");
  fdAdmin.append("branchCode", "IT");
  fdAdmin.append("section", "SEC-B");
  const uploadRes = await uploadExcelPost(
    new NextRequest("http://localhost:3000/api/admin/timetable/upload", {
      method: "POST",
      headers: { Authorization: `Bearer ${adminToken}` },
      body: fdAdmin,
    })
  );
  assert.equal(uploadRes.status, 200);
  const uploadJson = await uploadRes.json();
  assert.equal(uploadJson.mode, "university-multi-sheet");
  assert.equal(uploadJson.preview.timetables.length, 23);

  // Publishing stale hidden IT or ambiguous CHED must be blocked by server
  const staleItBlock = preview.timetables.find((t) => t.sourceSheetName === "IT")!;
  const blockedStalePub = await publishMultiScopePost(
    new NextRequest("http://localhost:3000/api/admin/timetable/publish-pdf", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        fileName: preview.fileName,
        totalPages: preview.totalPages,
        timetables: preview.timetables,
        selectedTimetableIds: [staleItBlock.id],
        confirmed: true,
        versionLabelPrefix: "xlsx",
      }),
    })
  );
  assert.equal(blockedStalePub.status, 400, "Stale/empty/hidden IT sheet must be blocked from publishing");

  // Publishing clean ITCA Updated SEC-A + SEC-B + BBA SEC-B succeeds atomically with UUIDs
  const cleanIds = [itUpdatedA.id, itUpdatedB.id, preview.timetables[16].id];
  const validMultiPub = await publishMultiScopePost(
    new NextRequest("http://localhost:3000/api/admin/timetable/publish-pdf", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        fileName: preview.fileName,
        totalPages: preview.totalPages,
        timetables: preview.timetables,
        selectedTimetableIds: cleanIds,
        confirmed: true,
        versionLabelPrefix: "xlsx",
      }),
    })
  );
  assert.equal(validMultiPub.status, 200);
  const pubJson = await validMultiPub.json();
  assert.equal(pubJson.success, true);
  assert.equal(pubJson.publishedVersions.length, 3);
  for (const pv of pubJson.publishedVersions) {
    assert.ok(UUID_REGEX.test(pv.id), `Multi-sheet published version ${pv.id} is a valid UUID`);
    assert.ok(pv.versionLabel.startsWith("xlsx-"), "Version label prefixed with xlsx-");
  }
  console.log("  PASS: API upload, blocking rejection & atomic UUID multi-scope publish verified");

  console.log("\nALL EXCEL WORKBOOK IMPORT REGRESSION TESTS PASSED!");
}

runTests().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
