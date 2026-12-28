import { describe, expect, it } from "vitest"
import {
    capErrorRows,
    dropSettledTitles,
    keepUnreadLists,
    mergeRetryStatus,
    mergeSiteOffTitles,
    mergeSourceStatus,
    mergeTitleStatus,
    type MergeableStatus
} from "./update-status-merge"

const ERROR_ROWS_CAP = 200

const previous: MergeableStatus = {
    checked: 10,
    updated: 2,
    failed: 3,
    checkedAt: 1,
    errors: [
        { mangaId: "a", sourceId: "s1" },
        { mangaId: "b", sourceId: "s2" },
        { mangaId: "c", sourceId: "s2" }
    ],
    relinkTitles: [{ mangaId: "d", sourceId: "s1" }],
    needsVerify: [{ origin: "https://s2.example", sourceId: "s2" }],
    failuresBySource: { s1: 1, s2: 2 },
    needsRelink: { s1: 1 },
    causesBySource: { s1: { "http-404": 1 }, s2: { network: 2 } }
}

describe("mergeSourceStatus", () => {
    it("swaps one site's rows and counts, keeping every other site's", () => {
        const run: MergeableStatus = {
            checked: 2,
            updated: 1,
            failed: 0,
            checkedAt: 9,
            errors: [],
            relinkTitles: [],
            needsVerify: [],
            failuresBySource: {},
            needsRelink: {},
            causesBySource: {}
        }
        const merged = mergeSourceStatus(previous, run, ["s2"])
        expect(merged.errors).toEqual([{ mangaId: "a", sourceId: "s1" }])
        expect(merged.needsVerify).toEqual([])
        expect(merged.relinkTitles).toEqual([{ mangaId: "d", sourceId: "s1" }])
        expect(merged.failuresBySource).toEqual({ s1: 1 })
        expect(merged.causesBySource).toEqual({ s1: { "http-404": 1 } })
        expect(merged.failed).toBe(1)
        expect(merged.updated).toBe(3)
        expect(merged.checkedAt).toBe(9)
    })

    it("adds the site's new problems from the run", () => {
        const run: MergeableStatus = {
            checked: 1,
            updated: 0,
            failed: 1,
            checkedAt: 9,
            errors: [{ mangaId: "z", sourceId: "s1" }],
            failuresBySource: { s1: 1 }
        }
        const merged = mergeSourceStatus(previous, run, ["s1"])
        expect(merged.errors?.map(row => (row as { mangaId: string }).mangaId)).toEqual(["b", "c", "z"])
        expect(merged.relinkTitles).toEqual([])
        expect(merged.needsRelink).toEqual({})
        expect(merged.failed).toBe(3)
    })

    it("uses the run as is when nothing was stored", () => {
        const run: MergeableStatus = { checked: 1, updated: 0, failed: 0, checkedAt: 9 }
        expect(mergeSourceStatus(undefined, run, ["s1"])).toBe(run)
    })

    it("swaps several sites at once from one run", () => {
        const run: MergeableStatus = { checked: 3, updated: 1, failed: 0, checkedAt: 9, errors: [] }
        const merged = mergeSourceStatus(previous, run, ["s1", "s2"])
        expect(merged.errors).toEqual([])
        expect(merged.relinkTitles).toEqual([])
        expect(merged.failed).toBe(0)
        expect(merged.updated).toBe(3)
    })
})

describe("mergeTitleStatus", () => {
    const scheduledRun = (extra: Partial<MergeableStatus> = {}): MergeableStatus => ({
        checked: 1,
        updated: 0,
        failed: 0,
        checkedAt: 9,
        scheduled: true,
        errors: [],
        relinkTitles: [],
        needsVerify: [],
        failuresBySource: {},
        needsRelink: {},
        causesBySource: {},
        ...extra
    })

    it("replaces the short and empty list notes of the titles it checked, and keeps the others", () => {
        const before = {
            ...previous,
            listTitles: [
                { mangaId: "a", sourceId: "s1", kind: "short" },
                { mangaId: "b", sourceId: "s2", kind: "empty" }
            ]
        } as MergeableStatus
        const run = scheduledRun({ listTitles: [{ mangaId: "d", sourceId: "s1" }] })

        const merged = mergeTitleStatus(before, run, new Set(["a", "d"]), new Set(["s1"]))

        expect(merged.listTitles?.map(row => row.mangaId)).toEqual(["d", "b"])
        expect(
            dropSettledTitles(merged, {
                sitesOf: id => (id === "d" ? undefined : ["s1", "s2"]),
                titlesOn: () => 5
            }).listTitles?.map(row => row.mangaId)
        ).toEqual(["b"])
    })

    it("keeps the problems of titles the run did not check", () => {
        const merged = mergeTitleStatus(previous, scheduledRun(), new Set(["new"]), new Set(["s3"]))
        expect(merged.errors).toEqual(previous.errors)
        expect(merged.relinkTitles).toEqual(previous.relinkTitles)
        expect(merged.failuresBySource).toEqual({ s2: 2, s1: 1 })
        expect(merged.needsVerify).toEqual(previous.needsVerify)
        expect(merged.failed).toBe(3)
        expect(merged.checked).toBe(1)
        expect(merged.scheduled).toBe(true)
    })

    it("replaces the rows and counts of the titles it checked", () => {
        const run = scheduledRun({
            failed: 1,
            errors: [{ mangaId: "c", sourceId: "s2" }],
            failuresBySource: { s2: 1 },
            causesBySource: { s2: { "http-404": 1 } }
        })
        const merged = mergeTitleStatus(previous, run, new Set(["a", "b", "c", "d"]), new Set(["s1", "s2"]))
        expect(merged.errors).toEqual([{ mangaId: "c", sourceId: "s2" }])
        expect(merged.relinkTitles).toEqual([])
        expect(merged.failuresBySource).toEqual({ s2: 1 })
        expect(merged.needsRelink).toEqual({})
        expect(merged.failed).toBe(1)
        expect(merged.needsVerify).toEqual([])
        expect(merged.causesBySource).toEqual({ s2: { "http-404": 1 } })
    })

    it("puts the run's rows first so a capped list keeps the newest", () => {
        const run = scheduledRun({ failed: 1, errors: [{ mangaId: "z", sourceId: "s1" }], failuresBySource: { s1: 1 } })
        const merged = mergeTitleStatus(previous, run, new Set(["z"]), new Set(["s1"]))
        expect(merged.errors?.map(row => row.mangaId)).toEqual(["z", "a", "b", "c"])
        expect(merged.failuresBySource).toEqual({ s1: 2, s2: 2 })
        expect(merged.failed).toBe(4)
    })

    it("uses the run as is when nothing was stored", () => {
        const run = scheduledRun()
        expect(mergeTitleStatus(undefined, run, new Set(), new Set())).toBe(run)
    })

    it("does not count a re-failing title twice when its row fell past the 200-row cap", () => {
        // A full check stored before the id lists existed: 300 failing titles, 200 rows kept.
        const all = Array.from({ length: 300 }, (_, i) => ({ mangaId: `t${i}`, sourceId: "s1" }))
        const stored: MergeableStatus = {
            checked: 300,
            updated: 0,
            failed: 300,
            checkedAt: 1,
            errors: all.slice(0, ERROR_ROWS_CAP),
            failuresBySource: { s1: 300 }
        }
        const rechecked = all.slice(ERROR_ROWS_CAP)
        const run = scheduledRun({
            checked: 100,
            failed: 100,
            errors: rechecked,
            failedTitleIds: { s1: rechecked.map(row => row.mangaId) },
            failuresBySource: { s1: 100 }
        })
        const merged = mergeTitleStatus(stored, run, new Set(rechecked.map(r => r.mangaId)), new Set(["s1"]))
        expect(merged.failed).toBe(300)
        expect(merged.failuresBySource).toEqual({ s1: 300 })
    })

    it("keeps the counts steady over repeated runs that re-check titles whose rows were capped away", () => {
        const ids = Array.from({ length: 250 }, (_, i) => `t${i}`)
        const rows = ids.map(mangaId => ({ mangaId, sourceId: "s1" }))
        const runOf = (checked: string[]): MergeableStatus =>
            scheduledRun({
                checked: checked.length,
                failed: checked.length,
                errors: rows.filter(row => checked.includes(row.mangaId)).slice(0, ERROR_ROWS_CAP),
                relinkTitles: rows.filter(row => checked.includes(row.mangaId)).slice(0, ERROR_ROWS_CAP),
                failedTitleIds: { s1: checked },
                relinkTitleIds: { s2: checked },
                failuresBySource: { s1: checked.length },
                needsRelink: { s2: checked.length }
            })
        let status: MergeableStatus = runOf(ids)
        for (const batch of [ids.slice(200), ids.slice(0, 120), ids.slice(220), ids]) {
            const merged = mergeTitleStatus(status, runOf(batch), new Set(batch), new Set(["s1", "s2"]))
            status = {
                ...merged,
                errors: merged.errors!.slice(0, ERROR_ROWS_CAP),
                relinkTitles: merged.relinkTitles!.slice(0, ERROR_ROWS_CAP)
            }
            expect(status.failed).toBe(250)
            expect(status.failuresBySource).toEqual({ s1: 250 })
            expect(status.needsRelink).toEqual({ s2: 250 })
        }
    })

    it("counts a short list no longer once its title has left the library", () => {
        const stored = scheduledRun({
            shortLists: { s1: 2 },
            listTitles: ["a", "b"].map(mangaId => ({ mangaId, sourceId: "s1", kind: "short" }))
        })
        const left = { sitesOf: (id: string) => (id === "b" ? undefined : ["s1"]), titlesOn: () => 5 }
        expect(dropSettledTitles(stored, left)).toMatchObject({ shortLists: { s1: 1 }, listTitles: [{ mangaId: "a" }] })
    })

    it("takes a title out of its old site's count when a run finds it on another", () => {
        const stored = scheduledRun({ failed: 1, failedTitleIds: { s1: ["a"] }, failuresBySource: { s1: 1 } })
        const run = scheduledRun({ failed: 1, failedTitleIds: { s2: ["a"] }, failuresBySource: { s2: 1 } })
        const merged = mergeTitleStatus(stored, run, new Set(["a"]), new Set(["s2"]))
        expect(merged.failedTitleIds).toEqual({ s2: ["a"] })
        expect(merged.failuresBySource).toEqual({ s2: 1 })
        expect(merged.failed).toBe(1)
    })
})

describe("mergeRetryStatus", () => {
    const stored: MergeableStatus = {
        checked: 91,
        updated: 2,
        failed: 2,
        checkedAt: 1,
        errors: [{ mangaId: "f1", sourceId: "s1" }],
        failedTitleIds: { s1: ["f1", "f2"] },
        failuresBySource: { s1: 2 },
        notReachedIds: { s1: ["n1", "n2"], s2: ["n3"] },
        pausedUntil: { s1: 50, s2: 60 },
        listTitles: [
            { mangaId: "short", sourceId: "s1", kind: "short" },
            { mangaId: "n1", sourceId: "s1", kind: "short" }
        ],
        shortLists: { s1: 4 },
        skippedSources: { s1: 3 }
    }
    const run: MergeableStatus = { checked: 0, updated: 0, failed: 0, checkedAt: 9 }

    it("takes out only the titles it checked, and keeps what is known of the others on the site", () => {
        const merged = mergeRetryStatus(
            stored,
            {
                ...run,
                checked: 2,
                updated: 1,
                listTitles: [{ mangaId: "n1", sourceId: "s1", kind: "short" }],
                shortLists: { s1: 1 }
            },
            new Set(["f1", "n1"])
        )
        expect(merged).toMatchObject({
            checked: 91,
            updated: 3,
            failed: 1,
            checkedAt: 9,
            errors: [],
            failedTitleIds: { s1: ["f2"] },
            notReachedIds: { s1: ["n2"], s2: ["n3"] },
            shortLists: { s1: 4 },
            skippedSources: { s1: 3 },
            listTitles: [{ mangaId: "n1" }, { mangaId: "short" }]
        })
    })

    it("is no new check when the site's pause kept every title from being asked", () => {
        const waiting = { s1: ["f1", "f2", "n1", "n2"] }
        const merged = mergeRetryStatus(stored, { ...run, notReachedIds: waiting, pausedUntil: { s1: 50 } }, new Set())
        expect(merged).toMatchObject({ checkedAt: 1, failed: 0, errors: [], shortLists: { s1: 4 } })
        expect(merged.notReachedIds).toEqual({ ...waiting, s2: ["n3"] })
    })
})

describe("titles that update when the reader visits", () => {
    const visit = (mangaId: string) => ({ mangaId, sourceId: "s", kind: "visit" })
    const short = (mangaId: string) => ({ mangaId, sourceId: "s", kind: "short" })
    const status = (over: Partial<MergeableStatus>): MergeableStatus => ({
        checked: 0,
        updated: 0,
        failed: 0,
        checkedAt: 1,
        ...over
    })
    // A scheduled run that set out to read these titles of the site and got no list for any.
    const scheduled = (stored: MergeableStatus, run: MergeableStatus, ids: string[]) =>
        keepUnreadLists(
            mergeTitleStatus(stored, run, new Set(ids), new Set(["s"])),
            stored,
            new Set(ids),
            new Set(["s"])
        )

    it("leave no short count behind, named by a row or not", () => {
        const run = status({ trackingOnly: { s: 1 }, listTitles: [visit("a")] })
        for (const listTitles of [[short("a")], []]) {
            const merged = scheduled(status({ shortLists: { s: 1 }, listTitles }), run, ["a"])
            expect(merged.shortLists).toEqual({})
            expect(merged).toMatchObject({ listTitles: [visit("a")], trackingOnly: { s: 1 } })
        }
    })

    it("leave the short lists of the site's other titles standing", () => {
        const stored = status({ shortLists: { s: 2 }, listTitles: [short("a"), short("b")] })
        const merged = scheduled(stored, status({ trackingOnly: { s: 1 }, listTitles: [visit("a")] }), ["a"])
        expect(merged).toMatchObject({ shortLists: { s: 1 }, listTitles: [visit("a"), short("b")] })
    })

    it("are all counted when a run reaches only some of them", () => {
        const stored = status({ trackingOnly: { s: 2 }, listTitles: [visit("a"), visit("b")] })
        const merged = scheduled(stored, status({ trackingOnly: { s: 1 }, listTitles: [visit("a")] }), ["a"])
        expect(merged.trackingOnly).toEqual({ s: 2 })
    })

    it("say what went wrong instead when the next check met an error", () => {
        const stored = status({ trackingOnly: { s: 1 }, listTitles: [visit("a")] })
        const merged = scheduled(stored, status({ errors: [{ mangaId: "a", sourceId: "s" }] }), ["a"])
        expect(merged.listTitles).toEqual([])
        expect(merged.trackingOnly).toEqual({})
    })

    it("leave the visit count when Retry now read them, and no key of their own", () => {
        const stored = status({ trackingOnly: { s: 1, t: 4 }, listTitles: [visit("a")], notReachedIds: { s: ["a"] } })
        const merged = mergeRetryStatus(stored, status({ checked: 1 }), new Set(["a"]))
        expect(merged.trackingOnly).toEqual({ t: 4 })
        expect(merged.listTitles).toEqual([])
        expect(Object.keys(merged)).not.toContain("visitLists")
    })
})

describe("mergeSourceStatus title id lists", () => {
    it("swaps the re-checked site's ids and keeps the rest, so a later scheduled merge counts right", () => {
        const stored: MergeableStatus = {
            checked: 3,
            updated: 0,
            failed: 3,
            checkedAt: 1,
            failedTitleIds: { s1: ["a", "b"], s2: ["c"] },
            failuresBySource: { s1: 2, s2: 1 }
        }
        const run: MergeableStatus = {
            checked: 1,
            updated: 0,
            failed: 0,
            checkedAt: 2,
            failedTitleIds: {},
            failuresBySource: {}
        }
        const merged = mergeSourceStatus(stored, run, ["s2"])
        expect(merged.failedTitleIds).toEqual({ s1: ["a", "b"] })
        expect(merged.failed).toBe(2)
    })
})

describe("mergeSiteOffTitles", () => {
    const off = (mangaId: string, sourceId: string) => ({ mangaId, title: mangaId, sourceId, reason: "site-off" })

    it("starts a status no check has filled in when there is none yet", () => {
        const merged = mergeSiteOffTitles(undefined, [off("a", "s1"), off("b", "s1"), off("c", "s2")])
        expect(merged).toMatchObject({ checked: 0, updated: 0, failed: 0, checkedAt: 0 })
        expect(merged.relinkTitles?.map(row => row.mangaId)).toEqual(["a", "b", "c"])
        expect(merged.needsRelink).toEqual({ s1: 2, s2: 1 })
    })

    it("adds the site-off titles to a check's status without counting a title twice", () => {
        const stored: MergeableStatus = {
            ...previous,
            relinkTitles: [{ mangaId: "d", sourceId: "s1", reason: "no-link" }, off("e", "s3")],
            relinkTitleIds: { s1: ["d"], s3: ["e"] },
            needsRelink: { s1: 1, s3: 1 }
        }
        const merged = mergeSiteOffTitles(stored, [off("e", "s3"), off("f", "s3")])
        expect(merged.relinkTitles?.map(row => row.mangaId)).toEqual(["e", "f", "d"])
        expect(merged.needsRelink).toEqual({ s3: 2, s1: 1 })
        expect(merged).toMatchObject({ checked: 10, failed: 3, checkedAt: 1, errors: previous.errors })
    })

    it("drops a title whose site is back on and keeps the other relink rows", () => {
        const stored = mergeSiteOffTitles(
            { ...previous, relinkTitles: [{ mangaId: "d", sourceId: "s1", reason: "no-link" }] },
            [off("e", "s3"), off("f", "s4")]
        )
        const merged = mergeSiteOffTitles(stored, [off("f", "s4")])
        expect(merged.relinkTitles?.map(row => row.mangaId)).toEqual(["f", "d"])
        expect(merged.needsRelink).toEqual({ s4: 1, s1: 1 })
    })

    it("gives the same answer again, so the stored status settles", () => {
        const once = mergeSiteOffTitles(previous, [off("e", "s3")])
        expect(mergeSiteOffTitles(once, [off("e", "s3")])).toEqual(once)
    })

    it("keeps its titles through a scheduled run that checked only some of them", () => {
        const stored = mergeSiteOffTitles(undefined, [off("a", "s1"), off("b", "s1"), off("c", "s2")])
        const run: MergeableStatus = {
            checked: 1,
            updated: 0,
            failed: 0,
            checkedAt: 5,
            errors: [],
            relinkTitles: [off("a", "s1")],
            relinkTitleIds: { s1: ["a"] },
            needsRelink: { s1: 1 }
        }
        const merged = mergeTitleStatus(stored, run, new Set(["a"]), new Set(["s1"]))
        expect(merged.relinkTitles?.map(row => row.mangaId).sort()).toEqual(["a", "b", "c"])
        expect(merged.needsRelink).toEqual({ s1: 2, s2: 1 })
        expect(merged.checkedAt).toBe(5)
    })
})

describe("dropSettledTitles", () => {
    const library = (sites: Record<string, string[]>) => ({
        sitesOf: (id: string) => sites[id],
        titlesOn: (sourceId: string) => Object.values(sites).filter(list => list.includes(sourceId)).length
    })
    const everyTitle = { a: ["s1"], b: ["s2"], c: ["s2"], d: ["s1"] }

    it("hands back the same status when every title is still checked where it failed", () => {
        expect(dropSettledTitles(previous, library(everyTitle))).toBe(previous)
    })

    it("takes a title that is gone out of the rows and the counts", () => {
        const { b: _gone, ...left } = everyTitle
        const next = dropSettledTitles(previous, library(left))

        expect(next.errors?.map(row => row.mangaId)).toEqual(["a", "c"])
        expect(next).toMatchObject({ failed: 2, failuresBySource: { s1: 1, s2: 1 }, needsRelink: { s1: 1 } })
    })

    it("takes out a title that moved to another site, and keeps one whose link names the failing site", () => {
        const next = dropSettledTitles(previous, library({ ...everyTitle, a: ["s3"], d: ["s4", "s1"] }))

        expect(next.failuresBySource).toEqual({ s2: 2 })
        expect(next.relinkTitles?.map(row => row.mangaId)).toEqual(["d"])
    })

    it("keeps the part of a count no row names", () => {
        const { a: _gone, ...left } = everyTitle
        const next = dropSettledTitles({ ...previous, failed: 12, failuresBySource: { s1: 10, s2: 2 } }, library(left))

        expect(next).toMatchObject({ failed: 11, failuresBySource: { s1: 9, s2: 2 }, failedUnlisted: { s1: 9 } })
    })

    it("never shows more titles waiting on a site than the site has", () => {
        const notices = {
            ...previous,
            needsVerify: [{ origin: "https://s2.example", sourceId: "s2", count: 4 }],
            shortLists: { s1: 2, s9: 1 }
        }
        const next = dropSettledTitles(notices, library(everyTitle))

        expect(next.needsVerify).toEqual([{ origin: "https://s2.example", sourceId: "s2", count: 2 }])
        expect(next.shortLists).toEqual({ s1: 2 })
    })

    it("counts a title that updates on a visit no longer once it has left the library", () => {
        const visits = {
            ...previous,
            listTitles: ["b", "gone"].map(mangaId => ({ mangaId, sourceId: "s2", kind: "visit" })),
            trackingOnly: { s2: 2 }
        }
        expect(dropSettledTitles(visits, library(everyTitle)).trackingOnly).toEqual({ s2: 1 })
    })

    it("keeps the row of a check that could not start", () => {
        const failed = { ...previous, errors: [{ mangaId: "", title: "Update check" }], failuresBySource: {} }
        expect(dropSettledTitles(failed, library(everyTitle)).errors).toHaveLength(1)
    })
})

describe("capErrorRows", () => {
    const rows = (sourceId: string, cause: string, n: number) =>
        Array.from({ length: n }, (_, i) => ({ mangaId: `${sourceId}-${cause}-${i}`, sourceId, cause }))

    it("keeps a row of every site and cause, then those that need the reader", () => {
        const kept = capErrorRows(
            [...rows("s1", "http-503", 300), ...rows("s2", "timeout", 5), ...rows("s2", "http-404", 50)],
            ERROR_ROWS_CAP
        )
        expect(kept).toHaveLength(ERROR_ROWS_CAP)
        expect(kept.filter(row => row.cause === "http-404")).toHaveLength(50)
        expect(kept.some(row => row.cause === "timeout")).toBe(true)
        expect(kept.filter(row => row.sourceId === "s1").length).toBeGreaterThan(100)
    })

    it("changes nothing below the limit", () => {
        const few = rows("s1", "http-503", 3)
        expect(capErrorRows(few, ERROR_ROWS_CAP)).toBe(few)
    })
})
