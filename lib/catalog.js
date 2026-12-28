import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BUNDLED_CATALOG = path.join(HERE, 'catalog-data.json');

export function hostPlatform(platform = process.platform, arch = process.arch) {
  const os = platform === 'win32' ? 'windows' : platform === 'darwin' ? 'macos' : platform === 'linux' ? 'linux' : platform;
  const cpu = arch === 'x64' ? 'amd64' : arch;
  return { os, arch: cpu };
}

const ARCH_ALIASES = {
  amd64: ['amd64', 'x64'],
  x64: ['amd64', 'x64'],
  arm64: ['arm64', 'aarch64'],
  '386': ['386', 'x86'],
  x86: ['386', 'x86'],
  arm: ['arm', 'armv7'],
};

const OS_ALIASES = {
  macos: ['macos', 'darwin', 'mac'],
  darwin: ['macos', 'darwin', 'mac'],
  windows: ['windows', 'win'],
};

function equalsToken(actual, expected) {
  if (!expected || expected === 'any' || expected === '*') return true;
  const a = String(actual).toLowerCase();
  const e = String(expected).toLowerCase();
  if (a === e) return true;
  return (OS_ALIASES[a] || []).includes(e) || (ARCH_ALIASES[a] || []).includes(e);
}

export function parseSupport(token) {
  const [full, alias] = String(token || '').split('@');
  const parts = full.split('/');
  const rid = parts.length > 1 ? parts[0] : null;
  const seg = parts.length > 1 ? parts[1] : parts[0];
  const [channel = 'stable', os = 'any', arch = 'any'] = seg.split('-');
  return { rid, channel, os, arch, alias: alias || null };
}

export function channelsUpTo(channel) {
  if (channel === 'alpha') return ['alpha', 'beta', 'stable'];
  if (channel === 'beta') return ['beta', 'stable'];
  return ['stable'];
}

/** Pick the best matching API resource for this host, respecting channel/os/arch. */
export function matchPlatform(app, { os, arch, channel = 'stable', platform = null, cpu = null }) {
  const host = hostPlatform(platform || process.platform, cpu || process.arch);
  const targetOs = os || host.os;
  const targetArch = arch || host.arch;
  const allowedChannels = channelsUpTo(channel);
  const candidates = (app?.support || [])
    .map(parseSupport)
    .filter((s) => allowedChannels.includes(s.channel))
    .filter((s) => equalsToken(targetOs, s.os))
    .filter((s) => equalsToken(targetArch, s.arch));
  if (!candidates.length) return null;
  candidates.sort((a, b) => {
    const ca = allowedChannels.indexOf(a.channel);
    const cb = allowedChannels.indexOf(b.channel);
    if (ca !== cb) return ca - cb;
    const score = (s) => (s.rid ? 1 : 0) + (s.os === 'any' ? 0 : 2) + (s.arch === 'any' ? 0 : 2);
    return score(b) - score(a);
  });
  const pick = candidates[0];
  return {
    rid: pick.rid || app.rid,
    channel: pick.channel,
    os: pick.os === 'any' ? '' : pick.os,
    arch: pick.arch === 'any' ? '' : pick.arch,
  };
}

export async function loadCatalog(stateDir) {
  const bundled = JSON.parse(await readFile(BUNDLED_CATALOG, 'utf8'));
  let projects = bundled.projects || [];
  try {
    const override = JSON.parse(await readFile(path.join(stateDir, 'catalog-override.json'), 'utf8'));
    if (Array.isArray(override.projects) && override.projects.length > 0) projects = override.projects;
  } catch {}
  return {
    source: bundled.source,
    capturedAt: bundled.capturedAt,
    projects,
  };
}

export function findApp(projects, ridOrName) {
  const q = String(ridOrName || '').trim().toLowerCase();
  if (!q) return null;
  return projects.find((p) => p.rid.toLowerCase() === q)
    || projects.find((p) => p.name.toLowerCase() === q)
    || projects.find((p) => p.rid.toLowerCase().includes(q) || p.name.toLowerCase().includes(q))
    || null;
}

/** Re-snapshot the catalog from the Next.js flight payload of the projects page. */
export async function refreshCatalog(sourceUrl, fetchImpl = globalThis.fetch) {
  const res = await fetchImpl(sourceUrl, { signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`拉取应用一览失败（HTTP ${res.status}）`);
  const html = await res.text();
  const parts = [];
  const re = /self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g;
  let m;
  while ((m = re.exec(html))) {
    try {
      const s = JSON.parse(m[1]);
      if (s.includes('"projects":')) parts.push(s);
    } catch {}
  }
  const payload = parts.join('');
  const key = '"projects":[';
  const i = payload.indexOf(key);
  if (i < 0) throw new Error('应用一览页面结构变化，无法解析项目列表；保留内置目录。');
  let depth = 0, inStr = false, esc = false, end = -1;
  for (let j = i + key.length - 1; j < payload.length; j++) {
    const c = payload[j];
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (c === '\\') { esc = true; continue; }
      if (c === '"') { inStr = false; continue; }
    } else {
      if (c === '"') { inStr = true; continue; }
      if (c === '[') depth++;
      else if (c === ']') { depth--; if (depth === 0) { end = j + 1; break; } }
    }
  }
  if (end < 0) throw new Error('应用一览目录解析中断；保留内置目录。');
  const raw = JSON.parse(payload.slice(i + key.length - 1, end));
  const projects = raw.map((p) => ({
    rid: p.resource, name: p.name, desc: p.desc, url: p.url,
    type: p.type_id, support: p.support, download: p.download,
  }));
  return { source: sourceUrl, capturedAt: new Date().toISOString(), projects };
}

export async function saveCatalogOverride(stateDir, catalog) {
  await writeFile(path.join(stateDir, 'catalog-override.json'), JSON.stringify(catalog, null, 2), 'utf8');
}
