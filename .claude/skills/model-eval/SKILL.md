---
name: model-eval
description: Evaluate whether ai-bridge fully supports a target model (defaults to the currently configured model in ~/.claude/settings.json, or any specified Copilot model ID) by running live E2E compatibility tests and a static code audit across all ai-bridge features, request/response conversions, schemas, streaming, parallel tool calling, multimodal input/output (images & PDF), thinking replay, prompt caching, token usage accuracy, and streaming WebSearch. Use this skill whenever the user asks to evaluate, test, check, verify, or audit model support or compatibility in ai-bridge (e.g., "does ai-bridge support gemini-2.5-pro?", "eval current model", "run model-eval", "test if gpt-5.5 works with ai-bridge", "check all features for this model"), even if they don't explicitly name the skill.
---

# model-eval

Evaluate whether `ai-bridge` fully supports a given model across every conversion path, endpoint, parameter, and runtime scenario, combining **live E2E probes** with a **static code audit** of model-specific branches in `src/`.

## Workflow

### 1. Determine the target model
- If the user passed a model ID (e.g. `gemini-2.5-pro`, `gpt-5.5`, `claude-opus-4.8`), use that as `<model>`.
- Otherwise, default to the currently configured model: `eval_model.ts` automatically reads `ANTHROPIC_MODEL` from `~/.claude/settings.json` (stripping any `[1m]` suffix). Do not modify `~/.claude/settings.json` during evaluation.
- Why we run via `scripts/eval_model.ts` instead of curling `http://127.0.0.1:11500/v1/messages`: `src/server/routes/messages.ts` pins inbound `/v1/messages` requests to `readConfiguredModel()`. Calling `ai-bridge`'s own `convert/` + `copilot/` + `search/` + `server/tokens.ts` modules directly lets us test **any** model ID cleanly while exercising the exact same conversion and HTTP client code.

### 2. Run the live E2E evaluation suite
Run the bundled script from the `ai-bridge` repo root with a generous command timeout (e.g. `180000` ms — a full 21-scenario run including WebSearch takes ~90–120s):

```bash
node --import tsx .claude/skills/model-eval/scripts/eval_model.ts [model-id]
```

Options:
- Omit `[model-id]` to evaluate the currently configured model in `~/.claude/settings.json`.
- `--skip-search`: skip the headless Chrome WebSearch probe (only pass if the user asks for a quick run or Chrome is unavailable).
- `--only <id1,id2>`: run only `catalog_resolution` plus the named scenario IDs — ideal for fast (~5s) re-verification after fixing a specific failure.

The script outputs a JSON report covering **22 scenarios**:
1. `catalog_resolution` — exact Copilot `/models` lookup, endpoint selection (`/chat/completions` vs `/responses`), token limits, and model-family flags
2. `suffix_1m_resolution` — `[1m]` suffix stripping & `withClaudeCode1mSuffix` band check
3. `token_usage_accuracy` — local `countInputTokens()` vs real upstream prompt tokens (ratio check), silent tokenizer fallback detection (e.g. `@google/genai` `LocalTokenizer` falling back to `char/3.5`), and non-double-counting invariant (`input_tokens + cache_read + cache_creation === raw_prompt_tokens`)
4. `basic_non_stream` — non-streaming text completion, system prompt, and usage accounting
5. `default_max_tokens` — omitted `max_tokens` (verifies upstream accepts the catalog's `maxOutputTokens` ceiling injected by `withDefaultBudget`)
6. `basic_stream` — streaming SSE lifecycle (`message_start` -> balanced blocks -> `message_delta` -> `message_stop`), seeded `input_tokens` estimate, and non-zero final `message_delta` usage
7. `scalars` — `temperature`, `top_p`, `stop_sequences`
8. `cache_control` — 2-turn `cache_control: { type: "ephemeral" }` probe on a >2000-token prefix + tool definitions, checking cache-hit reporting and non-double-counting
9. `tool_roundtrip` — `tool_choice: { type: "tool", name }`, `tool_use` parsing, and `tool_result` + sibling text turn ordering
10. `tool_stream` — streaming `tool_use` with `input_json_delta` reassembly & `stop_reason === "tool_use"`
11. `parallel_tool_stream` — 2+ parallel streaming tool calls in one turn (verifies block isolation, unique IDs, and argument correlation on both `/chat/completions` and `/responses`)
12. `empty_arg_tool` — zero-argument tool call (`{}`)
13. `tool_choice_none` — `tool_choice: { type: "none" }` suppresses tool calls
14. `complex_tool_schema` — optional arguments, `prefixItems` tuple, array-level `enum`, `anyOf` with parent `required` (tests `normalizeGeminiSchema` & Responses `strict: false`)
15. `multimodal_image` — base64 PNG in user message (verifies actual vision comprehension: identifies red)
16. `tool_result_image` — base64 PNG inside `tool_result` (verifies vision comprehension through the follow-up user carrier on `/chat/completions` or inline `input_image` on `/responses`)
17. `document_pdf` — base64 PDF `document` block (verifies whether upstream reads PDF content through `ai-bridge`'s `document` mapping)
18. `multimodal_output` — rich/SVG output check & raw response content-shape inspection (flags if upstream returns array-shaped `message.content` or non-text output parts that `response.ts`/`responses.ts` would drop)
19. `thinking_replay` — replaying prior assistant `thinking` + `redacted_thinking` blocks in conversation history
20. `max_tokens_truncation` — small `max_tokens` maps to `stop_reason: "max_tokens"`
21. `empty_stream_error` — regression guard verifying that a contentless upstream stream (metadata/usage-only or reasoning-only `delta.content: null` on `max_tokens: 1`) throws instead of synthesizing a silent empty `message_start`/`message_stop` 200 completion
22. `web_search` — streaming WebSearch emulation (`runAndStreamWebSearch`: SSE lifecycle + `server_tool_use` + inline `web_search_tool_result`)

If the script fails due to missing Copilot credentials (`CopilotAuthError`), report that clearly and tell the user to run `ai-bridge login` first; still complete Step 3 (Static Code Audit) so the user gets useful analysis.

### 3. Perform the static code audit
Read `references/audit-checklist.md` and inspect the relevant branches in `src/` for the target model's family, vendor, ID, and endpoint:
- `src/copilot/models.ts`: `CLAUDE_MODEL_ALIASES`, `isChatModel`, `modelEndpoint`
- `src/claude-config.ts`: `withClaudeCode1mSuffix` band (800k–1.5M)
- `src/convert/request.ts`: `isGpt5` (`max_completion_tokens` vs `max_tokens`), `isClaude` (`preserveThinking`), `/^gemini-/i` (`normalizeGeminiSchema`), `cache_control`, `document` -> `image_url`, `tool_result` image follow-up
- `src/convert/response.ts` / `src/convert/responses.ts`: usage non-double-counting, non-text/multimodal output handling (`message.content` string vs array, `output[]` item types), streaming tool correlation
- `src/server/tokens.ts`: `family(vendor, model)` tokenizer classification and silent fallback behavior

### 4. Produce the compatibility report
Present a clear, structured Markdown report using this template:

```markdown
# ai-bridge Model Support Evaluation: `<model-id>`

**Verdict:** `SUPPORTED` | `PARTIAL` | `UNSUPPORTED`
**Target:** `<resolved-id>` (requested: `<requested>`, source: `configured` | `argument`)
**Catalog Info:** vendor=`<vendor>`, endpoint=`/<chat/completions|responses>`, maxPrompt=`<n>`, maxContext=`<n>`, maxOutput=`<n>`, Claude settings id=`<id or id[1m]>`

## Live E2E Matrix

| # | Category | Scenario | Status | Time | Notes |
|---|----------|----------|--------|------|-------|
| 1 | Catalog & Config | Model catalog resolution | PASS/FAIL/WARN/SKIP | ...ms | ... |
...

## Static Code Audit Findings
- **Endpoint routing:** ...
- **Parameter & schema handling:** (`isGpt5`, `isClaude`, `normalizeGeminiSchema`, `cache_control`, `thinking` replay, etc.)
- **Multimodal input & output:** (images, `tool_result` images, PDF `document` blocks, response content part shapes)
- **Tokenization & usage accuracy:** (`src/server/tokens.ts`, local vs upstream ratio, fallback status, cache non-double-counting)
- **Context window & `[1m]` suffix:** (`src/claude-config.ts`)

## Failures & Warnings (Root Causes)
*(Omit or state "None" if everything passed cleanly. For each FAIL or WARN, include the exact upstream error/status, which `src/` file and line is involved, whether it is an ai-bridge conversion bug or an upstream model limitation, and a concrete recommended fix.)*

## Summary & Recommendations
*(Actionable next steps — e.g. ready to use as-is, or specific code changes needed in `src/...` to achieve full support.)*
```

### 5. Fix-and-reverify loop (when the user asks to fix a failure)
When the user asks to fix a failed or warned scenario:
1. Fix the issue in `src/` and add unit test coverage in `src/**/*.test.ts`.
2. Run `npm run typecheck && npm test`.
3. Fast-verify the fixed scenario with `--only <scenario_id>`.
4. Run the full `eval_model.ts` suite to confirm no regressions, and remind the user to rebuild/reinstall (`npm run build` / `.\install.ps1` or `./install.sh`) so the running background service picks up the fix.

### Reporting discipline
- Report every scenario result faithfully — never hide a `FAIL` or `WARN` or downgrade a failure to a pass.
- Cite exact `file_path:line_number` references in the Static Code Audit and Root Causes sections so the user can jump straight to the code.
- Distinguish clearly between **ai-bridge conversion bugs** (fixable in `src/convert/` or `src/copilot/`) and **upstream model limitations** (e.g. a text-only model rejecting images, or Copilot's catalog not exposing the model).
