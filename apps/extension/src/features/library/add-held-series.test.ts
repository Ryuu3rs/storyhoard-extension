import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ChapterRecord } from "@amr/contracts"
import type { LibraryManga } from "../../core/db/database"
import { storageReturnsCopies } from "../../test-support/fake-storage"

vi.mock("../sources/sources", async importOriginal => ({
    ...(await importOriginal<typeof import("../sources/sources")>()),
    listChaptersBySource: vi.fn(async () => []),
    listChaptersForSource: vi.fn()
}))
vi.stubGlobal("browser", fakeBrowser)
storageReturnsCopies()
vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("", { status: 404 }))
)

const { sourceRegistry } = await import("@amr/sources")
const { db } = await import("../../core/db/database")
const { libraryHandlers } = await import("./handlers")
const { listChaptersForSource, listChaptersBySource } = await import("../sources/sources")
const ctx = { sender: {} as never }

const OLD = "old:manga:tale"
const at = (site: string, series: string, page = "") => `https://${site}.example/series/${series}${page}`
const add = (sourceId: string, sourceMangaId: string, mangaUrl = at(sourceId, sourceMangaId)) =>
    libraryHandlers["library:add"]!(
        { type: "library:add", sourceId, sourceMangaId, mangaUrl, title: "Alpha Tale" },
        ctx
    ) as Promise<{ added: boolean; mangaId: string }>
const moveTo = (mangaId: string, sourceId: string, sourceMangaId: string) => {
    const chapters: ChapterRecord[] = [1, 2, 3].map(n => ({
        id: `${sourceId}:chapter:${n}`,
        mangaId,
        sourceId,
        title: `Chapter ${n}`,
        url: at(sourceId, sourceMangaId, `/${n}`),
        sortKey: n
    }))
    vi.mocked(listChaptersForSource).mockResolvedValue(chapters as never)
    return libraryHandlers["library:switch"]!(
        { type: "library:switch", mangaId, sourceId, sourceMangaId, mangaUrl: at(sourceId, sourceMangaId) } as never,
        ctx
    )
}
const library = async () => (await db.manga.toArray()).map(m => m.id).sort()

beforeEach(async () => {
    fakeBrowser.reset()
    vi.mocked(listChaptersBySource).mockClear()
    await Promise.all(db.tables.map(table => table.clear()))
    expect(await add("old", "tale")).toEqual({ added: true, mangaId: OLD })
    await db.manga.update(OLD, { rating: 5, notes: "mine" })
})
afterEach(() => {
    sourceRegistry.unregister("rotating")
})

describe("adding a series the library follows already", () => {
    it("does not add it again where a change of source moved the title to", async () => {
        await moveTo(OLD, "new", "42")
        vi.mocked(listChaptersBySource).mockClear()
        expect(await add("new", "42")).toEqual({ added: false, mangaId: OLD })
        expect(await library()).toEqual([OLD])
        expect(await db.manga.get(OLD)).toMatchObject({ sourceId: "new", rating: 5, notes: "mine" })
        expect(listChaptersBySource).not.toHaveBeenCalled()
    })

    it("does not add it again on the site it was moved away from", async () => {
        await moveTo(OLD, "new", "42")
        expect(await add("old", "tale")).toEqual({ added: false, mangaId: OLD })
        expect(await library()).toEqual([OLD])
        expect((await db.manga.get(OLD))?.sourceId).toBe("new")
    })

    it("still adds another series of the site it was moved to", async () => {
        await moveTo(OLD, "new", "42")
        expect(await add("new", "43")).toEqual({ added: true, mangaId: "new:manga:43" })
        expect(await library()).toEqual(["new:manga:43", OLD])
    })

    it("still adds the same series on another site, which is the reader's choice", async () => {
        expect(await add("third", "tale")).toMatchObject({ added: true })
        expect(await library()).toEqual([OLD, "third:manga:tale"])
    })

    it("knows the series under the new address a site gave it", async () => {
        const series = /\/series\/([^/]+)/
        sourceRegistry.register({
            manifest: {
                id: "rotating",
                name: "Rotating",
                domains: ["rotating.example"],
                languages: [],
                capabilities: []
            },
            match: () => "manga",
            parseMangaUrl: (url: URL) => {
                const id = series.exec(url.pathname)?.[1]
                return id ? { sourceMangaId: id, mangaUrl: at("rotating", id) } : null
            },
            normalizeSourceMangaId: (slug: string) => slug.replace(/-[0-9a-f]{4}$/, "")
        } as never)
        await db.manga.put({
            ...((await db.manga.get(OLD)) as LibraryManga),
            sourceId: "rotating",
            sourceMangaId: "alpha-tale-0a1b",
            mangaUrl: at("rotating", "alpha-tale-0a1b"),
            sourceUrl: at("rotating", "alpha-tale-0a1b", "/3")
        })
        expect(await add("rotating", "alpha-tale-9f9f")).toEqual({ added: false, mangaId: OLD })
        expect(await library()).toEqual([OLD])
    })
})
