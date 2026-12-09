import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  computeAsarIntegrity,
  createAsarArchive,
  getAsarNode,
  readAsarArchiveMeta,
  readAsarFile,
  repackAsarWithReplacements,
  summarizeAsarHeader,
  verifyAsarIntegrity,
} from "../src/asar.mjs";

test("ASAR round-trip preserves unpacked entries, untouched payload bytes, and recomputes SHA-256 integrity", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3plug-asar-test-"));
  const archivePath = path.join(tmpDir, "fixture.asar");

  try {
    const binOrig = Buffer.from("#!/usr/bin/env node\nconsole.log('orig');\n", "utf8");
    const htmlOrig = Buffer.from("<!doctype html><html><body>Hello</body></html>", "utf8");
    const binaryBlob = Buffer.from([0, 1, 2, 3, 255, 128, 64, 32, 99, 100]);
    const unpackedHash = computeAsarIntegrity(Buffer.from("native-dll-bytes"));

    createAsarArchive(archivePath, {
      "apps/server/dist/bin.mjs": { data: binOrig, executable: true },
      "apps/server/dist/client/index.html": { data: htmlOrig },
      "apps/server/dist/blob.bin": { data: binaryBlob },
      "node_modules/native/addon.node": {
        unpacked: true,
        size: 16,
        integrity: unpackedHash,
      },
    });

    const beforeMeta = readAsarArchiveMeta(archivePath);
    const beforeStats = summarizeAsarHeader(beforeMeta.header);
    assert.equal(beforeStats.files, 4);
    assert.equal(beforeStats.packedFiles, 3);
    assert.equal(beforeStats.unpackedFiles, 1);

    assert.deepEqual(readAsarFile(archivePath, "apps/server/dist/bin.mjs"), binOrig);
    assert.deepEqual(readAsarFile(archivePath, "apps/server/dist/blob.bin"), binaryBlob);

    const binNew = Buffer.from(
      "#!/usr/bin/env node\n/* patched */\nconsole.log('patched-longer-content-1234567890');\n",
      "utf8",
    );
    const htmlNew = Buffer.from(
      '<!doctype html><html><body>Hello<script src="/__t3_plugins/context-window/entry.js"></script></body></html>',
      "utf8",
    );

    const repack = repackAsarWithReplacements(archivePath, archivePath, {
      "apps/server/dist/bin.mjs": binNew,
      "apps/server/dist/client/index.html": htmlNew,
    });

    assert.equal(repack.stats.unpackedFiles, 1);
    assert.equal(repack.stats.packedFiles, 3);

    // Verify all packed entries pass SHA-256 + block integrity
    const integrityCheck = verifyAsarIntegrity(archivePath);
    assert.equal(integrityCheck.checkedCount, 3);

    // Verify exact contents
    assert.deepEqual(readAsarFile(archivePath, "apps/server/dist/bin.mjs"), binNew);
    assert.deepEqual(readAsarFile(archivePath, "apps/server/dist/client/index.html"), htmlNew);
    assert.deepEqual(readAsarFile(archivePath, "apps/server/dist/blob.bin"), binaryBlob);

    // Verify unpacked metadata & executable flag survived intact
    const afterMeta = readAsarArchiveMeta(archivePath);
    const unpackedNode = getAsarNode(afterMeta.header, "node_modules/native/addon.node");
    assert.equal(unpackedNode.unpacked, true);
    assert.equal(unpackedNode.size, 16);
    assert.deepEqual(unpackedNode.integrity, unpackedHash);

    const binNode = getAsarNode(afterMeta.header, "apps/server/dist/bin.mjs");
    assert.equal(binNode.executable, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
