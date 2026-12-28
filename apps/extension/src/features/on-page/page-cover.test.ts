import "fake-indexeddb/auto"
import { parseHTML } from "linkedom"
import { fakeBrowser } from "wxt/testing"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../../core/db/database"
import { skipPauses } from "../../test-support/skip-pauses"

// A site that answers the background with a bot check, and the reader's own tab, which is past it. The network and the
// page in the tab are faked; the scripts the extension puts in the tab run against that page.
skipPauses(6000)

vi.mock("../updates/chapter-cache", () => ({ scheduleChapterListRefresh: vi.fn() }))
vi.mock("./panel-injection", () => ({ injectPanelForTab: async () => true }))
vi.mock("../../background/user-sources-ready", () => ({ userSourcesReady: async () => {} }))

const SITE = "https://reader.example"
const NAME = "The Lantern Keeper's Oath"
const COVER = `${SITE}/covers/lantern-400.jpg`
const SHARE = `${SITE}/og/lantern.jpg`

type Size = [number, number]
type Img = { alt?: string; src: string; srcset?: string; size?: Size | undefined; shown?: Size; in?: string }
type Page = { ogTitle?: string; ogImage?: string; images?: Img[] }
const tab = {
    url: "",
    page: {} as Page,
    screen: [1500, 900] as Size,
    // The size of a picture the page itself loads when asked, by its address.
    loads: {} as Record<string, Size>,
    probed: [] as string[],
    // Where the tab goes while the page is read.
    movesTo: undefined as string | undefined,
    reads: 0
}
const net = { asked: [] as string[], imagesUp: false, readable: true, siteUp: false }

const isScript = (value: unknown): value is { func: (...args: unknown[]) => unknown; args?: unknown[] } =>
    typeof (value as { func?: unknown }).func === "function"

async function runInTab(input: unknown): Promise<unknown[]> {
    if (!isScript(input)) return []
    if ((input.args?.length ?? 0) > 0) tab.reads++
    const { ogTitle, ogImage, images = [] } = tab.page
    const meta = (name: string, content?: string) => (content ? `<meta property="${name}" content="${content}">` : "")
    const tags = images.map(({ in: holder, ...img }) => {
        const attrs = (["alt", "src", "srcset"] as const).map(name => (img[name] ? `${name}="${img[name]}"` : ""))
        return `<div class="${holder ?? "box"}"><img ${attrs.join(" ")}></div>`
    })
    const { document } = parseHTML(
        `<html><head><title>${ogTitle ?? ""}</title>${meta("og:title", ogTitle)}${meta("og:image", ogImage)}</head>` +
            `<body>${tags.join("")}</body></html>`
    )
    const elements = [...document.querySelectorAll("img")]
    elements.forEach((img, i) => {
        const { src, size, shown = [200, 290] } = images[i]!
        Object.defineProperties(img, {
            currentSrc: { value: size ? src : "" },
            complete: { value: size !== undefined },
            naturalWidth: { value: size?.[0] ?? 0 },
            naturalHeight: { value: size?.[1] ?? 0 },
            getBoundingClientRect: { value: () => ({ width: shown[0], height: shown[1] }) }
        })
    })
    Object.defineProperty(document, "images", { value: elements })
    vi.stubGlobal("document", document)
    vi.stubGlobal("location", {
        get href() {
            return tab.url
        },
        hostname: new URL(tab.url).hostname
    })
    vi.stubGlobal("window", { innerWidth: tab.screen[0], innerHeight: tab.screen[1] })
    vi.stubGlobal(
        "Image",
        class {
            naturalWidth = 0
            naturalHeight = 0
            onload?: () => void
            onerror?: () => void
            set src(address: string) {
                tab.probed.push(address)
                if (tab.movesTo) tab.url = tab.movesTo
                const size = tab.loads[address]
                queueMicrotask(() => {
                    if (!size) return this.onerror?.()
                    ;[this.naturalWidth, this.naturalHeight] = size
                    this.onload?.()
                })
            }
        }
    )
    return [{ result: await input.func(...(input.args ?? [])) }]
}

vi.stubGlobal("browser", {
    ...fakeBrowser,
    scripting: { executeScript: runInTab },
    permissions: { ...fakeBrowser.permissions, contains: async () => net.readable },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {}, getBadgeText: async () => "" }
})
vi.stubGlobal("fetch", async (input: unknown) => {
    const url = String(input instanceof Request ? input.url : input)
    net.asked.push(url)
    const answer = () => {
        if (/\.jpg(\?.*)?$/.test(url) && net.imagesUp) {
            const image = new Blob([`img:${url}`], { type: "image/jpeg" })
            return new Response(image, { headers: { "content-type": "image/jpeg" } })
        }
        return new Response("Just a moment...", { status: 403 })
    }
    return Object.defineProperty(answer(), "url", { value: url })
})

const { db } = await import("../../core/db/database")
const { draftProfileFromChapterPage, parseProfile } = await import("@amr/source-engine")
const { registerProfile } = await import("../sources/arch-sources")
const { libraryHandlers } = await import("../library/handlers")
const { forgetTab, handleTabUpdated } = await import("./tab-updated")

const series = (slug: string) => `${SITE}/comics/${slug}`
const chapter = (slug: string, n: number) => `${series(slug)}/chapter-${n}`
const parsed = parseProfile(
    draftProfileFromChapterPage({
        url: chapter("lantern-keeper", 1),
        ogTitle: `${NAME} Chapter 1`,
        ogImage: COVER,
        links: [{ href: chapter("lantern-keeper", 1), text: "Chapter 1" }]
    } as never)!.profile
)
if (!parsed.ok) throw new Error(`draft rejected ${JSON.stringify(parsed)}`)
const SOURCE = parsed.profile.id
let run = 0
let SLUG = ""
const idOf = (slug: string) => `${SOURCE}:manga:${slug}`

const title = (slug: string, extra: Partial<LibraryManga> = {}): LibraryManga => ({
    id: idOf(slug),
    title: NAME,
    normalizedTitle: NAME.toLowerCase(),
    sourceId: SOURCE,
    sourceMangaId: slug,
    mangaUrl: series(slug),
    sourceUrl: chapter(slug, 1),
    authors: [],
    status: "ongoing",
    genres: ["x"],
    addedAt: 1,
    updatedAt: 1,
    ...extra
})
const hold = (extra: Partial<LibraryManga> = {}) => db.manga.put(title(SLUG, extra))

const settle = async () => {
    for (let i = 0; i < 5; i++) await new Promise(resolve => setTimeout(resolve, 5000))
}
// `isDrawn`: the page changes its address by its own script, without a load.
async function open(url: string, page: Page, { incognito = false, isDrawn = false } = {}): Promise<string | undefined> {
    Object.assign(tab, { url, page })
    forgetTab(7)
    await handleTabUpdated(7, isDrawn ? { url } : { url, status: "complete" }, { url, incognito })
    await settle()
    return (await db.manga.get(idOf(SLUG)))?.coverUrl
}
const cover = (extra: Partial<Img> = {}): Img => ({ alt: NAME, src: COVER, size: [400, 580], ...extra })

beforeEach(async () => {
    for (const level of ["warn", "debug", "info"] as const) vi.spyOn(console, level).mockImplementation(() => {})
    await Promise.all(db.tables.map(table => table.clear()))
    fakeBrowser.reset()
    SLUG = `lantern-${++run}`
    Object.assign(tab, { page: {}, screen: [1500, 900], loads: {}, probed: [], movesTo: undefined, reads: 0 })
    Object.assign(net, { asked: [], imagesUp: false, readable: true, siteUp: false })
    registerProfile(parsed.profile)
})

describe("a title without a cover on a site with a bot check", () => {
    it("takes the cover its series page shows", async () => {
        await hold()
        expect(await open(series(SLUG), { ogTitle: NAME, images: [cover()] })).toBe(COVER)
        expect((await db.manga.get(idOf(SLUG)))?.updatedAt).toBe(1)
    })

    it("takes the cover a chapter page shows beside the chapter", async () => {
        await hold()
        const page = { src: `${SITE}/pages/1.jpg`, size: [760, 1080] as Size, shown: [760, 1080] as Size }
        expect(await open(chapter(SLUG, 1), { ogTitle: `${NAME} Chapter 1`, images: [cover(), page] })).toBe(COVER)
    })

    it("takes the cover of a page that is drawn without a load", async () => {
        await hold()
        expect(await open(series(SLUG), { ogTitle: NAME, images: [cover()] }, { isDrawn: true })).toBe(COVER)
    })

    it("saves its image when the image host can be read", async () => {
        await hold()
        net.imagesUp = true
        await open(series(SLUG), { ogTitle: NAME, images: [cover()] })
        expect(await (await db.covers.get(idOf(SLUG)))?.blob.text()).toBe(`img:${COVER}`)
    })

    it("keeps the address alone, and asks the image host nothing, where it cannot be read", async () => {
        await hold()
        net.readable = false
        expect(await open(series(SLUG), { ogTitle: NAME, images: [cover()] })).toBe(COVER)
        expect(net.asked.filter(url => url === COVER)).toEqual([])
        expect(await db.covers.count()).toBe(0)
    })

    it("takes the picture its series page shares", async () => {
        await hold()
        tab.loads[SHARE] = [600, 860]
        expect(await open(series(SLUG), { ogTitle: `Read ${NAME}`, ogImage: SHARE })).toBe(SHARE)
        expect(tab.probed).toEqual([SHARE])
    })

    it("takes the picture two of its chapters share, not one of a single chapter", async () => {
        await hold()
        tab.loads[SHARE] = [600, 860]
        const page = { ogTitle: `${NAME} Chapter`, ogImage: SHARE }
        expect(await open(chapter(SLUG, 1), page)).toBeUndefined()
        expect(await open(chapter(SLUG, 1), page)).toBeUndefined()
        expect(await open(chapter(SLUG, 2), page)).toBe(SHARE)
    })

    it("keeps that cover through the cover passes that follow", async () => {
        await hold()
        await open(series(SLUG), { ogTitle: NAME, images: [cover()] })
        for (let i = 0; i < 2; i++) {
            const pass = { type: "library:covers:backfill", automatic: true } as never
            await libraryHandlers["library:covers:backfill"]!(pass, { sender: {} } as never)
        }
        expect((await db.manga.get(idOf(SLUG)))?.coverUrl).toBe(COVER)
    })
})

describe("what is no cover of the title", () => {
    const takesNothing = async (page: Page, url = series(SLUG)) => {
        await hold()
        expect(await open(url, page)).toBeUndefined()
        expect(tab.reads, "the page was looked at").toBeGreaterThan(0)
    }

    it("a logo", async () => {
        await takesNothing({
            ogTitle: NAME,
            images: [
                { alt: "Reader", src: `${SITE}/logo.jpg`, size: [300, 420] },
                cover({ size: [64, 90], src: `${SITE}/icon.jpg` })
            ]
        })
    })

    it("a wide banner, shown or shared", async () => {
        const banner = `${SITE}/og/banner.jpg`
        tab.loads[banner] = [1200, 630]
        await takesNothing({
            ogTitle: NAME,
            ogImage: banner,
            images: [cover({ size: [1280, 460], shown: [800, 290], src: `${SITE}/banner.jpg` })]
        })
        expect(tab.probed).toEqual([banner])
        // Known to be none, it is not loaded again.
        await takesNothing({ ogTitle: NAME, ogImage: banner })
        expect(tab.probed).toEqual([banner])
    })

    it("a page of the comic that is named after the series", async () => {
        const page = cover({ src: `${SITE}/pages/1.jpg`, size: [760, 1080], shown: [760, 1080] })
        await takesNothing({ ogTitle: `${NAME} Chapter 1`, images: [page] }, chapter(SLUG, 1))
        await takesNothing({ images: [{ ...page, shown: [300, 426], in: "reading-content" }] }, chapter(SLUG, 1))
        tab.screen = [380, 700]
        await takesNothing({ images: [{ ...page, shown: [380, 540] }] }, chapter(SLUG, 1))
    })

    it("one of several pictures with the series' name", async () => {
        await takesNothing({
            ogTitle: NAME,
            images: [cover({ src: `${SITE}/pages/1.jpg` }), cover({ src: `${SITE}/pages/2.jpg`, size: undefined })]
        })
    })

    it("the first page of a chapter, shared and shown", async () => {
        const first = `${SITE}/pages/1.jpg`
        tab.loads[first] = [760, 1080]
        const page = {
            ogTitle: NAME,
            ogImage: first,
            images: [{ alt: "Page 1", src: first, size: [760, 1080] as Size }]
        }
        await takesNothing(page, chapter(SLUG, 1))
        await takesNothing(page, chapter(SLUG, 2))
    })

    it("the cover of another series", async () => {
        tab.loads[SHARE] = [600, 860]
        await takesNothing({
            ogTitle: "Harbor Lights",
            ogImage: SHARE,
            images: [cover({ alt: "Harbor Lights", src: `${SITE}/covers/harbor.jpg` })]
        })
        expect(tab.probed).toEqual([])
    })

    it("a picture another title has as its cover", async () => {
        await db.manga.put(title("harbor-lights", { title: "Harbor Lights", coverUrl: COVER }))
        await takesNothing({ ogTitle: NAME, images: [cover()] })
    })

    it("the site's stand-in, or an address no cover may have", async () => {
        for (const src of [
            `${SITE}/images/no-image.png`,
            "http://reader.example/covers/lantern.jpg",
            "https://192.168.1.5/covers/lantern.jpg",
            "data:image/png;base64,AAAA",
            `${SITE}/covers/${"x".repeat(3000)}.jpg`
        ])
            await takesNothing({ ogTitle: NAME, images: [cover({ src })] })
    })

    it("a picture shared from another site, which is not loaded either", async () => {
        await takesNothing({ ogTitle: NAME, ogImage: "https://tracker.example/lantern.jpg" })
        expect(tab.probed).toEqual([])
    })

    it("one of a page the tab has left while it was read", async () => {
        tab.loads[SHARE] = [600, 860]
        tab.movesTo = series("another-series")
        await takesNothing({ ogTitle: NAME, ogImage: SHARE })
        expect(tab.probed).toEqual([SHARE])
    })

    it("one of the page the tab went on to before it was read", async () => {
        await hold()
        Object.assign(tab, { url: series("another-series"), page: { ogTitle: NAME, images: [cover()] } })
        await handleTabUpdated(7, { url: series(SLUG), status: "complete" }, { url: series(SLUG) })
        await settle()
        expect(tab.reads).toBeGreaterThan(0)
        expect((await db.manga.get(idOf(SLUG)))?.coverUrl).toBeUndefined()
    })

    it("one of a page of a series that is not in the library", async () => {
        await hold()
        expect(await open(series("another-series"), { ogTitle: NAME, images: [cover()] })).toBeUndefined()
    })

    it("anything on a page opened in a private window", async () => {
        await hold()
        const page = { ogTitle: NAME, images: [cover()] }
        expect(await open(series(SLUG), page, { incognito: true })).toBeUndefined()
        expect(await open(series(SLUG), page)).toBe(COVER)
    })
})

describe("a title that has a cover", () => {
    const shown = `${SITE}/uploads/lantern.jpg`
    const page: Page = { ogTitle: NAME, images: [cover({ src: shown })] }

    it("takes the page's in place of one of the same site that never loaded here", async () => {
        await hold({ coverUrl: SHARE })
        expect(await open(series(SLUG), page)).toBe(shown)
    })

    it("keeps one that loaded here, and one from a catalog, another site or a host this device cannot read", async () => {
        const keeps = async (coverUrl: string) => {
            await hold({ coverUrl })
            expect(await open(series(SLUG), page)).toBe(coverUrl)
            expect(tab.reads).toBe(0)
        }
        await keeps("https://s4.anilist.co/file/anilistcdn/media/manga/cover/large/bx1-a.jpg")
        await keeps("https://other.example/covers/lantern.jpg")
        net.readable = false
        await keeps(SHARE)
        net.readable = true
        await db.covers.put({ mangaId: idOf(SLUG), blob: new Blob(["x"]), cachedAt: 1, fetchedFrom: SHARE })
        await keeps(SHARE)
    })

    it("keeps one that is the page's own in another size or on another of its image hosts", async () => {
        const srcset = `${SHARE} 800w, ${shown} 400w`
        await hold({ coverUrl: SHARE })
        expect(await open(series(SLUG), { images: [cover({ src: shown, srcset })] })).toBe(SHARE)
        const mirrored = "https://img2.reader.example/uploads/lantern.jpg?v=3"
        await hold({ coverUrl: mirrored })
        expect(await open(series(SLUG), page)).toBe(mirrored)
    })

    it("does not trade it with another device that is shown another one", async () => {
        // Each device: what it keeps for itself, and the picture the site shows it.
        const devices = ["a", "b"].map(name => ({
            src: `${SITE}/uploads/${name}.jpg`,
            storage: {} as Record<string, unknown>
        }))
        for (const order of [devices, [...devices].reverse()]) {
            let coverUrl = SHARE
            const seen: string[] = []
            for (const device of [...order, ...order, ...order]) {
                await fakeBrowser.storage.local.clear()
                await fakeBrowser.storage.local.set(device.storage)
                await hold({ coverUrl })
                coverUrl = (await open(series(SLUG), { ogTitle: NAME, images: [cover({ src: device.src })] }))!
                device.storage = await fakeBrowser.storage.local.get()
                seen.push(coverUrl)
            }
            const [first, second] = order.map(device => device.src)
            expect(seen).toEqual([first, second, second, second, second, second])
            for (const device of devices) device.storage = {}
            SLUG = `${SLUG}-again`
        }
    })
})
