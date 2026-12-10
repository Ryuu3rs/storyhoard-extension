# Perf tooling

Two tools measure the extension's performance:

- **Bundle budget.** `bundle-budget.js` runs in `npm run check` and in CI.
- **Perf harness.** `chromium.js` runs on demand only. It is not part of `check` or the browser suites.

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

The harness runs benchmarks 1-4 of the perf audit (`EXT_PERF_AUDIT_2026-12-10.md`, section 5) in Chromium:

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

Results go to `tooling/browser-tests/artifacts/perf/chromium-<titles>-<time>.json`, which git ignores. Each file holds:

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

### Not covered yet

- **A Firefox driver.** The instrumentation and `npm run build:perf:firefox` work in Firefox. The Selenium
  driver that reads them (as `runner/src/firefox-session.js` does for the smoke suite) is still to write.
- **Audit benchmarks 5-9:** the update pass, chapter page view, backups, the node-vm `perf:sw-eval` and
  the `vitest bench` micro-benches. Benchmark 8, the bundle budget, is done.
- **Headless tab visibility.** Headless Chromium keeps a background tab `visible`, so the `hidden` bench
  reports `skipped` with the state it saw instead of a refresh count. Run it with `--headed`
  (for example `--headed --bench hidden`), where a tab behind another reads `hidden`. The headed path
  has not been run yet.
