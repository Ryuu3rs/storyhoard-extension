import type { LibraryManga } from "../../core/db/database"
// eslint-disable-next-line no-restricted-imports -- pages load this module; the titles index would pull background code into them
import { hasNoSite } from "../titles/find-source"
import { LIBRARY_STATUSES } from "./library-controls"
import { effectiveReadingStatus, hasUpdates, isOngoing, wantsUpdates, type ReadingStatus } from "./reading-status"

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

const DAY_MS = 86_400_000

type CachedFacts = { autoPauseDays: number; until: number; facts: StatusFacts }

// Facts by row. A patched library replaces only the rows a change named, so every other row keeps its facts
// until the auto-pause window turns it on hold.
const factsByRow = new WeakMap<LibraryManga, CachedFacts>()

export function rowStatusFacts(m: LibraryManga, opts: { autoPauseDays: number; now: number }): StatusFacts {
    const cached = factsByRow.get(m)
    if (cached && cached.autoPauseDays === opts.autoPauseDays && opts.now < cached.until) return cached.facts
    const facts = statusFacts(m, opts)
    // Time only ever moves a title into the auto-pause, once its last read is older than the window.
    const pausesAt =
        opts.autoPauseDays > 0 && m.lastReadAt !== undefined ? m.lastReadAt + opts.autoPauseDays * DAY_MS : undefined
    const until = pausesAt !== undefined && opts.now <= pausesAt ? pausesAt + 1 : Number.POSITIVE_INFINITY
    factsByRow.set(m, { autoPauseDays: opts.autoPauseDays, until, facts })
    return facts
}

// The status-chip predicate for a given filter value.
export function statusMatches(f: string, facts: StatusFacts): boolean {
    if (f === "all") return true
    if (f === "manual") return facts.manual && !facts.noSite
    if (f === "no-site") return facts.noSite
    const { effective } = facts
    // Marked as read from Discover or a list, with no site behind it.
    if (f === "already-read") return facts.noSite && effective === "completed"
    if (f === "updates") return facts.updates && wantsUpdates(effective)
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
