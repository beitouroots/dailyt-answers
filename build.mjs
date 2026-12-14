// DailyT Answers: static site builder.
// Reads public DailyT question sets from Firestore (read-only, public rules),
// then writes a static site to ./site:
//   /index.html                 today's hints + yesterday's answers + archive
//   /answers/YYYY-MM-DD/        one page per finished day (full answers)
//   /sitemap.xml, /robots.txt
//
// Spoiler rule (the whole point of this file):
//   * Answers are only ever written for days strictly BEFORE "today".
//   * "Today" = the current date in America/Los_Angeles at build time.
//   * The cron runs at 12:05 UTC, when the previous day has ended in every timezone.
//   * Today's page shows letter-pattern hints only. It never reads seriesTitle,
//     todayTheme, correct answers as text, or anything that names the theme.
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
    themeExplainer: str(f.todayTheme),
    category: str(f.primaryCategory),
    players: num(f.playerCount),
    questions: arr(f.questions).map((q, i) => {
      const m = map(q);
      return {
        text: str(m.text),
        answer: str(m.correctAnswer),
        correctCount: num(correct[String(i)]),
      };
    }),
  };
}

async function loadSets(today) {
  if (process.env.FIXTURE) {
    return JSON.parse(readFileSync(process.env.FIXTURE, 'utf8')).map(parseSet);
  }
  // Public rules allow listing only active sets dated today or earlier,
  // so the query must filter on both (needs the composite index active ASC + date ASC).
  const body = {
    structuredQuery: {
      from: [{ collectionId: 'dailyt_question_sets' }],
      where: {
        compositeFilter: {
          op: 'AND',
          filters: [
            { fieldFilter: { field: { fieldPath: 'active' }, op: 'EQUAL', value: { booleanValue: true } } },
            { fieldFilter: { field: { fieldPath: 'date' }, op: 'LESS_THAN_OR_EQUAL', value: { stringValue: today } } },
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

// "Bravo Zulu" -> "B _ _ _ _   Z _ _ _". Keeps digits and punctuation, hides letters after the first.
function letterPattern(answer) {
  return answer
    .split(/\s+/)
    .filter(Boolean)
    .map((word) =>
      [...word]
        .map((ch, i) => (/\p{L}/u.test(ch) ? (i === 0 ? ch.toUpperCase() : '_') : ch))
        .join(' ')
    )
    .join('   ');
}

const wordCount = (s) => s.replace(/\p{Extended_Pictographic}/gu, '').split(/[\s:]+/).filter(Boolean).length;

const pct = (n, d) => (d > 0 ? Math.round((n / d) * 100) : null);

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
ol.qs li{counter-increment:q;display:grid;grid-template-columns:36px 1fr;gap:12px;padding:16px 0;border-top:1px solid var(--line)}
ol.qs li:first-child{border-top:0}
ol.qs li::before{content:counter(q);display:grid;place-items:center;width:32px;height:32px;border-radius:50%;background:var(--chip);color:var(--brand);font-weight:900}
.q{margin:0 0 6px}
.a{font-weight:850;font-size:18px}
.stat{color:var(--muted);font-size:13px;margin-left:6px;font-weight:600}
details{border-top:1px solid var(--line);padding:12px 0}
details:first-of-type{border-top:0}
summary{cursor:pointer;font-weight:750;list-style:none;display:flex;justify-content:space-between;align-items:center}
summary::-webkit-details-marker{display:none}
summary::after{content:"Show hint";font-size:13px;color:var(--brand);font-weight:800}
details[open] summary::after{content:"Hide"}
.pattern{font:700 20px/1.4 ui-monospace,"SF Mono",Menlo,monospace;letter-spacing:.06em;margin-top:8px;word-break:break-word}
.cta{text-align:center;padding:26px 20px}
.cta p{margin:0 0 14px;font-weight:700}
.row{display:flex;gap:10px;justify-content:center;flex-wrap:wrap}
ul.archive{list-style:none;padding:0;margin:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:10px}
ul.archive a{display:block;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:12px 14px;text-decoration:none;color:var(--ink)}
ul.archive small{display:block;color:var(--muted);font-weight:600}
ul.archive span{font-weight:750}
nav.pn{display:flex;justify-content:space-between;gap:12px;margin-top:24px}
footer{margin-top:48px;color:var(--muted);font-size:13px;text-align:center}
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

function answerBlock(s) {
  const items = s.questions
    .map((q) => {
      const p = pct(q.correctCount, s.players);
      return `<li><div><p class="q">${esc(q.text)}</p><span class="a">${esc(q.answer)}</span>${
        p !== null && s.players >= 5 ? `<span class="stat">${p}% got it</span>` : ''
      }</div></li>`;
    })
    .join('');
  // todayTheme repeats the title, then lists the links in parentheses: show just the links.
  const links = (s.themeExplainer.match(/\(([^)]+)\)\s*$/) || [])[1];
  return `<div class="card theme"><div class="kicker">The theme</div><div class="big">${esc(s.themeAnswer)}</div>${
    links ? `<p>The links: ${esc(links)}</p>` : ''
  }</div>
<div class="card"><ol class="qs">${items}</ol></div>`;
}

function dayPage(s, prev, next) {
  const d = longDate(s.date);
  const title = `DailyT Answers for ${shortDate(s.date)}: The Theme + All 6 Answers`;
  const description = `Every answer to the DailyT puzzle for ${d}, plus the hidden theme that connects them.`;
  const body = `<div class="kicker">${esc(d)}</div>
<h1>DailyT answers for ${esc(shortDate(s.date))}</h1>
<p class="lead">Here's the hidden theme and all six answers. Today's puzzle is waiting for you.</p>
${answerBlock(s)}
${playCta('Think you can beat today\'s puzzle?')}
<nav class="pn">${prev ? `<a href="/answers/${prev}/">&larr; ${esc(shortDate(prev))}</a>` : '<span></span>'}${
    next ? `<a href="/answers/${next}/">${esc(shortDate(next))} &rarr;</a>` : '<a href="/">Today\'s hints &rarr;</a>'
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

// Today's hints. Deliberately receives ONLY what it may show: answer letter patterns and a theme word count.
function hintsBlock(hints) {
  const qs = hints.patterns
    .map(
      (p, i) => `<details><summary>Question ${i + 1}</summary><div class="pattern">${esc(p)}</div></details>`
    )
    .join('');
  return `<div class="card">${qs}<details><summary>The theme</summary><div class="pattern" style="font-size:16px;font-family:inherit;letter-spacing:0">${hints.themeWords} words, starting with &ldquo;${esc(
    hints.themeFirst
  )}&rdquo;</div></details></div>`;
}

function indexPage({ today, todayHints, latest, archive }) {
  const title = `DailyT Hints Today (${shortDate(today)}) + Yesterday's Answers`;
  const description = `Stuck on today's DailyT? Get a letter hint for each question without spoiling it, plus yesterday's full answers and theme.`;
  const body = `<div class="kicker">${esc(longDate(today))}</div>
<h1>Today's DailyT hints</h1>
<p class="lead">One letter at a time, no spoilers. Tap a question to see its first letter and length.</p>
${todayHints ? hintsBlock(todayHints) : `<div class="card">Today's hints are on their way.</div>`}
${playCta('Got it? Go lock in your answers.')}
${latest ? `<h2>Yesterday's answers (${esc(shortDate(latest.date))})</h2>${answerBlock(latest)}` : ''}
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

  const todaySet = sets.get(today);
  const todayHints = todaySet
    ? {
        patterns: todaySet.questions.map((q) => letterPattern(q.answer)),
        themeWords: wordCount(todaySet.themeAnswer.split(':')[0]),
        themeFirst: (todaySet.themeAnswer.trim()[0] || '').toUpperCase(),
      }
    : null;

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
    indexPage({ today, todayHints, latest: newestFirst[0], archive: newestFirst.slice(1) })
  );

  const urls = ['/', ...past.map((s) => `/answers/${s.date}/`)];
  writeFileSync(
    join(OUT, 'sitemap.xml'),
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls
      .map((u) => `<url><loc>${SITE_URL}${u}</loc>${u === '/' ? `<lastmod>${today}</lastmod>` : ''}</url>`)
      .join('\n')}\n</urlset>\n`
  );
  writeFileSync(join(OUT, 'robots.txt'), `User-agent: *\nAllow: /\nSitemap: ${SITE_URL}/sitemap.xml\n`);
  writeFileSync(join(OUT, '404.html'), page({ title: 'Not found · DailyT Answers', description: 'Page not found.', path: '/404', body: `<h1>Wrong answer.</h1><p class="lead">That page doesn't exist.</p><a class="btn" href="/">Today's hints</a>` }));

  // Hard spoiler guard: the hints block must never contain today's theme or any of today's answers.
  // (Everything else on the page comes from finished days by construction.)
  if (todaySet) {
    const hintsHtml = hintsBlock(todayHints);
    const leaks = [todaySet.themeAnswer, todaySet.themeExplainer, ...todaySet.questions.map((q) => q.answer)]
      .filter((t) => t && t.length > 1 && hintsHtml.includes(esc(t)));
    if (leaks.length) throw new Error(`Spoiler guard: today's answers leaked into the hints: ${leaks.join(' | ')}`);
    if (past.some((s) => s.date >= today)) throw new Error('Spoiler guard: an answer page was built for today or later.');
  }

  console.log(`Built ${past.length} answer pages. Today=${today}. Hints for today: ${todayHints ? 'yes' : 'no'}.`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
