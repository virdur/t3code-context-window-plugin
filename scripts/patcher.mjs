import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  computeAsarHeaderSha256,
  getAsarNode,
  readAsarArchiveMeta,
  readAsarFile,
  repackAsarWithReplacements,
  summarizeAsarHeader,
  verifyAsarIntegrity,
} from "../src/asar.mjs";

export const BIN_ENTRY_PATH = "apps/server/dist/bin.mjs";
export const INDEX_ENTRY_PATH = "apps/server/dist/client/index.html";
export const EMBEDDED_CLIENT_FILES = [
  {
    srcRelPath: path.join("plugin", "context-window", "entry.js"),
    asarPath: "apps/server/dist/client/__t3_plugins/context-window/entry.js",
  },
  {
    srcRelPath: path.join("plugin", "context-window", "format.js"),
    asarPath: "apps/server/dist/client/__t3_plugins/context-window/format.js",
  },
  {
    srcRelPath: path.join("plugin", "context-window", "i18n.js"),
    asarPath: "apps/server/dist/client/__t3_plugins/context-window/i18n.js",
  },
  {
    srcRelPath: path.join("plugin", "context-window", "styles.css"),
    asarPath: "apps/server/dist/client/__t3_plugins/context-window/styles.css",
  },
];

export const BIN_MARKER_START = "/* T3_CONTEXT_PLUGIN_START */";
export const BIN_MARKER_END = "/* T3_CONTEXT_PLUGIN_END */";
export const HTML_MARKER_START = "<!-- T3_CONTEXT_PLUGIN_START -->";
export const HTML_MARKER_END = "<!-- T3_CONTEXT_PLUGIN_END -->";

export function resolveDefaultPluginRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

function asarContainsBackendEntry(asarPath) {
  if (!fs.existsSync(asarPath)) return false;
  try {
    const meta = readAsarArchiveMeta(asarPath);
    return Boolean(getAsarNode(meta.header, BIN_ENTRY_PATH));
  } catch {
    return false;
  }
}

export function resolveMacServerAsarFromAppsDirs(
  appsDirs = ["/Applications", path.join(os.homedir(), "Applications")],
) {
  const preferredBundleNames = [
    "T3 Code (Beta).app",
    "T3 Code.app",
    "T3 Code (Alpha).app",
  ];
  const candidateBundles = [];
  const seen = new Set();

  for (const dir of appsDirs) {
    if (!dir || !fs.existsSync(dir)) continue;
    for (const name of preferredBundleNames) {
      const full = path.join(dir, name);
      const key = full.toLowerCase();
      if (!seen.has(key) && fs.existsSync(full)) {
        seen.add(key);
        candidateBundles.push(full);
      }
    }
    try {
      for (const entry of fs.readdirSync(dir)) {
        if (!/^T3\s*Code.*\.app$/i.test(entry)) continue;
        const full = path.join(dir, entry);
        const key = full.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          candidateBundles.push(full);
        }
      }
    } catch {}
  }

  for (const bundle of candidateBundles) {
    const resDir = path.join(bundle, "Contents", "Resources");
    // Prefer server.asar only if a build splits it; standard macOS T3 Code bundles server inside app.asar
    const serverAsar = path.join(resDir, "server.asar");
    if (asarContainsBackendEntry(serverAsar)) {
      return serverAsar;
    }
    const appAsar = path.join(resDir, "app.asar");
    if (asarContainsBackendEntry(appAsar)) {
      return appAsar;
    }
  }

  for (const bundle of candidateBundles) {
    const appAsar = path.join(bundle, "Contents", "Resources", "app.asar");
    if (fs.existsSync(appAsar)) return appAsar;
  }

  return path.join(
    appsDirs[0] || "/Applications",
    "T3 Code (Beta).app",
    "Contents",
    "Resources",
    "app.asar",
  );
}

export function resolveDefaultServerAsarPath(platform = process.platform) {
  const envOverride = process.env.T3CODE_ASAR_PATH;
  if (envOverride && envOverride.trim()) {
    return path.resolve(envOverride.trim());
  }

  if (platform === "darwin") {
    return resolveMacServerAsarFromAppsDirs();
  }

  if (platform === "linux") {
    const linuxCandidates = [
      "/opt/T3 Code (Beta)/resources/app.asar",
      "/opt/T3 Code/resources/app.asar",
      "/opt/t3code/resources/app.asar",
    ];
    for (const candidate of linuxCandidates) {
      if (fs.existsSync(candidate)) return candidate;
    }
    return linuxCandidates[0];
  }

  const localAppData =
    process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  return path.join(localAppData, "Programs", "t3code", "resources", "server.asar");
}

/**
 * If `asarPath` resides inside a macOS `.app/Contents/Resources/*.asar` bundle,
 * return bundle and Info.plist metadata; otherwise return `null`.
 * @param {string} asarPath
 */
export function resolveMacAppBundle(asarPath) {
  const resolved = path.resolve(asarPath);
  const resourcesDir = path.dirname(resolved);
  const contentsDir = path.dirname(resourcesDir);
  const appBundlePath = path.dirname(contentsDir);
  const asarFileName = path.basename(resolved);

  if (
    path.basename(resourcesDir).toLowerCase() !== "resources" ||
    path.basename(contentsDir).toLowerCase() !== "contents" ||
    !appBundlePath.toLowerCase().endsWith(".app")
  ) {
    return null;
  }

  const infoPlistPath = path.join(contentsDir, "Info.plist");
  return {
    appBundlePath,
    contentsDir,
    infoPlistPath,
    infoPlistBackupPath: `${infoPlistPath}.t3plug.bak`,
    relAsarKey: `Resources/${asarFileName}`,
  };
}

/**
 * Update the SHA-256 header hash inside an XML macOS `Info.plist`'s `ElectronAsarIntegrity` dictionary.
 * Pure helper so it can be unit-tested on any OS.
 * @param {string} plistXml
 * @param {string} relAsarKey
 * @param {string} newHash
 */
export function updateInfoPlistAsarHash(plistXml, relAsarKey, newHash) {
  const integrityStart = plistXml.indexOf("<key>ElectronAsarIntegrity</key>");
  if (integrityStart === -1) {
    return { updated: false, xml: plistXml, previousHash: null };
  }

  const keyTag = `<key>${relAsarKey}</key>`;
  const entryIdx = plistXml.indexOf(keyTag, integrityStart);
  if (entryIdx === -1) {
    return { updated: false, xml: plistXml, previousHash: null };
  }

  const dictStart = plistXml.indexOf("<dict>", entryIdx);
  const dictEnd = plistXml.indexOf("</dict>", dictStart);
  if (dictStart === -1 || dictEnd === -1) {
    return { updated: false, xml: plistXml, previousHash: null };
  }

  const entryDict = plistXml.slice(dictStart, dictEnd);
  const hashRe = /(<key>hash<\/key>\s*<string>)([^<]*)(<\/string>)/;
  const match = entryDict.match(hashRe);
  if (!match) {
    return { updated: false, xml: plistXml, previousHash: null };
  }

  const previousHash = match[2];
  const updatedDict = entryDict.replace(hashRe, `$1${newHash}$3`);
  const nextXml = `${plistXml.slice(0, dictStart)}${updatedDict}${plistXml.slice(dictEnd)}`;
  return { updated: true, xml: nextXml, previousHash };
}

function syncMacInfoPlistAsarIntegrity(bundle, asarPath) {
  if (!bundle || !fs.existsSync(bundle.infoPlistPath)) {
    return { updated: false, backedUp: false };
  }

  const rawBuf = fs.readFileSync(bundle.infoPlistPath);
  const isBinaryPlist = rawBuf.subarray(0, 8).toString("ascii") === "bplist00";

  let xmlText;
  if (isBinaryPlist) {
    if (process.platform !== "darwin") {
      return { updated: false, backedUp: false };
    }
    xmlText = execFileSync("plutil", ["-convert", "xml1", "-o", "-", bundle.infoPlistPath], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } else {
    xmlText = rawBuf.toString("utf8");
  }

  const newHeaderHash = computeAsarHeaderSha256(asarPath);
  const result = updateInfoPlistAsarHash(xmlText, bundle.relAsarKey, newHeaderHash);
  if (!result.updated) {
    return { updated: false, backedUp: false };
  }

  let backedUp = false;
  if (!fs.existsSync(bundle.infoPlistBackupPath)) {
    fs.copyFileSync(bundle.infoPlistPath, bundle.infoPlistBackupPath);
    backedUp = true;
  }

  const tmpPlist = `${bundle.infoPlistPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPlist, result.xml, "utf8");
  fs.renameSync(tmpPlist, bundle.infoPlistPath);
  return {
    updated: true,
    backedUp,
    previousHash: result.previousHash,
    newHeaderHash,
  };
}

function restoreMacInfoPlistBackup(bundle) {
  if (!bundle || !fs.existsSync(bundle.infoPlistBackupPath)) {
    return false;
  }
  const tmpRestore = `${bundle.infoPlistPath}.restore-${process.pid}-${Date.now()}`;
  fs.copyFileSync(bundle.infoPlistBackupPath, tmpRestore);
  fs.renameSync(tmpRestore, bundle.infoPlistPath);
  fs.rmSync(bundle.infoPlistBackupPath, { force: true });
  return true;
}

function adHocSignMacAppBundle(bundle, noCodesign = false) {
  if (process.platform !== "darwin" || noCodesign || !bundle) {
    return { signed: false };
  }
  execFileSync("codesign", ["--force", "--deep", "--sign", "-", bundle.appBundlePath], {
    stdio: "pipe",
  });
  return { signed: true, appBundlePath: bundle.appBundlePath };
}

export function computeFileSha256(filePath) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  const buf = Buffer.allocUnsafe(1024 * 1024);
  try {
    let bytesRead;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, bytesRead));
    }
    return hash.digest("hex");
  } finally {
    fs.closeSync(fd);
  }
}

export function isT3CodeRunning() {
  if (process.platform === "win32") {
    try {
      const out = execFileSync(
        "tasklist",
        ["/FI", "IMAGENAME eq T3 Code (Beta).exe", "/FO", "CSV", "/NH"],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
      );
      return /T3 Code/i.test(out);
    } catch {
      return false;
    }
  }

  if (process.platform === "darwin") {
    try {
      execFileSync("pgrep", ["-f", "T3 Code.*\\.app/Contents/MacOS/"], {
        stdio: ["ignore", "ignore", "ignore"],
      });
      return true;
    } catch {
      return false;
    }
  }

  if (process.platform === "linux") {
    try {
      execFileSync("pgrep", ["-f", "T3 Code|t3code"], {
        stdio: ["ignore", "ignore", "ignore"],
      });
      return true;
    } catch {
      return false;
    }
  }

  return false;
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function stripBinPatch(source) {
  const re = new RegExp(
    `${escapeRegExp(BIN_MARKER_START)}[\\s\\S]*?${escapeRegExp(BIN_MARKER_END)}`,
    "g",
  );
  return source.replace(re, "");
}

export function stripHtmlPatch(source) {
  const re = new RegExp(
    `${escapeRegExp(HTML_MARKER_START)}[\\s\\S]*?${escapeRegExp(HTML_MARKER_END)}`,
    "g",
  );
  return source.replace(re, "");
}

export function buildBinBootstrapSnippet(pluginRoot) {
  const resolvedRoot = path.resolve(pluginRoot);
  const bridgePath = path.join(resolvedRoot, "server", "plugin-bridge.mjs");
  const bridgeJson = JSON.stringify(bridgePath);
  const rootJson = JSON.stringify(resolvedRoot);
  return `${BIN_MARKER_START}try{const __t3Aux=new Set(["--version","-v","__service-launcher","__process-launcher","__document-text","__managed-chatgpt-token","acp-mcp-bridge","acp-mcp-call","__speech-worker","__cursor-sdk-worker"]);if(!__t3Aux.has(process.argv[2])){const{pathToFileURL:__t3ToUrl}=await import("node:url");const{installT3PluginBridge:__t3Install}=await import(__t3ToUrl(${bridgeJson}).href);__t3Install({pluginRoot:${rootJson}});}}catch{}${BIN_MARKER_END}`;
}

export function buildHtmlScriptSnippet() {
  return `${HTML_MARKER_START}<script type="module" src="/__t3_plugins/context-window/entry.js"></script>${HTML_MARKER_END}`;
}

export function patchBinSource(originalSource, pluginRoot) {
  const clean = stripBinPatch(originalSource);
  const snippet = buildBinBootstrapSnippet(pluginRoot);

  // Preferred anchor: right inside async function loadCliMain(){ ... }
  const loadCliMatch = clean.match(/async\s+function\s+loadCliMain\s*\([^)]*\)\s*\{/);
  if (loadCliMatch && loadCliMatch.index !== undefined) {
    const insertAt = loadCliMatch.index + loadCliMatch[0].length;
    return `${clean.slice(0, insertAt)}${snippet}${clean.slice(insertAt)}`;
  }

  // Fallback anchor: top-level IIFE right after the last static import statement
  const importMatches = [...clean.matchAll(/import\s*(?:[^;"'`]*from\s*)?["'][^"']+["']\s*;/g)];
  const topLevelSnippet = `${BIN_MARKER_START}await(async()=>{${snippet.slice(
    BIN_MARKER_START.length,
    -BIN_MARKER_END.length,
  )}})();${BIN_MARKER_END}`;

  if (importMatches.length > 0) {
    const last = importMatches[importMatches.length - 1];
    const insertAt = last.index + last[0].length;
    return `${clean.slice(0, insertAt)}${topLevelSnippet}${clean.slice(insertAt)}`;
  }

  // Shebang-aware fallback at top of file
  if (clean.startsWith("#!")) {
    const nl = clean.indexOf("\n");
    const insertAt = nl === -1 ? clean.length : nl + 1;
    return `${clean.slice(0, insertAt)}${topLevelSnippet}\n${clean.slice(insertAt)}`;
  }
  return `${topLevelSnippet}\n${clean}`;
}

export function patchHtmlSource(originalHtml) {
  const clean = stripHtmlPatch(originalHtml);
  const snippet = buildHtmlScriptSnippet();
  const bodyCloseMatch = clean.match(/<\/body\s*>/i);
  if (!bodyCloseMatch || bodyCloseMatch.index === undefined) {
    throw new Error("Could not find </body> tag in client index.html");
  }
  return `${clean.slice(0, bodyCloseMatch.index)}${snippet}${clean.slice(bodyCloseMatch.index)}`;
}

function getBackupPath(asarPath) {
  return `${asarPath}.bak`;
}

function getMetaPath(asarPath) {
  return `${asarPath}.t3plug.json`;
}

function readPatchMeta(asarPath) {
  const metaPath = getMetaPath(asarPath);
  if (!fs.existsSync(metaPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(metaPath, "utf8"));
  } catch {
    return null;
  }
}

function writePatchMeta(asarPath, meta) {
  fs.writeFileSync(getMetaPath(asarPath), `${JSON.stringify(meta, null, 2)}\n`, "utf8");
}

function inspectAsarPatchMarkers(asarPath) {
  const binText = readAsarFile(asarPath, BIN_ENTRY_PATH).toString("utf8");
  const htmlText = readAsarFile(asarPath, INDEX_ENTRY_PATH).toString("utf8");
  const binPatched =
    binText.includes(BIN_MARKER_START) && binText.includes(BIN_MARKER_END);
  const htmlPatched =
    htmlText.includes(HTML_MARKER_START) && htmlText.includes(HTML_MARKER_END);
  return { binPatched, htmlPatched, binText, htmlText };
}

function isLiveInstalledAsar(asarPath) {
  const live = path.resolve(resolveDefaultServerAsarPath()).toLowerCase();
  const target = path.resolve(asarPath).toLowerCase();
  return live === target;
}

function assertSafeToModify(asarPath, allowRunning = false) {
  if (!allowRunning && isLiveInstalledAsar(asarPath) && isT3CodeRunning()) {
    const hint =
      process.platform === "win32"
        ? "Close T3 Code and retry (or run: t3ctx reapply / .\\install.cmd -StopT3)."
        : "Quit T3 Code and retry (or run: t3ctx reapply / ./install.sh --stop-t3).";
    throw new Error(`T3 Code is currently running and holding ${path.basename(asarPath)}. ${hint}`);
  }
}

/**
 * Inspect installation status of the context-window patch on a target server.asar.
 */
export function getPatchStatus(options = {}) {
  const asarPath = path.resolve(options.asarPath || resolveDefaultServerAsarPath());
  const pluginRoot = path.resolve(options.pluginRoot || resolveDefaultPluginRoot());
  const backupPath = getBackupPath(asarPath);
  const metaPath = getMetaPath(asarPath);
  const exists = fs.existsSync(asarPath);
  const backupExists = fs.existsSync(backupPath);
  const meta = readPatchMeta(asarPath);
  const t3Running = isLiveInstalledAsar(asarPath) ? isT3CodeRunning() : false;

  if (!exists) {
    return {
      state: "asar-not-found",
      asarPath,
      backupPath,
      metaPath,
      pluginRoot,
      backupExists,
      t3Running,
    };
  }

  const markers = inspectAsarPatchMarkers(asarPath);
  const currentSha256 = computeFileSha256(asarPath);

  let state = "not-installed";
  if (markers.binPatched && markers.htmlPatched) {
    state = "installed";
  } else if (markers.binPatched || markers.htmlPatched) {
    state = "partially-patched";
  } else if (backupExists || meta) {
    state = "outdated-after-t3-update";
  }

  return {
    state,
    asarPath,
    backupPath,
    metaPath,
    pluginRoot,
    backupExists,
    t3Running,
    binPatched: markers.binPatched,
    htmlPatched: markers.htmlPatched,
    currentSha256,
    recordedOriginalSha256: meta?.originalSha256 ?? null,
    recordedPatchedSha256: meta?.patchedSha256 ?? null,
    installedAt: meta?.installedAt ?? null,
  };
}

/**
 * Apply the reversible patch to server.asar, creating a .bak backup of the unpatched original.
 */
export function installPatch(options = {}) {
  const asarPath = path.resolve(options.asarPath || resolveDefaultServerAsarPath());
  const pluginRoot = path.resolve(options.pluginRoot || resolveDefaultPluginRoot());
  const force = Boolean(options.force);
  const allowRunning = Boolean(options.allowRunning);
  const noCodesign = Boolean(options.noCodesign);

  if (!fs.existsSync(asarPath)) {
    throw new Error(`server.asar not found: ${asarPath}`);
  }
  assertSafeToModify(asarPath, allowRunning);

  const backupPath = getBackupPath(asarPath);
  const markers = inspectAsarPatchMarkers(asarPath);
  const existingMeta = readPatchMeta(asarPath);

  if (markers.binPatched && markers.htmlPatched && !force) {
    return {
      action: "already-installed",
      asarPath,
      backupPath,
      patchedSha256: computeFileSha256(asarPath),
    };
  }

  // Determine the clean original source ASAR for patching & backup
  let sourceAsarForPatch = asarPath;
  let originalSha256;

  if (!markers.binPatched && !markers.htmlPatched) {
    // Current server.asar is a clean unpatched original (fresh install or after T3 Code update)
    originalSha256 = computeFileSha256(asarPath);
    if (fs.existsSync(backupPath)) {
      const oldBakSha = computeFileSha256(backupPath);
      if (oldBakSha !== originalSha256) {
        // Rotate previous backup before recording the new T3 Code original
        fs.copyFileSync(backupPath, `${backupPath}.prev`);
        fs.copyFileSync(asarPath, backupPath);
      }
    } else {
      fs.copyFileSync(asarPath, backupPath);
    }
    sourceAsarForPatch = backupPath;
  } else {
    // Current server.asar already has patch markers (--force / reapply)
    if (fs.existsSync(backupPath)) {
      sourceAsarForPatch = backupPath;
      originalSha256 = existingMeta?.originalSha256 || computeFileSha256(backupPath);
    } else {
      throw new Error(
        `server.asar is already patched, but backup file is missing: ${backupPath}. Cannot safely re-patch without backup.`,
      );
    }
  }

  const origBin = readAsarFile(sourceAsarForPatch, BIN_ENTRY_PATH).toString("utf8");
  const origHtml = readAsarFile(sourceAsarForPatch, INDEX_ENTRY_PATH).toString("utf8");

  const nextBin = patchBinSource(origBin, pluginRoot);
  const nextHtml = patchHtmlSource(origHtml);

  const origStats = summarizeAsarHeader(readAsarArchiveMeta(sourceAsarForPatch).header);
  const replacements = {
    [BIN_ENTRY_PATH]: Buffer.from(nextBin, "utf8"),
    [INDEX_ENTRY_PATH]: Buffer.from(nextHtml, "utf8"),
  };
  for (const asset of EMBEDDED_CLIENT_FILES) {
    const absFile = path.join(pluginRoot, asset.srcRelPath);
    if (!fs.existsSync(absFile)) {
      throw new Error(`Missing plugin client asset: ${absFile}`);
    }
    replacements[asset.asarPath] = fs.readFileSync(absFile);
  }

  const repackResult = repackAsarWithReplacements(
    sourceAsarForPatch,
    asarPath,
    replacements,
    { allowInsert: true },
  );

  if (repackResult.stats.unpackedFiles !== origStats.unpackedFiles) {
    throw new Error(
      `ASAR unpacked file count mismatch after repack: expected ${origStats.unpackedFiles}, got ${repackResult.stats.unpackedFiles}`,
    );
  }

  verifyAsarIntegrity(asarPath, Object.keys(replacements));
  const patchedSha256 = computeFileSha256(asarPath);

  const macBundle = resolveMacAppBundle(asarPath);
  const plistRes = syncMacInfoPlistAsarIntegrity(macBundle, asarPath);
  const codesignRes = adHocSignMacAppBundle(macBundle, noCodesign);

  writePatchMeta(asarPath, {
    version: "1.0.0",
    pluginRoot,
    installedAt: new Date().toISOString(),
    originalSha256,
    patchedSha256,
    unpackedFiles: repackResult.stats.unpackedFiles,
    totalFiles: repackResult.stats.files,
    macInfoPlistUpdated: plistRes.updated,
    codesignedAdhoc: codesignRes.signed,
  });

  return {
    action: "installed",
    asarPath,
    backupPath,
    originalSha256,
    patchedSha256,
    macInfoPlistUpdated: plistRes.updated,
    codesignedAdhoc: codesignRes.signed,
    stats: repackResult.stats,
  };
}

/**
 * Cleanly restore original ASAR archive from .bak and remove patch metadata.
 */
export function uninstallPatch(options = {}) {
  const asarPath = path.resolve(options.asarPath || resolveDefaultServerAsarPath());
  const allowRunning = Boolean(options.allowRunning);
  const noCodesign = Boolean(options.noCodesign);
  const backupPath = getBackupPath(asarPath);
  const metaPath = getMetaPath(asarPath);

  assertSafeToModify(asarPath, allowRunning);

  if (!fs.existsSync(backupPath)) {
    return {
      action: "nothing-to-uninstall",
      asarPath,
      backupPath,
    };
  }

  const meta = readPatchMeta(asarPath);
  const backupSha = computeFileSha256(backupPath);
  if (meta?.originalSha256 && backupSha !== meta.originalSha256) {
    throw new Error(
      `Backup SHA-256 mismatch! Expected ${meta.originalSha256}, got ${backupSha}. Refusing to restore corrupted backup.`,
    );
  }

  const tmpRestore = `${asarPath}.restore-${process.pid}-${Date.now()}`;
  fs.copyFileSync(backupPath, tmpRestore);
  fs.renameSync(tmpRestore, asarPath);
  fs.rmSync(backupPath, { force: true });
  if (fs.existsSync(metaPath)) {
    fs.rmSync(metaPath, { force: true });
  }

  const macBundle = resolveMacAppBundle(asarPath);
  const macInfoPlistRestored = restoreMacInfoPlistBackup(macBundle);
  const codesignRes =
    meta?.codesignedAdhoc && !noCodesign
      ? adHocSignMacAppBundle(macBundle, false)
      : { signed: false };

  return {
    action: "uninstalled",
    asarPath,
    restoredSha256: computeFileSha256(asarPath),
    macInfoPlistRestored,
    codesignedAdhoc: codesignRes.signed,
  };
}

/**
 * Safely re-apply patch (works both when already installed and after a T3 Code update).
 */
export function reapplyPatch(options = {}) {
  return installPatch({ ...options, force: true });
}

/**
 * Full end-to-end verification on a temporary copy of server.asar (never touches live T3 Code!).
 */
export function runDryRunVerification(options = {}) {
  const srcAsar = path.resolve(options.asarPath || resolveDefaultServerAsarPath());
  const pluginRoot = path.resolve(options.pluginRoot || resolveDefaultPluginRoot());

  if (!fs.existsSync(srcAsar)) {
    throw new Error(`Source server.asar not found: ${srcAsar}`);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3plug-dryrun-"));
  const tmpAsar = path.join(tmpDir, "server.asar");
  const tmpBinCheck = path.join(tmpDir, "bin.patched.mjs");

  try {
    // If live server.asar is already patched and has a clean .bak, test against a copy of the clean original
    const srcMarkers = inspectAsarPatchMarkers(srcAsar);
    const srcBackup = getBackupPath(srcAsar);
    const cleanSource =
      (srcMarkers.binPatched || srcMarkers.htmlPatched) && fs.existsSync(srcBackup)
        ? srcBackup
        : srcAsar;

    fs.copyFileSync(cleanSource, tmpAsar);
    const origSha = computeFileSha256(tmpAsar);
    const origStats = summarizeAsarHeader(readAsarArchiveMeta(tmpAsar).header);

    // 1. Install
    const installRes = installPatch({
      asarPath: tmpAsar,
      pluginRoot,
      allowRunning: true,
    });

    // 2. Status check
    const statusAfterInstall = getPatchStatus({ asarPath: tmpAsar, pluginRoot });
    if (statusAfterInstall.state !== "installed") {
      throw new Error(`Expected status 'installed', got '${statusAfterInstall.state}'`);
    }

    // 3. Syntax check on patched bin.mjs via node --check
    const patchedBin = readAsarFile(tmpAsar, BIN_ENTRY_PATH).toString("utf8");
    const patchedHtml = readAsarFile(tmpAsar, INDEX_ENTRY_PATH).toString("utf8");
    fs.writeFileSync(tmpBinCheck, patchedBin, "utf8");
    execFileSync(process.execPath, ["--check", tmpBinCheck], { stdio: "pipe" });

    if (!patchedHtml.includes('/__t3_plugins/context-window/entry.js')) {
      throw new Error("Patched index.html does not contain plugin script tag");
    }

    // 4. Reapply idempotency check
    const reapplyRes = reapplyPatch({
      asarPath: tmpAsar,
      pluginRoot,
      allowRunning: true,
    });
    const patchedStats = summarizeAsarHeader(readAsarArchiveMeta(tmpAsar).header);
    const expectedFilesAfterPatch = origStats.files + EMBEDDED_CLIENT_FILES.length;
    if (
      patchedStats.unpackedFiles !== origStats.unpackedFiles ||
      (patchedStats.files !== origStats.files &&
        patchedStats.files !== expectedFilesAfterPatch)
    ) {
      throw new Error(
        `ASAR file/unpacked counts unexpected after patch/reapply: files=${patchedStats.files}, expected=${expectedFilesAfterPatch}, unpacked=${patchedStats.unpackedFiles}`,
      );
    }
    // Verify embedded client assets are readable directly from server.asar (for t3code://app desktop protocol)
    for (const asset of EMBEDDED_CLIENT_FILES) {
      const embeddedBuf = readAsarFile(tmpAsar, asset.asarPath);
      if (embeddedBuf.length === 0) {
        throw new Error(`Embedded client asset is empty: ${asset.asarPath}`);
      }
    }

    // 5. Uninstall + byte-for-byte SHA-256 restore check
    const uninstallRes = uninstallPatch({
      asarPath: tmpAsar,
      allowRunning: true,
    });
    const restoredSha = computeFileSha256(tmpAsar);
    if (restoredSha !== origSha) {
      throw new Error(
        `Restored server.asar SHA-256 mismatch: expected ${origSha}, got ${restoredSha}`,
      );
    }

    return {
      ok: true,
      sourceAsar: srcAsar,
      originalSha256: origSha,
      patchedSha256: installRes.patchedSha256,
      reappliedSha256: reapplyRes.patchedSha256,
      restoredSha256: uninstallRes.restoredSha256,
      totalFiles: origStats.files,
      unpackedFiles: origStats.unpackedFiles,
      binSyntaxCheck: "passed",
      byteForByteRestore: restoredSha === origSha,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function parseCliArgs(argv) {
  const args = {
    command: argv[2] || "status",
    asarPath: null,
    pluginRoot: null,
    force: false,
    allowRunning: false,
    noCodesign: false,
    json: false,
  };
  for (let i = 3; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--asar" && argv[i + 1]) {
      args.asarPath = argv[++i];
    } else if (a === "--plugin-root" && argv[i + 1]) {
      args.pluginRoot = argv[++i];
    } else if (a === "--force") {
      args.force = true;
    } else if (a === "--allow-running") {
      args.allowRunning = true;
    } else if (a === "--no-codesign") {
      args.noCodesign = true;
    } else if (a === "--json") {
      args.json = true;
    }
  }
  return args;
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]).toLowerCase() ===
    path.resolve(fileURLToPath(import.meta.url)).toLowerCase();

if (isMain) {
  const opts = parseCliArgs(process.argv);
  try {
    let result;
    switch (opts.command) {
      case "status":
        result = getPatchStatus(opts);
        break;
      case "install":
        result = installPatch(opts);
        break;
      case "uninstall":
        result = uninstallPatch(opts);
        break;
      case "reapply":
        result = reapplyPatch(opts);
        break;
      case "dry-run":
        result = runDryRunVerification(opts);
        break;
      default:
        throw new Error(
          `Unknown command '${opts.command}'. Use: status | install | uninstall | reapply | dry-run`,
        );
    }
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      console.log(JSON.stringify(result, null, 2));
    }
  } catch (err) {
    console.error(`[t3plug] Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
