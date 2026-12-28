import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { redact } from './state.js';

const MAX_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB safety cap

/**
 * Single-connection download (no Range / no parallel chunks) of the short-lived
 * URL returned by /latest. Verifies SHA-256 before making the file available.
 */
export async function downloadPackage({ url, sha256, dest, cdk = '', fetchImpl = globalThis.fetch, signal, onProgress }) {
  if (!url || typeof url !== 'string') throw new Error('没有可用的下载地址，请确认已配置有效 CDK。');
  await mkdir(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.part`;
  await rm(tmp, { force: true });
  const hash = createHash('sha256');
  let bytes = 0;
  let lastReport = 0;
  const meter = new Transform({
    transform(chunk, _enc, cb) {
      bytes += chunk.length;
      if (bytes > MAX_BYTES) return cb(new Error('下载包超过 2 GiB 安全上限，已中止。'));
      hash.update(chunk);
      if (onProgress && bytes - lastReport > 8 * 1024 * 1024) {
        lastReport = bytes;
        try { onProgress(bytes); } catch {}
      }
      cb(null, chunk);
    },
  });
  let res;
  try {
    res = await fetchImpl(url, {
      method: 'GET',
      redirect: 'follow',
      signal: signal || AbortSignal.timeout(30 * 60 * 1000),
      headers: { Accept: '*/*' },
    });
  } catch (err) {
    throw new Error(`下载请求失败：${redact(err?.message || err, cdk)}`);
  }
  if (!res.ok || !res.body) {
    let code = null;
    let msg = '';
    try {
      const text = await res.text();
      const json = JSON.parse(text);
      code = Number(json?.code);
      msg = String(json?.msg || '');
    } catch {}
    const hint = code === 7003 ? 'CDK 今日下载次数已达上限，请明日再试。'
      : code === 7001 ? 'CDK 已过期。'
      : code === 7002 ? 'CDK 无效。'
      : msg ? redact(msg, cdk) : `HTTP ${res.status}`;
    throw new Error(`下载失败（HTTP ${res.status}${code ? `, code ${code}` : ''}）：${hint}`);
  }
  const declared = Number(res.headers?.get?.('content-length') || 0);
  try {
    await pipeline(Readable.fromWeb(res.body), meter, createWriteStream(tmp));
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw new Error(`下载中断：${redact(err?.message || err, cdk)}`);
  }
  const actualHash = hash.digest('hex');
  if (sha256 && String(sha256).toLowerCase() !== actualHash.toLowerCase()) {
    await rm(tmp, { force: true });
    throw new Error(`SHA-256 校验失败（期望 ${String(sha256).slice(0, 16)}…，实际 ${actualHash.slice(0, 16)}…），已丢弃下载包，不执行安装。`);
  }
  if (declared && declared !== bytes) {
    await rm(tmp, { force: true });
    throw new Error(`下载大小不匹配（期望 ${declared} 字节，实际 ${bytes} 字节），已丢弃。`);
  }
  await rename(tmp, dest);
  const info = await stat(dest);
  return { path: dest, bytes: info.size, sha256: actualHash };
}
