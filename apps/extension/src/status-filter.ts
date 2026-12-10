import type { LibraryManga } from "./database"
import { hasNoSite } from "./find-source"
import { LIBRARY_STATUSES } from "./library-controls"
import { effectiveReadingStatus, hasUpdates, isOngoing, type ReadingStatus } from "./reading-status"

// What the Library status chips need to know about one title, read once so every chip can use it.
export interface StatusFacts {
    effective: ReadingStatus
    manual: boolean
    noSite: boolean
    updates: boolean
}

export function statusFacts(m: LibraryManga, opts: { autoPauseDays: number; now: number }): StatusFacts {
    return {
        effective: effectiveReadingStatus(m, opts),
        manual: Boolean(m.manualTracking),
        noSite: hasNoSite(m),
        updates: hasUpdates(m)
    }
}

// The status-chip predicate for a given filter value.
export function statusMatches(f: string, facts: StatusFacts): boolean {
    if (f === "all") return true
    if (f === "manual") return facts.manual && !facts.noSite
    if (f === "no-site") return facts.noSite
    const { effective } = facts
    if (f === "updates") {
        return facts.updates && effective !== "on-hold" && effective !== "dropped" && effective !== "completed"
    }
    if (f === "ongoing") return isOngoing(effective)
    // "unread" | "reading" | "completed" | "on-hold" | "dropped" map 1:1 to the effective status.
    return effective === f
}

// Per-chip counts in one pass: each title's facts are read once and fill every chip it matches.
export function countStatuses<T>(rows: readonly T[], factsOf: (row: T) => StatusFacts): Record<string, number> {
    const counts: Record<string, number> = {}
    for (const f of LIBRARY_STATUSES) counts[f] = 0
    for (const row of rows) {
        const facts = factsOf(row)
        for (const f of LIBRARY_STATUSES) if (statusMatches(f, facts)) counts[f] = (counts[f] ?? 0) + 1
    }
    return counts
}
