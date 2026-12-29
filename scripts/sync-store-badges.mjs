#!/usr/bin/env node
/**
 * Refresh the store download badges at the top of README.md.
 *
 * Numbers come from:
 *   - KoalaData public project page data (exact weekly/daily users for Chrome + Firefox)
 *   - Chrome Web Store listing ("2K users", rounded)
 *   - Firefox AMO API (average_daily_users)
 *   - Edge Add-ons API (activeInstallCount)
 *
 * For Chrome and Firefox the higher of KoalaData and the store listing wins.
 * Edge has no KoalaData source, so the store API value is used directly.
 * Badge URLs are static shields.io badges so all three look identical.
 *
 * Exit code stays 0 when a source fails: the README keeps its current number.
 */
import { readFile, writeFile } from 'node:fs/promises';

const README_URL = new URL('../README.md', import.meta.url);

const STORE_LINKS = {
  chrome: 'https://chromewebstore.google.com/detail/koalasync/obbnmkmlaaddodakcbdljknjpagklifc',
  firefox: 'https://addons.mozilla.org/firefox/addon/koalasync/',
  edge: 'https://microsoftedge.microsoft.com/addons/detail/koalasync/gefnlpeoagcjfbmmfjjildkmofekbibg',
};

const KOALADATA_URL = 'https://data.koalastuff.net/p/koalasync/__data.json';
const AMO_URL = 'https://addons.mozilla.org/api/v5/addons/addon/koalasync/';
const EDGE_URL = 'https://microsoftedge.microsoft.com/addons/getproductdetailsbycrxid/gefnlpeoagcjfbmmfjjildkmofekbibg';
const CWS_URL = STORE_LINKS.chrome;

const UA = 'Mozilla/5.0 (X11; Linux x86_64) KoalaSync badge sync';

async function fetchOk(url, opts = {}) {
  const pending = fetch(url, {
    ...opts,
    headers: { 'User-Agent': UA, ...(opts.headers ?? {}) },
  });
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${url} -> timeout`)), 30000);
  });
  try {
    const res = await Promise.race([pending, timeout]);
    if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
    return res;
  } finally {
    clearTimeout(timer);
  }
}

/** Decode SvelteKit's flattened __data.json payload. */
function decodeSvelteData(json) {
  const nodes = Array.isArray(json?.nodes) ? json.nodes : [];
  const node = nodes
    .filter((n) => Array.isArray(n?.data))
    .sort((a, b) => b.data.length - a.data.length)[0];
  if (!node) throw new Error('KoalaData payload has no data node');
  const arr = node.data;
  const val = (i) => {
    const v = arr[i];
    if (v === null || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map((x) => (typeof x === 'number' ? val(x) : x));
    const out = {};
    for (const [k, x] of Object.entries(v)) out[k] = typeof x === 'number' ? val(x) : x;
    return out;
  };
  const metrics = [];
  for (const entry of arr) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    if (!('metricType' in entry) || !('sourceType' in entry) || !('observations' in entry)) continue;
    const list = arr[entry.observations];
    if (!Array.isArray(list) || list.length === 0) continue;
    let latest = null;
    for (const ref of list) {
      const obs = val(ref);
      if (!obs || typeof obs !== 'object') continue;
      if (!latest || String(obs.date ?? '') >= String(latest.date ?? '')) latest = obs;
    }
    if (latest && Number.isFinite(Number(latest.value))) {
      metrics.push({
        metricType: val(entry.metricType),
        sourceType: val(entry.sourceType),
        date: latest.date,
        value: Number(latest.value),
      });
    }
  }
  return metrics;
}

/** KoalaData: exact user numbers for Chrome (weekly users) and Firefox (daily users). */
async function readKoalaData() {
  const res = await fetchOk(KOALADATA_URL);
  const metrics = decodeSvelteData(await res.json());
  const pick = (sourceType) =>
    metrics
      .filter((m) => m.metricType === 'active_users' && m.sourceType === sourceType)
      .sort((a, b) => String(a.date).localeCompare(String(b.date)))
      .pop()
  const chrome = pick('chrome_web_store');
  const firefox = pick('firefox_amo');
  return { chrome: chrome ? { value: chrome.value, date: chrome.date } : null, firefox: firefox ? { value: firefox.value, date: firefox.date } : null };
}

function parseCompactNumber(text) {
  const raw = String(text).trim().replace(/[+,]/g, '');
  const m = raw.match(/^([0-9.]+)\s*([KMB])?$/i);
  if (!m) return null;
  const factor = { k: 1e3, m: 1e6, b: 1e9 }[(m[2] ?? '').toLowerCase()] ?? 1;
  const n = Math.round(Number(m[1]) * factor);
  return Number.isFinite(n) ? n : null;
}

/** Chrome Web Store listing: "2K users" in the installs badge. */
async function readCwsUsers() {
  const html = await (await fetchOk(CWS_URL)).text();
  const m = html.match(/>([0-9][0-9.,]*\+?[KMB]?)<\/span>\s*<span[^>]*>\s*users\s*</i);
  return m ? parseCompactNumber(m[1]) : null;
}

async function readAmoUsers() {
  const json = await (await fetchOk(AMO_URL)).json();
  const n = Number(json?.average_daily_users);
  return Number.isFinite(n) ? n : null;
}

async function readEdgeUsers() {
  const json = await (await fetchOk(EDGE_URL)).json();
  const n = Number(json?.activeInstallCount);
  return Number.isFinite(n) ? n : null;
}

function badgeUrl(label, color, users, logoQuery) {
  // Space as thousands separator: comma reads US, dot reads German.
  const message = encodeURIComponent(`${String(users).replace(/\B(?=(\d{3})+(?!\d))/g, ' ')} users`);
  return `https://img.shields.io/badge/${encodeURIComponent(label)}-${message}-${color}?${logoQuery}`;
}

function replaceFirstBadge(readme, storeLink, newSrc) {
  const pattern = new RegExp(`(<a href="${storeLink.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"><img src=")([^"]+)(" alt=")`);
  if (!pattern.test(readme)) throw new Error(`badge for ${storeLink} not found in README.md`);
  return readme.replace(pattern, (_, a, _b, c) => `${a}${newSrc}${c}`);
}

function currentEdgeLogo(readme) {
  const m = readme.match(/microsoftedge\.microsoft\.com\/addons\/detail\/[^"]+"><img src="[^"]*[?&]logo=([^&"]+)/);
  return m ? m[1] : 'microsoftedge';
}

async function main() {
  const readme = await readFile(README_URL, 'utf8');
  const warnings = [];

  const safe = async (label, fn) => {
    try {
      return await fn();
    } catch (err) {
      warnings.push(`${label}: ${err.message}`);
      return null;
    }
  };

  const [koala, cws, amo, edge] = await Promise.all([
    safe('KoalaData', readKoalaData),
    safe('Chrome Web Store', readCwsUsers),
    safe('Firefox AMO', readAmoUsers),
    safe('Edge Add-ons', readEdgeUsers),
  ]);

  const pickHigher = (a, b) =>
    [a, b].filter((n) => Number.isFinite(n) && n > 0).sort((x, y) => y - x)[0] ?? null;

  const chrome = pickHigher(koala?.chrome?.value, cws);
  const firefox = pickHigher(koala?.firefox?.value, amo);
  const edgeUsers = Number.isFinite(edge) && edge > 0 ? edge : null;

  let next = readme;
  if (chrome) {
    next = replaceFirstBadge(next, STORE_LINKS.chrome, badgeUrl('Chrome Download', 'blue', chrome, 'logo=googlechrome&logoColor=white'));
  }
  if (firefox) {
    next = replaceFirstBadge(next, STORE_LINKS.firefox, badgeUrl('Firefox Download', 'orange', firefox, 'logo=firefoxbrowser&logoColor=white'));
  }
  if (edgeUsers) {
    next = replaceFirstBadge(next, STORE_LINKS.edge, badgeUrl('Edge Download', '0078D7', edgeUsers, `logo=${currentEdgeLogo(readme)}&logoColor=white`));
  }

  const lines = [
    `KoalaData chrome=${koala?.chrome?.value ?? 'n/a'} firefox=${koala?.firefox?.value ?? 'n/a'}`,
    `CWS=${cws ?? 'n/a'} AMO=${amo ?? 'n/a'} Edge=${edge ?? 'n/a'}`,
    `badges chrome=${chrome ?? 'unchanged'} firefox=${firefox ?? 'unchanged'} edge=${edgeUsers ?? 'unchanged'}`,
  ];
  for (const w of warnings) lines.push(`warning: ${w}`);

  if (next === readme) {
    console.log(`No badge change.\n${lines.join('\n')}`);
    return;
  }
  await writeFile(README_URL, next, 'utf8');
  console.log(`README badges updated.\n${lines.join('\n')}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
