import { spawn } from 'node:child_process';
import { cp, mkdir, readFile, readdir, rename, rm, stat, writeFile, copyFile, lstat } from 'node:fs/promises';
import path from 'node:path';
import { listZipEntries, readEntryData, parseChangesJson, safeRelativePath, matchGlob, isInsideDir } from './zip.js';

export const DEFAULT_PRESERVE = [
  'config/**',
  'configs/**',
  'data/**',
  'settings/**',
  'user/**',
  'users/**',
  'profiles/**',
  'saves/**',
  'logs/**',
  'cache/**',
  'accounts/**',
  'tokens/**',
  'credentials/**',
  '.env',
  '.env.*',
  '*.ini',
  '*.yaml',
  '*.yml',
  '*.toml',
  '*.db',
  '*.sqlite',
  '*.sqlite3',
  '*.log',
];

async function exists(p) {
  try { await lstat(p); return true; } catch { return false; }
}

async function copyTree(src, dest, { onFile } = {}) {
  let files = 0;
  let bytes = 0;
  await mkdir(dest, { recursive: true });
  const entries = await readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isSymbolicLink()) continue; // never follow symlinks in backups
    if (entry.isDirectory()) {
      const sub = await copyTree(from, to, { onFile });
      files += sub.files;
      bytes += sub.bytes;
    } else if (entry.isFile()) {
      const info = await stat(from);
      await copyFile(from, to);
      files += 1;
      bytes += info.size;
      onFile?.(entry.name, info.size);
    }
  }
  return { files, bytes };
}

async function clearDir(dir) {
  await mkdir(dir, { recursive: true });
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const target = path.join(dir, entry.name);
    if (entry.isDirectory() && !entry.isSymbolicLink()) await rm(target, { recursive: true, force: true });
    else await rm(target, { force: true });
  }
}

async function moveFileWithFallback(from, to) {
  await mkdir(path.dirname(to), { recursive: true });
  try {
    await rename(from, to);
  } catch (err) {
    if (err?.code !== 'EXDEV') throw err;
    await copyFile(from, to);
    await rm(from, { force: true });
  }
}

export async function backupInstallDir(installDir, backupDir, { preservePaths = [] } = {}) {
  await mkdir(backupDir, { recursive: true });
  const info = { path: backupDir, files: 0, bytes: 0, external: [] };
  if (await exists(installDir)) {
    const main = await copyTree(installDir, path.join(backupDir, 'install'));
    info.files += main.files;
    info.bytes += main.bytes;
  }
  for (const abs of preservePaths) {
    if (!abs || !path.isAbsolute(abs) || !(await exists(abs))) continue;
    const safeName = abs.replace(/^[A-Za-z]:/, '').replace(/[^a-zA-Z0-9._-]+/g, '_').slice(-120);
    const dest = path.join(backupDir, 'external', safeName);
    const st = await stat(abs);
    if (st.isDirectory()) {
      const sub = await copyTree(abs, dest);
      info.external.push({ source: abs, backup: dest, kind: 'directory' });
      info.files += sub.files;
      info.bytes += sub.bytes;
    } else {
      await mkdir(path.dirname(dest), { recursive: true });
      await copyFile(abs, dest);
      info.external.push({ source: abs, backup: dest, kind: 'file' });
      info.files += 1;
      info.bytes += st.size;
    }
  }
  await writeFile(path.join(backupDir, 'backup-meta.json'), JSON.stringify({
    createdAt: new Date().toISOString(), ...info,
  }, null, 2), 'utf8');
  return info;
}

export async function restoreInstallDir(installDir, backupDir) {
  const snapshot = path.join(backupDir, 'install');
  if (!(await exists(snapshot))) throw new Error('备份目录中没有 install 快照，无法回滚。');
  await clearDir(installDir);
  await copyTree(snapshot, installDir);
}

/**
 * Install a ZIP package into installDir without losing user configuration:
 * - full backup first, with automatic rollback on any failure
 * - preserve glob patterns are never overwritten or deleted
 * - symlink / path-traversal entries are rejected
 * - changes.json deletions are limited to safe paths outside preserve globs
 */
export async function installZipPackage({
  packagePath, installDir, backupRoot, rid, version,
  preservePatterns = DEFAULT_PRESERVE, stagingRoot, dryRun = false,
}) {
  const absInstall = path.resolve(installDir);
  if (!path.isAbsolute(absInstall)) throw new Error('请提供绝对路径的 installDir。');
  const buf = await readFile(packagePath);
  const entries = listZipEntries(buf);
  const preserved = Array.from(new Set([...DEFAULT_PRESERVE, ...preservePatterns]));
  const deletions = await parseChangesJson(entries, buf);
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(backupRoot, `${rid}-${version}-${timestamp}`);
  const staging = path.join(stagingRoot, `${rid}-${version}-${timestamp}`);

  let filesWritten = 0, filesDeleted = 0, filesPreserved = 0, bytesWritten = 0;
  const skip = (rel) => matchGlob(rel, preserved);

  // Validate every entry before touching installDir.
  const safe = [];
  for (const entry of entries) {
    if (entry.isSymlink) throw new Error(`ZIP 包含符号链接条目 ${entry.name}，出于安全考虑拒绝安装。`);
    const rel = safeRelativePath(entry.name);
    if (!rel) throw new Error(`ZIP 包含不安全的路径 ${entry.name}，拒绝安装。`);
    const target = path.resolve(absInstall, rel);
    if (!isInsideDir(absInstall, target) && target !== absInstall) {
      throw new Error(`ZIP 条目 ${entry.name} 越出安装目录，拒绝安装。`);
    }
    if (entry.isDir || rel.toLowerCase() === 'changes.json') continue;
    if (skip(rel)) { filesPreserved += 1; continue; }
    safe.push({ entry, rel, target });
  }
  for (const rel of deletions) {
    if (skip(rel)) { filesPreserved += 1; continue; }
    const target = path.resolve(absInstall, rel);
    if (!isInsideDir(absInstall, target)) throw new Error(`changes.json 包含越界删除路径 ${rel}，拒绝安装。`);
  }

  if (dryRun) {
    return { ok: true, dryRun: true, filesWritten: safe.length, filesDeleted: deletions.filter((d) => !skip(d)).length, filesPreserved, backupPath: null };
  }

  // Stage extraction outside installDir, then back up and swap atomically-ish.
  await rm(staging, { recursive: true, force: true });
  await mkdir(staging, { recursive: true });
  try {
    for (const item of safe) {
      const data = await readEntryData(buf, item.entry);
      const out = path.join(staging, item.rel);
      await mkdir(path.dirname(out), { recursive: true });
      await writeFile(out, data);
    }
    const backup = await backupInstallDir(absInstall, backupDir);
    try {
      await mkdir(absInstall, { recursive: true });
      for (const rel of deletions) {
        if (skip(rel)) continue;
        const target = path.resolve(absInstall, rel);
        if (await exists(target)) {
          await rm(target, { recursive: true, force: true });
          filesDeleted += 1;
        }
      }
      for (const item of safe) {
        await moveFileWithFallback(path.join(staging, item.rel), item.target);
        filesWritten += 1;
        bytesWritten += item.entry.uncompSize;
      }
    } catch (err) {
      await restoreInstallDir(absInstall, backupDir);
      throw new Error(`安装写入失败，已自动回滚到更新前状态：${err?.message || err}`);
    }
    return { ok: true, backupPath: backup.path, backupFiles: backup.files, backupBytes: backup.bytes, filesWritten, filesDeleted, filesPreserved, bytesWritten };
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}

/** Launch an EXE/MSI/APK installer only after explicit confirmation. */
export async function launchInstaller({ packagePath, args = [], confirm = false }) {
  if (confirm !== true) {
    return { ok: false, launched: false, packagePath, reason: '安装包需要用户明确确认后才会执行；配置数据不会被自动删除。' };
  }
  const child = spawn(packagePath, args, { detached: true, stdio: 'ignore', windowsHide: false });
  child.unref();
  return { ok: true, launched: true, pid: child.pid, packagePath, args };
}
