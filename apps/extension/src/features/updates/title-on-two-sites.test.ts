import "fake-indexeddb/auto"
import type { ChapterRecord, SourceLinkRecord } from "@amr/contracts"
import { fakeBrowser } from "wxt/testing"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../../core/db/database"

// Titles whose old site is gone, moved on one device to a site that lives. An update check has to ask that one.

const asked: string[] = []
vi.mock("../sources/sources", async importOriginal => ({
    ...(await importOriginal<typeof import("../sources/sources")>()),
    listMangaChapters: async (_title: unknown, link: SourceLinkRecord) => {
        asked.push(link.sourceId)
        if (link.sourceId !== "new") throw new Error("the site is gone")
        return list("new", 14)
    },
    findMovedSeriesFor: async () => null
}))
vi.mock("../sources/arch-sources", async importOriginal => ({
    ...(await importOriginal<typeof import("../sources/arch-sources")>()),
    isTrackingOnlySource: () => false,
    isProfileSource: () => false,
    isTabListSource: () => false,
    lacksSiteAccess: async () => false
}))
vi.stubGlobal("browser", fakeBrowser)
vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("", { status: 404 }))
)

const { db } = await import("../../core/db/database")
const { registerFakeSites } = await import("../../fake-sites")
const { dataSyncSettingsHandlers } = await import("../data-sync/data-sync-settings-handlers")
const { libraryHandlers } = await import("../library/handlers")
const { checkUpdates } = await import("./handlers")
const ctx = { sender: {} as never }

const ID = "old:manga:moon"
type Site = "old" | "new"
const at = (site: Site, page = "") => `https://${site}.example/manga/moon${page}`
const list = (site: Site, last: number): ChapterRecord[] =>
    Array.from({ length: last }, (_, i) => ({
        id: `${site}:${i + 1}`,
        mangaId: ID,
        sourceId: site,
        title: `Chapter ${i + 1}`,
        url: at(site, `/ch-${i + 1}`),
        sortKey: i + 1
    }))
const title = (site: Site, last: number): LibraryManga => ({
    id: ID,
    title: "Moon Garden",
    normalizedTitle: "moon garden",
    authors: [],
    status: "ongoing",
    addedAt: 1000,
    updatedAt: 2000,
    sourceId: site,
    sourceMangaId: "moon",
    sourceUrl: at(site, `/ch-${last}`),
    mangaUrl: at(site),
    latestChapterId: `${site}:${last}`,
    latestChapterNumber: last,
    lastReadChapterId: `${site}:5`,
    lastReadChapterNumber: 5,
    lastReadChapterUrl: at(site, "/ch-5"),
    lastReadAt: 1500
})
const link = (site: Site, updatedAt: number): SourceLinkRecord => ({
    mangaId: ID,
    sourceId: site,
    sourceMangaId: "moon",
    url: at(site),
    addedAt: 1000,
    updatedAt
})

const put = async (row: LibraryManga, itsLink: SourceLinkRecord, chapters: ChapterRecord[], read: string) => {
    await db.manga.put(row)
    await db.sourceLinks.put(itsLink)
    await db.chapters.bulkPut(chapters)
    await db.historyEvents.add({ mangaId: ID, chapterId: read, type: "completed", occurredAt: 1500 })
}

const libraries: Record<string, () => Promise<unknown>> = {
    "a file of the device that moved the title came in": async () => {
        await put(title("old", 10), link("old", 1000), list("old", 10), "old:5")
        const data = { manga: [title("new", 12)], sourceLinks: [link("new", 9000)], chapters: list("new", 12) }
        const envelope = { format: "all-mangas-reader", version: 1, exportedAt: 9001, data }
        await dataSyncSettingsHandlers["data:import"]!({ type: "data:import", envelope } as never, ctx)
    },
    "version 0.35.3 took only the link and the chapters of such a file": () =>
        put(title("old", 10), link("new", 9000), [...list("old", 10), ...list("new", 12)], "old:5"),
    "version 0.35.3 took the link and the chapters of an older file over the title moved here": () =>
        put(title("new", 12), link("old", 1000), [...list("old", 10), ...list("new", 12)], "old:5")
}

let off = () => {}
beforeAll(() => {
    off = registerFakeSites("old", "new")
})
afterAll(() => off())
beforeEach(async () => {
    fakeBrowser.reset()
    asked.length = 0
    await Promise.all(db.tables.map(table => table.clear()))
})

describe("a title moved from a site that is gone", () => {
    it.each(Object.keys(libraries))("is checked on its new site: %s", async library => {
        await libraries[library]!()
        await checkUpdates()

        expect(asked).toEqual(["new"])
        expect(await db.manga.get(ID)).toMatchObject({
            sourceId: "new",
            mangaUrl: at("new"),
            latestChapterNumber: 14,
            lastReadChapterNumber: 5,
            lastReadChapterId: "new:5"
        })
        expect(await db.sourceLinks.get(ID)).toMatchObject({ sourceId: "new", url: at("new") })
        const chapters = await db.chapters.toArray()
        expect(chapters.map(chapter => chapter.id).sort()).toEqual(
            list("new", 14)
                .map(chapter => chapter.id)
                .sort()
        )
        const history = await libraryHandlers["history:list"]!({ type: "history:list" }, ctx)
        expect(history).toMatchObject([{ chapterNumber: 5, chapterUrl: at("new", "/ch-5") }])
    })
})
