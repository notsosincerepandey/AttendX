import { NextRequest, NextResponse } from "next/server";
import { requireAuth } from "@/lib/serverAuthGuard";
import {
  serverGetPdfImportBatches,
  serverGetTimetables,
  serverPublishUniversityPdfTimetables,
  serverRollbackPdfImportBatch,
} from "@/lib/serverAdmin";
import { validateUniversityPdfImport } from "@/lib/universityPdfTimetableParser";

/**
 * GET /api/admin/timetable/publish-pdf
 * Returns traceable University-Wide PDF import batches for Version History & rollback.
 */
export async function GET(req: NextRequest) {
  try {
    const authResult = await requireAuth(req);
    if (authResult instanceof NextResponse) {
      return authResult;
    }

    const { user } = authResult;
    if (user.role !== "admin") {
      return NextResponse.json(
        { success: false, error: "Access Denied: Administrator privileges required." },
        { status: 403 }
      );
    }

    const result = await serverGetPdfImportBatches(user);
    return NextResponse.json(result, { status: result.success ? 200 : 400 });
  } catch (error: any) {
    console.error("Error in GET /api/admin/timetable/publish-pdf:", error);
    return NextResponse.json(
      { success: false, error: error?.message || "Failed to load PDF import batches." },
      { status: 500 }
    );
  }
}

/**
 * POST /api/admin/timetable/publish-pdf
 * - action === "revalidate": re-runs server cross-PDF conflict & completeness validation after admin edits.
 * - default: performs confirmed, atomic scoped publication of selected PDF timetables.
 */
export async function POST(req: NextRequest) {
  try {
    const authResult = await requireAuth(req);
    if (authResult instanceof NextResponse) {
      return authResult;
    }

    const { user } = authResult;
    if (user.role !== "admin") {
      return NextResponse.json(
        { success: false, error: "Access Denied: Administrator privileges required." },
        { status: 403 }
      );
    }

    const body = await req.json();

    if (body?.action === "revalidate") {
      const existingResult = await serverGetTimetables(user, { status: "active" });
      const existingVersions = existingResult.success ? existingResult.timetables : [];
      const validation = validateUniversityPdfImport(body.timetables || [], existingVersions);
      return NextResponse.json({
        success: true,
        timetables: validation.enrichedTimetables,
        issues: validation.issues,
        summary: validation.summary,
      });
    }

    if (!Array.isArray(body?.timetables)) {
      return NextResponse.json(
        { success: false, error: "Invalid request payload: timetables array is required." },
        { status: 400 }
      );
    }

    // Clamp string dimensions to database column limits
    const sanitizedTimetables = body.timetables.map((tt: any) => ({
      ...tt,
      branchCode: typeof tt?.branchCode === "string" ? tt.branchCode.trim().slice(0, 50) : "",
      section: typeof tt?.section === "string" ? tt.section.trim().slice(0, 50) : "",
      academicYear: typeof tt?.academicYear === "string" ? tt.academicYear.trim().slice(0, 50) : "",
      semester: typeof tt?.semester === "string" ? tt.semester.trim().slice(0, 50) : "",
      session: typeof tt?.session === "string" ? tt.session.trim().slice(0, 50) : "2026-27",
      room: typeof tt?.room === "string" ? tt.room.trim().slice(0, 50) : "",
    }));

    const result = await serverPublishUniversityPdfTimetables(user, {
      fileName: String(body?.fileName || "university-timetable.pdf").slice(0, 180),
      totalPages: Math.max(1, Math.min(500, Number(body?.totalPages || sanitizedTimetables.length || 1))),
      timetables: sanitizedTimetables,
      selectedTimetableIds: Array.isArray(body?.selectedTimetableIds)
        ? body.selectedTimetableIds.map((id: any) => String(id))
        : undefined,
      confirmed: Boolean(body?.confirmed),
      versionLabelPrefix: typeof body?.versionLabelPrefix === "string" ? body.versionLabelPrefix.slice(0, 18) : undefined,
    });

    if (!result.success) {
      return NextResponse.json(result, { status: 400 });
    }

    return NextResponse.json(result, { status: 200 });
  } catch (error: any) {
    console.error("Error in POST /api/admin/timetable/publish-pdf:", error);
    return NextResponse.json(
      { success: false, error: "Failed to publish university PDF timetables." },
      { status: 500 }
    );
  }
}

/**
 * PUT /api/admin/timetable/publish-pdf
 * Rolls back an entire traceable University-Wide PDF import batch to its prior active versions.
 */
export async function PUT(req: NextRequest) {
  try {
    const authResult = await requireAuth(req);
    if (authResult instanceof NextResponse) {
      return authResult;
    }

    const { user } = authResult;
    if (user.role !== "admin") {
      return NextResponse.json(
        { success: false, error: "Access Denied: Administrator privileges required." },
        { status: 403 }
      );
    }

    const body = await req.json();
    if (body?.action === "rollback" && body?.batchId) {
      const result = await serverRollbackPdfImportBatch(user, String(body.batchId));
      return NextResponse.json(result, { status: result.success ? 200 : 400 });
    }

    return NextResponse.json(
      { success: false, error: "Invalid action or missing batchId." },
      { status: 400 }
    );
  } catch (error: any) {
    console.error("Error in PUT /api/admin/timetable/publish-pdf:", error);
    return NextResponse.json(
      { success: false, error: "Failed to rollback PDF import batch." },
      { status: 500 }
    );
  }
}
