import "fake-indexeddb/auto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { createAdapterFromProfile, parseProfile } from "@amr/source-engine"
import type { LibraryManga } from "../../core/db/database"

// A site whose chapter address is a bare id ("/chapters/<id>"): only the chapter page names the series,
// by linking back to it. The host is made up.
const HOST = "https://idonly.example"
const SOURCE_ID = "idonly"
const SERIES_ID = "01HZX4N8Q2W6E9R3T7Y5U1I0PA"
const CHAPTER_ID = "01HZX4N8Q2W6E9R3T7Y5U1I0PC"
const chapterUrl = `${HOST}/chapters/${CHAPTER_ID}`

const parsed = parseProfile({
    profileFormat: 2,
    id: SOURCE_ID,
    name: "Id Only",
    engine: "generic",
    numberingKind: "chapter",
    origin: HOST,
    domains: ["idonly.example"],
    languages: ["en"],
    capabilities: ["manga"],
    requestRateLimit: { requests: 3, intervalMs: 1000 },
    origins: [`${HOST}/*`],
    match: {
        manga: "^/series/([0-9A-Z]{26})(?:/[^/]*)?/?$",
        chapter: "^/chapters/[0-9A-Z]{26}(?:/.*)?$"
    },
    series: { urlTemplate: "/series/{slug}", titlePattern: '<meta property="og:title" content="(?<title>[^"]+)"' }
})
if (!parsed.ok) throw new Error("test profile rejected")
const adapter = createAdapterFromProfile(parsed.profile)

const chapterPage = `<html><head><meta property="og:title" content="Chapter 42 | Demo Title" /></head>
<body><a href="/series/${SERIES_ID}/Demo-Title">Demo Title</a></body></html>`

const settings = vi.hoisted(() => ({ language: "en", autoAdd: false, markReadOnVisit: true }))

vi.mock("../sources/sources", () => ({
    findSource: (url: URL) => (adapter.match(url) === "none" ? undefined : adapter),
    getSourceById: vi.fn(),
    resolveChapterUrl: async (url: string) =>
        adapter.resolveChapter(
            { url: new URL(url) },
            {
                request: { getText: async () => chapterPage } as never,
                now: () => Date.now(),
                logger: { debug: () => undefined, warn: () => undefined }
            }
        ),
    resolveChapterFromHtml: vi.fn(),
    listChaptersBySource: vi.fn(),
    resolveMangaMetadata: vi.fn(),
    chaptersForLanguage: <T>(chapters: T[]) => chapters,
    tabOriginsForSource: () => undefined
}))
vi.mock("../../settings", () => ({ getSettings: async () => settings }))
vi.stubGlobal("browser", {
    runtime: { getURL: () => "chrome-extension://ext/" },
    action: { setBadgeBackgroundColor: vi.fn(), setBadgeText: vi.fn() }
})

const { db } = await import("../../core/db/database")
const { readerHandlers } = await import("./handlers")
const { backgroundWorkSettled, captureChapter } = await import("./capture")
const { resolveMangaMetadata } = await import("../sources/sources")
vi.spyOn(await import("../updates/chapter-cache"), "scheduleChapterListRefresh").mockImplementation(() => {})

const mangaId = `${SOURCE_ID}:manga:${SERIES_ID}`
const tracked: LibraryManga = {
    id: mangaId,
    title: "Demo Title",
    normalizedTitle: "demo title",
    authors: [],
    status: "ongoing",
    addedAt: 1,
    updatedAt: 1,
    sourceId: SOURCE_ID,
    sourceMangaId: SERIES_ID,
    mangaUrl: `${HOST}/series/${SERIES_ID}`,
    sourceUrl: `${HOST}/series/${SERIES_ID}`,
    latestChapterNumber: 41,
    lastReadChapterNumber: 41
}

const pageCtx = { sender: { url: chapterUrl, tab: { id: 1, url: chapterUrl }, origin: HOST } } as never

beforeEach(async () => {
    settings.autoAdd = false
    await db.delete()
    await db.open()
    await db.manga.put(tracked)
})

describe("Mark read on a chapter whose address names no series", () => {
    it("records the chapter on the tracked title the page links back to", async () => {
        const result = await readerHandlers["chapter:track"]!({ type: "chapter:track", url: chapterUrl }, pageCtx)

        expect(result).toMatchObject({ supported: true, tracked: true, mangaId })
        expect(await db.manga.count()).toBe(1)
        expect((await db.manga.get(mangaId))?.lastReadChapterNumber).toBe(42)
    })

    it("then gives the panel that title for the chapter", async () => {
        await readerHandlers["chapter:track"]!({ type: "chapter:track", url: chapterUrl }, pageCtx)

        const siblings = await readerHandlers["chapter:siblings"]!(
            { type: "chapter:siblings", url: chapterUrl },
            pageCtx
        )
        expect(siblings).toMatchObject({ mangaId, mangaTitle: "Demo Title" })
    })
})

describe("Mark read on a title the library does not keep, with auto-add off", () => {
    beforeEach(async () => {
        await db.manga.clear()
    })

    it("tells the page the title is not kept, and adds nothing", async () => {
        const result = await readerHandlers["chapter:track"]!({ type: "chapter:track", url: chapterUrl }, pageCtx)

        expect(result).toMatchObject({ supported: true, tracked: false, reason: "not-kept" })
        expect(await db.manga.count()).toBe(0)
    })

    it("adds the title when the toolbar popup asks, and marks the chapter read", async () => {
        const popup = { sender: { url: "chrome-extension://ext/popup.html" } } as never
        const result = await readerHandlers["chapter:track"]!({ type: "chapter:track", url: chapterUrl }, popup)

        expect(result).toMatchObject({ supported: true, tracked: true, created: true, mangaId })
        expect((await db.manga.get(mangaId))?.lastReadChapterNumber).toBe(42)
    })

    it("then gives it the name and the cover its series page has", async () => {
        const popup = { sender: { url: "chrome-extension://ext/popup.html" } } as never
        const coverUrl = "https://idonly.example/covers/42.jpg"
        vi.mocked(resolveMangaMetadata).mockResolvedValueOnce({ title: "Demo Title", coverUrl })
        await readerHandlers["chapter:track"]!({ type: "chapter:track", url: chapterUrl }, popup)
        await backgroundWorkSettled()

        expect(await db.manga.get(mangaId)).toMatchObject({ title: "Demo Title", coverUrl })
    })

    it("says the address named no series when the chapter page could not be read", async () => {
        const offline = vi.spyOn(adapter, "resolveChapter").mockRejectedValueOnce(new Error("offline"))
        const result = await readerHandlers["chapter:track"]!({ type: "chapter:track", url: chapterUrl }, pageCtx)
        offline.mockRestore()

        expect(result).toMatchObject({ tracked: false })
        expect((result as { reason?: string }).reason).not.toBe("not-kept")
    })
})

describe("Opening a chapter whose address names no series, with auto-add off", () => {
    it("moves the tracked title's read position, without adding a title", async () => {
        await captureChapter(chapterUrl)

        expect(await db.manga.count()).toBe(1)
        expect((await db.manga.get(mangaId))?.lastReadChapterNumber).toBe(42)
    })
})
