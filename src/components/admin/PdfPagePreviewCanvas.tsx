"use client";

import React, { useEffect, useRef, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  ZoomIn,
  ZoomOut,
  FileSearch,
  AlertTriangle,
  CheckCircle2,
} from "lucide-react";
import { NormalizedBoundingBox, PdfPageExtractionStatus } from "@/types";

interface PdfPagePreviewCanvasProps {
  file: File | null;
  pageNumber: number;
  totalPages: number;
  highlightBox?: NormalizedBoundingBox | null;
  highlightLabel?: string;
  pageStatus?: PdfPageExtractionStatus;
  onPageChange?: (page: number) => void;
}

export default function PdfPagePreviewCanvas({
  file,
  pageNumber,
  totalPages,
  highlightBox,
  highlightLabel,
  pageStatus,
  onPageChange,
}: PdfPagePreviewCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const renderTaskRef = useRef<any>(null);
  const pdfDocRef = useRef<any>(null);
  const loadedFileRef = useRef<File | null>(null);

  const [scale, setScale] = useState<number>(1.15);
  const [rendering, setRendering] = useState(false);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [canvasSize, setCanvasSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });

  useEffect(() => {
    let cancelled = false;

    async function renderPdfPage() {
      if (!file || !canvasRef.current) return;
      setRendering(true);
      setRenderError(null);

      try {
        const pdfjs: any = await import("pdfjs-dist/legacy/build/pdf.mjs");
        if (pdfjs.GlobalWorkerOptions) {
          pdfjs.GlobalWorkerOptions.workerSrc = "/pdf.worker.min.mjs";
        }

        if (loadedFileRef.current !== file || !pdfDocRef.current) {
          if (pdfDocRef.current?.destroy) {
            await pdfDocRef.current.destroy().catch(() => undefined);
          }
          const buf = await file.arrayBuffer();
          const loadingTask = pdfjs.getDocument({ data: new Uint8Array(buf) });
          pdfDocRef.current = await loadingTask.promise;
          loadedFileRef.current = file;
        }

        if (cancelled || !pdfDocRef.current) return;

        const clampedPage = Math.max(1, Math.min(pageNumber, pdfDocRef.current.numPages || 1));
        const page = await pdfDocRef.current.getPage(clampedPage);
        if (cancelled) return;

        const viewport = page.getViewport({ scale });
        const canvas = canvasRef.current;
        if (!canvas) return;
        const context = canvas.getContext("2d");
        if (!context) return;

        const outputScale = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
        canvas.width = Math.floor(viewport.width * outputScale);
        canvas.height = Math.floor(viewport.height * outputScale);
        canvas.style.width = `${Math.floor(viewport.width)}px`;
        canvas.style.height = `${Math.floor(viewport.height)}px`;

        setCanvasSize({
          width: Math.floor(viewport.width),
          height: Math.floor(viewport.height),
        });

        context.setTransform(outputScale, 0, 0, outputScale, 0, 0);

        if (renderTaskRef.current?.cancel) {
          renderTaskRef.current.cancel();
        }

        const task = page.render({
          canvasContext: context,
          viewport,
        });
        renderTaskRef.current = task;
        await task.promise;
      } catch (err: any) {
        if (err?.name !== "RenderingCancelledException" && !cancelled) {
          setRenderError(err?.message || "Unable to render original PDF page.");
        }
      } finally {
        if (!cancelled) {
          setRendering(false);
        }
      }
    }

    renderPdfPage();

    return () => {
      cancelled = true;
      if (renderTaskRef.current?.cancel) {
        renderTaskRef.current.cancel();
      }
    };
  }, [file, pageNumber, scale]);

  useEffect(() => {
    return () => {
      if (pdfDocRef.current?.destroy) {
        pdfDocRef.current.destroy().catch(() => undefined);
        pdfDocRef.current = null;
      }
    };
  }, []);

  if (!file) {
    return (
      <div className="rounded-2xl border border-dashed border-zinc-200 dark:border-zinc-800 p-8 text-center text-xs text-zinc-500">
        Upload a PDF file to inspect original timetable pages side-by-side.
      </div>
    );
  }

  return (
    <div className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50 dark:bg-zinc-950/60 overflow-hidden flex flex-col">
      {/* Toolbar */}
      <div className="px-3 py-2.5 bg-white dark:bg-zinc-900 border-b border-zinc-200 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <FileSearch className="w-4 h-4 text-indigo-500" />
          <span className="text-xs font-bold text-zinc-800 dark:text-zinc-100">
            Original PDF Page {pageNumber} / {totalPages}
          </span>
          {pageStatus && (
            <span
              className={`px-2 py-0.5 rounded-full text-[10px] font-bold flex items-center gap-1 ${
                pageStatus.status === "parsed"
                  ? "bg-emerald-50 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300"
                  : pageStatus.status === "manual_review"
                  ? "bg-amber-50 text-amber-700 dark:bg-amber-950/50 dark:text-amber-300"
                  : "bg-rose-50 text-rose-700 dark:bg-rose-950/50 dark:text-rose-300"
              }`}
            >
              {pageStatus.status === "parsed" ? (
                <CheckCircle2 className="w-3 h-3" />
              ) : (
                <AlertTriangle className="w-3 h-3" />
              )}
              {pageStatus.status === "manual_review"
                ? pageStatus.isScanned
                  ? "Scanned / Review"
                  : "Needs Review"
                : pageStatus.status === "parsed"
                ? `${pageStatus.entriesExtracted} entries`
                : pageStatus.status}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {onPageChange && (
            <div className="flex items-center gap-1 mr-1">
              <button
                type="button"
                disabled={pageNumber <= 1}
                onClick={() => onPageChange(Math.max(1, pageNumber - 1))}
                className="p-1.5 rounded-lg bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300 disabled:opacity-40 hover:bg-zinc-200 dark:hover:bg-zinc-700 cursor-pointer"
                title="Previous PDF page"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                disabled={pageNumber >= totalPages}
                onClick={() => onPageChange(Math.min(totalPages, pageNumber + 1))}
                className="p-1.5 rounded-lg bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300 disabled:opacity-40 hover:bg-zinc-200 dark:hover:bg-zinc-700 cursor-pointer"
                title="Next PDF page"
              >
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          <button
            type="button"
            onClick={() => setScale((s) => Math.max(0.65, Number((s - 0.15).toFixed(2))))}
            className="p-1.5 rounded-lg bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-200 dark:hover:bg-zinc-700 cursor-pointer"
            title="Zoom out"
          >
            <ZoomOut className="w-3.5 h-3.5" />
          </button>
          <span className="text-[11px] font-mono font-semibold text-zinc-600 dark:text-zinc-300 min-w-[42px] text-center">
            {Math.round(scale * 100)}%
          </span>
          <button
            type="button"
            onClick={() => setScale((s) => Math.min(2.2, Number((s + 0.15).toFixed(2))))}
            className="p-1.5 rounded-lg bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-200 dark:hover:bg-zinc-700 cursor-pointer"
            title="Zoom in"
          >
            <ZoomIn className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Scrollable Page Viewport */}
      <div className="relative overflow-auto max-h-[620px] p-3 flex justify-center items-start">
        {renderError ? (
          <div className="p-6 text-xs text-rose-600 dark:text-rose-400 font-medium">
            {renderError}
          </div>
        ) : (
          <div
            className="relative inline-block shadow-md rounded-lg overflow-hidden border border-zinc-200 dark:border-zinc-800 bg-white"
            style={
              canvasSize.width > 0
                ? { width: canvasSize.width, height: canvasSize.height }
                : undefined
            }
          >
            <canvas ref={canvasRef} className="block" />
            {highlightBox && (
              <div
                className="absolute pointer-events-none border-2 border-indigo-600 bg-indigo-500/20 rounded-sm shadow-[0_0_0_2px_rgba(255,255,255,0.65)] transition-all"
                style={{
                  left: `${Math.max(0, highlightBox.x) * 100}%`,
                  top: `${Math.max(0, highlightBox.y) * 100}%`,
                  width: `${Math.min(1, highlightBox.width) * 100}%`,
                  height: `${Math.min(1, highlightBox.height) * 100}%`,
                }}
              >
                {highlightLabel && (
                  <span className="absolute -top-5 left-0 px-1.5 py-0.5 rounded bg-indigo-600 text-white text-[9px] font-bold whitespace-nowrap shadow">
                    {highlightLabel}
                  </span>
                )}
              </div>
            )}
            {rendering && (
              <div className="absolute inset-0 bg-white/60 dark:bg-zinc-900/60 flex items-center justify-center text-xs font-bold text-indigo-700 dark:text-indigo-300">
                Rendering PDF page {pageNumber}...
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
