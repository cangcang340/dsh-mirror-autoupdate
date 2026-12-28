import { mkdir, readFile, rename, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

export const CREDENTIAL_KEY = 'mirrorchyan-updater/cdk';
export const GITHUB_TOKEN_KEY = 'mirrorchyan-updater/github-token';

export function resolveStateDir() {
  if (process.env.DSH_MIRROR_UPDATER_HOME) return path.resolve(process.env.DSH_MIRROR_UPDATER_HOME);
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  return path.join(home, 'mirror-updater');
}

export function emptyState() {
  return {
    version: 1,
    tracked: [],
    reminders: [],
    history: [],
    lastCheckAt: null,
    catalogOverride: null,
    quotaPausedUntil: null,
    settings: {},
  };
}

export async function ensureStateDir(stateDir) {
  await mkdir(stateDir, { recursive: true });
  await mkdir(path.join(stateDir, 'downloads'), { recursive: true });
  await mkdir(path.join(stateDir, 'backups'), { recursive: true });
  await mkdir(path.join(stateDir, 'staging'), { recursive: true });
}

export async function readState(stateDir) {
  const file = path.join(stateDir, 'state.json');
  try {
    const raw = await readFile(file, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return emptyState();
    return {
      ...emptyState(),
      ...parsed,
      tracked: Array.isArray(parsed.tracked) ? parsed.tracked : [],
      reminders: Array.isArray(parsed.reminders) ? parsed.reminders : [],
      history: Array.isArray(parsed.history) ? parsed.history : [],
      settings: parsed.settings && typeof parsed.settings === 'object' ? parsed.settings : {},
    };
  } catch (err) {
    if (err?.code === 'ENOENT') return emptyState();
    return emptyState();
  }
}

let writeChain = Promise.resolve();

export function writeState(stateDir, state) {
  const file = path.join(stateDir, 'state.json');
  const tmp = path.join(stateDir, `state.${process.pid}.${Date.now()}.tmp`);
  const op = writeChain.then(async () => {
    await ensureStateDir(stateDir);
    await writeFile(tmp, JSON.stringify(state, null, 2), 'utf8');
    await rename(tmp, file);
  }).catch(async (err) => {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  });
  writeChain = op.catch(() => {});
  return op;
}

/**
 * Read an optional service without tripping the Cordis proxy: property access on a
 * service the plugin did not declare in `inject` throws instead of returning undefined.
 */
function credentialsOf(ctx) {
  try {
    return ctx?.get?.('credentials') || ctx?.credentials || null;
  } catch {
    return null;
  }
}

export async function getCdk(ctx) {
  return getSecret(ctx, CREDENTIAL_KEY);
}

export async function getSecret(ctx, key) {
  const credentials = credentialsOf(ctx);
  if (!credentials?.readRecord) return '';
  try {
    const record = await credentials.readRecord(key);
    return typeof record?.key === 'string' ? record.key : '';
  } catch {
    return '';
  }
}

export async function setCdk(ctx, cdk) {
  return setSecret(ctx, CREDENTIAL_KEY, cdk);
}

export async function setSecret(ctx, key, value) {
  const credentials = credentialsOf(ctx);
  if (!credentials?.modifyRecord) throw new Error('当前配置没有凭据服务，无法保存密钥。');
  const secret = String(value ?? '').trim();
  if (!secret) {
    await credentials.deleteRecord?.(key);
    return { configured: false };
  }
  await credentials.modifyRecord(key, async () => ({ kind: 'api-key', key: secret }));
  return { configured: true };
}

/** Remove CDK and any absolute download URL from user-visible text and diagnostics. */
export function redact(text, cdk = '') {
  let out = String(text ?? '');
  if (cdk) out = out.split(cdk).join('***');
  out = out.replace(/https?:\/\/[^\s"'<>]+/g, (match) => {
    if (match.includes('mirrorchyan.com/api/resources/') && match.includes('/latest')) return '[latest-api-url]';
    if (!match.includes('mirrorchyan.com')) return match;
    return '[signed-download-url]';
  });
  return out;
}

export function pushHistory(state, entry, limit = 60) {
  state.history.unshift({ at: new Date().toISOString(), ...entry });
  state.history = state.history.slice(0, limit);
}
