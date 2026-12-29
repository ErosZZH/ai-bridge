import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  CopilotAuthError,
  type GitHubToken,
  __setAuthDeps,
  getCopilotToken,
  getGitHubToken,
  reauthCopilotToken,
  readGitHubTokens,
} from "./index.js";
import { COPILOT_CLIENT_ID } from "./device.js";

const FAR_FUTURE = Math.floor(Date.now() / 1000) + 3600;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("getCopilotToken exchanges the disk token and parses fields", async () => {
  let calls = 0;
  __setAuthDeps({
    readTokens: () => [{ token: "oauth-1", user: "rick" }],
    fetch: async () => {
      calls++;
      return jsonResponse({
        token: "copilot-1",
        expires_at: FAR_FUTURE,
        endpoints: { api: "https://api.example.com" },
      });
    },
  });

  const t = await getCopilotToken();
  assert.equal(t.token, "copilot-1");
  assert.equal(t.endpoint, "https://api.example.com");
  assert.equal(calls, 1);

  await getCopilotToken();
  assert.equal(calls, 1, "fresh token is cached, no second exchange");
});

test("getCopilotToken refreshes once expired", async () => {
  const exp = Math.floor(Date.now() / 1000) + 60; // inside the 120s skew → stale
  let calls = 0;
  __setAuthDeps({
    readTokens: () => [{ token: "oauth-1", user: "rick" }],
    fetch: async () => {
      calls++;
      return jsonResponse({ token: `copilot-${calls}`, expires_at: exp });
    },
  });

  const a = await getCopilotToken();
  const b = await getCopilotToken();
  assert.notEqual(a.token, b.token);
  assert.equal(calls, 2, "stale token forces re-exchange");
});

test("refresh after days idle uses updated disk credentials and shares the exchange", async (t) => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: start });
  let disk: GitHubToken[] = [{ token: "oauth-old", user: "rick" }];
  const used: string[] = [];
  __setAuthDeps({
    readTokens: () => disk,
    fetch: async (_url, init) => {
      used.push((init?.headers as Record<string, string>).Authorization);
      return jsonResponse({
        token: `copilot-${used.length}`,
        expires_at: Math.floor(Date.now() / 1000) + 3600,
      });
    },
  });
  await getCopilotToken();
  disk = [{ token: "oauth-new", user: "rick" }];
  t.mock.timers.setTime(start + 7 * 24 * 3600 * 1000);

  const results = await Promise.all([getCopilotToken(), getCopilotToken(), getCopilotToken()]);
  assert.deepEqual(used, ["Bearer oauth-old", "Bearer oauth-new"]);
  assert.ok(results.every((result) => result.token === "copilot-2"));
});

test("rejected credentials give a login hint and recover after an external login", async () => {
  let disk: GitHubToken[] = [{ token: "oauth-rejected", user: "rick" }];
  __setAuthDeps({
    readTokens: () => disk,
    fetch: async (_url, init) => {
      const auth = (init?.headers as Record<string, string>).Authorization;
      return auth === "Bearer oauth-new"
        ? jsonResponse({ token: "copilot-new", expires_at: FAR_FUTURE })
        : jsonResponse({ message: "Bad credentials" }, 401);
    },
  });
  await assert.rejects(getCopilotToken(), (err: CopilotAuthError) => {
    assert.equal(err.status, 401);
    assert.match(err.message, /ai-bridge login/);
    assert.match(err.message, /no restart/i);
    return true;
  });
  disk = [{ token: "oauth-new", user: "rick" }];
  assert.equal((await getCopilotToken()).token, "copilot-new");
});

test("reads and deduplicates credentials across all files and directories", () => {
  const root = mkdtempSync(join(tmpdir(), "ai-bridge-sources-"));
  const dirs = [join(root, "local"), join(root, "roaming")];
  try {
    for (const dir of dirs) mkdirSync(dir);
    const write = (dir: string, file: string, token: string) =>
      writeFileSync(join(dir, file), JSON.stringify({
        "github.com": { oauth_token: token, user: "rick" },
      }));
    write(dirs[0], "apps.json", "oauth-stale");
    write(dirs[0], "hosts.json", "oauth-hosts");
    write(dirs[1], "apps.json", "oauth-stale");
    write(dirs[1], "hosts.json", "oauth-roaming");
    assert.deepEqual(readGitHubTokens(dirs).map((token) => token.token), [
      "oauth-stale", "oauth-hosts", "oauth-roaming",
    ]);
    writeFileSync(join(dirs[0], "apps.json"), "not json");
    assert.deepEqual(readGitHubTokens(dirs).map((token) => token.token), [
      "oauth-hosts", "oauth-stale", "oauth-roaming",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("readGitHubTokens prioritizes the current COPILOT_CLIENT_ID entry over legacy keys", () => {
  const root = mkdtempSync(join(tmpdir(), "ai-bridge-pref-"));
  try {
    writeFileSync(
      join(root, "apps.json"),
      JSON.stringify({
        "github.com:Iv1.b507a08c87ecfe98": { oauth_token: "ghu_expired", user: "rick" },
        [`github.com:${COPILOT_CLIENT_ID}`]: { oauth_token: "gho_current", user: "rick" },
      }),
    );
    assert.deepEqual(readGitHubTokens([root]).map((t) => t.token), [
      "gho_current",
      "ghu_expired",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("defaults endpoint when none returned", async () => {
  __setAuthDeps({
    readTokens: () => [{ token: "oauth-1", user: "rick" }],
    fetch: async () => jsonResponse({ token: "c", expires_at: FAR_FUTURE }),
  });
  const t = await getCopilotToken();
  assert.equal(t.endpoint, "https://api.githubcopilot.com");
});

test("missing disk token raises sign-in error", async () => {
  __setAuthDeps({ readTokens: () => [], fetch: async () => jsonResponse({}) });
  await assert.rejects(getCopilotToken(), CopilotAuthError);
});

test("picks up creds written after startup without a restart", async () => {
  // Reproduces the wedged-401 bug: the service starts with no creds (so the
  // cache is an empty array), the user then runs `ai-bridge login` which writes
  // apps.json, and the very next request must succeed — no process restart, no
  // explicit reauth call. An empty cache must therefore never be authoritative.
  let disk: GitHubToken[] = [];
  __setAuthDeps({
    readTokens: () => disk,
    fetch: async () => jsonResponse({ token: "copilot-late", expires_at: FAR_FUTURE }),
  });

  // Startup probe with nothing on disk pins the cache to [] in the buggy version.
  assert.equal(getGitHubToken(), null);
  await assert.rejects(getCopilotToken(), CopilotAuthError);

  // `ai-bridge login` lands a token on disk.
  disk = [{ token: "oauth-late", user: "rick" }];

  // Next request re-reads disk on its own and exchanges — no restart needed.
  const t = await getCopilotToken();
  assert.equal(t.token, "copilot-late");
});

test("reauth re-reads disk and re-exchanges", async () => {
  let token = "oauth-1";
  let calls = 0;
  __setAuthDeps({
    readTokens: () => [{ token, user: "rick" }],
    fetch: async () => {
      calls++;
      return jsonResponse({ token: `copilot-${calls}`, expires_at: FAR_FUTURE });
    },
  });
  await getCopilotToken();
  token = "oauth-2";
  const t = await reauthCopilotToken();
  assert.equal(t.token, "copilot-2");
  assert.equal(calls, 2);
});

test("exchange HTTP 401 surfaces status", async () => {
  __setAuthDeps({
    readTokens: () => [{ token: "oauth-1", user: "rick" }],
    fetch: async () => jsonResponse({ message: "bad creds" }, 401),
  });
  await assert.rejects(getCopilotToken(), (e: CopilotAuthError) => e.status === 401);
});

test("tries the next disk token when the first fails", async () => {
  __setAuthDeps({
    readTokens: () => [
      { token: "ghu-bad", user: "rick" },
      { token: "gho-good", user: "rick" },
    ],
    fetch: async (_url, init) => {
      const auth = (init?.headers as Record<string, string>).Authorization;
      return auth.includes("gho-good")
        ? jsonResponse({ token: "copilot-ok", expires_at: FAR_FUTURE })
        : jsonResponse({ message: "Bad credentials" }, 401);
    },
  });
  const t = await getCopilotToken();
  assert.equal(t.token, "copilot-ok");
});

test("token exchange 401 re-reads disk once before failing", async () => {
  let disk: GitHubToken[] = [{ token: "oauth-stale", user: "rick" }];
  let calls = 0;
  __setAuthDeps({
    readTokens: () => disk,
    fetch: async (_url, init) => {
      calls++;
      const auth = (init?.headers as Record<string, string>).Authorization;
      if (auth.includes("oauth-stale")) {
        disk = [{ token: "oauth-fresh", user: "rick" }];
        return jsonResponse({ message: "Bad credentials" }, 401);
      }
      return jsonResponse({ token: "copilot-ok", expires_at: FAR_FUTURE });
    },
  });

  const t = await getCopilotToken();
  assert.equal(t.token, "copilot-ok");
  assert.equal(calls, 2);
});
