import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { normalize, tokens, containsAtTokenBoundary, SYSTEM_DIRS, readShortcuts } from './discover.js';
import { diceSimilarity } from './search.js';

const execFileAsync = promisify(execFile);

const EXEC_EXT = /\.(exe|lnk|bat|cmd|msi|appimage|sh)$/i;

/**
 * Score how strongly a candidate name (folder, executable, shortcut, process)
 * resembles one of an app's names. Exact and token-boundary hits beat fuzzy ones.
 */
export function scoreCandidate(names, candidate) {
  const candNorm = normalize(candidate);
  if (!candNorm) return { score: 0, reason: null };
  const candTokens = tokens(candidate);
  let best = 0;
  let reason = null;
  for (const raw of names.filter(Boolean)) {
    const n = normalize(raw);
    if (!n) continue;
    if (candNorm === n) return { score: 100, reason: 'exact' };
    if (candTokens.includes(n) || containsAtTokenBoundary(candTokens, n)) {
      if (90 > best) { best = 90; reason = 'name'; }
    } else if (n.length >= 6 && candNorm.includes(n)) {
      if (80 > best) { best = 80; reason = 'contains'; }
    }
    const similarity = diceSimilarity(n, candNorm);
    if (similarity >= 0.45) {
      const score = Math.round(similarity * 70);
      if (score > best) { best = score; reason = 'similar'; }
    }
  }
  return { score: best, reason };
}

/** Walk user-chosen roots and collect entries whose names resemble the app. */
export async function searchPathForApp({
  names, roots = [], maxDepth = 4, maxEntries = 20000, limit = 20, minScore = 45,
}) {
  const matches = [];
  let scanned = 0;
  const walk = async (dir, depth) => {
    if (depth > maxDepth || scanned >= maxEntries || matches.length >= 500) return;
    let entries = [];
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (scanned >= maxEntries || matches.length >= 500) return;
      const full = path.join(dir, entry.name);
      const isDir = entry.isDirectory() || entry.isSymbolicLink();
      if (!isDir && !EXEC_EXT.test(entry.name)) continue;
      scanned += 1;
      const byFull = scoreCandidate(names, entry.name);
      const byStem = isDir ? byFull : scoreCandidate(names, path.basename(entry.name, path.extname(entry.name)));
      const best = byFull.score >= byStem.score ? byFull : byStem;
      if (best.score >= minScore) {
        matches.push({ path: full, kind: isDir ? 'dir' : 'file', name: entry.name, score: best.score, reason: best.reason, depth });
      }
      if (isDir && depth < maxDepth && !SYSTEM_DIRS.has(entry.name.toLowerCase())) {
        await walk(full, depth + 1);
      }
    }
  };
  const usedRoots = [];
  for (const root of roots.filter(Boolean)) {
    try {
      if ((await stat(root)).isDirectory()) {
        usedRoots.push(root);
        await walk(root, 1);
      }
    } catch {}
  }
  matches.sort((a, b) => b.score - a.score || a.depth - b.depth || a.path.length - b.path.length);
  return { roots: usedRoots, scanned, matches: matches.slice(0, limit), totalMatches: matches.length };
}

/** Running applications with a readable executable path (Windows PowerShell, then tasklist). */
export async function listRunningApps({ platform = process.platform, timeout = 15000 } = {}) {
  if (platform !== 'win32') return [];
  try {
    const { stdout } = await execFileAsync('powershell', [
      '-NoProfile', '-NonInteractive', '-Command',
      'Get-Process | Where-Object { $_.Path } | ForEach-Object { $_.Path }',
    ], { encoding: 'utf8', timeout, maxBuffer: 8 * 1024 * 1024, windowsHide: true });
    return stdout.split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => /^[A-Za-z]:\\/.test(line))
      .map((p) => ({ path: p, name: path.basename(p) }));
  } catch {
    try {
      const { stdout } = await execFileAsync('tasklist', ['/fo', 'csv', '/nh'], {
        encoding: 'utf8', timeout, maxBuffer: 8 * 1024 * 1024, windowsHide: true,
      });
      return stdout.split(/\r?\n/)
        .map((line) => (line.match(/^"([^"]+)"/) || [])[1])
        .filter(Boolean)
        .map((name) => ({ path: null, name }));
    } catch {
      return [];
    }
  }
}

/**
 * Locate an app the automatic scan missed: search user-chosen paths for similar
 * names, and optionally look at Start Menu shortcuts and running applications.
 */
export async function locateApp({ names, roots = [], depth = 4, source = 'all', limit = 20 }) {
  const results = [];
  const scanned = { pathEntries: 0, pathRoots: [], shortcuts: 0, processes: 0 };

  if ((source === 'all' || source === 'path') && roots.length) {
    const found = await searchPathForApp({ names, roots, maxDepth: depth, limit });
    scanned.pathEntries = found.scanned;
    scanned.pathRoots = found.roots;
    for (const match of found.matches) results.push({ ...match, source: 'path' });
  }

  if (source === 'all' || source === 'shortcuts') {
    const shortcuts = await readShortcuts({});
    scanned.shortcuts = shortcuts.length;
    for (const shortcut of shortcuts) {
      const byName = scoreCandidate(names, shortcut.name);
      const byTarget = shortcut.target
        ? scoreCandidate(names, path.basename(shortcut.target, path.extname(shortcut.target)))
        : { score: 0, reason: null };
      const best = byName.score >= byTarget.score ? byName : byTarget;
      if (best.score >= 45) {
        results.push({
          path: shortcut.target || shortcut.path, kind: 'shortcut', name: shortcut.name,
          score: best.score, reason: best.reason, source: 'shortcut',
        });
      }
    }
  }

  if (source === 'all' || source === 'processes') {
    const processes = await listRunningApps({});
    scanned.processes = processes.length;
    for (const proc of processes) {
      const scored = scoreCandidate(names, path.basename(proc.name, path.extname(proc.name)));
      if (scored.score >= 45) {
        results.push({
          path: proc.path, kind: 'process', name: proc.name,
          score: scored.score, reason: scored.reason, source: 'process',
        });
      }
    }
  }

  results.sort((a, b) => b.score - a.score || String(a.path || '').length - String(b.path || '').length);
  const exists = results.some((r) => r.reason === 'exact' || r.reason === 'name' || r.reason === 'contains' || r.score >= 70);
  return { scanned, matches: results.slice(0, limit), totalMatches: results.length, exists };
}
