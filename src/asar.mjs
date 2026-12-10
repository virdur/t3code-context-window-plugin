import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const ASAR_INTEGRITY_BLOCK_SIZE = 4 * 1024 * 1024; // 4 MiB

/**
 * Compute Electron ASAR integrity metadata (SHA256 overall + 4 MiB blocks).
 * @param {Buffer} buffer
 */
export function computeAsarIntegrity(buffer) {
  const hash = crypto.createHash("sha256").update(buffer).digest("hex");
  const blocks = [];
  if (buffer.length === 0) {
    blocks.push(crypto.createHash("sha256").update(Buffer.alloc(0)).digest("hex"));
  } else {
    for (let offset = 0; offset < buffer.length; offset += ASAR_INTEGRITY_BLOCK_SIZE) {
      const end = Math.min(offset + ASAR_INTEGRITY_BLOCK_SIZE, buffer.length);
      blocks.push(
        crypto.createHash("sha256").update(buffer.subarray(offset, end)).digest("hex"),
      );
    }
  }
  return {
    algorithm: "SHA256",
    hash,
    blockSize: ASAR_INTEGRITY_BLOCK_SIZE,
    blocks,
  };
}

/**
 * Normalize a POSIX relative path inside an ASAR archive.
 * @param {string} entryPath
 */
export function normalizeAsarPath(entryPath) {
  const cleaned = String(entryPath)
    .replaceAll("\\", "/")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
  if (!cleaned || cleaned.includes("\0")) {
    throw new Error(`Invalid ASAR entry path: ${entryPath}`);
  }
  const parts = cleaned.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) {
    throw new Error(`Unsafe ASAR entry path: ${entryPath}`);
  }
  return parts.join("/");
}

/**
 * Read binary Pickle header + parsed JSON metadata from an ASAR file.
 * @param {string} asarPath
 */
export function readAsarArchiveMeta(asarPath) {
  const fd = fs.openSync(asarPath, "r");
  try {
    const prefix = Buffer.alloc(16);
    const bytesRead = fs.readSync(fd, prefix, 0, 16, 0);
    if (bytesRead < 16) {
      throw new Error(`File is too small to be a valid ASAR archive: ${asarPath}`);
    }
    const sizePicklePayload = prefix.readUInt32LE(0);
    const headerSize = prefix.readUInt32LE(4);
    const headerPicklePayload = prefix.readUInt32LE(8);
    const stringByteLength = prefix.readUInt32LE(12);

    if (sizePicklePayload !== 4 || headerSize < 8 || headerPicklePayload + 4 !== headerSize) {
      throw new Error(
        `Invalid ASAR pickle header in ${asarPath}: [${sizePicklePayload}, ${headerSize}, ${headerPicklePayload}, ${stringByteLength}]`,
      );
    }

    const headerBuf = Buffer.alloc(stringByteLength);
    const headerBytesRead = fs.readSync(fd, headerBuf, 0, stringByteLength, 16);
    if (headerBytesRead !== stringByteLength) {
      throw new Error(`Truncated ASAR header in ${asarPath}`);
    }

    const header = JSON.parse(headerBuf.toString("utf8"));
    const dataOffset = 8 + headerSize;
    return {
      header,
      headerSize,
      stringByteLength,
      dataOffset,
      headerSha256: crypto.createHash("sha256").update(headerBuf).digest("hex"),
    };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Compute Electron's `ElectronAsarIntegrity` header hash (SHA-256 of raw ASAR header JSON string).
 * @param {string} asarPath
 */
export function computeAsarHeaderSha256(asarPath) {
  return readAsarArchiveMeta(asarPath).headerSha256;
}

/**
 * Lookup a node inside the ASAR header tree by POSIX path.
 * @param {object} header
 * @param {string} entryPath
 */
export function getAsarNode(header, entryPath) {
  const normalized = normalizeAsarPath(entryPath);
  const parts = normalized.split("/");
  let current = header;
  for (const part of parts) {
    if (!current || typeof current !== "object" || !current.files || !(part in current.files)) {
      return null;
    }
    current = current.files[part];
  }
  return current;
}

/**
 * Read a single packed file's raw Buffer from an ASAR archive.
 * @param {string} asarPath
 * @param {string} entryPath
 */
export function readAsarFile(asarPath, entryPath) {
  const meta = readAsarArchiveMeta(asarPath);
  const node = getAsarNode(meta.header, entryPath);
  if (!node) {
    throw new Error(`ASAR entry not found: ${entryPath}`);
  }
  if (node.files) {
    throw new Error(`ASAR entry is a directory, not a file: ${entryPath}`);
  }
  if (node.unpacked) {
    throw new Error(`ASAR entry is unpacked (stored outside archive): ${entryPath}`);
  }
  if (node.offset === undefined) {
    throw new Error(`ASAR entry has no offset: ${entryPath}`);
  }

  const size = Number(node.size);
  const offset = BigInt(meta.dataOffset) + BigInt(node.offset);
  const out = Buffer.alloc(size);
  if (size === 0) return out;

  const fd = fs.openSync(asarPath, "r");
  try {
    let copied = 0;
    while (copied < size) {
      const n = fs.readSync(fd, out, copied, size - copied, Number(offset) + copied);
      if (n <= 0) {
        throw new Error(`Unexpected EOF while reading ASAR entry: ${entryPath}`);
      }
      copied += n;
    }
    return out;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Count files, unpacked entries, links, and integrity entries in an ASAR header.
 * @param {object} header
 */
export function summarizeAsarHeader(header) {
  const stats = {
    files: 0,
    packedFiles: 0,
    unpackedFiles: 0,
    links: 0,
    withIntegrity: 0,
  };
  function walk(node) {
    if (!node || typeof node !== "object") return;
    if (node.files) {
      for (const child of Object.values(node.files)) {
        walk(child);
      }
      return;
    }
    stats.files += 1;
    if (node.link !== undefined) {
      stats.links += 1;
    } else if (node.unpacked) {
      stats.unpackedFiles += 1;
    } else {
      stats.packedFiles += 1;
    }
    if (node.integrity) {
      stats.withIntegrity += 1;
    }
  }
  walk(header);
  return stats;
}

/**
 * Encode an ASAR JSON header into the exact Electron Pickle binary header.
 * @param {object} header
 */
export function encodeAsarHeader(header) {
  const jsonBuf = Buffer.from(JSON.stringify(header), "utf8");
  const stringByteLength = jsonBuf.length;
  const paddingLength = (4 - (stringByteLength % 4)) % 4;
  const alignedStringLength = stringByteLength + paddingLength;
  const headerPicklePayload = 4 + alignedStringLength;
  const headerSize = 4 + headerPicklePayload;

  const out = Buffer.alloc(16 + alignedStringLength);
  out.writeUInt32LE(4, 0);
  out.writeUInt32LE(headerSize, 4);
  out.writeUInt32LE(headerPicklePayload, 8);
  out.writeUInt32LE(stringByteLength, 12);
  jsonBuf.copy(out, 16);
  return {
    buffer: out,
    headerSize,
    stringByteLength,
    dataOffset: 8 + headerSize,
  };
}

/**
 * Create a brand new ASAR archive from an in-memory map of POSIX paths -> Buffer | { data, unpacked?, executable? }.
 * Useful for unit tests and synthetic fixtures.
 * @param {string} destPath
 * @param {Record<string, Buffer | string | { data?: Buffer | string, unpacked?: boolean, executable?: boolean, size?: number, integrity?: object }>} entries
 */
export function createAsarArchive(destPath, entries) {
  const header = { files: {} };
  const packedPlan = [];
  let nextOffset = 0n;

  const sortedPaths = Object.keys(entries).map(normalizeAsarPath).sort();
  for (const relPath of sortedPaths) {
    const raw = entries[relPath];
    const spec =
      Buffer.isBuffer(raw) || typeof raw === "string"
        ? { data: Buffer.isBuffer(raw) ? raw : Buffer.from(raw, "utf8") }
        : raw;

    const parts = relPath.split("/");
    let dir = header;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const segment = parts[i];
      if (!dir.files[segment]) {
        dir.files[segment] = { files: {} };
      }
      dir = dir.files[segment];
    }
    const fileName = parts[parts.length - 1];

    if (spec.unpacked) {
      const buf =
        spec.data !== undefined
          ? Buffer.isBuffer(spec.data)
            ? spec.data
            : Buffer.from(spec.data, "utf8")
          : null;
      const entry = {
        size: spec.size ?? (buf ? buf.length : 0),
        unpacked: true,
        integrity: spec.integrity ?? computeAsarIntegrity(buf ?? Buffer.alloc(0)),
      };
      if (spec.executable) entry.executable = true;
      dir.files[fileName] = entry;
      continue;
    }

    const dataBuf = Buffer.isBuffer(spec.data)
      ? spec.data
      : Buffer.from(spec.data ?? "", "utf8");
    const entry = {
      size: dataBuf.length,
      offset: nextOffset.toString(),
      integrity: computeAsarIntegrity(dataBuf),
    };
    if (spec.executable) entry.executable = true;
    dir.files[fileName] = entry;
    packedPlan.push(dataBuf);
    nextOffset += BigInt(dataBuf.length);
  }

  const encoded = encodeAsarHeader(header);
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const fd = fs.openSync(destPath, "w");
  try {
    fs.writeSync(fd, encoded.buffer);
    for (const buf of packedPlan) {
      if (buf.length > 0) fs.writeSync(fd, buf);
    }
  } finally {
    fs.closeSync(fd);
  }
  return { header, stats: summarizeAsarHeader(header) };
}

/**
 * Stream-copy a slice from srcFd into dstFd using a reusable chunk buffer.
 */
function copySlice(srcFd, srcOffset, length, dstFd, chunkBuf) {
  let remaining = length;
  let readPos = srcOffset;
  while (remaining > 0) {
    const toRead = Math.min(remaining, chunkBuf.length);
    const bytesRead = fs.readSync(srcFd, chunkBuf, 0, toRead, readPos);
    if (bytesRead <= 0) {
      throw new Error(`Unexpected EOF while copying ASAR payload at offset ${readPos}`);
    }
    let written = 0;
    while (written < bytesRead) {
      written += fs.writeSync(dstFd, chunkBuf, written, bytesRead - written);
    }
    readPos += bytesRead;
    remaining -= bytesRead;
  }
}

/**
 * Repack an existing ASAR archive replacing specific packed entries (and optionally
 * inserting new packed entries when `options.allowInsert` is true).
 * Writes to a temporary file and atomically replaces destPath.
 * Preserves ALL unpacked flags, executable bits, symlinks, and existing integrity hashes
 * for unmodified entries, while recomputing offsets and SHA-256 integrity for modified/new entries.
 *
 * @param {string} srcAsarPath
 * @param {string} destAsarPath
 * @param {Map<string, Buffer> | Record<string, Buffer | string>} replacements
 * @param {{ allowInsert?: boolean }} [options]
 */
export function repackAsarWithReplacements(
  srcAsarPath,
  destAsarPath,
  replacements,
  options = {},
) {
  const allowInsert = Boolean(options.allowInsert);
  const replacementMap = new Map();
  const entriesIterable =
    replacements instanceof Map ? replacements.entries() : Object.entries(replacements);
  for (const [k, v] of entriesIterable) {
    const norm = normalizeAsarPath(k);
    const buf = Buffer.isBuffer(v) ? v : Buffer.from(String(v), "utf8");
    replacementMap.set(norm, buf);
  }

  const meta = readAsarArchiveMeta(srcAsarPath);
  const newHeader = structuredClone(meta.header);
  const applied = new Set();

  /** @type {Array<{ kind: 'copy', srcOffset: number, size: number } | { kind: 'buffer', buffer: Buffer }>} */
  const writePlan = [];
  let nextOffset = 0n;

  function traverse(node, prefix) {
    if (!node || typeof node !== "object" || !node.files) return;
    for (const [name, child] of Object.entries(node.files)) {
      const relPath = prefix ? `${prefix}/${name}` : name;
      if (child.files) {
        traverse(child, relPath);
        continue;
      }
      if (child.link !== undefined || child.unpacked) {
        if (replacementMap.has(relPath)) {
          throw new Error(`Cannot replace unpacked or symlink ASAR entry: ${relPath}`);
        }
        continue;
      }

      if (replacementMap.has(relPath)) {
        const buf = replacementMap.get(relPath);
        child.size = buf.length;
        child.offset = nextOffset.toString();
        child.integrity = computeAsarIntegrity(buf);
        writePlan.push({ kind: "buffer", buffer: buf });
        nextOffset += BigInt(buf.length);
        applied.add(relPath);
      } else {
        const size = Number(child.size);
        const origOffset = Number(BigInt(meta.dataOffset) + BigInt(child.offset));
        child.offset = nextOffset.toString();
        if (size > 0) {
          writePlan.push({ kind: "copy", srcOffset: origOffset, size });
        }
        nextOffset += BigInt(size);
      }
    }
  }

  traverse(newHeader, "");

  for (const [reqPath, buf] of replacementMap.entries()) {
    if (applied.has(reqPath)) continue;
    if (!allowInsert) {
      throw new Error(`Replacement target not found in ASAR archive: ${reqPath}`);
    }
    const parts = reqPath.split("/");
    let dir = newHeader;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const seg = parts[i];
      if (!dir.files) dir.files = {};
      if (!dir.files[seg]) {
        dir.files[seg] = { files: {} };
      } else if (!dir.files[seg].files) {
        throw new Error(`Cannot create ASAR directory over existing file: ${seg}`);
      }
      dir = dir.files[seg];
    }
    const fileName = parts[parts.length - 1];
    dir.files[fileName] = {
      size: buf.length,
      offset: nextOffset.toString(),
      integrity: computeAsarIntegrity(buf),
    };
    writePlan.push({ kind: "buffer", buffer: buf });
    nextOffset += BigInt(buf.length);
    applied.add(reqPath);
  }

  const encodedHeader = encodeAsarHeader(newHeader);
  const tmpPath = `${destAsarPath}.tmp-${process.pid}-${Date.now()}`;
  let srcFd = fs.openSync(srcAsarPath, "r");
  let dstFd = null;
  try {
    fs.mkdirSync(path.dirname(destAsarPath), { recursive: true });
    dstFd = fs.openSync(tmpPath, "w");
    fs.writeSync(dstFd, encodedHeader.buffer);

    const chunkBuf = Buffer.allocUnsafe(1024 * 1024); // 1 MiB streaming buffer
    for (const item of writePlan) {
      if (item.kind === "buffer") {
        if (item.buffer.length > 0) {
          fs.writeSync(dstFd, item.buffer);
        }
      } else {
        copySlice(srcFd, item.srcOffset, item.size, dstFd, chunkBuf);
      }
    }
    fs.fsyncSync(dstFd);
    fs.closeSync(dstFd);
    dstFd = null;
    fs.closeSync(srcFd);
    srcFd = null;

    fs.renameSync(tmpPath, destAsarPath);
  } catch (err) {
    try {
      if (dstFd !== null) fs.closeSync(dstFd);
    } catch {}
    try {
      if (srcFd !== null) fs.closeSync(srcFd);
    } catch {}
    try {
      if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
    } catch {}
    throw err;
  }

  return {
    replaced: [...applied],
    stats: summarizeAsarHeader(newHeader),
    dataOffset: encodedHeader.dataOffset,
  };
}

/**
 * Verify that every packed entry's SHA-256 hash in the ASAR archive matches its header integrity.
 * Supports verifying a specific subset of paths for fast checks, or all entries.
 * @param {string} asarPath
 * @param {string[] | null} onlyPaths
 */
export function verifyAsarIntegrity(asarPath, onlyPaths = null) {
  const meta = readAsarArchiveMeta(asarPath);
  const filterSet = onlyPaths ? new Set(onlyPaths.map(normalizeAsarPath)) : null;
  const checked = [];

  function walk(node, prefix) {
    if (!node || !node.files) return;
    for (const [name, child] of Object.entries(node.files)) {
      const relPath = prefix ? `${prefix}/${name}` : name;
      if (child.files) {
        walk(child, relPath);
        continue;
      }
      if (child.unpacked || child.link !== undefined) continue;
      if (filterSet && !filterSet.has(relPath)) continue;

      const data = readAsarFile(asarPath, relPath);
      if (data.length !== Number(child.size)) {
        throw new Error(
          `Size mismatch for ${relPath}: header=${child.size}, actual=${data.length}`,
        );
      }
      if (child.integrity) {
        const actual = computeAsarIntegrity(data);
        if (actual.hash !== child.integrity.hash) {
          throw new Error(`SHA256 hash mismatch for ${relPath}`);
        }
        if (
          Array.isArray(child.integrity.blocks) &&
          JSON.stringify(actual.blocks) !== JSON.stringify(child.integrity.blocks)
        ) {
          throw new Error(`SHA256 block hashes mismatch for ${relPath}`);
        }
      }
      checked.push(relPath);
    }
  }

  walk(meta.header, "");
  return { checkedCount: checked.length, checked };
}
