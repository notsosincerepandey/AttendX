import { NextRequest, NextResponse } from "next/server";
import { requireAuth } from "@/lib/serverAuthGuard";
import { findTimetableForStudent, normalizeSection } from "@/data/extractedTimetables";
import { defaultSemesterForYear } from "@/lib/studentImportTypes";
import { selectActivePublishedTimetable } from "@/lib/timetableActiveResolver";
import { PublishedTimetableVersion } from "@/types";

/**
 * GET /api/timetable/active
 * Authoritative endpoint for student or class timetable resolution.
 * Checks published database timetables first using deterministic scope + semester + batch resolution,
 * then static fallbacks strictly matching academic context.
 */
export async function GET(req: NextRequest) {
  try {
    const authResult = await requireAuth(req);
    if (authResult instanceof NextResponse) {
      return authResult;
    }

    const { user } = authResult;
    const academicYear = user.academicYear || "1st Year";
    const semester = user.semester || defaultSemesterForYear(academicYear);
    const branchCode = (user.branchCode || "").trim().toUpperCase();
    const section = normalizeSection(user.section);
    const batch = (user.batch || "P1").trim().toUpperCase();

    // 1. Check Supabase published_timetable_versions without fragile .maybeSingle()
    if (process.env.NEXT_PUBLIC_SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) {
      try {
        const { createClient } = await import("@supabase/supabase-js");
        const adminClient = createClient(
          process.env.NEXT_PUBLIC_SUPABASE_URL,
          process.env.SUPABASE_SERVICE_ROLE_KEY
        );

        const { data: rows, error: dbErr } = await adminClient
          .from("published_timetable_versions")
          .select("*")
          .eq("is_active", true)
          .eq("branch_code", branchCode)
          .eq("section", section)
          .eq("academic_year", academicYear)
          .order("published_at", { ascending: false })
          .limit(20);

        if (!dbErr && rows && rows.length > 0) {
          const mapped: PublishedTimetableVersion[] = rows.map((row: any) => ({
            id: row.id,
            branchCode: row.branch_code,
            section: row.section,
            batch: row.batch,
            academicSession: row.academic_session,
            academicYear: row.academic_year || "1st Year",
            semester: row.semester,
            versionLabel: row.version_label,
            publishedBy: row.published_by,
            publishedByEmail: row.published_by_email,
            publishedAt: row.published_at,
            timetableData: row.timetable_data,
            slotCount: row.slot_count,
            isActive: row.is_active,
            status: row.status || "active",
          }));

          const selected = selectActivePublishedTimetable(mapped, {
            academicYear,
            semester,
            branchCode,
            section,
            batch,
          });

          if (selected?.timetableData) {
            return NextResponse.json({
              success: true,
              source: "published_database",
              versionId: selected.id,
              timetable: selected.timetableData,
            });
          }
        }
      } catch (dbErr) {
        console.warn("Error querying published timetable versions:", dbErr);
      }
    }

    // 2. Strict static timetable matching
    const staticTimetable = findTimetableForStudent({
      branchCode,
      section,
      academicYear,
      semester,
    });

    if (staticTimetable) {
      return NextResponse.json({
        success: true,
        source: "static_master",
        timetable: staticTimetable,
      });
    }

    // 3. No cross-year or cross-branch fallback
    return NextResponse.json({
      success: false,
      found: false,
      message: `No active timetable published for ${academicYear} ${branchCode} ${section}. Please contact your administrator.`,
    });
  } catch (error: any) {
    console.error("Error in GET /api/timetable/active:", error);
    return NextResponse.json(
      { success: false, error: "Failed to resolve active timetable." },
      { status: 500 }
    );
  }
}
