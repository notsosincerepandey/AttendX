import { NextRequest, NextResponse } from "next/server";
import { requireAuth } from "@/lib/serverAuthGuard";
import { normalizeSection } from "@/data/extractedTimetables";
import { defaultSemesterForYear } from "@/lib/studentImportTypes";
import { serverResolveActiveTimetableForScope } from "@/lib/serverAdmin";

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

    const resolved = await serverResolveActiveTimetableForScope({
      academicYear,
      semester,
      branchCode,
      section,
      batch,
    });

    const noCacheHeaders = {
      "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
      Pragma: "no-cache",
    };

    if (resolved.timetable) {
      return NextResponse.json(
        {
          success: true,
          source: resolved.source,
          versionId: resolved.version?.id || resolved.timetable.id,
          versionLabel: resolved.version?.versionLabel,
          publishedAt: resolved.version?.publishedAt,
          academicYear: resolved.version?.academicYear || academicYear,
          semester: resolved.version?.semester || resolved.timetable.semester || semester,
          timetable: resolved.timetable,
        },
        { headers: noCacheHeaders }
      );
    }

    return NextResponse.json(
      {
        success: false,
        found: false,
        message: `No active timetable published for ${academicYear} ${branchCode} ${section}. Please contact your administrator.`,
      },
      { headers: noCacheHeaders }
    );
  } catch (error: any) {
    console.error("Error in GET /api/timetable/active:", error);
    return NextResponse.json(
      { success: false, error: "Failed to resolve active timetable." },
      { status: 500 }
    );
  }
}
