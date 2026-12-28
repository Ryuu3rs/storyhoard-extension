import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../../core/db/database"

vi.stubGlobal("browser", fakeBrowser)
vi.stubGlobal("fetch", async () => new Response("", { status: 404 }))

const { db } = await import("../../core/db/database")
const { libraryHandlers } = await import("./handlers")

// A title from a list the reader imported is on no site. Its copies are.
const T0 = 1_700_000_000_000
const copy = (id: string, sourceId: string, more: Partial<LibraryManga> = {}): LibraryManga => ({
    id,
    title: "Harbor",
    normalizedTitle: "harbor",
    authors: [],
    status: "ongoing",
    sourceId,
    sourceUrl: `https://${sourceId}.example/${id}`,
    ...(sourceId === "import" ? {} : { sourceMangaId: id, mangaUrl: `https://${sourceId}.example/${id}` }),
    addedAt: T0,
    updatedAt: T0,
    ...more
})
const chapter = (mangaId: string, sourceId: string, n: number) => ({
    id: `${mangaId}:${n}`,
    mangaId,
    sourceId,
    sourceChapterId: String(n),
    title: `Chapter ${n}`,
    sortKey: n,
    language: "en",
    url: `https://${sourceId}.example/${mangaId}/chapter-${n}`
})
async function store(...titles: LibraryManga[]): Promise<void> {
    await db.manga.bulkPut(titles)
    for (const { id, sourceId, sourceMangaId, mangaUrl, title, addedAt, updatedAt } of titles) {
        if (sourceId === "import") continue
        await db.sourceLinks.put({
            mangaId: id,
            sourceId,
            sourceMangaId: sourceMangaId!,
            url: mangaUrl!,
            title,
            addedAt,
            updatedAt
        })
        await db.chapters.bulkPut([10, 20].map(n => chapter(id, sourceId, n)))
    }
}
const merge = (primaryId: string, ...loserIds: string[]) =>
    libraryHandlers["library:merge"]!({ type: "library:merge", primaryId, loserIds }, { sender: {} } as never)

beforeEach(async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined)
    fakeBrowser.reset()
    await db.delete()
    await db.open()
})

describe("a title on no site merged with its copies", () => {
    const mine = { rating: 4, notes: "mine", categories: ["Kite"] }

    it("takes the site, the link and the chapters of its copy and keeps what the reader gave it", async () => {
        await store(copy("list", "import", { ...mine, lastReadChapterNumber: 12, lastReadAt: T0 }), copy("a", "north"))
        await merge("list", "a")
        expect(await db.manga.toArray()).toMatchObject([
            { id: "list", sourceId: "north", sourceMangaId: "a", ...mine, lastReadChapterNumber: 12 }
        ])
        expect(await db.sourceLinks.toArray()).toMatchObject([{ mangaId: "list", sourceId: "north" }])
        expect((await db.chapters.toArray()).map(row => [row.mangaId, row.sortKey])).toEqual([
            ["list", 10],
            ["list", 20]
        ])
    })

    it("gives a copy on a site its values and its place, and leaves that on its site", async () => {
        await store(copy("list", "import", { ...mine, lastReadChapterNumber: 12, lastReadAt: T0 }), copy("a", "north"))
        await merge("a", "list")
        expect(await db.manga.toArray()).toMatchObject([
            { id: "a", sourceId: "north", sourceMangaId: "a", ...mine, lastReadChapterNumber: 12 }
        ])
        expect(await db.sourceLinks.toArray()).toMatchObject([{ mangaId: "a", sourceId: "north" }])
        expect(await db.chapters.count()).toBe(2)
    })

    it("goes on from the number on the site it ends on, not from one another site counts", async () => {
        const read = (n: number) => ({ lastReadChapterNumber: n, lastReadAt: T0 })
        await store(
            copy("list", "import"),
            copy("a", "north"),
            copy("b", "south", read(99)),
            copy("c", "north", read(20))
        )
        await merge("list", "a", "b", "c")
        expect(await db.manga.toArray()).toMatchObject([{ id: "list", sourceId: "north", lastReadChapterNumber: 20 }])
    })
})
