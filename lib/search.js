/**
 * Associative + fuzzy search over the MirrorChyan catalog.
 *
 * Three layers, strongest first:
 *   1. exact / substring hits on RID, name, description and 《bracketed》 tags;
 *   2. keyword groups: equivalent names for the same game or IP, so "明日方舟"
 *      also finds 终末地 (MaaEnd) and 卫戍协议助手;
 *   3. a bigram Dice similarity fallback for typos and near-misses.
 */

const BRACKETS = /[《【「『]([^》】」』]{2,24})[》】」』]/g;

/** Keyword groups: any member of a group matches every app that mentions any member. */
export const KEYWORD_GROUPS = [
  ['明日方舟', '方舟', 'arknights', '终末地', 'endfield', '卫戍协议'],
  ['崩坏：星穹铁道', '星穹铁道', '崩铁', 'honkai star rail', 'hsr', '三月七'],
  ['原神', 'genshin', 'bettergi', '更好的原神'],
  ['鸣潮', 'wuthering', '库街区'],
  ['绝区零', 'zenless', 'zzz'],
  ['战双帕弥什', '战双', 'punishing gray raven', 'pgr'],
  ['阴阳师', '痒痒鼠', 'onmyoji'],
  ['棕色尘埃2', 'brown dust 2'],
  ['蓝色星原', '旅谣', 'azur promilia', 'azurpromilia'],
  ['边狱公司', 'limbus company', 'limbus'],
  ['异环', 'neverness', 'nte'],
  ['代号鸢', '如鸢', 'code name kite'],
  ['fgo', 'fate grand order', '命运-冠位指定'],
  ['火影忍者', 'naruto'],
  ['碧蓝航线', 'azur lane'],
  ['第七史诗', 'epic seven'],
  ['重返未来：1999', '重返未来', 'reverse 1999'],
];

const norm = (value) => String(value || '').toLowerCase().normalize('NFKC').trim();
const compact = (value) => norm(value).replace(/[^\p{L}\p{N}]+/gu, '');

export function extractTags(text) {
  const out = new Set();
  for (const match of String(text || '').matchAll(BRACKETS)) out.add(match[1].trim());
  return [...out];
}

function bigrams(value) {
  const out = [];
  for (let i = 0; i + 1 < value.length; i += 1) out.push(value.slice(i, i + 2));
  return out;
}

export function diceSimilarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const left = bigrams(a);
  const right = bigrams(b);
  if (!left.length || !right.length) return 0;
  const pool = new Map();
  for (const gram of left) pool.set(gram, (pool.get(gram) || 0) + 1);
  let hits = 0;
  for (const gram of right) {
    const left2 = pool.get(gram);
    if (left2 > 0) {
      hits += 1;
      pool.set(gram, left2 - 1);
    }
  }
  return (2 * hits) / (left.length + right.length);
}

/** The query plus every keyword equivalent to it. */
export function expandTerms(query) {
  const q = norm(query);
  const terms = new Set([q]);
  if (!q) return [];
  for (const group of KEYWORD_GROUPS) {
    const hit = group.some((key) => {
      const k = norm(key);
      return k === q || (q.length >= 2 && k.includes(q)) || (k.length >= 2 && q.includes(k));
    });
    if (hit) for (const key of group) terms.add(norm(key));
  }
  return [...terms];
}

/**
 * Rank catalog apps for a query. Returns `[{ app, score, reasons, tags }]`,
 * best first; an empty query returns the first `limit` apps unranked.
 */
export function searchApps(projects, query, { limit = 20 } = {}) {
  const list = Array.isArray(projects) ? projects : [];
  const cap = Math.max(1, Math.min(100, Number(limit) || 20));
  const q = norm(query);
  if (!q) return list.slice(0, cap).map((app) => ({ app, score: 0, reasons: [], tags: extractTags(`${app.name} ${app.desc}`) }));

  const terms = expandTerms(q);
  const qc = compact(q);
  const results = [];
  for (const app of list) {
    const tags = extractTags(`${app.name} ${app.desc}`);
    const text = norm(`${app.rid} ${app.name} ${app.desc} ${tags.join(' ')}`);
    const textCompact = compact(text);
    const rid = norm(app.rid);
    const name = norm(app.name);
    const reasons = new Set();
    let score = 0;

    if (rid === q) { score += 100; reasons.add('rid'); }
    else if (rid.includes(q)) { score += 80; reasons.add('rid'); }
    if (name === q) { score += 90; reasons.add('name'); }
    else if (name.includes(q)) { score += 70; reasons.add('name'); }

    for (const tag of tags) {
      const t = norm(tag);
      if (t === q) { score += 75; reasons.add('tag'); }
      else if (t.includes(q) || (q.length >= 2 && q.includes(t))) { score += 60; reasons.add('tag'); }
    }

    // Associative hit: the app mentions a keyword equivalent to the query.
    if (terms.some((term) => term !== q && term && text.includes(term))) {
      score += 70;
      reasons.add('alias');
    }

    if (text.includes(q) || (qc && textCompact.includes(qc))) {
      score += reasons.size ? 20 : 50;
      if (!reasons.size) reasons.add('desc');
    }

    const similarity = Math.max(
      diceSimilarity(qc, compact(app.rid)),
      diceSimilarity(qc, compact(app.name)),
      ...tags.map((tag) => diceSimilarity(qc, compact(tag))),
      0,
    );
    if (similarity >= 0.5) {
      score += Math.round(30 * similarity);
      reasons.add('fuzzy');
    }

    if (score > 0) results.push({ app, score, reasons: [...reasons], tags });
  }

  results.sort((a, b) => b.score - a.score || String(a.app.name).localeCompare(String(b.app.name)));
  return results.slice(0, cap);
}
