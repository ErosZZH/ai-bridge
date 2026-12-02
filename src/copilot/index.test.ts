import assert from "node:assert/strict";
import test from "node:test";

import { __setAuthDeps } from "../auth/index.js";
import {
  CopilotRequestError,
  __setCopilotDeps,
  chatCompletion,
  streamChatCompletion,
} from "./index.js";
import { AsyncQueue } from "./curlFetch.js";
import { __setResponsesDeps, streamResponsesCompletion } from "./responses.js";

const FAR_FUTURE = Math.floor(Date.now() / 1000) + 3600;

function authOk() {
  __setAuthDeps({
    readTokens: () => [{ token: "oauth-1", user: "rick" }],
    fetch: async () => json({ token: "copilot-bearer", expires_at: FAR_FUTURE }),
  });
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function sse(lines: string[]): Response {
  return new Response(lines.join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

test("chatCompletion parses usage incl cache fields", async () => {
  authOk();
  __setCopilotDeps({
    fetch: async () =>
      json({
        id: "chatcmpl-1",
        choices: [{ message: { content: "hi" } }],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 5,
          total_tokens: 105,
          prompt_tokens_details: { cached_tokens: 90 },
        },
      }),
  });
  const out = await chatCompletion({ model: "x", messages: [] });
  assert.equal(out.usage?.prompt_tokens, 100);
  assert.equal(out.usage?.prompt_tokens_details?.cached_tokens, 90);
});

test("streamChatCompletion reassembles a chunk split across reads", async () => {
  authOk();
  // first data line is split mid-JSON to exercise the line buffer
  __setCopilotDeps({
    fetch: async () =>
      sse([
        'data: {"choices":[{"delta":{"content":"hel',
        'lo"}}]}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":1,"total_tokens":4}}\n\n',
        "data: [DONE]\n\n",
      ]),
  });
  const chunks = [];
  for await (const c of streamChatCompletion({ model: "x", messages: [] })) chunks.push(c);
  assert.equal(chunks.length, 2);
  assert.equal((chunks[0].choices?.[0] as any).delta.content, "hello");
  assert.equal(chunks[1].usage?.total_tokens, 4);
});

test("401 triggers reauth then retry", async () => {
  authOk();
  let calls = 0;
  __setCopilotDeps({
    fetch: async () => {
      calls++;
      return calls === 1 ? json({ message: "expired" }, 401) : json({ id: "ok", choices: [] });
    },
  });
  const out = await chatCompletion({ model: "x", messages: [] });
  assert.equal(out.id, "ok");
  assert.equal(calls, 2);
});

test("non-401 error surfaces status + body", async () => {
  authOk();
  __setCopilotDeps({ fetch: async () => json({ error: "too long" }, 413) });
  await assert.rejects(
    chatCompletion({ model: "x", messages: [] }),
    (e: CopilotRequestError) => e.status === 413,
  );
});

test("AsyncQueue rejects a waiting reader when end(error) is called", async () => {
  const q = new AsyncQueue();
  const pending = q.read();
  q.end(new Error("connection reset by peer"));
  await assert.rejects(pending, /connection reset by peer/);
});

test("AsyncQueue drains buffered chunks before rejecting with end(error)", async () => {
  const q = new AsyncQueue();
  q.push(new Uint8Array([1, 2]));
  q.end(new Error("mid-stream failure"));
  const first = await q.read();
  assert.equal(first.done, false);
  assert.deepEqual([...first.value], [1, 2]);
  await assert.rejects(q.read(), /mid-stream failure/);
});

test("streamChatCompletion propagates mid-stream reader errors while parked in read()", async () => {
  authOk();
  const q = new AsyncQueue();
  let signalReadEntered!: () => void;
  const readEntered = new Promise<void>((resolve) => {
    signalReadEntered = resolve;
  });
  let canceled = false;
  __setCopilotDeps({
    fetch: async () =>
      ({
        ok: true,
        status: 200,
        statusText: "OK",
        body: {
          getReader: () => ({
            read: () => {
              const p = q.read();
              signalReadEntered();
              return p;
            },
            cancel: async () => {
              canceled = true;
            },
            releaseLock: () => {},
          }),
        },
      }) as unknown as Response,
  });

  const iter = streamChatCompletion({ model: "x", messages: [] });
  const nextPromise = iter.next();
  await readEntered;
  q.end(new Error("upstream socket closed"));
  await assert.rejects(nextPromise, /upstream socket closed/);
  assert.equal(canceled, true);
});

test("streamResponsesCompletion propagates mid-stream reader errors while parked in read()", async () => {
  authOk();
  const q = new AsyncQueue();
  let signalReadEntered!: () => void;
  const readEntered = new Promise<void>((resolve) => {
    signalReadEntered = resolve;
  });
  let canceled = false;
  __setResponsesDeps({
    fetch: async () =>
      ({
        ok: true,
        status: 200,
        statusText: "OK",
        body: {
          getReader: () => ({
            read: () => {
              const p = q.read();
              signalReadEntered();
              return p;
            },
            cancel: async () => {
              canceled = true;
            },
            releaseLock: () => {},
          }),
        },
      }) as unknown as Response,
  });

  const iter = streamResponsesCompletion({ model: "x", input: [] });
  const nextPromise = iter.next();
  await readEntered;
  q.end(new Error("responses socket closed"));
  await assert.rejects(nextPromise, /responses socket closed/);
  assert.equal(canceled, true);
});

test("streamChatCompletion flushes a final data line without a trailing newline", async () => {
  authOk();
  __setCopilotDeps({
    fetch: async () => sse(['data: {"choices":[{"delta":{"content":"tail"}}]}']),
  });
  const chunks = [];
  for await (const c of streamChatCompletion({ model: "x", messages: [] })) chunks.push(c);
  assert.equal(chunks.length, 1);
  assert.equal((chunks[0].choices?.[0] as any).delta.content, "tail");
});

test("streamResponsesCompletion flushes a final data line without a trailing newline", async () => {
  authOk();
  __setResponsesDeps({
    fetch: async () => sse(['data: {"type":"response.output_text.delta","delta":"tail"}']),
  });
  const events = [];
  for await (const e of streamResponsesCompletion({ model: "x", input: [] })) events.push(e);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "response.output_text.delta");
  assert.equal(events[0].delta, "tail");
});

test("streamChatCompletion throws CopilotRequestError on empty, non-SSE, malformed, or inline-error 200 streams", async () => {
  authOk();
  __setCopilotDeps({ fetch: async () => sse([]) });
  await assert.rejects(
    async () => {
      for await (const _ of streamChatCompletion({ model: "x", messages: [] })) {
        // empty
      }
    },
    (e: CopilotRequestError) =>
      e instanceof CopilotRequestError && /before any data was received/.test(e.message),
  );

  __setCopilotDeps({
    fetch: async () => sse(['{"error":{"message":"upstream overloaded"}}\n']),
  });
  await assert.rejects(
    async () => {
      for await (const _ of streamChatCompletion({ model: "x", messages: [] })) {
        // non-SSE body
      }
    },
    (e: CopilotRequestError) =>
      e instanceof CopilotRequestError &&
      /non-SSE body/.test(e.message) &&
      e.body.includes("upstream overloaded"),
  );

  __setCopilotDeps({
    fetch: async () => sse(['data: {"choices":[{"delta":']),
  });
  await assert.rejects(
    async () => {
      for await (const _ of streamChatCompletion({ model: "x", messages: [] })) {
        // truncated JSON
      }
    },
    (e: CopilotRequestError) =>
      e instanceof CopilotRequestError &&
      /malformed JSON/.test(e.message) &&
      e.body === '{"choices":[{"delta":',
  );

  __setCopilotDeps({
    fetch: async () => sse(['data: {"error":{"message":"rate limited"}}\n\n']),
  });
  await assert.rejects(
    async () => {
      for await (const _ of streamChatCompletion({ model: "x", messages: [] })) {
        // inline error payload
      }
    },
    (e: CopilotRequestError) =>
      e instanceof CopilotRequestError && /rate limited/.test(e.message),
  );
});

test("streamResponsesCompletion throws CopilotRequestError on empty, non-SSE, or malformed 200 streams", async () => {
  authOk();
  __setResponsesDeps({ fetch: async () => sse([]) });
  await assert.rejects(
    async () => {
      for await (const _ of streamResponsesCompletion({ model: "x", input: [] })) {
        // empty
      }
    },
    (e: CopilotRequestError) =>
      e instanceof CopilotRequestError && /before any data was received/.test(e.message),
  );

  __setResponsesDeps({
    fetch: async () => sse(['data: {"type":"response.output_text.delta"']),
  });
  await assert.rejects(
    async () => {
      for await (const _ of streamResponsesCompletion({ model: "x", input: [] })) {
        // truncated JSON
      }
    },
    (e: CopilotRequestError) =>
      e instanceof CopilotRequestError &&
      /malformed JSON/.test(e.message) &&
      e.body === '{"type":"response.output_text.delta"',
  );
});
