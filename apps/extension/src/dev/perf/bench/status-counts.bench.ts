import { bench, describe } from "vitest"
import { effectiveReadingStatus } from "../../../features/library/reading-status"
import { countStatuses, rowStatusFacts, statusFacts } from "../../../features/library/status-filter"
import { BENCH_NOW, benchLibrary } from "../library-data"

// The Library status chip counts as LibrarySection.svelte computes them: countStatuses over each row's facts.
// "first pass" reads every title's facts afresh; "cached rows" is a recount after the facts are kept per row.

const AUTO_PAUSE_DAYS = 30
const OPTS = { autoPauseDays: AUTO_PAUSE_DAYS, now: BENCH_NOW }

for (const size of [100, 1000]) {
    const library = benchLibrary(size)
    describe(`status chip counts, ${size} titles`, () => {
        bench("countStatuses, first pass", () => {
            countStatuses(library, m => statusFacts(m, OPTS))
        })
        bench("countStatuses, cached rows", () => {
            countStatuses(library, m => rowStatusFacts(m, OPTS))
        })
        bench("effectiveReadingStatus once per title", () => {
            for (const m of library) effectiveReadingStatus(m, OPTS)
        })
    })
}
