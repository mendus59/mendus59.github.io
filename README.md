# mendus59.github.io

Pat Mendus's project showcase, served by GitHub Pages at <https://patmendus.com/> (custom domain, set in the repo's Pages settings and recorded in `CNAME`; <https://mendus59.github.io/> redirects there).

Plain HTML, CSS and JavaScript with no build step. The project cards are generated from
[`data/projects.json`](data/projects.json).

## Adding a project

Add an entry to `data/projects.json`:

| Field | Meaning |
| --- | --- |
| `slug` | Short id, also the card's `#anchor` |
| `name`, `tagline` | Card title and one-line summary |
| `category` | Id of the section the card is listed under, from `data/categories.json` (whose order is the page's section order). Cards without a known one go under "Other projects" |
| `description` | A few short sentences, one per bullet |
| `icon` | Path to a square image under `assets/icons/` |
| `skills` | Broad skills (kept in the data; no longer shown as filters) |
| `stack` | Specific tools and libraries |
| `links` | Buttons; mark the main one `"primary": true` |
| `private` | Optional. `true` shows a "Private" badge; give no source link |
| `hidden` | Optional. `true` keeps the entry in the file but off the public page |
| `featured` | Optional. Fallback for the three Featured cards at the top, used when Firestore can't be reached; set from the admin's Featured tab by the card sync. Every project, featured or not, is also a compact row under its category |
| `summarySync` | Optional. `false` stops the README sync for this card, so `tagline` and `description` stay as written here |
| `iconSync` | Optional. `false` keeps `icon` as set here instead of following the project's own icon |
| `linkSync` | Optional. `false` stops links being added or repointed automatically |
| `autoHidden` | Set by discovery on a card hidden only because it had no live site; the sync shows it once it has one |
| `screenshot` | Optional. Path to a 16:10 screenshot under `assets/screenshots/`, shown at the top of the card (kept current by the card sync) |
| `screenshotSync` | Optional. `false` keeps `screenshot` as set here instead of following the project's README |
| `readme` | Optional. `"owner/repo"` to sync the summary from a repo other than the card's GitHub source link |

## Keeping cards current

Every six hours (and on demand from the Actions tab), [`sync-summaries.yml`](.github/workflows/sync-summaries.yml)
refreshes each card from the repo in its GitHub source link, commits to `main` if anything changed, and redeploys
the site. Order, tags and the name are never touched, and a card is only ever shown automatically when discovery
hid it for having no live site (`autoHidden`), so admin-panel settings are kept.

| What | Where it comes from | Script | Opt out |
| --- | --- | --- | --- |
| Summary and bullets | The README's `site-summary` section (below) | [`sync-summaries.mjs`](scripts/sync-summaries.mjs) | `summarySync: false` |
| Icon | A file the README names with `<!-- site-icon: path/in/repo.svg -->`, else a browser extension's root `manifest.json` icon, else the live app's SVG favicon, web-manifest icon or apple-touch-icon (PNGs must be square and at least 128px). Saved as `assets/icons/<slug>.<ext>` | [`sync-cards.mjs`](scripts/sync-cards.mjs) | `iconSync: false` (set automatically when you upload an icon in the admin panel) |
| Screenshot | The image the README names with `<!-- site-screenshot: docs/screenshot.jpg -->` (JPEG, PNG or WebP, at most 1 MB), saved as `assets/screenshots/<slug>.<ext>`. See [Screenshots](#screenshots) | `sync-cards.mjs` | `screenshotSync: false` |
| Live site | The repo's GitHub Pages site or homepage, added as the main button when the card only has GitHub links | `sync-cards.mjs` | `linkSync: false` |
| Downloads | GitHub releases: a download link whose file is gone is repointed to the newest release with that file type (in the `apps/` pages too), and a new file type (`.apk`, `.exe`/`.msi`, `.dmg`, `.AppImage`/`.deb`) gets a button | `sync-cards.mjs` | `linkSync: false` |
| Store pages | Chrome Web Store, Google Play, App Store, Firefox and Edge add-on links anywhere in the README | `sync-cards.mjs` | `linkSync: false` |

Links are only added or repointed, never removed; anything that looks broken (a Pages site that was turned off,
a download with no replacement) is listed as a warning in the run's summary. Release links that use a rolling tag
(like `releases/download/latest/app.apk`) always serve the newest build without any change here.

### The README summary section

```markdown
<!-- site-summary:start -->
One-line summary, plain text, at most 160 characters.

- One to six short bullets.
- Links and bold are stripped; nothing may follow the bullets.
<!-- site-summary:end -->
```

If a README has no section, or it is malformed, the card keeps its current text and the run's summary shows a
warning. Cards with `summarySync: false`, or without a GitHub source link, are written by hand (in the admin
panel or here). To check a README locally: `node scripts/sync-summaries.mjs --check path/to/README.md`.

Each project repo has a `Site summary` workflow that checks the section on every pull request, and a
`CLAUDE.md` note asking for the section to be updated whenever user-facing features change.

### Screenshots

Each project repo keeps a screenshot of its live app at `docs/screenshot.jpg`, shows it in its README and
names it for the card sync:

```markdown
<!-- site-screenshot: docs/screenshot.jpg -->
![MyApp](docs/screenshot.jpg)
```

The project's `Screenshot` workflow retakes it whenever a new version goes out: after each successful Pages
deploy started by a push (not the scheduled data refreshes), on each published release, and on demand from the
Actions tab. It calls the shared [`project-screenshot.yml`](.github/workflows/project-screenshot.yml), which opens
the live page at 1280×800 in the runner's Chrome with [`capture-screenshot.mjs`](scripts/capture-screenshot.mjs)
and commits the JPEG to the project's default branch only when more than 2% of its pixels changed, so clocks and
animations don't pile images into the repo's history. It uploads no artifacts. A caller can pass `prepare`
(JavaScript run on the page first, for example to open a demo), `wait` or `path`.

To retake one by hand, run `node scripts/capture-screenshot.mjs --url <live url> --out docs/screenshot.jpg`
from a folder with `playwright` installed.

## New projects

Once a day (and on demand from the Actions tab, with an optional dry run),
[`discover-projects.yml`](.github/workflows/discover-projects.yml) runs
[`scripts/discover-projects.mjs`](scripts/discover-projects.mjs), which lists the owner's public repos and adds
a card for each one that no card links to yet, then commits to `main` and redeploys the site. Forks, archived
repos, this site's repo and anything named in [`data/discover-ignore.json`](data/discover-ignore.json) (a list
of repo names) are skipped.

- A repo with a GitHub Pages site or a homepage gets a visible card whose main button opens it, plus a Source link.
- A repo with neither is added with `hidden: true` (and `autoHidden: true`, so the card sync shows it once it gets a live site), so it can be checked, given a Pages or install page, and shown
  from the admin panel.
- The summary comes from the README's site-summary section (then the card sync keeps it current), or the
  repo's GitHub description if there is none. Skills and stack come from the repo's languages and topics, and the
  card gets a generated monogram icon in `assets/icons/<slug>.svg`, which the card sync swaps for the app's own icon once it finds one.

To drop a discovered card for good, hide it, or remove it and add the repo's name to `data/discover-ignore.json`,
since a removed card comes back on the next run.

## Admin panel

**Where the admin is served (since Dec 2026):** from Firebase Hosting at https://admin.patmendus.com, its own origin, so none of the project sites on patmendus.com/<repo>/ can read its sign-in. `.github/workflows/admin-hosting.yml` publishes `admin/`, `assets/` and `data/` there (`scripts/admin-hosting/deploy.mjs`, no npm packages; the service account needs the Firebase Hosting Admin role) with frame-blocking, HSTS and no-sniff headers. Once that address answers, `pages.yml` publishes redirects in place of the old patmendus.com/admin/ pages and swaps `assets/nav.js` for `assets/admin-moved.js`, which forgets the admin's old sign-in on patmendus.com.

[`/admin/`](https://admin.patmendus.com/admin/) opens with **Sign in with Google**. Every admin page shares one nav bar pinned to the top (`.admin-nav` in each page, marked by
[`admin/nav.js`](admin/nav.js)); to add a page, add a link there on each admin page. Access is enforced by Firebase, not by
the page: [`admin/firestore.rules`](admin/firestore.rules) lets only the owner's account (by UID) read private data or
change the featured picks. The web config in [`assets/firebase-config.js`](assets/firebase-config.js) is public by
design. Signing in with any other account shows the rules with that account's UID filled in, which is how the owner
sets them up the first time.

- **Dashboard** (the default tab, meant as the browser's new-tab page): a search bar (Google by default; DuckDuckGo,
  Bing, Brave, Kagi, Perplexity or any `https://…%s` address under Customize) and widgets that can be added, removed,
  made wide or narrow, and dragged into any order: clock, weather (Open-Meteo, no key), bookmarks, notes, private
  tools and the [daily brief](#daily-brief). Layout and settings live in the owner-only Firestore doc `private/dashboard`; private tool links stay in
  `private/tools` as `{ list: [{ name, url, group?, note? }] }`, never in this repo. A tool link only hides where a
  tool is; the tool still needs its own sign-in. [`extensions/new-tab/`](extensions/new-tab/) is a no-permission
  Chrome/Edge extension that opens the dashboard in every new tab.
- **Projects**, top: **Featured**. Pick and order exactly three visible projects. Saving writes `public/featured` (`{ slugs: [3] }`,
  readable by anyone, writable only by the owner, and the rules reject anything but three). The projects page reads
  it over Firestore's REST API on load, so the change is live at once; if Firebase can't be reached it falls back to
  the `featured` flags in `data/projects.json`, which [`sync-featured.mjs`](scripts/sync-featured.mjs) copies from
  Firestore on every card sync.
- **Projects**, below: **All projects**. Show or hide, add, edit, reorder and remove projects, upload icons, and preview each card.
  A card whose summary syncs from a README shows its summary and description read-only; untick
  "Keep the summary in sync with the project's README" to write them by hand instead. Publishing makes one commit to
  `main` through the GitHub API, which redeploys the site.

- **Finance** ([`/admin/finance/`](https://admin.patmendus.com/admin/finance/)): contract income target, spending, accounts
  and settings. See [Finance dashboard](#finance-dashboard).
- **Gmail** ([`/admin/gmail/`](https://admin.patmendus.com/admin/gmail/)): unsubscribe from promotions and/or notifications,
  archive or trash old clutter, find big emails, and a daily receipt scan for the finance tab. See [Gmail tools](#gmail-tools).
- **Work Log** ([`/admin/worklog/`](https://admin.patmendus.com/admin/worklog/)): contracting gigs, their timesheet
  templates, daily time, and one-click timesheets. See [Work Log](#work-log).

Editing the project list needs a [fine-grained GitHub token](https://github.com/settings/personal-access-tokens/new) limited to
this repository with **Contents: Read and write**. It is pasted once, saved in the owner-only Firestore doc
`private/github` (so any device picks it up after Google sign-in), kept in memory while the page is open, and only
sent to `api.github.com` (the admin page's Content-Security-Policy allows nothing else). "Disconnect GitHub" deletes
the saved copy. Hidden projects are still in the public JSON file, so don't put anything secret in one.

### First-time Firebase setup

1. In the [Firebase console](https://console.firebase.google.com/), add a project (no Analytics needed).
2. Authentication → Get started → Google → Enable; Settings → Authorized domains → add `patmendus.com`.
3. Firestore Database → Create database (production mode).
4. Project settings → Your apps → Web → register, and put the `firebaseConfig` values in `assets/firebase-config.js`.
5. Open `/admin/`, sign in with Google, copy the rules it shows into Firestore → Rules, Publish, then "Check again".

## Finance dashboard

`/admin/finance/` is private: the page holds no numbers, and everything it shows comes from owner-only Firestore docs.

- **Sync**: [`finance-sync.yml`](.github/workflows/finance-sync.yml) runs [`scripts/finance/sync.mjs`](scripts/finance/sync.mjs)
  every morning and when Settings → **Sync now** starts it. It reads every linked bank through Plaid and writes
  `private/fin_accounts`, `private/fin_tx_YYYY-MM` (24 months), `private/fin_debts`, `private/fin_index`, `private/fin_status` and one balance per account per day in
  `private/fin_balances` (for the net worth history). Plaid access tokens live in `secret/plaid`, which no rule allows, so only the workflow's
  service account can read it. The workflow log prints step names and Plaid error codes only, since this repo is public.
- **Rules**: Settings saves the Contract Income Target rules and each account's role (personal, joint, partner's,
  savings) to `private/finance_config`. [`model.js`](admin/finance/model.js) turns the synced data plus those rules into
  everything on the page, in the browser, so a rule change shows at once. Budget limits are in `private/finance_budgets`. Manual
  accounts (loans and assets Plaid can't reach) are part of the rules; a loan's payments are found in the synced
  transactions by text, and [`networth.js`](admin/finance/networth.js) estimates its balance and payoff.
- **Linking a bank**: [`link.html`](admin/finance/link.html) asks the workflow for a Plaid Link token
  (`private/plaid_link`), opens Plaid Link, saves the public token, and starts the workflow again to exchange it and sync.
  It is also the OAuth return page for banks that sign in on their own site.
- Before any bank is linked, a hand-pasted snapshot (`private/finance`) can fill the Contract target tab.

**Compensation tab** (`#comp`): annual comp reviews (salary, bonus, LTI, special awards), typed in or read from an
uploaded statement PDF/photo in the browser (`comp-read.js`), compared year over year and against CPI-U, with RSU
vesting valued from a tracked stock and a projection (`comp-calc.js`, `comp.js`). Reviews live in `private/fin_comp`.
The Finance sync workflow's "Market data" step (`scripts/finance/market.mjs`, also `task: market`) saves free CPI
(FRED, BLS fallback) and daily closes (Yahoo chart data) for tracked tickers to `private/fin_market`. No keys needed.

**Investments tab** (`#investments`): how each holding and account is performing. The sync saves every holding Plaid
reports (shares, price, value, cost basis) plus two years of investment transactions to `private/fin_holdings`, and each
holding's value once a day to `private/fin_hold_YYYY`; the Market data step saves two years of daily closes for those
tickers and SPY to `private/fin_prices`. [`investments.js`](admin/finance/investments.js) charts value against money
added for any period, account or single holding: recorded days come from `private/fin_balances` / `fin_hold_YYYY`, earlier
days are rebuilt from today's shares, the transactions and each day's close. The asset-mix breakdown and growth
projection sit below it.

**Refinance tab** (`#refi`): should the house be refinanced, and when. The current loan is typed in, read from an
uploaded mortgage statement in the browser (`refi-read.js`), or filled from the linked mortgage account, the manual
house loan and the 1098s. Each loan type (30/20/15-year conventional, FHA, VA, USDA, jumbo, lender quotes, and a
pay-down-and-recast option) is compared on monthly payment, total cost, payoff date and break-even (`refi-calc.js`,
`refi.js`), with a verdict at the top a mortgage insurance section (when PMI/MIP can come off: 80%/78% of original value, new appraisal at 75%/80% of today's value, FHA/USDA refinance, pay-down amount), and a timing outlook from Treasury yields, Fed, inflation and jobs data. The loan
and plan live in `private/fin_refi`. The workflow's "Rate data" step (`scripts/finance/rates.mjs`, also `task: rates`)
saves free FRED series (Freddie Mac PMMS, Optimal Blue rate indexes, DGS10, DGS2, DFF, T5YIE, CPI, UNRATE) to
`private/fin_rates`. No keys needed.

**Cost of living tab** (`#col`): what class the household is in and where its lifestyle goes furthest. It reads the
house's address in Settings (ZIP → metro), pay from the Compensation tab, contract and other income and household
spending (`snapshot.household`, by Plaid category) from the bank sync, the last 1040 and W-2s, and the level from
Professional Development; it asks only for household size and the partner's income. Class follows Pew Research
(two-thirds to twice the median, incomes sized to 3 people): locally against the metro median, nationally after
dividing by the metro's price level. Spending is compared with BLS Consumer Expenditure averages priced for the metro;
every metro is ranked by lifestyle cost ÷ take-home pay, with pay moved to the same percentile of that metro's wages
for the occupation (`col-calc.js`, `col.js`). Choices live in `private/fin_col`. The public data is committed as
`admin/finance/col-data.json` and `col-zip.json`, built by `scripts/finance/col-data.mjs` (BEA, Census, BLS; no keys)
and refreshed each December by the "Cost of living data" workflow.

### Finance setup

1. Plaid: create an account at [dashboard.plaid.com](https://dashboard.plaid.com/), request Production access, and add
   `https://admin.patmendus.com/admin/finance/link.html` under Developers → API → Allowed redirect URIs.
2. Firebase console → Project settings → Service accounts → **Generate new private key**.
3. This repo → Settings → Secrets and variables → Actions:
   - Secrets: `PLAID_CLIENT_ID`, `PLAID_SECRET`, `FIREBASE_SERVICE_ACCOUNT` (the whole key file's JSON).
   - Variables: `PLAID_ENV` (`production` or `sandbox`; default production), `PLAID_REDIRECT_URI`
     (`https://admin.patmendus.com/admin/finance/link.html`).
   - Optional secret `RENTCAST_API_KEY` (free plan at [app.rentcast.io](https://app.rentcast.io/app/api)): estimates the value
     of a manual "House or property" account from its address, at most once a month per home.
   - Optional secrets `COINBASE_API_KEY_NAME` and `COINBASE_API_PRIVATE_KEY`: a read-only (View) ECDSA API key from
     [the Coinbase Developer Platform](https://portal.cdp.coinbase.com/access/api). The sync adds a Coinbase account
     valued at spot prices, since Plaid can't read Coinbase holdings.
4. Give the admin's GitHub token **Actions: Read and write** too, so the page can start the workflow.
5. Open `/admin/finance/` → Settings → **Link a bank** for each institution, then set each account's role and save the rules.

## Gmail tools

`/admin/gmail/` works on the owner's Gmail in two ways:

- **In the page** (Unsubscribe and Cleanup tabs): "Connect Gmail" asks Google for a one-hour `gmail.modify` token that stays
  in that browser tab. Senders are grouped by Gmail tab (Promotions vs Updates/Social/Forums) and unsubscribed through
  their `List-Unsubscribe` header: one-click POST, an unsubscribe email, or a link to open. Only the senders acted on
  are saved (`private/gmail_state`).
- **Daily receipt scan**: [`.github/workflows/gmail-sync.yml`](.github/workflows/gmail-sync.yml) runs
  [`scripts/gmail/sync.mjs`](scripts/gmail/sync.mjs) with a `gmail.modify` refresh token kept in `secret/gmail` (no browser can
  read it). It saves merchant, date, total and item names (parsed by [`admin/gmail/parse.js`](admin/gmail/parse.js)) to
  `private/fin_receipts`; the finance dashboard matches them to charges by amount and date and uses the items for
  categories. Needs the Gmail API enabled, the Firebase web OAuth client's ID saved on the page's Setup tab, and its
  secret in the `GMAIL_CLIENT_SECRET` repository secret. The Setup tab lists the steps.

## Work Log

[`/admin/worklog/`](https://admin.patmendus.com/admin/worklog/) keeps contract hours and fills in the timesheet template for
each pay period. Nothing about the work lives in this repository: gigs, logged time and timesheet records are in the
owner-only Firestore doc `private/worklog`, each uploaded template in `private/worklog_t_<id>` and every generated or
imported timesheet in `private/worklog_f_<id>` (the .xlsx as base64, so it can be downloaded again).

- **Gigs & templates**: add a company, your name as it goes on the sheet, the period style (half or full month, or
  2 or 4 weeks) and a default task, then upload its blank .xlsx template. The template's task rows are read from it.
  The cell map (which cells hold the name, dates, totals and day columns) defaults to the current template's layout and can
  be changed per template.
- **Log time**: date, start and end time (or just hours), task and an optional note; a day can hold several sessions,
  which add up to one day on the timesheet. A session that starts before 3 AM counts toward the day before (work after
  midnight belongs to that night). Times are picked from an hour list and a minute list; the Settings panel
  on Gigs & templates sets which minutes are offered (on the hour, every 30/15/10/5 minutes, or every minute). Hours that disagree with the times, or sessions that overlap, aren't saved.
  Notes can be pasted too (`1/7 10am-2pm, 9pm-11:30pm` or `2026-12-16 3.5h ...`). The top
  panel shows the next timesheet's short and long period with the hours in each; **Generate** fills the template and
  downloads it. Each worked day gets its own column with its date; hours land on the row whose label matches the
  task. Totals are rewritten as formulas and Excel recalculates on open.
- **Stats**: per year (or all years) the total hours, days, sessions, hours per day and per month, the busiest month,
  and the change against the same stretch of last year; hours by month with the average marked; the last 3 months and
  4 weeks against the ones before; a 12-week chart; hours by weekday and time of day; and month-by-month and
  year-by-year tables. Worked out in the browser from the logged time ([`stats.js`](admin/worklog/stats.js)).
- **Timesheets**: every generated or imported sheet, to download, regenerate from the log, or delete.
- **Import past timesheets**: reads filled-in sheets with the same cell map, adds their days to the log and keeps the
  files. If a sheet's header dates don't match its days, the file name (`Timesheet 4-16 to 4-30`) or the days decide.

The .xlsx handling ([`admin/worklog/xlsx.js`](admin/worklog/xlsx.js), [`zip.js`](admin/worklog/zip.js)) edits
the sheet's XML in place with the browser's own compression streams, so formatting survives and no library is needed.

## App status & usage

`/admin/apps/` is private and shows, for every app on the projects page (cards without `hidden`): site status,
app visits, GitHub repo traffic, commits, forks, stars, release downloads and Firebase user accounts.

- **Sync**: [`apps-sync.yml`](.github/workflows/apps-sync.yml) runs [`scripts/apps/sync.mjs`](scripts/apps/sync.mjs)
  daily and when the tab's **Refresh now** starts it. It writes `private/apps_status` (latest numbers) and
  `private/apps_hist_YYYY` (one entry per app per day, so GitHub's 14-day traffic window adds up to a long history).
  Settings saved on the page go to `private/apps_config`. The log shows step names and HTTP codes only.
- **Visits**: every app page and this site load the cookie-free [GoatCounter](https://www.goatcounter.com/) script for
  `patmendus.goatcounter.com`; each app is counted under its own path (apps on their own domain send `host/path`).
- **Firebase users**: the Firebase project is found in each app's live page (or set on the Settings tab). The sync
  counts accounts with the `FIREBASE_SERVICE_ACCOUNT` service account, which needs the **Firebase Authentication
  Viewer** role in each app's Google Cloud project. Only counts are saved, never emails or names.
- Secrets: `APPS_GITHUB_TOKEN` (fine-grained, all repositories, **Administration: Read-only**, for traffic) and
  `GOATCOUNTER_API_KEY` (GoatCounter API token with **Read statistics**). Variable `GOATCOUNTER_SITE` overrides the
  site code (default `patmendus`). Without them the sync still collects everything else.
- Local test without Firebase: `DRY_RUN=<folder> ONLY=<slug,slug> node scripts/apps/sync.mjs` writes the docs as JSON files.

## Daily brief

The dashboard's **Daily brief** widget shows yesterday's (Pacific) and overnight news that could affect an IAM / Okta integrations
role at Disney: job cuts, leadership, strategy and workforce news at Disney; Okta incidents, advisories and product
news; identity/SSO vulnerabilities and attacks; security incidents at Disney brands; and IAM vendor news. It costs
nothing to run and uses no AI.

- **Sync**: [`brief-sync.yml`](.github/workflows/brief-sync.yml) runs [`scripts/brief/sync.mjs`](scripts/brief/sync.mjs)
  every morning at 8 AM Pacific (with a backup run at 8:34, so it's ready by 9) and when the widget's **Run now** starts it (Actions → Daily brief → Run workflow also takes a date to
  rebuild an older day). Sources: Google News RSS searches, CISA's Known Exploited Vulnerabilities catalog, NVD
  (identity-related CVEs, CVSS 7+) and Okta's security advisories feed.
- **Scoring**: keyword rules in the script give each item a color (🟢 good, 🟡 possibly concerning, 🔴 pay attention,
  🔵 Disney but not the role), a category and a 1–10 impact. Near-duplicate headlines are merged. The brief keeps the
  top 5 by impact (every item above 8 when there are three or more of them), lists the rest under "More", and ends
  with a one-line bottom line. To tune it, edit `SEARCHES` and the rule lists at the top of the script.
- **Storage**: owner-only Firestore docs `private/brief_latest` and `private/brief_hist` (the last 60 days, for the
  widget's ‹ › buttons). It needs only the existing `FIREBASE_SERVICE_ACCOUNT` secret.
- Local test without Firebase: `DRY_RUN=<folder> BRIEF_DATE=YYYY-MM-DD node scripts/brief/sync.mjs`.

## Run locally

Any static server works, for example `python -m http.server` from the repo root.
