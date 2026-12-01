# ai-bridge Feature & Model-Specific Audit Checklist

Use this reference during the **Code Audit** phase of `model-eval` to inspect every place in `ai-bridge` where behavior branches on model ID, vendor, endpoint, or family.

## 1. Model Resolution & Catalog (`src/copilot/models.ts`)
- **`isChatModel`**: Requires `object === "model"` (if present), `capabilities.type === "chat"` (if present), and `supported_endpoints` containing `/chat/completions` or `/responses` (or omitted).
- **`modelEndpoint`**: Prefers `/chat/completions` whenever present; falls back to `/responses` only when `/chat/completions` is absent.
  - *Check*: Does the target model advertise `/chat/completions`, `/responses`, or both? If it fails on `/chat/completions` (e.g. rejects certain params) while also advertising `/responses`, that's a routing candidate.
- **`CLAUDE_MODEL_ALIASES`**: Maps hyphenated Anthropic canonical IDs (`claude-opus-4-8`, `claude-haiku-4-5-20251001`, etc.) to Copilot dot-style IDs (`claude-opus-4.8`).
  - *Check*: If evaluating a new Claude model, is its hyphenated/dated alias in `CLAUDE_MODEL_ALIASES`?
- **`[1m]` suffix stripping**: `requested.replace(/\[1m\]$/, "")` strips Claude Code's 1M suffix before catalog lookup.

## 2. Claude Code Configuration (`src/claude-config.ts`)
- **`withClaudeCode1mSuffix`**: Appends `[1m]` when `maxInputTokens` is strictly between `800_000` and `1_500_000` (`CLAUDE_CODE_1M_BAND_LOW` / `HIGH`).
  - *Check*: Does the target model have a ~1M window (or 2M+ window that falls outside the 800k–1.5M band)?
- **`readConfiguredModel` & `withConfiguredModel`** (`src/server/routes/messages.ts:100`): Inbound `/v1/messages` requests are pinned to `ANTHROPIC_MODEL` in `~/.claude/settings.json` when configured. This is why `eval_model.ts` calls `convert/` + `copilot/` directly when evaluating a non-configured model.

## 3. Chat Completions Request Conversion (`src/convert/request.ts`)
- **`isGpt5(model)`** (`/^gpt-5(\.|-|$)/i`): Emits `max_completion_tokens` instead of `max_tokens`.
  - *Check*: Does the target model (e.g. GPT-6, o-series, or a new reasoning model) reject `max_tokens` and require `max_completion_tokens`?
- **Gemini schema normalization** (`/^gemini-/i`): Runs `normalizeGeminiSchema(tool.function.parameters)` (`src/convert/gemini-schema.ts`) to repair `prefixItems`, MCP array-level `enum`, and `anyOf`/`oneOf` with parent `required` + `type: "object"`.
  - *Check*: Does the target model reject JSON Schema constructs that `normalizeGeminiSchema` doesn't handle (or is it a Gemini-family model with a different ID prefix)?
- **Scalars**: `temperature`, `top_p`, `stop_sequences` -> `stop`.
  - *Check*: Some reasoning models reject `temperature`, `top_p`, or `stop` (HTTP 400).
- **Cache control**: `cache_control: { type: "ephemeral" }` forwarded on system text blocks and tool function definitions.
  - *Check*: Does upstream accept or reject `cache_control` on system parts or tool definitions?
- **Thinking replay**: `thinking` and `redacted_thinking` blocks in assistant history are emitted as typed content parts (`{ type: "thinking", thinking, signature? }`) only for Claude models (`isClaude(req.model)`); non-Claude models strip them so `/chat/completions` backends don't reject non-`text`/`image_url` part types with HTTP 400.
  - *Check*: Verify `thinking_replay` passes for both Claude and non-Claude models.
- **Tool results + images**: `tool_result` blocks become `role: "tool"` messages emitted *before* any companion user text/media. Images inside `tool_result` become a follow-up `role: "user"` multimodal message.

## 4. Responses API Conversion (`src/convert/responses.ts`)
- Used when `info.endpoint === "responses"`.
- Maps `system` -> `instructions`, `messages` -> `input[]`, `tools` -> flat `{ type: "function", name, description, parameters, strict }`, `max_tokens` -> `max_output_tokens`.
- `createResponsesConversionContext(req)` tracks `advertisedToolNames` so invented tool names don't escape as `tool_use`.
- *Check*: Does the model accept `temperature`, `top_p`, `strict`, optional tool arguments, `input_image` inside `function_call_output`, and streaming semantic events (`response.output_text.delta`, `response.function_call_arguments.delta`, `response.completed`)?

## 5. Response, Multimodal & Streaming Conversion (`src/convert/response.ts` & `src/convert/responses.ts`)
- **Usage accounting**: `input_tokens = Math.max(0, prompt_tokens - cached_tokens - cache_creation_input_tokens)` to prevent double-counting in Claude Code.
  - *Check*: Verify `input_tokens + cache_read_input_tokens + cache_creation_input_tokens === raw_prompt_tokens` on live responses (both non-stream and streaming `message_delta`).
- **Multimodal input**:
  - User `image` -> `image_url` (chat) or `input_image` (responses).
  - `tool_result` `image` -> follow-up `role: "user"` multimodal message (chat) or inline `input_image` inside `function_call_output` (responses).
  - `document` (e.g. PDF / text): pre-resolved by `resolveRequestDocuments()` (`src/convert/document.ts`) before request mapping — `text/*` decodes to UTF-8 text; `application/pdf` extracts text via `unpdf` by default and falls back to rendering pages to PNG images via headless Chrome + `unpdf/pdfjs` for scanned/image-only PDFs. Works uniformly across both `/chat/completions` and `/responses`.
- **Multimodal / rich output**:
  - `mapResponse` (`src/convert/response.ts:318`) assumes `message.content` is a `string | null`. If a model returns array-shaped `message.content` (e.g. mixed text/image parts on `/chat/completions`), `mapResponse` would pass the raw array into `{ type: "text", text: ... }`.
  - `mapResponsesResponse` (`src/convert/responses.ts:320-335`) only reads `output_text` inside `message` items and `function_call` items; any image-generation or non-text output items are ignored.
- **Stop reasons**: `stop` / `content_filter` -> `end_turn`, `length` -> `max_tokens`, `tool_calls` -> `tool_use` (and presence of tool calls overrides `finish_reason: "stop"`).
- **Streaming**: Lazy `message_start` seeded with `inputTokensEstimate`, balanced `content_block_start`/`delta`/`stop`, `message_delta`, `message_stop`. Parallel tool call argument fragments are keyed by `call.index` (chat) or correlated via `aliasesFor`/`resolveCall` (responses).

## 6. Local Token Counting (`src/server/tokens.ts`)
- **`family(vendor, model)`**:
  - `gemini` / `google` -> `@google/genai/tokenizer` (`LocalTokenizer(model)`)
  - `claude` / `anthropic` -> `char / 3.5`
  - `gpt` / `openai` / `o1` / `o3` -> `gpt-tokenizer` (`o200k_base`)
  - Anything else -> `char / 3.5` fallback
  - *Check*: Does the target model classify into the right family? (e.g. `o4`, `gpt-6`, or a new Gemini ID that `@google/genai` `LocalTokenizer` might not recognize — which falls back silently to `char / 3.5`).

## 7. Server Tools & Error Handling
- **WebSearch emulation (`src/search/websearch.ts`)**: Intercepts `web_search` / `web_search_*`, runs a tool loop over `chatCompletion` or `responsesCompletion` with a synthetic function tool, executes DuckDuckGo searches via Chrome, and emits `server_tool_use` + `web_search_tool_result`.
- **Error classification (`src/server/errors.ts`)**: `413` or `400` matching `/context|too long|too many tokens|maximum.*length|max_tokens/i` -> `invalid_request_error` (400).
