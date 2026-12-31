import "fake-indexeddb/auto"
import { sourceRegistry } from "@amr/sources"
import { parseProfile, type SiteProfile } from "@amr/source-engine"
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

// A recognition-only site with no chapter address learns one from a visited page. An address alone proves
// nothing: a paged title list, a comments page or a second page of a chapter must never become the site's
// chapter address, file a title, or keep a real chapter from being recognised later.

vi.mock("./seed-profiles", async importOriginal => ({
    ...(await importOriginal<typeof import("./seed-profiles")>()),
    loadSeedProfiles: () => new Map(),
    isCommittedSeedProfile: () => false,
    seedIsBundled: () => false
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
const scripting = { executeScript: vi.fn() }
vi.stubGlobal("browser", {
    permissions,
    tabs,
    scripting,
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
const { findSource } = await import("./sources")
const { resyncStoredArchProfiles } = await import("./arch-sources")
const { readerHandlers } = await import("../on-page/handlers")
const { handleTabUpdated, joinOpenTabs } = await import("../on-page/tab-updated")
const { beginUserSourcesInit } = await import("../../background/user-sources-ready")

const C_HOST = "reader-c.example"
const C_ID = "seed-c"
const fromPopup = { sender: { url: "chrome-extension://amr-id/popup.html" } } as unknown as HandlerContext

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

async function turnedOn(): Promise<void> {
    await db.manga.put({
        normalizedTitle: "x",
        authors: [],
        status: "unknown",
        addedAt: 1,
        id: "c1",
        title: "c1",
        sourceId: C_ID,
        sourceUrl: `https://${C_HOST}/manga/demo-title`,
        mangaUrl: `https://${C_HOST}/manga/demo-title`,
        updatedAt: 1
    } as LibraryManga)
    await putArchProfile(C_ID, seriesOnlyRow(C_ID, C_HOST), "seed")
    await resyncStoredArchProfiles()
}

const visit = (url: string) => handleTabUpdated(7, { url }, { url })
const pageType = (url: string) => findSource(new URL(url))?.match(new URL(url))
const REAL_CHAPTER = `https://${C_HOST}/manga/demo-title/chapter-5`

beforeEach(async () => {
    vi.clearAllMocks()
    fakeBrowser.reset()
    await _resetProtectedStoreForTests()
    beginUserSourcesInit(async () => undefined)
    sourceRegistry.unregister(C_ID)
    await Promise.all([db.archProfiles.clear(), db.manga.clear(), db.chapters.clear(), db.progress.clear()])
    await resyncStoredArchProfiles()
    permissions.contains.mockResolvedValue(true)
    permissions.getAll.mockResolvedValue({ origins: [] })
    permissions.request.mockResolvedValue(true)
    captureTabSignalsMock.mockResolvedValue(undefined)
    scripting.executeScript.mockResolvedValue([])
})

describe("learning a site's chapter address from a page that is not a chapter", () => {
    it("a visit to the site's title-list pagination does not become its chapter address", async () => {
        await turnedOn()
        await visit(`https://${C_HOST}/manga/page/2/`)
        expect(pageType(`https://${C_HOST}/manga/page/3/`)).not.toBe("chapter")
    })

    it("after browsing the title list first, the site's real chapter pages are still recognised", async () => {
        await turnedOn()
        await visit(`https://${C_HOST}/manga/page/2/`)
        await visit(REAL_CHAPTER)
        expect(pageType(REAL_CHAPTER)).toBe("chapter")
        const tracked = await readerHandlers["chapter:track"]!({ type: "chapter:track", url: REAL_CHAPTER }, fromPopup)
        expect(tracked).toMatchObject({ supported: true })
    })

    it("a chapter's comments page does not pin the chapter address to comment pages", async () => {
        await turnedOn()
        await visit(`https://${C_HOST}/manga/demo-title/chapter-4/comments`)
        await visit(REAL_CHAPTER)
        expect(pageType(REAL_CHAPTER)).toBe("chapter")
    })

    it("a title's own paged chapter list does not pin the chapter address to one title", async () => {
        await turnedOn()
        await visit(`https://${C_HOST}/manga/demo-title/page/2`)
        expect(pageType(`https://${C_HOST}/manga/demo-title/page/3`)).not.toBe("chapter")
        await visit(REAL_CHAPTER)
        expect(pageType(`https://${C_HOST}/manga/other-title/chapter-1`)).toBe("chapter")
    })

    it("a deeper page of a chapter teaches nothing", async () => {
        await turnedOn()
        const before = (await db.archProfiles.get(C_ID))!.profile
        await visit(`https://${C_HOST}/manga/demo-title/chapter-4/2`)
        expect((await db.archProfiles.get(C_ID))!.profile).toEqual(before)
    })

    it("a chapter address naming no title in the library teaches nothing", async () => {
        await turnedOn()
        const before = (await db.archProfiles.get(C_ID))!.profile
        await visit(`https://${C_HOST}/manga/unknown-title/chapter-5`)
        expect((await db.archProfiles.get(C_ID))!.profile).toEqual(before)
    })
})

describe("replacing a learned chapter address", () => {
    it("a chapter page of a known title that the learned address misses replaces it", async () => {
        await turnedOn()
        await visit(`https://${C_HOST}/manga/demo-title/episode-3`)
        expect(pageType(REAL_CHAPTER)).not.toBe("chapter")
        await visit(REAL_CHAPTER)
        expect(pageType(REAL_CHAPTER)).toBe("chapter")
        expect(pageType(`https://${C_HOST}/manga/other-title/chapter-1`)).toBe("chapter")
        expect((await db.archProfiles.get(C_ID))!.learnedChapter).toBe(true)
    })

    it("a chapter address the site was saved with stays beside a newly learned one", async () => {
        await db.manga.put({
            normalizedTitle: "x",
            authors: [],
            status: "unknown",
            addedAt: 1,
            id: "c1",
            title: "c1",
            sourceId: C_ID,
            sourceUrl: `https://${C_HOST}/manga/demo-title`,
            mangaUrl: `https://${C_HOST}/manga/demo-title`,
            updatedAt: 1
        } as LibraryManga)
        const saved = parseProfile({
            ...seriesOnlyRow(C_ID, C_HOST),
            match: { manga: "^/manga/([^/]+)/?$", chapter: "^/manga/([^/]+)/episode-([0-9]+)/?$" }
        })
        if (!saved.ok) throw new Error(saved.error)
        await putArchProfile(C_ID, saved.profile, "seed")
        await resyncStoredArchProfiles()
        await visit(REAL_CHAPTER)
        const stored = (await db.archProfiles.get(C_ID))!
        expect(stored.learnedChapters).toHaveLength(2)
        expect((stored.learnedChapters as string[])[0]).toBe(saved.profile.match.chapter)
    })
})

describe("filing while learning", () => {
    it("browsing the site's title list never files a title in the library", async () => {
        await turnedOn()
        await visit(`https://${C_HOST}/manga/page/2/`)
        await visit(`https://${C_HOST}/manga/page/3/`)
        await new Promise(resolve => setTimeout(resolve, 500))
        const rows = await db.manga.toArray()
        expect(rows.map(row => row.mangaUrl)).toEqual([`https://${C_HOST}/manga/demo-title`])
    })
})

describe("learning on a switched-off site", () => {
    it("a site whose access was taken back learns nothing from a visit", async () => {
        await turnedOn()
        permissions.contains.mockResolvedValue(false)
        const before = (await db.archProfiles.get(C_ID))!.profile
        await visit(REAL_CHAPTER)
        expect((await db.archProfiles.get(C_ID))!.profile).toEqual(before)
    })
})

describe("learning from a real chapter", () => {
    it("the real chapter alone is learned and recognised", async () => {
        await turnedOn()
        await visit(REAL_CHAPTER)
        expect(pageType(REAL_CHAPTER)).toBe("chapter")
        expect(pageType(`https://${C_HOST}/manga/other-title/chapter-1`)).toBe("chapter")
    })
})

describe("what learning never changes", () => {
    it("a user-made row never learns", async () => {
        await putArchProfile(C_ID, seriesOnlyRow(C_ID, C_HOST), "user")
        await resyncStoredArchProfiles()
        const before = (await db.archProfiles.get(C_ID))!.profile
        await visit(REAL_CHAPTER)
        expect((await db.archProfiles.get(C_ID))!.profile).toEqual(before)
    })

    it("a subdomain, lookalike or other host never teaches the row", async () => {
        await turnedOn()
        const before = (await db.archProfiles.get(C_ID))!.profile
        await visit(`https://cdn.${C_HOST}/manga/demo-title/chapter-5`)
        await visit(`https://${C_HOST}.evil.example/manga/demo-title/chapter-5`)
        await visit(`https://reader-c-example.test/manga/demo-title/chapter-5`)
        expect((await db.archProfiles.get(C_ID))!.profile).toEqual(before)
    })

    it("learning never widens domains or origins", async () => {
        await turnedOn()
        const before = (await db.archProfiles.get(C_ID))!.profile as SiteProfile
        await visit(REAL_CHAPTER)
        const after = (await db.archProfiles.get(C_ID))!.profile as SiteProfile
        expect(after.domains).toEqual(before.domains)
        expect(after.origins).toEqual(before.origins)
        expect(after.match.manga).toEqual(before.match.manga)
    })
})

describe("the first chapter of a title that is not in the library", () => {
    const NEW = `https://${C_HOST}/chapter/new-tale/chapter-18.2`
    const NUMBERED = `https://${C_HOST}/chapter/demo-title_142/chapter-5`
    const profileOf = async () => (await db.archProfiles.get(C_ID))!.profile
    const paste = (url: string) => readerHandlers["chapter:track"]!({ type: "chapter:track", url }, fromPopup)
    const complete = (url: string) => handleTabUpdated(7, { status: "complete" }, { url })
    const pageIs = (result: object) => scripting.executeScript.mockResolvedValue([{ result }])
    beforeEach(() => tabs.get.mockResolvedValue({ id: 7, incognito: false }))

    const showsReader = (url: string, ...links: string[]) =>
        pageIs({
            url,
            docTitle: "New Tale Chapter 18.2",
            images: ["/p/1.jpg", "/p/2.jpg", "/p/3.jpg"],
            largeImages: 3,
            links: links.map(href => ({ href, text: "New Tale" }))
        })

    it.each([NEW, `https://${C_HOST}/chapter/new-tale/chapter-18`])(
        "is added when its link is pasted: %s",
        async url => {
            await turnedOn()
            expect(await paste(url)).toMatchObject({ supported: true, tracked: true, created: true })
            expect((await db.manga.toArray()).map(row => row.mangaUrl)).toContain(`https://${C_HOST}/manga/new-tale`)
        }
    )

    it("is added where the site numbers its chapter links and no visit could teach them", async () => {
        await turnedOn()
        await visit(NUMBERED)
        expect(pageType(NEW)).not.toBe("chapter")
        expect(await paste(NEW)).toMatchObject({ supported: true, tracked: true })
    })

    it("is learned from its open page when that links to its series page", async () => {
        await turnedOn()
        showsReader(NEW, "/manga/other-tale", "/manga/new-tale")
        await complete(NEW)
        expect(pageType(NEW)).toBe("chapter")
    })

    it.each([
        ["links only to other series", NEW, ["/manga/other-tale"]],
        ["links to its series on another site", NEW, ["https://reader-z.example/manga/new-tale"]],
        ["has left for another address", `https://${C_HOST}/chapter/new-tale/chapter-19`, ["/manga/new-tale"]]
    ])("teaches nothing from a page that %s", async (_, shown, links) => {
        await turnedOn()
        const before = await profileOf()
        showsReader(shown, ...links)
        await complete(NEW)
        expect(await profileOf()).toEqual(before)
    })

    it("teaches nothing from a page that is no reader", async () => {
        await turnedOn()
        const before = await profileOf()
        pageIs({
            url: NEW,
            images: [],
            links: [{ href: "/manga/new-tale", text: "New Tale" }]
        })
        await complete(NEW)
        expect(await profileOf()).toEqual(before)
    })

    it.each([
        ["a page of the title list", "/manga/page/2"],
        ["the comments of a chapter", "/chapter/new-tale/chapter-4/comments"],
        ["a later page of a chapter", "/chapter/new-tale/chapter-4/2"],
        ["a news post", "/news/chapter-1100-release-date"],
        ["a page without a chapter", "/about"]
    ])("a pasted link to %s teaches nothing", async (_, path) => {
        await turnedOn()
        const before = await profileOf()
        expect(await paste(`https://${C_HOST}${path}`)).toMatchObject({ supported: false })
        expect(await profileOf()).toEqual(before)
    })

    it("a pasted link teaches nothing while the site's access is taken back", async () => {
        await turnedOn()
        permissions.contains.mockResolvedValue(false)
        const before = await profileOf()
        await paste(NEW)
        expect(await profileOf()).toEqual(before)
    })

    it("a page that asks for itself is not taken for the reader asking", async () => {
        await turnedOn()
        const before = await profileOf()
        const fromPage = { sender: { tab: { id: 7, url: NEW }, url: NEW } } as unknown as HandlerContext
        await readerHandlers["chapter:track"]!({ type: "chapter:track", url: NEW }, fromPage)
        expect(await profileOf()).toEqual(before)
    })

    it("is learned from its page on the www twin that links to the site without www", async () => {
        await turnedOn()
        const twin = NEW.replace("https://", "https://www.")
        showsReader(twin, `https://${C_HOST}/manga/new-tale`)
        await complete(twin)
        expect(await profileOf()).toHaveProperty("match.chapter")
    })

    it("teaches nothing from a private window", async () => {
        await turnedOn()
        const before = await profileOf()
        const tab = { id: 7, url: NEW, status: "complete", incognito: true }
        tabs.get.mockResolvedValue(tab)
        tabs.query.mockResolvedValue([tab])
        showsReader(NEW, "/manga/new-tale")
        await handleTabUpdated(7, { status: "complete" }, tab)
        await readerHandlers["page:current"]!({ type: "page:current" }, fromPopup)
        await detectSource({ url: NEW, tabId: 7 })
        await joinOpenTabs(C_ID)
        expect(await profileOf()).toEqual(before)
    })

    const LISTS = [
        "/manga/action/2",
        "/manga/latest/2",
        "/manga/top-10/2",
        "/manga/genre/action/2",
        "/manga/author/bob/2"
    ]
    const ABOUT = ["reviews", "discussion", "spoilers", "recaps", "download", "report"].map(
        area => `/${area}/new-tale/chapter-3`
    )

    it.each([...LISTS, ...ABOUT, "/manga/new-tale/reviews/2", "/user/bob/chapter-3"])(
        "%s teaches nothing, pasted or opened with covers and links to every series",
        async path => {
            await turnedOn()
            const before = await profileOf()
            const url = `https://${C_HOST}${path}`
            showsReader(url, path.replace(/\/[^/]+$/, ""), "/manga/action", "/manga/latest", "/manga/new-tale")
            await complete(url)
            await paste(url)
            expect(await profileOf()).toEqual(before)
        }
    )

    it.each(["recommended", "favorites", "zombies", "trending-now", "new-tale/gallery"])(
        "the second page of the list %s teaches nothing",
        async list => {
            await turnedOn()
            const before = await profileOf()
            const url = `https://${C_HOST}/manga/${list}/2`
            showsReader(url, `/manga/${list}`, "/manga/new-tale")
            await complete(url)
            expect(await profileOf()).toEqual(before)
        }
    )

    it("is learned from a chapter that is a bare number when its page names that chapter", async () => {
        await turnedOn()
        const url = `https://${C_HOST}/manga/new-tale/18.2`
        showsReader(url, "/manga/new-tale")
        await complete(url)
        expect(pageType(url)).toBe("chapter")
    })

    it.each(["home", "all-of-us", "random", "recap", "horror-comic"])("a pasted chapter of %s is added", async name => {
        await turnedOn()
        expect(await paste(`https://${C_HOST}/chapter/${name}/chapter-5`)).toMatchObject({ tracked: true })
    })

    it.each([
        "/chapter/it/chapter-5",
        "/chapter/en/chapter-5",
        "/en/chapter/it/chapter-5",
        "/episode/it/episode-5",
        "/chapter/volume-2/chapter-5",
        "/comic/1234/reviews/chapter-3",
        "/manga/new-tale/chapters/chapter-5",
        "/manga/new-tale/chapter/chapter-5",
        "/manga/new-tale/episodes/episode-5",
        "/manga/new-tale/reviews/chapter-3",
        "/manga/new-tale/recap/chapter-3",
        "/manga/en/new-tale/spoilers/chapter-3"
    ])("a pasted %s adds no title named after a folder of its site", async path => {
        await turnedOn()
        const before = await profileOf()
        expect(await paste(`https://${C_HOST}${path}`)).toMatchObject({ supported: false })
        expect(await profileOf()).toEqual(before)
        expect(await db.manga.count()).toBe(1)
    })

    it("pasted chapters of three series in a folder for chapters leave the library as it was", async () => {
        await turnedOn()
        const [before, titles] = [await profileOf(), await db.manga.toArray()]
        for (const name of ["new-tale", "other-tale", "third-tale"])
            expect(await paste(`https://${C_HOST}/manga/${name}/chapters/chapter-5`)).toMatchObject({
                supported: false
            })
        expect(await profileOf()).toEqual(before)
        expect(await db.manga.toArray()).toEqual(titles)
    })

    it.each([
        ["/chapter/reviews/chapter-5", "reviews"],
        ["/library/recap/chapter-5", "recap"],
        ["/en/library/recap/chapter-5", "recap"],
        ["/manga/reviews/chapter-5", "reviews"],
        ["/manga/en/reviews/chapter-5", "reviews"],
        ["/manga/action/recap/chapter-5", "recap"],
        ["/manga/chapter/chapter-5", "chapter"],
        ["/chapter/the-last-chapter/chapter-5", "the-last-chapter"],
        ["/chapter/new-tale/en/chapter-5", "new-tale"],
        ["/chapter/peer-reviews/chapter-5", "peer-reviews"],
        ["/web-comics/new-tale/chapter-5", "new-tale"],
        ["/library/new-tale/chapter-5", "new-tale"],
        ["/comics/en/123/chapter-5", "123"],
        ["/chapter/123/chapter-5", "123"],
        ["/manga/new-tale/volume-2/chapter-5", "new-tale"]
    ])("a pasted %s is added as %s", async (path, name) => {
        await turnedOn()
        expect(await paste(`https://${C_HOST}${path}`)).toMatchObject({ tracked: true })
        expect((await db.manga.toArray()).map(row => row.sourceMangaId)).toContain(name)
    })

    const ID = "0f8fad5b-d9cb-469f-a165-70867728950e"
    const FOLDERS = ["truyen-tranh", "lecture-en-ligne", "scan-vf", "baca-komik", "all-series", "r18"]
    const IN_FRONT = ["series/123", "series/a1b2c3d4e5f6", "manga/2026", "2026", "manga/shonen-press"]
    const ROWS = [
        ...FOLDERS.flatMap(folder => ["new-tale", "86", "special"].map(name => [folder, folder, name])),
        ...IN_FRONT.flatMap(folders =>
            ["new-tale", "86", "special"].map(name => [
                folders.replace(/^2026$/, "manga").split("/")[0]!,
                folders,
                name
            ])
        ),
        ["manga", "manga/lantern-keeper", ID]
    ]
    const turnedOnIn = async (folder: string) => {
        const row = seriesOnlyRow(C_ID, C_HOST)
        const match = { manga: `^/${folder}/([^/]+)/?$` }
        const series = { ...row.series, urlTemplate: `/${folder}/{slug}` }
        await db.manga.put({
            normalizedTitle: "x",
            authors: [],
            status: "unknown",
            addedAt: 1,
            id: "c1",
            title: "c1",
            sourceId: C_ID,
            sourceMangaId: "demo-title",
            sourceUrl: `https://${C_HOST}/${folder}/demo-title`,
            mangaUrl: `https://${C_HOST}/${folder}/demo-title`,
            updatedAt: 1
        } as LibraryManga)
        await putArchProfile(C_ID, { ...row, match, series } as SiteProfile, "seed")
        await resyncStoredArchProfiles()
    }

    it.each(ROWS)("on a site with its series in /%s/ a pasted /%s/%s/chapter-5 is added", async (site, front, name) => {
        await turnedOnIn(site!)
        expect(await paste(`https://${C_HOST}/${front}/${name}/chapter-5`)).toMatchObject({ tracked: true })
        expect(await db.manga.count()).toBe(2)
    })

    it.each(FOLDERS)("an opened chapter in /%s/ teaches the site its chapter links", async folder => {
        await turnedOnIn(folder)
        const url = `https://${C_HOST}/${folder}/new-tale/chapter-5`
        showsReader(url, `/${folder}/new-tale`)
        await complete(url)
        expect(pageType(url)).toBe("chapter")
    })

    it("teaches nothing from an article without pages to read", async () => {
        await turnedOn()
        const before = await profileOf()
        pageIs({ url: NEW, images: [], ogType: "article", links: [{ href: "/manga/new-tale", text: "New Tale" }] })
        await complete(NEW)
        expect(await profileOf()).toEqual(before)
    })

    it("a tab that never answers holds up no other page", async () => {
        await turnedOn()
        scripting.executeScript.mockReturnValue(new Promise(() => {}))
        const hanging = complete(NEW)
        await vi.waitFor(() => expect(scripting.executeScript).toHaveBeenCalled())
        expect(await paste(NUMBERED)).toMatchObject({ supported: true })
        await hanging
    })
})
