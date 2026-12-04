import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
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

const { coverTitleFromPage, pageCoverInspector } = await import("./capture")

const TAB_ID = 7
const PAGE = "https://reader-demo.net/comics/lantern-keeper-3f9c2b71/"
const PAGE_COVER = "https://img.reader-demo.net/covers/lantern-keeper.a2b893-400.webp"
const NAME = "The Lantern Keeper's Oath"
let ID = ""
let run = 0

type Read = { url: string; cover?: string; sizes?: string[] }
const executeScript = vi.fn<(input: unknown) => Promise<Array<{ result: Read }>>>()

function pageShows(cover: string | undefined, url = PAGE, sizes: string[] = []): void {
    executeScript.mockResolvedValue([{ result: { url, ...(cover ? { cover, sizes } : {}) } }])
}

async function seed(coverUrl?: string): Promise<void> {
    const row: LibraryManga = {
        id: ID,
        title: NAME,
        normalizedTitle: NAME.toLocaleLowerCase("en"),
        sourceId: "reader-demo.net",
        sourceMangaId: "lantern-keeper",
        mangaUrl: PAGE,
        sourceUrl: PAGE,
        authors: [],
        status: "unknown",
        addedAt: 1,
        updatedAt: 1,
        ...(coverUrl ? { coverUrl } : {})
    }
    await db.manga.put(row)
}

const image = () => new Blob([new Uint8Array([1, 2, 3])], { type: "image/webp" })
const visit = (pageUrl = PAGE) => coverTitleFromPage({ tabId: TAB_ID, pageUrl, mangaId: ID })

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
    it("gives a title with no cover the one its page shows", async () => {
        await seed()
        pageShows(PAGE_COVER)

        expect(await visit()).toBe("saved")

        expect((await db.manga.get(ID))?.coverUrl).toBe(PAGE_COVER)
        expect((await db.covers.get(ID))?.blob).toBeDefined()
        expect(executeScript).toHaveBeenCalledWith(expect.objectContaining({ target: { tabId: TAB_ID }, args: [NAME] }))
    })

    it("replaces the site's own share address that never reached this device's cache, even as a hotlink", async () => {
        await seed("https://reader-demo.net/og/comics/lantern-keeper.jpg")
        covers.fetchCoverBlob.mockResolvedValue(undefined)
        pageShows(PAGE_COVER)

        expect(await visit()).toBe("saved")

        expect((await db.manga.get(ID))?.coverUrl).toBe(PAGE_COVER)
        expect(await db.covers.get(ID)).toBeUndefined()
    })

    it("never touches a cover cached on this device, nor reads the page for it", async () => {
        await seed("https://reader-demo.net/covers/lantern-keeper.jpg")
        await db.covers.put({ mangaId: ID, blob: image(), cachedAt: 5 })
        pageShows(PAGE_COVER)

        expect(await visit()).toBe("kept")
        expect(executeScript).not.toHaveBeenCalled()
    })

    it("never touches a cover from anywhere else, cached here or not, so it cannot race the cover backfill", async () => {
        const catalog = "https://s4.anilist.co/file/lantern-keeper.jpg"
        await seed(catalog)
        pageShows(PAGE_COVER)

        expect(await visit()).toBe("kept")
        expect((await db.manga.get(ID))?.coverUrl).toBe(catalog)
        expect(executeScript).not.toHaveBeenCalled()
    })

    it("changes nothing when the stored cover is another size of the page's cover", async () => {
        const otherSize = "https://img.reader-demo.net/covers/lantern-keeper.a2b893-800.webp"
        await seed(otherSize)
        pageShows(PAGE_COVER, PAGE, [PAGE_COVER, otherSize])

        expect(await visit()).toBe("kept")
        expect((await db.manga.get(ID))?.coverUrl).toBe(otherSize)
    })

    it("changes nothing when the stored cover is on the same image host, so devices do not trade picks", async () => {
        const other = "https://img.reader-demo.net/covers/lantern-keeper.a2b893-800.webp?v=2"
        await seed(other)
        pageShows(PAGE_COVER)

        expect(await visit()).toBe("kept")
        expect(covers.fetchCoverBlob).not.toHaveBeenCalled()
    })

    it("takes nothing when the tab has moved to another page, by path or by query", async () => {
        await seed()
        pageShows(PAGE_COVER, "https://reader-demo.net/comics/another-series/")
        expect(await visit()).toBe("unread")

        const byQuery = "https://reader-demo.net/series?id=1"
        pageShows(PAGE_COVER, "https://reader-demo.net/series?id=2")
        expect(await visit(byQuery)).toBe("unread")
        expect((await db.manga.get(ID))?.coverUrl).toBeUndefined()
    })

    it("takes nothing that is not a public https address", async () => {
        await seed()
        pageShows("http://192.168.1.5/cover.jpg")

        expect(await visit()).toBe("unread")
        expect((await db.manga.get(ID))?.coverUrl).toBeUndefined()
    })

    it("does not overwrite a cover saved while the page was being read", async () => {
        await seed()
        executeScript.mockImplementation(async () => {
            await db.manga.update(ID, { coverUrl: "https://img.example.org/saved-meanwhile.jpg" })
            return [{ result: { url: PAGE, cover: PAGE_COVER } }]
        })

        expect(await visit()).toBe("kept")
        expect((await db.manga.get(ID))?.coverUrl).toBe("https://img.example.org/saved-meanwhile.jpg")
    })

    it("reads the page once a session for the same cover", async () => {
        await seed()
        covers.fetchCoverBlob.mockResolvedValue(undefined)
        pageShows(PAGE_COVER)
        await visit()
        executeScript.mockClear()

        expect(await visit()).toBe("kept")
        expect(executeScript).not.toHaveBeenCalled()
    })
})

// A page as the inspector sees it: images, the share tags, the title and the window.
type FakeImage = {
    alt?: string
    src: string
    srcset?: string
    loaded?: boolean
    w: number
    h: number
    shownWidth?: number
}

function showPage(input: {
    images?: FakeImage[]
    ogTitle?: string
    ogImage?: string
    title?: string
    url?: string
    loads?: Record<string, [number, number]>
}): void {
    const url = new URL(input.url ?? PAGE)
    const images = (input.images ?? []).map(img => ({
        alt: img.alt ?? "",
        title: "",
        src: img.src,
        currentSrc: img.loaded === false ? "" : img.src,
        srcset: img.srcset ?? "",
        complete: img.loaded !== false,
        naturalWidth: img.loaded === false ? 0 : img.w,
        naturalHeight: img.loaded === false ? 0 : img.h,
        getAttribute: () => null,
        getBoundingClientRect: () => ({ width: img.shownWidth ?? 200 })
    }))
    const tags: Record<string, string | undefined> = { "og:title": input.ogTitle, "og:image": input.ogImage }
    vi.stubGlobal("location", { href: url.href, hostname: url.hostname })
    vi.stubGlobal("window", { innerWidth: 1200 })
    vi.stubGlobal("document", {
        images,
        title: input.title ?? "",
        querySelector: (selector: string) => {
            const property = /property="([^"]+)"/.exec(selector)?.[1] ?? ""
            const content = tags[property]
            return content === undefined ? null : { getAttribute: () => content }
        }
    })
    vi.stubGlobal(
        "Image",
        class {
            naturalWidth = 0
            naturalHeight = 0
            onload: (() => void) | null = null
            onerror: (() => void) | null = null
            set src(value: string) {
                const size = input.loads?.[value]
                queueMicrotask(() => {
                    if (size) {
                        ;[this.naturalWidth, this.naturalHeight] = size
                        this.onload?.()
                    } else this.onerror?.()
                })
            }
        }
    )
}

describe("the page cover inspector", () => {
    afterEach(() => {
        vi.unstubAllGlobals()
    })

    it("takes the portrait image named after the series, with every size it offers", async () => {
        showPage({
            images: [
                { alt: "", src: "https://img.reader-demo.net/covers/other-series.webp", w: 1055, h: 1491 },
                {
                    alt: "The Lantern Keeper’s Oath",
                    src: PAGE_COVER,
                    srcset: `${PAGE_COVER} 400w, https://img.reader-demo.net/covers/lantern-keeper.a2b893-800.webp 800w`,
                    w: 400,
                    h: 580
                }
            ]
        })

        expect(await pageCoverInspector(NAME)).toEqual({
            url: PAGE,
            cover: PAGE_COVER,
            sizes: [PAGE_COVER, PAGE_COVER, "https://img.reader-demo.net/covers/lantern-keeper.a2b893-800.webp"]
        })
    })

    it("does not count a wide banner with the series' name as a rival", async () => {
        showPage({
            images: [
                { alt: NAME, src: "https://img.reader-demo.net/banners/lantern-keeper.webp", w: 1280, h: 463 },
                { alt: NAME, src: PAGE_COVER, w: 400, h: 580 }
            ]
        })

        expect((await pageCoverInspector(NAME)).cover).toBe(PAGE_COVER)
    })

    it("takes nothing from a reader that names every page after the series", async () => {
        showPage({
            images: [
                { alt: NAME, src: "https://img.reader-demo.net/pages/1.webp", w: 760, h: 1080 },
                { alt: NAME, src: "https://img.reader-demo.net/pages/2.webp", loaded: false, w: 0, h: 0 }
            ]
        })

        expect((await pageCoverInspector(NAME)).cover).toBeUndefined()
    })

    it("takes nothing from a reader that shows one tall page at a time, or one that fills the screen", async () => {
        showPage({ images: [{ alt: NAME, src: "https://img.reader-demo.net/pages/1.webp", w: 900, h: 1350 }] })
        expect((await pageCoverInspector(NAME)).cover).toBeUndefined()

        showPage({
            images: [{ alt: NAME, src: "https://img.reader-demo.net/pages/1.webp", w: 700, h: 1000, shownWidth: 1100 }]
        })
        expect((await pageCoverInspector(NAME)).cover).toBeUndefined()
    })

    it("falls back to the share image when the page names the series and it loads as a cover", async () => {
        const share = "https://www.reader-demo.net/media/covers/lantern-keeper.png"
        showPage({
            url: "https://www.reader-demo.net/reader/lantern-keeper-chapter-3/",
            ogTitle: "[Manga]: The Lantern Keeper's Oath Read",
            ogImage: share,
            loads: { [share]: [300, 420] }
        })

        expect((await pageCoverInspector(NAME)).cover).toBe(share)
    })

    it("refuses a share image the site no longer serves, one on another site, or one on a page about something else", async () => {
        const share = "https://reader-demo.net/og/comics/lantern-keeper.jpg"
        showPage({ ogTitle: NAME, ogImage: share })
        expect((await pageCoverInspector(NAME)).cover).toBeUndefined()

        const elsewhere = "https://cdn.tracker.example/lantern-keeper.jpg"
        showPage({ ogTitle: NAME, ogImage: elsewhere, loads: { [elsewhere]: [300, 420] } })
        expect((await pageCoverInspector(NAME)).cover).toBeUndefined()

        showPage({ ogTitle: "Another Series", ogImage: share, loads: { [share]: [300, 420] } })
        expect((await pageCoverInspector(NAME)).cover).toBeUndefined()
    })

    it("refuses a share image that is one of the pages the page shows", async () => {
        const firstPage = "https://img.reader-demo.net/pages/1.webp"
        showPage({
            ogTitle: NAME,
            ogImage: firstPage,
            images: [{ alt: "Page 1", src: firstPage, w: 760, h: 1080 }],
            loads: { [firstPage]: [760, 1080] }
        })

        expect((await pageCoverInspector(NAME)).cover).toBeUndefined()
    })
})
