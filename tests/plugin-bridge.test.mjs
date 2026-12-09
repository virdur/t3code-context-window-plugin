import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { installT3PluginBridge } from "../server/plugin-bridge.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function createMinimalDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY,
      title TEXT,
      default_provider TEXT,
      active_provider_thread_id TEXT,
      updated_at TEXT,
      provider_instance_id TEXT
    );
    CREATE TABLE orchestration_v2_projection_provider_threads (
      provider_thread_id TEXT PRIMARY KEY,
      thread_id TEXT,
      provider TEXT,
      driver TEXT,
      provider_instance_id TEXT,
      status TEXT,
      updated_at TEXT,
      payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_provider_turns (
      provider_turn_id TEXT PRIMARY KEY,
      thread_id TEXT,
      provider_thread_id TEXT,
      ordinal INTEGER,
      status TEXT,
      started_at TEXT,
      completed_at TEXT,
      payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT PRIMARY KEY,
      thread_id TEXT,
      ordinal INTEGER,
      provider TEXT,
      provider_instance_id TEXT,
      status TEXT,
      requested_at TEXT,
      completed_at TEXT,
      payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_turn_items (
      turn_item_id TEXT PRIMARY KEY,
      thread_id TEXT,
      provider_thread_id TEXT,
      type TEXT,
      status TEXT,
      updated_at TEXT,
      payload_json TEXT
    );
  `);
  db.prepare(
    `INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?)`,
  ).run("t-http-1", "Bridge Test", "antigravity", "pt-1", "2026-12-09T12:00:00.000Z", "antigravity");
  db.prepare(
    `INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    "pt-1",
    "t-http-1",
    "antigravity",
    "antigravity",
    "antigravity",
    "active",
    "2026-12-09T12:00:00.000Z",
    JSON.stringify({ contextUsage: { usedTokens: 42000, maxTokens: 1048576 } }),
  );
  db.close();
}

function rawHttpGet(port, reqPath) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: reqPath, method: "GET" },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

test("plugin-bridge intercepts /__t3_plugins/* on deferred http.createServer().on('request') and passes through app routes", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3plug-bridge-test-"));
  const dbPath = path.join(tmpDir, "statev2.sqlite");
  createMinimalDb(dbPath);

  const bridge = installT3PluginBridge({ pluginRoot: repoRoot, dbPath });

  // Emulate T3 Code exact pattern: http.createServer() with no args, then .on('request', ...)
  const server = http.createServer();
  server.on("request", (req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end(`t3-app:${req.url}`);
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    // 1. Health endpoint + CORS header (required for t3code://app Electron renderer)
    const healthRes = await rawHttpGet(port, "/__t3_plugins/api/health");
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers["access-control-allow-origin"], "*");
    const health = JSON.parse(healthRes.body);
    assert.equal(health.ok, true);
    assert.equal(health.plugin, "context-window");
    assert.equal(health.dbAvailable, true);

    // 2. Context window API
    const ctxRes = await rawHttpGet(
      port,
      "/__t3_plugins/api/context-window?threadId=t-http-1",
    );
    assert.equal(ctxRes.status, 200);
    const ctx = JSON.parse(ctxRes.body);
    assert.equal(ctx.ok, true);
    assert.equal(ctx.usage.usedTokens, 42000);
    assert.equal(ctx.usage.maxTokens, 1048576);

    // 3. Missing threadId -> 400
    const badRes = await rawHttpGet(port, "/__t3_plugins/api/context-window");
    assert.equal(badRes.status, 400);

    // 4. Static plugin assets
    const entryRes = await rawHttpGet(port, "/__t3_plugins/context-window/entry.js");
    assert.equal(entryRes.status, 200);
    assert.match(entryRes.headers["content-type"], /text\/javascript/);
    assert.match(entryRes.body, /initContextWindowPlugin/);

    const cssRes = await rawHttpGet(port, "/__t3_plugins/context-window/styles.css");
    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers["content-type"], /text\/css/);

    // 5. Path traversal protection (both raw .. and encoded %2e%2e)
    const trav1 = await rawHttpGet(
      port,
      "/__t3_plugins/context-window/../../package.json",
    );
    assert.equal(trav1.status, 403);

    const trav2 = await rawHttpGet(
      port,
      "/__t3_plugins/%2e%2e/package.json",
    );
    assert.equal(trav2.status, 403);

    // 6. Regular T3 Code routes pass straight through untouched
    const appRes = await rawHttpGet(port, "/threads/env1/t-http-1");
    assert.equal(appRes.status, 200);
    assert.equal(appRes.body, "t3-app:/threads/env1/t-http-1");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    bridge.uninstall();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
