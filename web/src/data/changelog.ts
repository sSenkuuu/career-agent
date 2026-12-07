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
    summary: 'Faster For you search, batch AI review, interactive resume tailoring repairs, Free 500-match cap, and clearer pricing.',
    groups: [
      {
        category: 'Added',
        items: [
          'Batch Evaluate top (20, 40, 60, or 100 jobs) in For you with live progress, cancellation, and automatic batch retry.',
          'Opt-in daily Auto AI-review setting (20, 40, 60, or 100) and match alert frequency controls (Instant, Every 6 hours, Daily, or Off) in Settings.',
          'Skill filter pills on For you, a dedicated Rejected tab in Pipeline, and a Clear all action in the notifications panel.',
          'Extension referral finder on job pages to draft clean connection notes and referral requests (within LinkedIn’s 200-character limit) and log follow-ups.',
          'Public /changelog page and live build tag in the site footer so you can see recent updates and verify which build is deployed.',
        ],
      },
      {
        category: 'Improved',
        items: [
          'Faster For you keyword search, plus total match counts and query timing on both Jobs and For you.',
          'AI-evaluated jobs are ranked first in Best match alongside freshness and company-tier ordering.',
          'Lower credit cost for tailored resumes (2 credits, down from 3), 1 credit per AI chat refinement, and stronger Align fully resume rewrites with automatic LaTeX compile repair.',
          'Clearer Free vs Pro plan comparison on Pricing: Free ranks your best 500 matches and includes 10 monthly credits to try every AI tool; Pro ranks every job in your location (no cap) with 200 credits for 30 days plus instant Telegram alerts and email digests.',
        ],
      },
      {
        category: 'Fixed',
        items: [
          'Selection checkboxes and bulk actions now stay isolated per tab between Jobs and For you.',
          'Cleaner card layout on Following and compact header controls on For you.',
          'Extension AI form answering now sends complete open form fields and full context for more accurate answers.',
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
          'Single docker compose up stack (web app, API, crawler, Postgres with pgvector, and Redis) with a first-run setup wizard and 1,600+ cataloged company boards.',
          'Support for your own AI provider key, local models, or existing CLI subscriptions, plus update, backup, and restore scripts.',
        ],
      },
    ],
  },
];
