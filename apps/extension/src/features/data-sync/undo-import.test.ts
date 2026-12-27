import "fake-indexeddb/auto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import type { ChapterRecord } from "@amr/contracts"
import { parseProfile } from "@amr/source-engine"
import type { LibraryManga } from "../../core/db/database"

vi.stubGlobal("browser", fakeBrowser)
vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("not found", { status: 404 }))
)

const { db } = await import("../../core/db/database")
const { exportDatabase } = await import("../../core/repositories/backups")
const { saveProgress } = await import("../../core/repositories/progress")
const { setRating } = await import("../../core/repositories/titles")
const { mergeMangaRecords, setMangaNote, switchMangaSource } = await import("../../core/repositories/library")
const { putArchProfile } = await import("../../core/repositories/sources")
const { putVersion } = await import("../../core/repositories/versions")
const { workKeyOf } = await import("../../core/work-identity")
const { importHandlers } = await import("../imports/handlers")
const { libraryHandlers } = await import("../library/handlers")
const { registerProfile } = await import("../sources/arch-sources")
const { adoptFormerSeriesEntries } = await import("../sources/moved-series")
const { titleSourcesHandlers } = await import("../titles/handlers")
const { listTitleSources, setPreferredSource } = await import("../titles/title-sources")
const { dataSyncSettingsHandlers } = await import("./data-sync-settings-handlers")

const ctx = { sender: {} as never }
const HOST = "https://reader-one.example"

const title = (id: string, extra: Partial<LibraryManga> = {}): LibraryManga => ({
    id,
    title: `Title ${id}`,
    normalizedTitle: `title ${id}`,
    authors: [],
    status: "ongoing",
    sourceId: "reader-one",
    sourceUrl: `${HOST}/series/${id}`,
    addedAt: 1,
    updatedAt: 1,
    ...extra
})
const chapter = (mangaId: string): ChapterRecord => ({
    id: `${mangaId}:1`,
    mangaId,
    sourceId: "reader-one",
    title: "Chapter 1",
    url: `${HOST}/series/${mangaId}/1`,
    sortKey: 1
})

const ids = async () => (await db.manga.toCollection().primaryKeys()).sort()
const importTitles = (...titles: LibraryManga[]) => importWith({}, ...titles)
const importWith = async (extra: object, ...titles: LibraryManga[]) => {
    const file = await exportDatabase()
    const chapters = titles.map(({ id }) => chapter(id))
    const envelope = { ...file, data: { ...file.data, manga: titles, chapters, ...extra } }
    await dataSyncSettingsHandlers["data:import"]!({ type: "data:import", envelope, resolutions: {} } as never, ctx)
    return (await db.backups.toCollection().primaryKeys()).at(-1)!
}
const undo = (id: number) =>
    dataSyncSettingsHandlers["data:backup:restore"]!({ type: "data:backup:restore", id } as never, ctx)
const lastPoint = async () => (await db.backups.toCollection().primaryKeys()).at(-1)!
const importList = async (names: string[], categories: string[] = []) => {
    const mangas = names.map(name => ({
        manga: [`/series/${encodeURIComponent(name)}`, name, 1, 0, 0],
        categories,
        track: []
    }))
    const dataB64 = btoa(JSON.stringify({ version: 2, mangas }))
    const request = { type: "import:reader", format: "tachiyomi-json", dataB64, preview: false } as const
    return ((await importHandlers["import:reader"]!(request, ctx)) as { snapshotId: number }).snapshotId
}

beforeEach(async () => {
    fakeBrowser.reset()
    await Promise.all(db.tables.map(table => table.clear()))
    await db.manga.put(title("before"))
})

describe("undoing an import", () => {
    it("takes out only what it added and nobody touched since", async () => {
        const point = await importTitles(title("untouched"), title("rated"), title("read"), title("noted"))
        await setRating("rated", 4)
        await setMangaNote("noted", "mine")
        await saveProgress({
            chapterId: "read:1",
            mangaId: "read",
            pageIndex: 3,
            pageCount: 9,
            completed: false,
            updatedAt: Date.now() + 5
        })
        await db.manga.put(title("by-hand"))
        await undo(point)
        expect(await ids()).toEqual(["before", "by-hand", "noted", "rated", "read"])
        expect(await db.manga.get("rated")).toMatchObject({ rating: 4 })
        expect(await db.manga.get("noted")).toMatchObject({ notes: "mine" })
        expect(await db.progress.toArray()).toMatchObject([{ chapterId: "read:1", pageIndex: 3 }])
        expect((await db.chapters.toArray()).map(row => row.mangaId).sort()).toEqual(["noted", "rated", "read"])
    })

    it("does the same for a list out of another reader", async () => {
        const point = await importList(["Paper Kite Almanac", "Glass Harbor Chronicle"])
        const kite = (await db.manga.toArray()).find(row => row.title === "Paper Kite Almanac")!
        await setRating(kite.id, 5)
        await undo(point)
        expect(await ids()).toEqual(["before", kite.id].sort())
    })

    it("keeps a title that one it added was merged into", async () => {
        const point = await importTitles(title("one"), title("two"))
        await mergeMangaRecords("one", ["two"])
        await undo(point)
        expect(await ids()).toEqual(["before", "one"])
    })

    it("takes out one that a site was found for since, and keeps one the reader picked a site for", async () => {
        const nowhere = { sourceId: "import", sourceUrl: "amr:import", manualTracking: true }
        const point = await importTitles(title("found", nowhere), title("picked", nowhere), title("both", nowhere))
        await setRating("both", 4)
        for (const mangaId of ["found", "picked", "both"]) {
            const url = `${HOST}/series/${mangaId}`
            await switchMangaSource({
                mangaId,
                sourceId: "reader-one",
                chapters: [],
                mangaPatch: { sourceId: "reader-one", mangaUrl: url, updatedAt: Date.now() },
                numberingUnreliable: false,
                sourceLink: { mangaId, sourceId: "reader-one", url, addedAt: 1, updatedAt: 1 },
                found: mangaId !== "picked"
            })
        }
        await undo(point)
        expect(await ids()).toEqual(["before", "both", "picked"])
    })

    it("brings a title that got another id since back under its old one alone", async () => {
        const point = await importTitles(title("added"))
        await db.manga.delete("before")
        await db.manga.put(title("renamed", { title: "Title before", normalizedTitle: "title before" }))
        await undo(point)
        expect(await ids()).toEqual(["before"])
    })

    it("can be undone itself, and takes the titles of a later import along", async () => {
        const first = await importTitles(title("first"))
        await importTitles(title("second"))
        await undo(first)
        expect(await ids()).toEqual(["before"])
        await undo((await db.backups.toCollection().primaryKeys()).at(-1)!)
        expect(await ids()).toEqual(["before", "first", "second"])
    })

    it("still works after another restore", async () => {
        const first = await importTitles(title("a1"), title("a2"))
        const second = await importTitles(title("b1"))
        await undo(second)
        expect(await ids()).toEqual(["a1", "a2", "before"])
        await undo(first)
        expect(await ids()).toEqual(["before"])
        // The undo is undone, then done again.
        await undo(await lastPoint())
        expect(await ids()).toEqual(["a1", "a2", "before"])
        await setRating("a2", 3)
        await undo(first)
        expect(await ids()).toEqual(["a2", "before"])
    })

    it("still works after the library was cleared by mistake and put back", async () => {
        const point = await importTitles(title("added"))
        await libraryHandlers["library:clear"]!({ type: "library:clear" } as never, ctx)
        expect(await ids()).toEqual([])
        await undo(await lastPoint())
        expect(await ids()).toEqual(["added", "before"])
        await undo(point)
        expect(await ids()).toEqual(["before"])
    })

    it("says how many titles stayed", async () => {
        const point = await importTitles(title("untouched"), title("rated"))
        await setRating("rated", 4)
        expect(await undo(point)).toMatchObject({ stayed: 1 })
        expect(await undo(await importTitles(title("untouched")))).not.toHaveProperty("stayed")
    })

    it("takes out one that a second import changed, unless the reader had used it before that", async () => {
        const first = await importTitles(title("a1"), title("a2"), title("bookmarked"))
        await db.pageBookmarks.put({
            id: "bookmarked:1:0",
            chapterId: "bookmarked:1",
            mangaId: "bookmarked",
            pageIndex: 0,
            addedAt: Date.now() + 5,
            mangaTitle: "Title bookmarked",
            chapterTitle: "Chapter 1",
            chapterUrl: `${HOST}/series/bookmarked/1`
        })
        await new Promise(resolve => setTimeout(resolve, 10))
        await importTitles(title("a1", { rating: 4 }), title("bookmarked", { rating: 2 }), title("b1"))
        expect(await db.manga.get("a1")).toMatchObject({ rating: 4 })
        await undo(first)
        expect(await ids()).toEqual(["before", "bookmarked"])
    })

    it("takes out one of a list that a second list changed", async () => {
        const first = await importList(["Paper Kite Almanac"])
        await importList(["Paper Kite Almanac", "Glass Harbor Chronicle"], ["Shelf"])
        expect((await db.manga.toArray()).filter(row => row.categories?.includes("Shelf"))).toHaveLength(2)
        await undo(first)
        expect(await ids()).toEqual(["before"])
    })

    it("takes out one whose series got another address on its site", async () => {
        const id = "reader-one:manga:a1"
        const point = await importTitles(title(id, { sourceMangaId: "a1", mangaUrl: `${HOST}/series/a1` }))
        const link = { mangaId: id, sourceId: "reader-one", sourceMangaId: "a1", url: `${HOST}/series/a1` }
        await db.sourceLinks.put({ ...link, title: "Title a1", addedAt: 1, updatedAt: 1 })
        await adoptFormerSeriesEntries({
            sourceId: "reader-one",
            sourceMangaId: "a1-new",
            formerSourceMangaIds: ["a1"],
            url: `${HOST}/series/a1-new`,
            manga: { title: "a1-new" }
        } as never)
        expect(await ids()).toEqual(["before", "reader-one:manga:a1-new"])
        await undo(point)
        expect(await ids()).toEqual(["before"])
    })

    it("takes out one from a file whose times are a little ahead of this device's clock", async () => {
        const at = Date.now() + 30_000
        const read = {
            chapterId: "added:1",
            mangaId: "added",
            pageIndex: 1,
            pageCount: 2,
            completed: true,
            updatedAt: at
        }
        const point = await importWith(
            { progress: [read] },
            title("added", { lastReadChapterNumber: 1, lastReadAt: at })
        )
        expect(await db.progress.count()).toBe(1)
        await undo(point)
        expect(await ids()).toEqual(["before"])
    })

    it("takes out one that a title of the library was merged into, which comes back", async () => {
        const point = await importTitles(title("added"))
        await db.manga.update("before", { lastReadChapterNumber: 7 })
        await mergeMangaRecords("added", ["before"])
        expect(await ids()).toEqual(["added"])
        await undo(point)
        expect(await ids()).toEqual(["before"])
    })

    it("keeps the other sources and the preferred one of a title that stays, and a title with only that", async () => {
        const point = await importTitles(title("rated"), title("pinned"))
        await new Promise(resolve => setTimeout(resolve, 5))
        for (const mangaId of ["rated", "pinned"]) {
            await putVersion({
                id: `reader-two:${mangaId}`,
                workKey: workKeyOf((await db.manga.get(mangaId))!, mangaId),
                sourceId: "reader-two",
                sourceMangaId: mangaId,
                url: `https://reader-two.example/series/${mangaId}`,
                languages: ["en"],
                health: "ok",
                numberingKind: "chapter",
                observedVia: "search",
                lastSeenAt: Date.now()
            })
            await setPreferredSource(mangaId, "reader-two")
        }
        await setRating("rated", 5)
        await undo(point)
        expect(await ids()).toEqual(["before", "pinned", "rated"])
        for (const mangaId of ["rated", "pinned"]) {
            const { preferredSourceId, rows } = await listTitleSources(mangaId)
            expect(preferredSourceId).toBe("reader-two")
            expect(rows.map(row => row.sourceId)).toContain("reader-two")
        }
    })

    it("keeps an added copy the reader read on, also when an older one of that name comes back", async () => {
        const name = { title: "Harbor Lantern Chronicle", normalizedTitle: "harbor lantern chronicle" }
        await db.manga.put(title("old", name))
        const point = await importTitles(title("read", name))
        await db.manga.delete("old")
        await db.manga.update("read", { lastReadChapterNumber: 20, lastReadAt: Date.now() + 5 })
        await undo(point)
        expect(await ids()).toEqual(["before", "old", "read"])
        expect(await db.manga.get("read")).toMatchObject({ lastReadChapterNumber: 20 })
    })

    describe("what the reader did stays, also what no field of the title says", () => {
        const SITE = "reader-two.example"
        const parsed = parseProfile({
            profileFormat: 2,
            id: SITE,
            name: SITE,
            engine: "generic",
            origin: `https://${SITE}`,
            domains: [SITE],
            languages: ["en"],
            capabilities: ["chapters", "manga"],
            requestRateLimit: { requests: 100, intervalMs: 1000 },
            origins: [`https://${SITE}/*`],
            match: { manga: "^/manga/([^/]+)/?$", chapter: "^/manga/([^/]+)/chapter-([0-9.]+)/?$" },
            series: { urlTemplate: "/manga/{slug}", titlePattern: "<title>(?<title>[^<]+)</title>" },
            list: { itemPattern: 'href="(?<chapterUrl>/manga/{slug}/chapter-(?<chapterNumber>[0-9.]+))"' }
        })
        const url = `https://${SITE}/manga/linked`

        it("a site given by its address, as the title's own or as another", async () => {
            if (!parsed.ok) throw new Error(parsed.error)
            await putArchProfile(SITE, parsed.profile, "user")
            const point = await importTitles(title("linked"), title("another"), title("neither"))
            registerProfile(parsed.profile)
            const link = { type: "library:link-url", mangaId: "linked", mangaUrl: url }
            await libraryHandlers["library:link-url"]!(link as never, ctx)
            const other = { type: "title:source-link", mangaId: "another", url }
            await titleSourcesHandlers["title:source-link"]!(other as never, ctx)
            expect(await db.manga.get("linked")).toMatchObject({ sourceId: SITE, mangaUrl: url })
            await undo(point)
            expect(await ids()).toEqual(["another", "before", "linked"])
            expect(await db.manga.get("linked")).toMatchObject({ sourceId: SITE, mangaUrl: url })
        })

        const name = { title: "Harbor Lantern Chronicle", normalizedTitle: "harbor lantern chronicle" }
        const read = () => db.manga.update("copy", { lastReadChapterNumber: 20, lastReadAt: Date.now() + 5 })
        const remove = (mangaId: string) =>
            libraryHandlers["library:remove"]!({ type: "library:remove", mangaId } as never, ctx)
        const old = () => db.manga.put(title("old", { ...name, lastReadChapterNumber: 3 }))
        const journeys: Record<string, () => Promise<unknown>> = {
            "the import of an older copy undone first": async () => {
                const first = await importTitles(title("one", name))
                const second = await importTitles(title("copy", name))
                await read()
                await undo(first)
                await undo(second)
            },
            "undone, the older copy removed, and undone again": async () => {
                await old()
                const point = await importTitles(title("copy", name))
                await read()
                await undo(point)
                await remove("old")
                await undo(point)
            },
            "the older copy merged into it": async () => {
                await old()
                const point = await importTitles(title("copy", name))
                await read()
                const merge = { type: "library:merge", primaryId: "copy", loserIds: ["old"] }
                await libraryHandlers["library:merge"]!(merge as never, ctx)
                await undo(point)
            },
            "merged into a copy added by hand, the older one removed": async () => {
                await old()
                const point = await importTitles(title("copy", name))
                await read()
                await remove("old")
                await db.manga.put(title("by-hand", name))
                const merge = { type: "library:merge", primaryId: "by-hand", loserIds: ["copy"] }
                await libraryHandlers["library:merge"]!(merge as never, ctx)
                await undo(point)
            },
            "another site picked for it and the older copy removed": async () => {
                await old()
                const point = await importTitles(title("copy", name))
                await read()
                await switchMangaSource({
                    mangaId: "copy",
                    sourceId: SITE,
                    chapters: [],
                    mangaPatch: { sourceId: SITE, mangaUrl: url, updatedAt: Date.now() },
                    numberingUnreliable: false,
                    sourceLink: { mangaId: "copy", sourceId: SITE, url, addedAt: 1, updatedAt: 1 }
                })
                await remove("old")
                await undo(point)
            }
        }
        it.each(Object.keys(journeys))("a chapter read on an added copy: %s", async journey => {
            await journeys[journey]!()
            const furthest = (await db.manga.toArray()).map(row => row.lastReadChapterNumber ?? 0)
            expect(Math.max(...furthest)).toBe(20)
        })
    })

    it("takes out one that was cleared and put back between two imports", async () => {
        const first = await importTitles(title("a1"))
        await libraryHandlers["library:clear"]!({ type: "library:clear" } as never, ctx)
        const cleared = await lastPoint()
        const second = await importTitles(title("b1"))
        await undo(cleared)
        await undo(second)
        expect(await ids()).toEqual(["a1", "before"])
        await undo(first)
        expect(await ids()).toEqual(["before"])
    })

    // A source files its chapters under its own id of the series, which need not be that of the title moved there.
    describe("the chapters of a title that stays, filed under the id of the series it was moved to", () => {
        const SERIES = "reader-two:manga:moved"
        const onSeries = { sourceId: "reader-two", sourceMangaId: "moved", mangaUrl: `${HOST}/series/moved` }
        const seriesChapter = (sortKey: number): ChapterRecord => ({
            ...chapter(SERIES),
            id: `${SERIES}:${sortKey}`,
            sourceId: "reader-two",
            sortKey
        })
        const readThere = async (mangaId: string, sortKey: number) => {
            const mark = { pageIndex: 0, pageCount: 1, completed: true, updatedAt: Date.now() + 5 }
            await saveProgress({ chapterId: seriesChapter(sortKey).id, mangaId, ...mark })
        }
        const readNumbers = async () => {
            const events = (await libraryHandlers["history:list"]!({ type: "history:list" }, ctx)) as {
                mangaId: string
                type: string
                chapterNumber: number | null
            }[]
            return events.flatMap(event => (event.type === "completed" ? [[event.mangaId, event.chapterNumber]] : []))
        }

        it("stay, as version 0.35.3 left them", async () => {
            const point = await importTitles(title("added"))
            await db.manga.put(title("moved", onSeries))
            await db.chapters.bulkPut([1, 2, 3].map(seriesChapter))
            await readThere("moved", 2)
            await undo(point)
            expect(await ids()).toEqual(["before", "moved"])
            expect(await readNumbers()).toEqual([["moved", 2]])
            expect((await db.chapters.toArray()).map(row => [row.mangaId, row.sortKey])).toEqual(
                [1, 2, 3].map(n => ["moved", n])
            )
        })

        it("stay when the import added the title of that series, which goes", async () => {
            const chapters = [1, 2, 3].map(seriesChapter)
            const point = await importWith({ chapters }, title(SERIES, onSeries))
            await db.manga.put(title("moved", onSeries))
            await readThere("moved", 2)
            await undo(point)
            expect(await ids()).toEqual(["before", "moved"])
            expect(await readNumbers()).toEqual([["moved", 2]])
            expect(new Set((await db.chapters.toArray()).map(row => row.mangaId))).toEqual(new Set(["moved"]))
        })
    })

    it("leaves no mark in a file made of the library", async () => {
        await importTitles(title("added"))
        expect((await db.manga.get("added"))!.imported).toBeDefined()
        expect((await exportDatabase()).data.manga.some(row => "imported" in row)).toBe(false)
    })
})
