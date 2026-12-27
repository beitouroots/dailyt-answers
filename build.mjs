// DailyT Answers: static site builder.
// Reads public DailyT question sets from Firestore (read-only, public rules),
// then writes a static site to ./site:
//   /index.html                 'today is live' teaser + yesterday's answers + archive
//   /answers/YYYY-MM-DD/        one page per finished day (full answers)
//   /sitemap.xml, /robots.txt
//
// Spoiler rule (the whole point of this file):
//   * Answers are only ever written for days strictly BEFORE "today".
//   * "Today" = the current date in America/Los_Angeles at build time.
//   * The cron runs at 12:05 UTC, when the previous day has ended in every timezone.
//   * Today's puzzle is never even loaded: the query asks only for dates before today.
//     The home page shows a 'today is live' teaser with no hints.
//
// No dependencies. Node 20+.
//   node build.mjs                     (live: fetches Firestore)
//   FIXTURE=fixtures/sample.json TODAY=2026-12-13 node build.mjs   (local test)

import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const SITE_URL = 'https://answers.dailytgame.com';
const GAME_URL = 'https://www.dailytgame.com';
const PLAY_URL = GAME_URL + '/?src=answers'; // lets the game count visits that came from this site
const APP_URL = 'https://apps.apple.com/app/dailyt-game/id6773089612';
const FIRESTORE =
  'https://firestore.googleapis.com/v1/projects/gen-lang-client-0475048037/databases/' +
  'ai-studio-a23be08b-88e5-47e6-923e-21d5ae187b13/documents:runQuery';
const ARCHIVE_START = '2026-05-01';
const OUT = 'site';

// "Did you know?" facts: one per puzzle, about the theme. New puzzles carry their own fact in Firestore
// (didYouKnow, from Oliver John's last Excel column). facts.json covers the archive (written + fact-checked by Claude).
const FACTS = existsSync('facts.json') ? JSON.parse(readFileSync('facts.json', 'utf8')) : {};

// Hardest Questions page: only days where per-question stats were reliably recorded and enough people played.
// Player counts are never shown anywhere, only percentages.
const HARDEST_FROM = '2026-06-01';
const HARDEST_MIN_PLAYERS = 15;
const HARDEST_COUNT = 25;
// Questions held off the Hardest list because the stored answer looks wrong (pending Mel's review).
// (Jul 30 "Alone Together" was fixed in the Admin Console on Dec 13, 2026 and is back on the list.)
const HARDEST_EXCLUDE = [];

// ---------- data ----------

const todayLA = () =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date());

const str = (v) => (v && v.stringValue) || '';
const num = (v) => Number((v && (v.integerValue ?? v.doubleValue)) || 0);
const arr = (v) => (v && v.arrayValue && v.arrayValue.values) || [];
const map = (v) => (v && v.mapValue && v.mapValue.fields) || {};

function parseSet(doc) {
  const f = doc.fields || {};
  const theme = map(f.themeQuestion);
  const correct = map(f.correctCounts);
  return {
    date: str(f.date),
    themeAnswer: str(theme.correctAnswer) || str(f.seriesTitle),
    themeText: str(theme.text),
    themeOptions: arr(theme.options).map(str).filter(Boolean),
    themeExplainer: str(f.todayTheme),
    category: str(f.primaryCategory),
    didYouKnow: str(f.didYouKnow).trim(),
    players: num(f.playerCount),
    questions: arr(f.questions).map((q, i) => {
      const m = map(q);
      return {
        text: str(m.text),
        answer: str(m.correctAnswer),
        options: arr(m.options).map(str).filter(Boolean),
        correctCount: num(correct[String(i)]),
      };
    }),
  };
}

async function loadSets(today) {
  if (process.env.FIXTURE) {
    // Mirror the live query: only puzzles dated before today.
    return JSON.parse(readFileSync(process.env.FIXTURE, 'utf8')).map(parseSet).filter((s) => s.date < today);
  }
  // Only finished puzzles (strictly before today) are ever loaded, so nothing about
  // today's puzzle can reach the site. Public rules require the active + date filters.
  const body = {
    structuredQuery: {
      from: [{ collectionId: 'dailyt_question_sets' }],
      where: {
        compositeFilter: {
          op: 'AND',
          filters: [
            { fieldFilter: { field: { fieldPath: 'active' }, op: 'EQUAL', value: { booleanValue: true } } },
            { fieldFilter: { field: { fieldPath: 'date' }, op: 'LESS_THAN', value: { stringValue: today } } },
          ],
        },
      },
    },
  };
  const res = await fetch(FIRESTORE, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Firestore ${res.status}: ${await res.text()}`);
  const rows = await res.json();
  return rows.filter((r) => r.document).map((r) => parseSet(r.document));
}

// One set per date: the one with the most players (setup left duplicate empty sets).
function byDate(sets) {
  const best = new Map();
  for (const s of sets) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s.date) || s.questions.length !== 6) continue;
    const cur = best.get(s.date);
    if (!cur || s.players > cur.players) best.set(s.date, s);
  }
  return best;
}

// ---------- helpers ----------

const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const longDate = (d) =>
  new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', {
    weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC',
  });
const shortDate = (d) =>
  new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

const pct = (n, d) => (d > 0 ? Math.round((n / d) * 100) : null);
// Theme name for titles: text before a colon, emoji and symbols stripped, max ~40 chars.
const shortTheme = (t) => {
  const base = String(t || '').split(':')[0].replace(/[^\p{L}\p{N}\s'&.,!?-]/gu, '').replace(/\s+/g, ' ').trim();
  return base.length > 40 ? base.slice(0, 39).replace(/\s+\S*$/, '') + '…' : base;
};
const clip = (t, n) => (t.length > n ? t.slice(0, n - 1).replace(/[\s,]+\S*$/, '') + '…' : t);

// ---------- page shell ----------

const CSS = `
:root{--brand:#7B4ADB;--brand-2:#9B6BFF;--bg:#FBFAFE;--card:#FFFFFF;--ink:#16121F;--muted:#6B6580;--line:#E9E4F5;--good:#1F9D63;--chip:#F2ECFF}
@media (prefers-color-scheme:dark){:root{--bg:#0F0C17;--card:#18131F;--ink:#F4F1FA;--muted:#A79FBA;--line:#2A2236;--chip:#241B33;--good:#3CCB88}}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.55 -apple-system,BlinkMacSystemFont,"SF Pro Text","Inter","Segoe UI",Roboto,sans-serif}
a{color:var(--brand)}
.wrap{max-width:720px;margin:0 auto;padding:20px 20px 64px}
header.top{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:6px 0 18px}
.logo{display:flex;align-items:center;gap:10px;text-decoration:none;color:var(--ink);font-weight:800;font-size:20px;letter-spacing:-.02em}
.logo i{display:grid;place-items:center;width:34px;height:34px;border-radius:9px;background:var(--brand);color:#fff;font-style:normal;font-weight:900;transform:rotate(-6deg)}
.btn{display:inline-block;background:var(--brand);color:#fff;text-decoration:none;font-weight:800;border-radius:999px;padding:12px 22px;box-shadow:0 8px 24px rgba(123,74,219,.28)}
.btn.ghost{background:transparent;color:var(--brand);box-shadow:none;border:1.5px solid var(--brand)}
.btn.sm{padding:8px 16px;font-size:14px}
.btn.light{background:#fff;color:var(--brand);box-shadow:0 8px 24px rgba(0,0,0,.18)}
.live{border:1.5px solid var(--brand);padding:20px 22px}
.live .big{font-size:clamp(22px,5vw,28px);font-weight:900;letter-spacing:-.02em;margin:6px 0}
.live p{margin:4px 0 0;color:var(--muted)}
.live .next{font-size:14px;font-weight:700;margin-top:14px;color:var(--ink)}
.dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:#22C55E;margin-right:8px;vertical-align:1px;box-shadow:0 0 0 4px rgba(34,197,94,.18)}
.live #cd{font-variant-numeric:tabular-nums}
h1{font-size:clamp(28px,6vw,40px);line-height:1.1;letter-spacing:-.03em;margin:8px 0 10px;font-weight:900}
h2{font-size:22px;letter-spacing:-.02em;margin:40px 0 12px;font-weight:850}
.kicker{text-transform:uppercase;letter-spacing:.12em;font-size:12px;font-weight:800;color:var(--brand)}
.lead{color:var(--muted);margin:0 0 18px}
.card{background:var(--card);border:1px solid var(--line);border-radius:18px;padding:18px 20px;margin:12px 0}
.theme{background:linear-gradient(135deg,var(--brand),var(--brand-2));color:#fff;border:0}
.theme .kicker{color:rgba(255,255,255,.8)}
.theme .big{font-size:clamp(22px,5vw,30px);font-weight:900;letter-spacing:-.02em;line-height:1.2;margin:6px 0}
.theme p{margin:6px 0 0;color:rgba(255,255,255,.88)}
ol.qs{list-style:none;padding:0;margin:0;counter-reset:q}
ol.qs>li{counter-increment:q;display:grid;grid-template-columns:36px 1fr;gap:12px;padding:16px 0;border-top:1px solid var(--line)}
ol.qs>li:first-child{border-top:0}
ol.qs>li::before{content:counter(q);display:grid;place-items:center;width:32px;height:32px;border-radius:50%;background:var(--chip);color:var(--brand);font-weight:900}
.q{margin:0 0 10px}
.a{font-weight:850;font-size:18px}
ul.opts{list-style:none;padding:0;margin:0;display:grid;grid-template-columns:1fr 1fr;gap:8px}
@media (max-width:520px){ul.opts{grid-template-columns:1fr}}
ul.opts li{display:flex;align-items:center;gap:10px;padding:10px 12px;border:1.5px solid var(--line);border-radius:12px;color:var(--muted);font-size:15px;line-height:1.3}
ul.opts b{flex:none;display:grid;place-items:center;width:24px;height:24px;border-radius:7px;background:var(--chip);color:var(--muted);font-size:12px;font-weight:900}
ul.opts li.ok{border-color:var(--brand);background:rgba(123,74,219,.12);color:var(--ink);font-weight:850}
ul.opts li.ok b{background:var(--brand);color:#fff}
ul.opts li.ok::after{content:"✓";margin-left:auto;color:var(--brand);font-weight:900}
.theme .q7{font-weight:700;margin:4px 0 12px;color:#fff}
.theme ul.opts li{border-color:rgba(255,255,255,.28);color:rgba(255,255,255,.78)}
.theme ul.opts b{background:rgba(255,255,255,.18);color:#fff}
.theme ul.opts li.ok{background:#fff;border-color:#fff;color:var(--brand)}
.theme ul.opts li.ok::after{color:var(--brand)}
.theme .conn{margin:14px 0 0;color:rgba(255,255,255,.92)}
.theme .conn strong{color:#fff}
.stat{color:var(--muted);font-size:13px;margin-left:6px;font-weight:600}
.cta{text-align:center;padding:26px 20px}
.cta p{margin:0 0 14px;font-weight:700}
.row{display:flex;gap:10px;justify-content:center;flex-wrap:wrap}
ul.archive{list-style:none;padding:0;margin:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:10px}
ul.archive a{display:block;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:12px 14px;text-decoration:none;color:var(--ink)}
ul.archive small{display:block;color:var(--muted);font-weight:600}
ul.archive span{font-weight:750}
nav.pn{display:flex;justify-content:space-between;gap:12px;margin-top:24px}
footer{margin-top:48px;color:var(--muted);font-size:13px;text-align:center}
.dyk{border-left:4px solid var(--brand)}
.dyk p{margin:6px 0 0;font-size:17px}
.promo-link{display:flex;justify-content:space-between;align-items:center;gap:12px;text-decoration:none;color:var(--ink)}
.promo-link b{font-size:17px}
.promo-link span{color:var(--brand);font-weight:800;white-space:nowrap}
ol.hard{list-style:none;padding:0;margin:0}
ol.hard li{display:grid;grid-template-columns:64px 1fr;gap:14px;padding:16px 0;border-top:1px solid var(--line)}
ol.hard li:first-child{border-top:0}
.pctbig{font-size:24px;font-weight:900;color:var(--brand);line-height:1}
.pctbig small{display:block;font-size:11px;font-weight:700;color:var(--muted);margin-top:4px;text-transform:uppercase;letter-spacing:.06em}
.meta{font-size:13px;color:var(--muted);margin-top:4px}
`;

function page({ title, description, path, body, jsonld }) {
  const url = SITE_URL + path;
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<link rel="canonical" href="${url}">
<meta name="apple-itunes-app" content="app-id=6773089612">
<meta property="og:type" content="website">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:url" content="${url}">
<meta name="theme-color" content="#7B4ADB">
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='14' fill='%237B4ADB'/%3E%3Ctext x='32' y='46' font-family='Arial' font-weight='900' font-size='40' fill='white' text-anchor='middle'%3ET%3C/text%3E%3C/svg%3E">
${jsonld ? `<script type="application/ld+json">${JSON.stringify(jsonld)}</script>` : ''}
<style>${CSS}</style>
</head><body><div class="wrap">
<header class="top"><a class="logo" href="/"><i>T</i>DailyT Answers</a><a class="btn sm" href="${PLAY_URL}">Play DailyT</a></header>
${body}
<footer>DailyT is a free daily trivia puzzle: 6 questions, 1 hidden theme. Made by Beitou Roots, Inc. · <a href="${GAME_URL}">dailytgame.com</a></footer>
</div></body></html>`;
}

const playCta = (line) => `<div class="card cta"><p>${esc(line)}</p><div class="row">
<a class="btn" href="${PLAY_URL}">Play today's DailyT</a>
<a class="btn ghost" href="${APP_URL}">Get the iPhone app</a></div></div>`;

// ---------- pages ----------

// Mirrors the game: Questions 1-6 (all four choices, right one boxed), then Question 7 (the Theme),
// then the Did You Know fact. Falls back to the bare answer if a set has no stored options.
const LETTERS = ['A', 'B', 'C', 'D', 'E', 'F'];
function choices(options, answer) {
  if (!options.length) return `<span class="a">${esc(answer)}</span>`;
  const list = options.includes(answer) ? options : [...options, answer];
  return `<ul class="opts">${list
    .map((o, i) => `<li${o === answer ? ' class="ok"' : ''}><b>${LETTERS[i] || ''}</b><span>${esc(o)}</span></li>`)
    .join('')}</ul>`;
}

function answerBlock(s) {
  const items = s.questions
    .map((q) => `<li><div><p class="q">${esc(q.text)}</p>${choices(q.options, q.answer)}</div></li>`)
    .join('');
  // todayTheme repeats the title, then lists the connector words in parentheses: show just those.
  const connectors = (s.themeExplainer.match(/\(([^)]+)\)\s*$/) || [])[1];
  // A fact saved with the puzzle (Oliver John's column, via Bulk Import) wins; otherwise use facts.json.
  const fact = s.didYouKnow || FACTS[s.date];
  const q7 = s.themeText || 'What is the shared THEME between the previous six answers?';
  return `<div class="card"><ol class="qs">${items}</ol></div>
<div class="card theme"><div class="kicker">Question 7 &middot; Today's Theme</div><p class="q7">${esc(q7)}</p>${
    s.themeOptions.length ? choices(s.themeOptions, s.themeAnswer) : `<div class="big">${esc(s.themeAnswer)}</div>`
  }${connectors ? `<p class="conn"><strong>Theme Connectors:</strong> ${esc(connectors)}</p>` : ''}</div>${
    fact ? `<div class="card dyk"><div class="kicker">Did you know?</div><p>${esc(fact)}</p></div>` : ''
  }`;
}

function dayPage(s, prev, next) {
  const d = longDate(s.date);
  // Unique, search-friendly title/description per day: theme name + the six answers.
  const themeShort = shortTheme(s.themeAnswer);
  const title = themeShort
    ? `DailyT Answers ${shortDate(s.date)}: ${themeShort} (Theme + All 6)`
    : `DailyT Answers for ${shortDate(s.date)}: The Theme + All 6 Answers`;
  const answers = s.questions.map((q) => q.answer).filter(Boolean).join(', ');
  const description = clip(
    answers
      ? `DailyT answers for ${shortDate(s.date)}: ${answers}.${themeShort ? ` Hidden theme: ${themeShort}.` : ''}`
      : `Every answer to the DailyT puzzle for ${d}, plus the hidden theme that connects them.`,
    158
  );
  const body = `<div class="kicker">${esc(d)}</div>
<h1>DailyT answers for ${esc(shortDate(s.date))}</h1>
<p class="lead">All six questions with the right answers marked, then the hidden theme that ties them together. Today's puzzle is waiting for you.</p>
<div class="row" style="justify-content:flex-start;margin:4px 0 22px"><a class="btn" href="${PLAY_URL}">Play today's puzzle first &rarr;</a></div>
${answerBlock(s)}
${playCta('Think you can beat today\'s puzzle?')}
${hardestLink}
<nav class="pn">${prev ? `<a href="/answers/${prev}/">&larr; ${esc(shortDate(prev))}</a>` : '<span></span>'}${
    next ? `<a href="/answers/${next}/">${esc(shortDate(next))} &rarr;</a>` : '<a href="/">All answers &rarr;</a>'
  }</nav>`;
  const jsonld = {
    '@context': 'https://schema.org',
    '@type': 'Article',
    headline: title,
    datePublished: s.date,
    publisher: { '@type': 'Organization', name: 'Beitou Roots, Inc.' },
    mainEntityOfPage: `${SITE_URL}/answers/${s.date}/`,
  };
  return page({ title, description, path: `/answers/${s.date}/`, body, jsonld });
}

// Today's puzzle: a teaser only. No hints, no answers, nothing from today's set.
const liveCard = () => `<div class="card live"><div class="kicker"><span class="dot"></span>Live now</div>
<div class="big">Today's DailyT is live</div>
<p>6 questions. 1 hidden theme. No hints here, just bragging rights.</p>
<div class="row" style="justify-content:flex-start;margin-top:16px"><a class="btn" href="${PLAY_URL}">Play today's DailyT</a></div>
<p class="next">Next puzzle in <span id="cd">--:--:--</span></p></div>
<script>(function(){var el=document.getElementById('cd');function t(){var n=new Date(),m=new Date(n);m.setHours(24,0,0,0);var s=Math.max(0,Math.floor((m-n)/1000));el.textContent=[Math.floor(s/3600),Math.floor(s%3600/60),s%60].map(function(x){return String(x).padStart(2,'0')}).join(':')}t();setInterval(t,1000)})();</script>`;

const hardestLink = `<a class="card promo-link" href="/hardest/"><b>The hardest DailyT questions ever</b><span>See the list &rarr;</span></a>`;

function hardestPage(rows) {
  const title = 'The Hardest DailyT Questions Ever (Ranked)';
  const description = 'The DailyT trivia questions the fewest players got right, ranked. Can you beat them?';
  const items = rows
    .map(
      (r) => `<li><div class="pctbig">${r.pct}%<small>got it</small></div><div><p class="q">${esc(r.text)}</p><span class="a">${esc(
        r.answer
      )}</span><div class="meta"><a href="/answers/${r.date}/">${esc(shortDate(r.date))} puzzle: ${esc(r.theme)}</a></div></div></li>`
    )
    .join('');
  const body = `<div class="kicker">Hall of pain</div>
<h1>The hardest DailyT questions ever</h1>
<p class="lead">Ranked by the share of players who got them right. Lowest first. How many would you have nailed?</p>
<div class="card"><ol class="hard">${items}</ol></div>
${playCta('Think you would have got them? Prove it today.')}`;
  return page({ title, description, path: '/hardest/', body });
}

function indexPage({ today, latest, archive }) {
  const title = latest
    ? `DailyT Answers for ${shortDate(latest.date)}: The Theme + Every Past Puzzle`
    : 'DailyT Answers: Every Past Puzzle';
  const description = `The hidden theme and all six answers for yesterday's DailyT, plus the full archive of past puzzles. Today's puzzle stays spoiler-free.`;
  const body = `<div class="kicker">${esc(longDate(today))}</div>
<h1>DailyT answers</h1>
<p class="lead">Every finished DailyT puzzle, theme and all. Today's stays a secret until tomorrow.</p>
${liveCard()}
${latest ? `<h2>Yesterday's answers (${esc(shortDate(latest.date))})</h2>${answerBlock(latest)}` : ''}
${hardestLink}
<h2>Past puzzles</h2>
<ul class="archive">${archive
    .map((s) => `<li><a href="/answers/${s.date}/"><small>${esc(shortDate(s.date))}</small><span>${esc(s.themeAnswer)}</span></a></li>`)
    .join('')}</ul>`;
  const jsonld = { '@context': 'https://schema.org', '@type': 'WebSite', name: 'DailyT Answers', url: SITE_URL };
  return page({ title, description, path: '/', body, jsonld });
}

// ---------- build ----------

async function main() {
  const today = process.env.TODAY || todayLA();
  const sets = byDate(await loadSets(today));

  // Finished days only: strictly before today.
  const past = [...sets.values()]
    .filter((s) => s.date >= ARCHIVE_START && s.date < today)
    .sort((a, b) => (a.date < b.date ? -1 : 1));


  if (existsSync(OUT)) rmSync(OUT, { recursive: true });
  mkdirSync(OUT, { recursive: true });

  past.forEach((s, i) => {
    const dir = join(OUT, 'answers', s.date);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'index.html'), dayPage(s, past[i - 1]?.date, past[i + 1]?.date));
  });

  const newestFirst = [...past].reverse();
  writeFileSync(
    join(OUT, 'index.html'),
    indexPage({ today, latest: newestFirst[0], archive: newestFirst.slice(1) })
  );

  const hardest = past
    .filter((s) => s.date >= HARDEST_FROM && s.players >= HARDEST_MIN_PLAYERS)
    .flatMap((s) =>
      s.questions.map((q) => ({
        date: s.date,
        theme: s.themeAnswer,
        text: q.text,
        answer: q.answer,
        pct: Math.round((q.correctCount / s.players) * 100),
      }))
    )
    .filter((r) => r.pct >= 0 && r.pct <= 100)
    .filter((r) => !HARDEST_EXCLUDE.some((x) => x.date === r.date && x.answer === r.answer))
    .sort((a, b) => a.pct - b.pct || (a.date < b.date ? 1 : -1))
    .slice(0, HARDEST_COUNT);
  mkdirSync(join(OUT, 'hardest'), { recursive: true });
  writeFileSync(join(OUT, 'hardest', 'index.html'), hardestPage(hardest));

  const urls = ['/', '/hardest/', ...past.map((s) => `/answers/${s.date}/`)];
  writeFileSync(
    join(OUT, 'sitemap.xml'),
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls
      .map((u) => `<url><loc>${SITE_URL}${u}</loc>${u === '/' ? `<lastmod>${today}</lastmod>` : ''}</url>`)
      .join('\n')}\n</urlset>\n`
  );
  writeFileSync(join(OUT, 'robots.txt'), `User-agent: *\nAllow: /\nSitemap: ${SITE_URL}/sitemap.xml\n`);
  writeFileSync(join(OUT, '404.html'), page({ title: 'Not found · DailyT Answers', description: 'Page not found.', path: '/404', body: `<h1>Wrong answer.</h1><p class="lead">That page doesn't exist.</p><a class="btn" href="/">Back to DailyT Answers</a>` }));

  // Hard spoiler guard: nothing dated today or later may ever be published.
  if ([...sets.keys()].some((d) => d >= today)) throw new Error('Spoiler guard: a puzzle dated today or later was loaded.');

  console.log(`Built ${past.length} answer pages. Today=${today}. No content from today's puzzle.`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
