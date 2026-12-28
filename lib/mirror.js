export const API_BASE = 'https://mirrorchyan.com/api/resources';
export const USER_AGENT = 'dsh-mirrorchyan-updater';

export const ERROR_MESSAGES = {
  7001: 'CDK 已过期，请续费或更换 CDK。',
  7002: 'CDK 无效，请检查输入。',
  7003: 'CDK 今日下载次数已达上限，请明日再试（检查版本不消耗次数）。',
  7004: 'CDK 类型与资源不匹配，请使用适用于该应用的 CDK。',
  7005: 'CDK 已被封禁，请联系 Mirror 酱售后。',
  8001: '当前平台 / 通道下暂无可用资源。',
  8002: '系统参数不被该资源支持。',
  8003: '架构参数不被该资源支持。',
  8004: '更新通道参数无效（仅 stable / beta / alpha）。',
  1001: '请求参数不正确。',
  8009: '流程测试 CDK 不支持实际下载，请使用正式 CDK。',
};

export function buildLatestUrl({ rid, os, arch, channel = 'stable', cdk = '', userAgent = USER_AGENT }) {
  const url = new URL(`${API_BASE}/${encodeURIComponent(rid)}/latest`);
  url.searchParams.set('channel', channel);
  // cdk is always present, even when empty, per MirrorChyan integration docs.
  url.searchParams.set('cdk', String(cdk ?? ''));
  if (os) url.searchParams.set('os', os);
  if (arch) url.searchParams.set('arch', arch);
  if (userAgent) url.searchParams.set('user_agent', userAgent);
  return url.toString();
}

/**
 * One /latest call per update check; the response also carries the signed download
 * URL when a valid CDK is supplied. Only a single connection is ever used to fetch
 * that URL — never parallel chunks or Range requests, which consume CDK quota per hit.
 */
export async function checkLatest({ rid, os, arch, channel = 'stable', cdk = '', userAgent = USER_AGENT, fetchImpl = globalThis.fetch, signal }) {
  const url = buildLatestUrl({ rid, os, arch, channel, cdk, userAgent });
  let res;
  try {
    res = await fetchImpl(url, {
      method: 'GET',
      redirect: 'follow',
      headers: { Accept: 'application/json' },
      signal: signal || AbortSignal.timeout(20000),
    });
  } catch (err) {
    return { ok: false, networkError: true, error: `网络请求失败：${err?.name || 'Error'}`, code: null };
  }
  let body;
  try {
    body = await res.json();
  } catch {
    return { ok: false, networkError: true, status: res.status, error: `服务返回非 JSON 响应（HTTP ${res.status}）`, code: null };
  }
  const code = Number(body?.code);
  if (!res.ok || code !== 0) {
    return {
      ok: false,
      status: res.status,
      code,
      error: ERROR_MESSAGES[code] || (body?.msg ? `Mirror 酱返回错误：${body.msg}` : `Mirror 酱返回 HTTP ${res.status}`),
    };
  }
  return { ok: true, status: res.status, data: body.data || {} };
}

/** SemVer-ish comparison with v-prefix and pre-release handling; never treats inequality as upgrade. */
export function compareVersions(a, b) {
  const parse = (v) => {
    const s = String(v ?? '').trim().replace(/^v/i, '');
    const m = s.match(/^(\d+(?:\.\d+)*)(?:[-+](.+))?$/);
    if (!m) return null;
    const nums = m[1].split('.').map(Number);
    const pre = m[2] && !m[2].startsWith('+') ? m[2] : null;
    return { nums, pre };
  };
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) return String(a ?? '') === String(b ?? '') ? 0 : null;
  const len = Math.max(pa.nums.length, pb.nums.length);
  for (let i = 0; i < len; i++) {
    const x = pa.nums[i] || 0;
    const y = pb.nums[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre) return 1;  // release > pre-release
  if (!pb.pre) return -1;
  return pa.pre > pb.pre ? 1 : -1;
}

export function isNewer(remote, local) {
  if (!remote) return false;
  if (!local) return true;
  const cmp = compareVersions(remote, local);
  if (cmp !== null) return cmp > 0;
  return remote !== local;
}

export function shortReleaseNote(note, maxChars = 900) {
  const text = String(note ?? '').replace(/\r\n/g, '\n').trim();
  if (!text) return '';
  return text.length > maxChars ? `${text.slice(0, maxChars)}\n…（已截断）` : text;
}
