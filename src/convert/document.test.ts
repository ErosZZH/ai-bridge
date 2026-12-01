import assert from "node:assert/strict";
import test from "node:test";

import {
  __resetDocumentDeps,
  __setDocumentDeps,
  resolveDocumentBlock,
  resolveRequestDocuments,
} from "./document.js";

const TINY_PDF_BASE64 = Buffer.from(
  "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n" +
    "2 0 obj<</Type/Pages/Count 1/Kids[3 0 R]>>endobj\n" +
    "3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj\n" +
    "4 0 obj<</Length 44>>stream\nBT /F1 18 Tf 20 100 Td (Hello PDF) Tj ET\nendstream\nendobj\n" +
    "5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\n" +
    "xref\n0 6\n0000000000 65535 f \n0000000009 00000 n \n0000000052 00000 n \n" +
    "0000000101 00000 n \n0000000211 00000 n \n0000000304 00000 n \n" +
    "trailer<</Size 6/Root 1 0 R>>\nstartxref\n372\n%%EOF\n",
  "utf8",
).toString("base64");

test.afterEach(() => {
  __resetDocumentDeps();
});

test("resolveRequestDocuments is a zero-copy no-op when no document blocks exist", async () => {
  const req = {
    model: "gemini-4-neon",
    messages: [{ role: "user" as const, content: "hello" }],
  };
  const out = await resolveRequestDocuments(req);
  assert.equal(out, req);
});

test("resolveDocumentBlock extracts text from text-based PDF by default without invoking renderer", async () => {
  let rendered = false;
  __setDocumentDeps({
    renderPdf: async () => {
      rendered = true;
      return { totalPages: 1, images: ["FAKE"] };
    },
  });

  const blocks = await resolveDocumentBlock({
    type: "document",
    source: { type: "base64", media_type: "application/pdf", data: TINY_PDF_BASE64 },
  });

  assert.equal(rendered, false);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].type, "text");
  assert.match(blocks[0].text, /Hello PDF/);
});

test("resolveDocumentBlock falls back to rendered PNG images when PDF has no extractable text (scanned PDF)", async () => {
  let renderCalls = 0;
  __setDocumentDeps({
    extractPdf: async () => ({ totalPages: 2, pages: ["   ", ""] }),
    renderPdf: async () => {
      renderCalls++;
      return { totalPages: 2, images: ["PNG_PAGE_1", "PNG_PAGE_2"] };
    },
  });

  const blocks = await resolveDocumentBlock({
    type: "document",
    source: { type: "base64", media_type: "application/pdf", data: "JVBE" },
  });

  assert.equal(renderCalls, 1);
  assert.deepEqual(blocks, [
    { type: "text", text: "[PDF document rendered as 2 page images]" },
    { type: "image", source: { type: "base64", media_type: "image/png", data: "PNG_PAGE_1" } },
    { type: "image", source: { type: "base64", media_type: "image/png", data: "PNG_PAGE_2" } },
  ]);
});

test("resolveDocumentBlock falls back to rendered PNG images when text extraction throws", async () => {
  __setDocumentDeps({
    extractPdf: async () => {
      throw new Error("corrupt text stream");
    },
    renderPdf: async () => ({ totalPages: 12, images: ["P1", "P2"] }),
  });

  const blocks = await resolveDocumentBlock({
    type: "document",
    source: { type: "base64", media_type: "application/pdf", data: "JVBE" },
  });

  assert.equal(blocks[0].type, "text");
  assert.match(blocks[0].text, /showing first 2 of 12 pages/);
  assert.equal(blocks[1].type, "image");
  assert.equal(blocks[2].type, "image");
});

test("resolveDocumentBlock returns safe text placeholder when both extraction and rendering fail", async () => {
  __setDocumentDeps({
    extractPdf: async () => ({ totalPages: 1, pages: [""] }),
    renderPdf: async () => {
      throw new Error("chrome unavailable");
    },
  });

  const blocks = await resolveDocumentBlock({
    type: "document",
    source: { type: "base64", media_type: "application/pdf", data: "JVBE" },
  });

  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].type, "text");
  assert.match(blocks[0].text, /could not extract text or render pages/);
});

test("resolveDocumentBlock decodes text/* documents and preserves URL documents as text", async () => {
  const txtBlocks = await resolveDocumentBlock({
    type: "document",
    source: {
      type: "base64",
      media_type: "text/plain",
      data: Buffer.from("plain file contents", "utf8").toString("base64"),
    },
  });
  assert.deepEqual(txtBlocks, [{ type: "text", text: "[Document (text/plain)]\nplain file contents" }]);

  const urlBlocks = await resolveDocumentBlock({
    type: "document",
    source: { type: "url", url: "https://example.invalid/report.pdf" },
  });
  assert.deepEqual(urlBlocks, [{ type: "text", text: "[Attached document URL: https://example.invalid/report.pdf]" }]);
});
