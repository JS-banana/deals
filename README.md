<div align="center">

<img src="apps/web/src/app/icon.svg" alt="" width="48" height="48" />

# Deal Index · 好价清单

Curated deals on digital products and services. See what you’ll pay, how renewals work and who qualifies.

[Browse deals](https://deals.laifuyou.com) · [Submit a deal](https://deals.laifuyou.com/about#submit) · [RSS feed](https://deals.laifuyou.com/feed.xml) · [中文 README](README.zh.md)

[![CI](https://github.com/JS-banana/deals/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/JS-banana/deals/actions/workflows/ci.yml)
[![MIT License](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

</div>

![Deal Index homepage showing the hero search bar, single-row category and status filters, and software deal cards with prices, coupon codes, and deadlines](docs/images/home-en.png)

## How we curate

We cover software, AI and cloud services, technical courses, ebooks and creative assets. There is no sitewide minimum discount. A price cut, credit, trial or eligibility program must offer a specific benefit. Bundle prices must match the contents of the same tier. Deal pages show how we checked the offer and whether it has started. Confirm the terms at checkout. [Read our criteria](https://deals.laifuyou.com/about)

[Sitewide and category RSS feeds](https://deals.laifuyou.com/about#rss) list up to 30 unexpired offers by check date. Upcoming deals and offers with unconfirmed starts can appear. Feeds change with published listings, with no fixed daily schedule.

## Features

- **Fast search and focused filters**: Find a product or service via the hero search bar or `⌘K`, and narrow listings by category, sale status, one-time payment option, or existing-customer eligibility.
- **Clear quotes and side-by-side comparison**: Prices stay in the merchant’s original currency and billing period, with one-click coupon copying. Select 2–3 deals to compare renewals and terms side by side, and inspect price history where tracked.
- **Account-free bookmarks and community feedback**: Saved deals stay locally in your browser with no sign-in required. Visitors can vote on whether an offer still works or submit a deal from the homepage or footer.
- **Bilingual and feed-ready**: Ships in English and Chinese, with light/dark themes and RSS feeds.

## Run locally

Use Node.js 22.18 or later, pnpm 12.21.0, and Docker with Compose. From the root of a fresh clone, run these commands to preview the catalog with the bundled sample data:

```sh
pnpm install --frozen-lockfile
cp -n .env.example .env
LLM_API_KEY=unused pnpm db:up --wait
pnpm db:migrate
pnpm db:seed
SITE_URL=http://localhost:3000 pnpm dev
```

Open [http://localhost:3000](http://localhost:3000) (or [http://localhost:3000/zh](http://localhost:3000/zh) for Chinese) to browse the catalog.

## Project layout

| Package                         | Responsibility                                                                        |
| :------------------------------ | :------------------------------------------------------------------------------------ |
| [apps/web](apps/web/)           | Next.js catalog, bilingual zh/en routes, and RSS feeds                                |
| [apps/worker](apps/worker/)     | Automated deal collection, AI extraction and verification, translation, and logo sync |
| [packages/core](packages/core/) | Domain schemas, Zod validation, status/timezone logic, and money formatting           |
| [packages/db](packages/db/)     | Drizzle ORM schema, SQL migrations, and data queries                                  |

## Feedback and contributing

Found an expired offer, wrong price, or bug? [Open an issue on GitHub](https://github.com/JS-banana/deals/issues), or check the [Contribution guide (in Chinese)](CONTRIBUTING.md) before submitting a pull request.

If Deal Index helps you compare offers, consider starring the repository on GitHub.
