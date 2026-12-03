import { describe, expect, it } from "vitest"
import type { SyncItem } from "./account"
import { buildPatch, dirtyFields, joinNotes, laterCopyValues, mergePulled } from "./sync-merge"

describe("laterCopyValues", () => {
    const here = { rating: 2, notes: "mine", nsfw: false, readingStatus: "reading" as const }
    const shadow = { ...here, clientUpdatedAt: 1000 }

    it("takes the copy's values when it changed after the account last showed the title here", () => {
        const copy = { rating: 5, notes: "theirs", nsfw: true, clientUpdatedAt: 2000 }
        expect(laterCopyValues(here, shadow, copy, 9000)).toEqual({ rating: 5, nsfw: true })
    })

    it("keeps the values here when the copy is older, and leaves notes to the merge either way", () => {
        const copy = { rating: 5, notes: "theirs", clientUpdatedAt: 500 }
        expect(laterCopyValues(here, shadow, copy, 9000)).toEqual({ rating: 2 })
    })

    it("keeps a value changed here since the last sync", () => {
        const copy = { rating: 5, clientUpdatedAt: 2000 }
        expect(laterCopyValues({ ...here, rating: 4 }, shadow, copy, 9000)).toEqual({ rating: 4 })
    })

    it("keeps a clear made here since the last sync instead of filling it from the copy", () => {
        const copy = { rating: 5, nsfw: true, clientUpdatedAt: 2000 }
        const cleared = { notes: "mine", readingStatus: "reading" as const }
        expect(laterCopyValues(cleared, shadow, copy, 9000)).toStrictEqual({ rating: undefined, nsfw: undefined })
        expect(laterCopyValues({}, undefined, copy, 0)).toEqual({})
    })

    it("keeps a reading status cleared here after the copy set its own", () => {
        const copy = { readingStatus: "completed" as const, readingStatusUpdatedAt: 2500, clientUpdatedAt: 4000 }
        expect(laterCopyValues({ readingStatusUpdatedAt: 3000 }, shadow, copy, 9000)).toStrictEqual({
            readingStatus: undefined
        })
    })

    it("compares the row clock here when there is no shadow", () => {
        const copy = { rating: 5, clientUpdatedAt: 2000 }
        expect(laterCopyValues(here, undefined, copy, 1500)).toEqual({ rating: 5 })
        expect(laterCopyValues(here, undefined, copy, 2500)).toEqual({ rating: 2 })
    })

    it("decides reading status by its own clock", () => {
        const stamped = { ...here, readingStatusUpdatedAt: 3000 }
        const copy = { readingStatus: "completed" as const, readingStatusUpdatedAt: 2500, clientUpdatedAt: 4000 }
        expect(laterCopyValues(stamped, shadow, copy, 9000)).toEqual({ readingStatus: "reading" })
        expect(laterCopyValues(stamped, shadow, { ...copy, readingStatusUpdatedAt: 3500 }, 9000)).toEqual({
            readingStatus: "completed",
            readingStatusUpdatedAt: 3500
        })
    })

    it("leaves a field only the title here holds to the merge", () => {
        expect(laterCopyValues({ rating: 2 }, undefined, { notes: "theirs", clientUpdatedAt: 5000 }, 0)).toEqual({})
    })
})

describe("joinNotes", () => {
    it("does not repeat a note already held, but keeps one that only appears inside a longer note", () => {
        expect(joinNotes("a\n\nb", "b")).toBe("a\n\nb")
        expect(joinNotes("good book", "ok")).toBe("good book\n\nok")
    })
})

const base: SyncItem = {
    clientId: "a",
    title: "A",
    normalizedTitle: "a",
    rating: 3,
    notes: "note",
    lastReadChapterNumber: 10,
    latestChapterNumber: 20,
    lastReadAt: 1000,
    readingStatus: null,
    readingStatusUpdatedAt: null,
    clientUpdatedAt: 5000
}

describe("dirtyFields", () => {
    it("is empty when nothing changed, and treats missing and null as the same", () => {
        expect(dirtyFields({ ...base, nsfw: null }, base)).toEqual([])
    })

    it("treats an empty list or empty text as the same as no value", () => {
        expect(dirtyFields({ ...base, genres: [] }, { ...base, genres: null })).toEqual([])
        expect(dirtyFields({ ...base, categories: [] }, base)).toEqual([])
        expect(dirtyFields({ ...base, notes: "" }, { ...base, notes: null })).toEqual([])
    })

    it("names only what changed", () => {
        expect(dirtyFields({ ...base, rating: 5, notes: null }, base)).toEqual(["rating", "notes"])
    })
})

describe("buildPatch", () => {
    it("sends nothing when nothing changed", () => {
        expect(buildPatch(base, base, 9000)).toBeNull()
    })

    it("sends only the changed field, and null to clear", () => {
        expect(buildPatch({ ...base, notes: null }, base, 9000)).toEqual({
            clientId: "a",
            patch: true,
            clientUpdatedAt: 9000,
            notes: null
        })
    })

    it("never sends a clock older than the server's, even with a slow device clock", () => {
        expect(buildPatch({ ...base, rating: 4 }, base, 100)?.clientUpdatedAt).toBe(5001)
    })

    it("stamps a status change", () => {
        const patch = buildPatch({ ...base, readingStatus: "paused", readingStatusUpdatedAt: 7000 }, base, 9000)
        expect(patch).toMatchObject({ readingStatus: "paused", readingStatusUpdatedAt: 7000 })
    })

    it("carries a reset stamp only when the reset is new", () => {
        const lowered = { ...base, lastReadChapterNumber: 2, progressResetAt: 8000 }
        expect(buildPatch(lowered, base, 9000)).toMatchObject({ lastReadChapterNumber: 2, progressResetAt: 8000 })
        const again = { ...lowered, lastReadChapterNumber: 3 }
        expect(buildPatch(again, { ...base, progressResetAt: 8000 }, 9000)).not.toHaveProperty("progressResetAt")
    })

    it("carries the latest chapter's reset stamp", () => {
        const repaired = { ...base, latestChapterNumber: 5, latestResetAt: 8000 }
        expect(buildPatch(repaired, base, 9000)).toMatchObject({ latestChapterNumber: 5, latestResetAt: 8000 })
    })
})

describe("mergePulled", () => {
    const merge = (local: Partial<SyncItem>, shadow: Partial<SyncItem>, remote: Partial<SyncItem>) =>
        mergePulled({ ...base, ...local }, { ...base, ...shadow }, { ...base, ...remote }, 6000)

    it("takes what only the server changed, including a clear", () => {
        expect(merge({}, {}, { rating: 5, notes: null }).changes).toEqual({ rating: 5, notes: null })
    })

    it("takes the server's genres when the local list is only empty, not edited", () => {
        const { changes, kept } = merge({ genres: [] }, { genres: null }, { genres: ["Action"] })
        expect(changes).toEqual({ genres: ["Action"] })
        expect(kept).toEqual([])
    })

    it("keeps a local edit when the server changed something else", () => {
        const { changes, kept } = merge({ notes: "mine" }, {}, { rating: 5 })
        expect(changes).toEqual({ rating: 5 })
        expect(kept).toEqual(["notes"])
    })

    it("keeps a local clear instead of bringing the value back", () => {
        const { changes, kept } = merge({ rating: null }, {}, {})
        expect(changes).toEqual({})
        expect(kept).toEqual(["rating"])
    })

    it("does not blank an app's rating because this device never had one", () => {
        const { changes } = merge({ rating: null }, { rating: null }, { rating: 4 })
        expect(changes).toEqual({ rating: 4 })
    })

    it("never lowers progress without a reset", () => {
        const { changes, kept } = merge({ lastReadChapterNumber: 30 }, { lastReadChapterNumber: 10 }, {})
        expect(changes).not.toHaveProperty("lastReadChapterNumber")
        expect(kept).toContain("lastReadChapterNumber")
    })

    it("raises progress from the server even over a local edit", () => {
        const { changes } = merge({ lastReadChapterNumber: 12 }, {}, { lastReadChapterNumber: 15 })
        expect(changes.lastReadChapterNumber).toBe(15)
    })

    it("lowers progress when the server holds a newer reset, and clears the time with it", () => {
        const { changes } = merge(
            { lastReadChapterNumber: 30, lastReadAt: 2000 },
            {},
            { lastReadChapterNumber: null, lastReadAt: null, progressResetAt: 7000 }
        )
        expect(changes).toMatchObject({ lastReadChapterNumber: null, lastReadAt: null })
    })

    it("keeps a local reset that is newer than the server's progress", () => {
        const { changes, kept } = merge(
            { lastReadChapterNumber: 2, progressResetAt: 7000 },
            {},
            { lastReadChapterNumber: 15 }
        )
        expect(changes).not.toHaveProperty("lastReadChapterNumber")
        expect(kept).toContain("lastReadChapterNumber")
    })

    it("applies a repair that lowers the latest chapter", () => {
        const { changes } = merge(
            { latestChapterNumber: 999 },
            { latestChapterNumber: 999 },
            {
                latestChapterNumber: 20,
                latestResetAt: 7000
            }
        )
        expect(changes.latestChapterNumber).toBe(20)
    })

    it("lets the newest status win by its own clock, whichever row is newer", () => {
        const theirs = merge(
            { readingStatus: "paused", readingStatusUpdatedAt: 7000 },
            {},
            { readingStatus: "dropped", readingStatusUpdatedAt: 8000 }
        )
        expect(theirs.changes.readingStatus).toBe("dropped")
        const mine = merge(
            { readingStatus: "paused", readingStatusUpdatedAt: 8000 },
            {},
            { readingStatus: "dropped", readingStatusUpdatedAt: 7000 }
        )
        expect(mine.changes).not.toHaveProperty("readingStatus")
        expect(mine.kept).toContain("readingStatus")
    })

    it("with no shadow, lets the newer row win", () => {
        const older = mergePulled(
            { ...base, notes: "mine" },
            undefined,
            { ...base, notes: "theirs", clientUpdatedAt: 1 },
            6000
        )
        expect(older.changes).toEqual({})
        expect(older.kept).toEqual(["notes"])
        const newer = mergePulled(
            { ...base, notes: "mine" },
            undefined,
            { ...base, notes: "theirs", clientUpdatedAt: 9000 },
            6000
        )
        expect(newer.changes).toEqual({ notes: "theirs" })
    })
})

describe("review fixes", () => {
    it("a reset elsewhere does not wipe chapters read here after it", () => {
        const { changes, kept } = mergePulled(
            { lastReadChapterNumber: 60, lastReadAt: 1100, progressResetAt: null },
            {},
            { lastReadChapterNumber: null, lastReadAt: null, progressResetAt: 1000, clientUpdatedAt: 1000 },
            1100
        )
        expect(changes).not.toHaveProperty("lastReadChapterNumber")
        expect(kept).toContain("lastReadChapterNumber")
    })

    it("still takes a reset elsewhere over reading done before it", () => {
        const { changes } = mergePulled(
            { lastReadChapterNumber: 60, lastReadAt: 900, progressResetAt: null },
            {},
            { lastReadChapterNumber: null, lastReadAt: null, progressResetAt: 1000, clientUpdatedAt: 1000 },
            900
        )
        expect(changes).toMatchObject({ lastReadChapterNumber: null, lastReadAt: null })
    })

    it("takes chapters read elsewhere after a reset made here", () => {
        const { changes } = mergePulled(
            { lastReadChapterNumber: null, lastReadAt: null, progressResetAt: 1000 },
            {},
            { lastReadChapterNumber: 60, lastReadAt: 1100, progressResetAt: null, clientUpdatedAt: 1100 },
            1000
        )
        expect(changes).toMatchObject({ lastReadChapterNumber: 60, lastReadAt: 1100 })
    })

    it("stamps a status cleared by reading, so the account takes it", () => {
        const current = { clientId: "x", title: "X", normalizedTitle: "x", clientUpdatedAt: 50 }
        const patch = buildPatch(
            { ...current, readingStatus: null, readingStatusUpdatedAt: 100 },
            { readingStatus: "paused", readingStatusUpdatedAt: 100, clientUpdatedAt: 50 },
            999
        )
        expect(patch).toMatchObject({ readingStatus: null, readingStatusUpdatedAt: 999 })
    })

    it("keeps a status change's own newer stamp", () => {
        const current = { clientId: "x", title: "X", normalizedTitle: "x", clientUpdatedAt: 50 }
        const patch = buildPatch(
            { ...current, readingStatus: "dropped", readingStatusUpdatedAt: 300 },
            { readingStatus: "paused", readingStatusUpdatedAt: 100, clientUpdatedAt: 50 },
            999
        )
        expect(patch).toMatchObject({ readingStatus: "dropped", readingStatusUpdatedAt: 300 })
    })
})
