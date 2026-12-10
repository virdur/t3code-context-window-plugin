import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const KNOWN_MODEL_CONTEXT_WINDOWS = new Map([
  ["gemini-4-neon", 1048576],
  ["gemini-4-carbon", 1048576],
  ["gemini-4-hydrogen", 1048576],
  ["gemini-4-argon", 1048576],
  ["gemini-3.8-flash", 1048576],
  ["claude-opus-5-5", 1000000],
  ["claude-sonnet-5-5", 1000000],
  ["claude-fable-5-2", 1000000],
  ["claude-haiku-5-5", 1000000],
  ["claude-opus-4-6", 200000],
  ["claude-sonnet-4-6", 200000],
  ["gpt-6.2-sol", 475000],
  ["gpt-6.2-astra", 475000],
  ["gpt-6.1-sol", 475000],
  ["gpt-6.1-terra", 475000],
]);

export function resolveDefaultStateDbPath() {
  const envStateDir = process.env.T3CODE_STATE_DIR || process.env.T3_STATE_DIR;
  if (envStateDir && envStateDir.trim()) {
    return path.join(envStateDir.trim(), "statev2.sqlite");
  }
  const envT3Home = process.env.T3_HOME;
  if (envT3Home && envT3Home.trim()) {
    return path.join(envT3Home.trim(), "userdata", "statev2.sqlite");
  }
  return path.join(os.homedir(), ".t3", "userdata", "statev2.sqlite");
}

/**
 * Read only the non-sensitive `language` preference from T3 Code's `client-settings.json`
 * next to `statev2.sqlite` so the plugin UI follows T3 Code's language automatically.
 * @param {string} [dbPath]
 * @returns {string | null}
 */
export function readT3UiLanguage(dbPath) {
  try {
    const resolvedDb = dbPath || resolveDefaultStateDbPath();
    const settingsPath = path.join(path.dirname(resolvedDb), "client-settings.json");
    if (!fs.existsSync(settingsPath)) return null;
    const raw = fs.readFileSync(settingsPath, "utf8");
    const parsed = safeJsonParse(raw);
    if (typeof parsed?.language === "string" && parsed.language.trim()) {
      return parsed.language.trim();
    }
  } catch {}
  return null;
}

function safeJsonParse(raw) {
  if (typeof raw !== "string" || !raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function toFiniteNonNegative(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.round(value);
}

function toFinitePositive(value) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return Math.round(value);
}

function parseTimestampMs(iso) {
  if (typeof iso !== "string" || !iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function lookupFallbackMaxTokens(model) {
  if (typeof model !== "string" || !model) return null;
  const key = model.trim().toLowerCase();
  if (KNOWN_MODEL_CONTEXT_WINDOWS.has(key)) {
    return KNOWN_MODEL_CONTEXT_WINDOWS.get(key);
  }
  for (const [prefix, limit] of KNOWN_MODEL_CONTEXT_WINDOWS.entries()) {
    if (key.startsWith(prefix)) return limit;
  }
  return null;
}

function normalizeDriverLabel(driver, providerInstanceId) {
  const raw = (driver || providerInstanceId || "").toLowerCase();
  if (raw.includes("antigravity")) return "Antigravity";
  if (raw.includes("codex")) return "Codex";
  if (raw.includes("claude")) return "Claude";
  if (raw.includes("opencode")) return "OpenCode";
  if (raw.includes("cursor")) return "Cursor";
  if (raw.includes("kiro")) return "Kiro";
  if (raw.includes("muse")) return "Muse";
  if (raw.includes("pi")) return "Pi";
  return driver || providerInstanceId || "Unknown";
}

/**
 * Read-only query against T3 Code's statev2.sqlite returning safe numeric/metadata
 * context window statistics for a given threadId. Never reads secrets or message bodies.
 *
 * @param {string} threadId
 * @param {{ dbPath?: string }} [options]
 */
export function getThreadContextWindow(threadId, options = {}) {
  if (typeof threadId !== "string" || !threadId.trim() || threadId.length > 512) {
    return {
      ok: false,
      error: "invalid_thread_id",
      threadId: null,
    };
  }

  const normalizedThreadId = threadId.trim();
  const dbPath = options.dbPath || resolveDefaultStateDbPath();

  if (!fs.existsSync(dbPath)) {
    return {
      ok: false,
      error: "db_not_found",
      threadId: normalizedThreadId,
    };
  }

  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec("PRAGMA busy_timeout = 250");

    const threadRow = db
      .prepare(
        `SELECT thread_id, title, default_provider, active_provider_thread_id, updated_at, provider_instance_id
         FROM orchestration_v2_projection_threads
         WHERE thread_id = ?
         LIMIT 1`,
      )
      .get(normalizedThreadId);

    if (!threadRow) {
      return {
        ok: true,
        found: false,
        threadId: normalizedThreadId,
        usage: null,
      };
    }

    const providerThreadRows = db
      .prepare(
        `SELECT provider_thread_id, provider, driver, provider_instance_id, status, updated_at, payload_json
         FROM orchestration_v2_projection_provider_threads
         WHERE thread_id = ?
         ORDER BY updated_at DESC`,
      )
      .all(normalizedThreadId);

    const activeProviderThread =
      (threadRow.active_provider_thread_id
        ? providerThreadRows.find(
            (row) => row.provider_thread_id === threadRow.active_provider_thread_id,
          )
        : null) ??
      providerThreadRows[0] ??
      null;

    const activeProviderThreadId = activeProviderThread?.provider_thread_id ?? null;
    const activeProviderPayload = safeJsonParse(activeProviderThread?.payload_json);

    const turnRows = activeProviderThreadId
      ? db
          .prepare(
            `SELECT provider_turn_id, provider_thread_id, ordinal, status, started_at, completed_at, payload_json
             FROM orchestration_v2_projection_provider_turns
             WHERE thread_id = ? AND provider_thread_id = ?
             ORDER BY ordinal ASC, started_at ASC`,
          )
          .all(normalizedThreadId, activeProviderThreadId)
      : db
          .prepare(
            `SELECT provider_turn_id, provider_thread_id, ordinal, status, started_at, completed_at, payload_json
             FROM orchestration_v2_projection_provider_turns
             WHERE thread_id = ?
             ORDER BY ordinal ASC, started_at ASC`,
          )
          .all(normalizedThreadId);

    const latestRunRow = db
      .prepare(
        `SELECT provider, provider_instance_id, status, requested_at, completed_at, payload_json
         FROM orchestration_v2_projection_runs
         WHERE thread_id = ?
         ORDER BY ordinal DESC, requested_at DESC
         LIMIT 1`,
      )
      .get(normalizedThreadId);

    const latestRunPayload = safeJsonParse(latestRunRow?.payload_json);
    const modelSelection = latestRunPayload?.modelSelection ?? null;
    const model =
      (typeof modelSelection?.model === "string" && modelSelection.model.trim()) ||
      null;

    const driver =
      activeProviderThread?.driver ||
      activeProviderThread?.provider ||
      latestRunRow?.provider ||
      threadRow.default_provider ||
      null;

    const providerInstanceId =
      activeProviderThread?.provider_instance_id ||
      modelSelection?.instanceId ||
      latestRunRow?.provider_instance_id ||
      threadRow.provider_instance_id ||
      null;

    const compactionRows = db
      .prepare(
        `SELECT turn_item_id, provider_thread_id, status, updated_at, payload_json
         FROM orchestration_v2_projection_turn_items
         WHERE thread_id = ? AND type = 'compaction' AND status = 'completed'
         ORDER BY updated_at ASC`,
      )
      .all(normalizedThreadId);

    const relevantCompactions = compactionRows
      .map((row) => {
        const payload = safeJsonParse(row.payload_json) ?? {};
        return {
          providerThreadId: row.provider_thread_id ?? payload.providerThreadId ?? null,
          beforeTokenCount: toFiniteNonNegative(payload.beforeTokenCount),
          afterTokenCount: toFiniteNonNegative(payload.afterTokenCount),
          completedAt: payload.completedAt ?? payload.updatedAt ?? row.updated_at ?? null,
        };
      })
      .filter(
        (item) =>
          !activeProviderThreadId ||
          !item.providerThreadId ||
          item.providerThreadId === activeProviderThreadId,
      );

    const latestCompaction =
      relevantCompactions.length > 0
        ? relevantCompactions[relevantCompactions.length - 1]
        : null;

    // Collect turn history and latest turn tokenUsage
    const turnHistory = [];
    let latestTurnTokenUsage = null;
    let latestTurnUpdatedAt = null;
    let latestTurnStatus = null;

    for (const row of turnRows) {
      const payload = safeJsonParse(row.payload_json);
      if (!payload) continue;
      latestTurnStatus = row.status ?? latestTurnStatus;

      const tu = payload.tokenUsage;
      if (tu && typeof tu === "object") {
        const usedTokens = toFiniteNonNegative(tu.usedTokens);
        const maxTokens = toFinitePositive(tu.maxTokens);
        const inputTokens = toFiniteNonNegative(tu.inputTokens);
        const cachedInputTokens = toFiniteNonNegative(tu.cachedInputTokens);
        const outputTokens = toFiniteNonNegative(tu.outputTokens);
        const reasoningOutputTokens = toFiniteNonNegative(tu.reasoningOutputTokens);
        const autoCompactThreshold = toFinitePositive(tu.autoCompactThreshold);
        const updatedAt =
          (typeof tu.updatedAt === "string" && tu.updatedAt) ||
          row.completed_at ||
          row.started_at ||
          null;

        if (usedTokens !== null) {
          turnHistory.push({
            ordinal: row.ordinal ?? turnHistory.length + 1,
            usedTokens,
            maxTokens,
            inputTokens,
            cachedInputTokens,
            outputTokens,
            reasoningOutputTokens,
            status: row.status ?? null,
            startedAt: row.started_at ?? null,
            completedAt: row.completed_at ?? null,
          });

          const prevTs = parseTimestampMs(latestTurnUpdatedAt);
          const nextTs = parseTimestampMs(updatedAt);
          if (
            latestTurnTokenUsage === null ||
            prevTs === null ||
            nextTs === null ||
            nextTs >= prevTs
          ) {
            latestTurnTokenUsage = {
              usedTokens,
              maxTokens,
              inputTokens,
              cachedInputTokens,
              outputTokens,
              reasoningOutputTokens,
              autoCompactThreshold,
              updatedAt,
            };
            latestTurnUpdatedAt = updatedAt;
          }
        }
      }
    }

    // Extract provider_thread contextUsage (key source for Antigravity ACP usage_update)
    const ptContextRaw = activeProviderPayload?.contextUsage;
    const ptContextUsage =
      ptContextRaw && typeof ptContextRaw === "object"
        ? {
            usedTokens: toFiniteNonNegative(ptContextRaw.usedTokens),
            maxTokens: toFinitePositive(ptContextRaw.maxTokens),
            autoCompactThreshold: toFinitePositive(ptContextRaw.autoCompactThreshold),
            updatedAt:
              (typeof ptContextRaw.updatedAt === "string" && ptContextRaw.updatedAt) ||
              activeProviderThread?.updated_at ||
              null,
          }
        : null;

    // Reconcile the freshest authoritative source (matching T3 Code client semantics)
    let source = "none";
    let usedTokens = null;
    let maxTokens = null;
    let autoCompactThreshold = null;
    let updatedAt = threadRow.updated_at ?? null;
    let breakdown = null;

    const turnTs = parseTimestampMs(latestTurnTokenUsage?.updatedAt);
    const ptTs = parseTimestampMs(ptContextUsage?.updatedAt);

    if (latestTurnTokenUsage && ptContextUsage && ptContextUsage.usedTokens !== null) {
      // If provider_thread contextUsage is strictly newer than latest turn usage, prefer its usedTokens
      if (ptTs !== null && turnTs !== null && ptTs > turnTs) {
        source = "provider_thread";
        usedTokens = ptContextUsage.usedTokens;
        maxTokens = ptContextUsage.maxTokens ?? latestTurnTokenUsage.maxTokens;
        autoCompactThreshold =
          ptContextUsage.autoCompactThreshold ?? latestTurnTokenUsage.autoCompactThreshold;
        updatedAt = ptContextUsage.updatedAt;
      } else {
        source = "provider_turn";
        usedTokens = latestTurnTokenUsage.usedTokens;
        maxTokens = latestTurnTokenUsage.maxTokens ?? ptContextUsage.maxTokens;
        autoCompactThreshold =
          latestTurnTokenUsage.autoCompactThreshold ?? ptContextUsage.autoCompactThreshold;
        updatedAt = latestTurnTokenUsage.updatedAt;
      }
      breakdown = {
        inputTokens: latestTurnTokenUsage.inputTokens,
        cachedInputTokens: latestTurnTokenUsage.cachedInputTokens,
        outputTokens: latestTurnTokenUsage.outputTokens,
        reasoningOutputTokens: latestTurnTokenUsage.reasoningOutputTokens,
      };
    } else if (latestTurnTokenUsage) {
      source = "provider_turn";
      usedTokens = latestTurnTokenUsage.usedTokens;
      maxTokens = latestTurnTokenUsage.maxTokens ?? ptContextUsage?.maxTokens ?? null;
      autoCompactThreshold = latestTurnTokenUsage.autoCompactThreshold;
      updatedAt = latestTurnTokenUsage.updatedAt;
      breakdown = {
        inputTokens: latestTurnTokenUsage.inputTokens,
        cachedInputTokens: latestTurnTokenUsage.cachedInputTokens,
        outputTokens: latestTurnTokenUsage.outputTokens,
        reasoningOutputTokens: latestTurnTokenUsage.reasoningOutputTokens,
      };
    } else if (ptContextUsage && ptContextUsage.usedTokens !== null) {
      source = "provider_thread";
      usedTokens = ptContextUsage.usedTokens;
      maxTokens = ptContextUsage.maxTokens;
      autoCompactThreshold = ptContextUsage.autoCompactThreshold;
      updatedAt = ptContextUsage.updatedAt;
    }

    // Apply compaction override if a completed compaction with afterTokenCount is strictly newer
    if (latestCompaction && latestCompaction.afterTokenCount !== null) {
      const compTs = parseTimestampMs(latestCompaction.completedAt);
      const currentUsageTs = parseTimestampMs(
        source === "none" ? null : updatedAt,
      );
      if (
        source === "none" ||
        (compTs !== null && (currentUsageTs === null || compTs > currentUsageTs))
      ) {
        source = "compaction";
        usedTokens = latestCompaction.afterTokenCount;
        maxTokens =
          maxTokens ??
          ptContextUsage?.maxTokens ??
          latestTurnTokenUsage?.maxTokens ??
          null;
        updatedAt = latestCompaction.completedAt ?? updatedAt;
        breakdown = null;
      }
    }

    // Fallback model context window limit if driver omitted maxTokens
    if (maxTokens === null) {
      maxTokens = lookupFallbackMaxTokens(model);
    }

    const hasBreakdown =
      breakdown !== null &&
      (breakdown.inputTokens !== null ||
        breakdown.cachedInputTokens !== null ||
        breakdown.outputTokens !== null ||
        breakdown.reasoningOutputTokens !== null);

    const cacheHitRate =
      hasBreakdown &&
      breakdown.inputTokens !== null &&
      breakdown.inputTokens > 0 &&
      breakdown.cachedInputTokens !== null
        ? Math.min(100, Math.round((breakdown.cachedInputTokens / breakdown.inputTokens) * 1000) / 10)
        : null;

    const usedPercentage =
      usedTokens !== null && maxTokens !== null && maxTokens > 0
        ? Math.min(100, Math.max(0, (usedTokens / maxTokens) * 100))
        : null;

    const remainingTokens =
      usedTokens !== null && maxTokens !== null
        ? Math.max(0, maxTokens - usedTokens)
        : null;

    const remainingPercentage =
      usedPercentage !== null ? Math.max(0, 100 - usedPercentage) : null;

    const latestRunStatus = latestRunRow?.status ?? null;
    const BUSY_STATUSES = new Set(["running", "queued", "pending", "starting", "in_progress"]);
    const isBusy =
      (typeof latestRunStatus === "string" && BUSY_STATUSES.has(latestRunStatus.toLowerCase())) ||
      (typeof latestTurnStatus === "string" && BUSY_STATUSES.has(latestTurnStatus.toLowerCase()));

    return {
      ok: true,
      found: true,
      threadId: normalizedThreadId,
      uiLanguage: readT3UiLanguage(dbPath),
      threadTitle: typeof threadRow.title === "string" ? threadRow.title.slice(0, 140) : null,
      activity: {
        isBusy,
        latestRunStatus,
        latestTurnStatus,
      },
      provider: {
        driver,
        providerInstanceId,
        label: normalizeDriverLabel(driver, providerInstanceId),
        model,
        status: activeProviderThread?.status ?? latestTurnStatus ?? null,
      },
      usage:
        usedTokens !== null || maxTokens !== null
          ? {
              usedTokens: usedTokens ?? 0,
              maxTokens,
              remainingTokens,
              usedPercentage:
                usedPercentage !== null ? Math.round(usedPercentage * 10) / 10 : null,
              remainingPercentage:
                remainingPercentage !== null ? Math.round(remainingPercentage * 10) / 10 : null,
              autoCompactThreshold,
              cacheHitRate,
              breakdown: hasBreakdown ? breakdown : null,
              source,
              updatedAt,
            }
          : null,
      turnHistory: turnHistory.slice(-12),
      compactionCount: relevantCompactions.length,
      lastCompaction: latestCompaction
        ? {
            beforeTokenCount: latestCompaction.beforeTokenCount,
            afterTokenCount: latestCompaction.afterTokenCount,
            completedAt: latestCompaction.completedAt,
          }
        : null,
    };
  } catch (err) {
    return {
      ok: false,
      error: "db_read_failed",
      message: err instanceof Error ? err.message : String(err),
      threadId: normalizedThreadId,
    };
  } finally {
    try {
      db?.close();
    } catch {}
  }
}
