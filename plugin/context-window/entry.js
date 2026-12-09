import {
  computeSeverity,
  evaluateAutoCompactDecision,
  extractThreadIdFromUrl,
  formatCompactTokens,
  formatExactTokens,
  formatPercent,
  formatPillText,
  parseTokenInput,
  shouldRefreshFromWsPayload,
} from "./format.js";
import { createTranslator, resolveSupportedLanguage } from "./i18n.js";

const MOUNT_GUARD = "__T3_CONTEXT_WINDOW_PLUGIN_V1__";
const PREFS_STORAGE_KEY = "t3plug:context-window:prefs:v1";
const API_PATH_PREFIX = "/__t3_plugins/api";
const STYLE_HREF = "/__t3_plugins/context-window/styles.css";
const POLL_INTERVAL_MS = 4000;
const WS_DEBOUNCE_MS = 280;
const AUTO_COMPACT_GRACE_SECONDS = 3;
const AUTO_COMPACT_PRESETS = [100_000, 150_000, 200_000, 300_000, 500_000];
const SVG_NS = "http://www.w3.org/2000/svg";
const RING_RADIUS = 5.6;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

let detectedBackendOrigin = null;

function resolveApiBaseUrl() {
  if (
    window.location.protocol === "http:" ||
    window.location.protocol === "https:"
  ) {
    return API_PATH_PREFIX;
  }

  // Electron Desktop (t3code://app) — read backend HTTP origin from desktopBridge
  try {
    const bootstraps = window.desktopBridge?.getLocalEnvironmentBootstraps?.();
    if (Array.isArray(bootstraps)) {
      for (const entry of bootstraps) {
        if (typeof entry?.httpBaseUrl === "string" && entry.httpBaseUrl.trim()) {
          const origin = new URL(entry.httpBaseUrl).origin;
          detectedBackendOrigin = origin;
          return `${origin}${API_PATH_PREFIX}`;
        }
      }
    }
  } catch {}

  if (detectedBackendOrigin) {
    return `${detectedBackendOrigin}${API_PATH_PREFIX}`;
  }

  return `http://127.0.0.1:3773${API_PATH_PREFIX}`;
}

function readCurrentThreadId() {
  const fromPath = extractThreadIdFromUrl(
    window.location.pathname,
    window.location.search,
  );
  if (fromPath) return fromPath;
  if (window.location.hash && window.location.hash.length > 1) {
    const rawHash = window.location.hash.slice(1);
    const [hashPath, hashQuery = ""] = rawHash.split("?");
    return extractThreadIdFromUrl(hashPath, hashQuery);
  }
  return null;
}

function detectInitialLanguage() {
  const docLang = document.documentElement?.lang;
  if (docLang && docLang.trim()) {
    return resolveSupportedLanguage(docLang);
  }
  return resolveSupportedLanguage(navigator.language || "en");
}

/**
 * Inspect React Fiber ancestors of the active composer to locate T3 Code's native
 * `onCompactContext` callback and `compactDisabled` / `compactThreadUnavailable` flags.
 */
function findNativeCompactBridge() {
  const anchorSelectors = [
    "[data-chat-composer-form]",
    "[data-chat-composer-surface]",
    "[data-chat-composer-footer-controls]",
    "[data-chat-composer-controls]",
    "[data-chat-column]",
  ];

  for (const sel of anchorSelectors) {
    const domNode = document.querySelector(sel);
    if (!domNode) continue;
    const fiberKey = Object.keys(domNode).find((k) => k.startsWith("__reactFiber$"));
    if (!fiberKey) continue;

    let fiber = domNode[fiberKey];
    let steps = 0;
    while (fiber && steps < 45) {
      const props = fiber.memoizedProps;
      if (props && typeof props.onCompactContext === "function") {
        return {
          onCompactContext: props.onCompactContext,
          compactDisabled: Boolean(props.compactDisabled),
          compactThreadUnavailable: Boolean(props.compactThreadUnavailable),
        };
      }
      fiber = fiber.return;
      steps += 1;
    }
  }
  return null;
}

const DEFAULT_PREFS = {
  placement: "composer", // 'composer' | 'header' | 'floating'
  format: "compact", // 'compact' | 'percent' | 'tokens'
  hidden: false,
  floatingX: null,
  floatingY: null,
  autoCompactEnabled: false,
  autoCompactTokens: 200_000,
};

function loadPrefs() {
  try {
    const raw = window.localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_PREFS };
    const parsed = JSON.parse(raw);
    const parsedThreshold = parseTokenInput(parsed.autoCompactTokens);
    return {
      placement:
        parsed.placement === "header" || parsed.placement === "floating"
          ? parsed.placement
          : "composer",
      format:
        parsed.format === "percent" || parsed.format === "tokens"
          ? parsed.format
          : "compact",
      hidden: Boolean(parsed.hidden),
      floatingX: typeof parsed.floatingX === "number" ? parsed.floatingX : null,
      floatingY: typeof parsed.floatingY === "number" ? parsed.floatingY : null,
      autoCompactEnabled: Boolean(parsed.autoCompactEnabled),
      autoCompactTokens: parsedThreshold ?? DEFAULT_PREFS.autoCompactTokens,
    };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

function savePrefs(prefs) {
  try {
    window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {}
}

function ensureStylesheet() {
  if (document.querySelector('link[data-t3ctx-style="true"]')) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = STYLE_HREF;
  link.dataset.t3ctxStyle = "true";
  document.head.appendChild(link);
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function createRingSvg() {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "t3ctx-ring");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");

  const track = document.createElementNS(SVG_NS, "circle");
  track.setAttribute("class", "t3ctx-ring-track");
  track.setAttribute("cx", "8");
  track.setAttribute("cy", "8");
  track.setAttribute("r", String(RING_RADIUS));

  const fill = document.createElementNS(SVG_NS, "circle");
  fill.setAttribute("class", "t3ctx-ring-fill");
  fill.setAttribute("cx", "8");
  fill.setAttribute("cy", "8");
  fill.setAttribute("r", String(RING_RADIUS));
  fill.setAttribute("stroke-dasharray", String(RING_CIRCUMFERENCE));
  fill.setAttribute("stroke-dashoffset", String(RING_CIRCUMFERENCE));

  svg.appendChild(track);
  svg.appendChild(fill);
  return { svg, fill };
}

function findAnchorContainer(placement) {
  if (placement === "floating") {
    return { container: document.body, effectivePlacement: "floating" };
  }

  if (placement === "composer") {
    const composerSelectors = [
      "[data-chat-composer-footer-controls]",
      "[data-chat-composer-controls]",
      "[data-chat-composer-actions]",
    ];
    for (const sel of composerSelectors) {
      const target = document.querySelector(sel);
      if (target) return { container: target, effectivePlacement: "composer" };
    }
  }

  if (placement === "header" || placement === "composer") {
    const header = document.querySelector("[data-chat-header]");
    if (header) return { container: header, effectivePlacement: "header" };
  }

  return { container: document.body, effectivePlacement: "floating" };
}

function initContextWindowPlugin() {
  if (window[MOUNT_GUARD]) return;
  window[MOUNT_GUARD] = true;

  ensureStylesheet();

  const state = {
    prefs: loadPrefs(),
    i18n: createTranslator(detectInitialLanguage()),
    threadId: readCurrentThreadId(),
    snapshot: null,
    loading: false,
    popoverOpen: false,
    abortController: null,
    wsDebounceTimer: null,
    mountScheduled: false,
    // Auto-compact runtime state (keyed by threadId)
    threadAutoState: new Map(), // threadId -> { lastTrigger, dismissedUntilBelow }
    countdown: null, // { threadId, secondsLeft, timerId }
    autoStatus: { kind: "idle", text: "" },
    inputDraft: null,
    inputError: "",
  };

  function applyLanguage(rawLang) {
    if (typeof rawLang !== "string" || !rawLang.trim()) return;
    const resolved = resolveSupportedLanguage(rawLang);
    if (resolved === state.i18n.lang) return;
    state.i18n = createTranslator(resolved);
    popover.setAttribute("aria-label", state.i18n.t("dialogAria"));
    grip.title = state.i18n.t("dragTitle");
    renderPill();
    if (state.popoverOpen) renderPopover();
  }

  function syncDesktopLanguage() {
    try {
      const getter = window.desktopBridge?.getClientSettings;
      if (typeof getter === "function") {
        Promise.resolve(getter())
          .then((settings) => {
            if (settings && typeof settings.language === "string") {
              applyLanguage(settings.language);
            }
          })
          .catch(() => {});
      }
    } catch {}
  }

  function getThreadAutoRecord(threadId) {
    if (!threadId) return null;
    let rec = state.threadAutoState.get(threadId);
    if (!rec) {
      rec = { lastTrigger: null, dismissedUntilBelow: false };
      state.threadAutoState.set(threadId, rec);
    }
    return rec;
  }

  function clearCountdown() {
    if (state.countdown) {
      clearInterval(state.countdown.timerId);
      state.countdown = null;
    }
  }

  // Build root pill host
  const host = el("div", "t3ctx-host");
  host.dataset.t3ctxRoot = "true";

  const pill = el("button", "t3ctx-pill");
  pill.type = "button";
  pill.setAttribute("aria-haspopup", "dialog");
  pill.setAttribute("aria-expanded", "false");

  const grip = el("span", "t3ctx-drag-grip", "⋮⋮");
  grip.title = state.i18n.t("dragTitle");
  const ring = createRingSvg();
  const pillText = el("span", "t3ctx-pill-text", state.i18n.t("pillEmpty"));
  const pillAutoBadge = el("span", "t3ctx-pill-auto");
  pillAutoBadge.hidden = true;

  pill.appendChild(grip);
  pill.appendChild(ring.svg);
  pill.appendChild(pillText);
  pill.appendChild(pillAutoBadge);
  host.appendChild(pill);

  // Build popover
  const popover = el("div", "t3ctx-popover");
  popover.setAttribute("role", "dialog");
  popover.setAttribute("aria-label", state.i18n.t("dialogAria"));
  popover.hidden = true;
  document.body.appendChild(popover);

  function clampFloatingPosition(x, y) {
    const rect = host.getBoundingClientRect();
    const w = rect.width || 150;
    const h = rect.height || 28;
    const maxX = Math.max(8, window.innerWidth - w - 8);
    const maxY = Math.max(8, window.innerHeight - h - 8);
    return {
      x: Math.min(maxX, Math.max(8, x)),
      y: Math.min(maxY, Math.max(8, y)),
    };
  }

  function applyFloatingCoordinates() {
    if (host.dataset.placement !== "floating") {
      host.style.left = "";
      host.style.top = "";
      host.style.right = "";
      host.style.bottom = "";
      return;
    }
    if (state.prefs.floatingX !== null && state.prefs.floatingY !== null) {
      const clamped = clampFloatingPosition(state.prefs.floatingX, state.prefs.floatingY);
      host.style.left = `${clamped.x}px`;
      host.style.top = `${clamped.y}px`;
      host.style.right = "auto";
      host.style.bottom = "auto";
    } else {
      host.style.left = "auto";
      host.style.top = "auto";
      host.style.right = "16px";
      host.style.bottom = "16px";
    }
  }

  function positionPopover() {
    if (!state.popoverOpen) return;
    const pillRect = pill.getBoundingClientRect();
    const popWidth = 316;
    const popHeight = popover.offsetHeight || 340;
    const margin = 8;

    let left = pillRect.right - popWidth;
    if (left < margin) left = pillRect.left;
    if (left + popWidth > window.innerWidth - margin) {
      left = Math.max(margin, window.innerWidth - popWidth - margin);
    }

    const spaceAbove = pillRect.top;
    const spaceBelow = window.innerHeight - pillRect.bottom;
    let top;
    if (spaceAbove >= popHeight + margin || spaceAbove > spaceBelow) {
      top = Math.max(margin, pillRect.top - popHeight - margin);
    } else {
      top = Math.min(window.innerHeight - popHeight - margin, pillRect.bottom + margin);
    }

    popover.style.left = `${Math.round(left)}px`;
    popover.style.top = `${Math.round(top)}px`;
  }

  function mountHost() {
    state.mountScheduled = false;
    const shouldShow = Boolean(state.threadId) && !state.prefs.hidden;
    host.dataset.hidden = shouldShow ? "false" : "true";

    if (!shouldShow) {
      if (state.popoverOpen) closePopover();
      return;
    }

    const { container, effectivePlacement } = findAnchorContainer(state.prefs.placement);
    host.dataset.placement = effectivePlacement;
    if (host.parentElement !== container) {
      container.appendChild(host);
    }
    applyFloatingCoordinates();
    if (state.popoverOpen) positionPopover();
  }

  function scheduleMount() {
    if (state.mountScheduled) return;
    state.mountScheduled = true;
    window.requestAnimationFrame(mountHost);
  }

  function executeNativeCompact(reason = "auto") {
    const tid = state.threadId;
    if (!tid) return false;
    const bridge = findNativeCompactBridge();
    if (!bridge || bridge.compactThreadUnavailable || bridge.compactDisabled) {
      return false;
    }
    const usedNow = state.snapshot?.usage?.usedTokens ?? 0;
    const rec = getThreadAutoRecord(tid);
    if (rec) {
      rec.lastTrigger = {
        timestampMs: Date.now(),
        usedTokensAtTrigger: usedNow,
        droppedBelowSinceTrigger: false,
      };
      rec.dismissedUntilBelow = false;
    }
    clearCountdown();
    const { t } = state.i18n;
    state.autoStatus = {
      kind: "triggered",
      text:
        reason === "manual"
          ? t("statusTriggeredManual")
          : t("statusTriggeredAuto", { used: formatCompactTokens(usedNow) }),
    };
    try {
      bridge.onCompactContext();
    } catch {
      return false;
    }
    renderPill();
    if (state.popoverOpen) renderPopover();
    return true;
  }

  function evaluateAutoCompact() {
    const tid = state.threadId;
    const usage = state.snapshot?.usage ?? null;
    if (!tid || !usage) {
      clearCountdown();
      state.autoStatus = { kind: "idle", text: "" };
      return;
    }

    const rec = getThreadAutoRecord(tid);
    const threshold = state.prefs.autoCompactTokens;
    const { t } = state.i18n;

    // Reset dismissal & mark re-armed once context actually drops below threshold
    if (typeof usage.usedTokens === "number" && usage.usedTokens < threshold) {
      if (rec?.lastTrigger) {
        rec.lastTrigger.droppedBelowSinceTrigger = true;
      }
      if (rec?.dismissedUntilBelow) {
        rec.dismissedUntilBelow = false;
      }
    }

    const bridge = findNativeCompactBridge();
    const isBusy = Boolean(state.snapshot?.activity?.isBusy);
    const compactSupported = bridge ? !bridge.compactThreadUnavailable : false;
    const compactDisabled = bridge ? bridge.compactDisabled : true;

    const decision = evaluateAutoCompactDecision({
      enabled: state.prefs.autoCompactEnabled,
      thresholdTokens: threshold,
      usedTokens: usage.usedTokens,
      isBusy,
      compactSupported,
      compactDisabled,
      nowMs: Date.now(),
      lastTrigger: rec?.lastTrigger ?? null,
      dismissedUntilBelow: rec?.dismissedUntilBelow ?? false,
    });

    if (decision.action !== "trigger") {
      clearCountdown();
    }

    switch (decision.action) {
      case "disabled":
      case "below_threshold":
        state.autoStatus = { kind: "idle", text: "" };
        break;
      case "unavailable":
        state.autoStatus = {
          kind: "unavailable",
          text: t("statusUnsupported"),
        };
        break;
      case "dismissed":
        state.autoStatus = {
          kind: "dismissed",
          text: t("statusDismissed"),
        };
        break;
      case "waiting_idle":
        state.autoStatus = {
          kind: "waiting",
          text: t("statusWaiting", { threshold: formatCompactTokens(threshold) }),
        };
        break;
      case "cooldown":
        state.autoStatus = {
          kind: "cooldown",
          text:
            decision.reason === "no_significant_growth"
              ? t("statusCooldownGrowth")
              : t("statusCooldownPause"),
        };
        break;
      case "trigger": {
        if (state.countdown && state.countdown.threadId === tid) {
          break;
        }
        clearCountdown();
        let secondsLeft = AUTO_COMPACT_GRACE_SECONDS;
        state.autoStatus = {
          kind: "countdown",
          text: t("statusCountdown", { sec: secondsLeft }),
        };
        const timerId = setInterval(() => {
          if (state.threadId !== tid || !state.prefs.autoCompactEnabled) {
            clearCountdown();
            return;
          }
          secondsLeft -= 1;
          if (secondsLeft <= 0) {
            clearCountdown();
            const freshBridge = findNativeCompactBridge();
            const stillIdle =
              !state.snapshot?.activity?.isBusy &&
              freshBridge &&
              !freshBridge.compactDisabled &&
              !freshBridge.compactThreadUnavailable;
            if (stillIdle) {
              executeNativeCompact("auto");
            } else {
              evaluateAutoCompact();
              renderPill();
              if (state.popoverOpen) renderPopover();
            }
            return;
          }
          state.autoStatus = {
            kind: "countdown",
            text: state.i18n.t("statusCountdown", { sec: secondsLeft }),
          };
          renderPill();
          if (state.popoverOpen) renderPopover();
        }, 1000);
        state.countdown = { threadId: tid, secondsLeft, timerId };
        break;
      }
    }
  }

  function renderPill() {
    const { t, numberLocale } = state.i18n;
    const usage = state.snapshot?.usage ?? null;
    const pct = usage?.usedPercentage ?? null;
    const severity = computeSeverity(pct);

    pill.dataset.severity = severity;
    pillText.textContent = formatPillText(usage, state.prefs.format, t("pillEmpty"));

    const ratio = typeof pct === "number" ? Math.min(1, Math.max(0, pct / 100)) : 0;
    const dashOffset = RING_CIRCUMFERENCE * (1 - ratio);
    ring.fill.setAttribute("stroke-dashoffset", String(dashOffset));

    if (state.autoStatus.kind === "countdown") {
      pillAutoBadge.hidden = false;
      pillAutoBadge.dataset.state = "countdown";
      const sec = state.autoStatus.text.match(/\d+/)?.[0] ?? "";
      pillAutoBadge.textContent = `⚡${sec}s`;
    } else if (state.autoStatus.kind === "waiting") {
      pillAutoBadge.hidden = false;
      pillAutoBadge.dataset.state = "waiting";
      pillAutoBadge.textContent = "⏳";
    } else if (state.prefs.autoCompactEnabled) {
      pillAutoBadge.hidden = false;
      pillAutoBadge.dataset.state = "armed";
      pillAutoBadge.textContent = `⚡${formatCompactTokens(state.prefs.autoCompactTokens)}`;
    } else {
      pillAutoBadge.hidden = true;
    }

    const autoHint = state.prefs.autoCompactEnabled
      ? `\n${t("pillAutoHint", { threshold: formatCompactTokens(state.prefs.autoCompactTokens) })}`
      : "";

    if (usage) {
      const exactUsed = formatExactTokens(usage.usedTokens, numberLocale);
      const exactMax = usage.maxTokens
        ? formatExactTokens(usage.maxTokens, numberLocale)
        : t("unknown");
      const pctLabel = pct !== null ? ` (${formatPercent(pct)})` : "";
      pill.title = `${t("pillTooltipTitle")}: ${exactUsed} / ${exactMax}${pctLabel}${autoHint}\n${t("pillTooltipHint")}`;
    } else {
      pill.title = `${t("pillTooltipTitle")}${autoHint} · ${t("pillTooltipHint")}`;
    }
  }

  function buildSegmentedControl(options, activeValue, onSelect) {
    const group = el("div", "t3ctx-seg");
    for (const opt of options) {
      const btn = el("button", "t3ctx-seg-btn", opt.label);
      btn.type = "button";
      btn.dataset.active = opt.value === activeValue ? "true" : "false";
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        onSelect(opt.value);
      });
      group.appendChild(btn);
    }
    return group;
  }

  function applyThresholdInput(rawVal) {
    const parsed = parseTokenInput(rawVal);
    if (parsed === null) {
      state.inputError = state.i18n.t("inputError");
      renderPopover();
      return;
    }
    state.inputError = "";
    state.inputDraft = null;
    state.prefs.autoCompactTokens = parsed;
    state.prefs.autoCompactEnabled = true;
    const rec = getThreadAutoRecord(state.threadId);
    if (rec) rec.dismissedUntilBelow = false;
    savePrefs(state.prefs);
    evaluateAutoCompact();
    renderPill();
    renderPopover();
  }

  function renderPopover() {
    const { t, numberLocale } = state.i18n;
    // Preserve input focus value if user was typing
    const activeInput = popover.querySelector(".t3ctx-input");
    const wasInputFocused = document.activeElement === activeInput;
    if (wasInputFocused && activeInput) {
      state.inputDraft = activeInput.value;
    }

    popover.textContent = "";
    const snap = state.snapshot;
    const usage = snap?.usage ?? null;
    const provider = snap?.provider ?? null;
    const pct = usage?.usedPercentage ?? null;
    const severity = computeSeverity(pct);

    // Header
    const header = el("div", "t3ctx-pop-header");
    const titleBox = el("div");
    titleBox.appendChild(el("div", "t3ctx-pop-title", t("title")));
    const subtitleParts = [];
    if (provider?.label) subtitleParts.push(provider.label);
    if (provider?.model) subtitleParts.push(provider.model);
    titleBox.appendChild(
      el(
        "div",
        "t3ctx-pop-subtitle",
        subtitleParts.length > 0 ? subtitleParts.join(" · ") : t("waitingThread"),
      ),
    );
    header.appendChild(titleBox);
    header.appendChild(el("span", "t3ctx-badge", pct !== null ? formatPercent(pct) : "—"));
    popover.appendChild(header);

    // Progress bar + auto-compact tick (custom plugin threshold or provider threshold)
    const barWrap = el("div", "t3ctx-bar-wrap");
    const barFill = el("div", "t3ctx-bar-fill");
    barFill.dataset.severity = severity;
    barFill.style.width = `${pct !== null ? Math.min(100, Math.max(0, pct)) : 0}%`;
    barWrap.appendChild(barFill);

    if (
      usage?.autoCompactThreshold &&
      usage?.maxTokens &&
      usage.autoCompactThreshold > 0 &&
      usage.autoCompactThreshold < usage.maxTokens
    ) {
      const tickPct = (usage.autoCompactThreshold / usage.maxTokens) * 100;
      const tick = el("div", "t3ctx-bar-tick");
      tick.style.left = `${tickPct}%`;
      tick.title = t("systemThresholdTip", {
        threshold: formatCompactTokens(usage.autoCompactThreshold),
      });
      barWrap.appendChild(tick);
    }

    if (
      state.prefs.autoCompactEnabled &&
      usage?.maxTokens &&
      state.prefs.autoCompactTokens > 0 &&
      state.prefs.autoCompactTokens < usage.maxTokens
    ) {
      const customTickPct = (state.prefs.autoCompactTokens / usage.maxTokens) * 100;
      const customTick = el("div", "t3ctx-bar-tick");
      customTick.dataset.kind = "custom";
      customTick.style.left = `${customTickPct}%`;
      customTick.title = t("customThresholdTip", {
        threshold: formatCompactTokens(state.prefs.autoCompactTokens),
      });
      barWrap.appendChild(customTick);
    }
    popover.appendChild(barWrap);

    // 3 main metric cards
    const metrics = el("div", "t3ctx-metrics");
    const cards = [
      {
        label: t("used"),
        value: usage ? formatExactTokens(usage.usedTokens, numberLocale) : "—",
      },
      {
        label: t("remaining"),
        value:
          usage && usage.remainingTokens !== null
            ? formatExactTokens(usage.remainingTokens, numberLocale)
            : "—",
      },
      {
        label: t("limit"),
        value:
          usage && usage.maxTokens !== null
            ? formatExactTokens(usage.maxTokens, numberLocale)
            : "—",
      },
    ];
    for (const c of cards) {
      const card = el("div", "t3ctx-metric-card");
      card.appendChild(el("div", "t3ctx-metric-label", c.label));
      card.appendChild(el("div", "t3ctx-metric-value", c.value));
      metrics.appendChild(card);
    }
    popover.appendChild(metrics);

    // Auto-Compact Section
    const autoSection = el("div", "t3ctx-section");
    const autoTitle = el("div", "t3ctx-section-title");
    autoTitle.appendChild(el("span", null, t("autoCompactTitle")));
    const toggleBtn = el(
      "button",
      "t3ctx-toggle-btn",
      state.prefs.autoCompactEnabled
        ? t("onWithThreshold", {
            threshold: formatCompactTokens(state.prefs.autoCompactTokens),
          })
        : t("off"),
    );
    toggleBtn.type = "button";
    toggleBtn.dataset.on = state.prefs.autoCompactEnabled ? "true" : "false";
    toggleBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      state.prefs.autoCompactEnabled = !state.prefs.autoCompactEnabled;
      const rec = getThreadAutoRecord(state.threadId);
      if (state.prefs.autoCompactEnabled && rec) {
        rec.dismissedUntilBelow = false;
      }
      if (!state.prefs.autoCompactEnabled) {
        clearCountdown();
      }
      savePrefs(state.prefs);
      evaluateAutoCompact();
      renderPill();
      renderPopover();
    });
    autoTitle.appendChild(toggleBtn);
    autoSection.appendChild(autoTitle);

    // Preset buttons
    const presetsRow = el("div", "t3ctx-presets");
    for (const preset of AUTO_COMPACT_PRESETS) {
      const pBtn = el("button", "t3ctx-preset-btn", formatCompactTokens(preset));
      pBtn.type = "button";
      pBtn.dataset.active =
        state.prefs.autoCompactTokens === preset ? "true" : "false";
      pBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        state.inputError = "";
        state.inputDraft = null;
        state.prefs.autoCompactTokens = preset;
        state.prefs.autoCompactEnabled = true;
        const rec = getThreadAutoRecord(state.threadId);
        if (rec) rec.dismissedUntilBelow = false;
        savePrefs(state.prefs);
        evaluateAutoCompact();
        renderPill();
        renderPopover();
      });
      presetsRow.appendChild(pBtn);
    }
    autoSection.appendChild(presetsRow);

    // Custom threshold input
    const inputRow = el("div", "t3ctx-input-row");
    const thresholdInput = el("input", "t3ctx-input");
    thresholdInput.type = "text";
    thresholdInput.placeholder = t("inputPlaceholder");
    thresholdInput.value =
      state.inputDraft !== null
        ? state.inputDraft
        : formatCompactTokens(state.prefs.autoCompactTokens);
    thresholdInput.addEventListener("click", (ev) => ev.stopPropagation());
    thresholdInput.addEventListener("input", () => {
      state.inputDraft = thresholdInput.value;
      if (state.inputError) {
        state.inputError = "";
      }
    });
    thresholdInput.addEventListener("keydown", (ev) => {
      ev.stopPropagation();
      if (ev.key === "Enter") {
        ev.preventDefault();
        applyThresholdInput(thresholdInput.value);
      }
    });

    const applyBtn = el("button", "t3ctx-action-btn", t("setBtn"));
    applyBtn.type = "button";
    applyBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      applyThresholdInput(thresholdInput.value);
    });

    inputRow.appendChild(thresholdInput);
    inputRow.appendChild(applyBtn);
    autoSection.appendChild(inputRow);

    if (state.inputError) {
      autoSection.appendChild(el("div", "t3ctx-input-error", state.inputError));
    }

    if (state.autoStatus.kind !== "idle" && state.autoStatus.text) {
      const statusBox = el("div", "t3ctx-auto-status");
      statusBox.dataset.tone =
        state.autoStatus.kind === "countdown" || state.autoStatus.kind === "waiting"
          ? "warning"
          : "muted";
      statusBox.appendChild(el("span", null, state.autoStatus.text));

      if (state.autoStatus.kind === "countdown" || state.autoStatus.kind === "waiting") {
        const cancelBtn = el("button", "t3ctx-action-btn", t("cancelBtn"));
        cancelBtn.type = "button";
        cancelBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          clearCountdown();
          const rec = getThreadAutoRecord(state.threadId);
          if (rec) rec.dismissedUntilBelow = true;
          evaluateAutoCompact();
          renderPill();
          renderPopover();
        });
        statusBox.appendChild(cancelBtn);
      } else if (state.autoStatus.kind === "dismissed") {
        const resumeBtn = el("button", "t3ctx-action-btn", t("enableBtn"));
        resumeBtn.type = "button";
        resumeBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          const rec = getThreadAutoRecord(state.threadId);
          if (rec) rec.dismissedUntilBelow = false;
          evaluateAutoCompact();
          renderPill();
          renderPopover();
        });
        statusBox.appendChild(resumeBtn);
      }

      autoSection.appendChild(statusBox);
    }
    popover.appendChild(autoSection);

    // Breakdown section
    const breakdownSection = el("div", "t3ctx-section");
    const bdTitle = el("div", "t3ctx-section-title");
    bdTitle.appendChild(el("span", null, t("breakdownTitle")));
    if (usage?.cacheHitRate !== null && usage?.cacheHitRate !== undefined) {
      bdTitle.appendChild(el("span", null, t("cacheHit", { rate: usage.cacheHitRate })));
    }
    breakdownSection.appendChild(bdTitle);

    if (usage?.breakdown) {
      const grid = el("div", "t3ctx-breakdown-grid");
      const rows = [
        ["Input", formatCompactTokens(usage.breakdown.inputTokens)],
        ["Cached", formatCompactTokens(usage.breakdown.cachedInputTokens)],
        ["Output", formatCompactTokens(usage.breakdown.outputTokens)],
        ["Reasoning", formatCompactTokens(usage.breakdown.reasoningOutputTokens)],
      ];
      for (const [k, v] of rows) {
        const row = el("div", "t3ctx-breakdown-row");
        row.appendChild(el("span", "t3ctx-breakdown-key", k));
        row.appendChild(el("span", "t3ctx-breakdown-val", v));
        grid.appendChild(row);
      }
      breakdownSection.appendChild(grid);
    } else {
      breakdownSection.appendChild(
        el(
          "div",
          "t3ctx-note",
          usage ? t("noteNoBreakdown") : t("noteNoTokens"),
        ),
      );
    }
    popover.appendChild(breakdownSection);

    // Turn history mini chart (when available)
    const history = Array.isArray(snap?.turnHistory) ? snap.turnHistory : [];
    if (history.length > 0 || (snap?.compactionCount ?? 0) > 0) {
      const histSection = el("div", "t3ctx-section");
      const histTitle = el("div", "t3ctx-section-title");
      histTitle.appendChild(el("span", null, t("historyTitle", { count: history.length })));
      if (snap.compactionCount > 0) {
        histTitle.appendChild(
          el("span", null, t("compactionsCount", { count: snap.compactionCount })),
        );
      }
      histSection.appendChild(histTitle);

      if (history.length > 0) {
        const maxVal = Math.max(
          ...history.map((h) => h.usedTokens || 0),
          usage?.maxTokens ? Math.round(usage.maxTokens * 0.1) : 1,
        );
        const chart = el("div", "t3ctx-chart");
        for (const item of history) {
          const bar = el("div", "t3ctx-chart-bar");
          const hPct = Math.max(8, Math.min(100, Math.round((item.usedTokens / maxVal) * 100)));
          bar.style.height = `${hPct}%`;
          bar.title = t("turnTooltip", {
            ordinal: item.ordinal,
            tokens: formatExactTokens(item.usedTokens, numberLocale),
          });
          chart.appendChild(bar);
        }
        histSection.appendChild(chart);
      }
      popover.appendChild(histSection);
    }

    // Settings section
    const settingsSection = el("div", "t3ctx-section");
    const posRow = el("div", "t3ctx-controls-row");
    posRow.appendChild(el("span", "t3ctx-controls-label", t("positionLabel")));
    posRow.appendChild(
      buildSegmentedControl(
        [
          { value: "composer", label: t("posComposer") },
          { value: "header", label: t("posHeader") },
          { value: "floating", label: t("posFloating") },
        ],
        state.prefs.placement,
        (nextPlacement) => {
          state.prefs.placement = nextPlacement;
          savePrefs(state.prefs);
          mountHost();
          renderPopover();
          positionPopover();
        },
      ),
    );
    settingsSection.appendChild(posRow);

    const fmtRow = el("div", "t3ctx-controls-row");
    fmtRow.appendChild(el("span", "t3ctx-controls-label", t("formatLabel")));
    fmtRow.appendChild(
      buildSegmentedControl(
        [
          { value: "compact", label: t("fmtAll") },
          { value: "percent", label: t("fmtPercent") },
          { value: "tokens", label: t("fmtTokens") },
        ],
        state.prefs.format,
        (nextFormat) => {
          state.prefs.format = nextFormat;
          savePrefs(state.prefs);
          renderPill();
          renderPopover();
        },
      ),
    );
    settingsSection.appendChild(fmtRow);
    popover.appendChild(settingsSection);

    // Footer actions
    const footer = el("div", "t3ctx-pop-footer");
    footer.appendChild(el("span", null, "Alt+Shift+C"));

    const actions = el("div");
    actions.style.display = "flex";
    actions.style.gap = "5px";

    const bridge = findNativeCompactBridge();
    const compactNowBtn = el("button", "t3ctx-action-btn", t("compactNowBtn"));
    compactNowBtn.type = "button";
    const canManualCompact =
      Boolean(bridge) &&
      !bridge.compactDisabled &&
      !bridge.compactThreadUnavailable &&
      !snap?.activity?.isBusy;
    compactNowBtn.disabled = !canManualCompact;
    compactNowBtn.title = !bridge || bridge.compactThreadUnavailable
      ? t("compactTipUnsupported")
      : canManualCompact
        ? t("compactTipReady")
        : t("compactTipBusy");
    compactNowBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      executeNativeCompact("manual");
    });
    actions.appendChild(compactNowBtn);

    if (state.prefs.placement === "floating" && state.prefs.floatingX !== null) {
      const resetPosBtn = el("button", "t3ctx-action-btn", t("resetPosBtn"));
      resetPosBtn.type = "button";
      resetPosBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        state.prefs.floatingX = null;
        state.prefs.floatingY = null;
        savePrefs(state.prefs);
        applyFloatingCoordinates();
        positionPopover();
      });
      actions.appendChild(resetPosBtn);
    }

    const refreshBtn = el("button", "t3ctx-action-btn", "↻");
    refreshBtn.type = "button";
    refreshBtn.title = t("refreshTitle");
    refreshBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      void fetchSnapshot();
    });
    actions.appendChild(refreshBtn);
    footer.appendChild(actions);
    popover.appendChild(footer);

    if (wasInputFocused) {
      const nextInput = popover.querySelector(".t3ctx-input");
      if (nextInput) {
        nextInput.focus();
        const len = nextInput.value.length;
        nextInput.setSelectionRange(len, len);
      }
    }
  }

  function openPopover() {
    state.popoverOpen = true;
    state.inputDraft = null;
    state.inputError = "";
    pill.setAttribute("aria-expanded", "true");
    popover.hidden = false;
    renderPopover();
    positionPopover();
    void fetchSnapshot();
  }

  function closePopover() {
    state.popoverOpen = false;
    state.inputDraft = null;
    state.inputError = "";
    pill.setAttribute("aria-expanded", "false");
    popover.hidden = true;
  }

  async function fetchSnapshot() {
    const tid = state.threadId;
    if (!tid) {
      state.snapshot = null;
      clearCountdown();
      renderPill();
      return;
    }

    if (state.abortController) {
      state.abortController.abort();
    }
    const controller = new AbortController();
    state.abortController = controller;
    state.loading = true;

    try {
      const apiBase = resolveApiBaseUrl();
      const url = `${apiBase}/context-window?threadId=${encodeURIComponent(tid)}`;
      const res = await fetch(url, {
        cache: "no-store",
        signal: controller.signal,
      });
      if (!res.ok) return;
      const data = await res.json();
      if (state.threadId !== tid) return;
      state.snapshot = data;
      if (typeof data?.uiLanguage === "string" && data.uiLanguage.trim()) {
        applyLanguage(data.uiLanguage);
      }
      evaluateAutoCompact();
      renderPill();
      if (state.popoverOpen) {
        renderPopover();
        positionPopover();
      }
    } catch (err) {
      if (err && err.name === "AbortError") return;
    } finally {
      if (state.abortController === controller) {
        state.abortController = null;
      }
      state.loading = false;
    }
  }

  function scheduleWsRefresh() {
    if (!state.threadId || document.hidden) return;
    if (state.wsDebounceTimer !== null) {
      clearTimeout(state.wsDebounceTimer);
    }
    state.wsDebounceTimer = setTimeout(() => {
      state.wsDebounceTimer = null;
      void fetchSnapshot();
    }, WS_DEBOUNCE_MS);
  }

  function syncRoute() {
    const nextThreadId = readCurrentThreadId();
    if (nextThreadId !== state.threadId) {
      clearCountdown();
      state.threadId = nextThreadId;
      state.snapshot = null;
      state.autoStatus = { kind: "idle", text: "" };
      if (state.popoverOpen) closePopover();
      renderPill();
      mountHost();
      if (nextThreadId) {
        void fetchSnapshot();
      }
    } else {
      scheduleMount();
    }
  }

  // Passive WebSocket tap to react immediately to usage_update / provider_turn events
  function installPassiveWebSocketTap() {
    const NativeWebSocket = window.WebSocket;
    if (typeof NativeWebSocket !== "function" || NativeWebSocket.__t3ctxWrapped) return;

    function ObservedWebSocket(url, protocols) {
      try {
        const parsedWs = new URL(String(url));
        if (
          parsedWs.hostname === "127.0.0.1" ||
          parsedWs.hostname === "localhost"
        ) {
          const httpProto = parsedWs.protocol === "wss:" ? "https:" : "http:";
          detectedBackendOrigin = `${httpProto}//${parsedWs.host}`;
        }
      } catch {}
      const ws =
        protocols !== undefined
          ? new NativeWebSocket(url, protocols)
          : new NativeWebSocket(url);
      ws.addEventListener("message", (event) => {
        try {
          if (shouldRefreshFromWsPayload(event.data, state.threadId)) {
            scheduleWsRefresh();
          }
        } catch {}
      });
      return ws;
    }

    ObservedWebSocket.prototype = NativeWebSocket.prototype;
    ObservedWebSocket.CONNECTING = NativeWebSocket.CONNECTING;
    ObservedWebSocket.OPEN = NativeWebSocket.OPEN;
    ObservedWebSocket.CLOSING = NativeWebSocket.CLOSING;
    ObservedWebSocket.CLOSED = NativeWebSocket.CLOSED;
    ObservedWebSocket.__t3ctxWrapped = true;
    window.WebSocket = ObservedWebSocket;
  }

  // Dragging support for floating placement
  let dragState = null;
  pill.addEventListener("pointerdown", (ev) => {
    if (host.dataset.placement !== "floating") return;
    if (ev.button !== 0) return;
    const rect = host.getBoundingClientRect();
    dragState = {
      pointerId: ev.pointerId,
      startX: ev.clientX,
      startY: ev.clientY,
      originX: rect.left,
      originY: rect.top,
      moved: false,
    };
  });

  window.addEventListener("pointermove", (ev) => {
    if (!dragState || ev.pointerId !== dragState.pointerId) return;
    const dx = ev.clientX - dragState.startX;
    const dy = ev.clientY - dragState.startY;
    if (!dragState.moved && Math.hypot(dx, dy) < 5) return;
    dragState.moved = true;
    host.dataset.dragging = "true";
    const clamped = clampFloatingPosition(dragState.originX + dx, dragState.originY + dy);
    state.prefs.floatingX = clamped.x;
    state.prefs.floatingY = clamped.y;
    applyFloatingCoordinates();
    if (state.popoverOpen) positionPopover();
  });

  window.addEventListener("pointerup", (ev) => {
    if (!dragState || ev.pointerId !== dragState.pointerId) return;
    const wasMoved = dragState.moved;
    dragState = null;
    host.dataset.dragging = "false";
    if (wasMoved) {
      savePrefs(state.prefs);
      pill.dataset.suppressClick = "true";
      setTimeout(() => {
        delete pill.dataset.suppressClick;
      }, 0);
    }
  });

  pill.addEventListener("click", (ev) => {
    ev.stopPropagation();
    if (pill.dataset.suppressClick === "true") return;
    if (state.popoverOpen) closePopover();
    else openPopover();
  });

  document.addEventListener("click", (ev) => {
    if (!state.popoverOpen) return;
    const target = ev.target;
    if (target instanceof Node && (popover.contains(target) || host.contains(target))) {
      return;
    }
    closePopover();
  });

  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && state.popoverOpen) {
      closePopover();
      return;
    }
    if (ev.altKey && ev.shiftKey && (ev.code === "KeyC" || ev.key.toLowerCase() === "c")) {
      ev.preventDefault();
      state.prefs.hidden = !state.prefs.hidden;
      savePrefs(state.prefs);
      mountHost();
      if (!state.prefs.hidden && state.threadId) {
        void fetchSnapshot();
      }
    }
  });

  window.addEventListener("resize", () => {
    applyFloatingCoordinates();
    if (state.popoverOpen) positionPopover();
  });

  // SPA navigation hooks
  const origPushState = history.pushState;
  history.pushState = function patchedPushState(...args) {
    const ret = origPushState.apply(this, args);
    syncRoute();
    return ret;
  };
  const origReplaceState = history.replaceState;
  history.replaceState = function patchedReplaceState(...args) {
    const ret = origReplaceState.apply(this, args);
    syncRoute();
    return ret;
  };
  window.addEventListener("popstate", syncRoute);
  window.addEventListener("hashchange", syncRoute);

  // Keep widget anchored across React re-renders
  const observer = new MutationObserver(() => {
    if (!state.threadId || state.prefs.hidden) return;
    if (!host.isConnected || state.prefs.placement !== "floating") {
      scheduleMount();
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });

  // Gentle background refresh while tab is visible
  setInterval(() => {
    if (!document.hidden && state.threadId && !state.prefs.hidden) {
      void fetchSnapshot();
    }
  }, POLL_INTERVAL_MS);

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && state.threadId && !state.prefs.hidden) {
      void fetchSnapshot();
    }
  });

  installPassiveWebSocketTap();
  syncDesktopLanguage();
  renderPill();
  mountHost();
  if (state.threadId) {
    void fetchSnapshot();
  }
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initContextWindowPlugin, { once: true });
} else {
  initContextWindowPlugin();
}
