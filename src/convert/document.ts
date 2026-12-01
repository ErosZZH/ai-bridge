// Convert Anthropic `document` content blocks into Copilot-compatible `text` or
// `image` blocks before request mapping.
//
// Why this exists: GitHub Copilot's /chat/completions edge rejects any non-image
// binary payload (`data:application/pdf;base64,...`, `type: "file"`, and
// `type: "document"` all return HTTP 400). To make PDF and text documents work
// seamlessly across all models:
//   1. Text documents (`text/*`, JSON, XML, etc.): decode UTF-8 directly into a
//      labeled `text` block.
//   2. PDF documents (`application/pdf`):
//      - First try fast local text extraction via `unpdf`. If meaningful text is
//        extracted, emit it as a labeled `text` block.
//      - If text extraction yields nothing/too little (e.g. a scanned / image-only
//        PDF) or fails, fall back to rendering PDF pages to PNG images using
//        headless Chrome (`playwright-core`) + `unpdf/pdfjs`, emitting standard
//        `image` blocks (`image/png`) that vision-capable Copilot models accept.
//   3. URL documents or unrenderable fallbacks: emit a descriptive `text` marker
//      rather than forwarding a payload that Copilot rejects with 400.

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

import { chromium, type Browser } from "playwright-core";
import { extractText, getDocumentProxy } from "unpdf";

import type {
  AnthropicContentBlock,
  AnthropicDocumentBlock,
  AnthropicImageBlock,
  AnthropicMessage,
  AnthropicRequest,
  AnthropicTextBlock,
} from "./request.js";

const MAX_RENDERED_PAGES = 10;
const PDF_RENDER_SCALE = 1.5;
const RENDER_IDLE_MS = 30_000;

// Minimum non-whitespace characters per page (or total) to consider a PDF
// text-extractable rather than a scanned / image-only document.
const MIN_EXTRACTED_TEXT_CHARS = 1;

export type PdfExtractFn = (bytes: Uint8Array) => Promise<{ totalPages: number; pages: string[] }>;
export type PdfRenderFn = (base64: string, maxPages: number) => Promise<{ totalPages: number; images: string[] }>;

let extractPdfImpl: PdfExtractFn = defaultExtractPdf;
let renderPdfImpl: PdfRenderFn = defaultRenderPdfToImages;

// Test seam so unit tests can exercise text extraction, scanned-PDF image
// fallback, and error handling without launching Chrome.
export function __setDocumentDeps(deps: { extractPdf?: PdfExtractFn; renderPdf?: PdfRenderFn }): void {
  if (deps.extractPdf) extractPdfImpl = deps.extractPdf;
  if (deps.renderPdf) renderPdfImpl = deps.renderPdf;
}

export function __resetDocumentDeps(): void {
  extractPdfImpl = defaultExtractPdf;
  renderPdfImpl = defaultRenderPdfToImages;
}

async function defaultExtractPdf(bytes: Uint8Array): Promise<{ totalPages: number; pages: string[] }> {
  const pdf = await getDocumentProxy(bytes);
  try {
    const { totalPages, text } = await extractText(pdf, { mergePages: false });
    const pages = Array.isArray(text) ? text : [String(text ?? "")];
    return { totalPages, pages };
  } finally {
    const destroyable = pdf as { destroy?: () => Promise<void> };
    await destroyable.destroy?.().catch(() => {});
  }
}

// --- headless Chrome singleton for scanned-PDF page rendering ---

let renderBrowser: Browser | null = null;
let renderLaunching: Promise<Browser> | null = null;
let renderIdleTimer: ReturnType<typeof setTimeout> | null = null;
let cachedPdfjsSource: Buffer | null = null;

function getPdfjsSource(): Buffer {
  if (!cachedPdfjsSource) {
    const require = createRequire(import.meta.url);
    cachedPdfjsSource = readFileSync(require.resolve("unpdf/pdfjs"));
  }
  return cachedPdfjsSource;
}

function resetRenderIdleTimer(): void {
  if (renderIdleTimer) clearTimeout(renderIdleTimer);
  renderIdleTimer = setTimeout(() => {
    void teardownDocumentBrowser();
  }, RENDER_IDLE_MS);
  renderIdleTimer.unref?.();
}

async function getRenderBrowser(): Promise<Browser> {
  if (renderBrowser && renderBrowser.isConnected()) {
    resetRenderIdleTimer();
    return renderBrowser;
  }
  if (!renderLaunching) {
    renderLaunching = chromium
      .launch({
        channel: "chrome",
        headless: true,
        args: ["--no-sandbox", "--disable-dev-shm-usage"],
      })
      .then((b) => {
        renderBrowser = b;
        return b;
      })
      .finally(() => {
        renderLaunching = null;
      });
  }
  const browser = await renderLaunching;
  resetRenderIdleTimer();
  return browser;
}

export async function teardownDocumentBrowser(): Promise<void> {
  if (renderIdleTimer) {
    clearTimeout(renderIdleTimer);
    renderIdleTimer = null;
  }
  const b = renderBrowser;
  renderBrowser = null;
  if (b) {
    await b.close().catch(() => {});
  }
}

async function defaultRenderPdfToImages(
  base64: string,
  maxPages: number,
): Promise<{ totalPages: number; images: string[] }> {
  const browser = await getRenderBrowser();
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    const pdfjsBuf = getPdfjsSource();
    await page.route("http://pdf-render.local/pdfjs.mjs", (route) =>
      route.fulfill({ status: 200, contentType: "application/javascript", body: pdfjsBuf }),
    );
    await page.route("http://pdf-render.local/", (route) =>
      route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><canvas id=c></canvas>" }),
    );
    await page.goto("http://pdf-render.local/", { waitUntil: "domcontentloaded" });

    return await page.evaluate(
      async ({ b64, limit, scale }) => {
        // @ts-expect-error -- runtime browser ESM import served by page.route
        const pdfjs = await import("http://pdf-render.local/pdfjs.mjs");
        const bin = atob(b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const doc = await pdfjs.getDocument({ data: bytes, useSystemFonts: true }).promise;
        const images: string[] = [];
        const count = Math.min(doc.numPages, limit);
        const docEl = (globalThis as unknown as {
          document: {
            getElementById(id: string): {
              width: number;
              height: number;
              getContext(kind: "2d"): {
                fillStyle: string;
                fillRect(x: number, y: number, w: number, h: number): void;
              };
              toDataURL(type: string): string;
            };
          };
        }).document;
        const canvas = docEl.getElementById("c");
        const ctx = canvas.getContext("2d");
        for (let p = 1; p <= count; p++) {
          const pdfPage = await doc.getPage(p);
          const vp = pdfPage.getViewport({ scale });
          canvas.width = Math.ceil(vp.width);
          canvas.height = Math.ceil(vp.height);
          ctx.fillStyle = "#ffffff";
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          await pdfPage.render({ canvasContext: ctx, viewport: vp }).promise;
          images.push(canvas.toDataURL("image/png").split(",")[1]);
        }
        return { totalPages: doc.numPages as number, images };
      },
      { b64: base64, limit: maxPages, scale: PDF_RENDER_SCALE },
    );
  } finally {
    await context.close().catch(() => {});
  }
}

// --- document block normalization ---

function isTextMediaType(mediaType: string): boolean {
  const mt = mediaType.toLowerCase().split(";")[0].trim();
  return (
    mt.startsWith("text/") ||
    mt === "application/json" ||
    mt === "application/xml" ||
    mt === "application/javascript" ||
    mt === "application/x-yaml"
  );
}

function formatExtractedPages(pages: string[], totalPages: number): string {
  const nonEmpty = pages
    .map((t, i) => ({ page: i + 1, text: t.trim() }))
    .filter((p) => p.text.length > 0);
  if (totalPages <= 1) {
    return `[PDF document (1 page)]\n${nonEmpty.map((p) => p.text).join("\n")}`;
  }
  const body = nonEmpty.map((p) => `--- Page ${p.page} ---\n${p.text}`).join("\n\n");
  return `[PDF document (${totalPages} pages)]\n${body}`;
}

export async function resolveDocumentBlock(
  block: AnthropicDocumentBlock,
): Promise<(AnthropicTextBlock | AnthropicImageBlock)[]> {
  const src = block.source;
  if (src.type === "url") {
    return [{ type: "text", text: `[Attached document URL: ${src.url}]` }];
  }

  const mediaType = src.media_type.toLowerCase().split(";")[0].trim();
  if (isTextMediaType(mediaType)) {
    const decoded = Buffer.from(src.data, "base64").toString("utf8");
    return [{ type: "text", text: `[Document (${mediaType})]\n${decoded}` }];
  }

  if (mediaType === "application/pdf") {
    const bytes = new Uint8Array(Buffer.from(src.data, "base64"));

    // 1. Default: fast text extraction via unpdf
    try {
      const { totalPages, pages } = await extractPdfImpl(bytes);
      const joined = pages.map((p) => p.trim()).join("");
      if (joined.replace(/\s+/g, "").length >= MIN_EXTRACTED_TEXT_CHARS) {
        return [{ type: "text", text: formatExtractedPages(pages, totalPages) }];
      }
    } catch {
      // Extraction failed -> fall through to image rendering fallback
    }

    // 2. Fallback: render PDF pages to PNG images (handles scanned / image-only PDFs)
    try {
      const { totalPages, images } = await renderPdfImpl(src.data, MAX_RENDERED_PAGES);
      if (images.length > 0) {
        const header =
          totalPages > images.length
            ? `[PDF document rendered as images: showing first ${images.length} of ${totalPages} pages]`
            : `[PDF document rendered as ${images.length} page image${images.length === 1 ? "" : "s"}]`;
        const blocks: (AnthropicTextBlock | AnthropicImageBlock)[] = [{ type: "text", text: header }];
        for (const data of images) {
          blocks.push({ type: "image", source: { type: "base64", media_type: "image/png", data } });
        }
        return blocks;
      }
    } catch {
      // Rendering also failed -> fall through to safe text placeholder
    }

    return [{ type: "text", text: `[Attached PDF document (${bytes.byteLength} bytes; could not extract text or render pages)]` }];
  }

  // Other unsupported binary document types -> safe text placeholder rather than 400
  const byteLen = Buffer.from(src.data, "base64").byteLength;
  return [{ type: "text", text: `[Attached document (${mediaType}, ${byteLen} bytes)]` }];
}

function hasDocumentBlocks(messages: AnthropicMessage[]): boolean {
  return messages.some(
    (m) => Array.isArray(m.content) && m.content.some((b) => b.type === "document"),
  );
}

// Fast-path no-op when the request contains no `document` blocks (99%+ of turns).
// When present, resolves each `document` block in-place into `text` (extracted)
// or `image` (rendered fallback) blocks so both `/chat/completions` and `/responses`
// mappers handle them natively without hitting Copilot's 400 rejection.
export async function resolveRequestDocuments<T extends AnthropicRequest>(req: T): Promise<T> {
  if (!hasDocumentBlocks(req.messages)) return req;

  const messages: AnthropicMessage[] = [];
  for (const msg of req.messages) {
    if (!Array.isArray(msg.content) || !msg.content.some((b) => b.type === "document")) {
      messages.push(msg);
      continue;
    }
    const nextContent: AnthropicContentBlock[] = [];
    for (const block of msg.content) {
      if (block.type === "document") {
        nextContent.push(...(await resolveDocumentBlock(block)));
      } else {
        nextContent.push(block);
      }
    }
    messages.push({ ...msg, content: nextContent });
  }
  return { ...req, messages };
}
