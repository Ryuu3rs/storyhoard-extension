import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../core/db/database"
import type { RuntimeRequest } from "../runtime"

vi.stubGlobal("browser", fakeBrowser)

const { db } = await import("../core/db/database")
const { getTombstones, noteMovedTitles } = await import("../features/account-sync/account")
const { answerRequest, handlers } = await import("./dispatch")

const OLD = "detected:reader.example:manga:harbor"
const NEW = "reader.example:manga:harbor"
const page = { sender: { url: fakeBrowser.runtime.getURL("" as never) + "app.html" } } as never
const ask = (request: object) => answerRequest(request as RuntimeRequest, page)

const title = (id: string, extra: Partial<LibraryManga> = {}): LibraryManga => ({
    id,
    title: "Harbor",
    normalizedTitle: "harbor",
    authors: [],
    status: "unknown",
    addedAt: 1,
    updatedAt: 1,
    sourceId: "reader.example",
    sourceMangaId: "harbor",
    sourceUrl: "https://reader.example/manga/harbor",
    ...extra
})

const EDITS: [type: string, change: object, stored: Partial<LibraryManga>][] = [
    ["library:rate", { rating: 4 }, { rating: 4 }],
    ["library:manual", { manual: true }, { manualTracking: true }],
    ["library:hold", { onHold: true }, { onHold: true }],
    ["library:status", { status: "paused" }, { readingStatus: "paused" }],
    ["library:nsfw", { nsfw: true }, { nsfw: true }],
    ["library:categories", { categories: ["shelf"] }, { categories: ["shelf"] }],
    ["library:numbers", { lastReadChapterNumber: 7 }, { lastReadChapterNumber: 7 }],
    ["library:note", { note: "typed" }, { notes: "typed" }],
    ["library:reading-prefs", { pageFit: "width" }, { pageFit: "width" }]
]

beforeEach(async () => {
    vi.restoreAllMocks()
    fakeBrowser.reset()
    await Promise.all(db.tables.map(table => table.clear()))
})

describe("a request that names a title by the id it had before it moved", () => {
    it.each(EDITS)("%s changes the title it moved to", async (type, change, stored) => {
        await noteMovedTitles([[OLD, NEW]])
        await db.manga.put(title(NEW))
        await ask({ type, mangaId: OLD, ...change })
        expect(await db.manga.toArray()).toEqual([expect.objectContaining({ id: NEW, ...stored })])
    })

    it.each([...EDITS, ["library:dismiss", {}, {}] as const])(
        "%s answers with an error when the title is gone, or what it moved to is",
        async (type, change) => {
            await db.manga.put(title("other"))
            await expect(ask({ type, mangaId: OLD, ...change })).rejects.toThrow("not in your library")
            await noteMovedTitles([[OLD, NEW]])
            await expect(ask({ type, mangaId: OLD, ...change })).rejects.toThrow("not in your library")
            expect(await db.manga.toArray()).toEqual([title("other")])
        }
    )

    it("leaves a title that is in the library under its old id alone", async () => {
        await noteMovedTitles([[OLD, NEW]])
        await db.manga.bulkPut([title(OLD), title(NEW)])
        await ask({ type: "library:rate", mangaId: OLD, rating: 4 })
        expect((await db.manga.bulkGet([OLD, NEW])).map(row => row?.rating)).toEqual([4, undefined])
    })

    it("merges it into another title under its new id", async () => {
        await noteMovedTitles([[OLD, NEW]])
        await db.manga.bulkPut([title(NEW, { rating: 5 }), title("other")])
        await ask({ type: "library:merge", primaryId: "other", loserIds: [OLD] })
        expect((await db.manga.toArray()).map(({ id, rating }) => [id, rating])).toEqual([["other", 5]])
    })

    it("merges nothing when the two moved to the same title", async () => {
        await noteMovedTitles([[OLD, NEW]])
        await db.manga.put(title(NEW, { rating: 5 }))
        await ask({ type: "library:merge", primaryId: NEW, loserIds: [OLD] })
        expect(await db.manga.toArray()).toEqual([expect.objectContaining({ id: NEW, rating: 5 })])
    })

    it("follows a title that moved more than once, and stops where the moves lead back", async () => {
        const newest = "other.example:manga:h"
        await noteMovedTitles([
            [OLD, NEW],
            [NEW, newest]
        ])
        await db.manga.put(title(newest))
        await ask({ type: "library:rate", mangaId: OLD, rating: 4 })
        expect(await db.manga.toArray()).toEqual([expect.objectContaining({ id: newest, rating: 4 })])
        await db.manga.clear()
        await noteMovedTitles([[newest, OLD]])
        await expect(ask({ type: "library:rate", mangaId: OLD, rating: 4 })).rejects.toThrow("not in your library")
    })

    it("removes the title when it is the same series under its site now", async () => {
        await noteMovedTitles([[OLD, NEW]])
        await db.manga.bulkPut([title(NEW, { mangaUrl: "https://reader.example/manga/harbor" }), title("other")])
        await ask({ type: "library:remove", mangaId: OLD })
        expect(await db.manga.toArray()).toEqual([title("other")])
    })

    it.each([
        ["a catalog copy", "anilist:manga:555"],
        ["a title merged by hand", "other.example:manga:h"],
        ["another detected title of the site", "detected:reader.example:manga:harbour"]
    ])("removes nothing when %s went into another title", async (_what, id) => {
        const kept = title(NEW, { mangaUrl: "https://reader.example/manga/harbor", rating: 5 })
        await noteMovedTitles([[id, NEW]])
        await db.manga.put(kept)
        await ask({ type: "library:remove", mangaId: id })
        expect(await db.manga.toArray()).toEqual([kept])
        expect(await getTombstones()).toEqual({})
    })

    it("is answered for the new id in a list of titles too", async () => {
        await noteMovedTitles([[OLD, NEW]])
        await db.manga.put(title(NEW))
        const table = handlers as Record<string, (request: unknown) => Promise<unknown>>
        const check = vi.spyOn(table, "updates:check").mockResolvedValue(null)
        const add = vi.spyOn(table, "source:add-found").mockResolvedValue(null)
        await ask({ type: "updates:check", mangaIds: [OLD, "other"] })
        await ask({ type: "source:add-found", sourceId: "s", picks: [{ mangaId: OLD, url: "u" }] })
        expect(check.mock.calls[0]![0]).toEqual({ type: "updates:check", mangaIds: [NEW, "other"] })
        expect(add.mock.calls[0]![0]).toMatchObject({ picks: [{ mangaId: NEW, url: "u" }] })
    })
})
