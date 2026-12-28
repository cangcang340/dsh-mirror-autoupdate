import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

const execFileAsync = promisify(execFile);

export const normalize = (value) => String(value || '').toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, '');
export const tokens = (value) => String(value || '').toLowerCase().normalize('NFKC').split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/**
 * Name match between a catalog app and a folder / registry / shortcut name.
 * Deliberately strict, because loose matching produced false hits ("MET" inside
 * "Telemetry", "Pane" inside "Control Panel", "Desktop" inside an unrelated updater):
 *   - the whole normalized app name equals the candidate, or
 *   - the whole app name is one complete token of the candidate, or
 *   - consecutive candidate tokens concatenate to the app name (token boundary), or
 *   - for names of 6+ characters only, the name appears anywhere in the candidate.
 * A short name is never matched as a bare substring of another word.
 */
export function containsAtTokenBoundary(candidateTokens, name) {
  for (let i = 0; i < candidateTokens.length; i += 1) {
    let acc = '';
    for (let j = i; j < candidateTokens.length; j += 1) {
      acc += candidateTokens[j];
      if (acc === name) return true;
      if (acc.length > name.length) break;
    }
  }
  return false;
}

export function matchesApp(app, candidate) {
  const candNorm = normalize(candidate);
  if (!candNorm) return false;
  const candTokens = tokens(candidate);
  for (const name of [app.rid, app.name, ...(app.aliases || [])].filter(Boolean)) {
    const n = normalize(name);
    if (!n) continue;
    if (candNorm === n) return true;
    if (candTokens.includes(n)) return true;
    if (containsAtTokenBoundary(candTokens, n)) return true;
    if (n.length >= 6 && candNorm.includes(n)) return true;
  }
  return false;
}

export const SYSTEM_DIRS = new Set([
  'windows', 'users', '$recycle.bin', 'system volume information', 'programdata',
  'recovery', 'perflogs', 'node_modules', '.git', 'temp', 'tmp', 'cache', 'inetpub',
]);

/**
 * Roots to scan. Windows covers every fixed drive (depth 2, which reaches custom
 * folders such as `D:\GameTools\BetterGI`) plus the per-user locations (depth 1).
 */
export function defaultRoots(platform = process.platform, env = process.env) {
  const home = os.homedir();
  if (platform === 'win32') {
    const roots = [];
    for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
      const drive = `${letter}:\\`;
      roots.push({ path: drive, depth: 2 });
      roots.push({ path: path.join(drive, 'Program Files'), depth: 1 });
      roots.push({ path: path.join(drive, 'Program Files (x86)'), depth: 1 });
    }
    for (const extra of [env.LOCALAPPDATA, env.APPDATA, path.join(env.LOCALAPPDATA || '', 'Programs'), path.join(home, 'Desktop'), path.join(home, 'Downloads')]) {
      if (extra) roots.push({ path: extra, depth: 1 });
    }
    return roots;
  }
  if (platform === 'darwin') {
    return [
      { path: '/Applications', depth: 1 },
      { path: path.join(home, 'Applications'), depth: 1 },
      { path: path.join(home, 'Desktop'), depth: 1 },
      { path: path.join(home, 'Downloads'), depth: 1 },
    ];
  }
  return [
    { path: '/opt', depth: 2 },
    { path: '/usr/local', depth: 2 },
    { path: path.join(home, '.local', 'share'), depth: 2 },
    { path: path.join(home, 'Applications'), depth: 1 },
    { path: path.join(home, 'Desktop'), depth: 1 },
    { path: path.join(home, 'Downloads'), depth: 1 },
  ];
}

async function listCandidateDirs(roots, { maxDirs = 6000 } = {}) {
  const out = [];
  const seen = new Set();
  const push = (dir, root) => {
    const key = dir.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ dir, root });
  };
  const walk = async (dir, root, depth, maxDepth) => {
    if (depth > maxDepth || out.length >= maxDirs) return;
    let entries = [];
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (out.length >= maxDirs) return;
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const child = path.join(dir, entry.name);
      push(child, root);
      if (depth < maxDepth && !SYSTEM_DIRS.has(entry.name.toLowerCase())) {
        await walk(child, root, depth + 1, maxDepth);
      }
    }
  };
  for (const root of roots) {
    if (!root?.path) continue;
    await walk(root.path, root.path, 1, Math.max(1, Number(root.depth) || 1));
  }
  return out;
}

/** Windows uninstall registry entries, read once per hive with `reg query /s`. */
export async function readUninstallEntries({ platform = process.platform, timeout = 25000 } = {}) {
  if (platform !== 'win32') return [];
  const hives = [
    'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  ];
  const entries = [];
  for (const hive of hives) {
    let stdout = '';
    try {
      const res = await execFileAsync('reg', ['query', hive, '/s'], {
        encoding: 'utf8', timeout, maxBuffer: 64 * 1024 * 1024, windowsHide: true,
      });
      stdout = res.stdout || '';
    } catch {
      continue;
    }
    let current = null;
    const flush = () => { if (current?.displayName) entries.push(current); };
    for (const line of stdout.split(/\r?\n/)) {
      if (/^HKEY_/i.test(line)) {
        flush();
        current = { key: line.trim(), hive };
        continue;
      }
      const m = /^\s+(DisplayName|DisplayVersion|InstallLocation|DisplayIcon)\s+REG_\w+\s+(.*)$/.exec(line);
      if (m && current) {
        const field = { DisplayName: 'displayName', DisplayVersion: 'displayVersion', InstallLocation: 'installLocation', DisplayIcon: 'displayIcon' }[m[1]];
        current[field] = m[2].trim();
      }
    }
    flush();
  }
  return entries;
}

function installDirOf(entry) {
  if (entry.installLocation) return entry.installLocation.replace(/^"|"$/g, '').replace(/[\\/]+$/, '');
  if (entry.displayIcon) {
    const icon = entry.displayIcon.replace(/^"|"$/g, '').split(',')[0];
    const dir = path.dirname(icon);
    if (dir && dir !== '.' && dir.length > 3) return dir;
  }
  return null;
}

function lnkTarget(buffer) {
  const ascii = buffer.toString('latin1');
  const utf16 = buffer.toString('utf16le');
  const candidates = [
    ...ascii.matchAll(/[A-Za-z]:\\[^\x00"<>|]{3,240}?\.(?:exe|lnk|bat|cmd)/gi),
    ...utf16.matchAll(/[A-Za-z]:\\[^\x00"<>|]{3,240}?\.(?:exe|lnk|bat|cmd)/gi),
  ].map((m) => m[0]);
  if (!candidates.length) return null;
  candidates.sort((a, b) => b.length - a.length);
  return candidates[0];
}

/** Start Menu shortcuts: a name signal plus, when readable, the target path. */
export async function readShortcuts({ platform = process.platform, env = process.env } = {}) {
  if (platform !== 'win32') return [];
  const dirs = [
    path.join(env.ProgramData || 'C:\\ProgramData', 'Microsoft\\Windows\\Start Menu\\Programs'),
    path.join(env.APPDATA || '', 'Microsoft\\Windows\\Start Menu\\Programs'),
  ].filter(Boolean);
  const out = [];
  const walk = async (dir, depth) => {
    if (depth > 3 || out.length >= 400) return;
    let entries = [];
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (out.length >= 400) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { await walk(full, depth + 1); continue; }
      if (!/\.lnk$/i.test(entry.name)) continue;
      let target = null;
      try { target = lnkTarget(await readFile(full)); } catch {}
      out.push({ name: entry.name.replace(/\.lnk$/i, ''), path: full, target });
    }
  };
  for (const dir of dirs) await walk(dir, 0);
  return out;
}

/**
 * Find catalog apps already present on this machine. Detection is heuristic
 * (uninstall registry + install folders on every drive + Start Menu shortcuts),
 * so every hit carries its sources and a confidence the user is expected to confirm.
 */
export async function scanInstalled({
  catalog = [], platform = process.platform, env = process.env, roots, includeRegistry = true, aliases,
} = {}) {
  const searchRoots = (Array.isArray(roots) && roots.length ? roots : defaultRoots(platform, env))
    .map((r) => (typeof r === 'string' ? { path: r, depth: 2 } : r))
    .filter((r) => r?.path);
  const existingRoots = [];
  for (const root of searchRoots) {
    try {
      if ((await stat(root.path)).isDirectory()) existingRoots.push(root);
    } catch {}
  }
  const dirs = await listCandidateDirs(existingRoots);
  const registry = includeRegistry ? await readUninstallEntries({ platform }) : [];
  const shortcuts = await readShortcuts({ platform, env });

  const results = [];
  for (const app of catalog) {
    const enriched = aliases && aliases[app.rid] ? { ...app, aliases: aliases[app.rid] } : app;
    const dirHit = dirs.find((d) => matchesApp(enriched, path.basename(d.dir)));
    const regHit = registry.find((e) => matchesApp(enriched, e.displayName)
      || (e.installLocation && matchesApp(enriched, path.basename(e.installLocation.replace(/[\\/]+$/, ''))))
      || (e.displayIcon && matchesApp(enriched, path.basename(e.displayIcon.split(',')[0].replace(/^"|"$/g, '')))));
    const lnkHit = shortcuts.find((s) => matchesApp(enriched, s.name)
      || (s.target && matchesApp(enriched, path.basename(s.target))));
    if (!dirHit && !regHit && !lnkHit) continue;

    const sources = [];
    if (dirHit) sources.push('directory');
    if (regHit) sources.push('registry');
    if (lnkHit) sources.push('shortcut');
    const lnkDir = lnkHit?.target ? path.dirname(lnkHit.target) : null;
    const installDir = dirHit?.dir || installDirOf(regHit || {}) || lnkDir || null;
    results.push({
      rid: app.rid,
      name: app.name,
      desc: app.desc,
      url: app.url,
      installDir,
      version: regHit?.displayVersion || '',
      registryName: regHit?.displayName || '',
      shortcut: lnkHit ? { name: lnkHit.name, target: lnkHit.target } : null,
      source: sources.join('+'),
      sources,
      confidence: sources.length >= 2 ? 'high' : sources[0] === 'shortcut' ? 'low' : 'medium',
    });
  }
  results.sort((a, b) => (a.confidence === b.confidence ? a.name.localeCompare(b.name) : a.confidence === 'high' ? -1 : 1));
  return {
    platform: platform === 'win32' ? 'windows' : platform === 'darwin' ? 'macos' : 'linux',
    scanned: {
      roots: existingRoots.map((r) => r.path),
      directories: dirs.length,
      registryEntries: registry.length,
      shortcuts: shortcuts.length,
    },
    installed: results,
  };
}
