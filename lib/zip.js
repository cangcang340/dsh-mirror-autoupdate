import { inflateRaw } from 'node:zlib';
import { promisify } from 'node:util';
import path from 'node:path';

const inflateRawAsync = promisify(inflateRaw);
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function listZipEntries(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) throw new Error('ZIP 文件不完整。');
  let eocd = -1;
  const min = Math.max(0, buffer.length - 65557);
  for (let i = buffer.length - 22; i >= min; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('找不到 ZIP 中央目录结束标记，文件可能损坏或不是 ZIP。');
  const count = buffer.readUInt16LE(eocd + 10);
  const cdSize = buffer.readUInt32LE(eocd + 12);
  let offset = buffer.readUInt32LE(eocd + 16);
  if (offset + cdSize > buffer.length) throw new Error('ZIP 中央目录越界。');
  const entries = [];
  for (let n = 0; n < count; n++) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error('ZIP 中央目录条目损坏。');
    }
    const flags = buffer.readUInt16LE(offset + 8);
    const method = buffer.readUInt16LE(offset + 10);
    const crc = buffer.readUInt32LE(offset + 16);
    const compSize = buffer.readUInt32LE(offset + 20);
    const uncompSize = buffer.readUInt32LE(offset + 24);
    const nameLen = buffer.readUInt16LE(offset + 28);
    const extraLen = buffer.readUInt16LE(offset + 30);
    const commentLen = buffer.readUInt16LE(offset + 32);
    const external = buffer.readUInt32LE(offset + 38);
    const localOffset = buffer.readUInt32LE(offset + 42);
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOffset === 0xffffffff) {
      throw new Error('暂不支持 Zip64 超大条目，请改用完整Zip包。');
    }
    const nameBuf = buffer.subarray(offset + 46, offset + 46 + nameLen);
    const name = (flags & 0x800) ? nameBuf.toString('utf8') : nameBuf.toString('utf8');
    const unixMode = external >>> 16;
    const isSymlink = (unixMode & 0o170000) === 0o120000;
    const isDir = name.endsWith('/') || (unixMode !== 0 && (unixMode & 0o170000) === 0o040000);
    entries.push({
      name, method, crc, compSize, uncompSize, flags, localOffset,
      isDir, isSymlink, external,
    });
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/** Reject traversal, absolute paths, drive letters, ADS and NUL bytes. */
export function safeRelativePath(name) {
  if (typeof name !== 'string' || !name || name.includes('\0')) return null;
  let s = name.replace(/\\/g, '/');
  if (/^[A-Za-z]:/.test(s) || s.startsWith('/')) return null;
  s = s.replace(/^\.\/+/, '');
  const parts = s.split('/');
  if (parts.some((p) => p === '..' || p === '.' || p.includes(':'))) return null;
  return s.replace(/\/+$/, '') || null;
}

export function readEntryData(buffer, entry, maxEntryBytes = 512 * 1024 * 1024) {
  if (entry.uncompSize > maxEntryBytes) throw new Error(`ZIP 条目 ${entry.name} 解压后超过 ${maxEntryBytes} 字节上限。`);
  const loc = entry.localOffset;
  if (loc + 30 > buffer.length || buffer.readUInt32LE(loc) !== 0x04034b50) {
    throw new Error(`ZIP 条目 ${entry.name} 本地头损坏。`);
  }
  const nameLen = buffer.readUInt16LE(loc + 26);
  const extraLen = buffer.readUInt16LE(loc + 28);
  const start = loc + 30 + nameLen + extraLen;
  const end = start + entry.compSize;
  if (end > buffer.length) throw new Error(`ZIP 条目 ${entry.name} 数据越界。`);
  const packed = buffer.subarray(start, end);
  let data;
  if (entry.method === 0) data = Buffer.from(packed);
  else if (entry.method === 8) data = inflateRawAsync(packed, { maxOutputLength: maxEntryBytes });
  else throw new Error(`ZIP 条目 ${entry.name} 使用不支持的压缩方式 ${entry.method}。`);
  return Promise.resolve(data).then((out) => {
    if (out.length !== entry.uncompSize) throw new Error(`ZIP 条目 ${entry.name} 解压大小不匹配。`);
    if (crc32(out) !== entry.crc >>> 0) throw new Error(`ZIP 条目 ${entry.name} CRC32 校验失败。`);
    return out;
  });
}

export function parseChangesJson(entries, buffer) {
  const entry = entries.find((e) => e.name.toLowerCase() === 'changes.json');
  if (!entry) return [];
  return readEntryData(buffer, entry, 8 * 1024 * 1024).then((data) => {
    let parsed;
    try { parsed = JSON.parse(data.toString('utf8')); } catch { return []; }
    const list = Array.isArray(parsed) ? parsed
      : Array.isArray(parsed?.delete) ? parsed.delete
      : Array.isArray(parsed?.deleted) ? parsed.deleted
      : Array.isArray(parsed?.files_delete) ? parsed.files_delete
      : [];
    return list.map((x) => safeRelativePath(typeof x === 'string' ? x : x?.path)).filter(Boolean);
  });
}

/** Match a relative posix path against simple glob patterns with ** support. */
export function matchGlob(relPath, patterns = []) {
  const p = relPath.replace(/\\/g, '/').toLowerCase();
  for (const raw of patterns) {
    const pat = String(raw || '').replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
    if (!pat) continue;
    const regex = new RegExp('^' + pat
      .replace(/[.+^${}()|[\]]/g, '\\$&')
      .replace(/\*\*/g, '\u0001')
      .replace(/\*/g, '[^/]*')
      .replace(/\u0001/g, '.*')
      .replace(/\?/g, '[^/]') + '$');
    if (regex.test(p) || (pat.endsWith('/') && p.startsWith(pat))) return true;
  }
  return false;
}

export function isInsideDir(base, target) {
  const rel = path.relative(path.resolve(base), path.resolve(target));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}
