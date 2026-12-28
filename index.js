import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { loadCatalog, matchPlatform, findApp, refreshCatalog, saveCatalogOverride, hostPlatform } from './lib/catalog.js';
import { checkLatest, isNewer, shortReleaseNote, USER_AGENT } from './lib/mirror.js';
import { downloadPackage } from './lib/download.js';
import { installZipPackage, launchInstaller, backupInstallDir, restoreInstallDir, DEFAULT_PRESERVE } from './lib/installer.js';
import { resolveRepo, fetchRelease, pickAsset, downloadAsset, digestOf, summarizeRelease } from './lib/github.js';
import { scanInstalled } from './lib/discover.js';
import { searchApps } from './lib/search.js';
import { locateApp } from './lib/locate.js';
import {
  resolveStateDir, ensureStateDir, readState, writeState, getCdk, setCdk,
  getSecret, setSecret, GITHUB_TOKEN_KEY, redact, pushHistory, emptyState,
} from './lib/state.js';

export const name = 'mirrorchyan-updater';
export const inject = ['tools'];

let Config;
try {
  let z;
  try {
    z = (await import('@deepseek-ai/schemastery')).default;
  } catch {
    // A pnpm-linked local bundle cannot resolve Host peers from its own directory;
    // fall back to the running DSH installation's peer.
    const anchors = [
      process.env.DSH_INSTALL_DIR,
      process.resourcesPath && path.join(process.resourcesPath, 'app.asar', 'dsh'),
      path.join(path.dirname(process.execPath || ''), 'resources', 'app.asar', 'dsh'),
      process.env.DSH_PROFILE_DIR,
      process.cwd(),
    ].filter(Boolean);
    for (const anchor of anchors) {
      try {
        const req = createRequire(path.join(anchor, 'package.json'));
        const mod = req('@deepseek-ai/schemastery');
        z = mod?.default || mod;
        if (z?.object) break;
      } catch {}
    }
    if (!z?.object) throw new Error('schemastery unavailable');
  }
  Config = z.object({
    sourceUrl: z.string().default('https://mirrorchyan.com/zh/projects?source=maaplus-download'),
    checkIntervalMinutes: z.number().min(5).max(1440).default(60),
    defaultChannel: z.string().default('stable'),
    autoDownload: z.boolean().default(false),
    autoInstall: z.boolean().default(false),
    installerSilentArgs: z.array(z.string()).default([]),
    maxReleaseNoteChars: z.number().min(100).max(6000).default(900),
    sessionNotice: z.string().default('off'),
    notifyMethod: z.string().default('bubble'),
    notifyScope: z.string().default('initiator'),
    maxPendingReminders: z.number().min(1).max(200).default(20),
    maxNotifyTimes: z.number().min(1).max(365).default(30),
    renotifyHours: z.number().min(0).max(720).default(24),
    githubFallback: z.boolean().default(true),
    downloadRetries: z.number().min(1).max(20).default(6),
    stallTimeoutMs: z.number().min(5000).max(600000).default(45000),
    enabled: z.boolean().default(true),
  }).loose();
} catch {
  Config = undefined;
}
export { Config };

function serviceOf(ctx, key) {
  try { return ctx?.get?.(key) || ctx?.[key] || null; } catch { return null; }
}

function configOf(raw) {
  const legacy = String(raw?.sessionNotice || 'off').toLowerCase();
  const legacyMethod = legacy === 'off' || legacy === 'none' ? null : 'session';
  const method = String(raw?.notifyMethod || legacyMethod || 'bubble').toLowerCase();
  const scope = String(raw?.notifyScope || (legacy === 'all' ? 'all' : 'initiator')).toLowerCase();
  return {
    sourceUrl: raw?.sourceUrl || 'https://mirrorchyan.com/zh/projects?source=maaplus-download',
    checkIntervalMinutes: Number(raw?.checkIntervalMinutes) || 60,
    defaultChannel: raw?.defaultChannel || 'stable',
    autoDownload: raw?.autoDownload === true,
    autoInstall: raw?.autoInstall === true,
    installerSilentArgs: Array.isArray(raw?.installerSilentArgs) ? raw.installerSilentArgs : [],
    maxReleaseNoteChars: Number(raw?.maxReleaseNoteChars) || 900,
    sessionNotice: ['off', 'initiator', 'all'].includes(String(raw?.sessionNotice || 'off').toLowerCase())
      ? String(raw?.sessionNotice || 'off').toLowerCase()
      : 'off',
    notifyMethod: ['bubble', 'session', 'both', 'none'].includes(method) ? method : 'bubble',
    notifyScope: ['initiator', 'all'].includes(scope) ? scope : 'initiator',
    maxPendingReminders: Math.max(1, Math.min(200, Number(raw?.maxPendingReminders) || 20)),
    maxNotifyTimes: Math.max(1, Math.min(365, Number(raw?.maxNotifyTimes) || 30)),
    renotifyHours: raw?.renotifyHours === undefined || raw?.renotifyHours === null
      ? 24
      : Math.max(0, Math.min(720, Number(raw.renotifyHours) || 0)),
    githubFallback: raw?.githubFallback !== false,
    downloadRetries: Math.max(1, Math.min(20, Number(raw?.downloadRetries) || 6)),
    stallTimeoutMs: Math.max(5000, Math.min(600000, Number(raw?.stallTimeoutMs) || 45000)),
    enabled: raw?.enabled !== false,
  };
}

function userMessage(text) {
  return { id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: 'mirrorchyan-updater' } };
}

function jsonResponse(res, status, body) {
  const payload = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(payload);
}

class Updater {
  constructor(ctx, cfg) {
    this.ctx = ctx;
    this.cfg = cfg;
    this.stateDir = resolveStateDir();
    this.state = emptyState();
    this.catalog = null;
    // Signed download URLs live in memory only; never persisted to state.json.
    this.pendingUrls = new Map();
    this.busy = new Map();
    this.ready = this.init();
  }

  async init() {
    await ensureStateDir(this.stateDir);
    this.state = await readState(this.stateDir);
    this.catalog = await loadCatalog(this.stateDir);
  }

  get cdk() { return this._cdk || ''; }
  set cdk(v) { this._cdk = v; }

  async save() {
    await writeState(this.stateDir, this.state);
  }

  async withCdk(fn) {
    this.cdk = await getCdk(this.ctx);
    return fn(this.cdk);
  }

  async serialize(key, fn) {
    const prev = this.busy.get(key) || Promise.resolve();
    const run = prev.catch(() => {}).then(fn);
    this.busy.set(key, run);
    try { return await run; } finally { if (this.busy.get(key) === run) this.busy.delete(key); }
  }

  async resolveApp(ridOrName) {
    await this.ready;
    return findApp(this.catalog.projects, ridOrName);
  }

  async catalogList({ query = '', os, arch, channel, limit = 20 } = {}) {
    await this.ready;
    const cap = Math.max(1, Math.min(100, Number(limit) || 20));
    const q = String(query || '').trim();
    const hits = searchApps(this.catalog.projects, q, { limit: cap });
    const matched = q ? searchApps(this.catalog.projects, q, { limit: 100 }).length : this.catalog.projects.length;
    const mapped = hits.map(({ app, score, reasons, tags }) => {
      const match = matchPlatform(app, { os, arch, channel: channel || this.cfg.defaultChannel });
      return { rid: app.rid, name: app.name, desc: app.desc, url: app.url, type: app.type, match, score, reasons, tags };
    });
    return {
      source: this.catalog.source,
      capturedAt: this.catalog.capturedAt,
      total: this.catalog.projects.length,
      query: q,
      matched,
      returned: mapped.length,
      apps: mapped,
    };
  }

  async refreshCatalog() {
    await this.ready;
    const catalog = await refreshCatalog(this.cfg.sourceUrl);
    await saveCatalogOverride(this.stateDir, catalog);
    this.catalog = catalog;
    return { ok: true, count: catalog.projects.length, capturedAt: catalog.capturedAt };
  }

  async track(input) {
    await this.ready;
    const rid = String(input?.rid || '').trim();
    if (!rid) throw new Error('track 需要 rid（资源 ID，如 MAA / M9A）。');
    const app = await this.resolveApp(rid);
    const match = matchPlatform(app || { rid }, {
      os: input?.os, arch: input?.arch, channel: input?.channel || this.cfg.defaultChannel,
    });
    if (!match && !input?.allowNoPlatform) {
      throw new Error(`目录中没有找到 ${rid} 适配当前系统/通道的资源；可指定 os/arch/channel 或先用 mirror_updater_catalog 查询。`);
    }
    const installDir = input?.installDir ? path.resolve(String(input.installDir)) : null;
    if (installDir && !path.isAbsolute(installDir)) throw new Error('installDir 必须是绝对路径。');
    const existing = this.state.tracked.find((t) => t.rid.toLowerCase() === rid.toLowerCase());
    const entry = {
      rid: app?.rid || rid,
      name: input?.name || app?.name || rid,
      channel: input?.channel || this.cfg.defaultChannel,
      os: input?.os || match?.os || '',
      arch: input?.arch || match?.arch || '',
      apiRid: input?.apiRid || match?.rid || rid,
      installDir,
      packageType: input?.packageType || 'auto', // auto | zip | installer
      source: input?.source || existing?.source || 'auto', // auto | mirrorchyan | github
      githubRepo: input?.githubRepo ?? existing?.githubRepo ?? '',
      githubAssetPattern: input?.githubAssetPattern ?? existing?.githubAssetPattern ?? '',
      preserve: Array.isArray(input?.preserve) ? input.preserve : (existing?.preserve || DEFAULT_PRESERVE),
      preservePaths: Array.isArray(input?.preservePaths) ? input.preservePaths : (existing?.preservePaths || []),
      installerArgs: Array.isArray(input?.installerArgs) ? input.installerArgs : (existing?.installerArgs || []),
      installedVersion: input?.installedVersion ?? existing?.installedVersion ?? '',
      knownLatest: existing?.knownLatest || '',
      autoDownload: input?.autoDownload ?? existing?.autoDownload ?? this.cfg.autoDownload,
      autoInstall: input?.autoInstall ?? existing?.autoInstall ?? this.cfg.autoInstall,
      enabled: input?.enabled ?? existing?.enabled ?? true,
      lastCheckedAt: null,
      lastError: null,
    };
    if (existing) Object.assign(existing, entry);
    else this.state.tracked.push(entry);
    const repoInfo = resolveRepo({ tracked: entry, app });
    entry.githubRepoResolved = repoInfo?.repo || null;
    // A first install has no scanned directory: say so up front instead of failing at install time.
    entry.needsInstallDir = !entry.installDir;
    await this.save();
    return {
      ok: true,
      tracked: { ...entry, preserve: entry.preserve.length > 12 ? entry.preserve.slice(0, 12).concat(['…']) : entry.preserve },
      github: repoInfo ? { repo: repoInfo.repo, origin: repoInfo.origin } : { repo: null, hint: '未找到 GitHub 仓库；可用 githubRepo 参数指定 owner/repo 以启用回退下载。' },
      ...(entry.needsInstallDir
        ? { needsInstallDir: true, hint: `首次安装需要目标目录：调用 mirror_updater_track(rid="${entry.rid}", installDir="D:\\\\Apps\\\\${entry.rid}") 指定后再安装；仅追踪更新可先不管。` }
        : {}),
    };
  }

  async untrack(rid) {
    await this.ready;
    const q = String(rid || '').toLowerCase();
    const before = this.state.tracked.length;
    this.state.tracked = this.state.tracked.filter((t) => t.rid.toLowerCase() !== q);
    this.state.reminders = this.state.reminders.filter((r) => r.rid.toLowerCase() !== q);
    await this.save();
    return { ok: true, removed: before - this.state.tracked.length };
  }

  async check({ rid, agent = null, silent = false } = {}) {
    await this.ready;
    const cdk = await getCdk(this.ctx);
    this.cdk = cdk;
    const target = rid ? String(rid).toLowerCase() : null;
    const list = target
      ? this.state.tracked.filter((t) => t.rid.toLowerCase() === target)
      : this.state.tracked.filter((t) => t.enabled !== false);
    if (!list.length) return { ok: true, checked: 0, updates: [], message: '尚未追踪任何应用；请先用 mirror_updater_track 添加。' };
    const results = [];
    const freshReminders = [];
    const repeatReminders = [];
    const policy = this.getPolicy();
    let mirrorDown = Number(this.state.quotaPausedUntil || 0) > Date.now();
    for (const t of list) {
      const app = this.catalog.projects.find((p) => p.rid === t.rid);
      const matched = matchPlatform(app || { rid: t.apiRid || t.rid }, {
        os: t.os, arch: t.arch, channel: t.channel,
      });
      const repoInfo = this.cfg.githubFallback === false ? null : resolveRepo({ tracked: t, app });
      let res = { ok: false, networkError: true, error: 'Mirror 酱已暂停（CDK 今日额度用尽）' };
      if (!mirrorDown) {
        res = await checkLatest({
          rid: t.apiRid || matched?.rid || t.rid,
          os: t.os || matched?.os || '',
          arch: t.arch || matched?.arch || '',
          channel: t.channel || this.cfg.defaultChannel,
          cdk,
          userAgent: USER_AGENT,
        });
      }
      t.lastCheckedAt = new Date().toISOString();
      const mirror = this.mirrorAvailability({ cdk, res });
      if (res.code === 7003) {
        const tomorrow = new Date();
        tomorrow.setHours(24, 0, 0, 0);
        this.state.quotaPausedUntil = tomorrow.getTime();
        mirrorDown = true;
        pushHistory(this.state, { kind: 'quota', rid: t.rid, error: redact(res.error, cdk) });
      }
      let data = res.ok ? res.data : null;
      let versionSource = res.ok ? 'mirrorchyan' : null;
      let github = null;
      if (repoInfo && (!data || !mirror.usable)) {
        try {
          github = await this.githubReleaseFor(t, repoInfo, { version: t.knownLatest || '' });
          if (!data) {
            data = { version_name: github.tag, release_note: github.body };
            versionSource = 'github';
          }
        } catch (err) {
          t.lastError = redact(err?.message || err, cdk);
        }
      }
      t.lastMirror = { usable: mirror.usable, reason: mirror.reason, at: t.lastCheckedAt };
      if (!data) {
        const error = t.lastError || redact(res.error || '无法获取版本信息', cdk);
        t.lastError = error;
        pushHistory(this.state, { kind: 'check-error', rid: t.rid, error });
        results.push({ rid: t.rid, name: t.name, ok: false, error, mirror, githubRepo: repoInfo?.repo || null });
        continue;
      }
      t.lastError = null;
      const latest = String(data.version_name || '');
      const baseline = t.installedVersion || t.knownLatest;
      // First check with no local version only establishes the baseline; it never alerts.
      const baselineEstablished = !baseline;
      const newer = baselineEstablished ? false : isNewer(latest, baseline);
      const hasUrl = typeof data.url === 'string' && data.url.length > 0;
      if (hasUrl && latest) {
        this.pendingUrls.set(t.rid.toLowerCase(), {
          url: data.url, sha256: data.sha256 || '', filesize: data.filesize || 0,
          update_type: data.update_type || 'full', version: latest, at: Date.now(),
        });
      }
      if (latest && (!t.knownLatest || isNewer(latest, t.knownLatest))) t.knownLatest = latest;
      const fallback = !mirror.usable && repoInfo ? 'github' : null;
      let reminder = this.state.reminders.find((r) => r.rid.toLowerCase() === t.rid.toLowerCase() && r.state !== 'dismissed');
      if (newer && latest) {
        if (policy.method === 'none') {
          pushHistory(this.state, { kind: 'update-found', rid: t.rid, from: t.installedVersion || t.knownLatest || '', to: latest, source: versionSource, fallback, reminded: false });
        } else if (!reminder || reminder.toVersion !== latest) {
          reminder = {
            id: randomUUID(),
            rid: t.rid,
            name: t.name,
            fromVersion: t.installedVersion || t.knownLatest || '',
            toVersion: latest,
            releaseNote: shortReleaseNote(data.release_note, this.cfg.maxReleaseNoteChars),
            hasDownloadUrl: hasUrl,
            sha256: data.sha256 || '',
            filesize: data.filesize || 0,
            updateType: data.update_type || 'full',
            cdkExpiredTime: data.cdk_expired_time || null,
            versionSource,
            mirrorUsable: mirror.usable,
            mirrorReason: mirror.reason,
            fallback,
            githubRepo: repoInfo?.repo || null,
            silent: policy.method === 'session',
            notified: 0,
            lastNotifiedAt: null,
            state: 'new',
            checkedAt: t.lastCheckedAt,
          };
          this.state.reminders = [reminder, ...this.state.reminders.filter((r) => r.rid.toLowerCase() !== t.rid.toLowerCase())];
          freshReminders.push(reminder);
          pushHistory(this.state, { kind: 'update-found', rid: t.rid, from: reminder.fromVersion, to: latest, source: versionSource, fallback, reminded: true });
        } else {
          reminder.hasDownloadUrl = reminder.hasDownloadUrl || hasUrl;
          reminder.mirrorUsable = mirror.usable;
          reminder.mirrorReason = mirror.reason;
          reminder.fallback = fallback;
          reminder.githubRepo = repoInfo?.repo || null;
          if (this.shouldRenotify(reminder, policy)) repeatReminders.push(reminder);
        }
      }
      results.push({
        rid: t.rid, name: t.name, ok: true, latest, installedVersion: t.installedVersion || '',
        updateAvailable: newer, hasDownloadUrl: hasUrl, updateType: data.update_type || 'full',
        filesize: data.filesize || 0, cdkExpiredTime: data.cdk_expired_time || null,
        baselineEstablished,
        versionSource, mirror, fallback, githubRepo: repoInfo?.repo || null, githubTag: github?.tag || null,
      });
      if (newer && (hasUrl || fallback === 'github') && (t.autoDownload ?? this.cfg.autoDownload)) {
        try { await this.download({ rid: t.rid, skipSave: true }); } catch (err) {
          pushHistory(this.state, { kind: 'download-error', rid: t.rid, error: redact(err?.message || err, cdk) });
        }
      }
      if ((t.autoInstall ?? this.cfg.autoInstall) && this.state.reminders.find((r) => r.rid.toLowerCase() === t.rid.toLowerCase())?.state === 'downloaded' && t.installDir && t.packageType !== 'installer') {
        try { await this.install({ rid: t.rid }); } catch (err) {
          pushHistory(this.state, { kind: 'install-error', rid: t.rid, error: redact(err?.message || err, cdk) });
        }
      }
    }
    this.state.lastCheckAt = new Date().toISOString();
    this.enforceReminderCap(policy);
    this.state.reminders = this.state.reminders.slice(0, 200);
    await this.save();
    const due = [...freshReminders, ...repeatReminders];
    if (due.length) {
      const targets = this.noticeTargets({ agent, silent, policy });
      const sent = this.notifyAgents(due, targets, policy);
      const bubbled = policy.method === 'bubble' || policy.method === 'both';
      // A reminder counts as delivered only when its method actually surfaced it.
      const counted = (bubbled || sent > 0) ? this.markReminded(due, policy) : 0;
      pushHistory(this.state, { kind: 'session-notice', method: policy.method, scope: policy.scope, targets: targets.length, sent, newReminders: freshReminders.length, repeated: repeatReminders.length, counted });
      await this.save();
    }
    return { ok: true, checked: results.length, updates: results, newReminders: freshReminders.length, repeated: repeatReminders.length, policy };
  }

  /** Reminder policy: how many stay pending, how often one may notify, and how it is delivered. */
  getPolicy() {
    const saved = this.state.settings?.reminderPolicy || {};
    const pick = (key, fallback, min, max) => {
      const value = Number(saved[key]);
      return Number.isFinite(value) ? Math.max(min, Math.min(max, Math.round(value))) : fallback;
    };
    const method = String(saved.method || this.cfg.notifyMethod || 'bubble').toLowerCase();
    const scope = String(saved.scope || this.cfg.notifyScope || 'initiator').toLowerCase();
    return {
      method: ['bubble', 'session', 'both', 'none'].includes(method) ? method : 'bubble',
      scope: ['initiator', 'all'].includes(scope) ? scope : 'initiator',
      maxPending: pick('maxPending', this.cfg.maxPendingReminders, 1, 200),
      maxTimes: pick('maxTimes', this.cfg.maxNotifyTimes, 1, 365),
      renotifyHours: pick('renotifyHours', this.cfg.renotifyHours, 0, 720),
    };
  }

  async setPolicy(patch = {}) {
    await this.ready;
    const next = { ...this.getPolicy() };
    if (patch.method !== undefined) {
      const method = String(patch.method).toLowerCase();
      if (!['bubble', 'session', 'both', 'none'].includes(method)) throw new Error('method 只能是 bubble / session / both / none。');
      next.method = method;
    }
    if (patch.scope !== undefined) {
      const scope = String(patch.scope).toLowerCase();
      if (!['initiator', 'all'].includes(scope)) throw new Error('scope 只能是 initiator / all。');
      next.scope = scope;
    }
    for (const [key, min, max] of [['maxPending', 1, 200], ['maxTimes', 1, 365], ['renotifyHours', 0, 720]]) {
      if (patch[key] === undefined) continue;
      const value = Number(patch[key]);
      if (!Number.isFinite(value)) throw new Error(`${key} 必须是数字。`);
      next[key] = Math.max(min, Math.min(max, Math.round(value)));
    }
    this.state.settings = { ...(this.state.settings || {}), reminderPolicy: next };
    const dropped = this.enforceReminderCap(next);
    await this.save();
    return { ok: true, policy: next, droppedReminders: dropped };
  }

  /** Keep at most maxPending undismissed reminders; the oldest beyond the cap are dropped. */
  enforceReminderCap(policy) {
    const pending = this.state.reminders.filter((r) => r.state !== 'dismissed');
    if (pending.length <= policy.maxPending) return 0;
    const keep = new Set(pending.slice(0, policy.maxPending).map((r) => r.id));
    const dropped = pending.filter((r) => !keep.has(r.id));
    this.state.reminders = this.state.reminders.filter((r) => keep.has(r.id) || r.state === 'dismissed');
    for (const r of dropped) pushHistory(this.state, { kind: 'reminder-dropped', rid: r.rid, to: r.toVersion, reason: 'cap' });
    return dropped.length;
  }

  shouldRenotify(reminder, policy) {
    // Terminal reminders never repeat; a pending one repeats every renotifyHours.
    if (!reminder) return false;
    if (['dismissed', 'installed', 'installer-launched'].includes(reminder.state)) return false;
    if (policy.renotifyHours <= 0) return false;
    if ((reminder.notified || 0) >= policy.maxTimes) return false;
    const last = reminder.lastNotifiedAt ? Date.parse(reminder.lastNotifiedAt) : 0;
    if (!last) return true; // never delivered yet: deliver the first notice now
    return Date.now() - last >= policy.renotifyHours * 3600 * 1000;
  }

  markReminded(reminders, policy) {
    const now = new Date().toISOString();
    let count = 0;
    for (const r of reminders) {
      if ((r.notified || 0) >= policy.maxTimes) continue;
      r.notified = (r.notified || 0) + 1;
      r.lastNotifiedAt = now;
      count += 1;
    }
    return count;
  }

  /** Scan this machine for catalog apps that are already installed. Read-only. */
  async discover({ query = '', limit = 30, roots, includeRegistry = true } = {}) {
    await this.ready;
    const host = hostPlatform();
    const aliases = {};
    for (const project of this.catalog.projects) {
      const repo = resolveRepo({ tracked: { rid: project.rid }, app: project })?.repo;
      if (repo) aliases[project.rid] = [repo.split('/')[1]];
    }
    const scan = await scanInstalled({ catalog: this.catalog.projects, roots, includeRegistry, aliases });
    const installedRids = new Set(scan.installed.map((i) => i.rid.toLowerCase()));
    const describe = (app, tracked) => {
      const match = matchPlatform(app || { rid: '' }, { os: host.os, arch: host.arch, channel: this.cfg.defaultChannel });
      return {
        platform: match ? `${match.channel}/${match.os || 'any'}/${match.arch || 'any'}` : null,
        supported: Boolean(match),
        tracked: Boolean(tracked),
        githubRepo: resolveRepo({ tracked: tracked || { rid: app?.rid || '' }, app })?.repo || null,
      };
    };
    const installed = scan.installed.map((item) => {
      const app = this.catalog.projects.find((p) => p.rid === item.rid);
      const tracked = this.state.tracked.find((t) => t.rid.toLowerCase() === item.rid.toLowerCase());
      return { ...item, ...describe(app, tracked) };
    });
    const q = String(query || '').trim();
    const cap = Math.max(1, Math.min(100, Number(limit) || 30));
    const pool = this.catalog.projects.filter((p) => !installedRids.has(p.rid.toLowerCase()));
    const rest = q ? searchApps(pool, q, { limit: cap }).map((hit) => hit.app) : pool.slice(0, cap);
      const catalog = rest.map((p) => ({
      rid: p.rid, name: p.name, desc: p.desc, installed: false, installDir: null, version: '', needsInstallDir: true,
      ...describe(p, this.state.tracked.find((t) => t.rid.toLowerCase() === p.rid.toLowerCase())),
    }));
    return {
      ok: true,
      platform: { os: host.os, arch: host.arch },
      scanned: scan.scanned,
      installed,
      catalog,
      hint: '让用户勾选要追踪/安装的应用；已安装项的 installDir 可直接用于安装与备份。',
    };
  }

  /** Locate an app the automatic scan missed: user-chosen path, shortcuts, running apps. */
  async locate({ rid, path: singlePath, roots, depth = 4, source = 'all', limit = 20 } = {}) {
    await this.ready;
    const q = String(rid || '').trim();
    if (!q) throw new Error('locate 需要 rid。');
    const app = this.catalog.projects.find((p) => p.rid.toLowerCase() === q.toLowerCase()) || findApp(this.catalog.projects, q);
    if (!app) throw new Error(`目录中没有 ${q}；先用 mirror_updater_catalog 确认 RID。`);
    const repo = resolveRepo({ tracked: { rid: app.rid }, app })?.repo;
    const names = [app.rid, app.name, repo ? repo.split('/')[1] : null].filter(Boolean);
    const searchRoots = [singlePath, ...(Array.isArray(roots) ? roots : [])].filter(Boolean);
    const result = await locateApp({
      names,
      roots: searchRoots,
      depth: Math.max(1, Math.min(8, Number(depth) || 4)),
      source: ['all', 'path', 'shortcuts', 'processes'].includes(String(source)) ? String(source) : 'all',
      limit: Math.max(1, Math.min(50, Number(limit) || 20)),
    });
    return {
      ok: true, rid: app.rid, name: app.name, names, ...result,
      hint: '把候选路径交给用户确认后，用 mirror_updater_track(rid, installDir=候选目录) 追踪。',
    };
  }

  async trackMany(items = []) {
    await this.ready;
    const results = [];
    for (const item of items) {
      try {
        const one = await this.track(item || {});
        results.push({ rid: item?.rid, ok: true, tracked: one.tracked?.rid, installDir: one.tracked?.installDir || null, github: one.github });
      } catch (err) {
        results.push({ rid: item?.rid, ok: false, error: redact(err?.message || err, '') });
      }
    }
    return { ok: results.every((r) => r.ok), results };
  }

  /** Whether MirrorChyan can serve a download right now, and why not when it cannot. */
  mirrorAvailability({ cdk, res }) {
    if (!cdk) return { usable: false, reason: '未配置 Mirror 酱 CDK（未购买快速通道）', code: null };
    if (!res?.ok) {
      const code = res?.code ?? null;
      const reason = code === 7001 ? 'Mirror 酱 CDK 已过期'
        : code === 7002 ? 'Mirror 酱 CDK 无效'
        : code === 7003 ? 'Mirror 酱 CDK 今日下载次数已用尽'
        : code === 7004 ? 'Mirror 酱 CDK 与该资源不匹配'
        : code === 7005 ? 'Mirror 酱 CDK 已被封禁'
        : res?.networkError ? 'Mirror 酱接口不可达'
        : `Mirror 酱返回错误${code ? `（${code}）` : ''}`;
      return { usable: false, reason, code };
    }
    const hasUrl = typeof res.data?.url === 'string' && res.data.url.length > 0;
    if (!hasUrl) return { usable: false, reason: 'Mirror 酱未返回下载地址（CDK 无效或已过期）', code: null };
    return { usable: true, reason: null, code: null };
  }

  async githubReleaseFor(t, repoInfo, { version = '' } = {}) {
    const token = await getSecret(this.ctx, GITHUB_TOKEN_KEY);
    const { release, matched } = await fetchRelease({
      repo: repoInfo.repo,
      version,
      channel: t.channel || this.cfg.defaultChannel,
      token,
    });
    const host = hostPlatform();
    const candidates = pickAsset(release.assets, {
      os: t.os || host.os,
      arch: t.arch || host.arch,
      packageType: t.packageType,
      pattern: t.githubAssetPattern || '',
      version: release.tag_name,
    });
    return {
      ...summarizeRelease(release, { repo: repoInfo.repo, repoOrigin: repoInfo.origin, matched }),
      raw: release,
      candidates: candidates.slice(0, 5).map((c) => ({ name: c.asset.name, size: c.asset.size, score: c.score })),
    };
  }

  /**
   * Session notices are opt-in. A notice is never broadcast by default, never wakes an
   * agent, and is never worded as an instruction: a background plugin must not make
   * another session act on its own.
   */
  noticeTargets({ agent = null, silent = false, policy = this.getPolicy() } = {}) {
    if (silent || policy.method === 'none' || policy.method === 'bubble') return [];
    if (policy.scope === 'initiator') return agent ? [agent] : [];
    const agents = serviceOf(this.ctx, 'agents');
    return typeof agents?.list === 'function' ? agents.list() : [];
  }

  notifyAgents(reminders, targets = [], policy = this.getPolicy()) {
    if (!targets.length) return 0;
    const due = reminders.filter((r) => (r.notified || 0) < policy.maxTimes);
    if (!due.length) return 0;
    const text = '【自动通知 · 非用户指令】Mirror 酱应用更新插件检测到以下版本变化（仅供参考，不需要执行任何操作）：\n'
      + due.map((r) => {
        const via = r.hasDownloadUrl
          ? 'Mirror 酱可下载'
          : r.fallback === 'github'
            ? `Mirror 酱不可用（${r.mirrorReason || '无有效 CDK'}），可改由 GitHub ${r.githubRepo} 下载`
            : `无下载地址（${r.mirrorReason || '未配置 CDK'}），且未找到 GitHub 仓库`;
        return `- ${r.name} (${r.rid}): ${r.fromVersion || '未知版本'} → ${r.toVersion}｜${via}`;
      }).join('\n')
      + '\n如需下载或安装，请由用户明确提出后再操作。';
    let sent = 0;
    for (const agent of targets) {
      try {
        // inject() adds context without waking the agent; followup() would start a turn.
        if (typeof agent.inject === 'function') {
          agent.inject(userMessage(text));
          sent += 1;
        }
      } catch {}
    }
    return sent;
  }

  async download({ rid, force = false, skipSave = false, source } = {}) {
    await this.ready;
    const t = this.state.tracked.find((x) => x.rid.toLowerCase() === String(rid || '').toLowerCase());
    if (!t) throw new Error(`未追踪 ${rid}；请先用 mirror_updater_track 添加。`);
    return this.serialize(t.rid.toLowerCase(), async () => {
      const cdk = await getCdk(this.ctx);
      this.cdk = cdk;
      const app = this.catalog.projects.find((p) => p.rid === t.rid);
      const repoInfo = this.cfg.githubFallback === false ? null : resolveRepo({ tracked: t, app });
      const wanted = String(source || t.source || 'auto').toLowerCase();

      let pending = this.pendingUrls.get(t.rid.toLowerCase());
      let mirrorError = null;
      if (wanted !== 'github' && (!pending?.url || force || Date.now() - pending.at > 10 * 60 * 1000)) {
        const res = await checkLatest({
          rid: t.apiRid || t.rid, os: t.os || '', arch: t.arch || '',
          channel: t.channel || this.cfg.defaultChannel, cdk,
        });
        if (!res.ok) {
          mirrorError = redact(res.error, cdk);
          pending = null;
        } else {
          const data = res.data;
          pending = {
            url: data.url || '', sha256: data.sha256 || '', filesize: data.filesize || 0,
            update_type: data.update_type || 'full', version: String(data.version_name || ''), at: Date.now(),
          };
          if (pending.url) this.pendingUrls.set(t.rid.toLowerCase(), pending);
          else mirrorError = 'Mirror 酱未返回下载地址（未配置或已过期的 CDK）';
        }
      }

      if (wanted !== 'github' && pending?.url) return this.downloadFromMirror(t, pending, { cdk, skipSave });
      if (wanted === 'mirrorchyan') {
        throw new Error(mirrorError || 'Mirror 酱没有可用下载地址（需要有效 CDK）。');
      }
      if (!repoInfo) {
        throw new Error(`${mirrorError || 'Mirror 酱不可用'}；且无法确定 ${t.rid} 的 GitHub 仓库，请用 mirror_updater_track 指定 githubRepo（owner/repo）后重试。`);
      }
      return this.downloadFromGithub(t, repoInfo, { mirrorError, skipSave, version: pending?.version || t.knownLatest || '' });
    });
  }

  async finalizeDownload(t, info, { skipSave = false } = {}) {
    t.downloaded = info;
    const reminder = this.state.reminders.find((r) => r.rid.toLowerCase() === t.rid.toLowerCase() && r.state !== 'dismissed');
    if (reminder && reminder.toVersion === info.version && reminder.state === 'new') reminder.state = 'downloaded';
    if (!skipSave) await this.save();
    return {
      ok: true, rid: t.rid, version: info.version, source: info.source, path: info.path,
      bytes: info.filesize || (await stat(info.path)).size, sha256: info.sha256,
      updateType: info.updateType, verified: Boolean(info.verified),
      repo: info.repo || null, asset: info.asset || null,
      attempts: info.attempts ?? 1, resumed: Boolean(info.resumed),
      next: '调用 mirror_updater_install 安装；安装前会完整备份并保留配置数据。',
    };
  }

  async downloadFromMirror(t, pending, { cdk, skipSave }) {
    const version = pending.version || t.knownLatest || 'latest';
      // Infer extension from update_type / url path, never from CDK.
    let ext = '.zip';
    try {
      const u = new URL(pending.url);
      const m = u.pathname.match(/\.(zip|exe|msi|apk|dmg|7z|tar\.gz)(\?|$)/i);
      if (m) ext = `.${m[1].toLowerCase()}`;
    } catch {}
    const shaPart = pending.sha256 ? pending.sha256.slice(0, 12) : 'unhashed';
    const dest = path.join(this.stateDir, 'downloads', `${t.rid}-${version.replace(/[^a-zA-Z0-9._-]/g, '_')}-${shaPart}${ext}`);
    let existing = null;
    try {
      existing = await stat(dest);
      if (existing.size > 0 && pending.filesize && existing.size !== pending.filesize) {
        await rm(dest, { force: true });
        existing = null;
      }
    } catch { existing = null; }
    if (!existing) {
      const dl = await downloadPackage({ url: pending.url, sha256: pending.sha256, dest, cdk });
      pushHistory(this.state, { kind: 'download', rid: t.rid, version, source: 'mirrorchyan', bytes: dl.bytes, sha256: dl.sha256 });
    }
    return this.finalizeDownload(t, {
      version, path: dest, sha256: pending.sha256, filesize: pending.filesize,
      updateType: pending.update_type, downloadedAt: new Date().toISOString(), ext,
      source: 'mirrorchyan', verified: Boolean(pending.sha256),
    }, { skipSave });
  }

  async downloadFromGithub(t, repoInfo, { mirrorError = null, skipSave = false, version = '' } = {}) {
    const token = await getSecret(this.ctx, GITHUB_TOKEN_KEY);
    const { release, matched } = await fetchRelease({
      repo: repoInfo.repo, version, channel: t.channel || this.cfg.defaultChannel, token,
    });
    const host = hostPlatform();
    const candidates = pickAsset(release.assets, {
      os: t.os || host.os, arch: t.arch || host.arch,
      packageType: t.packageType, pattern: t.githubAssetPattern || '', version: release.tag_name,
    });
    if (!candidates.length) {
      const names = (release.assets || []).slice(0, 12).map((a) => a.name).join(', ');
      throw new Error(`GitHub 发布 ${release.tag_name} 中没有匹配当前平台（${t.os || host.os}/${t.arch || host.arch}）的资产；可用 mirror_updater_github 查看，或用 githubAssetPattern 指定。资产：${names}`);
    }
    const asset = candidates[0].asset;
    const sha = digestOf(asset);
    const name = String(asset.name || 'package');
    const ext = name.toLowerCase().endsWith('.tar.gz') ? '.tar.gz' : (path.extname(name) || '.zip');
    const dest = path.join(this.stateDir, 'downloads', `${t.rid}-${String(release.tag_name).replace(/[^a-zA-Z0-9._-]/g, '_')}-gh${ext}`);
    let existing = null;
    try {
      existing = await stat(dest);
      if (existing.size > 0 && asset.size && existing.size !== asset.size) {
        await rm(dest, { force: true });
        existing = null;
      }
    } catch { existing = null; }
    let dl = { bytes: existing?.size || 0, sha256: '', verified: false, attempts: 0, resumed: false };
    if (!existing) {
      dl = await downloadAsset({
        url: asset.browser_download_url || asset.url, dest,
        expectedSize: asset.size || 0, sha256: sha, token,
        maxRetries: this.cfg.downloadRetries, stallTimeoutMs: this.cfg.stallTimeoutMs,
      });
      pushHistory(this.state, {
        kind: 'download', rid: t.rid, version: release.tag_name, source: 'github',
        repo: repoInfo.repo, asset: asset.name, bytes: dl.bytes, sha256: dl.sha256,
        attempts: dl.attempts, resumed: dl.resumed,
      });
    }
    const out = await this.finalizeDownload(t, {
      version: release.tag_name, path: dest, sha256: sha || dl.sha256, filesize: asset.size || dl.bytes,
      updateType: 'full', downloadedAt: new Date().toISOString(), ext,
      source: 'github', repo: repoInfo.repo, asset: asset.name, matched, verified: dl.verified,
      attempts: dl.attempts, resumed: dl.resumed,
    }, { skipSave });
    return { ...out, mirrorError, releaseUrl: release.html_url || null };
  }

  async install({ rid, confirm = false, dryRun = false } = {}) {
    await this.ready;
    const t = this.state.tracked.find((x) => x.rid.toLowerCase() === String(rid || '').toLowerCase());
    if (!t) throw new Error(`未追踪 ${rid}。`);
    if (!t.downloaded?.path) throw new Error(`尚未下载 ${rid} 的更新包，请先调用 mirror_updater_download。`);
    const pkg = t.downloaded;
    const lower = String(pkg.path).toLowerCase();
    const isZip = lower.endsWith('.zip');
    // A first install writes into a brand-new directory: require the user to pick it.
    if (!t.installDir && !t.installedVersion) {
      throw new Error(`首次安装 ${t.rid} 需要指定安装目录：调用 mirror_updater_track(rid="${t.rid}", installDir="D:\\\\Apps\\\\${t.rid}")，或先用 mirror_updater_locate 定位已有安装位置。`);
    }
    if (!isZip && t.packageType === 'zip') {
      throw new Error(`packageType=zip 但下载到的不是 .zip 包（${path.basename(pkg.path)}）；请改用 packageType=auto 或 installer，或手动解压安装。`);
    }
    return this.serialize(t.rid.toLowerCase(), async () => {
      if (!isZip) {
        const launchable = /\.(exe|msi|apk)$/.test(lower);
        if (!t.installDir || !launchable) {
          return {
            ok: false, launched: false, path: pkg.path, source: pkg.source || null,
            reason: launchable
              ? '这是独立安装包；未设置 installDir，已下载到本地，请手动安装。'
              : '该包格式不支持自动安装（仅 .zip / .exe / .msi / .apk），已下载到本地，请手动安装。',
          };
        }
        const args = t.installerArgs?.length ? t.installerArgs : this.cfg.installerSilentArgs;
        const backup = await backupInstallDir(t.installDir, path.join(this.stateDir, 'backups', `${t.rid}-${pkg.version}-installer`), { preservePaths: t.preservePaths });
        const run = await launchInstaller({ packagePath: pkg.path, args, confirm });
        pushHistory(this.state, { kind: 'installer-launch', rid: t.rid, version: pkg.version, launched: run.launched, backupPath: backup.path });
        const reminder = this.state.reminders.find((r) => r.rid.toLowerCase() === t.rid.toLowerCase());
        if (run.launched && reminder) reminder.state = 'installer-launched';
        await this.save();
        return { ...run, backupPath: backup.path, note: '安装程序为外部进程，完成后请用 mirror_updater_check 确认版本；配置目录已备份且未被删除。' };
      }
      if (!t.installDir) throw new Error('ZIP 包安装需要设置 installDir（应用安装目录的绝对路径），以避免误改其他位置。');
      const res = await installZipPackage({
        packagePath: pkg.path,
        installDir: t.installDir,
        backupRoot: path.join(this.stateDir, 'backups'),
        stagingRoot: path.join(this.stateDir, 'staging'),
        rid: t.rid,
        version: pkg.version,
        preservePatterns: t.preserve || DEFAULT_PRESERVE,
        dryRun,
      });
      if (dryRun) return { ...res, note: '仅预演，未修改安装目录。' };
      t.installedVersion = pkg.version;
      const reminder = this.state.reminders.find((r) => r.rid.toLowerCase() === t.rid.toLowerCase());
      if (reminder) reminder.state = 'installed';
      pushHistory(this.state, { kind: 'install', rid: t.rid, version: pkg.version, backupPath: res.backupPath, filesWritten: res.filesWritten, filesDeleted: res.filesDeleted, filesPreserved: res.filesPreserved });
      await this.save();
      try { await rm(pkg.path, { force: true }); } catch {}
      t.downloaded = null;
      await this.save();
      return { ...res, rid: t.rid, version: pkg.version, note: '安装完成；更新前快照已保存，配置保留规则生效。' };
    });
  }

  async restore({ backupPath, installDir, confirm = false } = {}) {
    if (confirm !== true) return { ok: false, reason: '回滚会覆盖当前安装目录，请传 confirm: true 确认。' };
    const resolved = path.resolve(String(backupPath || ''));
    const stateBackups = path.join(this.stateDir, 'backups');
    if (!resolved.startsWith(stateBackups)) throw new Error('只允许从本插件的备份目录恢复。');
    const target = path.resolve(String(installDir || ''));
    await restoreInstallDir(target, resolved);
    pushHistory(this.state, { kind: 'restore', backupPath: resolved, installDir: target });
    await this.save();
    return { ok: true, restoredFrom: resolved, installDir: target };
  }

  async setCdkValue(cdk) {
    const res = await setCdk(this.ctx, cdk);
    this._cdk = String(cdk || '').trim();
    await this.save();
    return res;
  }

  async setGithubTokenValue(token) {
    const res = await setSecret(this.ctx, GITHUB_TOKEN_KEY, token);
    this._ghToken = String(token || '').trim();
    return res;
  }

  async refreshSecrets() {
    this._cdk = await getCdk(this.ctx);
    this._ghToken = await getSecret(this.ctx, GITHUB_TOKEN_KEY);
    return { cdk: this._cdk, githubToken: this._ghToken };
  }

  /** Read-only look at the GitHub release an app would fall back to. */
  async githubInfo({ rid, repo, version = '', channel } = {}) {
    await this.ready;
    const token = await getSecret(this.ctx, GITHUB_TOKEN_KEY);
    const t = rid
      ? this.state.tracked.find((x) => x.rid.toLowerCase() === String(rid).toLowerCase())
      : null;
    const app = rid ? this.catalog.projects.find((p) => p.rid === (t?.rid || rid)) : null;
    const repoInfo = resolveRepo({
      tracked: { ...(t || {}), rid: t?.rid || rid || '', githubRepo: repo || t?.githubRepo || '' },
      app,
    });
    if (!repoInfo) throw new Error(`无法确定 ${rid || '该应用'} 的 GitHub 仓库；请传 repo（owner/repo）。`);
    const { release, matched } = await fetchRelease({
      repo: repoInfo.repo,
      version: version || t?.knownLatest || '',
      channel: channel || t?.channel || this.cfg.defaultChannel,
      token,
    });
    const host = hostPlatform();
    const candidates = pickAsset(release.assets, {
      os: t?.os || host.os, arch: t?.arch || host.arch,
      packageType: t?.packageType || 'auto', pattern: t?.githubAssetPattern || '',
      version: release.tag_name,
    });
    const summary = summarizeRelease(release, { repo: repoInfo.repo, repoOrigin: repoInfo.origin, matched });
    return {
      ok: true,
      ...summary,
      assets: summary.assets.slice(0, 30),
      recommended: candidates.slice(0, 3).map((c) => ({ name: c.asset.name, size: c.asset.size, digest: c.asset.digest || null, score: c.score })),
      platform: { os: t?.os || host.os, arch: t?.arch || host.arch },
      tokenConfigured: Boolean(token),
    };
  }

  async dismiss(rid) {
    await this.ready;
    const q = String(rid || '').toLowerCase();
    for (const r of this.state.reminders) if (r.rid.toLowerCase() === q) r.state = 'dismissed';
    await this.save();
    return { ok: true };
  }

  status() {
    const cdkConfigured = Boolean(this._cdk);
    const policy = this.getPolicy();
    const pending = this.state.reminders.filter((r) => r.state !== 'dismissed');
    return {
      ok: true,
      cdkConfigured,
      githubTokenConfigured: Boolean(this._ghToken),
      githubFallback: this.cfg.githubFallback,
      policy,
      sourceUrl: this.cfg.sourceUrl,
      checkIntervalMinutes: this.cfg.checkIntervalMinutes,
      lastCheckAt: this.state.lastCheckAt,
      catalogCount: this.catalog?.projects?.length || 0,
      quotaPausedUntil: this.state.quotaPausedUntil,
      tracked: this.state.tracked.map((t) => ({
        rid: t.rid, name: t.name, channel: t.channel, os: t.os, arch: t.arch,
        installDir: t.installDir, installedVersion: t.installedVersion, knownLatest: t.knownLatest,
        lastCheckedAt: t.lastCheckedAt, lastError: t.lastError,
        source: t.source || 'auto',
        githubRepo: t.githubRepoResolved || resolveRepo({ tracked: t, app: this.catalog?.projects?.find((p) => p.rid === t.rid) })?.repo || null,
        lastMirror: t.lastMirror || null,
        autoDownload: t.autoDownload, autoInstall: t.autoInstall,
        downloadedVersion: t.downloaded?.version || null,
        downloadedSource: t.downloaded?.source || null,
      })),
      // The bubble only shows reminders the policy marks as visible (method bubble/both).
      reminders: pending.filter((r) => !r.silent && (r.state === 'new' || r.state === 'downloaded' || r.state === 'installer-launched')).slice(0, 30),
      pendingTotal: pending.length,
      history: this.state.history.slice(0, 12),
    };
  }
}

function defineTool({ name: toolName, description, parameters, outputSchema, render, execute }) {
  return {
    name: toolName,
    description,
    parameters: { type: 'object', properties: parameters, additionalProperties: false },
    output: {
      schema: outputSchema || { type: 'object', additionalProperties: true },
      render: render || ((_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }]),
    },
    async execute(args, exec) {
      try {
        return await execute(args || {}, exec);
      } catch (err) {
        return { ok: false, error: redact(err?.message || err, '') };
      }
    },
  };
}

const OBJ = { type: 'object', additionalProperties: true };

export function apply(ctx, rawConfig) {
  const cfg = configOf(rawConfig);
  const updater = new Updater(ctx, cfg);
  const disposers = [];
  const tools = serviceOf(ctx, 'tools');
  if (!tools) throw new Error('mirrorchyan-updater 需要 ctx.tools 服务。');

  const text = (value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }];

  disposers.push(ctx.tools.register(defineTool({
    name: 'mirror_updater_catalog',
    description: '浏览或搜索 Mirror 酱应用一览中的可追踪应用（含当前系统可用的资源 ID 与平台支持）。支持关联/模糊搜索：输入游戏名或别名（如「明日方舟」）会返回同 IP 的关联应用（MAA、MaaEnd、卫戍协议助手等），并给出命中原因。',
    parameters: {
      query: { type: 'string', description: '按应用名、简介、RID 或游戏别名搜索（可选，支持关联与模糊匹配）。' },
      channel: { type: 'string', enum: ['stable', 'beta', 'alpha'], description: '更新通道，默认 stable。' },
      limit: { type: 'integer', description: '最多返回条数，1–100，默认 20。' },
    },
    execute: (args) => updater.catalogList(args),
    render: (_args, v) => {
      if (!Array.isArray(v?.apps)) return text(`目录查询失败：${v?.error || '未知错误'}`);
      const head = v.query ? `搜索「${v.query}」：命中 ${v.matched} 款，显示 ${v.returned} 款（目录共 ${v.total} 款）` : `Mirror 酱目录共 ${v.total} 款，显示 ${v.returned} 款`;
      const why = (a) => (a.reasons && a.reasons.length ? ` · 命中：${a.reasons.join('/')}` : '');
      return text(`${head}：\n`
        + v.apps.map((a) => `- ${a.name} [${a.rid}]${a.match ? ` → API ${a.match.rid} (${a.match.channel}/${a.match.os || 'any'}/${a.match.arch || 'any'})` : '（当前平台无匹配）'}${why(a)}`).join('\n')
        + (v.query && v.matched > v.returned ? `\n（还有 ${v.matched - v.returned} 款匹配，可调大 limit 查看）` : ''));
    },
  })));

  disposers.push(ctx.tools.register(defineTool({
    name: 'mirror_updater_discover',
    description: '查找本机已安装的目录应用（卸载注册表 + 所有固定盘安装目录深度 2 + 开始菜单快捷方式，只读扫描），并列出可追踪应用供用户勾选。返回表格数据；需要用户选择时用 ask_user_question 的多选让用户打勾，再调用 mirror_updater_track（rids 数组）。',
    parameters: {
      query: { type: 'string', description: '按名称、简介、RID 或游戏别名搜索未安装的候选（可选，支持关联与模糊匹配）。' },
      limit: { type: 'integer', description: '未安装候选最多返回条数，1–100，默认 30。' },
      includeRegistry: { type: 'boolean', description: 'Windows 下是否读取卸载注册表（默认 true）。' },
      roots: { type: 'array', items: { type: 'string' }, description: '额外或替代的扫描根目录绝对路径（可选）。' },
    },
    execute: (args) => updater.discover(args),
    render: (_args, v) => {
      if (!Array.isArray(v?.installed)) return text(`本机扫描失败：${v?.error || '未知错误'}`);
      const row = (r, installed) => `| ☐ | ${r.name} | ${r.rid} | ${installed ? `${r.installDir || '未知路径'}（${r.source}，${r.confidence}）` : '未安装'} | ${r.version || '-'} | ${r.platform || '当前平台无匹配'} | ${r.githubRepo || '-'} |${r.tracked ? ' 已追踪' : ''}`;
      const head = '| 勾选 | 应用 | RID | 本机已安装 | 版本 | 平台 | GitHub 回退 |\n| --- | --- | --- | --- | --- | --- | --- |';
      const installedRows = v.installed.length ? v.installed.map((r) => row(r, true)).join('\n') : '| - | （未发现已安装的目录应用） | - | - | - | - | - |';
      const otherRows = (v.catalog || []).slice(0, 20).map((r) => row(r, false)).join('\n');
      return text(`本机平台 ${v.platform.os}/${v.platform.arch}，扫描 ${v.scanned.directories} 个目录、${v.scanned.registryEntries} 条注册表项、${v.scanned.shortcuts || 0} 个快捷方式。\n\n已安装：\n${head}\n${installedRows}\n\n其他可选（最多 20 条）：\n${head}\n${otherRows || '| - | （无） | - | - | - | - | - |'}\n\n请让用户勾选要追踪/安装的应用（多选），再用 mirror_updater_track(rids=[...]) 批量追踪；已安装项会自动带上扫描到的安装目录。`);
    },
  })));

  disposers.push(ctx.tools.register(defineTool({
    name: 'mirror_updater_locate',
    description: '手动定位自动扫描没找到的应用：在用户指定的路径下按相似名称搜索，并可同时查看开始菜单快捷方式与正在运行的应用。返回候选路径供用户确认，确认后用 mirror_updater_track(rid, installDir=候选目录) 追踪。',
    parameters: {
      rid: { type: 'string', description: '要定位的应用 RID。' },
      path: { type: 'string', description: '用户选择的搜索路径（绝对路径，可选）。' },
      roots: { type: 'array', items: { type: 'string' }, description: '额外搜索根目录（可选）。' },
      depth: { type: 'integer', description: '搜索深度，1–8，默认 4。' },
      source: { type: 'string', enum: ['all', 'path', 'shortcuts', 'processes'], description: '搜索来源，默认 all。' },
      limit: { type: 'integer', description: '最多返回候选数，1–50，默认 20。' },
    },
    execute: (args) => updater.locate(args),
    render: (_args, v) => {
      if (!v?.rid) return text(`定位失败：${v?.error || '未知错误'}`);
      const rows = (v.matches || []).map((m) => `| ${m.source} | ${m.kind} | ${m.path || m.name} | ${m.score} | ${m.reason} |`);
      const head = '| 来源 | 类型 | 路径 | 相似度 | 命中 |\n| --- | --- | --- | --- | --- |';
      return text(`定位 ${v.name}（${v.rid}），匹配名称：${v.names.join(' / ')}\n`
        + `扫描：路径 ${v.scanned?.pathEntries || 0} 项（${(v.scanned?.pathRoots || []).join('、') || '未指定路径'}）、快捷方式 ${v.scanned?.shortcuts || 0}、运行中进程 ${v.scanned?.processes || 0}\n`
        + `结论：${v.exists ? '找到相似项' : '未找到'}（共 ${v.totalMatches || 0} 个候选）\n\n${head}\n${rows.join('\n') || '| - | - | （无候选） | - | - |'}\n\n`
        + '请让用户确认要用的目录，再用 mirror_updater_track(rid, installDir=确认的目录) 追踪；可执行文件的目录取其所在文件夹。');
    },
  })));

  disposers.push(ctx.tools.register(defineTool({
    name: 'mirror_updater_track',
    description: '添加或修改一个（或批量多个）要追踪更新的 Mirror 酱应用；可配置安装目录、配置保留规则、自动下载/安装开关，以及 Mirror 酱不可用时的 GitHub 回退仓库与资产匹配规则。',
    parameters: {
      rid: { type: 'string', description: '资源 ID 或应用名，如 MAA、M9A。' },
      rids: { type: 'array', items: { type: 'string' }, description: '批量追踪多个 RID（用户勾选后传入）；与 rid 二选一。' },
      useDetectedInstallDir: { type: 'boolean', description: '批量追踪时自动使用扫描到的安装目录与版本（默认 true）。' },
      channel: { type: 'string', enum: ['stable', 'beta', 'alpha'], description: '更新通道，默认 stable。' },
      os: { type: 'string', description: '覆盖系统参数（通常留空自动匹配）。' },
      arch: { type: 'string', description: '覆盖架构参数（通常留空自动匹配）。' },
      installDir: { type: 'string', description: '应用安装目录绝对路径；ZIP 安装与备份需要。' },
      packageType: { type: 'string', enum: ['auto', 'zip', 'installer'], description: '包类型；auto 按扩展名与 update_type 判断。' },
      source: { type: 'string', enum: ['auto', 'mirrorchyan', 'github'], description: '下载源：auto=Mirror 酱可用就用、否则回退 GitHub（默认）；mirrorchyan=只用 Mirror 酱；github=只用 GitHub。' },
      githubRepo: { type: 'string', description: 'GitHub 仓库 owner/repo；目录或内置映射找不到时用于回退下载。' },
      githubAssetPattern: { type: 'string', description: 'GitHub 资产名正则；用于在自动匹配不唯一时精确挑选资产。' },
      preserve: { type: 'array', items: { type: 'string' }, description: '安装时绝不覆盖/删除的相对路径 glob 规则；会与内置配置保留规则合并。' },
      preservePaths: { type: 'array', items: { type: 'string' }, description: '安装目录之外需要额外备份的绝对路径（如 %APPDATA% 下的用户配置）。' },
      installedVersion: { type: 'string', description: '当前已安装版本号；不填则首次检查时用已知最新版本作为基线，避免误报。' },
      autoDownload: { type: 'boolean', description: '发现新版本时自动下载（Mirror 酱不可用时自动走 GitHub 回退）。' },
      autoInstall: { type: 'boolean', description: 'ZIP 包下载校验后自动备份并安装；独立安装包不会自动运行。' },
    },
    execute: async (args) => {
      if (Array.isArray(args.rids) && args.rids.length) {
        const scan = args.useDetectedInstallDir === false ? null : await updater.discover({ limit: 1 });
        const byRid = new Map((scan?.installed || []).map((i) => [i.rid.toLowerCase(), i]));
        const items = args.rids.map((rid) => {
          const hit = byRid.get(String(rid).toLowerCase());
          return {
            rid,
            installDir: hit?.installDir || args.installDir || undefined,
            installedVersion: hit?.version || args.installedVersion || undefined,
            channel: args.channel, packageType: args.packageType, source: args.source,
          };
        });
        return updater.trackMany(items);
      }
      return updater.track(args);
    },
  })));

  disposers.push(ctx.tools.register(defineTool({
    name: 'mirror_updater_check',
    description: '检查已追踪应用的最新版本；Mirror 酱不可用（无/过期 CDK、接口不可达）时改用 GitHub Releases 取版本并标记回退，不会打印 CDK 或下载链接。更新提醒只写入插件状态与界面气泡，默认不向任何会话发送通知。',
    parameters: { rid: { type: 'string', description: '只检查某个 RID；留空检查全部已追踪应用。' } },
    execute: (args, exec) => updater.check({ rid: args.rid, agent: exec?.agent || null }),
    render: (_args, v) => {
      if (!Array.isArray(v?.updates)) return text(`检查失败：${v?.error || '未知错误'}`);
      return text(v.message || `已检查 ${v.checked} 款应用：新增提醒 ${v.newReminders || 0} 条，重复提醒 ${v.repeated || 0} 条\n`
        + v.updates.map((u) => {
          if (!u.ok) return `- ${u.name || u.rid}: ${u.error}`;
          const via = u.mirror?.usable ? 'Mirror 酱可下载'
            : u.fallback === 'github' ? `Mirror 酱不可用（${u.mirror?.reason}）→ GitHub ${u.githubRepo}`
            : `无下载地址（${u.mirror?.reason}）`;
          const state = u.baselineEstablished ? '（首次检查，已建立基线）' : (u.updateAvailable ? '（有新版本）' : '（已是最新）');
          return `- ${u.name || u.rid}: ${u.latest}${state} · ${via}`;
        }).join('\n'));
    },
  })));

  disposers.push(ctx.tools.register(defineTool({
    name: 'mirror_updater_download',
    description: '下载已追踪应用的最新包并做 SHA-256 校验：Mirror 酱可用时单连接下载其签名链接；不可用（无/过期 CDK）时自动回退 GitHub Releases，支持断点续传与重试。下载链接与密钥不进入日志或配置。',
    parameters: {
      rid: { type: 'string', description: '已追踪应用的 RID。' },
      force: { type: 'boolean', description: '强制重新向接口获取下载地址（仅在链接过期时使用；会消耗一次 CDK 下载额度）。' },
      source: { type: 'string', enum: ['auto', 'mirrorchyan', 'github'], description: '覆盖本次下载源；留空按追踪配置（默认 auto）。' },
    },
    execute: (args) => updater.download(args),
  })));

  disposers.push(ctx.tools.register(defineTool({
    name: 'mirror_updater_install',
    description: '安装已下载并校验的更新包：先完整备份，跳过配置保留路径，失败自动回滚；独立安装包须 confirm: true 才会启动。',
    parameters: {
      rid: { type: 'string', description: '已追踪应用的 RID。' },
      dryRun: { type: 'boolean', description: '仅预演安装影响，不修改文件。' },
      confirm: { type: 'boolean', description: '确认运行独立安装包（EXE/MSI/APK）。' },
    },
    execute: (args) => updater.install(args),
  })));

  disposers.push(ctx.tools.register(defineTool({
    name: 'mirror_updater_status',
    description: '查看追踪列表、待处理更新提醒、提醒策略（方式/上限/次数）、最近操作历史、Mirror 酱可用性与 GitHub 回退仓库（不含密钥）。',
    parameters: {},
    execute: async () => { await updater.refreshSecrets(); return updater.status(); },
  })));

  disposers.push(ctx.tools.register(defineTool({
    name: 'mirror_updater_github',
    description: '查看某个应用对应的 GitHub 发布与资产（Mirror 酱不可用时的回退来源），含当前平台推荐资产与 SHA-256 摘要。',
    parameters: {
      rid: { type: 'string', description: '已追踪或目录中的应用 RID；与 repo 二选一。' },
      repo: { type: 'string', description: '直接指定 GitHub 仓库 owner/repo。' },
      version: { type: 'string', description: '指定版本号或 tag；留空取该通道最新发布。' },
      channel: { type: 'string', enum: ['stable', 'beta', 'alpha'], description: '通道；beta/alpha 会包含预发布。' },
    },
    execute: (args) => updater.githubInfo(args),
    render: (_args, v) => {
      if (!v?.repo) return text(`GitHub 查询失败：${v?.error || '未知错误'}`);
      const rec = Array.isArray(v.recommended) ? v.recommended : [];
      return text(`GitHub ${v.repo}（来源：${v.repoOrigin}）发布 ${v.tag}${v.prerelease ? '（预发布）' : ''}：\n`
        + `推荐资产：\n${rec.map((a) => `- ${a.name} · ${(a.size / 1048576).toFixed(1)} MB${a.digest ? ' · sha256 可校验' : ''}`).join('\n') || '- 无匹配当前平台的资产'}\n`
        + `共 ${(v.assets || []).length} 个资产${v.tokenConfigured ? '' : '（未配置 GitHub Token，API 限额 60 次/小时）'}`);
    },
  })));

  disposers.push(ctx.tools.register(defineTool({
    name: 'mirror_updater_config',
    description: '管理 Mirror 酱 CDK、可选 GitHub Token、提醒策略（方式/上限/次数/重复间隔）、忽略提醒、恢复更新前备份、取消追踪或刷新应用目录；密钥存入 DSH 凭据库而非配置文件。',
    parameters: {
      action: { type: 'string', enum: ['set_cdk', 'clear_cdk', 'set_github_token', 'clear_github_token', 'reminder_policy', 'set_reminder_policy', 'dismiss', 'untrack', 'restore_backup', 'refresh_catalog'], description: '操作类型。' },
      cdk: { type: 'string', description: 'action=set_cdk 时的订阅 CDK。' },
      githubToken: { type: 'string', description: 'action=set_github_token 时的 GitHub 个人访问令牌（可选，用于提高 API 限额）。' },
      method: { type: 'string', enum: ['bubble', 'session', 'both', 'none'], description: '提醒方式：bubble=仅界面气泡（默认）；session=仅会话通知；both=两者；none=不提醒。' },
      scope: { type: 'string', enum: ['initiator', 'all'], description: '会话通知范围：initiator=仅发起检查的会话（默认）；all=所有会话。' },
      maxPending: { type: 'integer', description: '待处理提醒上限（1–200，默认 20）；超出时丢弃最旧的。' },
      maxTimes: { type: 'integer', description: '同一条更新最多通知次数（1–365，默认 30）。' },
      renotifyHours: { type: 'integer', description: '未处理提醒的重复通知间隔小时数（0–720，默认 24，即每天一次；0=不重复）。' },
      rid: { type: 'string', description: 'dismiss / untrack 的目标 RID。' },
      backupPath: { type: 'string', description: 'restore_backup 的备份目录绝对路径。' },
      installDir: { type: 'string', description: 'restore_backup 的目标安装目录绝对路径。' },
      confirm: { type: 'boolean', description: 'restore_backup 必填，确认覆盖当前安装目录。' },
    },
    execute: async (args) => {
      switch (args.action) {
        case 'set_cdk': return updater.setCdkValue(args.cdk);
        case 'clear_cdk': return updater.setCdkValue('');
        case 'set_github_token': return updater.setGithubTokenValue(args.githubToken);
        case 'clear_github_token': return updater.setGithubTokenValue('');
        case 'reminder_policy': return { ok: true, policy: updater.getPolicy() };
        case 'set_reminder_policy': return updater.setPolicy({
          method: args.method, scope: args.scope,
          maxPending: args.maxPending, maxTimes: args.maxTimes, renotifyHours: args.renotifyHours,
        });
        case 'dismiss': return updater.dismiss(args.rid);
        case 'untrack': return updater.untrack(args.rid);
        case 'restore_backup': return updater.restore(args);
        case 'refresh_catalog': return updater.refreshCatalog();
        default: throw new Error('未知 action。');
      }
    },
  })));

  // Host HTTP routes for the Client reminder overlay.
  const webServer = serviceOf(ctx, 'webServer');
  if (webServer?.register) {
    const admit = (req, res) => {
      const site = req.headers?.['sec-fetch-site'];
      if (site && site !== 'same-origin' && site !== 'none') {
        jsonResponse(res, 403, { ok: false, error: 'untrusted origin' });
        return false;
      }
      const origin = req.headers?.origin;
      const host = req.headers?.host;
      if (origin && /^https?:/i.test(origin)) {
        try {
          if (new URL(origin).host !== host) {
            jsonResponse(res, 403, { ok: false, error: 'untrusted origin' });
            return false;
          }
        } catch {
          jsonResponse(res, 403, { ok: false, error: 'untrusted origin' });
          return false;
        }
      }
      try {
        const connection = serviceOf(ctx, 'connection');
        const gate = connection?.admit?.({ method: req.method, headers: req.headers, socket: req.socket, url: `http://${host}${req.url}` });
        if (gate && typeof gate === 'object' && gate.status && gate.status >= 400) {
          jsonResponse(res, gate.status, { ok: false, error: 'connection not admitted' });
          return false;
        }
      } catch {}
      return true;
    };
    const readBody = (req) => new Promise((resolve, reject) => {
      let body = '';
      req.on('data', (c) => {
        body += c;
        if (body.length > 64 * 1024) reject(new Error('body too large'));
      });
      req.on('end', () => {
        try { resolve(body ? JSON.parse(body) : {}); } catch { reject(new Error('invalid json')); }
      });
      req.on('error', reject);
    });
    disposers.push(webServer.register({
      kind: 'exact',
      path: '/mirror-updater/api/status',
      handler: async (req, res) => {
        if (!admit(req, res)) return;
        await updater.ready;
        await updater.refreshSecrets();
        jsonResponse(res, 200, updater.status());
      },
    }));
    disposers.push(webServer.register({
      kind: 'exact',
      path: '/mirror-updater/api/discover',
      handler: async (req, res) => {
        if (!admit(req, res)) return;
        try {
          const url = new URL(req.url, 'http://localhost');
          const result = await updater.discover({
            query: url.searchParams.get('query') || '',
            limit: Number(url.searchParams.get('limit')) || 30,
          });
          jsonResponse(res, 200, result);
        } catch (err) {
          jsonResponse(res, 400, { ok: false, error: redact(err?.message || err, '') });
        }
      },
    }));
    disposers.push(webServer.register({
      kind: 'exact',
      path: '/mirror-updater/api/action',
      handler: async (req, res) => {
        if (!admit(req, res)) return;
        if (req.method !== 'POST') return jsonResponse(res, 405, { ok: false, error: 'POST required' });
        try {
          const body = await readBody(req);
          const action = String(body?.action || '');
          let result;
          if (action === 'check') result = await updater.check({ rid: body.rid, silent: true });
          else if (action === 'discover') result = await updater.discover({ query: body.query, limit: body.limit });
          else if (action === 'locate') result = await updater.locate({ rid: body.rid, path: body.path, roots: body.roots, depth: body.depth, source: body.source, limit: body.limit });
          else if (action === 'track_selected') result = await updater.trackMany(Array.isArray(body.items) ? body.items : []);
          else if (action === 'reminder_policy') result = { ok: true, policy: updater.getPolicy() };
          else if (action === 'set_reminder_policy') result = await updater.setPolicy({
            method: body.method, scope: body.scope,
            maxPending: body.maxPending, maxTimes: body.maxTimes, renotifyHours: body.renotifyHours,
          });
          else if (action === 'download') result = await updater.download({ rid: body.rid, force: Boolean(body.force), source: body.source });
          else if (action === 'github_release') result = await updater.githubInfo({ rid: body.rid, repo: body.repo, version: body.version });
          else if (action === 'install') result = await updater.install({ rid: body.rid, confirm: body.confirm === true });
          else if (action === 'dismiss') result = await updater.dismiss(body.rid);
          else if (action === 'set_cdk') result = await updater.setCdkValue(body.cdk);
          else if (action === 'refresh_catalog') result = await updater.refreshCatalog();
          else return jsonResponse(res, 400, { ok: false, error: 'unknown action' });
          jsonResponse(res, 200, result);
        } catch (err) {
          jsonResponse(res, 400, { ok: false, error: redact(err?.message || err, updater.cdk) });
        }
      },
    }));
  }

  if (cfg.enabled) {
    const minutes = Math.max(5, Math.min(1440, cfg.checkIntervalMinutes));
    const timer = setInterval(() => {
      // Timer-driven checks never touch a session; the UI bubble carries the reminder.
      updater.check({ silent: true }).catch((err) => {
        try { ctx.logger?.warn?.(`[mirrorchyan-updater] ${redact(err?.message || err, updater.cdk)}`); } catch {}
      });
    }, minutes * 60 * 1000);
    timer.unref?.();
    disposers.push(() => clearInterval(timer));
  }

  const dispose = () => { for (const fn of disposers.splice(0).reverse()) { try { fn(); } catch {} } };
  ctx.effect?.(() => dispose, 'mirrorchyan-updater: lifecycle');
  ctx.on?.('dispose', dispose);
  return dispose;
}

