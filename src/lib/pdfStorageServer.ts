import crypto from "crypto";
import {
  TIMETABLE_IMPORT_BUCKET,
  getMaxTimetablePdfBytes,
} from "@/lib/pdfUploadConfig";

export interface TimetablePdfStorageBackend {
  ensurePrivateBucket(maxBytes: number): Promise<void>;
  createSignedUploadUrl(
    objectPath: string
  ): Promise<{ signedUrl: string; token: string; path: string }>;
  downloadPdfBuffer(objectPath: string): Promise<Buffer>;
  removeObjects(paths: string[]): Promise<void>;
  cleanupStaleTempObjects(maxAgeMs: number): Promise<number>;
}

const STORAGE_PATH_REGEX = /^imports\/([a-zA-Z0-9_-]+)\/(\d{13})-([0-9a-f-]{36})\.pdf$/;
const TICKET_TTL_MS = 2 * 60 * 60 * 1000; // Matches Supabase signed upload URL 2-hour TTL

let testStorageOverride: TimetablePdfStorageBackend | null = null;

/**
 * Allows automated tests in non-production environments to supply an isolated
 * storage backend without hitting remote Supabase Storage. Never active in prod.
 */
export function setTestPdfStorageBackendForTesting(
  backend: TimetablePdfStorageBackend | null
): void {
  if (process.env.NODE_ENV === "production") {
    throw new Error("Test storage override is forbidden in production.");
  }
  testStorageOverride = backend;
}

function getTicketSigningSecret(): string {
  const secret =
    process.env.CRON_SECRET ||
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.VAPID_PRIVATE_KEY;

  if (!secret) {
    if (process.env.NODE_ENV === "production") {
      throw new Error(
        "[Security Error] Signing secret is required in production (CRON_SECRET or SUPABASE_SERVICE_ROLE_KEY)."
      );
    }
    return "attendx-dev-local-pdf-ticket-secret";
  }
  return secret;
}

export function sanitizePathSegment(value: string): string {
  const clean = (value || "").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80);
  return clean || "admin";
}

export function generateTimetablePdfStoragePath(userId: string): string {
  const safeUserFolder = sanitizePathSegment(userId);
  return `imports/${safeUserFolder}/${Date.now()}-${crypto.randomUUID()}.pdf`;
}

export function assertAuthorizedStoragePathForUser(
  storagePath: string,
  userId: string
): boolean {
  if (!storagePath || typeof storagePath !== "string") return false;
  if (
    storagePath.includes("..") ||
    storagePath.includes("\\") ||
    storagePath.includes("?") ||
    storagePath.startsWith("/")
  ) {
    return false;
  }
  const m = storagePath.match(STORAGE_PATH_REGEX);
  if (!m) return false;
  return m[1] === sanitizePathSegment(userId);
}

export interface PdfUploadTicketPayload {
  storagePath: string;
  userId: string;
  fileName: string;
  expectedSizeBytes: number;
  expiresAt: number;
}

export function createPdfUploadTicket(params: {
  storagePath: string;
  userId: string;
  fileName: string;
  expectedSizeBytes: number;
}): string {
  const payload: PdfUploadTicketPayload = {
    storagePath: params.storagePath,
    userId: params.userId,
    fileName: params.fileName.slice(0, 180),
    expectedSizeBytes: params.expectedSizeBytes,
    expiresAt: Date.now() + TICKET_TTL_MS,
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto
    .createHmac("sha256", getTicketSigningSecret())
    .update(encoded)
    .digest("hex");
  return `${encoded}.${sig}`;
}

export function verifyPdfUploadTicket(
  ticket: string,
  expected: { storagePath: string; userId: string }
): { valid: boolean; payload?: PdfUploadTicketPayload; reason?: string } {
  if (!ticket || typeof ticket !== "string" || !ticket.includes(".")) {
    return { valid: false, reason: "Missing or malformed upload authorization ticket." };
  }
  const [encoded, sig] = ticket.split(".", 2);
  if (!encoded || !sig) {
    return { valid: false, reason: "Invalid upload authorization ticket format." };
  }

  const expectedSig = crypto
    .createHmac("sha256", getTicketSigningSecret())
    .update(encoded)
    .digest("hex");

  const sigBuf = Buffer.from(sig, "utf8");
  const expBuf = Buffer.from(expectedSig, "utf8");
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return { valid: false, reason: "Upload authorization ticket signature mismatch." };
  }

  try {
    const parsed = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf8")
    ) as PdfUploadTicketPayload;

    if (!parsed || typeof parsed !== "object") {
      return { valid: false, reason: "Corrupted upload ticket payload." };
    }
    if (Date.now() > Number(parsed.expiresAt || 0)) {
      return { valid: false, reason: "Upload session expired. Please retry the PDF upload." };
    }
    if (parsed.storagePath !== expected.storagePath || parsed.userId !== expected.userId) {
      return {
        valid: false,
        reason: "Upload ticket does not match the authorized administrator or storage object.",
      };
    }
    return { valid: true, payload: parsed };
  } catch {
    return { valid: false, reason: "Unable to parse upload authorization ticket." };
  }
}

export async function getTimetablePdfStorageBackend(): Promise<TimetablePdfStorageBackend | null> {
  if (process.env.NODE_ENV !== "production" && testStorageOverride) {
    return testStorageOverride;
  }

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceKey) {
    return null;
  }

  const { createClient } = await import("@supabase/supabase-js");
  const supabase = createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const bucketOptions = {
    public: false,
    allowedMimeTypes: ["application/pdf"],
    fileSizeLimit: getMaxTimetablePdfBytes(),
  };

  return {
    async ensurePrivateBucket(maxBytes: number) {
      const targetOpts = { ...bucketOptions, fileSizeLimit: maxBytes };
      const { data: existing, error: getErr } = await supabase.storage.getBucket(
        TIMETABLE_IMPORT_BUCKET
      );
      if (existing) {
        if (
          existing.public !== false ||
          existing.file_size_limit !== maxBytes ||
          !Array.isArray(existing.allowed_mime_types) ||
          !existing.allowed_mime_types.includes("application/pdf")
        ) {
          const { error: updErr } = await supabase.storage.updateBucket(
            TIMETABLE_IMPORT_BUCKET,
            targetOpts
          );
          if (updErr) {
            throw new Error(`Failed to harden storage bucket settings: ${updErr.message}`);
          }
        }
        return;
      }

      if (getErr && !/not found|does not exist/i.test(getErr.message || "")) {
        throw new Error(`Unable to inspect storage bucket: ${getErr.message}`);
      }

      const { error: createErr } = await supabase.storage.createBucket(
        TIMETABLE_IMPORT_BUCKET,
        targetOpts
      );
      if (createErr && !/already exists|duplicate/i.test(createErr.message || "")) {
        throw new Error(`Failed to initialize private PDF storage bucket: ${createErr.message}`);
      }
    },

    async createSignedUploadUrl(objectPath: string) {
      const { data, error } = await supabase.storage
        .from(TIMETABLE_IMPORT_BUCKET)
        .createSignedUploadUrl(objectPath, { upsert: false });

      if (error || !data?.signedUrl || !data?.token) {
        throw new Error(error?.message || "Failed to generate signed storage upload URL.");
      }

      const resolvedUrl = data.signedUrl.startsWith("http")
        ? data.signedUrl
        : `${url.replace(/\/+$/, "")}${data.signedUrl.startsWith("/") ? "" : "/"}${data.signedUrl}`;

      return {
        signedUrl: resolvedUrl,
        token: data.token,
        path: data.path || objectPath,
      };
    },

    async downloadPdfBuffer(objectPath: string) {
      const { data, error } = await supabase.storage
        .from(TIMETABLE_IMPORT_BUCKET)
        .download(objectPath);

      if (error || !data) {
        throw new Error(error?.message || "Uploaded PDF could not be retrieved from private storage.");
      }

      const arrayBuffer = await data.arrayBuffer();
      return Buffer.from(arrayBuffer);
    },

    async removeObjects(paths: string[]) {
      const clean = paths.filter((p) => typeof p === "string" && p.length > 0);
      if (clean.length === 0) return;
      await supabase.storage.from(TIMETABLE_IMPORT_BUCKET).remove(clean);
    },

    async cleanupStaleTempObjects(maxAgeMs: number) {
      let deletedCount = 0;
      const cutoff = Date.now() - maxAgeMs;
      const { data: folders } = await supabase.storage
        .from(TIMETABLE_IMPORT_BUCKET)
        .list("imports", { limit: 100 });

      if (!folders || folders.length === 0) return 0;

      const stalePaths: string[] = [];
      for (const folder of folders) {
        if (!folder.name || folder.id) {
          // Top-level object directly under imports/
          const m = (folder.name || "").match(/^(\d{13})-/);
          if (m && Number(m[1]) < cutoff) {
            stalePaths.push(`imports/${folder.name}`);
          }
          continue;
        }
        const { data: files } = await supabase.storage
          .from(TIMETABLE_IMPORT_BUCKET)
          .list(`imports/${folder.name}`, { limit: 100 });
        for (const f of files || []) {
          const m = (f.name || "").match(/^(\d{13})-/);
          if (m && Number(m[1]) < cutoff) {
            stalePaths.push(`imports/${folder.name}/${f.name}`);
          }
        }
      }

      if (stalePaths.length > 0) {
        const { error } = await supabase.storage
          .from(TIMETABLE_IMPORT_BUCKET)
          .remove(stalePaths);
        if (!error) deletedCount = stalePaths.length;
      }
      return deletedCount;
    },
  };
}
