#!/usr/bin/env node
// Model compatibility evaluator for ai-bridge.
// Usage:
//   node --import tsx .claude/skills/model-eval/scripts/eval_model.ts [model-id] [--skip-search] [--only id1,id2]
//
// Evaluates whether ai-bridge supports a target model across all conversion layers,
// endpoints, schemas, streaming, parallel tool calling, multimodal (images + PDF),
// thinking replay, caching, token usage accuracy, and streaming WebSearch emulation —
// using ai-bridge's own source modules directly so we can test ANY model without
// mutating ~/.claude/settings.json.

import { readConfiguredModel, withClaudeCode1mSuffix } from "../../../../src/claude-config.js";
import { loadConfig } from "../../../../src/config.js";
import {
  type AnthropicRequest,
  type AnthropicResponse,
  type AnthropicStreamEvent,
  type OpenAIResponse,
  type OpenAIStreamChunk,
  type ResponsesResponse,
  createResponsesConversionContext,
  isClaude,
  isGpt5,
  mapRequest,
  mapRequestToResponses,
  mapResponse,
  mapResponsesResponse,
  resolveRequestDocuments,
  streamResponse,
  streamResponsesResponse,
  teardownDocumentBrowser,
} from "../../../../src/convert/index.js";
import {
  CopilotRequestError,
  chatCompletion,
  streamChatCompletion,
} from "../../../../src/copilot/index.js";
import { type ModelInfo, getModels, resolveModel } from "../../../../src/copilot/models.js";
import { responsesCompletion, streamResponsesCompletion } from "../../../../src/copilot/responses.js";
import { Logger } from "../../../../src/obs/index.js";
import { teardownBrowser } from "../../../../src/search/ddg.js";
import { runAndStreamWebSearch } from "../../../../src/search/websearch.js";
import { countInputTokens } from "../../../../src/server/tokens.js";

// 64x64 valid solid red PNG (base64, 168 bytes) for multimodal & tool_result image tests.
// Smaller images (e.g. 1x1 or 32x32) get washed out to pink/white by some vision encoders'
// patch-resizing/padding interpolation.
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAb0lEQVR4nO3PAQkAAAyEwO9feoshgnABdLep8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3I8QUNyPEFDcjxBQ3IPanc8OLDQitxAAAAAElFTkSuQmCC";

// Minimal valid 1-page PDF containing the text "Hello PDF" (base64)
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

// Minimal valid 1-page image-only PDF (contains a red filled rectangle, zero text)
// to test the scanned-PDF -> PNG image rendering fallback.
const SCANNED_PDF_BASE64 = Buffer.from(
  "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n" +
    "2 0 obj<</Type/Pages/Count 1/Kids[3 0 R]>>endobj\n" +
    "3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Contents 4 0 R>>endobj\n" +
    "4 0 obj<</Length 28>>stream\n1 0 0 rg 0 0 100 100 re f\nendstream\nendobj\n" +
    "xref\n0 5\n0000000000 65535 f \n0000000009 00000 n \n0000000052 00000 n \n" +
    "0000000101 00000 n \n0000000175 00000 n \n" +
    "trailer<</Size 5/Root 1 0 R>>\nstartxref\n252\n%%EOF\n",
  "utf8",
).toString("base64");

// Reasoning models (Gemini, GPT-5, o-series) burn max_tokens on internal thinking
// before emitting visible text, so give non-truncation probes generous headroom.
const PROBE_MAX_TOKENS = 2048;

type Status = "PASS" | "FAIL" | "WARN" | "SKIP";

type ScenarioResult = {
  id: string;
  category: string;
  name: string;
  status: Status;
  durationMs: number;
  summary: string;
  details?: Record<string, unknown>;
  error?: string;
};

type EvalReport = {
  timestamp: string;
  requestedModel: string;
  modelSource: "cli-arg" | "claude-settings" | "none";
  configuredModel?: string;
  resolvedModel: ModelInfo | null;
  claudeSettingsModel?: string;
  endpoint: "chat" | "responses" | "unknown";
  filter?: string[];
  summary: {
    total: number;
    passed: number;
    failed: number;
    warned: number;
    skipped: number;
    verdict: "SUPPORTED" | "PARTIAL" | "UNSUPPORTED";
  };
  results: ScenarioResult[];
};

function parseArgs(argv: string[]) {
  let modelArg: string | undefined;
  let skipSearch = false;
  let only: Set<string> | null = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--skip-search") {
      skipSearch = true;
    } else if (arg === "--only") {
      const next = argv[++i] ?? "";
      only = new Set(next.split(",").map((s) => s.trim()).filter(Boolean));
    } else if (arg.startsWith("--only=")) {
      const val = arg.slice("--only=".length);
      only = new Set(val.split(",").map((s) => s.trim()).filter(Boolean));
    } else if (!arg.startsWith("-") && !modelArg) {
      modelArg = arg;
    }
  }
  return { modelArg, skipSearch, only };
}

function formatError(err: unknown): string {
  if (err instanceof CopilotRequestError) {
    const bodyPreview = err.body.slice(0, 400);
    return `CopilotRequestError(${err.status}): ${err.message}${bodyPreview ? ` | body: ${bodyPreview}` : ""}`;
  }
  if (err instanceof Error) return `${err.name}: ${err.message}`;
  return String(err);
}

// Yield a macrotask so node-libcurl's C callback stack fully unwinds before a
// subsequent Curl handle is added to the multi handle.
function yieldMacrotask(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function runScenario(
  id: string,
  category: string,
  name: string,
  fn: () => Promise<{ status: Status; summary: string; details?: Record<string, unknown> }>,
): Promise<ScenarioResult> {
  await yieldMacrotask();
  const start = Date.now();
  try {
    const out = await fn();
    return { id, category, name, durationMs: Date.now() - start, ...out };
  } catch (err) {
    return {
      id,
      category,
      name,
      status: "FAIL",
      durationMs: Date.now() - start,
      summary: formatError(err),
      error: formatError(err),
    };
  }
}

// Execute a single non-streaming AnthropicRequest through the exact same
// conversion + Copilot client path as src/server/routes/messages.ts.
async function executeNonStream(
  req: AnthropicRequest,
  info: ModelInfo,
  opts: { allowDefaultBudget?: boolean } = {},
): Promise<{ mapped: AnthropicResponse; upstreamReq: unknown; rawRes: unknown; rawPromptTokens: number }> {
  await yieldMacrotask();
  const resolvedDocs = await resolveRequestDocuments(req);
  const withBudget: AnthropicRequest =
    resolvedDocs.max_tokens !== undefined
      ? resolvedDocs
      : opts.allowDefaultBudget
        ? { ...resolvedDocs, max_tokens: info.maxOutputTokens || 32000 }
        : { ...resolvedDocs, max_tokens: PROBE_MAX_TOKENS };

  if (info.endpoint === "responses") {
    const upstreamReq = mapRequestToResponses(withBudget);
    const ctx = createResponsesConversionContext(upstreamReq);
    const rawRes = (await responsesCompletion(upstreamReq)) as ResponsesResponse;
    const mapped = mapResponsesResponse(rawRes, ctx);
    const rawPromptTokens = rawRes.usage?.input_tokens ?? 0;
    return { mapped, upstreamReq, rawRes, rawPromptTokens };
  }
  const upstreamReq = mapRequest(withBudget);
  const rawRes = (await chatCompletion(upstreamReq)) as unknown as OpenAIResponse;
  const mapped = mapResponse(rawRes);
  const rawPromptTokens = rawRes.usage?.prompt_tokens ?? 0;
  return { mapped, upstreamReq, rawRes, rawPromptTokens };
}

// Execute a streaming AnthropicRequest and collect all Anthropic SSE events.
async function executeStream(
  req: AnthropicRequest,
  info: ModelInfo,
): Promise<{ events: AnthropicStreamEvent[]; upstreamReq: unknown }> {
  await yieldMacrotask();
  const withBudget: AnthropicRequest =
    req.max_tokens !== undefined ? req : { ...req, max_tokens: PROBE_MAX_TOKENS };
  const events: AnthropicStreamEvent[] = [];
  if (info.endpoint === "responses") {
    const upstreamReq = mapRequestToResponses(withBudget);
    const ctx = createResponsesConversionContext(upstreamReq);
    const est = await countInputTokens(mapRequest(withBudget), info.vendor, info.id);
    const stream = streamResponsesCompletion(upstreamReq);
    for await (const ev of streamResponsesResponse(stream as never, info.id, est, ctx)) {
      events.push(ev);
    }
    return { events, upstreamReq };
  }
  const upstreamReq = mapRequest(withBudget);
  const est = await countInputTokens(upstreamReq, info.vendor, info.id);
  const stream = streamChatCompletion(upstreamReq) as AsyncIterable<OpenAIStreamChunk>;
  for await (const ev of streamResponse(stream, info.id, est)) {
    events.push(ev);
  }
  return { events, upstreamReq };
}

// Validate Anthropic SSE lifecycle invariants:
// message_start first -> balanced content_block_start/delta/stop -> message_delta -> message_stop last.
function validateSseLifecycle(events: AnthropicStreamEvent[]): string[] {
  const issues: string[] = [];
  if (events.length < 3) {
    issues.push(`too few SSE events (${events.length})`);
    return issues;
  }
  if (events[0].type !== "message_start") {
    issues.push(`first event is '${events[0].type}', expected 'message_start'`);
  }
  if (events[events.length - 1].type !== "message_stop") {
    issues.push(`last event is '${events[events.length - 1].type}', expected 'message_stop'`);
  }
  const secondLast = events[events.length - 2];
  if (secondLast.type !== "message_delta") {
    issues.push(`penultimate event is '${secondLast.type}', expected 'message_delta'`);
  }
  const openBlocks = new Set<number>();
  for (const ev of events) {
    if (ev.type === "content_block_start") {
      if (openBlocks.has(ev.index)) issues.push(`duplicate content_block_start for index ${ev.index}`);
      openBlocks.add(ev.index);
    } else if (ev.type === "content_block_delta") {
      if (!openBlocks.has(ev.index)) issues.push(`content_block_delta for unopened index ${ev.index}`);
    } else if (ev.type === "content_block_stop") {
      if (!openBlocks.has(ev.index)) issues.push(`content_block_stop for unopened index ${ev.index}`);
      openBlocks.delete(ev.index);
    }
  }
  if (openBlocks.size > 0) {
    issues.push(`unclosed content blocks: ${[...openBlocks].join(", ")}`);
  }
  return issues;
}

// Check which tokenizer path src/server/tokens.ts will actually use for this
// model, including whether newer Gemini IDs use the SentencePiece fallback model
// (`gemini-2.5-pro`) or drop all the way to `char/3.5`.
async function probeTokenizerMode(vendor: string, model: string): Promise<{ mode: string; note?: string }> {
  const v = `${vendor} ${model}`.toLowerCase();
  if (v.includes("gemini") || v.includes("google")) {
    try {
      const { LocalTokenizer } = await import("@google/genai/tokenizer");
      try {
        const tok = new LocalTokenizer(model);
        await tok.countTokens("hello world");
        return { mode: "gemini-sentencepiece" };
      } catch {
        const fallback = new LocalTokenizer("gemini-2.5-pro");
        await fallback.countTokens("hello world");
        return {
          mode: "gemini-sentencepiece-fallback",
          note: `LocalTokenizer('${model}') not in @google/genai table; using gemini-2.5-pro SentencePiece vocab`,
        };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { mode: "char/3.5-fallback", note: `Gemini LocalTokenizer unavailable (${msg.slice(0, 120)}); fell back to char/3.5` };
    }
  }
  if (v.includes("claude") || v.includes("anthropic")) return { mode: "char/3.5-claude" };
  if (v.includes("gpt") || v.includes("openai") || v.includes("o1") || v.includes("o3")) {
    return { mode: "gpt-o200k_base" };
  }
  return { mode: "char/3.5-other" };
}

async function main() {
  const { modelArg, skipSearch, only } = parseArgs(process.argv.slice(2));
  const configuredModel = readConfiguredModel();
  const requestedModel = modelArg ?? configuredModel ?? "";
  const modelSource = modelArg ? "cli-arg" : configuredModel ? "claude-settings" : "none";

  const results: ScenarioResult[] = [];
  const shouldRun = (id: string) => !only || only.has(id);

  if (!requestedModel) {
    console.error(
      "No model specified and no ANTHROPIC_MODEL found in ~/.claude/settings.json. Pass a model ID as an argument.",
    );
    process.exit(1);
  }

  // 1. Catalog & model resolution (always runs to resolve ModelInfo)
  let resolved: ModelInfo | null = null;
  let allModels: ModelInfo[] = [];
  results.push(
    await runScenario("catalog_resolution", "Catalog & Config", "Model catalog resolution", async () => {
      allModels = await getModels();
      resolved = await resolveModel(requestedModel);
      if (!resolved) {
        const similar = allModels
          .map((m) => m.id)
          .filter((id) => id.toLowerCase().includes(requestedModel.toLowerCase().split("-")[0]))
          .slice(0, 8);
        return {
          status: "FAIL",
          summary: `Model '${requestedModel}' not found in Copilot catalog (${allModels.length} chat models available)`,
          details: { totalCatalogModels: allModels.length, similarIds: similar },
        };
      }
      const maxIn = resolved.maxPromptTokens || resolved.maxContextWindowTokens;
      const suffixed = withClaudeCode1mSuffix(resolved.id, maxIn);
      return {
        status: "PASS",
        summary: `Resolved to '${resolved.id}' (${resolved.vendor || "unknown vendor"}, endpoint=/${resolved.endpoint === "responses" ? "responses" : "chat/completions"}, prompt=${resolved.maxPromptTokens}, ctx=${resolved.maxContextWindowTokens}, out=${resolved.maxOutputTokens})`,
        details: {
          resolved,
          claudeSettingsModel: suffixed,
          uses1mSuffix: suffixed.endsWith("[1m]"),
          usesMaxCompletionTokens: resolved.endpoint === "chat" && isGpt5(resolved.id),
          usesGeminiSchemaNormalization: resolved.endpoint === "chat" && /^gemini-/i.test(resolved.id),
          usesThinkingPreservation: resolved.endpoint === "chat" && isClaude(resolved.id),
        },
      };
    }),
  );

  if (!resolved) {
    const report: EvalReport = {
      timestamp: new Date().toISOString(),
      requestedModel,
      modelSource,
      configuredModel,
      resolvedModel: null,
      endpoint: "unknown",
      ...(only ? { filter: [...only] } : {}),
      summary: {
        total: results.length,
        passed: 0,
        failed: results.length,
        warned: 0,
        skipped: 0,
        verdict: "UNSUPPORTED",
      },
      results,
    };
    console.log(JSON.stringify(report, null, 2));
    process.exit(0);
  }

  const info: ModelInfo = resolved;
  const maxIn = info.maxPromptTokens || info.maxContextWindowTokens;

  // 2. [1m] suffix round-trip resolution
  if (shouldRun("suffix_1m_resolution")) {
    results.push(
      await runScenario("suffix_1m_resolution", "Catalog & Config", "[1m] suffix resolution", async () => {
        const suffixed = `${info.id}[1m]`;
        const r = await resolveModel(suffixed);
        if (!r || r.id !== info.id) {
          return { status: "FAIL", summary: `resolveModel('${suffixed}') returned ${r?.id ?? "null"}` };
        }
        return {
          status: "PASS",
          summary: `resolveModel('${suffixed}') strips suffix -> '${r.id}' (settings value: '${withClaudeCode1mSuffix(info.id, maxIn)}')`,
        };
      }),
    );
  }

  // 3. Token counting & usage accounting accuracy (local estimate vs real upstream usage + no double-counting)
  if (shouldRun("token_usage_accuracy")) {
    results.push(
      await runScenario(
        "token_usage_accuracy",
        "Tokenization & Usage",
        "Local count_tokens vs upstream usage & non-double-counting",
        async () => {
          const bodyText =
            "The quick brown fox jumps over the lazy dog while evaluating token counting accuracy across model families. ".repeat(
              30,
            );
          const sampleReq: AnthropicRequest = {
            model: info.id,
            system: "Answer with one word only.",
            max_tokens: PROBE_MAX_TOKENS,
            messages: [{ role: "user", content: `${bodyText}\n\nReply with: OK` }],
          };
          const tokProbe = await probeTokenizerMode(info.vendor, info.id);
          const localCount = await countInputTokens(mapRequest(sampleReq), info.vendor, info.id);
          const { mapped, rawPromptTokens } = await executeNonStream(sampleReq, info);

          const mappedSum =
            mapped.usage.input_tokens +
            mapped.usage.cache_read_input_tokens +
            mapped.usage.cache_creation_input_tokens;
          const noDoubleCount = rawPromptTokens === 0 || mappedSum === rawPromptTokens;
          const ratio = rawPromptTokens > 0 ? Number((localCount / rawPromptTokens).toFixed(2)) : 0;

          if (localCount <= 0) {
            return { status: "FAIL", summary: `countInputTokens returned invalid count: ${localCount}` };
          }
          if (!noDoubleCount) {
            return {
              status: "FAIL",
              summary: `Usage double-counting detected: mappedSum=${mappedSum} !== rawPromptTokens=${rawPromptTokens}`,
              details: { localCount, rawPromptTokens, mappedUsage: mapped.usage, tokProbe },
            };
          }
          if (rawPromptTokens === 0 || mapped.usage.output_tokens === 0) {
            return {
              status: "WARN",
              summary: `Upstream returned zero usage (rawPrompt=${rawPromptTokens}, out=${mapped.usage.output_tokens}); local=${localCount} (${tokProbe.mode})`,
              details: { localCount, rawPromptTokens, mappedUsage: mapped.usage, tokProbe },
            };
          }
          const ratioOutOfBand = ratio < 0.5 || ratio > 2.0;
          const fellBack = tokProbe.mode === "char/3.5-fallback";
          if (ratioOutOfBand || fellBack) {
            return {
              status: "WARN",
              summary: `local=${localCount} vs upstream=${rawPromptTokens} (ratio=${ratio}x, mode=${tokProbe.mode}); sum invariant OK${tokProbe.note ? ` — ${tokProbe.note}` : ""}`,
              details: { localCount, rawPromptTokens, ratio, mappedUsage: mapped.usage, tokProbe },
            };
          }
          return {
            status: "PASS",
            summary: `local=${localCount} vs upstream=${rawPromptTokens} (ratio=${ratio}x, mode=${tokProbe.mode}), usage sum invariant OK`,
            details: { localCount, rawPromptTokens, ratio, mappedUsage: mapped.usage, tokProbe },
          };
        },
      ),
    );
  }

  // 4. Basic non-streaming completion + usage accounting
  if (shouldRun("basic_non_stream")) {
    results.push(
      await runScenario("basic_non_stream", "Core Completion", "Non-streaming text + system + usage", async () => {
        const { mapped } = await executeNonStream(
          {
            model: info.id,
            system: "Follow instructions concisely.",
            max_tokens: PROBE_MAX_TOKENS,
            messages: [{ role: "user", content: "Reply with exactly the word: PONG" }],
          },
          info,
        );
        const text = mapped.content
          .filter((b) => b.type === "text")
          .map((b) => b.text)
          .join("");
        const usageOk = mapped.usage.input_tokens > 0 || mapped.usage.cache_read_input_tokens > 0;
        const outOk = mapped.usage.output_tokens > 0;
        if (!text.trim()) {
          return {
            status: "FAIL",
            summary: `Empty text response (stop_reason=${mapped.stop_reason})`,
            details: { mapped },
          };
        }
        if (!usageOk || !outOk) {
          return {
            status: "WARN",
            summary: `Got text "${text.trim().slice(0, 60)}" but usage had zeros: in=${mapped.usage.input_tokens}, cache_read=${mapped.usage.cache_read_input_tokens}, out=${mapped.usage.output_tokens}`,
            details: { usage: mapped.usage, stop_reason: mapped.stop_reason },
          };
        }
        return {
          status: "PASS",
          summary: `Response "${text.trim().slice(0, 60)}", stop=${mapped.stop_reason}, usage(in=${mapped.usage.input_tokens}, out=${mapped.usage.output_tokens}, cache_read=${mapped.usage.cache_read_input_tokens})`,
          details: { usage: mapped.usage, stop_reason: mapped.stop_reason },
        };
      }),
    );
  }

  // 5. Omitted max_tokens (uses catalog maxOutputTokens ceiling via withDefaultBudget)
  if (shouldRun("default_max_tokens")) {
    results.push(
      await runScenario(
        "default_max_tokens",
        "Core Completion",
        "Omitted max_tokens (catalog maxOutputTokens ceiling)",
        async () => {
          const { mapped } = await executeNonStream(
            {
              model: info.id,
              messages: [{ role: "user", content: "Reply with exactly: OK" }],
            },
            info,
            { allowDefaultBudget: true },
          );
          const text = mapped.content
            .filter((b) => b.type === "text")
            .map((b) => b.text)
            .join("");
          return {
            status: text.trim() ? "PASS" : "WARN",
            summary: `Accepted default ceiling (${info.maxOutputTokens || 32000}); reply="${text.trim().slice(0, 40)}"`,
          };
        },
      ),
    );
  }

  // 6. Streaming completion + SSE lifecycle + streaming usage accuracy
  if (shouldRun("basic_stream")) {
    results.push(
      await runScenario("basic_stream", "Core Completion", "Streaming SSE lifecycle & usage", async () => {
        const { events } = await executeStream(
          {
            model: info.id,
            system: [{ type: "text", text: "Be concise.", cache_control: { type: "ephemeral" } }],
            max_tokens: PROBE_MAX_TOKENS,
            messages: [{ role: "user", content: "Count from 1 to 3 separated by commas." }],
          },
          info,
        );
        const issues = validateSseLifecycle(events);
        const text = events
          .filter((e) => e.type === "content_block_delta" && e.delta.type === "text_delta")
          .map((e) => (e.type === "content_block_delta" && e.delta.type === "text_delta" ? e.delta.text : ""))
          .join("");
        const msgDelta = events.find((e) => e.type === "message_delta");
        const msgStart = events.find((e) => e.type === "message_start");
        if (issues.length > 0 || !text.trim()) {
          return {
            status: "FAIL",
            summary: `SSE issues: ${issues.join("; ") || "empty text"}`,
            details: { eventCount: events.length, text, issues },
          };
        }
        const finalUsage = msgDelta?.type === "message_delta" ? msgDelta.usage : null;
        const startIn = msgStart?.type === "message_start" ? msgStart.message.usage.input_tokens : 0;
        const finalInTotal = finalUsage
          ? finalUsage.input_tokens + finalUsage.cache_read_input_tokens + finalUsage.cache_creation_input_tokens
          : 0;
        const finalOut = finalUsage?.output_tokens ?? 0;
        if (finalInTotal === 0 || finalOut === 0) {
          return {
            status: "WARN",
            summary: `Streamed ${events.length} SSE events ("${text.trim().slice(0, 40)}"), but final message_delta usage had zeros (in_total=${finalInTotal}, out=${finalOut})`,
            details: { eventCount: events.length, startIn, finalUsage },
          };
        }
        return {
          status: "PASS",
          summary: `Streamed ${events.length} SSE events, text="${text.trim().slice(0, 60)}", start_in=${startIn}, final_in=${finalInTotal}, final_out=${finalOut}`,
          details: {
            eventCount: events.length,
            stopReason: msgDelta?.type === "message_delta" ? msgDelta.delta.stop_reason : null,
            finalUsage,
          },
        };
      }),
    );
  }

  // 7. Sampling scalars (temperature, top_p, stop_sequences)
  if (shouldRun("scalars")) {
    results.push(
      await runScenario("scalars", "Request Parameters", "Scalars (temperature, top_p, stop_sequences)", async () => {
        const { mapped } = await executeNonStream(
          {
            model: info.id,
            max_tokens: PROBE_MAX_TOKENS,
            temperature: 0.2,
            top_p: 0.9,
            stop_sequences: ["STOP_HERE"],
            messages: [{ role: "user", content: "Say hello in one word." }],
          },
          info,
        );
        const text = mapped.content
          .filter((b) => b.type === "text")
          .map((b) => b.text)
          .join("");
        return {
          status: text.trim() ? "PASS" : "WARN",
          summary: `Accepted temperature/top_p/stop_sequences; reply="${text.trim().slice(0, 50)}", stop=${mapped.stop_reason}`,
        };
      }),
    );
  }

  // 8. Prompt caching (2-turn cache_control probe on >2048-token prefix + non-double-counting check)
  if (shouldRun("cache_control")) {
    results.push(
      await runScenario(
        "cache_control",
        "Caching",
        "2-turn cache_control on system blocks & tools",
        async () => {
          // Large static prefix (~2200 tokens) to clear minimum prompt-cache thresholds.
          const longPrefix =
            "Rulebook section: Always verify invariants, preserve exact interfaces, avoid side effects, and report structured outcomes accurately. ".repeat(
              110,
            );
          const system = [
            { type: "text" as const, text: longPrefix, cache_control: { type: "ephemeral" as const } },
            { type: "text" as const, text: "Reply in one word." },
          ];
          const tools = [
            {
              name: "noop_tool",
              description: "Does nothing",
              input_schema: { type: "object", properties: { x: { type: "string" } } },
              cache_control: { type: "ephemeral" as const },
            },
          ];

          const turn1 = await executeNonStream(
            { model: info.id, max_tokens: PROBE_MAX_TOKENS, system, tools, messages: [{ role: "user", content: "Say ALPHA." }] },
            info,
          );
          const turn2 = await executeNonStream(
            { model: info.id, max_tokens: PROBE_MAX_TOKENS, system, tools, messages: [{ role: "user", content: "Say BETA." }] },
            info,
          );

          const u2 = turn2.mapped.usage;
          const sum2 = u2.input_tokens + u2.cache_read_input_tokens + u2.cache_creation_input_tokens;
          if (turn2.rawPromptTokens > 0 && sum2 !== turn2.rawPromptTokens) {
            return {
              status: "FAIL",
              summary: `Turn 2 cache usage double-counted: sum=${sum2} !== rawPromptTokens=${turn2.rawPromptTokens}`,
              details: { turn1: turn1.mapped.usage, turn2: u2, rawPromptTokens2: turn2.rawPromptTokens },
            };
          }
          const cacheHit = u2.cache_read_input_tokens > 0;
          return {
            status: "PASS",
            summary: `Accepted 2-turn cache_control (${cacheHit ? `CACHE HIT: ${u2.cache_read_input_tokens} read` : "no cache_read reported"}; turn2 in=${u2.input_tokens}, read=${u2.cache_read_input_tokens}, create=${u2.cache_creation_input_tokens})`,
            details: { turn1: turn1.mapped.usage, turn2: u2, cacheHit },
          };
        },
      ),
    );
  }

  // 9. Tool calling (non-stream) + tool_choice: { type: "tool" } + tool_result round-trip
  if (shouldRun("tool_roundtrip")) {
    results.push(
      await runScenario("tool_roundtrip", "Tool Calling", "Named tool_choice + tool_use + tool_result round-trip", async () => {
        const tools = [
          {
            name: "get_weather",
            description: "Get the current weather for a city",
            input_schema: {
              type: "object",
              properties: {
                city: { type: "string", description: "City name" },
                unit: { type: "string", enum: ["celsius", "fahrenheit"] },
              },
              required: ["city"],
            },
          },
        ];
        const turn1 = await executeNonStream(
          {
            model: info.id,
            max_tokens: PROBE_MAX_TOKENS,
            tools,
            tool_choice: { type: "tool", name: "get_weather" },
            messages: [{ role: "user", content: "What is the weather in Tokyo?" }],
          },
          info,
        );
        const toolUse = turn1.mapped.content.find((b) => b.type === "tool_use");
        if (!toolUse || toolUse.type !== "tool_use") {
          return {
            status: "FAIL",
            summary: `Expected tool_use block, got stop_reason=${turn1.mapped.stop_reason}`,
            details: { content: turn1.mapped.content },
          };
        }
        if (toolUse.name !== "get_weather" || !toolUse.id) {
          return {
            status: "FAIL",
            summary: `Malformed tool_use: id='${toolUse.id}', name='${toolUse.name}'`,
            details: { toolUse },
          };
        }
        // Turn 2: feed tool_result back + sibling text in same user turn (tests ordering fix)
        const turn2 = await executeNonStream(
          {
            model: info.id,
            max_tokens: PROBE_MAX_TOKENS,
            tools,
            messages: [
              { role: "user", content: "What is the weather in Tokyo?" },
              { role: "assistant", content: [toolUse] },
              {
                role: "user",
                content: [
                  { type: "tool_result", tool_use_id: toolUse.id, content: "22C and sunny" },
                  { type: "text", text: "Summarize in one short sentence." },
                ],
              },
            ],
          },
          info,
        );
        const finalText = turn2.mapped.content
          .filter((b) => b.type === "text")
          .map((b) => b.text)
          .join("");
        if (!finalText.trim()) {
          return {
            status: "FAIL",
            summary: `Turn 2 after tool_result returned empty text (stop=${turn2.mapped.stop_reason})`,
          };
        }
        return {
          status: "PASS",
          summary: `Turn 1 called ${toolUse.name}(${JSON.stringify(toolUse.input)}) with id=${toolUse.id}; Turn 2 answered "${finalText.trim().slice(0, 60)}"`,
        };
      }),
    );
  }

  // 10. Streaming tool call + argument fragment reassembly
  if (shouldRun("tool_stream")) {
    results.push(
      await runScenario("tool_stream", "Tool Calling", "Streaming tool_use + input_json_delta", async () => {
        const { events } = await executeStream(
          {
            model: info.id,
            max_tokens: PROBE_MAX_TOKENS,
            tools: [
              {
                name: "add_numbers",
                description: "Add two numbers",
                input_schema: {
                  type: "object",
                  properties: {
                    a: { type: "number" },
                    b: { type: "number" },
                  },
                  required: ["a", "b"],
                },
              },
            ],
            tool_choice: { type: "any" },
            messages: [{ role: "user", content: "Compute 17 + 25 using add_numbers." }],
          },
          info,
        );
        const issues = validateSseLifecycle(events);
        const toolStart = events.find(
          (e) => e.type === "content_block_start" && e.content_block.type === "tool_use",
        );
        const partialJson = events
          .filter((e) => e.type === "content_block_delta" && e.delta.type === "input_json_delta")
          .map((e) =>
            e.type === "content_block_delta" && e.delta.type === "input_json_delta"
              ? e.delta.partial_json
              : "",
          )
          .join("");
        const msgDelta = events.find((e) => e.type === "message_delta");
        const stopReason = msgDelta?.type === "message_delta" ? msgDelta.delta.stop_reason : null;
        if (issues.length > 0 || !toolStart) {
          return {
            status: "FAIL",
            summary: `Streaming tool failed: ${issues.join("; ") || "no tool_use block emitted"}`,
            details: { stopReason, eventCount: events.length },
          };
        }
        let parsedArgs: unknown;
        try {
          parsedArgs = JSON.parse(partialJson || "{}");
        } catch {
          return {
            status: "FAIL",
            summary: `Reassembled input_json_delta is invalid JSON: ${partialJson.slice(0, 120)}`,
          };
        }
        if (stopReason !== "tool_use") {
          return {
            status: "WARN",
            summary: `Tool streamed with args=${JSON.stringify(parsedArgs)} but stop_reason was '${stopReason}' instead of 'tool_use'`,
          };
        }
        return {
          status: "PASS",
          summary: `Streamed tool_use with valid JSON args=${JSON.stringify(parsedArgs)}, stop_reason=tool_use`,
        };
      }),
    );
  }

  // 11. Parallel streaming tool calls (tests index/alias correlation across 2+ calls in one turn)
  if (shouldRun("parallel_tool_stream")) {
    results.push(
      await runScenario(
        "parallel_tool_stream",
        "Tool Calling",
        "Parallel streaming tool calls (correlation & block isolation)",
        async () => {
          const { events } = await executeStream(
            {
              model: info.id,
              max_tokens: PROBE_MAX_TOKENS,
              tools: [
                {
                  name: "get_weather",
                  description: "Get weather for a city",
                  input_schema: {
                    type: "object",
                    properties: { city: { type: "string" } },
                    required: ["city"],
                  },
                },
              ],
              tool_choice: { type: "any" },
              messages: [
                {
                  role: "user",
                  content:
                    "Call get_weather for BOTH Tokyo and London in parallel in this single response (two tool calls at once).",
                },
              ],
            },
            info,
          );
          const issues = validateSseLifecycle(events);
          if (issues.length > 0) {
            return { status: "FAIL", summary: `SSE lifecycle issues: ${issues.join("; ")}` };
          }
          const callsByBlock = new Map<number, { id: string; name: string; raw: string }>();
          for (const ev of events) {
            if (ev.type === "content_block_start" && ev.content_block.type === "tool_use") {
              callsByBlock.set(ev.index, {
                id: ev.content_block.id,
                name: ev.content_block.name,
                raw: "",
              });
            } else if (ev.type === "content_block_delta" && ev.delta.type === "input_json_delta") {
              const entry = callsByBlock.get(ev.index);
              if (entry) entry.raw += ev.delta.partial_json;
            }
          }
          const calls = [...callsByBlock.values()];
          const parsed: { id: string; name: string; input: unknown }[] = [];
          for (const c of calls) {
            if (!c.id || !c.name) {
              return { status: "FAIL", summary: `Malformed streamed parallel call: ${JSON.stringify(c)}` };
            }
            try {
              parsed.push({ id: c.id, name: c.name, input: JSON.parse(c.raw || "{}") });
            } catch {
              return { status: "FAIL", summary: `Corrupted JSON in parallel call ${c.id}: ${c.raw.slice(0, 120)}` };
            }
          }
          if (parsed.length < 2) {
            return {
              status: "WARN",
              summary: `Model only emitted ${parsed.length} tool call instead of 2 parallel calls (${JSON.stringify(parsed)})`,
            };
          }
          const ids = new Set(parsed.map((p) => p.id));
          if (ids.size !== parsed.length) {
            return { status: "FAIL", summary: `Duplicate tool_use ids across parallel calls: ${[...ids].join(", ")}` };
          }
          return {
            status: "PASS",
            summary: `Streamed ${parsed.length} correlated parallel tool calls: ${parsed.map((p) => `${p.name}(${JSON.stringify(p.input)})`).join(", ")}`,
          };
        },
      ),
    );
  }

  // 12. Empty / no-argument tool call
  if (shouldRun("empty_arg_tool")) {
    results.push(
      await runScenario("empty_arg_tool", "Tool Calling", "Zero-argument tool call ({})", async () => {
        const { mapped } = await executeNonStream(
          {
            model: info.id,
            max_tokens: PROBE_MAX_TOKENS,
            tools: [
              {
                name: "ping_service",
                description: "Ping the service (takes no arguments)",
                input_schema: { type: "object", properties: {} },
              },
            ],
            tool_choice: { type: "tool", name: "ping_service" },
            messages: [{ role: "user", content: "Ping the service now." }],
          },
          info,
        );
        const toolUse = mapped.content.find((b) => b.type === "tool_use");
        if (!toolUse || toolUse.type !== "tool_use") {
          return { status: "FAIL", summary: `Expected tool_use, got stop_reason=${mapped.stop_reason}` };
        }
        if (typeof toolUse.input !== "object" || toolUse.input === null || Array.isArray(toolUse.input)) {
          return { status: "FAIL", summary: `Expected object input, got ${JSON.stringify(toolUse.input)}` };
        }
        return {
          status: "PASS",
          summary: `Called ${toolUse.name}(${JSON.stringify(toolUse.input)}) cleanly`,
        };
      }),
    );
  }

  // 13. tool_choice: { type: "none" }
  if (shouldRun("tool_choice_none")) {
    results.push(
      await runScenario("tool_choice_none", "Tool Calling", "tool_choice: none suppresses tool calls", async () => {
        const { mapped } = await executeNonStream(
          {
            model: info.id,
            max_tokens: PROBE_MAX_TOKENS,
            tools: [
              {
                name: "get_time",
                description: "Get the current time",
                input_schema: { type: "object", properties: {} },
              },
            ],
            tool_choice: { type: "none" },
            messages: [{ role: "user", content: "What time is it? Just say unknown." }],
          },
          info,
        );
        const hasTool = mapped.content.some((b) => b.type === "tool_use");
        if (hasTool) {
          return { status: "FAIL", summary: "Model emitted tool_use despite tool_choice: none" };
        }
        return {
          status: "PASS",
          summary: `No tool_use emitted (stop_reason=${mapped.stop_reason})`,
        };
      }),
    );
  }

  // 14. Complex / tricky tool JSON Schema (optional fields, prefixItems, array-enum, anyOf+required)
  if (shouldRun("complex_tool_schema")) {
    results.push(
      await runScenario(
        "complex_tool_schema",
        "Schema Compatibility",
        "Complex JSON Schema (optional args, prefixItems, array-enum, anyOf)",
        async () => {
          const { mapped } = await executeNonStream(
            {
              model: info.id,
              max_tokens: PROBE_MAX_TOKENS,
              tools: [
                {
                  name: "complex_search",
                  description: "Search with complex schema features",
                  input_schema: {
                    type: "object",
                    properties: {
                      query: { type: "string" },
                      optional_limit: { type: "integer" },
                      coords: {
                        type: "array",
                        prefixItems: [{ type: "number" }, { type: "number" }],
                        items: false,
                      },
                      tags: {
                        type: "array",
                        enum: ["news", "docs", "code"],
                      },
                      filter: {
                        type: "object",
                        required: ["kind"],
                        anyOf: [
                          { type: "object", properties: { kind: { const: "a" }, aVal: { type: "string" } } },
                          { type: "object", properties: { kind: { const: "b" }, bVal: { type: "number" } } },
                        ],
                      },
                    },
                    required: ["query"],
                  },
                },
              ],
              tool_choice: { type: "tool", name: "complex_search" },
              messages: [{ role: "user", content: 'Call complex_search with query "hello".' }],
            },
            info,
          );
          const toolUse = mapped.content.find((b) => b.type === "tool_use");
          if (!toolUse || toolUse.type !== "tool_use") {
            return {
              status: "WARN",
              summary: `Schema accepted by upstream, but model did not emit tool_use (stop=${mapped.stop_reason})`,
            };
          }
          return {
            status: "PASS",
            summary: `Complex schema accepted & invoked: ${toolUse.name}(${JSON.stringify(toolUse.input).slice(0, 100)})`,
          };
        },
      ),
    );
  }

  // 15. Multimodal user image (base64 PNG) — verifies both transport acceptance AND vision comprehension
  if (shouldRun("multimodal_image")) {
    results.push(
      await runScenario("multimodal_image", "Multimodal", "Base64 image in user message (vision comprehension)", async () => {
        const { mapped } = await executeNonStream(
          {
            model: info.id,
            max_tokens: PROBE_MAX_TOKENS,
            messages: [
              {
                role: "user",
                content: [
                  { type: "text", text: "What single solid color is this image? Reply with just the color name." },
                  {
                    type: "image",
                    source: { type: "base64", media_type: "image/png", data: TINY_PNG_BASE64 },
                  },
                ],
              },
            ],
          },
          info,
        );
        const text = mapped.content
          .filter((b) => b.type === "text")
          .map((b) => b.text)
          .join("");
        const sawRed = /\bred\b/i.test(text);
        if (!text.trim()) {
          return { status: "FAIL", summary: "Empty response to base64 image" };
        }
        return {
          status: sawRed ? "PASS" : "WARN",
          summary: sawRed
            ? `Vision verified (identified red); reply="${text.trim().slice(0, 60)}"`
            : `Image accepted, but reply did not identify 'red': "${text.trim().slice(0, 60)}"`,
        };
      }),
    );
  }

  // 16. Multimodal image inside tool_result — verifies vision comprehension through tool_result carrier
  if (shouldRun("tool_result_image")) {
    results.push(
      await runScenario("tool_result_image", "Multimodal", "Base64 image inside tool_result (vision comprehension)", async () => {
        const tools = [
          {
            name: "take_screenshot",
            description: "Capture a screenshot",
            input_schema: { type: "object", properties: {} },
          },
        ];
        const { mapped } = await executeNonStream(
          {
            model: info.id,
            max_tokens: PROBE_MAX_TOKENS,
            tools,
            messages: [
              { role: "user", content: "Take a screenshot and state its single solid color." },
              {
                role: "assistant",
                content: [{ type: "tool_use", id: "call_img_1", name: "take_screenshot", input: {} }],
              },
              {
                role: "user",
                content: [
                  {
                    type: "tool_result",
                    tool_use_id: "call_img_1",
                    content: [
                      { type: "text", text: "Screenshot captured." },
                      {
                        type: "image",
                        source: { type: "base64", media_type: "image/png", data: TINY_PNG_BASE64 },
                      },
                    ],
                  },
                ],
              },
            ],
          },
          info,
        );
        const text = mapped.content
          .filter((b) => b.type === "text")
          .map((b) => b.text)
          .join("");
        const sawRed = /\bred\b/i.test(text);
        if (!text.trim()) {
          return { status: "FAIL", summary: "Empty response to tool_result image" };
        }
        return {
          status: sawRed ? "PASS" : "WARN",
          summary: sawRed
            ? `tool_result vision verified (identified red); reply="${text.trim().slice(0, 60)}"`
            : `tool_result image accepted, but reply did not identify 'red': "${text.trim().slice(0, 60)}"`,
        };
      }),
    );
  }

  // 17. Document block (base64 PDF — tests text extraction default + scanned-PDF image fallback)
  if (shouldRun("document_pdf")) {
    results.push(
      await runScenario(
        "document_pdf",
        "Multimodal",
        "Base64 PDF document (text extraction + image-PDF fallback)",
        async () => {
          try {
            // Part A: text-based PDF -> default unpdf text extraction
            const textPdf = await executeNonStream(
              {
                model: info.id,
                max_tokens: PROBE_MAX_TOKENS,
                messages: [
                  {
                    role: "user",
                    content: [
                      { type: "text", text: "What two words appear in this PDF? Reply briefly." },
                      {
                        type: "document",
                        source: { type: "base64", media_type: "application/pdf", data: TINY_PDF_BASE64 },
                      },
                    ],
                  },
                ],
              },
              info,
            );
            const textReply = textPdf.mapped.content
              .filter((b) => b.type === "text")
              .map((b) => b.text)
              .join("");
            const sawHelloPdf = /hello\s+pdf/i.test(textReply);
            if (!sawHelloPdf) {
              return {
                status: "FAIL",
                summary: `Text PDF extraction did not yield 'Hello PDF': reply="${textReply.trim().slice(0, 80)}"`,
              };
            }

            // Part B: image-only/vector PDF (no text) -> PNG render fallback
            const scannedPdf = await executeNonStream(
              {
                model: info.id,
                max_tokens: PROBE_MAX_TOKENS,
                messages: [
                  {
                    role: "user",
                    content: [
                      { type: "text", text: "What single solid color fills this PDF page? Reply with just the color." },
                      {
                        type: "document",
                        source: { type: "base64", media_type: "application/pdf", data: SCANNED_PDF_BASE64 },
                      },
                    ],
                  },
                ],
              },
              info,
            );
            const scannedReply = scannedPdf.mapped.content
              .filter((b) => b.type === "text")
              .map((b) => b.text)
              .join("");
            const sawRed = /\bred\b/i.test(scannedReply);
            if (!sawRed) {
              return {
                status: "WARN",
                summary: `Text PDF passed ("${textReply.trim().slice(0, 40)}"), but scanned-PDF image fallback did not identify 'red': "${scannedReply.trim().slice(0, 60)}"`,
              };
            }
            return {
              status: "PASS",
              summary: `Text PDF extracted ("${textReply.trim().slice(0, 30)}") + scanned-PDF image fallback identified red ("${scannedReply.trim().slice(0, 30)}")`,
            };
          } finally {
            await teardownDocumentBrowser().catch(() => {});
          }
        },
      ),
    );
  }

  // 17b. Multimodal / rich output check (verify response mapper handles non-string/rich output cleanly
  // without crashing or dropping content — e.g. inline SVG/code/data-URI or checking if upstream emits
  // non-string assistant content parts that response.ts/responses.ts might drop).
  if (shouldRun("multimodal_output")) {
    results.push(
      await runScenario(
        "multimodal_output",
        "Multimodal",
        "Multimodal / rich output handling (non-text parts & inline SVG)",
        async () => {
          const { mapped, rawRes } = await executeNonStream(
            {
              model: info.id,
              max_tokens: PROBE_MAX_TOKENS,
              messages: [
                {
                  role: "user",
                  content:
                    "Generate a minimal 10x10 red square as an inline SVG (<svg>...</svg>) with no extra commentary.",
                },
              ],
            },
            info,
          );
          const rawAny = rawRes as Record<string, unknown>;
          const rawChoiceContent = (rawAny.choices as Array<{ message?: { content?: unknown } }> | undefined)?.[0]
            ?.message?.content;
          const hasArrayContent = Array.isArray(rawChoiceContent);
          const rawOutputTypes = Array.isArray(rawAny.output)
            ? (rawAny.output as Array<{ type?: string }>).map((o) => o.type)
            : undefined;
          const text = mapped.content
            .filter((b) => b.type === "text")
            .map((b) => b.text)
            .join("");
          if (hasArrayContent) {
            return {
              status: "FAIL",
              summary: `Upstream returned array-shaped message.content on /chat/completions, which mapResponse() expects as string`,
              details: { rawChoiceContent },
            };
          }
          if (!text.includes("<svg")) {
            return {
              status: "WARN",
              summary: `Response mapped cleanly but did not contain <svg>: "${text.trim().slice(0, 80)}"`,
              details: { rawOutputTypes },
            };
          }
          return {
            status: "PASS",
            summary: `Rich SVG output mapped cleanly (${text.length} chars; raw content shape compatible)`,
            details: { rawOutputTypes },
          };
        },
      ),
    );
  }

  // 18. Thinking + redacted_thinking block replay in conversation history
  if (shouldRun("thinking_replay")) {
    results.push(
      await runScenario(
        "thinking_replay",
        "Conversation Replay",
        "Replay prior assistant thinking & redacted_thinking blocks",
        async () => {
          const { mapped } = await executeNonStream(
            {
              model: info.id,
              max_tokens: PROBE_MAX_TOKENS,
              messages: [
                { role: "user", content: "What is 2 + 2?" },
                {
                  role: "assistant",
                  content: [
                    { type: "thinking", thinking: "2 plus 2 equals 4.", signature: "synthetic-sig" },
                    { type: "redacted_thinking", data: "c3ludGhldGlj" },
                    { type: "text", text: "4" },
                  ],
                },
                { role: "user", content: "Now add 3 to that." },
              ],
            },
            info,
          );
          const text = mapped.content
            .filter((b) => b.type === "text")
            .map((b) => b.text)
            .join("");
          return {
            status: text.trim() ? "PASS" : "WARN",
            summary: `Accepted replayed thinking + redacted_thinking; reply="${text.trim().slice(0, 60)}"`,
          };
        },
      ),
    );
  }

  // 19. max_tokens truncation (stop_reason === "max_tokens")
  if (shouldRun("max_tokens_truncation")) {
    results.push(
      await runScenario(
        "max_tokens_truncation",
        "Stop Reasons",
        "max_tokens limit maps to stop_reason=max_tokens",
        async () => {
          const { mapped } = await executeNonStream(
            {
              model: info.id,
              max_tokens: 16,
              messages: [
                {
                  role: "user",
                  content: "Write a 200-word essay about the history of computing without stopping early.",
                },
              ],
            },
            info,
          );
          if (mapped.stop_reason === "max_tokens") {
            return {
              status: "PASS",
              summary: `stop_reason='max_tokens' as expected (out=${mapped.usage.output_tokens})`,
            };
          }
          return {
            status: "WARN",
            summary: `Expected stop_reason='max_tokens' with max_tokens=16, got '${mapped.stop_reason}' (out=${mapped.usage.output_tokens})`,
          };
        },
      ),
    );
  }

  // 20. Regression: contentless stream must throw instead of synthesizing an empty 200 completion
  if (shouldRun("empty_stream_error")) {
    results.push(
      await runScenario(
        "empty_stream_error",
        "Streaming Safety",
        "Contentless upstream stream errors instead of silent empty completion",
        async () => {
          // 1) Deterministic mapper guard on the model's active endpoint:
          //    metadata/usage-only upstream chunks with zero visible text/tool_calls
          //    must reject rather than emitting message_start -> message_delta -> message_stop.
          const mapperEvents: AnthropicStreamEvent[] = [];
          let mapperErr: string | null = null;
          try {
            if (info.endpoint === "responses") {
              async function* emptyResp() {
                yield { type: "response.created", response: { id: "r_empty" } };
                yield {
                  type: "response.completed",
                  response: { status: "completed", usage: { input_tokens: 10, output_tokens: 0 } },
                };
              }
              const ctx = createResponsesConversionContext(
                mapRequestToResponses({
                  model: info.id,
                  max_tokens: 16,
                  messages: [{ role: "user", content: "hi" }],
                }),
              );
              for await (const ev of streamResponsesResponse(emptyResp() as never, info.id, 10, ctx)) {
                mapperEvents.push(ev);
              }
            } else {
              async function* emptyChat(): AsyncGenerator<OpenAIStreamChunk> {
                yield { choices: [{ delta: { role: "assistant", content: null }, finish_reason: null }] };
                yield {
                  choices: [{ delta: {}, finish_reason: "stop" }],
                  usage: { prompt_tokens: 10, completion_tokens: 0, total_tokens: 10 },
                };
              }
              for await (const ev of streamResponse(emptyChat(), info.id, 10)) {
                mapperEvents.push(ev);
              }
            }
          } catch (err) {
            mapperErr = err instanceof Error ? err.message : String(err);
          }

          if (!mapperErr || !/without any content blocks/.test(mapperErr)) {
            return {
              status: "FAIL",
              summary: mapperErr
                ? `Unexpected error on contentless stream: ${mapperErr}`
                : `Contentless stream silently emitted ${mapperEvents.length} events (${mapperEvents.map((e) => e.type).join(", ")})`,
              details: { mapperEvents, mapperErr },
            };
          }
          if (mapperEvents.length > 0) {
            return {
              status: "FAIL",
              summary: `Contentless stream emitted ${mapperEvents.length} events before throwing`,
              details: { mapperEvents, mapperErr },
            };
          }

          // 2) Live tight-budget probe (max_tokens=1): reasoning models spend the 1 token
          //    on internal reasoning and return delta.content=null, which must also throw
          //    instead of yielding a contentless message_start/message_stop envelope;
          //    non-reasoning models may emit a 1-token visible block, which is also valid.
          let liveNote = "";
          try {
            const { events } = await executeStream(
              {
                model: info.id,
                max_tokens: 1,
                messages: [{ role: "user", content: "Explain quantum chromodynamics in detail." }],
              },
              info,
            );
            const hasContentBlock = events.some((e) => e.type === "content_block_start");
            if (!hasContentBlock) {
              return {
                status: "FAIL",
                summary: `Live max_tokens=1 stream yielded ${events.length} events with zero content blocks`,
                details: { events },
              };
            }
            liveNote = `live max_tokens=1 emitted valid content block (${events.length} events)`;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (/without any content blocks/.test(msg)) {
              liveNote = "live max_tokens=1 reasoning-only stream surfaced error as expected";
            } else if (err instanceof CopilotRequestError && err.status === 400) {
              // Some models enforce a minimum max_tokens > 1 (e.g. min 16 on /responses).
              liveNote = `live max_tokens=1 rejected by upstream (HTTP 400); mapper guard verified`;
            } else {
              return {
                status: "WARN",
                summary: `Mapper guard passed, but live max_tokens=1 threw unexpected error: ${msg.slice(0, 120)}`,
                details: { liveError: msg },
              };
            }
          }

          return {
            status: "PASS",
            summary: `Contentless stream rejected cleanly (0 events leaked); ${liveNote}`,
            details: { mapperErr, liveNote },
          };
        },
      ),
    );
  }

  // 21. Streaming WebSearch emulation (matches Claude Code's actual streaming path)
  if (shouldRun("web_search")) {
    if (skipSearch) {
      results.push({
        id: "web_search",
        category: "Server Tools",
        name: "Streaming WebSearch emulation loop",
        status: "SKIP",
        durationMs: 0,
        summary: "Skipped via --skip-search",
      });
    } else {
      results.push(
        await runScenario("web_search", "Server Tools", "Streaming WebSearch emulation loop", async () => {
          const config = loadConfig();
          const logger = new Logger({ level: "error", dir: config.logDir });
          try {
            const events: AnthropicStreamEvent[] = [];
            for await (const ev of runAndStreamWebSearch({
              inbound: {
                model: info.id,
                max_tokens: PROBE_MAX_TOKENS,
                stream: true,
                tools: [
                  {
                    type: "web_search_20250305",
                    name: "web_search",
                    input_schema: {},
                  } as never,
                ],
                messages: [{ role: "user", content: "Search the web for the official TypeScript website URL." }],
              },
              endpoint: info.endpoint,
              config: { ...config.search, maxUses: 1, maxResults: 3 },
              signal: new AbortController().signal,
              logger,
            })) {
              events.push(ev);
            }
            const issues = validateSseLifecycle(events);
            if (issues.length > 0) {
              return { status: "FAIL", summary: `WebSearch SSE lifecycle issues: ${issues.join("; ")}` };
            }
            const hasServerTool = events.some(
              (e) => e.type === "content_block_start" && e.content_block.type === "server_tool_use",
            );
            const hasResult = events.some(
              (e) => e.type === "content_block_start" && e.content_block.type === "web_search_tool_result",
            );
            if (hasServerTool && hasResult) {
              return {
                status: "PASS",
                summary: `Streamed ${events.length} SSE events with server_tool_use + web_search_tool_result`,
              };
            }
            return {
              status: "WARN",
              summary: `Streamed ${events.length} SSE events cleanly, but model answered directly without calling web_search`,
            };
          } finally {
            await teardownBrowser().catch(() => {});
          }
        }),
      );
    }
  }

  const passed = results.filter((r) => r.status === "PASS").length;
  const failed = results.filter((r) => r.status === "FAIL").length;
  const warned = results.filter((r) => r.status === "WARN").length;
  const skipped = results.filter((r) => r.status === "SKIP").length;

  const coreFailed = results.some(
    (r) =>
      r.status === "FAIL" &&
      ["catalog_resolution", "basic_non_stream", "basic_stream", "tool_roundtrip"].includes(r.id),
  );
  const verdict: EvalReport["summary"]["verdict"] = coreFailed
    ? "UNSUPPORTED"
    : failed > 0
      ? "PARTIAL"
      : "SUPPORTED";

  const report: EvalReport = {
    timestamp: new Date().toISOString(),
    requestedModel,
    modelSource,
    configuredModel,
    resolvedModel: info,
    claudeSettingsModel: withClaudeCode1mSuffix(info.id, maxIn),
    endpoint: info.endpoint,
    ...(only ? { filter: [...only] } : {}),
    summary: { total: results.length, passed, failed, warned, skipped, verdict },
    results,
  };

  console.log(JSON.stringify(report, null, 2));
}

main().catch((err) => {
  console.error(formatError(err));
  process.exit(1);
});
