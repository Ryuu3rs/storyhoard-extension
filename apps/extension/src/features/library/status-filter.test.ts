import { describe, expect, it } from "vitest"
import type { LibraryManga } from "../../core/db/database"
import { hasNoSite } from "../titles/find-source"
import { LIBRARY_STATUSES } from "./library-controls"
import { effectiveReadingStatus, hasNewerChapters, isOngoing, neverRead, wantsUpdates } from "./reading-status"
import { countStatuses, rowStatusFacts, statusFacts, statusMatches } from "./status-filter"

const DAY = 86_400_000
const NOW = Date.UTC(2026, 11, 10)

// The per-chip predicate and counting loop as they stood before the one-pass count.
function oldHasUpdates(manga: LibraryManga): boolean {
    return (
        hasNewerChapters(manga) ||
        (neverRead(manga) && (manga.latestChapterId !== undefined || manga.latestChapterNumber !== undefined))
    )
}
function oldMatchesStatus(m: LibraryManga, f: string, autoPauseDays: number): boolean {
    if (f === "all") return true
    if (f === "manual") return Boolean(m.manualTracking) && !hasNoSite(m)
    if (f === "no-site") return hasNoSite(m)
    const effective = effectiveReadingStatus(m, { autoPauseDays, now: NOW })
    if (f === "updates") {
        return oldHasUpdates(m) && effective !== "on-hold" && effective !== "dropped" && effective !== "completed"
    }
    if (f === "ongoing") return isOngoing(effective)
    if (f === "already-read") return hasNoSite(m) && effective === "completed"
    return effective === f
}
function oldStatusCounts(rows: readonly LibraryManga[], autoPauseDays: number): Record<string, number> {
    const counts: Record<string, number> = {}
    for (const f of LIBRARY_STATUSES) counts[f] = 0
    for (const m of rows) {
        for (const f of LIBRARY_STATUSES) if (oldMatchesStatus(m, f, autoPauseDays)) counts[f] = (counts[f] ?? 0) + 1
    }
    return counts
}

function rng(seed: number): () => number {
    let s = seed >>> 0
    return () => {
        s = (s + 0x6d2b79f5) >>> 0
        let t = s
        t = Math.imul(t ^ (t >>> 15), t | 1)
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
}

function library(count: number, seed: number): LibraryManga[] {
    const r = rng(seed)
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!
    const maybe = <T>(p: number, v: () => T): T | undefined => (r() < p ? v() : undefined)
    return Array.from({ length: count }, (_, i) => {
        const latest = maybe(0.8, () => Math.floor(r() * 120))
        const read = maybe(0.6, () => (latest !== undefined && r() < 0.4 ? latest : Math.floor(r() * 120)))
        const fields: Record<string, unknown> = {
            id: `m${i}`,
            title: `Title ${i}`,
            sourceId: pick(["site-a", "site-b", "anilist.co", "import", "work", "dead.example"]),
            latestChapterNumber: latest,
            lastReadChapterNumber: read,
            latestChapterId: maybe(0.5, () => `c${Math.floor(r() * 5)}`),
            lastReadChapterId: maybe(0.4, () => `c${Math.floor(r() * 5)}`),
            status: pick(["ongoing", "completed", "cancelled", "hiatus", undefined]),
            readingStatus: pick(["dropped", "paused", "planning", "reading", undefined, undefined]),
            onHold: maybe(0.15, () => true),
            manualTracking: maybe(0.25, () => r() < 0.8),
            lastReadAt: maybe(0.7, () => NOW - Math.floor(r() * 120) * DAY),
            updatedAt: NOW - Math.floor(r() * 60) * DAY,
            addedAt: NOW - Math.floor(r() * 400) * DAY
        }
        for (const key of Object.keys(fields)) if (fields[key] === undefined) delete fields[key]
        return fields as unknown as LibraryManga
    })
}

describe("one-pass status counts", () => {
    for (const [seed, autoPauseDays] of [
        [1, 0],
        [2, 30],
        [3, 7],
        [4, 90]
    ] as const) {
        it(`match the per-chip count on ${600} generated titles (seed ${seed}, auto-pause ${autoPauseDays})`, () => {
            const rows = library(600, seed)
            const opts = { autoPauseDays, now: NOW }
            const counts = countStatuses(rows, m => statusFacts(m, opts))
            expect(counts).toEqual(oldStatusCounts(rows, autoPauseDays))
            for (const f of LIBRARY_STATUSES) {
                for (const m of rows)
                    expect(statusMatches(f, statusFacts(m, opts))).toBe(oldMatchesStatus(m, f, autoPauseDays))
            }
        })
    }

    it("covers every chip with the generated data", () => {
        const counts = countStatuses(library(600, 2), m => statusFacts(m, { autoPauseDays: 30, now: NOW }))
        for (const f of LIBRARY_STATUSES) expect(counts[f], f).toBeGreaterThan(0)
    })

    it("reads each title's facts once per pass", () => {
        const rows = library(300, 5)
        let calls = 0
        countStatuses(rows, m => {
            calls += 1
            return statusFacts(m, { autoPauseDays: 0, now: NOW })
        })
        expect(calls).toBe(rows.length)
    })
})

describe("rowStatusFacts", () => {
    it("works a row's facts out once, and again only for a row a change replaced", () => {
        const rows = library(200, 7)
        const opts = { autoPauseDays: 30, now: NOW }
        const first = rows.map(m => rowStatusFacts(m, opts))
        const changed = { ...rows[3]!, onHold: !rows[3]!.onHold }
        const next = rows.map((m, i) => (i === 3 ? changed : m))

        const second = next.map(m => rowStatusFacts(m, opts))

        for (const [i, facts] of second.entries()) {
            if (i === 3) expect(facts).not.toBe(first[3])
            else expect(facts).toBe(first[i])
        }
        expect(second[3]).toEqual(statusFacts(changed, opts))
    })

    it("agrees with fresh facts as time crosses the auto-pause window, and when the window changes", () => {
        const rows = library(600, 4)
        for (const [autoPauseDays, now] of [
            [30, NOW],
            [30, NOW + 10 * DAY],
            [30, NOW + 400 * DAY],
            [7, NOW + 400 * DAY],
            [0, NOW + 400 * DAY]
        ] as const) {
            const opts = { autoPauseDays, now }
            for (const m of rows) expect(rowStatusFacts(m, opts)).toEqual(statusFacts(m, opts))
        }
    })

    it("turns a title on hold the moment its last read passes the window", () => {
        const { readingStatus: _drop, ...base } = library(1, 1)[0]!
        const m: LibraryManga = {
            ...base,
            status: "ongoing",
            onHold: false,
            lastReadAt: NOW,
            latestChapterNumber: 10,
            lastReadChapterNumber: 2
        }
        const opts = { autoPauseDays: 2 }
        const before = rowStatusFacts(m, { ...opts, now: NOW + 2 * DAY })
        const after = rowStatusFacts(m, { ...opts, now: NOW + 2 * DAY + 1 })

        expect(before).toEqual(statusFacts(m, { ...opts, now: NOW + 2 * DAY }))
        expect(after.effective).toBe("on-hold")
        expect(after).toEqual(statusFacts(m, { ...opts, now: NOW + 2 * DAY + 1 }))
    })
})

describe("wantsUpdates", () => {
    it("is off for titles put aside or finished with", () => {
        expect((["unread", "reading", "planning"] as const).every(wantsUpdates)).toBe(true)
        expect((["on-hold", "dropped", "completed"] as const).some(wantsUpdates)).toBe(false)
    })
})
