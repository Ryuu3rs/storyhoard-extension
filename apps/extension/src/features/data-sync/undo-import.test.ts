import "fake-indexeddb/auto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import type { ChapterRecord } from "@amr/contracts"
import type { LibraryManga } from "../../core/db/database"

vi.stubGlobal("browser", fakeBrowser)

const { db } = await import("../../core/db/database")
const { exportDatabase } = await import("../../core/repositories/backups")
const { saveProgress } = await import("../../core/repositories/progress")
const { setRating } = await import("../../core/repositories/titles")
const { mergeMangaRecords, setMangaNote, switchMangaSource } = await import("../../core/repositories/library")
const { importHandlers } = await import("../imports/handlers")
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
const importTitles = async (...titles: LibraryManga[]) => {
    const file = await exportDatabase()
    const envelope = { ...file, data: { ...file.data, manga: titles, chapters: titles.map(({ id }) => chapter(id)) } }
    await dataSyncSettingsHandlers["data:import"]!({ type: "data:import", envelope, resolutions: {} } as never, ctx)
    return (await db.backups.toCollection().primaryKeys()).at(-1)!
}
const undo = (id: number) =>
    dataSyncSettingsHandlers["data:backup:restore"]!({ type: "data:backup:restore", id } as never, ctx)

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
        const mangas = ["Paper Kite Almanac", "Glass Harbor Chronicle"].map(name => ({
            manga: [`/series/${encodeURIComponent(name)}`, name, 1, 0, 0],
            categories: [],
            track: []
        }))
        const dataB64 = btoa(JSON.stringify({ version: 2, mangas }))
        const { snapshotId } = (await importHandlers["import:reader"]!(
            { type: "import:reader", format: "tachiyomi-json", dataB64, preview: false },
            ctx
        )) as { snapshotId: number }
        const kite = (await db.manga.toArray()).find(row => row.title === "Paper Kite Almanac")!
        await setRating(kite.id, 5)
        await undo(snapshotId)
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

    it("leaves no mark in a file made of the library", async () => {
        await importTitles(title("added"))
        expect((await db.manga.get("added"))!.imported).toBeDefined()
        expect((await exportDatabase()).data.manga.some(row => "imported" in row)).toBe(false)
    })
})
