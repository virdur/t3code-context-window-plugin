/**
 * Pure formatting and parsing helpers for the T3 Code Context Window plugin.
 * Shared between browser UI (`entry.js`) and Node unit tests (`tests/format.test.mjs`).
 */

/**
 * Format a token count concisely (e.g. 0, 842, 15.9K, 81.1K, 1.05M).
 * @param {number | null | undefined} count
 */
export function formatCompactTokens(count) {
  if (typeof count !== "number" || !Number.isFinite(count) || count < 0) return "—";
  if (count >= 1_000_000) {
    const val = count / 1_000_000;
    return `${val >= 10 ? val.toFixed(1) : val.toFixed(2).replace(/\.?0+$/, "")}M`;
  }
  if (count >= 1_000) {
    const val = count / 1_000;
    return `${val >= 100 ? Math.round(val) : val.toFixed(1).replace(/\.0$/, "")}K`;
  }
  return String(Math.round(count));
}

/**
 * Format exact integer token counts with locale grouping separators.
 * @param {number | null | undefined} count
 * @param {string} [locale]
 */
export function formatExactTokens(count, locale = "ru-RU") {
  if (typeof count !== "number" || !Number.isFinite(count) || count < 0) return "—";
  return Math.round(count).toLocaleString(locale);
}

/**
 * Format context percentage cleanly.
 * @param {number | null | undefined} pct
 */
export function formatPercent(pct) {
  if (typeof pct !== "number" || !Number.isFinite(pct) || pct < 0) return "—";
  const clamped = Math.min(100, Math.max(0, pct));
  if (clamped > 0 && clamped < 1) return "<1%";
  return `${Math.round(clamped)}%`;
}

/**
 * Compute visual severity tier from percentage used.
 * @param {number | null | undefined} usedPercentage
 * @returns {'normal' | 'warning' | 'high' | 'critical'}
 */
export function computeSeverity(usedPercentage) {
  if (typeof usedPercentage !== "number" || !Number.isFinite(usedPercentage)) {
    return "normal";
  }
  if (usedPercentage >= 92) return "critical";
  if (usedPercentage >= 85) return "high";
  if (usedPercentage >= 75) return "warning";
  return "normal";
}

/**
 * Build the compact pill label for the selected display mode.
 * @param {{ usedTokens: number, maxTokens: number | null, usedPercentage: number | null } | null} usage
 * @param {'compact' | 'percent' | 'tokens'} [mode]
 * @param {string} [emptyLabel]
 */
export function formatPillText(usage, mode = "compact", emptyLabel = "Context: —") {
  if (!usage || typeof usage.usedTokens !== "number") {
    return emptyLabel;
  }
  const usedStr = formatCompactTokens(usage.usedTokens);
  const hasMax = typeof usage.maxTokens === "number" && usage.maxTokens > 0;
  const maxStr = hasMax ? formatCompactTokens(usage.maxTokens) : null;
  const pctStr = usage.usedPercentage !== null && usage.usedPercentage !== undefined
    ? formatPercent(usage.usedPercentage)
    : null;

  if (mode === "percent") {
    return pctStr ?? `${usedStr} tok`;
  }
  if (mode === "tokens") {
    return maxStr ? `${usedStr} / ${maxStr}` : `${usedStr} tok`;
  }
  // default: 'compact'
  if (maxStr && pctStr) {
    return `${usedStr} / ${maxStr} · ${pctStr}`;
  }
  if (maxStr) {
    return `${usedStr} / ${maxStr}`;
  }
  return `${usedStr} tok`;
}

const RESERVED_SEGMENTS = new Set([
  "",
  "settings",
  "welcome",
  "issues",
  "worktrees",
  "voice",
  "new",
  "draft",
  "projects",
  "environments",
]);

function safeDecode(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * Extract active T3 Code threadId from browser pathname + search string.
 * Supports:
 *   - /threads/<environmentId>/<threadId>
 *   - /threads/<threadId>
 *   - ?threadId=<threadId>
 *
 * @param {string} pathname
 * @param {string} [search]
 * @returns {string | null}
 */
export function extractThreadIdFromUrl(pathname, search = "") {
  if (typeof search === "string" && search.includes("threadId=")) {
    try {
      const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
      const qId = params.get("threadId")?.trim();
      if (qId && !RESERVED_SEGMENTS.has(qId.toLowerCase())) {
        return qId;
      }
    } catch {}
  }

  if (typeof pathname !== "string" || !pathname) return null;
  const segments = pathname
    .split("/")
    .map((s) => safeDecode(s.trim()))
    .filter(Boolean);

  if (segments.length === 0) return null;

  const threadsIdx = segments.indexOf("threads");
  if (threadsIdx !== -1) {
    // /threads/<environmentId>/<threadId>
    if (segments.length >= threadsIdx + 3) {
      const candidate = segments[threadsIdx + 2];
      if (candidate && !RESERVED_SEGMENTS.has(candidate.toLowerCase())) {
        return candidate;
      }
    }
    // /threads/<threadId>
    if (segments.length === threadsIdx + 2) {
      const candidate = segments[threadsIdx + 1];
      if (candidate && !RESERVED_SEGMENTS.has(candidate.toLowerCase())) {
        return candidate;
      }
    }
  }

  // Fallback: last segment looks like a UUID or T3 delegated thread id
  const last = segments[segments.length - 1];
  if (
    last &&
    (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(last) ||
      last.startsWith("thread:"))
  ) {
    return last;
  }

  return null;
}

const WS_USAGE_HINT_RE =
  /usage_update|contextUsage|tokenUsage|provider_turn\.updated|provider_thread\.updated|compaction/i;

/**
 * Fast, allocation-light check on incoming WebSocket frames to decide whether
 * we should schedule a context-window refresh.
 *
 * @param {unknown} rawData
 * @param {string | null} [activeThreadId]
 */
export function shouldRefreshFromWsPayload(rawData, activeThreadId = null) {
  if (typeof rawData !== "string" || rawData.length === 0) return false;
  if (!WS_USAGE_HINT_RE.test(rawData)) return false;
  if (activeThreadId && rawData.includes('"threadId"')) {
    // If payload explicitly targets another thread and does not mention activeThreadId, skip
    if (!rawData.includes(activeThreadId)) return false;
  }
  return true;
}

export const MIN_AUTO_COMPACT_TOKENS = 10_000;
export const MAX_AUTO_COMPACT_TOKENS = 50_000_000;
export const AUTO_COMPACT_COOLDOWN_MS = 90_000;

/**
 * Parse flexible user token threshold input:
 *   "100k", "200к", "150 K", "1.5m", "0.5м", "120000", "250 000", "180,000"
 * Returns rounded positive integer within [MIN_AUTO_COMPACT_TOKENS, MAX_AUTO_COMPACT_TOKENS], or null.
 *
 * @param {string | number | null | undefined} raw
 * @returns {number | null}
 */
export function parseTokenInput(raw) {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) return null;
    const rounded = Math.round(raw);
    return rounded >= MIN_AUTO_COMPACT_TOKENS && rounded <= MAX_AUTO_COMPACT_TOKENS
      ? rounded
      : null;
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let value = NaN;
  // First check standard comma thousands grouping like "180,000" or "1,250,000"
  if (/^\d{1,3}(?:,\d{3})+$/.test(trimmed)) {
    value = Number(trimmed.replaceAll(",", ""));
  } else {
    // Support spaces/underscores and decimal comma/dot with optional k/к/m/м suffix
    const match = trimmed
      .toLowerCase()
      .replace(/[\s_]+/g, "")
      .match(/^(\d+(?:[.,]\d+)?)([kкmм])?$/);

    if (!match) return null;
    const numStr = match[1].replace(",", ".");
    const unit = match[2] || "";
    const base = Number(numStr);
    if (!Number.isFinite(base)) return null;
    if (unit === "k" || unit === "к") value = base * 1_000;
    else if (unit === "m" || unit === "м") value = base * 1_000_000;
    else value = base;
  }

  if (!Number.isFinite(value)) return null;
  const rounded = Math.round(value);
  if (rounded < MIN_AUTO_COMPACT_TOKENS || rounded > MAX_AUTO_COMPACT_TOKENS) {
    return null;
  }
  return rounded;
}

/**
 * Pure decision state machine for safe, loop-free Auto-Compact triggering.
 *
 * @param {{
 *   enabled: boolean,
 *   thresholdTokens: number | null,
 *   usedTokens: number | null,
 *   isBusy: boolean,
 *   compactSupported: boolean,
 *   compactDisabled: boolean,
 *   nowMs: number,
 *   lastTrigger?: { timestampMs: number, usedTokensAtTrigger: number, droppedBelowSinceTrigger: boolean } | null,
 *   dismissedUntilBelow?: boolean,
 * }} input
 * @returns {{ action: 'disabled' | 'below_threshold' | 'unavailable' | 'dismissed' | 'waiting_idle' | 'cooldown' | 'trigger', reason?: string }}
 */
export function evaluateAutoCompactDecision(input) {
  if (!input.enabled || typeof input.thresholdTokens !== "number" || input.thresholdTokens < MIN_AUTO_COMPACT_TOKENS) {
    return { action: "disabled" };
  }
  if (typeof input.usedTokens !== "number" || !Number.isFinite(input.usedTokens)) {
    return { action: "below_threshold" };
  }
  if (input.usedTokens < input.thresholdTokens) {
    return { action: "below_threshold" };
  }
  if (!input.compactSupported) {
    return { action: "unavailable", reason: "provider_unsupported" };
  }
  if (input.dismissedUntilBelow) {
    return { action: "dismissed", reason: "user_cancelled" };
  }
  if (input.isBusy || input.compactDisabled) {
    return { action: "waiting_idle" };
  }

  const last = input.lastTrigger;
  if (last) {
    const elapsed = input.nowMs - last.timestampMs;
    if (elapsed < AUTO_COMPACT_COOLDOWN_MS) {
      return { action: "cooldown", reason: "cooldown_active" };
    }
    // If context never dropped below threshold after previous compaction, only re-trigger
    // if context grew noticeably (+15% or +25K) so we never get stuck in a compact loop.
    if (!last.droppedBelowSinceTrigger) {
      const growthMin = Math.max(25_000, Math.round(last.usedTokensAtTrigger * 0.15));
      if (input.usedTokens < last.usedTokensAtTrigger + growthMin) {
        return { action: "cooldown", reason: "no_significant_growth" };
      }
    }
  }

  return { action: "trigger" };
}

