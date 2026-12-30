// OTT·야구 순위를 공식 페이지에서 모아 data/rankings.json 으로 저장합니다.
// GitHub Actions(.github/workflows/rankings.yml)가 매일 실행합니다.
// 일부 조회가 실패하면 그 항목만 이전 값을 유지합니다.
import { readFile, writeFile, mkdir } from 'node:fs/promises';

const OUT = 'data/rankings.json';
const TMDB_KEY = (process.env.TMDB_API_KEY || '').trim();
const UA = 'Mozilla/5.0 (compatible; myday-rankings)';

const decode = (s) => String(s)
  .replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d))).replace(/&amp;/g, '&')
  .replace(/\s+/g, ' ').trim();

// 1위부터 빠짐없이 이어질 때만 올바른 순위표로 인정
const isComplete = (items, min) => items.length >= min && items.every((x, i) => x.rank === i + 1);

async function getText(url, headers = {}) {
  const res = await fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'ko-KR,ko;q=0.9', ...headers }, signal: AbortSignal.timeout(40000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

// 공식 페이지를 직접 읽고, 실패하면 변환 서비스를 거쳐 같은 HTML을 다시 시도
async function scrape(url, parse) {
  const errors = [];
  const routes = [
    ['직접', () => getText(url)],
    ['r.jina.ai', () => getText(`https://r.jina.ai/${url}`, { 'X-Return-Format': 'html' })]
  ];
  for (const [name, load] of routes) {
    try {
      const parsed = parse(await load());
      if (parsed) { console.log(`  ${url} ← ${name}`); return parsed; }
      errors.push(`${name}: 순위표를 찾지 못함`);
    } catch (e) { errors.push(`${name}: ${e.message}`); }
  }
  throw new Error(errors.join(' / '));
}

// ---------- 넷플릭스 ----------
function parseNetflix(html, url) {
  const items = [];
  const re = /<span[^>]*class="rank"[^>]*>\s*(\d{1,2})\s*<\/span>([\s\S]*?)<\/td>/g;
  for (const m of html.matchAll(re)) {
    const title = decode(m[2]);
    if (title) items.push({ rank: Number(m[1]), title, url });
  }
  const top = items.slice(0, 10);
  const wk = html.match(/(\d{1,2}\/\d{1,2})\/\d{2}\s*-\s*(\d{1,2}\/\d{1,2})\/\d{2}/);
  return isComplete(top, 10) ? { items: top, week: wk ? `${wk[1]}~${wk[2]}` : '' } : null;
}

async function tmdb(path, params = {}) {
  const q = new URLSearchParams({ language: 'ko-KR', ...params });
  const headers = {};
  if (TMDB_KEY.length > 40) headers.Authorization = `Bearer ${TMDB_KEY}`; else q.set('api_key', TMDB_KEY);
  const res = await fetch(`https://api.themoviedb.org/3/${path}?${q}`, { headers, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`TMDB HTTP ${res.status}`);
  return res.json();
}

// 확실히 일치하는 작품만 한글 제목으로 바꾸고, 애매하면 영문 유지 (index.html의 koreanTitle과 같은 규칙)
async function koreanTitle(title, kind) {
  const m = title.match(/^(.*?)(?::\s*(Limited Series|(?:Season|Part)\s*\d.*))?$/i);
  const base = m[1].trim();
  const season = (m[2] || '').match(/^Season\s*(\d+)$/i);
  const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const d = await tmdb(`search/${kind}`, { query: base, language: 'en-US' });
  const exact = (d.results || []).filter((x) => norm(x.name || x.title) === norm(base)).sort((a, b) => b.popularity - a.popularity);
  const top = exact[0];
  if (!top) return title;
  const isKo = top.original_language === 'ko';
  const sure = exact.length === 1 ? (isKo || top.popularity >= 10)
    : (top.popularity >= 10 && top.popularity >= exact[1].popularity * 4);
  if (!sure) return title;
  let ko = isKo ? (top.original_name || top.original_title) : '';
  if (!ko) { const k = await tmdb(`${kind}/${top.id}`); ko = k.name || k.title; }
  if (!ko) return title;
  return season && Number(season[1]) > 1 ? `${ko} 시즌 ${season[1]}` : ko;
}

async function netflix() {
  const pages = [
    { name: 'TV 프로그램', kind: 'tv', url: 'https://www.netflix.com/tudum/top10/south-korea/tv' },
    { name: '영화', kind: 'movie', url: 'https://www.netflix.com/tudum/top10/south-korea' }
  ];
  let ko = !!TMDB_KEY, week = '';
  const sections = [];
  for (const p of pages) {
    const parsed = await scrape(p.url, (h) => parseNetflix(h, p.url));
    week ||= parsed.week;
    if (TMDB_KEY) {
      for (const x of parsed.items) {
        try { x.title = await koreanTitle(x.title, p.kind); } catch (e) { ko = false; console.log(`  한글 제목 조회 실패: ${e.message}`); break; }
      }
    }
    sections.push({ name: p.name, items: parsed.items });
  }
  return { sections, official: true, ko, source: `넷플릭스 공식 주간 순위${week ? ` (${week})` : ''}` };
}

// ---------- 쿠팡플레이 ----------
function parseCoupang(html) {
  const start = html.search(/<section[^>]*OpenTop20Carousel/);
  if (start < 0) return null;
  const items = [];
  const re = /<a[^>]*OpenTop20Carousel[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  for (const m of html.slice(start).matchAll(re)) {
    const rank = m[2].match(/titleNumber[^>]*>\s*(\d{1,2})\s*</), title = m[2].match(/accessibleTitle[^>]*>([^<]+)</);
    if (rank && title) items.push({ rank: Number(rank[1]), title: decode(title[1]), url: new URL(decode(m[1]), 'https://www.coupangplay.com').href });
  }
  const top = items.slice(0, 20);
  return isComplete(top, 10) ? top : null;
}

async function coupang() {
  const items = await scrape('https://www.coupangplay.com/ko/catalog', parseCoupang);
  return { sections: [{ name: '이번 주', items }], official: true, ko: true, source: '쿠팡플레이 공식 주간 순위' };
}

// ---------- 디즈니+·애플TV: 공식 순위가 없어 TMDB 인기작 ----------
async function popular(provider) {
  if (!TMDB_KEY) throw new Error('TMDB_API_KEY 비밀값이 없어 건너뜀');
  const base = { watch_region: 'KR', with_watch_providers: String(provider), with_watch_monetization_types: 'flatrate', sort_by: 'popularity.desc', page: '1' };
  const sections = [];
  for (const [name, kind] of [['TV 프로그램', 'tv'], ['영화', 'movie']]) {
    const d = await tmdb(`discover/${kind}`, base);
    const items = (d.results || []).slice(0, 20).map((x, i) => ({ rank: i + 1, title: x.name || x.title || '', url: `https://www.themoviedb.org/${kind}/${x.id}?language=ko-KR` })).filter((x) => x.title);
    if (items.length >= 3) sections.push({ name, items });
  }
  if (!sections.length) throw new Error('결과 없음');
  return { sections, official: false, ko: true, source: 'TMDB 인기작 · 시청 순위 아님' };
}

// ---------- KBO ----------
const KBO_NAMES = { '삼성': '삼성 라이온즈', KT: 'KT 위즈', KIA: 'KIA 타이거즈', LG: 'LG 트윈스', '두산': '두산 베어스', SSG: 'SSG 랜더스', '롯데': '롯데 자이언츠', NC: 'NC 다이노스', '한화': '한화 이글스', '키움': '키움 히어로즈' };

function parseKbo(html) {
  const table = html.match(/<table[^>]*class="tData"[\s\S]*?<\/table>/)?.[0];
  if (!table) return null;
  const heads = [...table.matchAll(/<th[^>]*>([\s\S]*?)<\/th>/g)].map((m) => decode(m[1]).replace(/\s/g, ''));
  const at = (name) => heads.indexOf(name);
  const col = { rank: at('순위'), team: at('팀명'), win: at('승'), loss: at('패'), draw: at('무'), pct: at('승률'), gb: at('게임차'), last10: at('최근10경기'), streak: at('연속') };
  if (Object.values(col).some((i) => i < 0)) return null;
  const list = [];
  for (const tr of table.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)) {
    const c = [...tr[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) => decode(m[1]));
    const team = KBO_NAMES[c[col.team]];
    if (!team) continue;
    const pct = parseFloat(c[col.pct]);
    list.push({
      rank: parseInt(c[col.rank], 10) || list.length + 1, team,
      win: parseInt(c[col.win], 10) || 0, loss: parseInt(c[col.loss], 10) || 0, draw: parseInt(c[col.draw], 10) || 0,
      pct: Number.isNaN(pct) ? '-' : pct.toFixed(3).replace(/^0/, ''), gb: c[col.gb], last10: c[col.last10], streak: c[col.streak], recent: []
    });
  }
  const date = html.match(/lblSearchDateTitle"[^>]*>\s*(\d{4}\.\d{1,2}\.\d{1,2})/);
  return list.length === 10 ? { list, asOf: date ? date[1] : null } : null;
}

const kbo = () => scrape('https://www.koreabaseball.com/Record/TeamRank/TeamRankDaily.aspx', parseKbo);

// ---------- 실행 ----------
let prev = {};
try { prev = JSON.parse(await readFile(OUT, 'utf8')); } catch { /* 첫 실행 */ }
const next = { updatedAt: Date.now(), ott: { ...prev.ott }, kbo: prev.kbo || null };

const jobs = [
  ['넷플릭스', netflix, (v) => { next.ott.netflix = v; }],
  ['쿠팡플레이', coupang, (v) => { next.ott.coupang = v; }],
  ['디즈니+', () => popular(337), (v) => { next.ott.disney = v; }],
  ['애플TV', () => popular(350), (v) => { next.ott.apple = v; }],
  ['KBO', kbo, (v) => { next.kbo = v; }]
];
let ok = 0;
for (const [label, run, save] of jobs) {
  try { save({ ...(await run()), updatedAt: Date.now() }); ok++; console.log(`성공: ${label}`); }
  catch (e) { console.log(`::warning::${label} 실패 (이전 값 유지) - ${e.message}`); }
}
if (!ok) { console.error('모든 조회에 실패했습니다.'); process.exit(1); }
await mkdir('data', { recursive: true });
await writeFile(OUT, JSON.stringify(next, null, 1) + '\n');
console.log(`${ok}/${jobs.length}개 갱신 → ${OUT}`);
