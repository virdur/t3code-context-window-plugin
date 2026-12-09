import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import {
  computeFileSha256,
  resolveDefaultServerAsarPath,
  runDryRunVerification,
} from "../scripts/patcher.mjs";

test("patcher dry-run succeeds end-to-end on a temporary copy of the real T3 Code server.asar without modifying live files", () => {
  const realAsar = resolveDefaultServerAsarPath();
  assert.ok(fs.existsSync(realAsar), `Expected installed T3 Code server.asar at ${realAsar}`);

  const liveShaBefore = computeFileSha256(realAsar);
  const result = runDryRunVerification({ asarPath: realAsar });

  assert.equal(result.ok, true);
  assert.equal(result.binSyntaxCheck, "passed");
  assert.equal(result.byteForByteRestore, true);
  assert.equal(result.restoredSha256, result.originalSha256);
  assert.notEqual(result.patchedSha256, result.originalSha256);
  assert.ok(result.unpackedFiles >= 20, `Expected unpacked native entries, got ${result.unpackedFiles}`);

  // Confirm live server.asar was NEVER modified
  const liveShaAfter = computeFileSha256(realAsar);
  assert.equal(liveShaAfter, liveShaBefore);
});
