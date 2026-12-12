# src/dev/perf

Dev-only perf tooling: the harness hooks (`harness.ts`), the 1000-title fixture (`fixture.ts`), bench data
(`library-data.ts`) and the vitest micro-benches (`bench/`).

- Nothing here ships. The ship guard in `wxt.config.ts` fails a release build that carries perf harness code,
  and the perf page that seeds the fixture is built only by `wxt build --mode perf`.
- Code here may import feature internals and seed the database directly.
- Nothing outside `src/dev` may import from it, except the perf entrypoint (`entrypoints/perf`) and the
  perf-only hooks in the background, app and popup, each gated by `import.meta.env.PERF_HARNESS`.

How to run the harness and the benches: `tooling/browser-tests/perf/README.md`.
