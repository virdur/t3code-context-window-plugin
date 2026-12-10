import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  computeAsarHeaderSha256,
  createAsarArchive,
  readAsarFile,
} from "../src/asar.mjs";
import {
  BIN_ENTRY_PATH,
  EMBEDDED_CLIENT_FILES,
  INDEX_ENTRY_PATH,
  computeFileSha256,
  getPatchStatus,
  installPatch,
  reapplyPatch,
  resolveMacAppBundle,
  resolveMacServerAsarFromAppsDirs,
  uninstallPatch,
  updateInfoPlistAsarHash,
} from "../scripts/patcher.mjs";
import { resolveDefaultStateDbPath } from "../server/context-store.mjs";

const SAMPLE_BIN = `import http from "node:http";\nasync function loadCliMain(){ return http; }\nexport { loadCliMain };\n`;
const SAMPLE_HTML = `<!doctype html><html><head><title>T3 Code</title></head><body><div id="root"></div></body></html>\n`;

function buildSampleInfoPlist(hashHex) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>T3 Code (Beta)</string>
  <key>ElectronAsarIntegrity</key>
  <dict>
    <key>Resources/app.asar</key>
    <dict>
      <key>algorithm</key>
      <string>SHA256</string>
      <key>hash</key>
      <string>${hashHex}</string>
    </dict>
  </dict>
</dict>
</plist>
`;
}

test("resolveMacServerAsarFromAppsDirs discovers macOS app.asar with backend entry", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3plug-mac-detect-"));
  try {
    const appsDir = path.join(tmpDir, "Applications");
    const appAsar = path.join(
      appsDir,
      "T3 Code (Beta).app",
      "Contents",
      "Resources",
      "app.asar",
    );
    createAsarArchive(appAsar, {
      [BIN_ENTRY_PATH]: SAMPLE_BIN,
      [INDEX_ENTRY_PATH]: SAMPLE_HTML,
      "apps/desktop/dist-electron/main.cjs": "module.exports = {};\n",
    });

    const detected = resolveMacServerAsarFromAppsDirs([appsDir]);
    assert.equal(path.resolve(detected), path.resolve(appAsar));

    const bundle = resolveMacAppBundle(detected);
    assert.ok(bundle);
    assert.equal(bundle.relAsarKey, "Resources/app.asar");
    assert.ok(bundle.appBundlePath.endsWith("T3 Code (Beta).app"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("macOS .app lifecycle updates ElectronAsarIntegrity in Info.plist and restores byte-for-byte", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3plug-mac-lifecycle-"));
  try {
    const bundleDir = path.join(tmpDir, "T3 Code (Beta).app");
    const contentsDir = path.join(bundleDir, "Contents");
    const appAsar = path.join(contentsDir, "Resources", "app.asar");
    const infoPlistPath = path.join(contentsDir, "Info.plist");

    createAsarArchive(appAsar, {
      [BIN_ENTRY_PATH]: SAMPLE_BIN,
      [INDEX_ENTRY_PATH]: SAMPLE_HTML,
      "apps/desktop/dist-electron/main.cjs": "console.log('desktop');\n",
      "node_modules/native/addon.node": { unpacked: true, size: 128 },
    });

    const origAsarSha = computeFileSha256(appAsar);
    const origHeaderHash = computeAsarHeaderSha256(appAsar);
    const origPlist = buildSampleInfoPlist(origHeaderHash);
    fs.writeFileSync(infoPlistPath, origPlist, "utf8");

    // 1. Install
    const installRes = installPatch({
      asarPath: appAsar,
      allowRunning: true,
      noCodesign: true,
    });
    assert.equal(installRes.action, "installed");
    assert.equal(installRes.macInfoPlistUpdated, true);

    const patchedHeaderHash = computeAsarHeaderSha256(appAsar);
    assert.notEqual(patchedHeaderHash, origHeaderHash);

    const updatedPlist = fs.readFileSync(infoPlistPath, "utf8");
    assert.ok(updatedPlist.includes(`<string>${patchedHeaderHash}</string>`));
    assert.ok(fs.existsSync(`${infoPlistPath}.t3plug.bak`));

    // Verify embedded client assets exist inside patched app.asar
    for (const asset of EMBEDDED_CLIENT_FILES) {
      const buf = readAsarFile(appAsar, asset.asarPath);
      assert.ok(buf.length > 0, `expected embedded ${asset.asarPath}`);
    }

    // 2. Status & Reapply
    const status = getPatchStatus({ asarPath: appAsar });
    assert.equal(status.state, "installed");

    const reapplyRes = reapplyPatch({
      asarPath: appAsar,
      allowRunning: true,
      noCodesign: true,
    });
    assert.equal(reapplyRes.action, "installed");
    const reappliedHeaderHash = computeAsarHeaderSha256(appAsar);
    assert.ok(
      fs.readFileSync(infoPlistPath, "utf8").includes(`<string>${reappliedHeaderHash}</string>`),
    );

    // 3. Uninstall restores BOTH app.asar AND Info.plist byte-for-byte
    const uninstallRes = uninstallPatch({
      asarPath: appAsar,
      allowRunning: true,
      noCodesign: true,
    });
    assert.equal(uninstallRes.action, "uninstalled");
    assert.equal(uninstallRes.macInfoPlistRestored, true);
    assert.equal(computeFileSha256(appAsar), origAsarSha);
    assert.equal(fs.readFileSync(infoPlistPath, "utf8"), origPlist);
    assert.equal(fs.existsSync(`${infoPlistPath}.t3plug.bak`), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("updateInfoPlistAsarHash ignores plist without ElectronAsarIntegrity", () => {
  const plainPlist = `<?xml version="1.0"?><plist><dict><key>CFBundleName</key><string>T3 Code</string></dict></plist>`;
  const res = updateInfoPlistAsarHash(plainPlist, "Resources/app.asar", "deadbeef");
  assert.equal(res.updated, false);
  assert.equal(res.xml, plainPlist);
});

test("resolveDefaultStateDbPath honors T3_HOME on macOS/Windows/Linux", () => {
  const prevStateDir = process.env.T3CODE_STATE_DIR;
  const prevT3State = process.env.T3_STATE_DIR;
  const prevT3Home = process.env.T3_HOME;
  try {
    delete process.env.T3CODE_STATE_DIR;
    delete process.env.T3_STATE_DIR;
    process.env.T3_HOME = "/custom/t3-home";
    const resolved = resolveDefaultStateDbPath();
    assert.equal(resolved, path.join("/custom/t3-home", "userdata", "statev2.sqlite"));
  } finally {
    if (prevStateDir === undefined) delete process.env.T3CODE_STATE_DIR;
    else process.env.T3CODE_STATE_DIR = prevStateDir;
    if (prevT3State === undefined) delete process.env.T3_STATE_DIR;
    else process.env.T3_STATE_DIR = prevT3State;
    if (prevT3Home === undefined) delete process.env.T3_HOME;
    else process.env.T3_HOME = prevT3Home;
  }
});

test("all macOS shell scripts use pure LF line endings (no CRLF)", () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
  const shFiles = [
    "install.sh",
    "reapply.sh",
    "uninstall.sh",
    "status.sh",
    path.join("scripts", "bootstrap.sh"),
    path.join("scripts", "register-cli.sh"),
    path.join("scripts", "t3ctx.sh"),
  ];
  for (const rel of shFiles) {
    const full = path.join(root, rel);
    const buf = fs.readFileSync(full);
    assert.equal(buf.includes(0x0d), false, `${rel} must use LF line endings (no CR bytes)`);
    assert.ok(buf.toString("utf8").startsWith("#!/usr/bin/env bash\n"), `${rel} must start with bash shebang`);
  }
});
