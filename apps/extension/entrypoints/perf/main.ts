import { fixtureCounts, seedFixture, type FixtureOptions } from "../../src/dev/perf/fixture"

// Only `wxt build --mode perf` emits this page (see the entrypoints:found hook in wxt.config.ts). The
// harness seeds the fixture library from here and sends runtime messages as an extension page would.
Object.assign(globalThis, {
    __amrPerfSeed: (options: FixtureOptions) => seedFixture(options),
    __amrPerfCounts: () => fixtureCounts(),
    __amrPerfSend: (message: unknown) => browser.runtime.sendMessage(message)
})
document.getElementById("status")!.dataset.ready = "true"
