import { NextRequest, NextResponse } from "next/server";
import { requireAuth } from "@/lib/serverAuthGuard";
import {
  MAX_DIRECT_MULTIPART_PDF_BYTES,
  TIMETABLE_IMPORT_BUCKET,
  formatPdfLimitLabel,
  getMaxTimetablePdfBytes,
  isValidPdfFileMetadata,
} from "@/lib/pdfUploadConfig";
import {
  assertAuthorizedStoragePathForUser,
  createPdfUploadTicket,
  generateTimetablePdfStoragePath,
  getTimetablePdfStorageBackend,
  verifyPdfUploadTicket,
} from "@/lib/pdfStorageServer";

const STALE_TEMP_OBJECT_MAX_AGE_MS = 2 * 60 * 60 * 1000;

async function requireVerifiedAdmin(req: NextRequest) {
  const authResult = await requireAuth(req);
  if (authResult instanceof NextResponse) {
    return authResult;
  }
  if (authResult.user.role !== "admin") {
    return NextResponse.json(
      { success: false, error: "Access Denied: Administrator privileges required." },
      { status: 403 }
    );
  }
  return authResult.user;
}

/**
 * GET /api/admin/timetable/upload-pdf/init
 * Returns the active upload size limit and whether direct signed storage upload is enabled.
 */
export async function GET(req: NextRequest) {
  const adminOrRes = await requireVerifiedAdmin(req);
  if (adminOrRes instanceof NextResponse) return adminOrRes;

  const storage = await getTimetablePdfStorageBackend();
  const maxStorageBytes = getMaxTimetablePdfBytes();

  return NextResponse.json({
    success: true,
    directStorageEnabled: Boolean(storage),
    maxStorageBytes,
    maxDirectBytes: MAX_DIRECT_MULTIPART_PDF_BYTES,
    limitLabel: formatPdfLimitLabel(
      storage ? maxStorageBytes : MAX_DIRECT_MULTIPART_PDF_BYTES
    ),
  });
}

/**
 * POST /api/admin/timetable/upload-pdf/init
 * Authorizes an administrator to upload a university timetable PDF directly to
 * Supabase private Storage via a single-use signed upload URL, bypassing the 4.5 MB
 * Next.js / Vercel serverless request-body limit cleanly.
 */
export async function POST(req: NextRequest) {
  try {
    const adminOrRes = await requireVerifiedAdmin(req);
    if (adminOrRes instanceof NextResponse) return adminOrRes;
    const adminUser = adminOrRes;

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json(
        { success: false, error: "Invalid JSON upload initialization request." },
        { status: 400 }
      );
    }

    const fileName = typeof body.fileName === "string" ? body.fileName.trim() : "";
    const contentType =
      typeof body.contentType === "string" ? body.contentType.trim() : "";
    const fileSizeBytes = Number(body.fileSizeBytes);

    if (!fileName || !isValidPdfFileMetadata(fileName, contentType)) {
      return NextResponse.json(
        {
          success: false,
          error: "Invalid file type or MIME header. Please select a valid .pdf document.",
        },
        { status: 400 }
      );
    }

    if (!Number.isFinite(fileSizeBytes) || fileSizeBytes <= 0) {
      return NextResponse.json(
        { success: false, error: "The selected PDF file is empty or unreadable." },
        { status: 400 }
      );
    }

    const maxStorageBytes = getMaxTimetablePdfBytes();
    if (fileSizeBytes > maxStorageBytes) {
      return NextResponse.json(
        {
          success: false,
          error: `Selected PDF exceeds the ${formatPdfLimitLabel(maxStorageBytes)} upload limit.`,
        },
        { status: 413 }
      );
    }

    const storage = await getTimetablePdfStorageBackend();
    if (!storage) {
      if (process.env.NODE_ENV === "production") {
        return NextResponse.json(
          {
            success: false,
            error:
              "Direct PDF storage is unavailable: Supabase Storage credentials are not configured in production.",
          },
          { status: 503 }
        );
      }

      if (fileSizeBytes > MAX_DIRECT_MULTIPART_PDF_BYTES) {
        return NextResponse.json(
          {
            success: false,
            error: `Selected PDF exceeds the ${formatPdfLimitLabel(
              MAX_DIRECT_MULTIPART_PDF_BYTES
            )} local fallback limit because Supabase Storage is not configured.`,
          },
          { status: 413 }
        );
      }

      return NextResponse.json({
        success: true,
        mode: "direct-multipart",
        maxStorageBytes,
        maxDirectBytes: MAX_DIRECT_MULTIPART_PDF_BYTES,
        limitLabel: formatPdfLimitLabel(MAX_DIRECT_MULTIPART_PDF_BYTES),
      });
    }

    await storage.ensurePrivateBucket(maxStorageBytes);
    // Best-effort sweep of expired abandoned temp uploads (> 2 hours old)
    await storage.cleanupStaleTempObjects(STALE_TEMP_OBJECT_MAX_AGE_MS).catch(() => 0);

    const storagePath = generateTimetablePdfStoragePath(adminUser.id);
    const signed = await storage.createSignedUploadUrl(storagePath);
    const uploadTicket = createPdfUploadTicket({
      storagePath,
      userId: adminUser.id,
      fileName,
      expectedSizeBytes: fileSizeBytes,
    });

    return NextResponse.json({
      success: true,
      mode: "signed-storage",
      bucket: TIMETABLE_IMPORT_BUCKET,
      path: signed.path || storagePath,
      signedUrl: signed.signedUrl,
      token: signed.token,
      uploadTicket,
      maxStorageBytes,
      maxDirectBytes: MAX_DIRECT_MULTIPART_PDF_BYTES,
      limitLabel: formatPdfLimitLabel(maxStorageBytes),
    });
  } catch (error: any) {
    console.error("Error in POST /api/admin/timetable/upload-pdf/init:", error);
    return NextResponse.json(
      {
        success: false,
        error: error?.message || "Failed to initialize direct PDF upload session.",
      },
      { status: 500 }
    );
  }
}

/**
 * DELETE /api/admin/timetable/upload-pdf/init
 * Immediately removes a cancelled or failed temporary PDF object belonging to the initiating admin.
 */
export async function DELETE(req: NextRequest) {
  try {
    const adminOrRes = await requireVerifiedAdmin(req);
    if (adminOrRes instanceof NextResponse) return adminOrRes;
    const adminUser = adminOrRes;

    const body = await req.json().catch(() => null);
    const storagePath =
      typeof body?.storagePath === "string"
        ? body.storagePath.trim()
        : (req.nextUrl.searchParams.get("path") || "").trim();
    const uploadTicket =
      typeof body?.uploadTicket === "string"
        ? body.uploadTicket.trim()
        : (req.nextUrl.searchParams.get("ticket") || "").trim();

    if (!storagePath || !assertAuthorizedStoragePathForUser(storagePath, adminUser.id)) {
      return NextResponse.json(
        { success: false, error: "Forbidden or invalid temporary PDF storage path." },
        { status: 403 }
      );
    }

    const ticketCheck = verifyPdfUploadTicket(uploadTicket, {
      storagePath,
      userId: adminUser.id,
    });
    if (!ticketCheck.valid) {
      return NextResponse.json(
        { success: false, error: ticketCheck.reason || "Invalid cleanup authorization ticket." },
        { status: 403 }
      );
    }

    const storage = await getTimetablePdfStorageBackend();
    if (storage) {
      await storage.removeObjects([storagePath]);
    }

    return NextResponse.json({ success: true, removed: storagePath });
  } catch (error: any) {
    console.error("Error in DELETE /api/admin/timetable/upload-pdf/init:", error);
    return NextResponse.json(
      { success: false, error: "Failed to remove temporary PDF upload." },
      { status: 500 }
    );
  }
}
