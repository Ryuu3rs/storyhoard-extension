import "fake-indexeddb/auto"
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"
import { invalidateAllViews } from "./core/views/keyed-view"
import { db, removeManga, trackTitles, updateManga, type LibraryManga } from "./database"
import { isCatalogAdd } from "./find-source"
import { libraryOverview, listTitles, withDisplayValues } from "./library-views"
import { hasNewerChapters, neverRead } from "./reading-status"
import { WORK_SOURCE_ID } from "./work-identity"
import { recordChanges } from "./test-support/change-recorder"

const changes = recordChanges()

function title(id: string, over: Partial<LibraryManga> = {}): LibraryManga {
    return {
        id,
        title: id,
        normalizedTitle: id,
        sourceId: "s",
        sourceUrl: `https://a/${id}`,
        authors: [],
        status: "ongoing",
        addedAt: 1,
        updatedAt: 1,
        ...over
    }
}

const LIBRARY: LibraryManga[] = [
    title("a", { updatedAt: 5, latestChapterNumber: 3, lastReadChapterNumber: 3, latestChapterAt: 50 }),
    title("b", { updatedAt: 9, latestChapterNumber: 4, lastReadChapterNumber: 2, displayTitle: "Shown B" }),
    title("c", { updatedAt: 9 }),
    title("d", { updatedAt: 7, latestChapterNumber: 8, lastReadChapterNumber: 1, latestChapterAt: 70 }),
    title("e", { updatedAt: 3, sourceId: "detected:other.example" }),
    // A catalog add already read: not something to open and read next.
    title("f", { updatedAt: 2, sourceId: WORK_SOURCE_ID, lastReadChapterNumber: 4 })
]

// How the popup built its overview from the full list before the background kept it.
function overviewFromList(list: readonly LibraryManga[]) {
    const rows = list
        .filter(m => !(isCatalogAdd(m) && !neverRead(m)))
        .sort(
            (a, b) =>
                Number(hasNewerChapters(b)) - Number(hasNewerChapters(a)) ||
                (b.latestChapterAt ?? b.updatedAt ?? 0) - (a.latestChapterAt ?? a.updatedAt ?? 0)
        )
    return { rows, unreadCount: rows.filter(hasNewerChapters).length }
}

const fullList = async () => (await listTitles()).map(withDisplayValues)

beforeEach(async () => {
    await db.manga.clear()
    // Seeded and cleared directly, with no change events, so the views start from scratch.
    invalidateAllViews()
    changes.clear()
})

describe("libraryOverview", () => {
    it("matches the overview the popup built from the full list", async () => {
        await db.manga.bulkPut(LIBRARY)
        const expected = overviewFromList(await fullList())

        const overview = await libraryOverview()

        expect(overview.rows).toEqual(expected.rows)
        expect(overview.unreadCount).toBe(expected.unreadCount)
        expect(overview.rows.map(row => row.id)).toEqual(["d", "b", "a", "c", "e"])
        expect(overview.rows.find(row => row.id === "b")?.title).toBe("Shown B")
        expect(new Set(overview.sourceIds)).toEqual(new Set(["s", "detected:other.example", WORK_SOURCE_ID]))
    })

    it("reads again only the title a change names, never the whole library", async () => {
        await db.manga.bulkPut(LIBRARY)
        await libraryOverview()

        await updateManga("a", { latestChapterNumber: 6, updatedAt: 11 })
        await removeManga("c")
        const scan = vi.spyOn(db.manga, "toArray")
        const reads = vi.spyOn(db.manga, "bulkGet")
        onTestFinished(() => {
            vi.restoreAllMocks()
        })

        const overview = await libraryOverview()

        expect(scan).not.toHaveBeenCalled()
        expect(reads.mock.calls.map(([ids]) => [...ids].sort())).toEqual([["a", "c"]])
        expect(overview).toMatchObject(overviewFromList(await fullList()))
        expect(overview.rows.map(row => row.id)).toEqual(["d", "a", "b", "e"])
    })

    it("reports nothing and reads nothing again for a write that changes nothing", async () => {
        await db.manga.bulkPut(LIBRARY)
        const before = await libraryOverview()

        await updateManga("a", { updatedAt: 5 })
        expect(changes.events()).toEqual([])
        const reads = [vi.spyOn(db.manga, "toArray"), vi.spyOn(db.manga, "bulkGet")]
        onTestFinished(() => {
            vi.restoreAllMocks()
        })

        expect(await libraryOverview()).toBe(before)
        for (const read of reads) expect(read).not.toHaveBeenCalled()
    })

    it("starts again from the store when a page reads the full list", async () => {
        await db.manga.bulkPut(LIBRARY)
        await libraryOverview()

        // Written straight to the store, with no event, as a test fixture or a schema upgrade would.
        await db.manga.put(title("g", { updatedAt: 20 }))
        expect((await libraryOverview()).rows.some(row => row.id === "g")).toBe(false)
        await listTitles()

        expect((await libraryOverview()).rows.some(row => row.id === "g")).toBe(true)
    })

    it("adds a title another write puts in the library", async () => {
        await db.manga.bulkPut(LIBRARY)
        await libraryOverview()

        await trackTitles(["g"], () => db.manga.put(title("g", { updatedAt: 20 })))

        expect((await libraryOverview()).rows.map(row => row.id)).toEqual(
            overviewFromList(await fullList()).rows.map(row => row.id)
        )
    })
})
