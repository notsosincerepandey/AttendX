import { NextRequest, NextResponse } from "next/server";
import { requireAuth } from "@/lib/serverAuthGuard";
import { serverGetTimetables } from "@/lib/serverAdmin";
import { extractUniversityPdfTimetables } from "@/lib/universityPdfTimetableParser";
import {
  MAX_DIRECT_MULTIPART_PDF_BYTES,
  formatPdfLimitLabel,
  getMaxTimetablePdfBytes,
  hasPdfMagicHeaderBytes,
  isValidPdfFileMetadata,
} from "@/lib/pdfUploadConfig";
import {
  assertAuthorizedStoragePathForUser,
  getTimetablePdfStorageBackend,
  verifyPdfUploadTicket,
} from "@/lib/pdfStorageServer";
import { UserAccount } from "@/types";

const MAX_MULTIPART_BYTES = MAX_DIRECT_MULTIPART_PDF_BYTES + 256 * 1024;

async function runExtractionResponse(params: {
  buffer: Buffer;
  fileName: string;
  defaultSession?: string;
  wantsStream: boolean;
  adminUser: UserAccount;
}) {
  const { buffer, fileName, defaultSession, wantsStream, adminUser } = params;
  const safeFileName = (fileName || "university-timetable.pdf").slice(0, 180);
  const existingResult = await serverGetTimetables(adminUser, { status: "active" });
  const existingVersions = existingResult.success ? existingResult.timetables : [];

  if (!wantsStream) {
    const preview = await extractUniversityPdfTimetables(buffer, {
      fileName: safeFileName,
      fileSizeBytes: buffer.length,
      defaultSession,
      existingVersions,
    });

    return NextResponse.json({
      success: true,
      preview,
    });
  }

  const encoder = new TextEncoder();
  const actualSize = buffer.length;
  const stream = new ReadableStream({
    async start(controller) {
      const sendLine = (payload: unknown) => {
        controller.enqueue(encoder.encode(JSON.stringify(payload) + "\n"));
      };

      try {
        const preview = await extractUniversityPdfTimetables(buffer, {
          fileName: safeFileName,
          fileSizeBytes: actualSize,
          defaultSession,
          existingVersions,
          onProgress: (progress) => {
            sendLine({ type: "progress", progress });
          },
        });
        sendLine({ type: "complete", success: true, preview });
      } catch (err: any) {
        sendLine({
          type: "error",
          success: false,
          error: err?.message || "Failed to parse university timetable PDF.",
        });
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

/**
 * POST /api/admin/timetable/upload-pdf
 *
 * Dual-mode university PDF extractor strictly restricted to verified Administrators:
 * 1. `application/json` (Primary production flow): receives a tiny signed Storage reference
 *    (`storagePath` + HMAC `uploadTicket`), downloads the PDF securely from private Supabase
 *    Storage via `service_role`, deletes the temporary object immediately after reading,
 *    validates size & offset-0 `%PDF-` signature, and streams extraction progress.
 * 2. `multipart/form-data` (Local offline fallback / <= 4 MB direct uploads): accepts small
 *    PDF uploads directly with strict pre-parse payload bounds and offset-0 `%PDF-` validation.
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

    const wantsStream =
      req.nextUrl.searchParams.get("stream") === "true" ||
      (req.headers.get("accept") || "").includes("application/x-ndjson");
    const contentTypeHeader = (req.headers.get("content-type") || "").toLowerCase();

    // -------------------------------------------------------------------------
    // Mode 1: Signed Supabase Storage Direct-Upload Processing (No 4 MB Limit)
    // -------------------------------------------------------------------------
    if (contentTypeHeader.includes("application/json")) {
      const body = await req.json().catch(() => null);
      if (!body || typeof body !== "object") {
        return NextResponse.json(
          { success: false, error: "Invalid JSON processing request." },
          { status: 400 }
        );
      }

      const storagePath =
        typeof body.storagePath === "string" ? body.storagePath.trim() : "";
      const uploadTicket =
        typeof body.uploadTicket === "string" ? body.uploadTicket.trim() : "";
      const requestedFileName =
        typeof body.fileName === "string"
          ? body.fileName.trim()
          : "university-timetable.pdf";
      const defaultSession =
        typeof body.session === "string"
          ? body.session.trim().slice(0, 50)
          : undefined;

      if (!storagePath || !assertAuthorizedStoragePathForUser(storagePath, user.id)) {
        return NextResponse.json(
          {
            success: false,
            error: "Forbidden or invalid storage reference for uploaded PDF.",
          },
          { status: 403 }
        );
      }

      const ticketCheck = verifyPdfUploadTicket(uploadTicket, {
        storagePath,
        userId: user.id,
      });
      if (!ticketCheck.valid || !ticketCheck.payload) {
        return NextResponse.json(
          {
            success: false,
            error:
              ticketCheck.reason ||
              "Upload authorization expired or invalid. Please retry uploading the PDF.",
          },
          { status: 403 }
        );
      }

      const storage = await getTimetablePdfStorageBackend();
      if (!storage) {
        return NextResponse.json(
          {
            success: false,
            error: "Storage service unavailable: Supabase Storage is not configured.",
          },
          { status: 503 }
        );
      }

      const maxStorageBytes = getMaxTimetablePdfBytes();
      let buffer: Buffer;

      try {
        buffer = await storage.downloadPdfBuffer(storagePath);
      } catch (downloadErr: any) {
        return NextResponse.json(
          {
            success: false,
            error:
              downloadErr?.message ||
              "Uploaded PDF file was not found in private storage. Please retry upload.",
          },
          { status: 404 }
        );
      } finally {
        // Delete temporary PDF right after retrieval (even on downstream validation/parse failure)
        await storage.removeObjects([storagePath]).catch(() => undefined);
      }

      if (buffer.length === 0 || buffer.length > maxStorageBytes) {
        return NextResponse.json(
          {
            success: false,
            error:
              buffer.length === 0
                ? "The uploaded PDF file is empty."
                : `Uploaded PDF exceeds the ${formatPdfLimitLabel(maxStorageBytes)} limit.`,
          },
          { status: buffer.length > maxStorageBytes ? 413 : 400 }
        );
      }

      if (!hasPdfMagicHeaderBytes(buffer)) {
        return NextResponse.json(
          {
            success: false,
            error:
              "Invalid PDF signature. File must begin with %PDF- at byte offset 0.",
          },
          { status: 400 }
        );
      }

      return await runExtractionResponse({
        buffer,
        fileName: ticketCheck.payload.fileName || requestedFileName,
        defaultSession,
        wantsStream,
        adminUser: user,
      });
    }

    // -------------------------------------------------------------------------
    // Mode 2: Bounded Direct Multipart Fallback (<= 4 MB Serverless Cap)
    // -------------------------------------------------------------------------
    const rawContentLength = req.headers.get("content-length");
    if (rawContentLength !== null) {
      const contentLength = Number(rawContentLength);
      if (Number.isFinite(contentLength) && contentLength > MAX_MULTIPART_BYTES) {
        return NextResponse.json(
          {
            success: false,
            error:
              "Direct serverless upload exceeds the 4 MB limit. Use direct signed storage upload for larger PDFs.",
          },
          { status: 413 }
        );
      }
    }

    if (!contentTypeHeader.includes("multipart/form-data")) {
      return NextResponse.json(
        {
          success: false,
          error:
            "Invalid request encoding. Expected application/json storage reference or multipart/form-data.",
        },
        { status: 400 }
      );
    }

    const formData = await req.formData();
    const file = formData.get("file");
    const defaultSession =
      typeof formData.get("session") === "string"
        ? String(formData.get("session")).trim().slice(0, 50)
        : undefined;

    if (!(file instanceof File)) {
      return NextResponse.json(
        { success: false, error: "No PDF timetable file provided." },
        { status: 400 }
      );
    }

    if (!isValidPdfFileMetadata(file.name, file.type)) {
      return NextResponse.json(
        {
          success: false,
          error:
            "Invalid file type or MIME header. Please upload a valid .pdf document.",
        },
        { status: 400 }
      );
    }

    if (file.size === 0 || file.size > MAX_DIRECT_MULTIPART_PDF_BYTES) {
      return NextResponse.json(
        {
          success: false,
          error:
            file.size === 0
              ? "The uploaded PDF file is empty."
              : "Direct PDF file exceeds the 4 MB serverless limit.",
        },
        { status: file.size > MAX_DIRECT_MULTIPART_PDF_BYTES ? 413 : 400 }
      );
    }

    const arrayBuffer = await file.arrayBuffer();
    if (
      arrayBuffer.byteLength === 0 ||
      arrayBuffer.byteLength > MAX_DIRECT_MULTIPART_PDF_BYTES
    ) {
      return NextResponse.json(
        {
          success: false,
          error:
            arrayBuffer.byteLength === 0
              ? "The uploaded PDF file is empty."
              : "Direct PDF payload exceeds the 4 MB serverless limit.",
        },
        {
          status:
            arrayBuffer.byteLength > MAX_DIRECT_MULTIPART_PDF_BYTES ? 413 : 400,
        }
      );
    }

    const buffer = Buffer.from(arrayBuffer);
    if (!hasPdfMagicHeaderBytes(buffer)) {
      return NextResponse.json(
        {
          success: false,
          error:
            "Invalid PDF signature. File must begin with %PDF- at byte offset 0.",
        },
        { status: 400 }
      );
    }

    return await runExtractionResponse({
      buffer,
      fileName: file.name,
      defaultSession,
      wantsStream,
      adminUser: user,
    });
  } catch (error: any) {
    console.error("Error in POST /api/admin/timetable/upload-pdf:", error);
    return NextResponse.json(
      { success: false, error: "Failed to process university timetable PDF." },
      { status: 500 }
    );
  }
}
