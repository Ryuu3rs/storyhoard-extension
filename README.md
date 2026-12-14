<p align="center">
  <img src="docs/images/banner.png" alt="StoryHoard: Discover. Buy it legit. Track." width="720">
</p>

# StoryHoard

A Firefox and Chromium extension that keeps one library for everything you read. It finds
your next title, shows where to read it or buy it, and remembers your place. Your library
lives locally in your browser.

**Website: [weeb.ltd](https://weeb.ltd)**, the home of StoryHoard: find what to read next, sync your
library between devices and join the community. [What it adds](#weebltd)

We collect anonymous usage stats. Turn them on or off in Settings. Every network request
the extension makes is listed in the privacy policy in Settings and at
[weeb.ltd/legal/privacy](https://weeb.ltd/legal/privacy).

<p align="center">
  <img src="docs/images/discover.jpg" alt="Discover: weeb.ltd's trending and editor's mix rails" width="820">
</p>

<p align="center">
  <img src="docs/images/library.jpg" alt="The library in grid view, with new-chapter badges and read progress" width="410">
  <img src="docs/images/title-options.jpg" alt="A title's options in one two-pane dialog" width="410">
</p>

## Features

**Discover**

- **weeb.ltd rails** (trending, editor's mix, staff picks, this season and community picks) lead Discover for a new library, or for any library that has no picks of its own yet. Titles you already have never show up.
- **Picks for you** from what you read: "because you read" and genre rails, with Mix it up to break up runs of one genre.
- **Title search** answers from the weeb.ltd catalog (AniList when it cannot). A title's page shows where to read it and where to buy it, official options first.
- **Add any catalog title** as Plan to read, even with no AniList entry and before you have a place to read it.
- **Search the web** on a title's page hands its name to your browser's default search engine (asks for the search permission on first use). **Search your sites** does the same, limited to up to 8 of the sites in your library.

**Library & tracking**

- **Grid and list views** with paging (10 to 100 per page, or all), filters by status, tags, genre, rating and source.
- **Title options in one two-pane dialog**: progress, status, chapters, where you read it, tags, genres, notes and per-title reader settings.
- **Mark read up to the latest chapter** in one click, from the dialog or the grid.
- **Reading statuses** (reading, on hold, dropped, planning, completed) with optional auto-pause after a set number of inactive days.
- **Update schedule**: titles you are reading are checked from every 5 minutes to once a day.
- **Needs attention** on Activity groups update problems by what fixes them, with one button per group.
- Star ratings, tags, categories, bulk actions, duplicate merge, a grouped reading history, reading-time stats and an activity heatmap.
- **Command palette (Ctrl/Cmd-K)** to jump to any page or title.
- **Collapsible sidebar**. The choice is remembered, and a narrow window starts collapsed.

**Reading on the site**

- Reading happens on the site itself. StoryHoard has no built-in reader.
- **The on-page panel** tracks the chapter you are on, with a chapter list, previous and next, Mark read and Mark & next. Mark & next waits until the chapter is saved, and says so if it was not.
- On official sites the panel only overlays the page and never changes it.

<p align="center">
  <img src="docs/images/onsite-panel.png" alt="The StoryHoard on-page panel on an official site" width="300">
</p>

**Sources**

- StoryHoard ships with the official sources built in.
- Sources show as Source 1, Source 2 or a name you type, in the order you choose.
- Access is granted one site at a time, and only when you ask for it.

**Backup & sync**

- An automatic backup before every update, restorable from Data.
- Human-readable JSON import and export, and imports from Mihon and Tachiyomi backups.
- Optional GitHub Gist backup (token stored locally, private gists).
- Optional weeb.ltd account sync across browsers.
- **AniList**: import your list, push read progress (never lowers your AniList count) and sync statuses both ways.

**Privacy & community**

- **Usage stats** are on by default and come with one line: "We collect anonymous usage stats. Turn them on or off in Settings." Nothing is sent before you have seen that line. No install id, no account link, times rounded to the day.
- **Community features** (achievements, ratings, recommendations, trending, a weekly leaderboard) stay off until you choose **Turn on** in the community card. **No thanks** sends nothing and the card does not ask again.
- Requests to weeb.ltd, GitHub, AniList and the community server are sent without cookies.

## weeb.ltd

StoryHoard works on its own, with no account. [weeb.ltd](https://weeb.ltd) is the website that goes
with it. Like the extension, it hosts no manga and shows no ads.

**Open to everyone**

- **[Discover](https://weeb.ltd/discover)**: trending titles, featured picks and genre pages for manga, manhwa, webtoons and novels.
- **A page for every title**, showing where to read it or buy it officially.
- **[Weekly Top 10](https://weeb.ltd/top10)**, picked by readers.
- **[Magazine](https://weeb.ltd/magazine)** and **[news](https://weeb.ltd/news)**: features, explainers and what is new in manga.
- **[Bring your list](https://weeb.ltd/move)** from another tracker.

**With a free account**

- **Sync** your library and progress between devices.
- **Recommendations built from your own library**: what you rate, what you finish and sequels you do not have yet.
- **[Forum](https://weeb.ltd/forum)**, **[clubs](https://weeb.ltd/clubs)** and reviews, and votes in the weekly Top 10.

To link the extension, create a link token at [weeb.ltd/account](https://weeb.ltd/account) and paste it
on StoryHoard's **Data** page. Some buy links earn a commission, at no extra cost to you: see the
[affiliate disclosure](https://weeb.ltd/legal/affiliate-disclosure). The site is a separate project
and its code is not in this repository.

## Repository layout

- `apps/extension/` - the WXT + Svelte 5 extension (MV3)
- `apps/community-server/` - opt-in community stats API (Hono + SQLite, self-hosted)
- `apps/metadata-server/` - optional metadata catalog service (not currently deployed)
- `packages/` - shared contracts, the source SDK, and the official source adapters
- `tooling/` - browser tests
- `docs/` - architecture and development docs (see [docs/README.md](docs/README.md))

## Installing (end users)

The easiest way is the [download page on weeb.ltd](https://weeb.ltd/download), which points you to the right store for your browser. You can also download the latest release from the [Releases page](https://github.com/Ryuu3rs/storyhoard-extension/releases).

### Firefox

1. Download `storyhoard-X.X.X.xpi`
2. Open Firefox and go to `about:addons`
3. Click the gear icon → **Install Add-on From File…**
4. Select the `.xpi` file - Firefox will prompt you to confirm

> Releases are submitted to Mozilla (AMO) for signing automatically. Install the signed `.xpi` attached to the GitHub release, or install from the AMO listing.

### Firefox for Android

StoryHoard is listed for Firefox for Android (Firefox 142 or newer) on the Firefox add-ons
store and updates from there. Release testing runs on desktop browsers, and a few features
work differently on Android. See [docs/ANDROID.md](docs/ANDROID.md).

### Chrome / Chromium / Edge / Brave

Chrome no longer allows installing packed extensions from outside the Web Store (Google removed that in 2018). Until the extension is published on the Chrome Web Store, manual install requires developer mode:

1. Download `storyhoard-X.X.X-chrome.zip` and **unzip it** to a permanent folder (don't delete it - Chrome loads it live from that folder)
2. Open `chrome://extensions` (or `edge://extensions` / `brave://extensions`)
3. Enable **Developer mode** (toggle, top-right)
4. Click **Load unpacked** and select the unzipped folder

> The extension stays loaded as long as the folder exists. If you move or delete the folder it will stop working - just re-load it from the new location.

---

## Requirements (developers)

- Node.js 22 or newer
- npm 11 or newer

## Install (developers)

```powershell
npm install
```

## Development

```powershell
npm run dev          # Chromium
npm run dev:firefox  # Firefox
```

WXT launches a development browser with the extension loaded and hot-reload.

## Build

```powershell
npm run build
npm run build:firefox
```

Build output is generated under `apps/extension/.output/`.

## Validate

```powershell
npm run check        # format check, lint, typecheck, build (both browsers), tests
```

## Loading a build manually

- **Firefox:** `about:debugging#/runtime/this-firefox` → Load Temporary Add-on →
  pick any file in `apps/extension/.output/firefox-mv3/`.
- **Chromium:** `chrome://extensions` → enable Developer mode → Load unpacked →
  `apps/extension/.output/chrome-mv3/`.

## Contributing

1. Fork → branch from `main` → open a PR
2. Run `npm run check` (format check + lint + typecheck + both builds + tests) before submitting
3. Commits follow [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `chore:`, etc.) - releases are automated from commit messages

## Releases

Releases are automated with release-please (see [CONTRIBUTING.md](CONTRIBUTING.md)). Each GitHub release carries the Chrome and Firefox zips plus SHA256SUMS.txt; the AMO-signed Firefox .xpi is attached automatically once Mozilla approves the submission. Firefox copies update through AMO, and a Chrome Web Store copy through the store. Only a Chromium copy loaded unpacked checks GitHub for newer versions; it offers a "Download update" button that asks for the downloads permission in that click and saves the matching zip to your Downloads folder. It never installs or runs update code.

## Documentation

See [docs/README.md](docs/README.md) for architecture and development guides.

## License

Licensed under the **Apache License, Version 2.0** (see [LICENSE](LICENSE) and [NOTICE](NOTICE)).

StoryHoard is an original codebase. You may use, modify and redistribute it under the Apache-2.0
terms; the StoryHoard name and logo are not part of that grant.
