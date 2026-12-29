import { describe, expect, it } from "vitest"
import type { SyncItem } from "./account"
import { buildPatch, dirtyFields, joinNotes, laterCopyValues, mergePulled, movedCopyValues } from "./sync-merge"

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

    it("a planning nobody chose yields to a status without a time, whichever changed later", () => {
        for (const clientUpdatedAt of [500, 9500]) {
            const dropped = { readingStatus: "dropped" as const, clientUpdatedAt }
            const planning = { readingStatus: "planning" as const, clientUpdatedAt }
            expect(laterCopyValues({ readingStatus: "planning" }, undefined, dropped, 9000)).toEqual({
                readingStatus: "dropped"
            })
            expect(laterCopyValues({ readingStatus: "dropped" }, undefined, planning, 9000)).toEqual({
                readingStatus: "dropped"
            })
        }
    })

    it("leaves a field only the title here holds to the merge", () => {
        expect(laterCopyValues({ rating: 2 }, undefined, { notes: "theirs", clientUpdatedAt: 5000 }, 0)).toEqual({})
    })
})

describe("joinNotes", () => {
    it("does not repeat a note already held, but keeps one that only appears inside a longer note", () => {
        expect(joinNotes("a\n\nb", "b")).toBe("a\n\nb")
        expect(joinNotes("good book", "ok")).toBe("good book\n\nok")
        expect(joinNotes("Good art", "Good art\n\nSlow middle arc")).toBe("Good art\n\nSlow middle arc")
    })

    it("does not repeat a paragraph both notes hold", () => {
        expect(joinNotes("a\n\nb", "b\n\nc")).toBe("a\n\nb\n\nc")
        expect(joinNotes("a\n\nb", "c\n\nb")).toBe("a\n\nb\n\nc")
    })

    it("is stable when joined again, in both directions", () => {
        const joined = joinNotes("A", "B")
        expect(joinNotes(joined, "B")).toBe(joined)
        expect(joinNotes("A", joined)).toBe(joined)
        expect(joinNotes(joined, "A")).toBe(joined)
        expect(joinNotes("B", joined)).toBe(joined)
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

    const found = [
        { coverUrl: "https://reader.example/covers/a.jpg" },
        { genres: ["Drama"] },
        { status: "completed" as const },
        { anilistId: 7 }
    ]

    it.each([...found, Object.assign({}, ...found)])(
        "sends what a lookup found as no newer than what the account last showed, so a removal made since wins (%o)",
        change => {
            expect(buildPatch({ ...base, ...change }, base, 9000)).toEqual({
                clientId: "a",
                patch: true,
                clientUpdatedAt: 5001,
                ...change
            })
        }
    )

    it.each(found)("keeps the device's clock when the reader also edited the title (%o)", change => {
        expect(buildPatch({ ...base, ...change, rating: 4 }, base, 9000)?.clientUpdatedAt).toBe(9000)
        expect(buildPatch({ ...base, ...change, clientUpdatedAt: 6000 }, base, 9000)?.clientUpdatedAt).toBe(9000)
    })

    it.each([{ latestChapterNumber: 99 }, { notes: "x" }, { title: "Other" }, { sourceId: "other" }])(
        "keeps the device's clock on every other change (%o)",
        change => {
            expect(buildPatch({ ...base, ...change }, base, 9000)?.clientUpdatedAt).toBe(9000)
        }
    )

    it("sends a name cut to match another title as found, unless the reader edited the title too", () => {
        const named = { ...base, title: "Sword World", normalizedTitle: "sword world" }
        const patch = (row: typeof named) => buildPatch(row, base, 9000, { joinedName: true })
        expect(patch(named)?.clientUpdatedAt).toBe(5001)
        expect(patch({ ...named, rating: 4 })?.clientUpdatedAt).toBe(9000)
        expect(patch({ ...named, clientUpdatedAt: 6000 })?.clientUpdatedAt).toBe(9000)
    })

    it("stamps a status change", () => {
        const patch = buildPatch({ ...base, readingStatus: "paused", readingStatusUpdatedAt: 7000 }, base, 9000)
        expect(patch).toMatchObject({ readingStatus: "paused", readingStatusUpdatedAt: 7000 })
    })

    it.each(["paused", null])("sends when %s was set again, which is all that is new", readingStatus => {
        const shown = { ...base, readingStatus, readingStatusUpdatedAt: 3000 }
        expect(buildPatch({ ...shown, readingStatusUpdatedAt: 7000 }, shown, 9000)).toEqual({
            clientId: base.clientId,
            patch: true,
            clientUpdatedAt: 9000,
            readingStatus,
            readingStatusUpdatedAt: 7000
        })
        expect(buildPatch({ ...shown, readingStatusUpdatedAt: 2000 }, shown, 9000)).toBeNull()
    })

    it("sends a planning nobody chose as a status without a time", () => {
        const patch = buildPatch({ ...base, readingStatus: "planning" }, base, 9000)
        expect(patch).toMatchObject({ readingStatus: "planning", readingStatusUpdatedAt: 0 })
        const chosen = { ...base, readingStatus: "planning" as const, readingStatusUpdatedAt: 7000 }
        expect(buildPatch(chosen, base, 9000)).toMatchObject({ readingStatusUpdatedAt: 7000 })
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

    it("a planning nobody chose yields to a status without a time, whichever row is newer", () => {
        for (const updatedAt of [1, 99_000]) {
            const opened = { ...base, readingStatus: "planning" as const }
            const dropped = { ...base, readingStatus: "dropped" as const }
            expect(mergePulled(opened, undefined, dropped, updatedAt).changes.readingStatus).toBe("dropped")
            const kept = mergePulled(dropped, undefined, opened, updatedAt)
            expect(kept.changes).not.toHaveProperty("readingStatus")
            expect(kept.kept).toContain("readingStatus")
        }
    })

    it("a planning nobody chose replaces a status the account gave up, unless it was set here since", () => {
        const dropped = { ...base, readingStatus: "dropped" as const, readingStatusUpdatedAt: 7000 }
        const opened = { ...base, readingStatus: "planning" as const, clientUpdatedAt: 8000 }
        expect(mergePulled(dropped, dropped, opened, 7000).changes).toEqual({
            readingStatus: "planning",
            readingStatusUpdatedAt: null
        })
        const setSince = mergePulled({ ...dropped, readingStatusUpdatedAt: 7500 }, dropped, opened, 7500)
        expect(setSince.changes).toEqual({})
        expect(setSince.kept).toEqual(["readingStatus"])
    })

    it("with no shadow, lets the newer row win", () => {
        const older = mergePulled({ ...base, rating: 2 }, undefined, { ...base, rating: 5, clientUpdatedAt: 1 }, 6000)
        expect(older.changes).toEqual({})
        expect(older.kept).toEqual(["rating"])
        const newer = mergePulled(
            { ...base, rating: 2 },
            undefined,
            { ...base, rating: 5, clientUpdatedAt: 9000 },
            6000
        )
        expect(newer.changes).toEqual({ rating: 5 })
    })
})

describe("mergePulled of notes written on two devices", () => {
    const pull = (mine: string | null, theirs: string | null, known?: Parameters<typeof mergePulled>[1]) =>
        mergePulled({ ...base, notes: mine }, known, { ...base, notes: theirs }, 6000).changes.notes

    it("joins them when neither device had seen a note, in one order whichever comes first", () => {
        expect(pull("Slow start", "Good art")).toBe("Good art\n\nSlow start")
        expect(pull("Good art", "Slow start")).toBe("Good art\n\nSlow start")
        expect(pull("Slow start", "Good art", { ...base, notes: null })).toBe("Good art\n\nSlow start")
    })

    it("repeats no note the other already holds", () => {
        expect(pull("Good art", "Good art\n\nSlow start")).toBe("Good art\n\nSlow start")
        const { changes, kept } = mergePulled(
            { ...base, notes: "Good art\n\nSlow start" },
            undefined,
            { ...base, notes: "Slow start" },
            6000
        )
        expect(changes.notes).toBeUndefined()
        expect(kept).toEqual(["notes"])
    })

    it("keeps the paragraphs of a note together", () => {
        expect(pull("B one\n\nA two", "C")).toBe("B one\n\nA two\n\nC")
    })

    it("lets an edit stand alone once a note was shared, sent or not yet answered", () => {
        expect(pull("Mine", "Theirs", { ...base, notes: "Shared" })).toBeUndefined()
        expect(pull("Mine", "Theirs", { ...base, notes: null, sent: { notes: "Sent" } })).toBeUndefined()
        expect(pull(null, "Theirs", { ...base, notes: null })).toBe("Theirs")
        expect(pull("Mine", null, { ...base, notes: null })).toBeUndefined()
    })

    it("joins none longer than the account takes", () => {
        const [mine, theirs] = ["a".repeat(2499), "b".repeat(2499)]
        expect(pull(mine, theirs)).toHaveLength(5000)
        expect(pull(`${mine}a`, theirs, { ...base, notes: null })).toBeUndefined()
    })
})

describe("mergePulled of tags put on two devices", () => {
    type Known = Parameters<typeof mergePulled>[1]
    const pull = (mine: string[], theirs: string[], known?: Known, history?: Parameters<typeof mergePulled>[4]) =>
        mergePulled({ ...base, categories: mine }, known, { ...base, categories: theirs }, 6000, history)

    it("keeps those of both when neither device had seen any, whichever is newer", () => {
        for (const known of [undefined, { ...base, categories: null }, { ...base, categories: [] }]) {
            expect(pull(["weekly"], ["shelf"], known).changes.categories).toEqual(["shelf", "weekly"])
            expect(pull(["weekly"], ["shelf"], known).kept).not.toContain("categories")
        }
        expect(pull(["shelf", "weekly"], ["shelf"]).kept).toEqual(["categories"])
        expect(pull([], ["shelf"]).changes.categories).toEqual(["shelf"])
        expect(pull(["weekly"], []).kept).toEqual(["categories"])
    })

    it("lets a change stand alone once tags were shared, but not where they were only sent without an answer", () => {
        expect(pull(["weekly"], ["shelf"], { ...base, categories: ["old"] }).kept).toEqual(["categories"])
        const sent = { ...base, categories: null, sent: { categories: ["sent"] } }
        expect(pull(["weekly"], ["shelf"], sent).changes.categories).toEqual(["shelf", "weekly"])
        expect(pull(["shelf", "weekly"], ["shelf"], sent).changes.categories).toBeUndefined()
        // Changed or taken off here after they were sent, and the account has just those.
        expect(pull(["weekly"], ["sent"], sent).kept).toEqual(["categories"])
        expect(pull([], ["sent"], sent).kept).toEqual(["categories"])
    })

    it("joins those of a file or restore point where the account has another one, but none that came with a move", () => {
        const rewritten = { ...base, categories: null, outdated: "rewritten" as const }
        for (const [known, history] of [
            [undefined, { isBack: true }],
            [undefined, { fromFile: true }],
            [rewritten]
        ] as const) {
            expect(pull(["own"], ["shelf"], known, history).changes.categories).toEqual(["shelf", "own"])
            // The later side decides, as it can have taken the other tag off.
            const theirs = { ...base, categories: ["shelf"], clientUpdatedAt: 9000 }
            const { changes } = mergePulled({ ...base, categories: ["shelf", "own"] }, known, theirs, 6000, history)
            expect(changes.categories).toEqual(["shelf"])
        }
        const { changes, kept } = pull(["old"], ["shelf"], undefined, { isOlder: true })
        expect([changes.categories, kept]).toEqual([undefined, ["categories"]])
    })
})

describe("mergePulled when what the account holds is not known for sure", () => {
    const empty = { ...base, rating: null, notes: null, status: "unknown" }
    const account = (extra: Partial<SyncItem>) => ({ ...base, status: "ongoing", ...extra })

    it("takes what the account holds for a field never set here, though the row here is newer", () => {
        const { changes, kept } = mergePulled(empty, undefined, account({}), 6000)
        expect(changes).toEqual({ rating: 3, notes: "note", status: "ongoing" })
        expect(kept).toEqual([])
    })

    it("keeps a clear of a value the account was known to hold", () => {
        const known = { rating: 3, outdated: "rewritten" as const }
        const { changes, kept } = mergePulled(empty, known, account({}), 6000)
        expect(changes).toEqual({ notes: "note", status: "ongoing" })
        expect(kept).toEqual(["rating"])
        expect(mergePulled(empty, known, account({}), 4000).changes.rating).toBe(3)
        // On a new link the library here was not replaced, so the clear is an edit whichever row is newer.
        const relinked = { ...account({ notes: null }), outdated: "relinked" as const }
        expect(mergePulled({ ...empty, status: "ongoing" }, relinked, account({}), 4000).kept).toEqual(["rating"])
    })

    it("takes a newer empty value as a clear only where the account was known to hold one", () => {
        const newer = account({ rating: null, status: null, clientUpdatedAt: 9000 })
        expect(mergePulled(base, undefined, newer, 6000).kept).toEqual(["rating"])
        expect(mergePulled(base, { rating: 3, outdated: "rewritten" }, newer, 6000).changes).toEqual({ rating: null })
    })

    it("does not count a value the account once showed as an edit here, though the row here is newer", () => {
        const known = { rating: 3, notes: "older", outdated: "rewritten" as const }
        const { changes, kept } = mergePulled(base, known, account({ rating: 5, notes: "theirs" }), 6000)
        expect(changes).toEqual({ rating: 5, status: "ongoing" })
        expect(kept).toEqual(["notes"])
    })

    it("still counts a change in a field a restore or import left alone as an edit here", () => {
        const known = { ...base, outdated: "rewritten" as const, intact: ["rating" as const] }
        const mine = { ...base, rating: 5, notes: "from the file" }
        const { changes, kept } = mergePulled(mine, known, account({ clientUpdatedAt: 9000 }), 6000)
        expect(kept).toEqual(["rating"])
        expect(changes).toMatchObject({ notes: "note" })
        const theirs = account({ rating: 4, clientUpdatedAt: 9000 })
        expect(mergePulled(mine, known, theirs, 6000).kept).toEqual(["rating"])
        // Made while signed out, it may be the older of the two.
        expect(mergePulled(mine, { ...known, relinked: true }, theirs, 6000).changes.rating).toBe(4)
    })

    it("keeps a note or tags the account cannot take, however new its own are", () => {
        const known = { ...base, outdated: "rewritten" as const }
        const theirs = account({ notes: "theirs", categories: ["theirs"], status: null, clientUpdatedAt: 9000 })
        const pull = (mine: Partial<SyncItem>, shown = known) =>
            mergePulled({ ...base, status: null, ...mine }, shown, theirs, 6000).kept
        const [note, tag, many] = ["n".repeat(5000), "g".repeat(100), Array.from({ length: 100 }, (_, i) => `tag ${i}`)]
        expect(pull({ notes: note, categories: [tag] })).toEqual([])
        expect(pull({ notes: note, categories: many })).toEqual([])
        expect(pull({ notes: `${note}n`, categories: ["fits", `${tag}g`] })).toEqual(["notes", "categories"])
        expect(pull({ notes: `${note}n`, categories: [...many, "tag"] })).toEqual(["notes", "categories"])
        // One it showed before it did take.
        expect(pull({ notes: `${note}n` }, { ...known, notes: `${note}n` })).toEqual([])
    })
    it("lets the newer row decide between two values when nothing is known", () => {
        const other = { ...base, rating: 5 }
        expect(mergePulled(base, undefined, other, 6000).kept).toEqual(["rating"])
        expect(mergePulled(base, undefined, other, 4000).changes).toEqual({ rating: 5 })
    })

    it("keeps an edit changed back after a push that was taken without an answer", () => {
        const known = { ...base, sent: { rating: 4 } }
        const taken = { ...base, rating: 4, clientUpdatedAt: 9000 }
        expect(mergePulled(base, known, taken, 6000).kept).toEqual(["rating"])
        expect(mergePulled({ ...base, rating: null }, known, taken, 6000).kept).toEqual(["rating"])
        // Another device's value is not the one sent, so it arrives.
        expect(mergePulled(base, known, { ...taken, rating: 5 }, 6000).changes).toEqual({ rating: 5 })
    })

    it("decides manual tracking by the newer row between two sources, and like any field on one", () => {
        const here = { ...base, sourceId: "a", manualTracking: null }
        const there = { ...base, manualTracking: true }
        expect(mergePulled(here, undefined, { ...there, sourceId: "b" }, 6000).kept).toContain("manualTracking")
        expect(mergePulled(here, undefined, { ...there, sourceId: "a" }, 6000).changes).toEqual({
            manualTracking: true
        })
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

describe("the read chapter's link", () => {
    const base = { clientId: "t", title: "T", normalizedTitle: "t", clientUpdatedAt: 1000 } as SyncItem
    const at = (n: number | null, url: string | null, readAt: number | null, clock = 1000): SyncItem => ({
        ...base,
        lastReadChapterNumber: n,
        lastReadChapterUrl: url,
        lastReadAt: readAt,
        clientUpdatedAt: clock
    })

    describe("buildPatch", () => {
        it("sends the link and the read time with a new read number", () => {
            const patch = buildPatch(at(6, "https://a.test/6", 200), at(5, "https://a.test/5", 100), 5000)
            expect(patch).toMatchObject({
                patch: true,
                lastReadChapterNumber: 6,
                lastReadChapterUrl: "https://a.test/6",
                lastReadAt: 200
            })
        })

        it("sends no link as null with a number that has none, so the old one is not kept", () => {
            const patch = buildPatch(at(6, null, 200), at(5, "https://a.test/5", 100), 5000)
            expect(patch).toMatchObject({ lastReadChapterNumber: 6, lastReadChapterUrl: null })
        })

        it("sends a new link for the same number with that number and the read time", () => {
            const patch = buildPatch(at(5, "https://b.test/5", 300), at(5, "https://a.test/5", 100), 5000)
            expect(patch).toMatchObject({
                lastReadChapterNumber: 5,
                lastReadChapterUrl: "https://b.test/5",
                lastReadAt: 300
            })
        })

        it("leaves the read fields out of a patch that does not touch them", () => {
            const patch = buildPatch(
                { ...at(5, "https://a.test/5", 100), rating: 4 },
                at(5, "https://a.test/5", 100),
                5000
            )
            expect(patch).not.toHaveProperty("lastReadChapterUrl")
            expect(patch).not.toHaveProperty("lastReadChapterNumber")
        })
    })

    describe("mergePulled", () => {
        const merged = (local: SyncItem, shadow: SyncItem | undefined, remote: SyncItem) => {
            const { changes } = mergePulled(local, shadow, remote, local.clientUpdatedAt)
            return {
                n: "lastReadChapterNumber" in changes ? changes.lastReadChapterNumber : local.lastReadChapterNumber,
                url: "lastReadChapterUrl" in changes ? changes.lastReadChapterUrl : local.lastReadChapterUrl
            }
        }

        it("takes the account's link with a higher number it brings", () => {
            const here = at(5, "https://a.test/5", 100)
            expect(merged(here, here, at(8, "https://b.test/8", 200, 2000))).toEqual({ n: 8, url: "https://b.test/8" })
        })

        it("takes no link with a higher number that came without one", () => {
            const here = at(5, "https://a.test/5", 100)
            expect(merged(here, here, at(8, null, 200, 2000))).toEqual({ n: 8, url: null })
        })

        it("keeps this device's link with the higher number read here", () => {
            const here = at(9, "https://a.test/9", 300)
            expect(merged(here, at(5, "https://a.test/5", 100), at(8, "https://b.test/8", 200, 2000))).toEqual({
                n: 9,
                url: "https://a.test/9"
            })
        })

        it("fills a missing link for the same number", () => {
            const here = at(5, null, 100)
            expect(merged(here, here, at(5, "https://b.test/5", 100, 2000))).toEqual({ n: 5, url: "https://b.test/5" })
        })

        it("keeps a link here when the account holds none for the same number", () => {
            const here = at(5, "https://a.test/5", 100)
            expect(merged(here, at(5, null, 100), at(5, null, 100, 2000))).toEqual({ n: 5, url: "https://a.test/5" })
        })

        it("picks the later read between two sites' links for the same number", () => {
            const here = at(5, "https://a.test/5", 100)
            expect(merged(here, here, at(5, "https://b.test/5", 200, 2000)).url).toBe("https://b.test/5")
            const later = at(5, "https://a.test/5", 300)
            expect(merged(later, here, at(5, "https://b.test/5", 200, 2000)).url).toBe("https://a.test/5")
        })

        it("takes the link a newer reset carries, even with a lower number", () => {
            const here = at(9, "https://a.test/9", 100)
            const reset = { ...at(2, "https://b.test/2", 50, 2000), progressResetAt: 500 }
            expect(merged(here, here, reset)).toEqual({ n: 2, url: "https://b.test/2" })
        })

        it("leaves the link alone when the pulled row does not state one", () => {
            const here = at(5, "https://a.test/5", 100)
            const { lastReadChapterUrl: _link, ...silent } = at(5, null, 100, 2000)
            const { changes } = mergePulled(here, here, silent, here.clientUpdatedAt)
            expect(changes).not.toHaveProperty("lastReadChapterUrl")
        })

        it("ends on the link of the furthest, latest read in any pull order", () => {
            const rows = [
                at(5, "https://a.test/5", 100, 2000),
                at(9, "https://a.test/9", 200, 3000),
                at(9, "https://b.test/9", 300, 4000),
                at(7, "https://b.test/7", 150, 2500)
            ]
            const sentWith = new Map(rows.map(r => [r.lastReadChapterUrl, r.lastReadChapterNumber]))
            const orders = (list: SyncItem[]): SyncItem[][] =>
                list.length <= 1
                    ? [list]
                    : list.flatMap((row, i) =>
                          orders([...list.slice(0, i), ...list.slice(i + 1)]).map(rest => [row, ...rest])
                      )
            for (const order of orders(rows)) {
                let here = at(3, "https://a.test/3", 50, 1000)
                let shadow: SyncItem | undefined = undefined
                for (const remote of order) {
                    const { changes } = mergePulled(here, shadow, remote, here.clientUpdatedAt)
                    here = { ...here, ...changes } as SyncItem
                    shadow = remote
                    const owner = sentWith.get(here.lastReadChapterUrl ?? null)
                    if (here.lastReadChapterUrl !== "https://a.test/3") expect(owner).toBe(here.lastReadChapterNumber)
                }
                expect([here.lastReadChapterNumber, here.lastReadChapterUrl]).toEqual([9, "https://b.test/9"])
            }
        })
    })
})

describe("movedCopyValues", () => {
    const known = { rating: 2, notes: "first", clientUpdatedAt: 1000 }
    const moved = (values: object, at = 1000, seen: object | undefined = known) => ({
        values,
        known: seen,
        updatedAt: at,
        fromFile: false
    })
    const here = (values: object, shown: object | undefined = values, at = 5000) => ({
        values,
        shown: shown && { ...shown, clientUpdatedAt: at },
        updatedAt: at
    })
    const fold = (from: ReturnType<typeof moved>, to: ReturnType<typeof here>, nowhere = false) =>
        movedCopyValues(from, to, { nowhere })

    it("lets go of what the account knew of the old copy already", () => {
        const now = { rating: 5, notes: "changed since" }
        expect(fold(moved({ rating: 2, notes: "first" }), here(now))).toMatchObject(now)
    })

    it("takes an edit of the old copy that the account has not seen and is later", () => {
        const now = { rating: 5, notes: "first" }
        const values = { rating: 3, notes: "first" }
        expect(fold(moved(values, 9000), here(now))).toMatchObject({ rating: 3, notes: "first" })
    })

    it("keeps an edit of the title there that is on its way to the account", () => {
        const values = { rating: 3, notes: "first" }
        expect(fold(moved(values, 9000), here({ rating: 1, notes: "first" }, { rating: 5 }))).toMatchObject({
            rating: 1
        })
    })

    it("joins two notes the account never saw, whole and once", () => {
        const notes = (one: string, other: string) =>
            fold(moved({ notes: one }, 9000, undefined), here({ notes: other }, {})).notes
        expect(notes("b", "a")).toBe("a\n\nb")
        expect(notes("a", "b")).toBe("a\n\nb")
        expect(notes("line one\n\nline two", "line two")).toBe("line one\n\nline two")
    })

    it("keeps two notes that are too long together for the account on this device", () => {
        const [one, other] = ["x".repeat(3000), "y".repeat(3000)]
        const notes = (mine: string, theirs: string, seen: object | undefined) =>
            fold(moved({ notes: mine }, 9000, seen), here({ notes: theirs }, {})).notes
        for (const seen of [undefined, known]) {
            expect(notes(one, other, seen)).toBe(`${one}\n\n${other}`)
            expect(notes(other, one, seen)).toBe(`${one}\n\n${other}`)
        }
        const [long, longer] = ["l".repeat(5001), "m".repeat(6000)]
        expect(notes(longer, long, known)).toBe(`${long}\n\n${longer}`)
        expect(notes(long, longer, { notes: long })).toBe(longer)
    })

    it("keeps both notes when each copy changed the one the account knew, but not the old one a file put back", () => {
        expect(fold(moved({ notes: "b" }), here({ notes: "a" })).notes).toBe("a\n\nb")
        expect(fold({ ...moved({ notes: "older" }, 500), fromFile: true }, here({ notes: "a" })).notes).toBe("a")
    })

    it("keeps the tags of both copies, but none that was taken off either since the account showed them", () => {
        const tags = (mine: string[], theirs: string[] | undefined, seen: object | undefined) =>
            fold(moved({ categories: mine }, 9000, seen), here(theirs ? { categories: theirs } : {})).categories
        expect(tags(["weekly"], ["shelf"], undefined)).toEqual(["shelf", "weekly"])
        expect(tags([], ["shelf"], undefined)).toEqual(["shelf"])
        const seen = { categories: ["one", "two"], clientUpdatedAt: 1000 }
        expect(tags(["one", "two"], ["two", "new"], seen)).toEqual(["two", "new"])
        expect(tags(["one", "two", "mine"], ["two"], seen)).toEqual(["two", "mine"])
        expect(tags(["one", "two"], undefined, seen)).toBeNull()
        expect(tags(["one"], ["two"], seen)).toBeNull()
    })

    it("does not know which tags changed on a copy that a library file or restore point replaced", () => {
        const seen = { categories: ["one"], outdated: "rewritten" as const, clientUpdatedAt: 1000 }
        const tags = (at: number, known: object) =>
            fold(moved({ categories: ["old"] }, at, known), here({ categories: ["one", "new"] })).categories
        expect(tags(500, seen)).toEqual(["one", "new"])
        expect(tags(9000, seen)).toEqual(["one", "new", "old"])
        expect(tags(500, { ...seen, intact: ["categories"] })).toEqual(["new", "old"])
    })

    it("reads a value a stored title leaves out as one it does not have", () => {
        const now = fold(moved({ rating: 2, onHold: true }, 1000, { ...known, onHold: true }), here({}))
        expect(now).toMatchObject({ rating: null, onHold: null })
    })

    it("does not take manual tracking from a title without a site", () => {
        const values = { manualTracking: true }
        const there = here({ manualTracking: null })
        expect(fold(moved(values, 9000, undefined), there, true).manualTracking).toBeNull()
        expect(fold(moved(values, 9000, undefined), there).manualTracking).toBe(true)
    })
})
