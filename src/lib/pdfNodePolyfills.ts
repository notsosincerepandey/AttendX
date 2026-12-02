/**
 * Ensures W3C Geometry Interfaces (`DOMMatrix`, `DOMPoint`, `DOMRect`) exist in
 * Node.js / serverless runtimes before `pdfjs-dist/legacy/build/pdf.mjs` loads.
 *
 * `pdfjs-dist@5.x/legacy/build/pdf.mjs` evaluates `new DOMMatrix()` at top-level
 * module initialization and attempts to dynamically `require("@napi-rs/canvas")` via
 * `createRequire`, which Next.js/Vercel Output File Tracing omits from externalized
 * server bundles. Loading the pure-JS W3C geometry implementation from
 * `@napi-rs/canvas/geometry` guarantees exact matrix/coordinate fidelity without
 * relying on optional tracing or OS-specific native `.node` binaries.
 */
export async function ensureNodePdfGeometryGlobals(): Promise<void> {
  if (typeof globalThis.DOMMatrix !== "undefined") {
    return;
  }

  const mod: any = await import("@napi-rs/canvas/geometry");
  const geometry = mod?.default || mod;

  if (typeof globalThis.DOMMatrix === "undefined" && geometry?.DOMMatrix) {
    globalThis.DOMMatrix = geometry.DOMMatrix;
  }
  if (typeof globalThis.DOMPoint === "undefined" && geometry?.DOMPoint) {
    globalThis.DOMPoint = geometry.DOMPoint;
  }
  if (typeof globalThis.DOMRect === "undefined" && geometry?.DOMRect) {
    globalThis.DOMRect = geometry.DOMRect;
  }
}
