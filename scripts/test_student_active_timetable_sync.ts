import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { createServerSessionToken, seedUserForTesting } from "../src/lib/serverAuth";
import {
  serverActivateTimetable,
  serverAdminStore,
  serverPublishTimetable,
  serverPublishUniversityPdfTimetables,
} from "../src/lib/serverAdmin";
import { selectActivePublishedTimetable } from "../src/lib/timetableActiveResolver";
import { GET as activeTimetableGet } from "../src/app/api/timetable/active/route";
import {
  getActiveTimetable,
  getStoredProfile,
  resetCustomTimetable,
  saveCustomTimetable,
  saveOfficialClassTimetable,
  syncActiveTimetableFromServer,
} from "../src/lib/storage";
import { setCurrentUser, setSessionToken } from "../src/lib/auth";
import { findTimetableForStudent } from "../src/data/extractedTimetables";
import { parseUniversityExcelWorkbook } from "../src/lib/timetableImportParser";
import { StudentProfile, UniversityTimetable, UserAccount } from "../src/types";

function installMockWindowStorage() {
  const store = new Map<string, string>();
  const mockStorage = {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => {
      store.set(k, String(v));
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
    clear: () => store.clear(),
  };
  (globalThis as any).window = globalThis;
  (globalThis as any).dispatchEvent = () => true;
  (globalThis as any).localStorage = mockStorage;
  return store;
}

const ADMIN_USER: UserAccount = {
  id: "11111111-1111-4111-8111-111111111111",
  fullName: "AttendX Admin",
  email: "admin@attendx.ac.in",
  role: "admin",
  degree: "B.Tech",
  branch: "Administration",
  branchCode: "ADMIN",
  section: "ALL",
  batch: "ALL",
  semester: "N/A",
  academicSession: "2026-27",
  academicYear: "1st Year",
  attendanceThreshold: 75,
  activeTimetableId: "",
};

const IT_SECB_P2_STUDENT: UserAccount = {
  id: "fff47191-99ff-427b-a222-da258e0080c9",
  fullName: "SHUBH PANDEY",
  email: "student.2026071160@attendx.mmmut.ac.in",
  rollNumber: "2026071160",
  role: "student",
  degree: "B.Tech",
  branch: "Information Technology",
  branchCode: "IT",
  section: "SEC-B",
  batch: "P2",
  semester: "Semester I", // Note: admission-time Sem I metadata while Sem II is published
  academicSession: "2026-27",
  academicYear: "1st Year",
  attendanceThreshold: 75,
  activeTimetableId: "mmmut-btech-it-b-2025",
  isActive: true,
  status: "ACTIVE",
};

const IT_SECB_P1_STUDENT: UserAccount = {
  ...IT_SECB_P2_STUDENT,
  id: "aaa47191-99ff-427b-a222-da258e0080c1",
  email: "student.2026071101@attendx.mmmut.ac.in",
  batch: "P1",
};

const IT_SECB_CR: StudentProfile = {
  ...(IT_SECB_P1_STUDENT as StudentProfile),
  id: "ccc47191-99ff-427b-a222-da258e0080c2",
  role: "class_admin",
  managedBranchCode: "IT",
  managedSection: "SEC-B",
  managedBatch: "ALL",
  academicSession: "2026-27",
};

async function runTests() {
  // Isolate offline store without modifying live DB
  process.env.SUPABASE_SERVICE_ROLE_KEY = "";
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "";
  const localMap = installMockWindowStorage();
  serverAdminStore.resetToDefaults();

  console.log("=== Student vs Published Master Timetable Sync Regression Tests ===");

  // 1. Reproduce exact static fallback mismatch: 25 P2+ALL classes vs 43-slot Sem II published master
  const staticItB = findTimetableForStudent({
    branchCode: "IT",
    section: "SEC-B",
    academicYear: "1st Year",
    semester: "Semester I",
  })!;
  const staticP2Count = staticItB.slots.filter((s) => s.batch === "ALL" || s.batch === "P2").length;
  assert.equal(staticItB.slots.length, 34);
  assert.equal(staticP2Count, 25, "Static fallback reproduces exact 25-class P2 count");

  // Load actual 43-slot Sem II IT SEC-B schedule from the MMMUT workbook
  const workbookPath = path.resolve(
    "C:/Users/Shubh Pandey/.gemini/antigravity/brain/bc1d9168-53cb-42bf-b39e-cb48eca86f6b/.user_uploaded/media_1796986739822_d5b7a3c6.xlsx"
  );
  const realBuf = fs.readFileSync(workbookPath);
  const workbookPreview = await parseUniversityExcelWorkbook(realBuf);
  const itSecBExtracted = workbookPreview.timetables.find(
    (t) => t.sourceSheetName === "ITCA Updated" && t.branchCode === "IT" && t.section === "SEC-B"
  )!;
  assert.equal(itSecBExtracted.slots.length, 43, "Extracted Sem II IT SEC-B master has 43 slots");

  const sem2MasterTt: UniversityTimetable = {
    id: itSecBExtracted.id,
    pageNumber: itSecBExtracted.pageNumber,
    degree: "B.Tech",
    branch: "Information Technology",
    branchCode: "IT",
    section: "SEC-B",
    room: "TL-203",
    session: "2026-27",
    academicYear: "1st Year",
    semester: "Semester II",
    batches: ["P1", "P2"],
    isVerified: true,
    subjects: itSecBExtracted.subjects,
    slots: itSecBExtracted.slots.map((s) => ({
      day: s.day,
      period: s.period,
      subjectCode: s.subjectCode,
      subjectName: s.subjectName,
      category: s.category,
      batch: s.batch,
      room: s.room,
      faculty: s.faculty,
    })),
  };

  // Seed stale local customizations (personal on old mmmut-btech-it-b-2025 + legacy CR class override without _baseVersionId)
  setCurrentUser(IT_SECB_P2_STUDENT);
  const legacyCustomTt: UniversityTimetable = {
    ...staticItB,
    slots: staticItB.slots.slice(0, 20),
  };
  saveCustomTimetable("mmmut-btech-it-b-2025", legacyCustomTt, IT_SECB_P2_STUDENT.id);
  localMap.set(
    "attendx_class_timetable_IT_SEC-B",
    JSON.stringify({ ...staticItB, slots: staticItB.slots.slice(0, 18) })
  );

  // Admin publishes the 43-slot 1st Year Semester II IT SEC-B master timetable
  const pubRes = await serverPublishTimetable(ADMIN_USER, {
    branchCode: "IT",
    section: "SEC-B",
    scope: "ALL_BATCHES",
    academicYear: "1st Year",
    semester: "Semester II",
    academicSession: "2026-27",
    timetable: sem2MasterTt,
    versionLabel: "v-1stYear-sem2-43",
  });
  assert.equal(pubRes.success, true);
  const v1Id = pubRes.version!.id;

  // Verify GET /api/timetable/active serves the 43-slot Sem II published version with no-store headers
  seedUserForTesting(IT_SECB_P2_STUDENT as any);
  const p2Token = createServerSessionToken(IT_SECB_P2_STUDENT);
  const apiRes = await activeTimetableGet(
    new NextRequest("http://localhost:3000/api/timetable/active", {
      method: "GET",
      headers: { Authorization: `Bearer ${p2Token}` },
    })
  );
  assert.equal(apiRes.status, 200);
  assert.ok(apiRes.headers.get("cache-control")?.includes("no-store"));
  const apiJson = await apiRes.json();
  assert.equal(apiJson.source, "published_database");
  assert.equal(apiJson.versionId, v1Id);
  assert.equal(apiJson.semester, "Semester II");
  assert.equal(apiJson.timetable.slots.length, 43);

  // Verify student client sync updates cache cleanly WITHOUT deleting stale custom records
  setSessionToken(p2Token);
  const origFetch = globalThis.fetch;
  (globalThis as any).fetch = async (url: string, init?: RequestInit) => {
    if (String(url).includes("/api/timetable/active")) {
      return activeTimetableGet(
        new NextRequest("http://localhost:3000/api/timetable/active", {
          method: "GET",
          headers: init?.headers as any,
        })
      );
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  try {
    const syncRes = await syncActiveTimetableFromServer(IT_SECB_P2_STUDENT as StudentProfile);
    assert.equal(syncRes.source, "published_database");
    assert.equal(syncRes.versionId, v1Id);
    assert.equal(syncRes.timetable?.slots.length, 43, "Student portal receives all 43 master slots");

    // Weekly classes for Batch P2 vs Batch P1
    const p2Weekly = syncRes.timetable!.slots.filter(
      (s) => s.batch === "ALL" || s.batch === "P2"
    );
    const p1Weekly = syncRes.timetable!.slots.filter(
      (s) => s.batch === "ALL" || s.batch === "P1"
    );
    assert.equal(p2Weekly.length, 29, "P2 student receives 29 weekly classes (ALL + P2)");
    assert.equal(p1Weekly.length, 29, "P1 student receives 29 weekly classes (ALL + P1)");
    assert.ok(
      p2Weekly.some((s) => s.day === "Monday" && s.period === 5 && s.subjectCode === "BIT-155" && s.batch === "P2") &&
        !p1Weekly.some((s) => s.day === "Monday" && s.period === 5 && s.subjectCode === "BIT-155" && s.batch === "P2"),
      "P2 practical slot visible only to P2 (isolated from P1)"
    );

    // Ensure getStoredProfile & getActiveTimetable stay synchronized on v1Id & 43 slots
    const healedProf = getStoredProfile()!;
    assert.equal(healedProf.activeTimetableId, v1Id);
    assert.equal(healedProf.semester, "Semester II");
    assert.equal(getActiveTimetable(healedProf)?.slots.length, 43);

    // Stale personal customization on mmmut-btech-it-b-2025 was NOT deleted blindly
    const savedCustomMap = JSON.parse(
      localMap.get(`attendx_custom_timetables_user_${IT_SECB_P2_STUDENT.id}`)!
    );
    assert.ok(savedCustomMap["mmmut-btech-it-b-2025"], "Historical customization record preserved safely");

    // 2. Legitimate personal customization on the CURRENT master version applies cleanly
    const currentEditedTt: UniversityTimetable = {
      ...syncRes.timetable!,
      slots: [
        ...syncRes.timetable!.slots,
        {
          day: "Saturday",
          period: 7,
          subjectCode: "BIT-154",
          subjectName: "Extra Doubt Class",
          category: "Theory",
          batch: "ALL",
          room: "TL-203",
        },
      ],
    };
    saveCustomTimetable(v1Id, currentEditedTt, IT_SECB_P2_STUDENT.id);
    assert.equal(getActiveTimetable(healedProf)?.slots.length, 44, "Current personal edit honored");

    // Revert to Official restores the 43-slot DB master (not static 34-slot fallback!)
    const reverted = resetCustomTimetable(healedProf);
    assert.equal(reverted?.slots.length, 43, "Revert to Official restores live 43-slot DB master");

    // 3. When Admin publishes a NEWER version (v2), existing v1 personal edits do not shadow v2
    saveCustomTimetable(v1Id, currentEditedTt, IT_SECB_P2_STUDENT.id);
    const v2MasterTt: UniversityTimetable = {
      ...sem2MasterTt,
      slots: sem2MasterTt.slots.slice(0, 41),
    };
    const pubV2 = await serverPublishTimetable(ADMIN_USER, {
      branchCode: "IT",
      section: "SEC-B",
      scope: "ALL_BATCHES",
      academicYear: "1st Year",
      semester: "Semester II",
      academicSession: "2026-27",
      timetable: v2MasterTt,
      versionLabel: "v-1stYear-sem2-41",
    });
    assert.equal(pubV2.success, true);

    const syncV2 = await syncActiveTimetableFromServer(healedProf);
    assert.equal(syncV2.versionId, pubV2.version!.id);
    assert.equal(syncV2.timetable?.slots.length, 41, "Newer v2 master bypasses stale v1 custom edit");

    // 4. Legitimate CR class timetable saved AFTER v2 is preserved & served over v2
    const crEditedTt: UniversityTimetable = {
      ...syncV2.timetable!,
      slots: syncV2.timetable!.slots.slice(0, 40),
    };
    await new Promise((r) => setTimeout(r, 10));
    const crOk = saveOfficialClassTimetable(crEditedTt, "CR User", IT_SECB_CR);
    assert.equal(crOk, true);
    assert.equal(
      getActiveTimetable(syncV2.profile)?.slots.length,
      40,
      "CR official class update after Admin publish applies cleanly"
    );

    // 5. Concurrent single-scope publishes & activation maintain strictly ONE active version per scope
    serverAdminStore.resetToDefaults();
    const [concurrentA, concurrentB] = await Promise.all([
      serverPublishTimetable(ADMIN_USER, {
        branchCode: "IT",
        section: "SEC-B",
        scope: "ALL_BATCHES",
        academicYear: "1st Year",
        semester: "Semester II",
        academicSession: "2026-27",
        timetable: sem2MasterTt,
        versionLabel: "v-concurrent-a",
      }),
      serverPublishTimetable(ADMIN_USER, {
        branchCode: "IT",
        section: "SEC-B",
        scope: "ALL_BATCHES",
        academicYear: "1st Year",
        semester: "Semester II",
        academicSession: "2026-27",
        timetable: sem2MasterTt,
        versionLabel: "v-concurrent-b",
      }),
    ]);
    assert.equal(concurrentA.success, true);
    assert.equal(concurrentB.success, true);
    const activeItBScopeRows = serverAdminStore
      .getAllPublishedTimetables()
      .filter(
        (v) =>
          v.branchCode === "IT" &&
          v.section === "SEC-B" &&
          v.batch === "ALL" &&
          v.academicYear === "1st Year" &&
          v.semester === "Semester II" &&
          v.isActive
      );
    assert.equal(
      activeItBScopeRows.length,
      1,
      "Concurrent single-scope publishes never leave multiple active rows"
    );

    // Activating the archived earlier copy cleanly switches active flag without losing history
    const reactivateOlder = await serverActivateTimetable(ADMIN_USER, concurrentA.version!.id);
    assert.equal(reactivateOlder.success, true);
    const allItBScopeAfterActivate = serverAdminStore
      .getAllPublishedTimetables()
      .filter(
        (v) =>
          v.branchCode === "IT" &&
          v.section === "SEC-B" &&
          v.batch === "ALL" &&
          v.academicYear === "1st Year" &&
          v.semester === "Semester II"
      );
    assert.equal(allItBScopeAfterActivate.length, 2, "Version history preserved (zero deletions)");
    assert.equal(
      allItBScopeAfterActivate.filter((v) => v.isActive && v.status === "active").length,
      1,
      "Activation maintains strictly one active version per scope"
    );

    // 6. Unified Batch Precedence Policy across single-scope, PDF publish, activation, and resolver
    const waitMs = (ms = 5) => new Promise((r) => setTimeout(r, ms));
    const scopeCtx = {
      academicYear: "1st Year",
      semester: "Semester II",
      branchCode: "IT",
      section: "SEC-B",
    };
    const scopeActiveVersions = () =>
      serverAdminStore
        .getAllPublishedTimetables()
        .filter(
          (v) =>
            v.isActive &&
            v.status !== "archived" &&
            v.branchCode === "IT" &&
            v.section === "SEC-B" &&
            v.academicYear === "1st Year" &&
            v.semester === "Semester II"
        );
    const makeBatchSchedule = (tag: string): UniversityTimetable => ({
      ...sem2MasterTt,
      id: `tt-${tag}`,
      slots: sem2MasterTt.slots.map((s) => ({
        ...s,
        faculty: `${tag}-${s.faculty || "FAC"}`,
      })),
    });

    // 6a. P1 published after ALL: ALL remains active as fallback for P2; P1 gets P1; P2 gets ALL
    serverAdminStore.resetToDefaults();
    const pubAll1 = await serverPublishTimetable(ADMIN_USER, {
      ...scopeCtx,
      scope: "ALL_BATCHES",
      academicSession: "2026-27",
      timetable: makeBatchSchedule("ALL-1"),
      versionLabel: "v-all-1",
    });
    assert.equal(pubAll1.success, true);
    await waitMs();
    const pubP1AfterAll = await serverPublishTimetable(ADMIN_USER, {
      ...scopeCtx,
      scope: "P1_ONLY",
      academicSession: "2026-27",
      timetable: makeBatchSchedule("P1-1"),
      versionLabel: "v-p1-1",
    });
    assert.equal(pubP1AfterAll.success, true);
    assert.deepEqual(
      scopeActiveVersions().map((v) => v.batch).sort(),
      ["ALL", "P1"],
      "P1 published after ALL leaves ALL active as fallback"
    );
    assert.equal(
      selectActivePublishedTimetable(serverAdminStore.getAllPublishedTimetables(), { ...scopeCtx, batch: "P1" })?.id,
      pubP1AfterAll.version!.id,
      "P1 student resolves P1 override"
    );
    assert.equal(
      selectActivePublishedTimetable(serverAdminStore.getAllPublishedTimetables(), { ...scopeCtx, batch: "P2" })?.id,
      pubAll1.version!.id,
      "P2 student falls back to active ALL"
    );

    // 6b. P2 published after ALL (keeping BOTH ALL fallback and P1 active)
    await waitMs();
    const pubP2AfterAll = await serverPublishTimetable(ADMIN_USER, {
      ...scopeCtx,
      scope: "P2_ONLY",
      academicSession: "2026-27",
      timetable: makeBatchSchedule("P2-1"),
      versionLabel: "v-p2-1",
    });
    assert.equal(pubP2AfterAll.success, true);
    assert.deepEqual(
      scopeActiveVersions().map((v) => v.batch).sort(),
      ["ALL", "P1", "P2"],
      "P2 published after ALL preserves ALL fallback and P1"
    );
    assert.equal(
      selectActivePublishedTimetable(serverAdminStore.getAllPublishedTimetables(), { ...scopeCtx, batch: "P1" })?.id,
      pubP1AfterAll.version!.id
    );
    assert.equal(
      selectActivePublishedTimetable(serverAdminStore.getAllPublishedTimetables(), { ...scopeCtx, batch: "P2" })?.id,
      pubP2AfterAll.version!.id
    );
    assert.equal(
      selectActivePublishedTimetable(serverAdminStore.getAllPublishedTimetables(), { ...scopeCtx, batch: "ALL" })?.id,
      pubAll1.version!.id
    );

    // 6c. Complete ALL published after BOTH P1 and P2: archives existing ALL, P1, and P2
    await waitMs();
    const pubAllAfterBoth = await serverPublishTimetable(ADMIN_USER, {
      ...scopeCtx,
      scope: "ALL_BATCHES",
      academicSession: "2026-27",
      timetable: makeBatchSchedule("ALL-2"),
      versionLabel: "v-all-2",
    });
    assert.equal(pubAllAfterBoth.success, true);
    assert.deepEqual(
      scopeActiveVersions().map((v) => v.id),
      [pubAllAfterBoth.version!.id],
      "Complete ALL published after both P1 and P2 archives prior ALL, P1, and P2"
    );
    assert.equal(
      selectActivePublishedTimetable(serverAdminStore.getAllPublishedTimetables(), { ...scopeCtx, batch: "P1" })?.id,
      pubAllAfterBoth.version!.id,
      "P1 resolves newer complete ALL"
    );
    assert.equal(
      selectActivePublishedTimetable(serverAdminStore.getAllPublishedTimetables(), { ...scopeCtx, batch: "P2" })?.id,
      pubAllAfterBoth.version!.id,
      "P2 resolves newer complete ALL"
    );

    // 6d. ALL published after single P1/P2 (PDF REPLACE_SCOPE ALL & single-scope ALL) both archive P1/P2
    await waitMs();
    const pubP2Solo = await serverPublishTimetable(ADMIN_USER, {
      ...scopeCtx,
      scope: "P2_ONLY",
      academicSession: "2026-27",
      timetable: makeBatchSchedule("P2-SOLO"),
      versionLabel: "v-p2-solo",
    });
    assert.equal(pubP2Solo.success, true);
    await waitMs();
    const pdfAllAfterP2 = await serverPublishUniversityPdfTimetables(ADMIN_USER, {
      fileName: "unified-all-after-p2.pdf",
      totalPages: 1,
      confirmed: true,
      timetables: [
        {
          id: "pdf-all-after-p2",
          pageNumber: 1,
          pageNumbers: [1],
          degree: "B.Tech.",
          branch: "Information Technology",
          branchCode: "IT",
          section: "SEC-B",
          room: "TL-203",
          session: "2026-27",
          academicYear: "1st Year",
          semester: "Semester II",
          batches: ["P1", "P2"],
          targetBatch: "ALL",
          importMode: "REPLACE_SCOPE",
          layoutType: "standard_grid",
          scopeConfidence: "high",
          missingScopeFields: [],
          requiresManualReview: false,
          reviewReasons: [],
          isPartialSchedule: false,
          subjects: sem2MasterTt.subjects,
          facultyLegend: {},
          slots: sem2MasterTt.slots.map((s, idx) => ({
            ...s,
            id: `pdf-all-slot-${idx}`,
            sourcePage: 1,
            confidence: "high" as const,
            needsReview: false,
            category: s.category as "Theory" | "Lab" | "Tutorial",
          })),
        },
      ],
    });
    assert.equal(pdfAllAfterP2.success, true, `PDF REPLACE_SCOPE ALL failed: ${pdfAllAfterP2.error}`);
    assert.deepEqual(
      scopeActiveVersions().map((v) => v.id),
      [pdfAllAfterP2.publishedVersions![0].id],
      "PDF REPLACE_SCOPE ALL published after P2 archives both P2 and previous ALL"
    );

    // 6e. Activation of an older batch-specific version (older P1 activated while newer ALL stays fallback)
    const olderP1Id = pubP1AfterAll.version!.id;
    const activeAllBeforeP1Activate = pdfAllAfterP2.publishedVersions![0].id;
    const actOlderP1 = await serverActivateTimetable(ADMIN_USER, olderP1Id);
    assert.equal(actOlderP1.success, true, `Activating older P1 failed: ${actOlderP1.error}`);
    assert.deepEqual(
      scopeActiveVersions().map((v) => v.id).sort(),
      [activeAllBeforeP1Activate, olderP1Id].sort(),
      "Activating older P1 keeps ALL active as fallback for P2"
    );
    assert.equal(
      selectActivePublishedTimetable(serverAdminStore.getAllPublishedTimetables(), { ...scopeCtx, batch: "P1" })?.id,
      olderP1Id,
      "P1 resolves explicitly activated older P1 version even when ALL has newer publishedAt"
    );
    assert.equal(
      selectActivePublishedTimetable(serverAdminStore.getAllPublishedTimetables(), { ...scopeCtx, batch: "P2" })?.id,
      activeAllBeforeP1Activate,
      "P2 continues resolving ALL fallback when older P1 is activated"
    );

    // Activating a full ALL version switches all batches by archiving coexisting P1/P2
    const actOlderAll = await serverActivateTimetable(ADMIN_USER, pubAll1.version!.id);
    assert.equal(actOlderAll.success, true);
    assert.deepEqual(
      scopeActiveVersions().map((v) => v.id),
      [pubAll1.version!.id],
      "Activating full ALL archives coexisting P1 override so whole section moves cleanly"
    );

    // 6f. Concurrent ALL and P1/P2 publishing serializes cleanly with consistent active state
    serverAdminStore.resetToDefaults();
    const [concAll, concP1, concP2] = await Promise.all([
      serverPublishTimetable(ADMIN_USER, {
        ...scopeCtx,
        scope: "ALL_BATCHES",
        academicSession: "2026-27",
        timetable: makeBatchSchedule("CONC-ALL"),
        versionLabel: "v-conc-all",
      }),
      serverPublishTimetable(ADMIN_USER, {
        ...scopeCtx,
        scope: "P1_ONLY",
        academicSession: "2026-27",
        timetable: makeBatchSchedule("CONC-P1"),
        versionLabel: "v-conc-p1",
      }),
      serverPublishTimetable(ADMIN_USER, {
        ...scopeCtx,
        scope: "P2_ONLY",
        academicSession: "2026-27",
        timetable: makeBatchSchedule("CONC-P2"),
        versionLabel: "v-conc-p2",
      }),
    ]);
    assert.equal(concAll.success, true);
    assert.equal(concP1.success, true);
    assert.equal(concP2.success, true);
    const activeAfterConcurrent = scopeActiveVersions();
    const activeBatchCounts = new Map<string, number>();
    for (const v of activeAfterConcurrent) {
      activeBatchCounts.set(v.batch, (activeBatchCounts.get(v.batch) || 0) + 1);
    }
    for (const [b, cnt] of activeBatchCounts.entries()) {
      assert.equal(cnt, 1, `Concurrent publishing must leave at most 1 active row for batch ${b}`);
    }
    // Reverse concurrency order (P1 + P2 submitted before ALL)
    serverAdminStore.resetToDefaults();
    const [revP1, revP2, revAll] = await Promise.all([
      serverPublishTimetable(ADMIN_USER, {
        ...scopeCtx,
        scope: "P1_ONLY",
        academicSession: "2026-27",
        timetable: makeBatchSchedule("REV-P1"),
        versionLabel: "v-rev-p1",
      }),
      serverPublishTimetable(ADMIN_USER, {
        ...scopeCtx,
        scope: "P2_ONLY",
        academicSession: "2026-27",
        timetable: makeBatchSchedule("REV-P2"),
        versionLabel: "v-rev-p2",
      }),
      serverPublishTimetable(ADMIN_USER, {
        ...scopeCtx,
        scope: "ALL_BATCHES",
        academicSession: "2026-27",
        timetable: makeBatchSchedule("REV-ALL"),
        versionLabel: "v-rev-all",
      }),
    ]);
    assert.equal(revP1.success, true);
    assert.equal(revP2.success, true);
    assert.equal(revAll.success, true);
    assert.deepEqual(
      scopeActiveVersions().map((v) => v.id),
      [revAll.version!.id],
      "Serialized ALL publish executing after P1/P2 leaves ALL as sole active version"
    );

    console.log("  PASS: End-to-end API, cache, batch filtering, stale-override isolation & CR preservation verified");
  } finally {
    (globalThis as any).fetch = origFetch;
  }

  console.log("\nALL STUDENT TIMETABLE SYNC REGRESSION TESTS PASSED!");

  if (process.argv.includes("--live-readonly")) {
    const envPath = path.resolve(process.cwd(), ".env.local");
    if (!fs.existsSync(envPath)) {
      throw new Error(".env.local not found for --live-readonly check");
    }
    for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
      const idx = line.indexOf("=");
      if (idx > 0 && !line.startsWith("#")) {
        process.env[line.slice(0, idx).trim()] = line
          .slice(idx + 1)
          .trim()
          .replace(/^["']|["']$/g, "");
      }
    }

    const token = createServerSessionToken(IT_SECB_P2_STUDENT);
    const liveRes = await activeTimetableGet(
      new NextRequest("http://localhost:3000/api/timetable/active", {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
      })
    );
    assert.equal(liveRes.status, 200);
    const liveJson = await liveRes.json();
    console.log("  LIVE READ-ONLY API RESOLUTION:", {
      source: liveJson.source,
      versionId: liveJson.versionId,
      versionLabel: liveJson.versionLabel,
      publishedAt: liveJson.publishedAt,
      academicYear: liveJson.academicYear,
      semester: liveJson.semester,
      totalSlots: liveJson.timetable?.slots?.length,
      p2VisibleSlots: liveJson.timetable?.slots?.filter(
        (s: any) => s.batch === "ALL" || s.batch === "P2"
      ).length,
      p1VisibleSlots: liveJson.timetable?.slots?.filter(
        (s: any) => s.batch === "ALL" || s.batch === "P1"
      ).length,
    });
    assert.equal(liveJson.source, "published_database");
    assert.equal(liveJson.timetable?.slots?.length, 43);
    assert.equal(liveJson.semester, "Semester II");
    assert.equal(
      liveJson.timetable?.slots?.filter((s: any) => s.batch === "ALL" || s.batch === "P2").length,
      29
    );
    console.log("  PASS: Live Supabase read-only resolution verified (43 total / 29 P2+ALL classes)");
  }
}

runTests().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
