/**
 * Safe Live Supabase Verification Harness for University-Wide PDF Timetable RPCs.
 *
 * Strictly isolated:
 * - Only touches temporary scope (`branchCode: "TSTPDF"`, `section: "SEC-Z"`, `academicYear: "__PDF_TEST__"`).
 * - Checks that atomic RPCs `publish_university_pdf_batch_atomic` and
 *   `rollback_university_pdf_batch_atomic` are installed in Postgres before attempting writes.
 * - Never prints or logs any Supabase credentials or secrets.
 * - Cleans up all temporary test rows in a `finally` block.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

function loadEnvLocalSilently() {
  const envPath = path.resolve(process.cwd(), ".env.local");
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z0-9_]+)=(.*)$/);
    if (m && !process.env[m[1]]) {
      process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, "").trim();
    }
  }
}

loadEnvLocalSilently();

import {
  serverPublishUniversityPdfTimetables,
  serverRollbackPdfImportBatch,
} from "../src/lib/serverAdmin";
import { selectActivePublishedTimetable } from "../src/lib/timetableActiveResolver";
import { ExtractedPdfTimetable, PublishedTimetableVersion, UserAccount } from "../src/types";

const TEST_BRANCH = "TSTPDF";
const TEST_SECTION = "SEC-Z";
const TEST_YEAR = "__PDF_TEST__";
const TEST_SEM = "Semester I";

async function main() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceKey) {
    console.log("SKIP: NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY not configured.");
    process.exit(0);
  }

  const { createClient } = await import("@supabase/supabase-js");
  const supabase = createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // 1. Pre-flight check: verify both atomic RPC functions are deployed in Postgres
  const { error: pubProbeErr } = await supabase.rpc("publish_university_pdf_batch_atomic", {
    p_entries: null,
  });
  const { error: rbProbeErr } = await supabase.rpc("rollback_university_pdf_batch_atomic", {
    p_batch_id: "",
  });

  if (
    pubProbeErr?.code === "PGRST202" ||
    rbProbeErr?.code === "PGRST202" ||
    /Could not find the function/i.test(pubProbeErr?.message || "") ||
    /Could not find the function/i.test(rbProbeErr?.message || "")
  ) {
    console.error(
      "BLOCKED: Required migration `supabase/migrations/20261201000100_atomic_pdf_timetable_rpc.sql` has not been applied to the connected Supabase database yet."
    );
    console.error(
      "Manual step: Apply `20261201000100_atomic_pdf_timetable_rpc.sql` in Supabase SQL Editor (or via linked `supabase db push`), then re-run this verification script."
    );
    process.exit(2);
  }

  // 2. Resolve genuine auth.users Admin account ID safely
  const { data: adminProfile } = await supabase
    .from("student_profiles")
    .select("user_id, email")
    .eq("role", "admin")
    .limit(1)
    .maybeSingle();

  let adminId = adminProfile?.user_id || "";
  let adminEmail = adminProfile?.email || "admin@attendx.ac.in";
  if (!adminId) {
    const { data: usersList } = await supabase.auth.admin.listUsers({ page: 1, perPage: 25 });
    const foundAdmin = usersList?.users?.find(
      (u: any) => u.email?.toLowerCase() === "admin@attendx.ac.in" || u.app_metadata?.role === "admin"
    );
    if (foundAdmin) {
      adminId = foundAdmin.id;
      adminEmail = foundAdmin.email || adminEmail;
    }
  }
  assert.ok(adminId, "A real Supabase auth.users Admin account must exist for live FK verification.");

  const adminUser: UserAccount = {
    id: adminId,
    fullName: "Live Verification Admin",
    email: adminEmail,
    role: "admin",
    rollNumber: "ADMIN-LIVE-TEST",
    degree: "B.Tech.",
    branch: "Test Scope",
    branchCode: TEST_BRANCH,
    section: TEST_SECTION,
    batch: "ALL",
    academicSession: "2026-27",
    academicYear: TEST_YEAR,
    semester: TEST_SEM,
    attendanceThreshold: 75,
    activeTimetableId: "",
  };

  const createdIdsToCleanup: string[] = [];

  try {
    // Clean any leftover test rows from an interrupted earlier run
    await supabase
      .from("published_timetable_versions")
      .delete()
      .eq("branch_code", TEST_BRANCH)
      .eq("academic_year", TEST_YEAR);

    const makeExtracted = (code: string, room: string, id?: string): ExtractedPdfTimetable => ({
      id: id || `live-tt-${crypto.randomUUID().slice(0, 8)}`,
      pageNumber: 1,
      pageNumbers: [1],
      degree: "B.Tech.",
      branch: "Temporary Test Branch",
      branchCode: TEST_BRANCH,
      section: TEST_SECTION,
      room,
      session: "2026-27",
      academicYear: TEST_YEAR,
      semester: TEST_SEM,
      batches: ["ALL", "P1", "P2"],
      subjects: [{ code, name: "Live Test Subject", credits: "3-0-0", faculty: "Test Faculty" }],
      facultyLegend: { TF: "Test Faculty" },
      slots: [
        {
          id: `slot-${crypto.randomUUID().slice(0, 8)}`,
          day: "Monday",
          period: 1,
          startTime: "09:10",
          endTime: "10:00",
          subjectCode: code,
          subjectName: "Live Test Subject",
          category: "Theory",
          batch: "ALL",
          room,
          faculty: "Test Faculty (TF)",
          sourcePage: 1,
          confidence: "high",
          needsReview: false,
        },
      ],
      scopeConfidence: "high",
      missingScopeFields: [],
      requiresManualReview: false,
      reviewReasons: [],
      isPartialSchedule: false,
      importMode: "REPLACE_SCOPE",
      layoutType: "standard_grid",
    });

    // 3. Publish Batch 1 (initial baseline)
    const pub1 = await serverPublishUniversityPdfTimetables(adminUser, {
      fileName: "live_test_batch1.pdf",
      totalPages: 1,
      timetables: [makeExtracted("TST-101", "TL-901")],
      confirmed: true,
    });
    assert.equal(pub1.success, true, `Live Batch 1 publish failed: ${pub1.error}`);
    for (const v of pub1.publishedVersions || []) createdIdsToCleanup.push(v.id);

    // 4. Verify active timetable lookup against real DB rows
    const { data: activeRows } = await supabase
      .from("published_timetable_versions")
      .select("*")
      .eq("is_active", true)
      .eq("branch_code", TEST_BRANCH)
      .eq("section", TEST_SECTION)
      .eq("academic_year", TEST_YEAR);

    const mappedActive: PublishedTimetableVersion[] = (activeRows || []).map((row: any) => ({
      id: row.id,
      branchCode: row.branch_code,
      section: row.section,
      batch: row.batch,
      academicSession: row.academic_session,
      academicYear: row.academic_year,
      semester: row.semester,
      versionLabel: row.version_label,
      publishedBy: row.published_by,
      publishedByEmail: row.published_by_email,
      publishedAt: row.published_at,
      timetableData: row.timetable_data,
      slotCount: row.slot_count,
      isActive: row.is_active,
      status: row.status,
    }));
    const resolved1 = selectActivePublishedTimetable(mappedActive, {
      academicYear: TEST_YEAR,
      semester: TEST_SEM,
      branchCode: TEST_BRANCH,
      section: TEST_SECTION,
      batch: "P1",
    });
    assert.equal(resolved1?.id, pub1.publishedVersions![0].id);

    // 5. Publish Batch 2 superseding Batch 1, then verify stale rollback of Batch 1 is rejected
    const pub2 = await serverPublishUniversityPdfTimetables(adminUser, {
      fileName: "live_test_batch2.pdf",
      totalPages: 1,
      timetables: [makeExtracted("TST-102", "TL-902")],
      confirmed: true,
    });
    assert.equal(pub2.success, true, `Live Batch 2 publish failed: ${pub2.error}`);
    for (const v of pub2.publishedVersions || []) createdIdsToCleanup.push(v.id);

    const staleRb = await serverRollbackPdfImportBatch(adminUser, pub1.batch!.batchId);
    assert.equal(staleRb.success, false, "Live stale rollback of Batch 1 must be rejected");
    assert.ok(staleRb.error?.includes("STALE_ROLLBACK_BLOCKED"), `Got: ${staleRb.error}`);

    // 6. Roll back Batch 2 cleanly and verify repeated rollback is blocked idempotently
    const validRb = await serverRollbackPdfImportBatch(adminUser, pub2.batch!.batchId);
    assert.equal(validRb.success, true, `Live rollback of Batch 2 failed: ${validRb.error}`);
    assert.equal(validRb.archivedCount, 1);
    assert.equal(validRb.restoredCount, 1);

    const dupRb = await serverRollbackPdfImportBatch(adminUser, pub2.batch!.batchId);
    assert.equal(dupRb.success, false, "Repeated live rollback must be rejected");

    // 7. Failure atomicity test in live Postgres RPC (scope 1 valid + scope 2 bad published_by FK -> entire tx rolls back)
    const badTxRes = await supabase.rpc("publish_university_pdf_batch_atomic", {
      p_entries: [
        {
          id: crypto.randomUUID(),
          branch_code: TEST_BRANCH,
          section: TEST_SECTION,
          batch: "ALL",
          academic_session: "2026-27",
          academic_year: TEST_YEAR,
          semester: TEST_SEM,
          version_label: "should-rollback-1",
          published_by: adminId,
          published_by_email: adminEmail,
          published_at: new Date().toISOString(),
          timetable_data: {},
          slot_count: 0,
          archive_all_batches: true,
          matching_active_ids: [pub1.publishedVersions![0].id],
        },
        {
          id: crypto.randomUUID(),
          branch_code: TEST_BRANCH,
          section: "SEC-Y",
          batch: "ALL",
          academic_session: "2026-27",
          academic_year: TEST_YEAR,
          semester: TEST_SEM,
          version_label: "should-fail-fk",
          published_by: "00000000-0000-0000-0000-000000000000",
          published_by_email: adminEmail,
          published_at: new Date().toISOString(),
          timetable_data: {},
          slot_count: 0,
          archive_all_batches: false,
          matching_active_ids: [],
        },
      ],
    });
    assert.ok(badTxRes.error, "Invalid FK in scope 2 must fail the RPC transaction");
    const { data: verifyAfterFail } = await supabase
      .from("published_timetable_versions")
      .select("id, is_active, branch_code, section")
      .eq("branch_code", TEST_BRANCH)
      .eq("academic_year", TEST_YEAR);
    const activeAfterFail = (verifyAfterFail || []).filter((r: any) => r.is_active);
    assert.equal(activeAfterFail.length, 1);
    assert.equal(activeAfterFail[0].id, pub1.publishedVersions![0].id, "Batch 1 must stay active after failed atomic RPC");

    console.log("ALL LIVE SUPABASE ATOMIC RPC VERIFICATION CHECKS PASSED!");
  } finally {
    await supabase
      .from("published_timetable_versions")
      .delete()
      .eq("branch_code", TEST_BRANCH)
      .eq("academic_year", TEST_YEAR);
    console.log("Cleanup complete: temporary test records removed.");
  }
}

main().catch((err) => {
  console.error("LIVE VERIFICATION ERROR:", err?.message || err);
  process.exit(1);
});
