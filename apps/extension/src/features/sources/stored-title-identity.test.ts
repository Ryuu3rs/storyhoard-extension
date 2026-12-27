import "fake-indexeddb/auto"
import type { ChapterRecord, SourceLinkRecord } from "@amr/contracts"
import { sourceRegistry } from "@amr/sources"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { HandlerContext } from "../../background/handler-types"
import { db, type LibraryManga } from "../../core/db/database"

const captured = vi.fn()
vi.mock("./arch-sources", async original => ({
    ...(await original<typeof import("./arch-sources")>()),
    captureTabSignals: (...args: unknown[]) => captured(...args)
}))
vi.mock("../../settings", async original => ({
    ...(await original<typeof import("../../settings")>()),
    getSettings: async () => ({
        language: "en",
        autoAdd: true,
        markReadOnVisit: true,
        updateIntervalMinutes: 720,
        autoPauseDays: 0
    })
}))
vi.mock("../updates/notifications", () => ({ notifyNewChapters: vi.fn() }))
vi.mock("./tab-fetch", () => ({ fetchChapterHtmlViaTab: vi.fn().mockRejectedValue(new Error("no tab")) }))
vi.mock("../on-page/panel-injection", () => ({ injectPanelForTab: vi.fn(async () => true) }))
const store = new Map<string, unknown>()
const tabs = { get: vi.fn(), query: vi.fn() }
vi.stubGlobal("browser", {
    permissions: {
        getAll: async () => ({ origins: ["https://reader.example/*", "https://www.reader.example/*"] }),
        contains: async () => true,
        request: async () => true,
        remove: async () => true
    },
    tabs,
    alarms: { create: vi.fn(), clear: vi.fn() },
    runtime: {
        id: "x",
        getManifest: () => ({ version: "0", host_permissions: [] }),
        getURL: (path: string) => `chrome-extension://amr-id/${path}`
    },
    action: { setBadgeBackgroundColor: async () => {}, setBadgeText: async () => {} },
    storage: {
        local: {
            get: async (key?: string | string[]) => {
                const keys = key === undefined ? [...store.keys()] : ([] as string[]).concat(key)
                return Object.fromEntries(keys.filter(k => store.has(k)).map(k => [k, structuredClone(store.get(k))]))
            },
            set: async (items: Record<string, unknown>) => {
                for (const [k, v] of Object.entries(items)) store.set(k, structuredClone(v))
            },
            remove: async (key: string | string[]) => {
                for (const k of ([] as string[]).concat(key)) store.delete(k)
            }
        }
    }
})
const { addSourceHandlers } = await import("./add-source-handlers")
const { readerHandlers } = await import("../on-page/handlers")
const { captureChapter } = await import("../on-page/capture")
const { checkUpdates } = await import("../updates/handlers")
const { beginUserSourcesInit } = await import("../../background/user-sources-ready")
const { registerProfile } = await import("./arch-sources")
const { librarySiteProfile, saveLibrarySiteProfile } = await import("./library-site")
const { linkMangaToUrl } = await import("../../core/repositories/chapters")
const { toSyncItem } = await import("../account-sync/account")

const ORIGIN = "https://reader.example"
const SITE = "detected:reader.example"
let now = Date.parse("2026-12-01T00:00:00Z")
const senderAt = (path: string) =>
    ({ sender: { tab: { url: ORIGIN + path }, url: ORIGIN + path } }) as unknown as HandlerContext

const visit = (path: string) =>
    readerHandlers["work:track-detected"]!({ type: "work:track-detected", url: ORIGIN + path }, senderAt(path))
const markRead = (path: string) =>
    readerHandlers["chapter:track"]!({ type: "chapter:track", url: ORIGIN + path }, senderAt(path))
const recordList = (path: string, paths: string[]) =>
    readerHandlers["work:record-chapter-list"]!(
        {
            type: "work:record-chapter-list",
            url: ORIGIN + path,
            items: paths.map(p => ({ url: ORIGIN + p, text: "Read" }))
        },
        senderAt(path)
    )
async function addFromTab(path: string, chapters: string[]) {
    const page = `<html><head><title>Lantern</title><meta property="og:title" content="Lantern"></head><body>${chapters
        .map(chapter => `<a href="${chapter}">Chapter</a>`)
        .join("")}</body></html>`
    vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL) =>
            Object.defineProperty(new Response(page, { status: 200 }), "url", { value: String(input) })
        )
    )
    const tab = { id: 7, url: ORIGIN + path }
    captured.mockResolvedValue({ url: tab.url, ogTitle: "T", ogSiteName: "Reader Example", links: [], images: [] })
    tabs.get.mockResolvedValue(tab)
    tabs.query.mockResolvedValue([tab])
    const popup = { sender: { url: "chrome-extension://amr-id/popup.html" } } as never
    const request = { type: "source:add-from-tab" as const, url: tab.url, tabId: 7 }
    expect(await addSourceHandlers["source:add-from-tab"]!(request, popup)).toMatchObject({ ok: true })
}
async function turnOnFromLibrary(sourceId: string) {
    const profile = await librarySiteProfile(sourceId)
    expect(profile).toBeDefined()
    await saveLibrarySiteProfile(profile!)
    registerProfile(profile!)
}

// The id and address version 0.35.3 files each kind of chapter address under, and those the site has them under now once
// it is added.
type Named = { id: string; series: string }
const STYLES: (Named & { style: string; added?: Named; at: (name: string, n: number) => string })[] = [
    {
        style: "a volume in front of the chapter",
        id: "volume-3",
        series: "/lantern/volume-3",
        added: { id: "lantern-volume-3", series: "/lantern/volume-3" },
        at: (name: string, n: number) => `/${name}/volume-3-chapter-${n}`
    },
    {
        style: "a volume folder",
        id: "volume-3",
        series: "/manga/lantern/volume-3",
        added: { id: "lantern-volume-3", series: "/manga/lantern/volume-3" },
        at: (name: string, n: number) => `/manga/${name}/volume-3/${n}`
    },
    {
        style: "a season folder",
        id: "season-2",
        series: "/toon/lantern/season-2",
        added: { id: "lantern-season-2", series: "/toon/lantern/season-2" },
        at: (name: string, n: number) => `/toon/${name}/season-2/episode-${n}`
    },
    {
        style: "a language and volume folder",
        id: "0",
        series: "/read/lantern/en/0",
        added: { id: "lantern-volume-0", series: "/read/lantern/en/0" },
        at: (name: string, n: number) => `/read/${name}/en/0/${n}/`
    },
    {
        style: "a folder with an id",
        id: "lantern",
        series: "/1234-lantern/lantern",
        at: (_name: string, n: number) => `/1234-lantern/lantern-chapter-${n}`
    },
    {
        style: "a plain address",
        id: "lantern",
        series: "/manga/lantern",
        at: (_name: string, n: number) => `/manga/lantern/chapter-${n}`
    },
    {
        style: "a chapter in parts",
        id: "lantern",
        series: "/manga/lantern",
        at: (_name: string, n: number) => `/manga/lantern/chapter-${n}-part-1`
    }
]
const ROWS = {
    visits: (mangaId: string, _id: string, n: number) => `${mangaId}:ext:ch-${n}`,
    "a chapter list": (_mangaId: string, id: string, n: number) => `${SITE}:chapter:${id}:${n}`
}
type Style = (typeof STYLES)[number]

async function storeOlderTitle({ id, series, at }: Style, rowId: (typeof ROWS)[keyof typeof ROWS], source = SITE) {
    const mangaId = `${source}:manga:${id}`
    // An older version filed the chapters of every series under the same folder name in this one title.
    const chapters: ChapterRecord[] = (["lantern", "lantern", "iron"] as const).map((name, i) => ({
        id: rowId(mangaId, id, 11 + i),
        mangaId,
        sourceId: source,
        title: `Chapter ${11 + i}`,
        url: ORIGIN + at(name, 11 + i),
        sortKey: 11 + i
    }))
    const title: LibraryManga = {
        id: mangaId,
        title: "A Name of Its Own",
        normalizedTitle: "a name of its own",
        sourceId: source,
        sourceMangaId: id,
        mangaUrl: ORIGIN + series,
        sourceUrl: chapters[1]!.url,
        authors: [],
        status: "unknown",
        addedAt: 1,
        updatedAt: 1,
        lastReadChapterNumber: 12,
        latestChapterNumber: 13
    }
    await db.manga.put(title)
    await db.chapters.bulkPut(chapters)
    return title
}
const SENT_IDENTITY = ["title", "sourceId", "sourceMangaId", "mangaUrl"] as const
async function identityOf(id: string) {
    const title = (await db.manga.get(id))!
    const sent = toSyncItem(title) as Record<string, unknown>
    return { ...Object.fromEntries(SENT_IDENTITY.map(key => [key, sent[key]])), id: title.id, stored: title.title }
}

beforeEach(async () => {
    vi.spyOn(Date, "now").mockImplementation(() => (now += 1000))
    now += 10 * 86_400_000
    store.clear()
    beginUserSourcesInit(async () => undefined)
    sourceRegistry.unregister("reader.example")
    sourceRegistry.unregister("old-site")
    await Promise.all(db.tables.map(table => table.clear()))
    vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("gone", { status: 404 }))
    )
})

const PATHS: Record<string, (style: Style) => Promise<unknown>> = {
    "the next chapter is opened": ({ at }) => visit(at("lantern", 14)),
    "an old chapter is opened again": ({ at }) => visit(at("lantern", 11)),
    "the page's list is read": async ({ at }) => {
        await visit(at("lantern", 14))
        await recordList(
            at("lantern", 14),
            [14, 13, 12, 11].map(n => at("lantern", n))
        )
        await visit(at("lantern", 12))
    },
    "another series is opened under the same folder": async ({ at }) => {
        await visit(at("iron", 13))
        await recordList(
            at("iron", 13),
            [14, 13].map(n => at("iron", n))
        )
        for (const name of ["iron", "lantern", "iron"]) await visit(at(name, 13))
    },
    "updates are checked": async ({ at }) => {
        await visit(at("lantern", 14))
        now += 13 * 3_600_000
        await checkUpdates()
    }
}

describe.each(STYLES)("a title version 0.35.3 stored from $style", style => {
    describe.each(Object.entries(ROWS))("with its chapters from %s", (_kind, rowId) => {
        it.each(Object.entries(PATHS))("keeps its id, address and name when %s", async (_path, run) => {
            const { id } = await storeOlderTitle(style, rowId)
            const before = await identityOf(id)
            await run(style)
            expect(await identityOf(id)).toEqual(before)
            expect(await db.manga.count()).toBe(1)
        })

        it("still records what its old site opens after it was linked to another site", async () => {
            const { id } = await storeOlderTitle(style, rowId)
            const url = "https://other.example/manga/lantern"
            const link = { mangaId: id, sourceId: "other.example", sourceMangaId: "lantern", url, title: "Lantern" }
            await linkMangaToUrl(
                id,
                {
                    sourceId: "other.example",
                    sourceMangaId: "lantern",
                    mangaUrl: url,
                    manualTracking: false,
                    updatedAt: 2
                },
                { ...link, addedAt: 1, updatedAt: 2 } as SourceLinkRecord
            )
            const before = await identityOf(id)
            await visit(style.at("lantern", 14))
            expect(await identityOf(id)).toEqual(before)
            expect(await db.manga.count()).toBe(1)
            expect(Math.trunc((await db.manga.get(id))!.lastReadChapterNumber!)).toBe(14)
        })

        it("keeps its series and address when its site is added from a chapter", async () => {
            const { id } = await storeOlderTitle(style, rowId)
            const before = await identityOf(id)
            await addFromTab(
                style.at("lantern", 14),
                [14, 13, 12, 11].map(n => style.at("lantern", n))
            )
            await captureChapter(ORIGIN + style.at("lantern", 14))
            await markRead(style.at("lantern", 15))
            // The site names the series, and not the volume of it that was read.
            const { id: sourceMangaId, series } = style.added ?? style
            const moved = `reader.example:manga:${sourceMangaId}`
            const now = { id: moved, sourceId: "reader.example", sourceMangaId, mangaUrl: ORIGIN + series }
            expect(await identityOf(moved)).toEqual({ ...before, ...now })
            expect(await db.manga.count()).toBe(1)
        })
    })

    it("keeps its id and name when its site is turned on from the library", async () => {
        const { id } = await storeOlderTitle(style, ROWS.visits, "old-site")
        await db.chapters.clear()
        const before = await identityOf(id)
        await turnOnFromLibrary("old-site")
        await captureChapter(ORIGIN + style.at("lantern", 14))
        await markRead(style.at("lantern", 15))
        const { id: sourceMangaId, series } = style.added ?? style
        expect(await identityOf(id)).toEqual({ ...before, sourceMangaId, mangaUrl: ORIGIN + series })
        expect(await db.manga.count()).toBe(1)
        expect(Math.trunc((await db.manga.get(id))!.lastReadChapterNumber!)).toBe(15)
    })
})
