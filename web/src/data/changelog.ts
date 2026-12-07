export type ChangelogCategory = 'Added' | 'Improved' | 'Fixed' | 'Security' | 'Self-hosting' | 'Product';

export interface ChangelogGroup {
  category: ChangelogCategory;
  items: string[];
}

export interface ChangelogRelease {
  version: string;
  date: string;
  summary: string;
  groups: ChangelogGroup[];
}

/**
 * Curated user-facing release notes shown on `/changelog`.
 * Keep entries factual and strictly user-facing (never include internal operations details).
 */
export const CHANGELOG_RELEASES: ChangelogRelease[] = [
  {
    version: 'Latest updates',
    date: 'Rolling',
    summary: 'Global job search scaling, cleaner service outage handling, compact mobile controls, batch AI review, and Extension 1.8.2.',
    groups: [
      {
        category: 'Added',
        items: [
          'Production-grade service status views and automatic retries across Jobs, Explore, Companies, and Profile tools when the API or search service is temporarily busy or restarting.',
          'Batch Evaluate top (20, 40, 60, or 100 jobs) in For you with live progress, cancellation, automatic batch retry, and completion toast confirmations.',
          'Opt-in daily Auto AI-review setting (20, 40, 60, or 100) and match alert frequency controls (Instant, Every 6 hours, Daily, or Off) in Settings.',
          'Skill filter pills on For you, a dedicated Rejected tab in Pipeline, and a Clear all action in the notifications panel.',
          'Extension 1.8.2 with referral finder on job pages (drafting clean connection notes capped for LinkedIn’s 200-character limit) and follow-up tracking.',
          'Public /changelog page and live build tag in the site footer so you can see recent updates and verify which build is deployed.',
        ],
      },
      {
        category: 'Improved',
        items: [
          'Global job index scaled across regional feeds with faster worldwide and country-level keyword search, total match counts, and query timing.',
          'Consistently sub-second For you searches across broad single-word queries, comma-separated multi-term queries (such as "Python ,docker"), and international locations.',
          'Compact mobile top bar, search controls, and single-row Jobs / For you / Evaluate / Sort bar so more job cards fit above the fold on phones.',
          'AI-evaluated jobs are ranked first in Best match alongside freshness and company-tier ordering.',
          'Lower credit cost for tailored resumes (2 credits, down from 3), 1 credit per AI chat refinement, and stronger Align fully resume rewrites with automatic LaTeX compile repair.',
          'Clearer Free vs Pro plan comparison on Pricing: Free ranks your best 500 matches and includes 10 monthly credits to try every AI tool; Pro ranks every job in your location (no cap) with 200 credits for 30 days plus instant Telegram alerts and email digests.',
        ],
      },
      {
        category: 'Fixed',
        items: [
          'Fixed mobile search box wrapping into two lines when keyword pills are active, and made For you keyword searches significantly faster.',
          'Fixed multi-word searches on Jobs (such as "azure apim") falling back to single-word matches when sorted by newest first.',
          'Fixed mobile card spacing, horizontal overflow, and Evaluate top popover positioning on narrow screens.',
          'Selection checkboxes and bulk actions now stay isolated per tab between Jobs and For you.',
          'Cleaner card layout on Following and extension AI form answering with complete open form field context.',
        ],
      },
    ],
  },
  {
    version: 'v0.1.1',
    date: '2026-11-30',
    summary: 'Security and dependency maintenance across the web app, API, and Chrome extension.',
    groups: [
      {
        category: 'Security',
        items: [
          'Updated image processing, sanitization, and build tooling dependencies across the web app, API, and browser extension.',
        ],
      },
    ],
  },
  {
    version: 'v0.1.0',
    date: '2026-11-30',
    summary: 'Initial public release of CareerAgent and one-command Docker Compose self-hosting.',
    groups: [
      {
        category: 'Product',
        items: [
          'Live job index sourced directly from company career pages, ranked against your resume with matched and missing skills.',
          'Tailored resumes, cover letters, cold outreach, and referral drafts grounded in your own profile and experience.',
          'Application pipeline, follow-up reminders, Chrome extension one-click autofill, and in-app match notifications.',
        ],
      },
      {
        category: 'Self-hosting',
        items: [
          'Single docker compose up stack (web app, API, crawler, Postgres with pgvector, and Redis) with a first-run setup wizard and 4,500+ cataloged company boards.',
          'Support for your own AI provider key, local models, or existing CLI subscriptions, plus update, backup, and restore scripts.',
        ],
      },
    ],
  },
];
