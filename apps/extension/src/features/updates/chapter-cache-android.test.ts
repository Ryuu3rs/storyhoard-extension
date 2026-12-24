import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { db } from "../../core/db/database"

// Firefox for Android puts every tab an extension opens in the reader's own tab tray, so a chapter list that is
// filled without a click opens none there.

const SOURCE_ID = "reader.example"
const SLUG = "demo-title"
const MANGA_ID = `${SOURCE_ID}:manga:${SLUG}`
const MANGA_URL = `https://${SOURCE_ID}/manga/${SLUG}`

const fetchChapterHtmlViaTab = vi.fn<(url: string) => Promise<string>>()
vi.mock("../sources/tab-fetch", () => ({
    fetchChapterHtmlViaTab: (url: string) => fetchChapterHtmlViaTab(url)
}))
const listChaptersBySource = vi.fn()
const listChaptersFromSourceHtml = vi.fn()
vi.mock("../sources/sources", () => ({
    findSource: vi.fn(),
    listChaptersBySource: (...args: unknown[]) => listChaptersBySource(...args),
    listChaptersFromSourceHtml: (...args: unknown[]) => listChaptersFromSourceHtml(...args),
    tabOriginsForSource: () => undefined
}))
vi.mock("../../settings", () => ({ getSettings: async () => ({ language: "en" }) }))

const { listChaptersWithTabFallback } = await import("./chapter-cache")

type Source = Parameters<typeof listChaptersWithTabFallback>[0]
const tabSource = { manifest: { id: SOURCE_ID }, chapterListViaMangaPageTab: true } as unknown as Source
const pagedSource = {
    manifest: { id: SOURCE_ID },
    getChapterListUrl: () => `${MANGA_URL}/list?title_no=${SLUG}`
} as unknown as Source

const chapters = [1, 2].map(n => ({
    id: `${SOURCE_ID}:chapter:${SLUG}:${n}`,
    mangaId: MANGA_ID,
    sourceId: SOURCE_ID,
    title: `Ch.${n}`,
    url: `${MANGA_URL}/chapter-${n}`,
    sortKey: n
}))

const runOn = (os: string) => vi.stubGlobal("browser", { runtime: { getPlatformInfo: async () => ({ os }) } })
const refresh = (source: Source) => listChaptersWithTabFallback(source, SLUG, MANGA_URL, MANGA_ID)

beforeEach(async () => {
    vi.resetAllMocks()
    vi.stubEnv("BROWSER", "firefox")
    fetchChapterHtmlViaTab.mockResolvedValue("<html>rendered</html>")
    listChaptersBySource.mockResolvedValue([])
    listChaptersFromSourceHtml.mockResolvedValue(chapters)
    await Promise.all([db.manga.clear(), db.chapters.clear()])
    await db.manga.put({
        id: MANGA_ID,
        title: "Demo Title",
        normalizedTitle: "demo title",
        authors: [],
        status: "ongoing",
        addedAt: 1,
        updatedAt: 1,
        sourceId: SOURCE_ID,
        sourceUrl: MANGA_URL,
        mangaUrl: MANGA_URL,
        sourceMangaId: SLUG
    })
})
afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
})

describe("filling a title's chapter list without a click", () => {
    it.each([
        ["a list only a rendered page shows", tabSource],
        ["a list read page by page in tabs", pagedSource]
    ])("opens no tab on Android for %s", async (_name, source) => {
        runOn("android")
        expect(await refresh(source)).toBe(0)
        expect(fetchChapterHtmlViaTab).not.toHaveBeenCalled()
    })

    it("still stores a list the plain fetch reads on Android", async () => {
        runOn("android")
        listChaptersBySource.mockResolvedValue(chapters)
        expect(await refresh(tabSource)).toBe(2)
        expect(await db.chapters.where("mangaId").equals(MANGA_ID).count()).toBe(2)
    })

    it.each(["win", "mac", "linux", "cros"])("renders the page in a tab on desktop (%s)", async os => {
        runOn(os)
        expect(await refresh(tabSource)).toBe(2)
        expect(fetchChapterHtmlViaTab).toHaveBeenCalledExactlyOnceWith(MANGA_URL)
        await refresh(pagedSource)
        expect(fetchChapterHtmlViaTab).toHaveBeenCalledTimes(2)
    })

    it("renders the page in a tab when the platform cannot be asked", async () => {
        vi.stubGlobal("browser", { runtime: { getPlatformInfo: () => Promise.reject(new Error("no answer")) } })
        expect(await refresh(tabSource)).toBe(2)
        expect(fetchChapterHtmlViaTab).toHaveBeenCalledOnce()
    })
})
