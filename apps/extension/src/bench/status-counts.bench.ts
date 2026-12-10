import { bench, describe } from "vitest"
import type { LibraryManga } from "../database"
import { hasNoSite } from "../find-source"
import { LIBRARY_STATUSES } from "../library-controls"
import { effectiveReadingStatus, hasNewerChapters, isOngoing, neverRead } from "../reading-status"
import { BENCH_NOW, benchLibrary } from "./library-data"

// The Library status chip counts, computed the way entrypoints/app/App.svelte does today (statusCounts over
// matchesStatus, which works out the effective status once per title per chip). Audit fix #16 replaces it
// with one pass per title; keep this copy in step with App.svelte until the count moves into a module.

const AUTO_PAUSE_DAYS = 30

function hasUpdates(manga: LibraryManga): boolean {
    return (
        hasNewerChapters(manga) ||
        (neverRead(manga) && (manga.latestChapterId !== undefined || manga.latestChapterNumber !== undefined))
    )
}

function matchesStatus(m: LibraryManga, f: string): boolean {
    if (f === "all") return true
    if (f === "manual") return Boolean(m.manualTracking) && !hasNoSite(m)
    if (f === "no-site") return hasNoSite(m)
    const effective = effectiveReadingStatus(m, { autoPauseDays: AUTO_PAUSE_DAYS, now: BENCH_NOW })
    if (f === "updates") {
        return hasUpdates(m) && effective !== "on-hold" && effective !== "dropped" && effective !== "completed"
    }
    if (f === "ongoing") return isOngoing(effective)
    return effective === f
}

function statusCounts(library: readonly LibraryManga[]): Record<string, number> {
    const counts: Record<string, number> = {}
    for (const f of LIBRARY_STATUSES) counts[f] = 0
    for (const m of library) {
        for (const f of LIBRARY_STATUSES) if (matchesStatus(m, f)) counts[f] = (counts[f] ?? 0) + 1
    }
    return counts
}

for (const size of [100, 1000]) {
    const library = benchLibrary(size)
    describe(`status chip counts, ${size} titles`, () => {
        bench("statusCounts (App.svelte today)", () => {
            statusCounts(library)
        })
        bench("effectiveReadingStatus once per title", () => {
            for (const m of library) effectiveReadingStatus(m, { autoPauseDays: AUTO_PAUSE_DAYS, now: BENCH_NOW })
        })
    })
}
