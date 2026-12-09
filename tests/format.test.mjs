import assert from "node:assert/strict";
import test from "node:test";
import {
  AUTO_COMPACT_COOLDOWN_MS,
  computeSeverity,
  evaluateAutoCompactDecision,
  extractThreadIdFromUrl,
  formatCompactTokens,
  formatPercent,
  formatPillText,
  parseTokenInput,
  shouldRefreshFromWsPayload,
} from "../plugin/context-window/format.js";
import {
  createTranslator,
  resolveSupportedLanguage,
} from "../plugin/context-window/i18n.js";

test("formatCompactTokens formats small, K, and M token values cleanly", () => {
  assert.equal(formatCompactTokens(0), "0");
  assert.equal(formatCompactTokens(842), "842");
  assert.equal(formatCompactTokens(15909), "15.9K");
  assert.equal(formatCompactTokens(81107), "81.1K");
  assert.equal(formatCompactTokens(475000), "475K");
  assert.equal(formatCompactTokens(1048576), "1.05M");
  assert.equal(formatCompactTokens(null), "—");
});

test("formatPercent and computeSeverity handle boundaries", () => {
  assert.equal(formatPercent(0), "0%");
  assert.equal(formatPercent(0.4), "<1%");
  assert.equal(formatPercent(7.7), "8%");
  assert.equal(formatPercent(105), "100%");

  assert.equal(computeSeverity(20), "normal");
  assert.equal(computeSeverity(75), "warning");
  assert.equal(computeSeverity(85), "high");
  assert.equal(computeSeverity(92), "critical");
  assert.equal(computeSeverity(null), "normal");
});

test("formatPillText renders compact, percent, tokens, and missing maxTokens modes", () => {
  const usage = { usedTokens: 81107, maxTokens: 1048576, usedPercentage: 7.7 };
  assert.equal(formatPillText(usage, "compact"), "81.1K / 1.05M · 8%");
  assert.equal(formatPillText(usage, "percent"), "8%");
  assert.equal(formatPillText(usage, "tokens"), "81.1K / 1.05M");

  assert.equal(
    formatPillText({ usedTokens: 12000, maxTokens: null, usedPercentage: null }, "compact"),
    "12K tok",
  );
  assert.equal(formatPillText(null, "compact"), "Context: —");
  assert.equal(formatPillText(null, "compact", "Контекст: —"), "Контекст: —");
});

test("i18n resolves all T3 Code languages and falls back cleanly to English", () => {
  assert.equal(resolveSupportedLanguage("en-US"), "en");
  assert.equal(resolveSupportedLanguage("ru"), "ru");
  assert.equal(resolveSupportedLanguage("ru-RU"), "ru");
  assert.equal(resolveSupportedLanguage("pt-BR"), "pt-BR");
  assert.equal(resolveSupportedLanguage("pt"), "pt-BR");
  assert.equal(resolveSupportedLanguage("zh-CN"), "zh");
  assert.equal(resolveSupportedLanguage("de-DE"), "de");
  assert.equal(resolveSupportedLanguage("unknown-XX"), "en");

  const en = createTranslator("en");
  assert.equal(en.t("title"), "Context window");
  assert.equal(en.t("onWithThreshold", { threshold: "200K" }), "On · 200K");

  const ru = createTranslator("ru");
  assert.equal(ru.t("title"), "Контекстное окно");
  assert.equal(ru.t("onWithThreshold", { threshold: "200K" }), "Вкл · 200K");

  const de = createTranslator("de");
  assert.equal(de.t("title"), "Kontextfenster");
  // Missing keys fall back cleanly to English
  assert.equal(de.t("statusUnsupported"), "This provider does not support /compact");
});

test("extractThreadIdFromUrl extracts UUID, delegated thread IDs, and query params", () => {
  assert.equal(
    extractThreadIdFromUrl("/threads/1264c96f-8bf0/7498ec3d-fb95-4d7a-8740-8b2809e24a93"),
    "7498ec3d-fb95-4d7a-8740-8b2809e24a93",
  );
  assert.equal(
    extractThreadIdFromUrl(
      "/threads/env1/thread%3Adelegated-task%3Aabc",
    ),
    "thread:delegated-task:abc",
  );
  assert.equal(
    extractThreadIdFromUrl("/threads/7498ec3d-fb95-4d7a-8740-8b2809e24a93"),
    "7498ec3d-fb95-4d7a-8740-8b2809e24a93",
  );
  assert.equal(
    extractThreadIdFromUrl("/chat", "?threadId=7498ec3d-fb95-4d7a-8740-8b2809e24a93"),
    "7498ec3d-fb95-4d7a-8740-8b2809e24a93",
  );
  assert.equal(extractThreadIdFromUrl("/settings/voice"), null);
  assert.equal(extractThreadIdFromUrl("/welcome"), null);
});

test("shouldRefreshFromWsPayload filters relevant context usage frames", () => {
  assert.equal(
    shouldRefreshFromWsPayload(
      '{"type":"provider_turn.updated","threadId":"t1","tokenUsage":{"usedTokens":100}}',
      "t1",
    ),
    true,
  );
  assert.equal(
    shouldRefreshFromWsPayload(
      '{"type":"provider_turn.updated","threadId":"t2","tokenUsage":{"usedTokens":100}}',
      "t1",
    ),
    false,
  );
  assert.equal(
    shouldRefreshFromWsPayload('{"type":"heartbeat","ts":12345}', "t1"),
    false,
  );
});

test("parseTokenInput parses k/к/m/м, plain numbers, spaces, commas, and rejects out-of-range inputs", () => {
  assert.equal(parseTokenInput("100k"), 100_000);
  assert.equal(parseTokenInput("200к"), 200_000);
  assert.equal(parseTokenInput("150 K"), 150_000);
  assert.equal(parseTokenInput("1.5m"), 1_500_000);
  assert.equal(parseTokenInput("0,5м"), 500_000);
  assert.equal(parseTokenInput("120000"), 120_000);
  assert.equal(parseTokenInput("250 000"), 250_000);
  assert.equal(parseTokenInput("180,000"), 180_000);
  assert.equal(parseTokenInput(300000), 300_000);

  // Guardrails: too small / invalid
  assert.equal(parseTokenInput("500"), null);
  assert.equal(parseTokenInput("9k"), null);
  assert.equal(parseTokenInput("-100k"), null);
  assert.equal(parseTokenInput("abc"), null);
  assert.equal(parseTokenInput(""), null);
});

test("evaluateAutoCompactDecision enforces idle-only trigger, cooldown, and anti-loop protection", () => {
  const base = {
    enabled: true,
    thresholdTokens: 200_000,
    usedTokens: 210_000,
    isBusy: false,
    compactSupported: true,
    compactDisabled: false,
    nowMs: 1_000_000,
    lastTrigger: null,
    dismissedUntilBelow: false,
  };

  assert.equal(evaluateAutoCompactDecision(base).action, "trigger");
  assert.equal(evaluateAutoCompactDecision({ ...base, enabled: false }).action, "disabled");
  assert.equal(evaluateAutoCompactDecision({ ...base, usedTokens: 199_999 }).action, "below_threshold");
  assert.equal(evaluateAutoCompactDecision({ ...base, compactSupported: false }).action, "unavailable");
  assert.equal(evaluateAutoCompactDecision({ ...base, dismissedUntilBelow: true }).action, "dismissed");
  assert.equal(evaluateAutoCompactDecision({ ...base, isBusy: true }).action, "waiting_idle");
  assert.equal(evaluateAutoCompactDecision({ ...base, compactDisabled: true }).action, "waiting_idle");

  // Cooldown active right after trigger
  assert.equal(
    evaluateAutoCompactDecision({
      ...base,
      lastTrigger: {
        timestampMs: base.nowMs - 30_000,
        usedTokensAtTrigger: 210_000,
        droppedBelowSinceTrigger: false,
      },
    }).action,
    "cooldown",
  );

  // Cooldown passed, but tokens never dropped below threshold and didn't grow significantly -> anti-loop
  assert.equal(
    evaluateAutoCompactDecision({
      ...base,
      usedTokens: 215_000,
      lastTrigger: {
        timestampMs: base.nowMs - AUTO_COMPACT_COOLDOWN_MS - 5_000,
        usedTokensAtTrigger: 210_000,
        droppedBelowSinceTrigger: false,
      },
    }).action,
    "cooldown",
  );

  // Cooldown passed AND tokens dropped below threshold previously -> re-armed!
  assert.equal(
    evaluateAutoCompactDecision({
      ...base,
      lastTrigger: {
        timestampMs: base.nowMs - AUTO_COMPACT_COOLDOWN_MS - 5_000,
        usedTokensAtTrigger: 210_000,
        droppedBelowSinceTrigger: true,
      },
    }).action,
    "trigger",
  );
});
