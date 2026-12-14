# DailyT Answers

Daily answer pages for DailyT, published at **answers.dailytgame.com**.
Engine 2 ("Search pages") of the DailyT 90-day growth plan.

## What it does

Every day at 4:05 AM Pacific, a GitHub Action:

1. Reads the public DailyT puzzle sets from Firestore (read-only, no keys).
2. Builds a static site:
   - **Home page:** a "today's puzzle is live" teaser (Play button + countdown, no hints) and yesterday's full answers.
   - **`/answers/YYYY-MM-DD/`:** one page per finished day with the theme and all six answers.
   - `sitemap.xml` and `robots.txt` for Google.
3. Publishes it to GitHub Pages.

Nothing to run by hand. No secrets.

## Spoiler rules (enforced in `build.mjs`)

- Answer pages are built only for days **before** today (Pacific time).
- Today's puzzle is never loaded at all: the query only asks for dates before today. If anything dated today or later ever slips in, the build fails and the live site stays as it was.
- No hints for today's puzzle (multiple choice makes letter hints a giveaway; decided Dec 13, 2026).
- Future puzzle sets are never shown.

## Files

| File | Purpose |
| --- | --- |
| `build.mjs` | The whole builder. No dependencies. |
| `.github/workflows/daily.yml` | Daily schedule + publish. (On the Mac it's saved as `github-workflow-daily.yml`.) |
| `fixtures/sample.json` | Sample data for local testing only. |

## Local test

```
FIXTURE=fixtures/sample.json TODAY=2026-12-13 node build.mjs
open site/index.html
```

## One-time setup

1. Repo `beitouroots/dailyt-answers` with these files.
2. Settings → Pages → Source: **GitHub Actions**. Custom domain: `answers.dailytgame.com`. Tick **Enforce HTTPS** once the certificate issues.
3. Porkbun DNS for dailytgame.com: **CNAME** `answers` → `beitouroots.github.io`.
4. Google Search Console (`sc-domain:dailytgame.com` already verified): submit `https://answers.dailytgame.com/sitemap.xml`.
