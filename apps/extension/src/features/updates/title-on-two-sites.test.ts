import "fake-indexeddb/auto"
import type { ChapterRecord, SourceLinkRecord } from "@amr/contracts"
import { fakeBrowser } from "wxt/testing"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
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
    findMovedSeriesFor: async () => null,
    listChaptersForSource: async (_title: unknown, site: Site) => list(site, 12),
    resolveMangaMetadata: async () => ({}),
    resolveChapterUrl: async (url: string) => {
        const { id, title, normalizedTitle, authors, status } = titleOn("old", 10)
        const times = { addedAt: Date.now(), updatedAt: Date.now() }
        return {
            manga: {
                sourceId: "old",
                sourceMangaId: "moon",
                url: at("old"),
                manga: { id, title, normalizedTitle, authors, status, ...times }
            },
            chapter: list("old", 10).find(chapter => chapter.url === url),
            pages: []
        }
    }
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
const { backgroundWorkSettled, captureChapter } = await import("../on-page/capture")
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
const titleOn = (site: Site, last: number): LibraryManga => ({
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

// The copy of a device that moved the title to the new site then.
const takeCopyMovedAt = (movedAt: number) => {
    const data = { manga: [titleOn("new", 12)], sourceLinks: [link("new", movedAt)], chapters: list("new", 12) }
    const envelope = { format: "all-mangas-reader", version: 1, exportedAt: movedAt + 1, data }
    return dataSyncSettingsHandlers["data:import"]!({ type: "data:import", envelope } as never, ctx)
}

const libraries: Record<string, () => Promise<unknown>> = {
    "a file of the device that moved the title came in": async () => {
        await put(titleOn("old", 10), link("old", 1000), list("old", 10), "old:5")
        await takeCopyMovedAt(9000)
    },
    "version 0.35.3 took only the link and the chapters of such a file": () =>
        put(titleOn("old", 10), link("new", 9000), [...list("old", 10), ...list("new", 12)], "old:5"),
    "version 0.35.3 took the link and the chapters of an older file over the title moved here": () =>
        put(titleOn("new", 12), link("old", 1000), [...list("old", 10), ...list("new", 12)], "old:5")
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

// Automatic adding is on by default, and a chapter opened with it writes the source link of the title.
describe("a title read on the old site here", () => {
    const START = 1_800_000_000_000
    const HOUR = 3_600_000
    const openChapter = async (number: number, hours: number) => {
        vi.setSystemTime(START + hours * HOUR)
        await captureChapter(at("old", `/ch-${number}`))
        await backgroundWorkSettled()
    }
    const changeSource = (site: Site, hours: number) => {
        vi.setSystemTime(START + hours * HOUR)
        return libraryHandlers["library:switch"]!(
            { type: "library:switch", mangaId: ID, sourceId: site, sourceMangaId: "moon", mangaUrl: at(site) } as never,
            ctx
        )
    }
    const sites = async () => [(await db.manga.get(ID))?.sourceId, (await db.sourceLinks.get(ID))?.sourceId]

    beforeEach(() => {
        vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true })
        vi.setSystemTime(START)
    })
    afterEach(() => void vi.useRealTimers())

    it.each([
        ["before", 1],
        ["after", 3]
    ])("moves along when it was opened %s the move on the other device", async (_, hours) => {
        await openChapter(5, 0)
        await openChapter(6, hours)
        vi.setSystemTime(START + 4 * HOUR)
        await takeCopyMovedAt(START + 2 * HOUR)
        await checkUpdates()

        expect(asked).toEqual(["new"])
        expect(await sites()).toEqual(["new", "new"])
        expect(await db.manga.get(ID)).toMatchObject({
            latestChapterNumber: 14,
            lastReadChapterNumber: 6,
            lastReadChapterId: "new:6"
        })
        expect(new Set((await db.chapters.toArray()).map(chapter => chapter.sourceId))).toEqual(new Set(["new"]))
        const history = await libraryHandlers["history:list"]!({ type: "history:list" }, ctx)
        const read = (history as { type: string; chapterNumber: number }[]).filter(event => event.type === "completed")
        expect(read.map(event => event.chapterNumber)).toEqual([6, 5])
    })

    it("stays when the reader moved it back there after the move on the other device", async () => {
        await openChapter(5, 0)
        await changeSource("new", 1)
        await changeSource("old", 3)
        await openChapter(6, 4)
        await takeCopyMovedAt(START + 2 * HOUR)
        expect(await sites()).toEqual(["old", "old"])
    })
})
