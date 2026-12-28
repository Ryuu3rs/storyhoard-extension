import "fake-indexeddb/auto"
import type { SourceAdapter } from "@amr/source-sdk"
import { sourceRegistry } from "@amr/sources"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { HandlerContext } from "../../background/handler-types"
import { db } from "../../core/db/database"
import { invalidateAllViews } from "../../core/views/keyed-view"
import { skipPauses } from "../../test-support/skip-pauses"

skipPauses(1000)

const captured = vi.fn()
vi.mock("../sources/arch-sources", async original => ({
    ...(await original<typeof import("../sources/arch-sources")>()),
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
const notifyNewChapters = vi.fn()
vi.mock("./notifications", () => ({ notifyNewChapters: (...args: unknown[]) => notifyNewChapters(...args) }))
const viaTab = vi.fn()
vi.mock("../sources/tab-fetch", () => ({ fetchChapterHtmlViaTab: (...args: unknown[]) => viaTab(...args) }))
vi.mock("../on-page/panel-injection", () => ({ injectPanelForTab: vi.fn(async () => true) }))

const store = new Map<string, unknown>()
const tabs = { get: vi.fn(), query: vi.fn(), create: vi.fn() }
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
        getURL: (path: string) => `chrome-extension://extension-id/${path}`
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

const { addSourceHandlers, deriveSeedListOnVisit } = await import("../sources/add-source-handlers")
const { readerHandlers } = await import("../on-page/handlers")
const { captureChapter } = await import("../on-page/capture")
const { backfillMangaGenres, checkScheduledUpdates, checkUpdates } = await import("./handlers")
const { beginUserSourcesInit } = await import("../../background/user-sources-ready")
const { toggleBookmark } = await import("../../core/repositories/bookmarks")
const { saveProgress } = await import("../../core/repositories/progress")
const { libraryHandlers } = await import("../library/handlers")
const { titleCheckLine } = await import("../sources/title-check-line")
const { updateModeOf } = await import("../sources/arch-sources")
const { setSiteSession } = await import("../sources/site-session")
const { listChaptersBySource, resolveCoverFor, resolveGenresFor } = await import("../sources/sources")

const ORIGIN = "https://reader.example"
const SITE = "reader.example"
const TITLE = "reader.example:manga:lantern"
const HOUR = 3_600_000
let now = Date.parse("2026-12-01T00:00:00Z")

const chapterPath = (n: number) => `/manga/lantern/chapter-${n}`
const listPage = (from: number, to: number, lang = "en") =>
    `<html lang="${lang}"><head><title>Lantern</title><meta property="og:title" content="Lantern"></head><body>` +
    Array.from({ length: to - from + 1 }, (_, i) => `<a href="${chapterPath(to - i)}">Chapter ${to - i}</a>`).join("") +
    "</body></html>"

const EMPTY_PAGE = listPage(1, 0)
let plainPage = EMPTY_PAGE
let browserKeepsPagesFor = 0
const pageRequests: (string | undefined)[] = []
const browserCache = new Map<string, { body: string; until: number }>()

const signals = (path: string, lang: string) => ({
    url: ORIGIN + path,
    ogTitle: "Lantern",
    ogSiteName: "Reader Example",
    links: [],
    images: [],
    largeImages: 5,
    readerContainer: true,
    lang
})

async function addSiteFrom(path: string, lang = "en") {
    const tab = { id: 7, url: ORIGIN + path }
    captured.mockResolvedValue(signals(path, lang))
    tabs.get.mockResolvedValue(tab)
    tabs.query.mockResolvedValue([tab])
    const popup = { sender: { url: "chrome-extension://extension-id/popup.html" } } as never
    return addSourceHandlers["source:add-from-tab"]!({ type: "source:add-from-tab", url: tab.url, tabId: 7 }, popup)
}

async function openChapter(path: string, lang = "en") {
    captured.mockResolvedValue(signals(path, lang))
    await captureChapter(ORIGIN + path)
    await readerHandlers["chapter:track"]!({ type: "chapter:track", url: ORIGIN + path }, {
        sender: { tab: { url: ORIGIN + path }, url: ORIGIN + path }
    } as unknown as HandlerContext)
    await deriveSeedListOnVisit(7, ORIGIN + path)
}

async function checkLater(hours = 13) {
    now += hours * HOUR
    await checkScheduledUpdates()
}

const latest = async (id = TITLE) => (await db.manga.get(id))?.latestChapterNumber

const announcedTitles = () => notifyNewChapters.mock.calls.flatMap(([titles]) => titles as string[])

beforeEach(async () => {
    vi.spyOn(Date, "now").mockImplementation(() => (now += 10))
    now += 30 * 24 * HOUR
    store.clear()
    notifyNewChapters.mockClear()
    browserCache.clear()
    browserKeepsPagesFor = 0
    plainPage = EMPTY_PAGE
    beginUserSourcesInit(async () => undefined)
    sourceRegistry.unregister(SITE)
    await Promise.all(db.tables.map(table => table.clear()))
    viaTab.mockReset().mockRejectedValue(new Error("the tab did not load"))
    pageRequests.length = 0
    vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL, init?: RequestInit) => {
            const url = String(input)
            if (url.startsWith(ORIGIN)) pageRequests.push(init?.cache)
            const kept = browserCache.get(url)
            const fromCache = (init?.cache ?? "default") === "default" && kept !== undefined && kept.until > now
            const body = fromCache ? kept.body : plainPage
            if (!fromCache) browserCache.set(url, { body, until: now + browserKeepsPagesFor })
            return Object.defineProperty(new Response(body), "url", { value: url })
        })
    )
})

describe("new chapters of a site the reader does not open", () => {
    it("are found when the site lets the browser keep its title page", async () => {
        browserKeepsPagesFor = 30 * 24 * HOUR
        plainPage = listPage(1, 10)
        expect(await addSiteFrom(chapterPath(10))).toMatchObject({ ok: true, tier: "fetch" })
        await openChapter(chapterPath(10))
        await checkLater()

        plainPage = listPage(1, 11)
        await checkLater()

        expect(await latest()).toBe(11)
    })

    it("are found in the site's language when a chapter of another source is in the reader's", async () => {
        plainPage = listPage(1, 10, "id")
        await addSiteFrom(chapterPath(10), "id")
        await openChapter(chapterPath(10), "id")
        await checkLater()
        await db.chapters.put({
            id: "other.example:lantern:5",
            mangaId: TITLE,
            sourceId: "other.example",
            title: "Chapter 5",
            url: "https://other.example/manga/lantern/chapter-5",
            sortKey: 5,
            language: "en"
        })

        plainPage = listPage(1, 11, "id")
        await checkLater()

        expect(await latest()).toBe(11)
    })
})

describe("a fresh title page", () => {
    const title = { sourceId: SITE, sourceMangaId: "lantern", mangaUrl: `${ORIGIN}/manga/lantern` }

    beforeEach(async () => {
        plainPage = listPage(1, 10)
        await addSiteFrom(chapterPath(10))
        await openChapter(chapterPath(10))
        await checkLater()
        now += HOUR
        pageRequests.length = 0
        const adapter = sourceRegistry.get(SITE) as SourceAdapter
        adapter.resolveGenres = async (_title, { request }) => {
            await request.getText(new URL(title.mangaUrl))
            return []
        }
    })

    it("is asked for by a check for new chapters", async () => {
        await checkLater()

        expect(pageRequests).toEqual(["no-cache"])
    })

    it.each([
        ["a genre lookup", () => resolveGenresFor(title)],
        ["the lookup of missing genres", () => backfillMangaGenres()],
        ["a cover lookup", () => resolveCoverFor(title)],
        ["the chapter list of a page visit", () => listChaptersBySource(SITE, title.sourceMangaId, title.mangaUrl)]
    ])("is not asked for by %s", async (_name, lookup) => {
        await lookup()

        expect(pageRequests).toEqual([undefined])
    })
})

describe("a source in many languages", () => {
    const MANY = "many.example"
    const ID = `${MANY}:manga:lantern`
    const row = (sourceId: string, n: number, language: string) => ({
        id: `${sourceId}:chapter:lantern:${n}:${language}`,
        mangaId: ID,
        sourceId,
        title: `Chapter ${n}`,
        url: `https://${sourceId}/lantern/${n}/${language}`,
        sortKey: n,
        language
    })
    const rows = (sourceId: string, to: number, language: string) =>
        Array.from({ length: to }, (_, i) => row(sourceId, i + 1, language))

    let listedTo = 80
    beforeEach(() => {
        listedTo = 80
        sourceRegistry.unregister(MANY)
        sourceRegistry.register({
            manifest: { id: MANY, name: "Many", domains: [MANY], languages: ["en", "es"], capabilities: ["chapters"] },
            match: () => "none",
            parseMangaUrl: () => null,
            listChapters: async () =>
                rows(MANY, listedTo, "es").map(chapter => ({ ...chapter, sourceChapterId: `${chapter.sortKey}:es` }))
        } as never)
    })
    afterEach(() => sourceRegistry.unregister(MANY))

    // A title at chapter 50 in the reader's language, 50 chapters of it left by the source it was merged from.
    async function mergedTitle(ownChapters: number, over: Record<string, unknown> = {}) {
        const left = rows("other.example", 50, "en")
        await db.chapters.bulkPut([...rows(MANY, ownChapters, "en"), ...left])
        const link = { sourceId: MANY, sourceMangaId: "lantern", title: "Lantern", addedAt: 1, updatedAt: 1 }
        await db.manga.put({
            ...link,
            id: ID,
            normalizedTitle: "lantern",
            authors: [],
            status: "ongoing",
            mangaUrl: `https://${MANY}/lantern`,
            sourceUrl: `https://${MANY}/lantern`,
            latestChapterId: left.at(-1)!.id,
            latestChapterNumber: 50,
            lastReadChapterNumber: 50,
            ...over
        } as never)
        await db.sourceLinks.put({ ...link, mangaId: ID, url: `https://${MANY}/lantern` })
        await checkLater()
    }

    it("announces no chapter 80 in another language over 50 in the reader's", async () => {
        await mergedTitle(0)

        expect(await latest(ID)).toBe(50)
        expect(announcedTitles()).toEqual([])
    })

    it("keeps the count at 50 when only 30 of the chapters are its own", async () => {
        await mergedTitle(30)

        expect(await latest(ID)).toBe(50)
        expect(announcedTitles()).toEqual([])
    })

    it("brings a count of 80 back to 50 when the title read less far was merged with one in the reader's", async () => {
        await mergedTitle(0, {
            latestChapterId: row(MANY, 80, "es").id,
            latestChapterNumber: 80,
            lastReadChapterNumber: 12
        })

        expect(await latest(ID)).toBe(50)
    })

    // Change source leaves chapter 10.5 of the former site, which this one lacks: it was used there.
    it.each(["finished", "started", "bookmarked"])(
        "goes on with a title moved to it with a chapter that was %s elsewhere",
        async used => {
            const OLD = "other.example:manga:lantern"
            const there = {
                sourceId: "other.example",
                sourceMangaId: "lantern",
                title: "Lantern",
                addedAt: 1,
                updatedAt: 1
            }
            const former = [...rows("other.example", 12, "en"), row("other.example", 10.5, "en")]
            await db.chapters.bulkPut(former.map(chapter => ({ ...chapter, mangaId: OLD })))
            await db.manga.put({
                ...there,
                id: OLD,
                normalizedTitle: "lantern",
                authors: [],
                status: "ongoing",
                mangaUrl: "https://other.example/lantern",
                sourceUrl: "https://other.example/lantern",
                latestChapterId: row("other.example", 12, "en").id,
                latestChapterNumber: 12
            } as never)
            await db.sourceLinks.put({ ...there, mangaId: OLD, url: "https://other.example/lantern" })
            const page = { mangaId: OLD, pageIndex: 1, pageCount: 9 }
            await saveProgress({
                ...page,
                chapterId: row("other.example", 9, "en").id,
                completed: true,
                updatedAt: now
            })
            const { id: chapterId, url: page10 } = row("other.example", 10.5, "en")
            const labels = { mangaTitle: "Lantern", chapterTitle: "Chapter 10.5", chapterUrl: page10 }
            if (used === "bookmarked") await toggleBookmark({ mangaId: OLD, pageIndex: 1, chapterId, ...labels })
            else await saveProgress({ ...page, chapterId, completed: used === "finished", updatedAt: now + 1 })

            listedTo = 30
            const target = { sourceId: MANY, sourceMangaId: "lantern", mangaUrl: `https://${MANY}/lantern` }
            await libraryHandlers["library:switch"]!({ type: "library:switch", mangaId: OLD, ...target }, {
                sender: {}
            } as never)
            await checkLater()
            expect(await latest(OLD)).toBe(30)
            expect(announcedTitles()).toEqual([])

            listedTo = 31
            await checkLater()
            expect(await latest(OLD)).toBe(31)
            expect(announcedTitles()).toEqual(["Lantern"])
            const numbers = (await db.chapters.where("mangaId").equals(OLD).toArray()).map(chapter => chapter.sortKey)
            expect(numbers.sort((a, b) => a - b)).toEqual(
                [...Array.from({ length: 31 }, (_, i) => i + 1), 10.5].sort((a, b) => a - b)
            )
        }
    )
})

describe("a title whose site brings nothing new says so on its page", () => {
    const line = (facts: { manual?: boolean } = {}) =>
        titleCheckLine(store.get("updateStatus") as Parameters<typeof titleCheckLine>[0], {
            mangaId: TITLE,
            sourceId: SITE,
            manual: facts.manual ?? false,
            onHold: false,
            visitsOnly: updateModeOf(SITE) === "on-visit",
            lastCheckedAt: (store.get("updateLastChecked") as Record<string, number> | undefined)?.[TITLE] ?? null
        })

    async function followedSite() {
        plainPage = listPage(1, 10)
        await addSiteFrom(chapterPath(10))
        await openChapter(chapterPath(10))
        await checkLater()
        expect(line()).toBeUndefined()
    }

    it("when no list could be read as it was added", async () => {
        await addSiteFrom(chapterPath(10))
        await openChapter(chapterPath(10))
        await checkLater()

        expect(line()).toBe("Updates when you visit")
    })

    it("when the list turns up empty", async () => {
        await followedSite()
        plainPage = EMPTY_PAGE
        await checkLater()

        expect(line()).toBe("Last check found no chapter list")
    })

    it("when the list ends below the chapter that was opened", async () => {
        await followedSite()
        await openChapter(chapterPath(11))
        await checkLater()

        expect(line()).toBe("Chapter list stops short")
    })

    it("when its latest chapter was once set too high", async () => {
        await followedSite()
        await db.manga.update(TITLE, { latestChapterNumber: 500 })
        plainPage = listPage(1, 11)
        await checkLater()

        expect(await latest()).toBe(500)
        expect(line()).toBe("Chapter list stops short")
    })

    it("when the site refuses the check", async () => {
        await followedSite()
        vi.stubGlobal(
            "fetch",
            vi.fn(async (input: string | URL) =>
                Object.defineProperty(new Response("no", { status: 403 }), "url", { value: String(input) })
            )
        )
        await checkLater()

        expect(line()).toBe("Not checked: the site blocks automated checks")
    })

    it("when the title page moved to an address the app may not read", async () => {
        await followedSite()
        vi.stubGlobal(
            "fetch",
            vi.fn(async () =>
                Object.defineProperty(new Response(listPage(1, 11)), "url", {
                    value: "https://elsewhere.example/manga/lantern"
                })
            )
        )
        await checkLater()

        expect(await latest()).toBe(10)
        expect(line()).toMatch(/^Last check failed/)
    })
})

describe("a site that asks every visitor without its cookie for a browser check", () => {
    const asked: { path: string; credentials: RequestCredentials | undefined }[] = []
    const row = () =>
        (store.get("updateStatus") as { needsVerify: { sampleTitle: string; count: number }[] }).needsVerify
    const recheck = async () => {
        now += HOUR
        asked.length = 0
        await checkUpdates([SITE])
    }

    beforeEach(async () => {
        plainPage = listPage(1, 10)
        await addSiteFrom(chapterPath(10))
        await openChapter(chapterPath(10))
        // Every look at the clock is past the gap between two requests to one site.
        vi.spyOn(Date, "now").mockImplementation(() => (now += 2_000))
        const manga = (await db.manga.get(TITLE))!
        const link = (await db.sourceLinks.get(TITLE))!
        const other = { id: `${SITE}:manga:harbor`, sourceMangaId: "harbor", title: "Harbor" }
        const url = `${ORIGIN}/manga/harbor`
        await db.manga.put({ ...manga, ...other, normalizedTitle: "harbor", mangaUrl: url, sourceUrl: url })
        await db.sourceLinks.put({ ...link, mangaId: other.id, sourceMangaId: "harbor", url })
        invalidateAllViews()
        vi.stubGlobal(
            "fetch",
            vi.fn(async (input: string | URL, init?: RequestInit) => {
                const url = String(input)
                asked.push({ path: new URL(url).pathname, credentials: init?.credentials })
                const response =
                    init?.credentials === "include"
                        ? new Response(listPage(1, 11))
                        : new Response("<title>Just a moment...</title>", {
                              status: 403,
                              headers: { "cf-mitigated": "challenge" }
                          })
                return Object.defineProperty(response, "url", { value: url })
            })
        )
        now += HOUR
        await checkUpdates()
    })

    it("refuses the check after a visit too, asked once, and names another title each time", async () => {
        const [before] = row()
        await recheck()

        expect(asked).toHaveLength(1)
        expect(asked[0]!.credentials).toBe("omit")
        expect(row()).toMatchObject([{ count: 2 }])
        expect(row()[0]!.sampleTitle).not.toBe(before!.sampleTitle)
        expect(await latest()).toBe(10)
    })

    it("is read again once the reader ticked the browser session box", async () => {
        expect(await setSiteSession(ORIGIN, true)).toBe(true)
        await recheck()

        expect(asked.every(request => request.credentials === "include")).toBe(true)
        expect(row()).toEqual([])
        expect(await latest()).toBe(11)
    })

    it("is read with the session although a visit just read the same page without it", async () => {
        await setSiteSession(ORIGIN, true)
        vi.spyOn(Date, "now").mockImplementation(() => (now += 1_000))
        vi.stubGlobal(
            "fetch",
            vi.fn(async (input: string | URL, init?: RequestInit) => {
                const body = listPage(1, init?.credentials === "include" ? 11 : 10)
                return Object.defineProperty(new Response(body), "url", { value: String(input) })
            })
        )
        await listChaptersBySource(SITE, "lantern", `${ORIGIN}/manga/lantern`)
        await checkUpdates([SITE])

        expect(await latest()).toBe(11)
    })
})
