/**
 * Shared client & server upload limits and lightweight PDF validation helpers
 * for the University-Wide PDF Timetable Import pipeline.
 */

export const TIMETABLE_IMPORT_BUCKET = "timetable-imports";
export const MAX_DIRECT_MULTIPART_PDF_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_STORAGE_PDF_MB = 50;

export function getMaxTimetablePdfMb(): number {
  const raw = Number(process.env.NEXT_PUBLIC_MAX_TIMETABLE_PDF_MB);
  if (Number.isFinite(raw) && raw >= 5 && raw <= 250) {
    return Math.floor(raw);
  }
  return DEFAULT_MAX_STORAGE_PDF_MB;
}

export function getMaxTimetablePdfBytes(): number {
  return getMaxTimetablePdfMb() * 1024 * 1024;
}

export function formatPdfLimitLabel(bytes: number = getMaxTimetablePdfBytes()): string {
  const mb = bytes / (1024 * 1024);
  return Number.isInteger(mb) ? `${mb} MB` : `${mb.toFixed(1)} MB`;
}

export function isValidPdfFileMetadata(fileName: string, mimeType?: string | null): boolean {
  const lowerName = (fileName || "").trim().toLowerCase();
  const mime = (mimeType || "").trim().toLowerCase();
  return lowerName.endsWith(".pdf") && (mime === "" || mime === "application/pdf");
}

export function hasPdfMagicHeaderBytes(bytes: Uint8Array): boolean {
  if (!bytes || bytes.length < 5) return false;
  // Exact ASCII "%PDF-" at byte offset 0
  return (
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  );
}
