import "fake-indexeddb/auto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { db, type LibraryManga } from "../database"

const covers = vi.hoisted(() => ({ fetchCoverBlob: vi.fn() }))

vi.mock("../sources", () => ({
    findSource: () => undefined,
    resolveChapterUrl: vi.fn(),
    resolveMangaMetadata: vi.fn(),
    resolveCoverFor: vi.fn(async () => undefined)
}))
vi.mock("../arch-sources", () => ({ isProfileSource: () => true }))
vi.mock("../settings", () => ({ getSettings: async () => ({ autoAdd: true, markReadOnVisit: true }) }))
vi.mock("./chapter-cache", () => ({ scheduleChapterListRefresh: vi.fn() }))
vi.mock("./covers", async importActual => ({
    ...(await importActual<typeof import("./covers")>()),
    fetchCoverBlob: covers.fetchCoverBlob
}))
vi.mock("../live", () => ({ publishLive: vi.fn() }))

const { coverTitleFromPage } = await import("./capture")

const TAB_ID = 7
const PAGE = "https://reader-demo.net/comics/lantern-keeper-3f9c2b71/"
let ID = ""
let run = 0
const PAGE_COVER = "https://img.reader-demo.net/covers/lantern-keeper.a2b893-400.webp"

type Read = { url: string; cover?: string; sizes?: string[] }
const executeScript = vi.fn<(input: unknown) => Promise<Array<{ result: Read }>>>()

function pageShows(cover: string | undefined, url = PAGE, sizes: string[] = []): void {
    executeScript.mockResolvedValue([{ result: { url, ...(cover ? { cover, sizes } : {}) } }])
}

async function seed(extra: { coverUrl?: string; anilistId?: number } = {}): Promise<void> {
    const row: LibraryManga = {
        id: ID,
        title: "The Lantern Keeper's Oath",
        normalizedTitle: "the lantern keeper's oath",
        sourceId: "reader-demo.net",
        sourceMangaId: "lantern-keeper",
        mangaUrl: PAGE,
        sourceUrl: PAGE,
        authors: [],
        status: "unknown",
        addedAt: 1,
        updatedAt: 1,
        ...(extra.coverUrl ? { coverUrl: extra.coverUrl } : {}),
        ...(extra.anilistId ? { anilistId: extra.anilistId } : {})
    }
    await db.manga.put(row)
}

const image = () => new Blob([new Uint8Array([1, 2, 3])], { type: "image/webp" })

beforeEach(async () => {
    vi.clearAllMocks()
    vi.stubGlobal("browser", {
        action: { setBadgeText: vi.fn(), setBadgeBackgroundColor: vi.fn() },
        alarms: { create: vi.fn() },
        scripting: { executeScript }
    })
    covers.fetchCoverBlob.mockResolvedValue(image())
    ID = `reader-demo.net:manga:lantern-keeper-${++run}`
    await Promise.all(db.tables.map(table => table.clear()))
})

describe("a title's cover read from its own page", () => {
    it("replaces a cover the site's share address no longer serves", async () => {
        await seed({ coverUrl: "https://reader-demo.net/og/comics/lantern-keeper.jpg" })
        pageShows(PAGE_COVER)

        expect(await coverTitleFromPage({ tabId: TAB_ID, pageUrl: PAGE, mangaId: ID })).toBe("saved")

        expect((await db.manga.get(ID))?.coverUrl).toBe(PAGE_COVER)
        expect((await db.covers.get(ID))?.blob).toBeDefined()
        expect(executeScript).toHaveBeenCalledWith(
            expect.objectContaining({ target: { tabId: TAB_ID }, args: ["The Lantern Keeper's Oath"] })
        )
    })

    it("replaces a cover a name search put on a title with no catalog link", async () => {
        await seed({ coverUrl: "https://s4.anilist.co/file/other-series.jpg" })
        pageShows(PAGE_COVER)

        await coverTitleFromPage({ tabId: TAB_ID, pageUrl: PAGE, mangaId: ID })

        expect((await db.manga.get(ID))?.coverUrl).toBe(PAGE_COVER)
    })

    it("replaces a name-searched cover that shows, even when the page's cover cannot be kept here", async () => {
        await seed({ coverUrl: "https://s4.anilist.co/file/other-series.jpg" })
        await db.covers.put({ mangaId: ID, blob: image(), cachedAt: 5 })
        covers.fetchCoverBlob.mockResolvedValue(undefined)
        pageShows(PAGE_COVER)

        expect(await coverTitleFromPage({ tabId: TAB_ID, pageUrl: PAGE, mangaId: ID })).toBe("saved")

        expect((await db.manga.get(ID))?.coverUrl).toBe(PAGE_COVER)
        expect(await db.covers.get(ID)).toBeUndefined()
    })

    it("never trades a working cover for one that cannot be kept", async () => {
        const working = "https://images.other-host.example/lantern.jpg"
        await seed({ coverUrl: working })
        await db.covers.put({ mangaId: ID, blob: image(), cachedAt: 5 })
        covers.fetchCoverBlob.mockResolvedValue(undefined)
        pageShows(PAGE_COVER)

        expect(await coverTitleFromPage({ tabId: TAB_ID, pageUrl: PAGE, mangaId: ID })).toBe("kept")

        expect((await db.manga.get(ID))?.coverUrl).toBe(working)
        expect((await db.covers.get(ID))?.blob).toBeDefined()
    })

    it("keeps a working cover from the page's own site", async () => {
        const own = "https://reader-demo.net/covers/lantern-keeper.jpg"
        await seed({ coverUrl: own })
        await db.covers.put({ mangaId: ID, blob: image(), cachedAt: 5 })
        pageShows(PAGE_COVER)

        expect(await coverTitleFromPage({ tabId: TAB_ID, pageUrl: PAGE, mangaId: ID })).toBe("kept")
        expect(covers.fetchCoverBlob).not.toHaveBeenCalled()
    })

    it("changes nothing when the stored cover is another size of the page's cover", async () => {
        const otherSize = "https://img.reader-demo.net/covers/lantern-keeper.a2b893-800.webp"
        await seed({ coverUrl: otherSize })
        pageShows(PAGE_COVER, PAGE, [PAGE_COVER, otherSize])

        expect(await coverTitleFromPage({ tabId: TAB_ID, pageUrl: PAGE, mangaId: ID })).toBe("kept")
        expect((await db.manga.get(ID))?.coverUrl).toBe(otherSize)
    })

    it("keeps the cover of a title linked to a catalog entry while it shows", async () => {
        const catalog = "https://weeb.ltd/api/cover?u=anilist-123"
        await seed({ anilistId: 123, coverUrl: catalog })
        await db.covers.put({ mangaId: ID, blob: image(), cachedAt: 5 })
        pageShows(PAGE_COVER)

        expect(await coverTitleFromPage({ tabId: TAB_ID, pageUrl: PAGE, mangaId: ID })).toBe("kept")

        expect((await db.manga.get(ID))?.coverUrl).toBe(catalog)
        expect(executeScript).not.toHaveBeenCalled()
    })

    it("gives a linked title with no working cover the page's", async () => {
        await seed({ anilistId: 123 })
        pageShows(PAGE_COVER)

        expect(await coverTitleFromPage({ tabId: TAB_ID, pageUrl: PAGE, mangaId: ID })).toBe("saved")
    })

    it("keeps the page's address when the cover cannot be fetched from here, and shows it from the page's host", async () => {
        await seed()
        covers.fetchCoverBlob.mockResolvedValue(undefined)
        pageShows(PAGE_COVER)

        await coverTitleFromPage({ tabId: TAB_ID, pageUrl: PAGE, mangaId: ID })

        expect((await db.manga.get(ID))?.coverUrl).toBe(PAGE_COVER)
        expect(await db.covers.get(ID)).toBeUndefined()
    })

    it("takes nothing when the tab has moved to another page", async () => {
        await seed()
        pageShows(PAGE_COVER, "https://reader-demo.net/comics/another-series/")

        expect(await coverTitleFromPage({ tabId: TAB_ID, pageUrl: PAGE, mangaId: ID })).toBe("unread")
        expect((await db.manga.get(ID))?.coverUrl).toBeUndefined()
    })

    it("takes nothing that is not a public https address", async () => {
        await seed()
        pageShows("http://192.168.1.5/cover.jpg")

        expect(await coverTitleFromPage({ tabId: TAB_ID, pageUrl: PAGE, mangaId: ID })).toBe("unread")
        expect((await db.manga.get(ID))?.coverUrl).toBeUndefined()
    })

    it("does not overwrite a cover saved while the page was being read", async () => {
        await seed()
        executeScript.mockImplementation(async () => {
            await db.manga.update(ID, { coverUrl: "https://img.example.org/saved-meanwhile.jpg" })
            return [{ result: { url: PAGE, cover: PAGE_COVER } }]
        })

        expect(await coverTitleFromPage({ tabId: TAB_ID, pageUrl: PAGE, mangaId: ID })).toBe("kept")
        expect((await db.manga.get(ID))?.coverUrl).toBe("https://img.example.org/saved-meanwhile.jpg")
    })

    it("reads the page once a session for the same cover", async () => {
        await seed()
        pageShows(PAGE_COVER)
        await coverTitleFromPage({ tabId: TAB_ID, pageUrl: PAGE, mangaId: ID })
        executeScript.mockClear()

        expect(await coverTitleFromPage({ tabId: TAB_ID, pageUrl: PAGE, mangaId: ID })).toBe("kept")
        expect(executeScript).not.toHaveBeenCalled()
    })
})
