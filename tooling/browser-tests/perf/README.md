# Perf tooling

Two tools measure the extension's performance:

- **Bundle budget.** `bundle-budget.js` runs in `npm run check` and in CI.
- **Perf harness.** `chromium.js` and `firefox.js` run on demand only. They are not part of `check` or the browser suites.

## Bundle budget

`npm run check:bundle-budget` (after `npm run build` and `npm run build:firefox`) measures, in both builds:

- `background.js`
- the JavaScript `popup.html` loads at startup
- the JavaScript `app.html` loads at startup

"Loads at startup" means the page's module scripts and modulepreloads, plus their static imports.
It prints a table and fails when an entry is over its budget in `bundle-budget.json`.

When growth is intended, run `node tooling/browser-tests/perf/bundle-budget.js --update`.
That resets every budget to today's size plus 5%. Commit the JSON and say why in the PR.

## Perf harness

The harness runs benchmarks 1-4 of the perf audit (`EXT_PERF_AUDIT_2026-12-10.md`, section 5). Chromium runs every
bench below; Firefox runs `sw`, `app`, `refresh`, `keys` and `popup` (see [Firefox](#firefox)).

| Bench     | What it reports                                                                                                                                       |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sw`      | Service worker cold start in a fresh profile copy: `amr:sw-eval-end` ms, gate ms (`amr:gate-open` minus eval end), extension API calls up to the gate |
| `app`     | `app.html` to `amr:app-library-painted`, long-task ms before it, and the worker's messages, handler ms, IndexedDB ms and bytes during the open        |
| `refresh` | One title change (`library:rate`) with the app open: messages, handler ms, IndexedDB ms and rows, response bytes of the refresh it causes             |
| `hidden`  | App tab behind another tab while 20 chapters are read (`reader:progress`): refreshes while hidden, and on return                                      |
| `keys`    | Typing into library search: keydown to the frame after it, plus Event Timing entries over 16 ms                                                       |
| `popup`   | `popup.html` to `amr:popup-interactive` (list rendered, then 200 ms with no long task), DOM nodes, object URLs, long-task ms                          |

Run it from the repository root:

```
npm run perf:chromium --workspace @amr/browser-tests -- --titles 1000,100 --runs 15
```

The script builds the perf build first (`npm run build:perf --workspace @amr/extension`, output in
`apps/extension/.output/chrome-mv3-perf`), then for each library size:

1. Seeds a profile once. The fixture goes through the real Dexie schema from the perf-only `perf.html` page.
2. Starts each run from a fresh copy of that profile.

Options:

- `--runs N` (default 15, or `PERF_RUNS`)
- `--titles 1000,100` (default 1000, or `PERF_TITLES`)
- `--bench sw,app,refresh,hidden,keys,popup` (choose which benches run)
- `--extension <dir>` (use another perf build)
- `--wait-idle` (wait up to 60 s for an idle CPU before each run)
- `--headed`

To skip the build, run `node tooling/browser-tests/perf/chromium.js ...` against an existing perf build.

### Firefox

```
npm run perf:firefox --workspace @amr/browser-tests -- --titles 1000,100 --runs 15
```

`firefox.js` builds `apps/extension/.output/firefox-mv3-perf` and drives it through Selenium and geckodriver,
as `runner/src/firefox-session.js` does. It takes the same options except `--headed`.

How it differs from the Chromium driver:

- **Profile.** Firefox runs on a profile directory in place (`-profile`). The perf build installs as a
  temporary add-on with a pinned UUID. The add-on is removed at exit, but its storage is kept
  (`keepStorageOnUninstall`), so a seeded template profile carries the library into every run. Each run
  checks the copy still holds the seeded titles.
- **Cold start.** The `sw` numbers time the background page's start when the add-on installs into the
  running browser, not a browser start.
- **Counters.** The harness reads them with `runtime.getBackgroundPage()` from a `perf.html` tab. The
  background idle timeout is raised so the page is not suspended mid-run.
- **Network.** Outside requests go to a proxy on a closed local port, so they fail at once.
- **No long tasks.** Firefox does not report long tasks. `longTaskMs` is left out, and
  `amr:popup-interactive` falls back to frame gaps over 50 ms.
- **Its own port.** geckodriver listens on 4467 (`PERF_GECKODRIVER_PORT`), apart from the smoke suites' 4444.

Results go to `tooling/browser-tests/artifacts/perf/<browser>-<titles>-<time>.json`, which git ignores. Each file holds:

- the run's metadata
- a summary per metric (median, p90, p25, p75, min, max, n)
- every raw sample

The console prints the summary table.

### The fixture

`apps/extension/src/perf/fixture.ts` is deterministic: the same seed always gives the same rows.
At 1000 titles it holds:

- 1000 titles, about 50k chapters
- about 15.5k progress rows and 31k history events
- 1000 versions and 1000 cover blobs (50 distinct images)

The 100-title variant scales everything by a tenth.

The titles live on eight fake hosts under `example.invalid`. Those sites have no stored profile, so the
rows behave like titles from detected sites. Chromium runs with every outside host unresolvable, so no
run reaches a real service.

### The instrumentation

`apps/extension/src/perf/harness.ts` compiles in only with `wxt build --mode perf` (`import.meta.env.PERF_HARNESS`).
It adds:

- the marks
- a ring buffer of handler durations per message type
- counters: messages, IndexedDB rows written and ms per table, `storage.local` bytes written, extension API calls

The harness reads these through `globalThis.__amrPerf` (worker) and `globalThis.__amrPerfPage` (pages).

Two guards keep it out of store builds:

- the ship guard in `wxt.config.ts` fails a release build that contains it
- `src/manifest-policy.test.js` checks the built store folders

### Idle-machine protocol

- Close other heavy work first: builds, test suites, other agents' jobs, video. Each sample records the CPU
  load before it (`cpuBusyPct`) and warns over 10%. Use `--wait-idle` to wait for an idle CPU instead.
- Run one perf job at a time, and nothing else heavy alongside it. The harness itself starts one browser at a time.
- Record the baseline on `main` first, then one run after each phase, with the same `--titles` and `--runs`.
- Claim "50% or better" for a metric only when both of these hold in Chromium and Firefox:
    - the after-median is at most half the before-median
    - the interquartile ranges do not overlap

    `halvedWithoutOverlap` in `stats.js` applies this rule.

- Report every metric separately. Never fold them into one score.

## CPU micro-benches

`npm run bench` (`vitest bench` in `apps/extension/src/bench/`) times pure functions on deterministic data.
It runs on demand only, not in `check` or `npm test`. The benches cover:

- **Status chip counts.** The App.svelte `statusCounts` shape at 100 and 1000 titles, against one
  `effectiveReadingStatus` per title.
- **`nameKey` paths.** `indexLibrary`, `ownedEntry` and `matchNames`.
- **Account sync merge.** `dirtyFields` and `mergePulled` over 1000 rows.
- **Mihon backup import.** `decodeMessage` and `parseMihonBackup` on a synthetic 1000 x 50 backup.

The status count bench keeps a copy of the App.svelte logic. Update it if that code changes or moves into a
module.

### Not covered yet

- **The `hidden` bench in Firefox.** Not written yet.
- **The `keys` bench in Firefox.** Written, but its first run failed reading the results. The probe now keeps
  them on a document attribute. That fix has not been run in Firefox yet.
- **Audit benchmarks 5-7 and the node-vm `perf:sw-eval`:** the update pass, chapter page view and backups.
  Benchmark 8 (bundle budget) and benchmark 9 (CPU micro-benches) are done.
- **Headless tab visibility.** Headless Chromium keeps a background tab `visible`, so the `hidden` bench
  reports `skipped` with the state it saw instead of a refresh count. Run it with `--headed`
  (for example `--headed --bench hidden`), where a tab behind another reads `hidden`. The headed path
  has not been run yet.
