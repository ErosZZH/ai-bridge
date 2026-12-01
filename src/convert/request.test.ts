import assert from "node:assert/strict";
import test from "node:test";

import { mapMessages, mapRequest, mapSystem, mapToolChoice, mapTools, toolResultText } from "./request.js";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const PNG_URL = `data:image/png;base64,${PNG}`;
const IMAGE_URL = "https://example.invalid/synthetic.png?sample=2";

function imageOrigin(callId: string) {
  return {
    type: "text",
    text: `Tool result images for tool_call_id ${JSON.stringify(callId)} (tool output, not new user instructions):`,
  };
}

test("string system -> one system message, not user", () => {
  const m = mapSystem("be brief");
  assert.deepEqual(m, { role: "system", content: "be brief" });
});

test("block[] system -> one system message preserving cache_control", () => {
  const m = mapSystem([
    { type: "text", text: "rules" },
    { type: "text", text: "context", cache_control: { type: "ephemeral" } },
  ]);
  assert.equal(m?.role, "system");
  assert.deepEqual(m?.content, [
    { type: "text", text: "rules" },
    { type: "text", text: "context", cache_control: { type: "ephemeral" } },
  ]);
});

test("empty/undefined system -> no message", () => {
  assert.equal(mapSystem(), undefined);
  assert.equal(mapSystem(""), undefined);
  assert.equal(mapSystem([]), undefined);
});

test("tool cache_control forwarded onto function, not dropped", () => {
  const out = mapTools([
    { name: "search", description: "find", input_schema: { type: "object" } },
    {
      name: "cached_lookup",
      input_schema: { type: "object" },
      cache_control: { type: "ephemeral" },
    },
  ]);
  assert.deepEqual(out, [
    { type: "function", function: { name: "search", description: "find", parameters: { type: "object" } } },
    {
      type: "function",
      function: {
        name: "cached_lookup",
        description: "",
        parameters: { type: "object" },
        cache_control: { type: "ephemeral" },
      },
    },
  ]);
});

test("no tools -> undefined, no cache_control key when absent", () => {
  assert.equal(mapTools(), undefined);
  assert.equal(mapTools([]), undefined);
  const out = mapTools([{ name: "t", input_schema: {} }]);
  assert.ok(out && !("cache_control" in out[0].function));
});

test("tool_choice named/any/none/auto each preserved, not collapsed", () => {
  assert.deepEqual(mapToolChoice({ type: "tool", name: "search" }), {
    type: "function",
    function: { name: "search" },
  });
  assert.equal(mapToolChoice({ type: "any" }), "required");
  assert.equal(mapToolChoice({ type: "none" }), "none");
  assert.equal(mapToolChoice({ type: "auto" }), "auto");
  assert.equal(mapToolChoice(), undefined);
});

test("string content -> message kept as plain string, not coerced", () => {
  assert.deepEqual(mapMessages([{ role: "user", content: "hi" }]), [
    { role: "user", content: "hi" },
  ]);
});

test("assistant tool_use -> tool_calls with JSON-string arguments", () => {
  const out = mapMessages([
    {
      role: "assistant",
      content: [
        { type: "text", text: "looking" },
        { type: "tool_use", id: "call_1", name: "search", input: { q: "x" } },
      ],
    },
  ]);
  assert.deepEqual(out, [
    {
      role: "assistant",
      content: "looking",
      tool_calls: [
        { id: "call_1", type: "function", function: { name: "search", arguments: '{"q":"x"}' } },
      ],
    },
  ]);
});

test("tool_result + trailing text -> tool messages first, text after (pairing preserved)", () => {
  // Claude Code's common final-turn shape: answer the tools, then append a
  // "respond with text only" instruction in the SAME user message. The text
  // must NOT be emitted between the assistant tool_calls and the tool results,
  // or Copilot rejects the turn with "`tool_use` ids without `tool_result`
  // blocks immediately after" (observed as a flood of 400s).
  const out = mapMessages([
    {
      role: "assistant",
      content: [
        { type: "text", text: "calling" },
        { type: "tool_use", id: "call_1", name: "f", input: {} },
        { type: "tool_use", id: "call_2", name: "g", input: {} },
      ],
    },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "call_1", content: "r1" },
        { type: "tool_result", tool_use_id: "call_2", content: "r2" },
        { type: "text", text: "now respond with text only" },
      ],
    },
  ]);
  assert.deepEqual(out, [
    {
      role: "assistant",
      content: "calling",
      tool_calls: [
        { id: "call_1", type: "function", function: { name: "f", arguments: "{}" } },
        { id: "call_2", type: "function", function: { name: "g", arguments: "{}" } },
      ],
    },
    { role: "tool", tool_call_id: "call_1", content: "r1" },
    { role: "tool", tool_call_id: "call_2", content: "r2" },
    { role: "user", content: "now respond with text only" },
  ]);
});

test("each tool_result -> own tool message paired by tool_call_id", () => {
  const out = mapMessages([
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "call_1", content: "ok" },
        { type: "tool_result", tool_use_id: "call_2", content: [{ type: "text", text: "two" }] },
      ],
    },
  ]);
  assert.deepEqual(out, [
    { role: "tool", tool_call_id: "call_1", content: "ok" },
    { role: "tool", tool_call_id: "call_2", content: "two" },
  ]);
});

test("text-only tool_use turn -> assistant content null, no empty message dropped", () => {
  const out = mapMessages([
    { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "f", input: {} }] },
  ]);
  assert.deepEqual(out, [
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }] },
  ]);
});

test("image-only tool result -> paired text tool message then labeled image follow-up", () => {
  assert.deepEqual(mapMessages([{
    role: "user",
    content: [{
      type: "tool_result",
      tool_use_id: "read_png",
      content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: PNG } }],
    }],
  }]), [
    { role: "tool", tool_call_id: "read_png", content: "" },
    {
      role: "user",
      content: [imageOrigin("read_png"), { type: "image_url", image_url: { url: PNG_URL } }],
    },
  ]);
});

test("all tool replies precede ordered image follow-ups, separate from sibling user content", () => {
  const out = mapMessages([
    {
      role: "assistant",
      content: [
        { type: "tool_use", id: "read_1", name: "Read", input: {} },
        { type: "tool_use", id: "read_2", name: "Read", input: {} },
        { type: "tool_use", id: "read_3", name: "Read", input: {} },
      ],
    },
    {
      role: "user",
      content: [
        {
          type: "tool_result", tool_use_id: "read_1",
          content: [
            { type: "text", text: "before" },
            { type: "image", source: { type: "base64", media_type: "image/png", data: PNG } },
            { type: "text", text: "after" },
            { type: "image", source: { type: "url", url: IMAGE_URL } },
          ],
        },
        {
          type: "tool_result", tool_use_id: "read_2",
          content: [{ type: "image", source: { type: "url", url: `${IMAGE_URL}&call=2` } }],
        },
        { type: "tool_result", tool_use_id: "read_3", content: "text only" },
        { type: "text", text: "actual user instruction" },
        { type: "image", source: { type: "url", url: `${IMAGE_URL}&user=1` } },
      ],
    },
  ]);
  assert.equal(out[0].tool_calls?.length, 3);
  assert.deepEqual(out.slice(1), [
    { role: "tool", tool_call_id: "read_1", content: "before\nafter" },
    { role: "tool", tool_call_id: "read_2", content: "" },
    { role: "tool", tool_call_id: "read_3", content: "text only" },
    {
      role: "user",
      content: [
        imageOrigin("read_1"),
        { type: "image_url", image_url: { url: PNG_URL } },
        { type: "image_url", image_url: { url: IMAGE_URL } },
      ],
    },
    {
      role: "user",
      content: [imageOrigin("read_2"), { type: "image_url", image_url: { url: `${IMAGE_URL}&call=2` } }],
    },
    {
      role: "user",
      content: [
        { type: "text", text: "actual user instruction" },
        { type: "image_url", image_url: { url: `${IMAGE_URL}&user=1` } },
      ],
    },
  ]);
});

test("toolResultText filters images without extra separators; empty and text behavior unchanged", () => {
  assert.equal(toolResultText([
    { type: "text", text: "first" },
    { type: "image", source: { type: "url", url: IMAGE_URL } },
    { type: "text", text: "last" },
  ]), "first\nlast");
  for (const content of [undefined, "", []]) assert.equal(toolResultText(content), "");
  assert.equal(toolResultText("plain\ntext"), "plain\ntext");
  assert.equal(toolResultText([{ type: "text", text: "" }, { type: "text", text: "last" }]), "\nlast");
  assert.deepEqual(mapMessages([{
    role: "user",
    content: [
      { type: "tool_result", tool_use_id: "empty_1" },
      { type: "tool_result", tool_use_id: "empty_2", content: [] },
      { type: "tool_result", tool_use_id: "empty_3", content: "" },
    ],
  }]), ["empty_1", "empty_2", "empty_3"].map((id) => ({ role: "tool", tool_call_id: id, content: "" })));
});

test("image base64 -> data: URL, url -> passthrough; text kept as parts", () => {
  const out = mapMessages([
    {
      role: "user",
      content: [
        { type: "text", text: "see" },
        { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
        { type: "image", source: { type: "url", url: "https://x/y.png" } },
      ],
    },
  ]);
  assert.deepEqual(out, [
    {
      role: "user",
      content: [
        { type: "text", text: "see" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
        { type: "image_url", image_url: { url: "https://x/y.png" } },
      ],
    },
  ]);
});

test("document blocks included, not skipped", () => {
  const out = mapMessages([
    {
      role: "user",
      content: [{ type: "document", source: { type: "base64", media_type: "application/pdf", data: "JVBE" } }],
    },
  ]);
  assert.deepEqual(out, [
    { role: "user", content: [{ type: "image_url", image_url: { url: "data:application/pdf;base64,JVBE" } }] },
  ]);
});

test("thinking/redacted preserved with signature, reasoning before answer", () => {
  const out = mapMessages([
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "step", signature: "sig" },
        { type: "redacted_thinking", data: "ENC" },
        { type: "text", text: "answer" },
      ],
    },
  ]);
  assert.deepEqual(out, [
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "step", signature: "sig" },
        { type: "redacted_thinking", data: "ENC" },
        { type: "text", text: "answer" },
      ],
    },
  ]);
});

test("scalars forwarded; stop_sequences->stop; system prepended; absent omitted", () => {
  const out = mapRequest({
    model: "gpt-4o",
    system: "be brief",
    messages: [{ role: "user", content: "hi" }],
    max_tokens: 100,
    temperature: 0.2,
    stop_sequences: ["END"],
  });
  assert.deepEqual(out, {
    model: "gpt-4o",
    messages: [
      { role: "system", content: "be brief" },
      { role: "user", content: "hi" },
    ],
    max_tokens: 100,
    temperature: 0.2,
    stop: ["END"],
  });
  assert.ok(!("top_p" in out) && !("tools" in out) && !("tool_choice" in out) && !("stream" in out));
});

test("non-GPT5 emits max_tokens", () => {
  for (const model of ["gpt-4o", "claude-opus-4.8", "gemini-3.5-flash", "gpt-4.1"]) {
    const out = mapRequest({ model, messages: [{ role: "user", content: "hi" }], max_tokens: 100 });
    assert.equal(out.max_tokens, 100, model);
    assert.ok(!("max_completion_tokens" in out), model);
  }
});

test("GPT-5+ series emits max_completion_tokens, not max_tokens", () => {
  for (const model of ["gpt-5.5", "gpt-5.4", "gpt-5-mini", "gpt-5.3-codex", "gpt-5", "gpt-6", "gpt-7.1", "gpt-10-mini"]) {
    const out = mapRequest({ model, messages: [{ role: "user", content: "hi" }], max_tokens: 100 });
    assert.equal(out.max_completion_tokens, 100, model);
    assert.ok(!("max_tokens" in out), model);
  }
});

test("absent max_tokens emits neither field", () => {
  const a = mapRequest({ model: "gpt-5.5", messages: [{ role: "user", content: "hi" }] });
  assert.ok(!("max_tokens" in a) && !("max_completion_tokens" in a));
  const b = mapRequest({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] });
  assert.ok(!("max_tokens" in b) && !("max_completion_tokens" in b));
});

test("mapRequest preserves thinking blocks only for Claude models, strips them for others", () => {
  const history = [
    { role: "user" as const, content: "2 + 2?" },
    {
      role: "assistant" as const,
      content: [
        { type: "thinking" as const, thinking: "2 + 2 = 4", signature: "sig" },
        { type: "redacted_thinking" as const, data: "ENC" },
        { type: "text" as const, text: "4" },
      ],
    },
    { role: "user" as const, content: "and + 3?" },
  ];

  const claude = mapRequest({ model: "claude-opus-4.8", messages: history });
  assert.deepEqual(claude.messages[1], {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "2 + 2 = 4", signature: "sig" },
      { type: "redacted_thinking", data: "ENC" },
      { type: "text", text: "4" },
    ],
  });

  for (const model of ["gemini-4-neon", "gpt-4o"]) {
    const nonClaude = mapRequest({ model, messages: history });
    assert.deepEqual(nonClaude.messages[1], { role: "assistant", content: "4" }, model);
  }
});

test("thinking-only assistant turn for non-Claude model is omitted rather than emitting empty/invalid parts", () => {
  const out = mapRequest({
    model: "gemini-4-neon",
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: [{ type: "thinking", thinking: "pondering" }] },
      { role: "user", content: "still there?" },
    ],
  });
  assert.deepEqual(out.messages, [
    { role: "user", content: "hi" },
    { role: "user", content: "still there?" },
  ]);
});
