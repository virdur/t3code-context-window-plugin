import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  getThreadContextWindow,
  resolveDefaultStateDbPath,
} from "../server/context-store.mjs";

function createSyntheticStateDb(dbPath) {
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

  // 1. Codex thread with rich tokenUsage breakdown & 2 turns
  db.prepare(
    `INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?)`,
  ).run("codex-thread-1", "Codex Task", "codex-cli", "pt-codex-1", "2026-12-09T10:05:00.000Z", "codex-cli");
  db.prepare(
    `INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    "pt-codex-1",
    "codex-thread-1",
    "codex",
    "codex",
    "codex-cli",
    "active",
    "2026-12-09T10:04:00.000Z",
    JSON.stringify({ contextUsage: { usedTokens: 150000, maxTokens: 475000 } }),
  );
  db.prepare(
    `INSERT INTO orchestration_v2_projection_provider_turns VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    "turn-c-1",
    "codex-thread-1",
    "pt-codex-1",
    1,
    "completed",
    "2026-12-09T10:00:00.000Z",
    "2026-12-09T10:01:00.000Z",
    JSON.stringify({
      tokenUsage: {
        usedTokens: 50000,
        maxTokens: 475000,
        inputTokens: 49000,
        cachedInputTokens: 30000,
        outputTokens: 1000,
        reasoningOutputTokens: 400,
        updatedAt: "2026-12-09T10:01:00.000Z",
      },
    }),
  );
  db.prepare(
    `INSERT INTO orchestration_v2_projection_provider_turns VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    "turn-c-2",
    "codex-thread-1",
    "pt-codex-1",
    2,
    "completed",
    "2026-12-09T10:03:00.000Z",
    "2026-12-09T10:05:00.000Z",
    JSON.stringify({
      tokenUsage: {
        usedTokens: 190000,
        maxTokens: 475000,
        inputTokens: 188000,
        cachedInputTokens: 141000,
        outputTokens: 2000,
        reasoningOutputTokens: 850,
        autoCompactThreshold: 400000,
        updatedAt: "2026-12-09T10:05:00.000Z",
      },
    }),
  );
  db.prepare(
    `INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    "run-c-1",
    "codex-thread-1",
    1,
    "codex",
    "codex-cli",
    "completed",
    "2026-12-09T10:03:00.000Z",
    "2026-12-09T10:05:00.000Z",
    JSON.stringify({ modelSelection: { instanceId: "codex-cli", model: "gpt-6.2-sol" } }),
  );

  // 2. Antigravity thread (no tokenUsage on turns, only contextUsage on provider_thread!)
  db.prepare(
    `INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?)`,
  ).run("ag-thread-1", "Antigravity Chat", "antigravity", "pt-ag-1", "2026-12-09T11:00:00.000Z", "antigravity");
  db.prepare(
    `INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    "pt-ag-1",
    "ag-thread-1",
    "antigravity",
    "antigravity",
    "antigravity",
    "active",
    "2026-12-09T11:00:00.000Z",
    JSON.stringify({ contextUsage: { usedTokens: 81107, maxTokens: 1048576 } }),
  );
  db.prepare(
    `INSERT INTO orchestration_v2_projection_provider_turns VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    "turn-ag-1",
    "ag-thread-1",
    "pt-ag-1",
    1,
    "completed",
    "2026-12-09T10:59:00.000Z",
    "2026-12-09T11:00:00.000Z",
    JSON.stringify({ status: "completed" }),
  );
  db.prepare(
    `INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    "run-ag-1",
    "ag-thread-1",
    1,
    "antigravity",
    "antigravity",
    "completed",
    "2026-12-09T10:59:00.000Z",
    "2026-12-09T11:00:00.000Z",
    JSON.stringify({ modelSelection: { instanceId: "antigravity", model: "gemini-4-neon" } }),
  );

  // 3. Thread with a newer completed compaction overriding usedTokens
  db.prepare(
    `INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?)`,
  ).run("compact-thread-1", "Compacted Thread", "codex", "pt-comp-1", "2026-12-09T12:10:00.000Z", "codex-cli");
  db.prepare(
    `INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    "pt-comp-1",
    "compact-thread-1",
    "codex",
    "codex",
    "codex-cli",
    "active",
    "2026-12-09T12:00:00.000Z",
    JSON.stringify({ contextUsage: { usedTokens: 420000, maxTokens: 475000 } }),
  );
  db.prepare(
    `INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    "comp-item-1",
    "compact-thread-1",
    "pt-comp-1",
    "compaction",
    "completed",
    "2026-12-09T12:10:00.000Z",
    JSON.stringify({
      providerThreadId: "pt-comp-1",
      beforeTokenCount: 420000,
      afterTokenCount: 64000,
      completedAt: "2026-12-09T12:10:00.000Z",
    }),
  );

  db.close();
}

test("context-store aggregates Codex, Antigravity, compaction override, and missing threads accurately", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3plug-db-test-"));
  const dbPath = path.join(tmpDir, "statev2.sqlite");

  try {
    createSyntheticStateDb(dbPath);

    // Codex
    const codex = getThreadContextWindow("codex-thread-1", { dbPath });
    assert.equal(codex.ok, true);
    assert.equal(codex.found, true);
    assert.equal(codex.provider.label, "Codex");
    assert.equal(codex.provider.model, "gpt-6.2-sol");
    assert.equal(codex.usage.usedTokens, 190000);
    assert.equal(codex.usage.maxTokens, 475000);
    assert.equal(codex.usage.remainingTokens, 285000);
    assert.equal(codex.usage.usedPercentage, 40);
    assert.equal(codex.usage.cacheHitRate, 75);
    assert.equal(codex.usage.autoCompactThreshold, 400000);
    assert.equal(codex.usage.breakdown.reasoningOutputTokens, 850);
    assert.equal(codex.turnHistory.length, 2);
    assert.equal(codex.usage.source, "provider_turn");
    assert.equal(codex.activity.isBusy, false);

    // Antigravity
    const ag = getThreadContextWindow("ag-thread-1", { dbPath });
    assert.equal(ag.ok, true);
    assert.equal(ag.found, true);
    assert.equal(ag.provider.label, "Antigravity");
    assert.equal(ag.provider.model, "gemini-4-neon");
    assert.equal(ag.usage.usedTokens, 81107);
    assert.equal(ag.usage.maxTokens, 1048576);
    assert.equal(ag.usage.source, "provider_thread");
    assert.equal(ag.usage.breakdown, null);
    assert.ok(ag.usage.usedPercentage > 7.5 && ag.usage.usedPercentage < 8.0);

    // Compaction override
    const comp = getThreadContextWindow("compact-thread-1", { dbPath });
    assert.equal(comp.ok, true);
    assert.equal(comp.usage.source, "compaction");
    assert.equal(comp.usage.usedTokens, 64000);
    assert.equal(comp.usage.maxTokens, 475000);
    assert.equal(comp.compactionCount, 1);
    assert.equal(comp.lastCompaction.beforeTokenCount, 420000);

    // Missing thread
    const missing = getThreadContextWindow("does-not-exist", { dbPath });
    assert.equal(missing.ok, true);
    assert.equal(missing.found, false);
    assert.equal(missing.usage, null);

    // Invalid threadId
    const invalid = getThreadContextWindow("", { dbPath });
    assert.equal(invalid.ok, false);
    assert.equal(invalid.error, "invalid_thread_id");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("context-store read-only smoke test against real T3 Code statev2.sqlite (when present)", () => {
  const realDbPath = resolveDefaultStateDbPath();
  if (!fs.existsSync(realDbPath)) {
    return;
  }

  const db = new DatabaseSync(realDbPath, { readOnly: true });
  let sampleThreadId = null;
  try {
    const row = db
      .prepare(
        `SELECT thread_id FROM orchestration_v2_projection_threads ORDER BY updated_at DESC LIMIT 1`,
      )
      .get();
    sampleThreadId = row?.thread_id ?? null;
  } finally {
    db.close();
  }

  assert.ok(sampleThreadId, "Expected at least one thread in real statev2.sqlite");
  const snapshot = getThreadContextWindow(sampleThreadId, { dbPath: realDbPath });
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.found, true);
  assert.equal(snapshot.threadId, sampleThreadId);
  assert.ok(snapshot.provider.label);
});
