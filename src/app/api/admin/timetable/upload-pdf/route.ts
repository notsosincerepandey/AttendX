import { NextRequest, NextResponse } from "next/server";
import { requireAuth } from "@/lib/serverAuthGuard";
import { serverGetTimetables } from "@/lib/serverAdmin";
import { extractUniversityPdfTimetables } from "@/lib/universityPdfTimetableParser";

// Bounded to 4 MB so uploads remain safely within Vercel's 4.5 MB serverless request payload limit
const MAX_PDF_BYTES = 4 * 1024 * 1024;
const MAX_MULTIPART_BYTES = MAX_PDF_BYTES + 256 * 1024;

/**
 * POST /api/admin/timetable/upload-pdf
 * Accepts a multi-page university-wide timetable PDF, enforces strict pre-parse payload bounds,
 * validates %PDF- signature strictly at byte offset 0, extracts scopes/slots/legends/conflicts,
 * and supports live NDJSON progress streaming. Strictly restricted to verified Administrators.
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

    // Reject oversized request bodies before buffering multipart payload into memory
    const rawContentLength = req.headers.get("content-length");
    if (rawContentLength !== null) {
      const contentLength = Number(rawContentLength);
      if (Number.isFinite(contentLength) && contentLength > MAX_MULTIPART_BYTES) {
        return NextResponse.json(
          {
            success: false,
            error: "PDF payload exceeds the 4 MB serverless upload limit.",
          },
          { status: 413 }
        );
      }
    }

    const contentTypeHeader = (req.headers.get("content-type") || "").toLowerCase();
    if (!contentTypeHeader.includes("multipart/form-data")) {
      return NextResponse.json(
        { success: false, error: "Invalid request encoding. Multipart form-data required." },
        { status: 400 }
      );
    }

    const formData = await req.formData();
    const file = formData.get("file");
    const defaultSession =
      typeof formData.get("session") === "string"
        ? String(formData.get("session")).trim().slice(0, 50)
        : undefined;
    const wantsStream =
      req.nextUrl.searchParams.get("stream") === "true" ||
      (req.headers.get("accept") || "").includes("application/x-ndjson");

    if (!(file instanceof File)) {
      return NextResponse.json(
        { success: false, error: "No PDF timetable file provided." },
        { status: 400 }
      );
    }

    const lowerName = file.name.toLowerCase();
    const mime = (file.type || "").toLowerCase();
    const isPdfName = lowerName.endsWith(".pdf");
    const isAllowedMime = mime === "" || mime === "application/pdf";

    if (!isPdfName || !isAllowedMime) {
      return NextResponse.json(
        {
          success: false,
          error: "Invalid file type or MIME header. Please upload a valid .pdf document.",
        },
        { status: 400 }
      );
    }

    if (file.size === 0 || file.size > MAX_PDF_BYTES) {
      return NextResponse.json(
        {
          success: false,
          error:
            file.size === 0
              ? "The uploaded PDF file is empty."
              : "PDF file exceeds the 4 MB upload limit.",
        },
        { status: file.size > MAX_PDF_BYTES ? 413 : 400 }
      );
    }

    // Stream/read exact bytes and inspect actual byte length + offset-0 header signature before parsing
    const arrayBuffer = await file.arrayBuffer();
    if (arrayBuffer.byteLength === 0 || arrayBuffer.byteLength > MAX_PDF_BYTES) {
      return NextResponse.json(
        {
          success: false,
          error:
            arrayBuffer.byteLength === 0
              ? "The uploaded PDF file is empty."
              : "PDF payload exceeds the 4 MB upload limit.",
        },
        { status: arrayBuffer.byteLength > MAX_PDF_BYTES ? 413 : 400 }
      );
    }

    const buffer = Buffer.from(arrayBuffer);

    // Strictly verify PDF magic bytes at offset 0 (not anywhere in the first 1 KB)
    if (buffer.length < 5 || buffer.subarray(0, 5).toString("ascii") !== "%PDF-") {
      return NextResponse.json(
        {
          success: false,
          error: "Invalid PDF signature. File must begin with %PDF- at byte offset 0.",
        },
        { status: 400 }
      );
    }

    const existingResult = await serverGetTimetables(user, { status: "active" });
    const existingVersions = existingResult.success ? existingResult.timetables : [];

    if (!wantsStream) {
      const preview = await extractUniversityPdfTimetables(buffer, {
        fileName: file.name.slice(0, 180),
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
    const safeFileName = file.name.slice(0, 180);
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
  } catch (error: any) {
    console.error("Error in POST /api/admin/timetable/upload-pdf:", error);
    return NextResponse.json(
      { success: false, error: "Failed to process university timetable PDF." },
      { status: 500 }
    );
  }
}
