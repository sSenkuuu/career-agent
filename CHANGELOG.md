# Changelog

All notable changes to CareerAgent's server stack (api, web app, crawler). The Chrome extension zips are attached to each release. Versions follow [semantic versioning](https://semver.org); before 1.0, a minor version may include breaking changes, which are always listed in [docs/UPGRADING.md](docs/UPGRADING.md).

## [Unreleased]

### Added
- extension 1.8.0: ask for a referral from a job page (find people at the company, write a connection note or message, fill LinkedIn's box, record the ask with a follow-up), with a tone choice and a link to the web Drafts page for more options. It warns when the profile is empty instead of writing from nothing.
- web: the job's link reads "Find people at {company} and ask for a referral".
- web / api: Settings options for match alert frequency (`instant`, `6h`, `daily`, `off`) and opt-in daily Auto AI-review (`20`/`40`/`60`/`100`), "Clear all" in the notifications panel (`DELETE /v1/notifications`), automatic top banner visibility for unread admin broadcasts, `skills` filter pills on For you, and "Evaluate top" (`20`/`40`/`60`/`100`) batch AI review.
- web: public `/changelog` page and footer build/version tag (`vX.Y.Z · <sha>`).
- web: production `ServiceUnavailable` status view and cached/landing fallbacks across Jobs, Explore, Companies, and Profile tools when the API or search backend is temporarily busy or restarting.
- extension: Chrome Web Store `submit_to_store` workflow dispatch step in `release.yml`.

### Changed
- api / crawler: scale to global job coverage via summary-first Meilisearch federation and Postgres regional `jobs` partitioning.
- extension 1.8.2: lower the LinkedIn connection note limit from 300 to 200 characters (draft prompts target 180 and cap cleanly at 200), truncate long company names inside "Find people", and send all open/unmapped form text, number, and cover-letter/additional-info fields to `/v1/ai/answer-form` with full profile, resume, and 3,000-character job context.
- api: referral and connection-note drafts no longer mention a team or hiring manager, and carry no notes or placeholders.
- api / web: accelerate For you keyword search via Meilisearch ID lookup, sort AI-evaluated jobs first in Best match, lower resume tailoring from 3 to 2 credits, bill resume chat edits at 1 credit (unblocked from Gemma-only routing), wire "Align fully" rewriting with larger output limits, and disable background Stage 2 auto-evaluation by default.
- api / web: lower the Free (`basic`) background match ranking cap from `1,000` to `500` (`depthCap('basic')`) and clarify the Free vs Pro comparison on `/pricing` ("Everything in Free, plus:" and uncapped location ranking on Pro).
- web (mobile): compact `<640px` navbar and search bar height, combine `Jobs | For you` tabs with `Evaluate` and `Sort` onto a single row, fix `Evaluate top` popover positioning and card spacing, and show a toast on clean batch evaluation completion.
- web / api: keep mobile search pills and input on a single horizontally scrollable row with a pinned clear button, and accelerate `For you` keyword searches with strict Meilisearch term matching, country filtering, and faster Postgres rank-store joins.
- api: keep `For you` searches consistently sub-second via parallel Meilisearch and stored-score reads, bounded Postgres `BitmapAnd` fallback for broad (`>= 5,000` hit) queries, non-India inline text fallback, comma-normalized multi-term queries, and a read-only steady-state `ensureRank` path.

## [0.1.1] - 2026-11-30

A security release: update with `scripts/update.sh`. No configuration or database changes.

### Security
- api: `sharp` 0.34.5 → 0.35.6 (bundled librsvg, CVE-2026-96889; used for logo images).
- api: dev tooling `vite` 8.2.2 → 8.4.0, `vitest` and `@vitest/mocker` 4.1.11 → 4.1.12, `source-map-js` 1.2.1 → 1.3.0 (not shipped in the image).
- web: `vite` 8.3.0 → 8.4.0, `dompurify` 3.4.16 → 3.5.0, `source-map-js` 1.2.1 → 1.3.0.
- extension: `undici` 8.11.2 → 8.14.0, `vite` 8.3.1 → 8.4.0, `source-map-js` 1.2.1 → 1.3.0, `postcss-selector-parser` 6.1.4 → 6.1.6 (build and test tooling only).

### Maintenance
- Dependabot proposes minor and patch updates weekly; major upgrades are planned by hand.

## [0.1.0] - 2026-11-30

The first open-source release: the code that runs [careeragent.fyi](https://careeragent.fyi), self-hostable with one `docker compose up`.

### Self-hosting
- One `docker-compose.yml` runs the web app, API, crawler, Postgres (pgvector) and Redis on your own computer, from published multi-arch images (amd64, arm64). Building from source stays one flag away (`--build`).
- First-run wizard: pick an AI (an API key, a local model, or an AI CLI subscription you already have), import your resume, choose company boards from a catalog of 4,500+, and run the first crawl.
- `scripts/update.sh` updates to the newest release with a backup first; `scripts/backup.sh` and `scripts/restore.sh`.
- Documentation at [careeragent.fyi/docs](https://careeragent.fyi/docs), from `docs/self-hosting/`.

### Product
- Jobs straight from company career sites, ranked against your resume with the skills you have and the ones a role still asks for; tailored resumes, cover letters and referral drafts grounded in your own experience.
- Chrome extension: fit score on any job page, one-click autofill, and tracking of what you applied to.
- In-app notifications: a bell for announcements, tips and new-match alerts.

### Hosted service (careeragent.fyi)
- Pro is a one-time ₹149 pass for 30 days with 200 AI credits; no subscription.
- Admins can send announcements to the notification bell and, optionally, by email (opt-outs respected), and see who viewed and clicked them.
- Where each new account came from (referring site or campaign tag) is recorded for the owner's sources report.
