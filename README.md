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

[`/admin/`](https://patmendus.com/admin/) opens with **Sign in with Google**. Access is enforced by Firebase, not by
the page: [`admin/firestore.rules`](admin/firestore.rules) lets only the owner's account (by UID) read private data or
change the featured picks. The web config in [`assets/firebase-config.js`](assets/firebase-config.js) is public by
design. Signing in with any other account shows the rules with that account's UID filled in, which is how the owner
sets them up the first time.

- **Private tools**: grouped links to Pat's own tools (personal finance apps and the like), stored in the owner-only
  Firestore doc `private/tools` as `{ list: [{ name, url, group?, note? }] }`, never in this repo. Add one with
  "Add tool" (https links only). A link only hides where a tool is; the tool still needs its own sign-in.
- **Featured**: pick and order exactly three visible projects. Saving writes `public/featured` (`{ slugs: [3] }`,
  readable by anyone, writable only by the owner, and the rules reject anything but three). The projects page reads
  it over Firestore's REST API on load, so the change is live at once; if Firebase can't be reached it falls back to
  the `featured` flags in `data/projects.json`, which [`sync-featured.mjs`](scripts/sync-featured.mjs) copies from
  Firestore on every card sync.
- **All projects**: show or hide, add, edit, reorder and remove projects, upload icons, and preview each card.
  A card whose summary syncs from a README shows its summary and description read-only; untick
  "Keep the summary in sync with the project's README" to write them by hand instead. Publishing makes one commit to
  `main` through the GitHub API, which redeploys the site.

- **Finance** ([`/admin/finance/`](https://patmendus.com/admin/finance/)): the contract income target, cash, savings and
  household ledgers, plus Spending (monthly spending, categories, merchants, calendar, cash flow, subscriptions, bills,
  budget) and Accounts (accounts, investments, debt) tabs. The page holds no numbers. It reads one JSON snapshot from the owner-only doc `private/finance`
  (the previous one is kept in `private/finance_prev`); the format is documented at the top of
  [`admin/finance/finance.js`](admin/finance/finance.js) and [`widgets.js`](admin/finance/widgets.js). Budget limits
  are edited on the page and saved to `private/finance_budgets`. "Update numbers" copies a request for Claude, which reads
  the owner's linked accounts and replies with a new snapshot to paste back. The existing `private/{doc}` rule
  already covers both docs.

All projects needs a [fine-grained GitHub token](https://github.com/settings/personal-access-tokens/new) limited to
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

## Run locally

Any static server works, for example `python -m http.server` from the repo root.
