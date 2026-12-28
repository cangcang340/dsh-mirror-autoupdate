import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const API = 'https://api.github.com';
const UA = 'dsh-mirrorchyan-updater';
const MAX_BYTES = 4 * 1024 * 1024 * 1024;

/**
 * Repositories verified against api.github.com for apps whose MirrorChyan
 * catalog entry points at an official site instead of GitHub.
 */
export const KNOWN_REPOS = {
  MAA: 'MaaAssistantArknights/MaaAssistantArknights',
  M9A: 'MaaXYZ/M9A',
  MaaEnd: 'MaaEnd/MaaEnd',
  March7thAssistant: 'moesnow/March7thAssistant',
  BGI: 'babalae/better-genshin-impact',
};

export function repoFromUrl(url) {
  const m = String(url || '').match(/github\.com\/([^/?#]+)\/([^/?#]+)/i);
  if (!m) return null;
  const repo = `${m[1]}/${m[2].replace(/\.git$/i, '')}`;
  return /^[\w.-]+\/[\w.-]+$/.test(repo) ? repo : null;
}

/** Priority: explicit override > verified map > catalog homepage when it is a GitHub repo. */
export function resolveRepo({ tracked, app }) {
  const explicit = String(tracked?.githubRepo || '').trim();
  if (explicit) {
    const m = explicit.replace(/^https?:\/\/github\.com\//i, '').replace(/\/+$/, '');
    if (/^[\w.-]+\/[\w.-]+$/.test(m)) return { repo: m, origin: 'tracked.githubRepo' };
  }
  const rid = String(tracked?.rid || app?.rid || '').trim();
  if (KNOWN_REPOS[rid]) return { repo: KNOWN_REPOS[rid], origin: 'known-map' };
  const fromCatalog = repoFromUrl(app?.url);
  if (fromCatalog) return { repo: fromCatalog, origin: 'catalog-url' };
  return null;
}

function ghHeaders(token) {
  const headers = {
    'User-Agent': UA,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function ghJsonOnce(url, { token = '', fetchImpl = globalThis.fetch, signal } = {}) {
  const res = await fetchImpl(url, { headers: ghHeaders(token), signal: signal || AbortSignal.timeout(25000) });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch {}
  if (res.status === 403 || res.status === 429) {
    const remaining = res.headers?.get?.('x-ratelimit-remaining');
    if (remaining === '0' || /rate limit/i.test(text)) {
      const reset = Number(res.headers?.get?.('x-ratelimit-reset') || 0) * 1000;
      const waitMin = reset ? Math.max(1, Math.ceil((reset - Date.now()) / 60000)) : 60;
      const err = new Error(`GitHub API 速率限制已用尽${token ? '' : '（未配置 GitHub Token，仅 60 次/小时）'}，约 ${waitMin} 分钟后恢复。`);
      err.rateLimited = true;
      err.resetAt = reset || null;
      throw err;
    }
  }
  if (!res.ok) {
    const err = new Error(`GitHub API ${res.status}：${String(body?.message || text).slice(0, 160)}`);
    err.status = res.status;
    throw err;
  }
  return body;
}

/** GitHub API reads retry transient failures; a rate limit or a 4xx answer fails fast. */
async function ghJson(url, options = {}) {
  const retries = options.retries ?? 4;
  let lastError = null;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      return await ghJsonOnce(url, options);
    } catch (err) {
      lastError = err;
      if (err?.rateLimited) throw err;
      if (err?.status && err.status >= 400 && err.status < 500 && err.status !== 408) throw err;
      if (attempt < retries) await sleep(Math.min(30000, 1200 * attempt));
    }
  }
  throw new Error(`GitHub API 请求失败（已重试 ${retries} 次）：${lastError?.message || lastError}`);
}

const TAG_VARIANTS = (version) => {
  const v = String(version || '').trim();
  if (!v) return [];
  const bare = v.replace(/^v/i, '');
  return Array.from(new Set([v, bare, `v${bare}`]));
};

/**
 * Pick the release to install from: an exact tag when a version is known,
 * otherwise the newest release for the channel (prereleases allowed on beta/alpha).
 */
export async function fetchRelease({ repo, version = '', channel = 'stable', token = '', fetchImpl = globalThis.fetch, signal }) {
  for (const tag of TAG_VARIANTS(version)) {
    try {
      const rel = await ghJson(`${API}/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`, { token, fetchImpl, signal });
      if (rel?.tag_name) return { release: rel, matched: 'tag' };
    } catch (err) {
      if (err?.rateLimited) throw err;
    }
  }
  if (channel === 'stable') {
    const rel = await ghJson(`${API}/repos/${repo}/releases/latest`, { token, fetchImpl, signal });
    return { release: rel, matched: 'latest' };
  }
  const list = await ghJson(`${API}/repos/${repo}/releases?per_page=30`, { token, fetchImpl, signal });
  const candidates = (Array.isArray(list) ? list : []).filter((r) => !r.draft);
  const pool = channel === 'beta' ? candidates.filter((r) => !r.prerelease).concat(candidates.filter((r) => r.prerelease)) : candidates;
  if (!pool.length) throw new Error(`GitHub 仓库 ${repo} 没有可用发布。`);
  return { release: pool[0], matched: 'list' };
}

const OS_PATTERNS = {
  windows: /(win(dows)?|win32|win64|\.exe$|\.msi$)/i,
  macos: /(macos|darwin|osx|mac[-_.]?os|\.dmg$)/i,
  linux: /(linux|ubuntu|debian|appimage)/i,
  android: /(android|\.apk$)/i,
};

const ARCH_PATTERNS = {
  amd64: /(x64|amd64|x86[_-]?64|64bit|win64)/i,
  x64: /(x64|amd64|x86[_-]?64|64bit|win64)/i,
  arm64: /(arm64|aarch64)/i,
  '386': /(x86|386|32bit|win32)/i,
  arm: /(armv7|armhf|\barm\b)/i,
};

const REJECT = /(checksum|sha256sum|sha512|\.sha256$|\.sig$|\.asc$|\.blockmap$|\.txt$|\.json$|\.ya?ml$|\.md$|debugsymbol|debug[-_]?symbol|source[-_]?code)/i;
const PENALTY = /(component|deps?|dependency|update[-_]?only|patch|delta|incremental|hotfix|ota)/i;

export function pickAsset(assets, { os = 'windows', arch = 'amd64', packageType = 'auto', pattern = '', version = '' } = {}) {
  const list = Array.isArray(assets) ? assets : [];
  const scored = [];
  let userRe;
  if (pattern) {
    try { userRe = new RegExp(pattern, 'i'); } catch { userRe = null; }
  }
  for (const asset of list) {
    const name = String(asset?.name || '');
    if (!name || REJECT.test(name)) continue;
    if (userRe && !userRe.test(name)) continue;
    const osRe = OS_PATTERNS[os] || OS_PATTERNS.windows;
    const archRe = ARCH_PATTERNS[arch] || ARCH_PATTERNS.amd64;
    const isUniversal = /universal|all[-_]?platform|any/i.test(name);
    const osHit = osRe.test(name);
    if (!osHit && !isUniversal) continue;
    // Reject a foreign architecture when the name states one.
    if (!isUniversal && !archRe.test(name)) {
      const foreign = Object.entries(ARCH_PATTERNS).some(([key, re]) => key !== arch && re.test(name));
      if (foreign) continue;
    }
    let score = 0;
    if (osHit) score += 40;
    if (archRe.test(name)) score += 30;
    if (isUniversal) score += 10;
    const lower = name.toLowerCase();
    const isZip = lower.endsWith('.zip') || lower.endsWith('.tar.gz') || lower.endsWith('.7z');
    const isInstaller = /\.(exe|msi|dmg|apk|appimage)$/.test(lower);
    if (packageType === 'installer') score += isInstaller ? 25 : (isZip ? -10 : 0);
    else if (packageType === 'zip') score += isZip ? 25 : (isInstaller ? -15 : 0);
    else score += isZip ? 20 : (isInstaller ? 5 : 0);
    if (version && name.includes(String(version).replace(/^v/i, ''))) score += 15;
    if (PENALTY.test(name)) score -= 60;
    if (/MAAComponent/i.test(name)) score -= 80;
    scored.push({ asset, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored;
}

async function sha256OfFile(file) {
  const hash = createHash('sha256');
  // Read and consume directly: piping through a pass-through Transform with no
  // consumer stalls on backpressure once the readable buffer fills.
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

/**
 * Resumable single-connection download for an unstable link: Range resume from
 * the `.part` file, bounded retries with backoff, stall detection, then
 * size + SHA-256 verification (digest comes from the GitHub asset metadata).
 */
export async function downloadAsset({
  url, dest, expectedSize = 0, sha256 = '', token = '',
  maxRetries = 6, stallTimeoutMs = 45000, fetchImpl = globalThis.fetch,
  onProgress, signal,
}) {
  if (!url) throw new Error('缺少 GitHub 资产下载地址。');
  await mkdir(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.part`;
  let attempts = 0;
  let lastError = null;
  let resumed = false;

  while (attempts < maxRetries) {
    attempts += 1;
    let have = 0;
    try { have = (await stat(tmp)).size; } catch { have = 0; }
    if (expectedSize && have > expectedSize) { await rm(tmp, { force: true }); have = 0; }
    if (expectedSize && have === expectedSize) break;

    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener?.('abort', onAbort, { once: true });
    let stallTimer = null;
    const touch = () => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => controller.abort(new Error('stalled')), stallTimeoutMs);
    };
    try {
      const headers = { 'User-Agent': UA, Accept: 'application/octet-stream' };
      if (token) headers.Authorization = `Bearer ${token}`;
      if (have > 0) { headers.Range = `bytes=${have}-`; resumed = true; }
      touch();
      const res = await fetchImpl(url, { headers, redirect: 'follow', signal: controller.signal });
      if (res.status === 416 && have > 0) break; // already complete
      if (res.status === 403 || res.status === 429) {
        const text = await res.text().catch(() => '');
        lastError = new Error(`GitHub 下载被拒绝（HTTP ${res.status}）${/rate limit/i.test(text) ? '：速率限制' : ''}`);
        await sleep(Math.min(60000, 2000 * attempts));
        continue;
      }
      if (!res.ok || !res.body) {
        lastError = new Error(`GitHub 下载失败（HTTP ${res.status}）`);
        if (res.status >= 400 && res.status < 500 && res.status !== 408) throw lastError;
        await sleep(Math.min(60000, 2000 * attempts));
        continue;
      }
      const partial = res.status === 206 && have > 0;
      const startAt = partial ? have : 0;
      let bytes = startAt;
      let lastReport = bytes;
      const meter = new Transform({
        transform(chunk, _enc, cb) {
          bytes += chunk.length;
          if (bytes > MAX_BYTES) return cb(new Error('下载包超过 4 GiB 安全上限，已中止。'));
          touch();
          if (onProgress && bytes - lastReport > 8 * 1024 * 1024) {
            lastReport = bytes;
            try { onProgress(bytes, expectedSize || 0); } catch {}
          }
          cb(null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(res.body), meter, createWriteStream(tmp, { flags: partial ? 'a' : 'w' }));
      if (expectedSize && bytes !== expectedSize) {
        lastError = new Error(`下载大小不完整（${bytes}/${expectedSize} 字节），准备续传。`);
        continue;
      }
      lastError = null;
      break;
    } catch (err) {
      lastError = err;
      if (signal?.aborted) throw new Error('下载已取消。');
      await sleep(Math.min(60000, 1500 * attempts));
    } finally {
      if (stallTimer) clearTimeout(stallTimer);
      signal?.removeEventListener?.('abort', onAbort);
    }
  }

  let info;
  try { info = await stat(tmp); } catch {
    throw new Error(`GitHub 下载失败：${lastError?.message || '未知错误'}`);
  }
  if (expectedSize && info.size !== expectedSize) {
    throw new Error(`GitHub 下载未完成（${info.size}/${expectedSize} 字节），已保留 .part 供下次续传。`);
  }
  const actualHash = await sha256OfFile(tmp);
  if (sha256 && sha256.toLowerCase() !== actualHash.toLowerCase()) {
    await rm(tmp, { force: true });
    throw new Error(`SHA-256 校验失败（期望 ${sha256.slice(0, 16)}…，实际 ${actualHash.slice(0, 16)}…），已丢弃下载包。`);
  }
  await rename(tmp, dest);
  return { path: dest, bytes: info.size, sha256: actualHash, verified: Boolean(sha256), attempts, resumed };
}

export function digestOf(asset) {
  const d = String(asset?.digest || '');
  const m = d.match(/^sha256:([0-9a-f]{64})$/i);
  return m ? m[1].toLowerCase() : '';
}

export function summarizeRelease(release, extra = {}) {
  return {
    repo: extra.repo || null,
    tag: release?.tag_name || '',
    name: release?.name || '',
    prerelease: Boolean(release?.prerelease),
    publishedAt: release?.published_at || null,
    htmlUrl: release?.html_url || null,
    body: String(release?.body || '').slice(0, 1200),
    assets: (release?.assets || []).map((a) => ({
      name: a.name, size: a.size, digest: a.digest || null,
      downloadUrl: a.browser_download_url || a.url || null,
    })),
    ...extra,
  };
}
