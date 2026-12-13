import "fake-indexeddb/auto"
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"
import { invalidateAllViews } from "../../core/views/keyed-view"
import { db, trackTitles, type LibraryManga } from "../../core/db/database"
import { removeManga } from "../../core/repositories/library"
import { isCatalogAdd } from "../titles/find-source"
import { libraryOverview, listTitles, withDisplayValues } from "./library-views"
import { getLocalStats } from "../stats/stats"
import { hasNewerChapters, neverRead } from "./reading-status"
import { WORK_SOURCE_ID } from "../../core/work-identity"
import { recordChanges } from "../../test-support/change-recorder"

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

let settings: Record<string, unknown> = {}

beforeEach(async () => {
    settings = {}
    vi.stubGlobal("browser", { storage: { local: { get: async () => ({ settings }) } } })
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

    it("does not count or lead with titles that are on hold, dropped or paused by inactivity", async () => {
        const newer = { latestChapterNumber: 9, lastReadChapterNumber: 1 }
        settings = { autoPauseDays: 30 }
        await db.manga.bulkPut([
            title("held", { ...newer, updatedAt: 90, onHold: true }),
            title("dropped", { ...newer, updatedAt: 80, readingStatus: "dropped" }),
            title("idle", { ...newer, updatedAt: 70, lastReadAt: Date.now() - 31 * 86_400_000 }),
            title("caught-up", { updatedAt: 60, latestChapterNumber: 3, lastReadChapterNumber: 3 }),
            title("reading", { ...newer, updatedAt: 10, lastReadAt: Date.now() })
        ])

        const overview = await libraryOverview()

        expect(overview.unreadCount).toBe(1)
        expect(overview.rows.map(row => row.id)).toEqual(["reading", "held", "dropped", "idle", "caught-up"])

        settings = { autoPauseDays: 0 }
        expect((await libraryOverview()).unreadCount, "auto-pause turned off, no title changed").toBe(2)
    })

    it("reads the titles afresh on every open, so a row written without an event shows", async () => {
        await db.manga.bulkPut(LIBRARY)
        await libraryOverview()

        // Written straight to the store, with no event, as a browser test seeding the store from a page does.
        await db.manga.put(title("g", { updatedAt: 20, latestChapterNumber: 2 }))
        await db.manga.delete("c")

        const overview = await libraryOverview()
        expect(overview).toMatchObject(overviewFromList(await fullList()))
        expect(overview.rows.map(row => row.id)).toEqual(["d", "b", "a", "g", "e"])
    })

    it("leaves the views built from the other stores as they are", async () => {
        await db.manga.bulkPut(LIBRARY)
        await getLocalStats()
        await libraryOverview()
        const scans = [vi.spyOn(db.progress, "toArray"), vi.spyOn(db.historyEvents, "where")]
        onTestFinished(() => {
            vi.restoreAllMocks()
        })

        await getLocalStats()

        for (const scan of scans) expect(scan).not.toHaveBeenCalled()
    })

    it("follows a tracked write and a removal", async () => {
        await db.manga.bulkPut(LIBRARY)
        await libraryOverview()

        await trackTitles(["a"], () => db.manga.update("a", { latestChapterNumber: 6, updatedAt: 11 }))
        await removeManga("c")
        await trackTitles(["g"], () => db.manga.put(title("g", { updatedAt: 20 })))

        const overview = await libraryOverview()
        expect(overview).toMatchObject(overviewFromList(await fullList()))
        expect(overview.rows.map(row => row.id)).toEqual(["d", "a", "b", "g", "e"])
    })
})
