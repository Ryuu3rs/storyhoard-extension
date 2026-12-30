import "fake-indexeddb/auto"
import { sourceRegistry } from "@amr/sources"
import { createAdapterFromProfile, parseProfile, type SiteProfile } from "@amr/source-engine"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import type { HandlerContext } from "../../background/handler-types"
import { db, type LibraryManga } from "../../core/db/database"
import { putArchProfile } from "../../core/repositories/sources"
import { _resetProtectedStoreForTests } from "../../core/protected-store"
import { storageReturnsCopies } from "../../test-support/fake-storage"
import { skipPauses } from "../../test-support/skip-pauses"

// An address change nothing recognises waits 1.2 s for the page to settle before anything is offered.
skipPauses(2000)

// An install whose titles arrived by account sync holds only their series addresses. Turning such a site on from
// the fix-it page wrote a recognition-only row with no chapter address in it, so no chapter page of the site was
// ever recognised: the popup offered to add the site again and "Add chapter by URL" refused every chapter.

vi.mock("./seed-profiles", async importOriginal => ({
    ...(await importOriginal<typeof import("./seed-profiles")>()),
    loadSeedProfiles: () => new Map(),
    isCommittedSeedProfile: () => false,
    seedIsBundled: () => false
}))
vi.mock("wxt/browser", () => ({
    get browser() {
        return (globalThis as unknown as { browser: unknown }).browser
    }
}))
const captureTabSignalsMock = vi.fn()
vi.mock("./arch-sources", async importOriginal => ({
    ...(await importOriginal<typeof import("./arch-sources")>()),
    captureTabSignals: (...args: unknown[]) => captureTabSignalsMock(...args)
}))
vi.mock("../updates/chapter-cache", async importOriginal => ({
    ...(await importOriginal<typeof import("../updates/chapter-cache")>()),
    scheduleChapterListRefresh: vi.fn()
}))
vi.mock("../../settings", () => ({
    getSettings: async () => ({ language: "en", autoAdd: true, markReadOnVisit: true })
}))
vi.mock("../updates/notifications", () => ({ notifyNewChapters: vi.fn() }))
vi.mock("./tab-fetch", async importOriginal => ({
    ...(await importOriginal<typeof import("./tab-fetch")>()),
    fetchChapterHtmlViaTab: vi.fn(async () => Promise.reject(new Error("no tab")))
}))
vi.mock("../on-page/panel-injection", () => ({ injectPanelForTab: vi.fn(async () => true) }))

storageReturnsCopies()
const permissions = { contains: vi.fn(), request: vi.fn(), remove: vi.fn(), getAll: vi.fn() }
const tabs = { get: vi.fn(), query: vi.fn() }
vi.stubGlobal("browser", {
    permissions,
    tabs,
    storage: fakeBrowser.storage,
    runtime: { getURL: (p: string) => `chrome-extension://amr-id/${p}`, getManifest: () => ({ host_permissions: [] }) },
    action: {
        setBadgeBackgroundColor: vi.fn().mockResolvedValue(undefined),
        setBadgeText: vi.fn().mockResolvedValue(undefined)
    }
})
vi.stubGlobal(
    "fetch",
    vi.fn(async () => Promise.reject(new Error("offline")))
)

// Imported first: imported after library-site, add-source-handlers bound the unmocked capture.
const { detectSource } = await import("./add-source-handlers")
const { librarySiteProfile, saveLibrarySiteProfile } = await import("./library-site")
const { findSource } = await import("./sources")
const { resyncStoredArchProfiles } = await import("./arch-sources")
const { fixItHandlers } = await import("./fix-it-handlers")
const { readerHandlers } = await import("../on-page/handlers")
const { backgroundWorkSettled, captureChapter } = await import("../on-page/capture")
const { handleTabUpdated } = await import("../on-page/tab-updated")
const { beginUserSourcesInit } = await import("../../background/user-sources-ready")

const A_HOST = "www.reader-a.example"
const B_HOST = "reader-b.example"
const A_ID = "seed-a"
const B_ID = "seed-b"
const LONG_SLUG =
    "i-am-an-overworked-demo-clerk-but-after-being-hugged-by-a-demo-dragon-i-started-streaming-my-pet-life-with-a-tiny-dragon-and-demo-monsters-on-a-demo-farm"

const A_CHAPTER = `https://${A_HOST}/reader/en/3xve-national-demo-farm-chapter-23-eng-li/`
const B_CHAPTER = `https://${B_HOST}/chapter/${LONG_SLUG}/chapter-19.1`

const fromPopup = { sender: { url: "chrome-extension://amr-id/popup.html" } } as unknown as HandlerContext

const base = { normalizedTitle: "x", authors: [], status: "unknown" as const, addedAt: 1 }

// A title as an account pull writes it: the series page is both its source and its series address.
function pulled(id: string, sourceId: string, mangaUrl: string, extra: Partial<LibraryManga> = {}): LibraryManga {
    return {
        ...base,
        id,
        title: id,
        sourceId,
        sourceUrl: mangaUrl,
        mangaUrl,
        updatedAt: 1,
        ...extra
    } as LibraryManga
}

async function siteA(): Promise<void> {
    await db.manga.bulkPut([
        pulled("a1", A_ID, `https://${A_HOST}/manga/solo-demo-tower/`, {
            updatedAt: 5,
            lastReadChapterNumber: 156,
            lastReadChapterUrl: `https://${A_HOST}/reader/en/solo-demo-tower-chapter-156-eng-li/`
        }),
        pulled("a2", A_ID, `https://${A_HOST}/manga/3xve-national-demo-farm/`, { updatedAt: 9 })
    ])
}

async function siteB(): Promise<void> {
    await db.manga.bulkPut([
        pulled("b1", B_ID, `https://${B_HOST}/manga/${LONG_SLUG}`, { updatedAt: 9 }),
        pulled("b2", B_ID, `https://${B_HOST}/manga/other-demo-title`, {
            updatedAt: 4,
            lastReadChapterNumber: 7,
            lastReadChapterUrl: `https://${B_HOST}/chapter/other-demo-title/chapter-7`
        })
    ])
}

// The row the fix-it page wrote for a site whose titles name only series pages: no chapter address at all.
function seriesOnlyRow(id: string, host: string): SiteProfile {
    const parsed = parseProfile({
        profileFormat: 2,
        id,
        name: host.replace(/^www\./, ""),
        engine: "generic",
        origin: `https://${host}`,
        domains: [host],
        languages: ["en"],
        capabilities: ["manga"],
        requestRateLimit: { requests: 3, intervalMs: 1000 },
        origins: [`https://${host}/*`],
        match: { manga: "^/manga/([^/]+)/?$" },
        series: { urlTemplate: "/manga/{slug}", titlePattern: 'property="og:title" content="(?<title>[^"]+)"' }
    })
    if (!parsed.ok) throw new Error(parsed.error)
    return parsed.profile
}

async function turnedOn(id: string, host: string): Promise<void> {
    await putArchProfile(id, seriesOnlyRow(id, host), "seed")
    await resyncStoredArchProfiles()
}

beforeEach(async () => {
    vi.clearAllMocks()
    fakeBrowser.reset()
    await _resetProtectedStoreForTests()
    beginUserSourcesInit(async () => undefined)
    sourceRegistry.unregister(A_ID)
    sourceRegistry.unregister(B_ID)
    await Promise.all([
        db.archProfiles.clear(),
        db.manga.clear(),
        db.chapters.clear(),
        db.progress.clear(),
        db.historyEvents.clear(),
        db.sourceLinks.clear()
    ])
    await resyncStoredArchProfiles()
    permissions.contains.mockResolvedValue(true)
    permissions.getAll.mockResolvedValue({ origins: [] })
    permissions.request.mockResolvedValue(true)
    captureTabSignalsMock.mockResolvedValue(undefined)
})

describe("the profile the fix-it page derives for a site whose titles were pulled by sync", () => {
    it("recognises a flat chapter address with a prefix before the title and a language suffix", async () => {
        await siteA()
        const profile = (await librarySiteProfile(A_ID))!
        const adapter = createAdapterFromProfile(profile)
        expect(adapter.match(new URL(A_CHAPTER))).toBe("chapter")
        expect(adapter.parseMangaUrl?.(new URL(A_CHAPTER))?.sourceMangaId).toBe("3xve-national-demo-farm")
        expect(adapter.match(new URL(`https://${A_HOST}/manga/solo-demo-tower/`))).toBe("manga")
    })

    it("recognises a decimal chapter under a very long title", async () => {
        await siteB()
        const profile = (await librarySiteProfile(B_ID))!
        const adapter = createAdapterFromProfile(profile)
        expect(adapter.match(new URL(B_CHAPTER))).toBe("chapter")
        expect(adapter.parseMangaUrl?.(new URL(B_CHAPTER))).toEqual({
            sourceMangaId: LONG_SLUG,
            mangaUrl: `https://${B_HOST}/manga/${LONG_SLUG}`
        })
    })
})

describe("a site turned on before its chapter addresses were known", () => {
    it("tracks a decimal chapter pasted into Add chapter by URL under the existing source", async () => {
        await siteB()
        await turnedOn(B_ID, B_HOST)

        const result = (await readerHandlers["chapter:track"]!(
            { type: "chapter:track", url: B_CHAPTER },
            fromPopup
        )) as {
            supported: boolean
            tracked?: boolean
            mangaId?: string
        }

        expect(result).toMatchObject({ supported: true, tracked: true })
        expect((await db.manga.get(result.mangaId!))?.sourceId).toBe(B_ID)
        expect(findSource(new URL(B_CHAPTER))?.manifest.id).toBe(B_ID)
    })

    it("tracks a flat chapter address with a prefix and a suffix", async () => {
        await siteA()
        await turnedOn(A_ID, A_HOST)

        const result = await readerHandlers["chapter:track"]!({ type: "chapter:track", url: A_CHAPTER }, fromPopup)

        expect(result).toMatchObject({ supported: true, tracked: true })
        expect(findSource(new URL(A_CHAPTER))?.match(new URL(A_CHAPTER))).toBe("chapter")
    })

    it("shows the popup the site as already known, never as a site to add", async () => {
        await siteA()
        await turnedOn(A_ID, A_HOST)
        tabs.get.mockResolvedValue({ id: 7, url: A_CHAPTER })
        tabs.query.mockResolvedValue([{ id: 7, url: A_CHAPTER }])
        // The site's chapter page links its series page and home, and lists its chapters in a dropdown, so its
        // links back no chapter list.
        captureTabSignalsMock.mockResolvedValue({
            url: A_CHAPTER,
            links: [
                { href: "/manga/3xve-national-demo-farm/", text: "National Demo Farm" },
                { href: "/", text: "Home" }
            ],
            images: [],
            largeImages: 5,
            readerContainer: true
        })

        const detected = await detectSource({ url: A_CHAPTER, tabId: 7 })
        const page = await readerHandlers["page:current"]!({ type: "page:current" }, fromPopup)

        expect(detected).toMatchObject({ status: "known" })
        expect(page).toMatchObject({ supported: true, pageType: "chapter" })
    })

    it("learns the chapter address from a visit, so the page is tracked on its own", async () => {
        await siteB()
        await turnedOn(B_ID, B_HOST)

        await handleTabUpdated(7, { url: B_CHAPTER }, { url: B_CHAPTER })

        expect(findSource(new URL(B_CHAPTER))?.match(new URL(B_CHAPTER))).toBe("chapter")
        const stored = (await db.archProfiles.get(B_ID))!
        expect(stored.origin).toBe("seed")
        expect((stored.profile as SiteProfile).domains).toEqual([B_HOST])
    })

    it("learns nothing from the site's series page", async () => {
        await siteB()
        await turnedOn(B_ID, B_HOST)
        const before = (await db.archProfiles.get(B_ID))!.profile

        await readerHandlers["chapter:track"]!(
            { type: "chapter:track", url: `https://${B_HOST}/manga/${LONG_SLUG}` },
            fromPopup
        )

        expect((await db.archProfiles.get(B_ID))!.profile).toEqual(before)
    })

    it("says a series page is a series page, and leaves other refusals unlabelled", async () => {
        await siteB()
        await turnedOn(B_ID, B_HOST)

        const series = await readerHandlers["chapter:track"]!(
            { type: "chapter:track", url: `https://${B_HOST}/manga/${LONG_SLUG}` },
            fromPopup
        )
        const other = await readerHandlers["chapter:track"]!(
            { type: "chapter:track", url: `https://${B_HOST}/search?q=demo` },
            fromPopup
        )

        expect(series).toEqual({ supported: false, seriesPage: true })
        expect(other).toEqual({ supported: false })
    })
})

describe("turning a site on from its titles' read chapters", () => {
    it.each(["/chapter/other-demo-title/chapter-7/2", "/chapter/other-demo-title/chapter-7/comments"])(
        "learns no chapter address from a read address that goes on past the chapter (%s)",
        async path => {
            await db.manga.put(
                pulled("d1", B_ID, `https://${B_HOST}/manga/other-demo-title`, {
                    lastReadChapterNumber: 7,
                    lastReadChapterUrl: `https://${B_HOST}${path}`
                })
            )
            const profile = (await librarySiteProfile(B_ID))!
            expect(profile.match.chapter).toBeUndefined()
            expect(createAdapterFromProfile(profile).match(new URL(`https://${B_HOST}/manga/demo`))).toBe("manga")
        }
    )

    it("prefers the read chapter of a title that is on its own series", async () => {
        await db.manga.bulkPut([
            pulled("e1", B_ID, `https://${B_HOST}/manga/demo-one`, {
                updatedAt: 9,
                lastReadChapterNumber: 3,
                lastReadChapterUrl: `https://${B_HOST}/read/someone-else/ep-3`
            }),
            pulled("e2", B_ID, `https://${B_HOST}/manga/demo-two`, {
                updatedAt: 4,
                lastReadChapterNumber: 5,
                lastReadChapterUrl: `https://${B_HOST}/chapter/demo-two/chapter-5`
            })
        ])
        const adapter = createAdapterFromProfile((await librarySiteProfile(B_ID))!)
        expect(adapter.match(new URL(`https://${B_HOST}/chapter/demo-one/chapter-9`))).toBe("chapter")
        expect(adapter.match(new URL(`https://${B_HOST}/read/demo-one/ep-9`))).not.toBe("chapter")
    })

    it("stores the chapter address as learned, so a later chapter page it misses replaces it", async () => {
        await siteB()
        await saveLibrarySiteProfile((await librarySiteProfile(B_ID))!)
        await resyncStoredArchProfiles()
        expect((await db.archProfiles.get(B_ID))!.learnedChapter).toBe(true)

        const moved = `https://${B_HOST}/manga/other-demo-title/ep-9`
        await handleTabUpdated(7, { url: moved }, { url: moved })

        const next = new URL(`https://${B_HOST}/manga/${LONG_SLUG}/ep-10`)
        expect(findSource(next)?.match(next)).toBe("chapter")
    })
})

// The site puts a short code in front of some series ("7kqz-") and changes it on its own, on series and
// chapter pages alike, so a title pulled before the code appeared has none on its series address.
describe("a site that puts a short code in front of some series", () => {
    const coded = (slug: string, n: number) => `https://${A_HOST}/reader/en/${slug}-chapter-${n}-eng-li/`

    async function siteACoded(): Promise<void> {
        await db.manga.bulkPut([
            pulled("a1", A_ID, `https://${A_HOST}/manga/solo-demo-tower/`, { updatedAt: 5 }),
            pulled("a3", A_ID, `https://${A_HOST}/manga/quiet-demo-garden/`, { updatedAt: 3 }),
            pulled("a4", A_ID, `https://${A_HOST}/manga/demo-hero-life/`, { updatedAt: 2 })
        ])
        await turnedOn(A_ID, A_HOST)
    }

    const track = async (url: string) =>
        (await readerHandlers["chapter:track"]!({ type: "chapter:track", url }, fromPopup)) as {
            supported: boolean
            tracked?: boolean
            mangaId?: string
        }

    it("files a coded chapter of a known title as its own title and leaves the known one untouched", async () => {
        await siteACoded()
        await handleTabUpdated(7, { url: coded("solo-demo-tower", 157) }, { url: coded("solo-demo-tower", 157) })

        const result = await track(coded("7kqz-quiet-demo-garden", 12))

        expect(result).toMatchObject({ supported: true, tracked: true })
        expect(result.mangaId).not.toBe("a3")
        expect((await db.manga.get("a3"))!.mangaUrl).toBe(`https://${A_HOST}/manga/quiet-demo-garden/`)
        expect(await db.manga.count()).toBe(4)
    })

    it("learns from a coded chapter of a known title as the very first page", async () => {
        await siteACoded()

        const result = await track(coded("7kqz-quiet-demo-garden", 12))

        expect(result).toMatchObject({ supported: true, tracked: true })
        expect(result.mangaId).not.toBe("a3")
        expect((await db.manga.get("a3"))!.mangaUrl).toBe(`https://${A_HOST}/manga/quiet-demo-garden/`)
    })

    it("never files a coded chapter under a title whose slug only starts the same", async () => {
        await siteACoded()
        await handleTabUpdated(7, { url: coded("solo-demo-tower", 157) }, { url: coded("solo-demo-tower", 157) })

        const longer = await track(coded("7kqz-quiet-demo-gardens", 1))
        const ordinal = await track(coded("21st-demo-hero-life", 1))

        expect(longer.mangaId).not.toBe("a3")
        expect(ordinal.mangaId).not.toBe("a4")
    })

    it("learns nothing from a visit to a coded chapter whose rest names no title in the library", async () => {
        await siteACoded()
        const before = (await db.archProfiles.get(A_ID))!.profile
        const url = coded("7kqz-unknown-demo-title", 1)

        await handleTabUpdated(7, { url }, { url })

        expect((await db.archProfiles.get(A_ID))!.profile).toEqual(before)
    })

    it("adds a coded chapter of an unknown title that the reader asks for", async () => {
        await siteACoded()

        expect(await track(coded("7kqz-unknown-demo-title", 1))).toMatchObject({ supported: true, tracked: true })
        expect(await db.manga.count()).toBe(5)
    })
})

describe("a title read on a site before the site was turned on from the Library", () => {
    const series = (slug: string) => `https://${B_HOST}/manga/${slug}`
    const visit = async (url: string) => {
        await captureChapter(url)
        await backgroundWorkSettled()
    }

    it.each([
        ["its series address alone", series("demo-title")],
        ["a chapter", `${series("demo-title")}/chapter-5`]
    ])("goes on as one title when the library knew the site from %s", async (_known, sourceUrl) => {
        await db.manga.put(pulled("b1", B_ID, series("demo-title"), { sourceUrl }))
        const url = `${series("other-tale")}/chapter-1`
        await readerHandlers["work:track-detected"]!({ type: "work:track-detected", url }, {
            sender: { url, tab: { id: 7, url } }
        } as unknown as HandlerContext)
        expect(await db.manga.get(`detected:${B_HOST}:manga:other-tale`)).toBeDefined()

        expect(
            await fixItHandlers["fixit:enable-site"]!({ type: "fixit:enable-site", sourceId: B_ID }, fromPopup)
        ).toEqual({ enabled: true })
        await handleTabUpdated(
            7,
            { url: `${series("demo-title")}/chapter-7` },
            { url: `${series("demo-title")}/chapter-7` }
        )
        await visit(`${series("demo-title")}/chapter-7`)
        await visit(`${series("other-tale")}/chapter-2`)

        const titles = await db.manga.orderBy("id").toArray()
        expect(titles.map(row => [row.id, row.lastReadChapterNumber])).toEqual([
            ["b1", 7],
            [`${B_ID}:manga:other-tale`, 2]
        ])
        const rows = await db.chapters.where("mangaId").equals(`${B_ID}:manga:other-tale`).toArray()
        expect(rows.map(row => row.sortKey).sort()).toEqual([1, 2])
    })
})

describe("a site already turned on with a chapter address", () => {
    it("is written with that address once and keeps it", async () => {
        await siteB()
        const derived = (await librarySiteProfile(B_ID))!
        await saveLibrarySiteProfile(derived)
        await resyncStoredArchProfiles()

        expect(findSource(new URL(B_CHAPTER))?.match(new URL(B_CHAPTER))).toBe("chapter")
    })
})

// A site that writes the chapter's first page on every chapter address, in a segment of its own.
describe("a site whose chapter addresses end in their first page", () => {
    const FORMS = [
        ["/manga/demo-title", (n: number) => `/manga/demo-title/c00${n}/1.html`],
        ["/manga/demo-title", (n: number) => `/manga/demo-title/chapter-${n}/page-1`],
        ["/manga/demo-title", (n: number) => `/manga/demo-title/chapter-${n}/p1`],
        ["/manga/demo-title", (n: number) => `/manga/demo-title/chapter-${n}/1`],
        ["/demo-title", (n: number) => `/demo-title/chapter-${n}/page-1`],
        ["/demo-title", (n: number) => `/demo-title/chapter-${n}/1`]
    ] as const
    const at = (path: string) => `https://${B_HOST}${path}`
    const kindOf = (path: string) => findSource(new URL(at(path)))?.match(new URL(at(path)))
    const read = (path: string) => captureChapter(at(path))

    it.each(FORMS)("is turned on from a read chapter and keeps tracking (series %s)", async (series, chapter) => {
        await db.manga.put(
            pulled("f1", B_ID, at(series), {
                sourceUrl: at(chapter(5)),
                lastReadChapterNumber: 5,
                lastReadChapterUrl: at(chapter(5))
            })
        )
        await saveLibrarySiteProfile((await librarySiteProfile(B_ID))!)
        await resyncStoredArchProfiles()

        expect(await read(chapter(6))).toMatchObject({ added: true })

        expect((await db.manga.get("f1"))?.lastReadChapterNumber).toBe(6)
        expect((await db.chapters.where("mangaId").equals("f1").toArray()).map(row => row.sortKey)).toEqual([6])
    })

    it.each(FORMS.slice(0, 4))(
        "learns the address on the next read when it was turned on without one (series %s)",
        async (series, chapter) => {
            await db.manga.put(pulled("f1", B_ID, at(series)))
            await turnedOn(B_ID, B_HOST)
            expect(kindOf(chapter(6))).not.toBe("chapter")

            await handleTabUpdated(7, { url: at(chapter(6)) }, { url: at(chapter(6)) })

            expect(kindOf(chapter(6))).toBe("chapter")
            expect(await read(chapter(7))).toMatchObject({ added: true })
            expect((await db.manga.get("f1"))?.lastReadChapterNumber).toBe(7)
        }
    )

    it.each([
        "/manga/demo-title/c006/2.html",
        "/manga/demo-title/chapter-6/page-2",
        "/manga/demo-title/chapter-6/page-11",
        "/manga/demo-title/chapter-6/2",
        "/manga/demo-title/chapter-6/raw/1",
        "/manga/demo-title/chapter-6/comments/1.html",
        "/manga/demo-title/12/1",
        "/manga/demo-title/c012/1"
    ])("learns nothing from %s", async path => {
        await db.manga.bulkPut([
            pulled("f1", B_ID, at("/manga/demo-title")),
            pulled("f2", B_ID, at("/manga/12")),
            pulled("f3", B_ID, at("/manga/c012"))
        ])
        await turnedOn(B_ID, B_HOST)
        const before = (await db.archProfiles.get(B_ID))!.profile

        await handleTabUpdated(7, { url: at(path) }, { url: at(path) })

        expect((await db.archProfiles.get(B_ID))!.profile).toEqual(before)
    })

    it.each(["/manga/demo-title/12/1", "/manga/demo-title/c012/1", "/manga/demo-title/chapter-6/page-2"])(
        "is recognised by its series pages alone when a title was last read at %s",
        async path => {
            await db.manga.put(pulled("f1", B_ID, at("/manga/demo-title"), { lastReadChapterUrl: at(path) }))
            const profile = (await librarySiteProfile(B_ID))!
            expect(profile.match).toEqual({ manga: "^/manga/([^/]+)/?$" })
        }
    )

    it("records a chapter for a visit to any of its pages, and nothing for a page of a bare chapter number", async () => {
        await db.manga.bulkPut([
            pulled("f1", B_ID, at("/manga/demo-title"), { sourceUrl: at("/manga/demo-title/chapter-3/1") }),
            pulled("f2", B_ID, at("/manga/4"))
        ])
        await saveLibrarySiteProfile((await librarySiteProfile(B_ID))!)
        await resyncStoredArchProfiles()

        expect(await read("/manga/demo-title/chapter-4/1")).toMatchObject({ added: true })
        expect(await read("/manga/demo-title/chapter-5/2")).toMatchObject({ added: true })
        for (const path of ["/manga/demo-title/4/1", "/manga/86/4/1"]) {
            await handleTabUpdated(7, { url: at(path) }, { url: at(path) })
            await read(path)
        }

        expect((await db.manga.toArray()).map(row => [row.id, row.lastReadChapterNumber])).toEqual([
            ["f1", 5],
            ["f2", undefined]
        ])
        expect((await db.chapters.toArray()).map(row => [row.mangaId, row.sortKey, row.url])).toEqual([
            ["f1", 4, at("/manga/demo-title/chapter-4/1")],
            ["f1", 5, at("/manga/demo-title/chapter-5/1")]
        ])
    })

    const NUMBERED_SERIES = ["/comic/view", "/manga/detail", "/comics/action", "/webtoon/en-us", "/comic/111"]

    it.each(NUMBERED_SERIES)("is turned on and tracks when its series are numbers under %s", async folder => {
        await db.manga.put(
            pulled("f1", B_ID, at(`${folder}/1234`), {
                sourceUrl: at(`${folder}/1234/5`),
                lastReadChapterNumber: 5,
                lastReadChapterUrl: at(`${folder}/1234/5`)
            })
        )
        await saveLibrarySiteProfile((await librarySiteProfile(B_ID))!)
        await resyncStoredArchProfiles()

        expect(await read(`${folder}/1234/6`)).toMatchObject({ added: true })
        expect((await db.manga.toArray()).map(row => [row.id, row.lastReadChapterNumber])).toEqual([["f1", 6]])
    })

    it.each(NUMBERED_SERIES)("learns from the next chapter when its series are numbers under %s", async folder => {
        await db.manga.put(pulled("f1", B_ID, at(`${folder}/1234`)))
        await saveLibrarySiteProfile((await librarySiteProfile(B_ID))!)
        await resyncStoredArchProfiles()
        expect(kindOf(`${folder}/1234/6`)).not.toBe("chapter")
        await handleTabUpdated(7, { url: at(`${folder}/1234/5`) }, { url: at(`${folder}/1234/5`) })
        expect(kindOf(`${folder}/1234/6`)).toBe("chapter")
        expect(kindOf(`${folder}/1234/6/2`)).not.toBe("chapter")
    })

    const OTHER_FOLDER = [
        ["/comic/1234", "/comic/view/1234"],
        ["/title/1234", "/read/online/1234"],
        ["/manga/detail/1234", "/manga/read-online/1234"],
        ["/series/1234", "/comics/action/1234"],
        ["/comic/1234", "/comic/xyz/1234"],
        ["/title/xo", "/read/xo"],
        ["/manga/xo", "/en/manga/xo"],
        ["/title/it", "/read/it"]
    ] as const

    it.each(OTHER_FOLDER)("is turned on and tracks with series at %s and chapters under %s", async (series, folder) => {
        await db.manga.put(
            pulled("f1", B_ID, at(series), {
                sourceUrl: at(`${folder}/5`),
                lastReadChapterNumber: 5,
                lastReadChapterUrl: at(`${folder}/5`)
            })
        )
        await saveLibrarySiteProfile((await librarySiteProfile(B_ID))!)
        await resyncStoredArchProfiles()
        expect(await read(`${folder}/6`)).toMatchObject({ added: true })
        expect((await db.manga.toArray()).map(row => [row.id, row.lastReadChapterNumber])).toEqual([["f1", 6]])
    })

    it.each(OTHER_FOLDER)(
        "learns from the next chapter with series at %s and chapters under %s",
        async (series, folder) => {
            await db.manga.put(pulled("f1", B_ID, at(series)))
            await saveLibrarySiteProfile((await librarySiteProfile(B_ID))!)
            await resyncStoredArchProfiles()
            await handleTabUpdated(7, { url: at(`${folder}/5`) }, { url: at(`${folder}/5`) })
            expect(kindOf(`${folder}/6`)).toBe("chapter")
            expect(kindOf(`${folder}/6/2`)).not.toBe("chapter")
        }
    )

    it("is turned on from a read chapter of a title with no series address", async () => {
        const { mangaUrl: _none, ...row } = pulled("f1", B_ID, "", {
            sourceUrl: at("/comic/view/1234/5"),
            lastReadChapterUrl: at("/comic/view/1234/5")
        })
        await db.manga.put(row)
        await saveLibrarySiteProfile((await librarySiteProfile(B_ID))!)
        await resyncStoredArchProfiles()
        expect(kindOf("/comic/view/1234/6")).toBe("chapter")
    })

    it("never files a page of one title's chapter under a title that is that number", async () => {
        await db.manga.put(pulled("f1", B_ID, at("/manga/12"), { lastReadChapterNumber: 3 }))
        await saveLibrarySiteProfile((await librarySiteProfile(B_ID))!)
        await resyncStoredArchProfiles()
        await handleTabUpdated(7, { url: at("/manga/demo-title/12/1") }, { url: at("/manga/demo-title/12/1") })
        await read("/manga/demo-title/12/1")
        expect(kindOf("/manga/demo-title/12/1")).not.toBe("chapter")
        expect((await db.manga.get("f1"))?.lastReadChapterNumber).toBe(3)
        expect(await db.chapters.where("mangaId").equals("f1").count()).toBe(0)
    })

    it.each([
        "/manga/chapter/475",
        "/manga/chapter/475/1",
        "/comic/chapter/475/page-1",
        "/read/chapter/475/1.html",
        "/manga/episode/475/1",
        "/en/chapter/475/1",
        "/manga/en/chapter/475/1",
        "/da/chapter/475/1",
        "/manga/hi/chapter/475/1"
    ])("never makes a title of the site's own directory, where %s names only a chapter", async path => {
        await db.manga.bulkPut([
            pulled("f1", B_ID, at("/manga/demo-title"), { lastReadChapterNumber: 5, lastReadChapterUrl: at(path) }),
            pulled("f2", B_ID, at("/manga/other-title"), { lastReadChapterNumber: 9 })
        ])
        await saveLibrarySiteProfile((await librarySiteProfile(B_ID))!)
        await resyncStoredArchProfiles()
        const next = path.replace("475", "881")
        await handleTabUpdated(7, { url: at(next) }, { url: at(next) })
        await read(next)
        expect((await db.manga.toArray()).map(row => [row.id, row.lastReadChapterNumber])).toEqual([
            ["f1", 5],
            ["f2", 9]
        ])
        expect(await db.chapters.count()).toBe(0)
    })

    const withoutAddress = async (name: string, own: string) => {
        const { mangaUrl: _none, ...row } = pulled("f1", B_ID, "", {
            title: name,
            normalizedTitle: name.toLowerCase(),
            sourceUrl: at(own),
            lastReadChapterNumber: 5,
            lastReadChapterUrl: at(own)
        })
        await db.manga.put(row)
        const profile = await librarySiteProfile(B_ID)
        if (profile) await saveLibrarySiteProfile(profile)
        await resyncStoredArchProfiles()
    }

    it.each([
        ["XO", "/manga/xo/chapter-"],
        ["It", "/manga/it/chapter-"],
        ["Id", "/read/id/"],
        ["Br", "/en/manga/br/chapter-"]
    ])("is turned on from a title %s with no series address, read at %s", async (name, chapter) => {
        await withoutAddress(name, `${chapter}5`)
        expect(kindOf(`${chapter}6`)).toBe("chapter")
    })

    it.each([
        ["Demo Title", "/en/chapter/"],
        ["Demo Title", "/manga/it/chapter/"],
        ["1984", "/manga/demo-title/1984/"]
    ])("records nothing for a title %s with no series address, read at %s", async (name, chapter) => {
        await withoutAddress(name, `${chapter}1`)
        const next = chapter.endsWith("1984/") ? `${chapter}1` : `${chapter}881`
        await handleTabUpdated(7, { url: at(next) }, { url: at(next) })
        await read(next)
        expect((await db.manga.toArray()).map(row => [row.id, row.lastReadChapterNumber])).toEqual([["f1", 5]])
        expect(await db.chapters.count()).toBe(0)
    })

    it("does not take a stored chapter address for a series", async () => {
        await db.manga.put(
            pulled("f1", B_ID, at("/manga/demo-title"), {
                sourceUrl: at("/manga/demo-title/12"),
                lastReadChapterUrl: at("/manga/demo-title/12/1")
            })
        )
        await db.manga.put(pulled("f2", B_ID, at("/manga/other-title"), { sourceUrl: at("/manga/other-title/7/1") }))
        await saveLibrarySiteProfile((await librarySiteProfile(B_ID))!)
        await resyncStoredArchProfiles()
        expect(kindOf("/manga/demo-title/13")).toBe("chapter")
        expect(kindOf("/manga/demo-title/13/1")).not.toBe("chapter")
    })

    it("still reads a series whose name is a number", async () => {
        await db.manga.put(pulled("f1", B_ID, at("/manga/86"), { sourceUrl: at("/manga/86/12") }))
        await saveLibrarySiteProfile((await librarySiteProfile(B_ID))!)
        await resyncStoredArchProfiles()
        expect(await read("/manga/86/13")).toMatchObject({ added: true })
        expect((await db.manga.get("f1"))?.lastReadChapterNumber).toBe(13)
    })
})
