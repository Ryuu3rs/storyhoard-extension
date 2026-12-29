import "fake-indexeddb/auto"
import { parseHTML } from "linkedom"
import { fakeBrowser } from "wxt/testing"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../../core/db/database"
import type { SiteTitle } from "../library/cover-lookup"
import { moveClockTo, skipPauses } from "../../test-support/skip-pauses"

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
type Img = {
    alt?: string
    src: string
    srcset?: string
    data?: Record<string, string>
    size?: Size | undefined
    shown?: Size
    in?: string
}
type Page = { ogTitle?: string; docTitle?: string; ogImage?: string; images?: Img[] }
const tab = {
    url: "",
    page: {} as Page,
    screen: [1500, 900] as Size,
    // The size of a picture the page itself loads when asked, by its address.
    loads: {} as Record<string, Size>,
    probed: [] as string[],
    // Where the tab goes while the page is read.
    movesTo: undefined as string | undefined,
    // The page the browser loaded in it, which can be another one than its address says.
    loadedUrl: undefined as string | undefined,
    reads: 0
}
const CATALOG = "https://s4.anilist.co/file/anilistcdn/media/manga/cover/large/bx9-a.jpg"
const net = {
    asked: [] as string[],
    imagesUp: false,
    readable: true,
    gone: new Set<string>(),
    refusal: 403,
    media: [] as unknown[]
}

const isScript = (value: unknown): value is { func: (...args: unknown[]) => unknown; args?: unknown[] } =>
    typeof (value as { func?: unknown }).func === "function"

async function runInTab(input: unknown): Promise<unknown[]> {
    if (!isScript(input)) return []
    if ((input.args?.length ?? 0) > 0) tab.reads++
    const { ogTitle, docTitle = ogTitle, ogImage, images = [] } = tab.page
    const meta = (name: string, content?: string) => (content ? `<meta property="${name}" content="${content}">` : "")
    const tags = images.map(({ in: holder, data = {}, ...img }) => {
        const attrs = (["alt", "src", "srcset"] as const).map(name => (img[name] ? `${name}="${img[name]}"` : ""))
        attrs.push(...Object.entries(data).map(([name, value]) => `data-${name}="${value}"`))
        return `<div class="${holder ?? "box"}"><img ${attrs.join(" ")}></div>`
    })
    const { document } = parseHTML(
        `<html><head><title>${docTitle ?? ""}</title>${meta("og:title", ogTitle)}${meta("og:image", ogImage)}</head>` +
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
    vi.spyOn(performance, "getEntriesByType").mockReturnValue([{ name: tab.loadedUrl ?? tab.url }] as never)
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
        if (net.gone.has(url)) return new Response("", { status: 404 })
        if (url.includes("graphql.anilist.co") && net.media.length > 0) {
            return Response.json({ data: { Page: { media: net.media }, held: { media: [] } } })
        }
        if (/\.jpg(\?.*)?$/.test(url) && net.imagesUp) {
            const image = new Blob([`img:${url}`], { type: "image/jpeg" })
            return new Response(image, { headers: { "content-type": "image/jpeg" } })
        }
        return new Response("Just a moment...", { status: net.refusal })
    }
    return Object.defineProperty(answer(), "url", { value: url })
})

const { db } = await import("../../core/db/database")
const { draftProfileFromChapterPage, parseProfile } = await import("@amr/source-engine")
const { registerProfile } = await import("../sources/arch-sources")
const { findMissingCover, takeSiteCover } = await import("../library")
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
const nextDay = () => moveClockTo(Date.now() + 25 * 3_600_000)
const pass = () =>
    libraryHandlers["library:covers:backfill"]!(
        { type: "library:covers:backfill", automatic: true } as never,
        { sender: {} } as never
    )
const cover = (extra: Partial<Img> = {}): Img => ({ alt: NAME, src: COVER, size: [400, 580], ...extra })

beforeEach(async () => {
    for (const level of ["warn", "debug", "info"] as const) vi.spyOn(console, level).mockImplementation(() => {})
    await Promise.all(db.tables.map(table => table.clear()))
    fakeBrowser.reset()
    SLUG = `lantern-${++run}`
    Object.assign(tab, { page: {}, screen: [1500, 900], loads: {}, probed: [], movesTo: undefined, reads: 0 })
    tab.loadedUrl = undefined
    Object.assign(net, { asked: [], imagesUp: false, readable: true, gone: new Set(), refusal: 403, media: [] })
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
        for (let i = 0; i < 2; i++) await pass()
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

describe("a page whose address changed without a load", () => {
    const other = `${SITE}/covers/side-story.jpg`
    const stale: Page = { ogTitle: `${NAME}: Side Story`, ogImage: other }
    beforeEach(() => {
        tab.loads[other] = [600, 860]
    })

    it("gives no picture that its tags share, whatever they say", async () => {
        await hold()
        expect(await open(series(SLUG), stale, { isDrawn: true })).toBeUndefined()
        expect(await open(series(SLUG), { ...stale, ogTitle: NAME }, { isDrawn: true })).toBeUndefined()
        expect(tab.probed).toEqual([])
    })

    it("nor when the browser reports it as loaded", async () => {
        await hold()
        tab.loadedUrl = series("side-story")
        expect(await open(series(SLUG), { ...stale, ogTitle: NAME })).toBeUndefined()
        tab.loadedUrl = `${series(SLUG)}#top`
        expect(await open(series(SLUG), { ...stale, ogTitle: NAME })).toBe(other)
    })

    it("nor when its own title is of another series than its tags", async () => {
        await hold()
        for (const page of [
            stale,
            { ...stale, docTitle: NAME },
            { ...stale, ogTitle: NAME, docTitle: `${NAME}: Side Story` },
            { ...stale, ogTitle: `${NAME} 2` },
            { ...stale, ogTitle: NAME, docTitle: "Reader" }
        ])
            expect(await open(series(SLUG), page)).toBeUndefined()
        const docTitle = `Read ${NAME} Manga Online - Chapter 12.5 | Reader Example`
        expect(await open(series(SLUG), { ...stale, ogTitle: NAME, docTitle })).toBe(other)
    })

    it("leaves the series it came from its cover", async () => {
        await hold()
        net.imagesUp = true
        const side = title("side", { title: `${NAME}: Side Story`, coverUrl: other })
        await db.manga.put(side)
        await db.covers.put({ mangaId: side.id, blob: new Blob(["x"]), cachedAt: Date.now(), fetchedFrom: other })
        await open(series(SLUG), stale, { isDrawn: true })
        net.media = [{ id: 9, title: { english: side.title }, coverImage: { extraLarge: CATALOG } }]
        await pass()
        expect((await db.manga.get(side.id))?.coverUrl).toBe(other)
    })
})

describe("a picture that is not taken", () => {
    it("is asked for once, and judged once, however many pages show it", async () => {
        await db.manga.put(title("harbor-lights", { title: "Harbor Lights", coverUrl: `${SITE}/logo.jpg` }))
        const readsOfAll = vi.spyOn(db.manga, "toArray")
        for (const src of [`${SITE}/logo.jpg`, `${SITE}/gone.jpg`]) {
            SLUG = `lantern-${++run}`
            await hold()
            net.gone.add(`${SITE}/gone.jpg`)
            readsOfAll.mockClear()
            for (let n = 1; n <= 5; n++)
                expect(await open(chapter(SLUG, n), { ogTitle: NAME, images: [cover({ src })] })).toBeUndefined()
            expect(readsOfAll).toHaveBeenCalledTimes(1)
        }
        expect(net.asked.filter(url => url === `${SITE}/gone.jpg`)).toHaveLength(1)
    })

    it("does not keep a catalog's cover away, and is not written later", async () => {
        await hold()
        net.gone.add(COVER)
        await open(series(SLUG), { ogTitle: NAME, images: [cover()] })
        const row = (await db.manga.get(idOf(SLUG)))!
        await findMissingCover(row.id, row as SiteTitle)
        expect((await db.manga.get(row.id))?.coverUrl).toBeUndefined()
        net.imagesUp = true
        net.media = [{ id: 9, title: { english: NAME }, coverImage: { extraLarge: CATALOG } }]
        await pass()
        expect((await db.manga.get(row.id))?.coverUrl).toBe(CATALOG)
    })

    it("nor is one that a series page read by the background names", async () => {
        await hold()
        net.gone.add(COVER)
        const row = (await db.manga.get(idOf(SLUG)))!
        for (let i = 0; i < 3; i++) await takeSiteCover(row.id, row as SiteTitle, COVER)
        expect((await db.manga.get(row.id))?.coverUrl).toBeUndefined()
        expect(net.asked.filter(url => url === COVER)).toHaveLength(1)
    })

    it("is one whose address was made for the reader", async () => {
        await hold()
        tab.loads[`${SHARE}?token=secret`] = [600, 860]
        for (const query of ["uid=481516&token=secret", "Expires=1798417813&Signature=abc", "v=2&X-Amz-Date=20261228"])
            expect(await open(series(SLUG), { images: [cover({ src: `${COVER}?${query}` })] })).toBeUndefined()
        expect(await open(series(SLUG), { ogTitle: NAME, ogImage: `${SHARE}?token=secret` })).toBeUndefined()
        expect(tab.probed).toEqual([])
        expect(net.asked.filter(url => url.includes(".jpg"))).toEqual([])
        const sized = `${COVER}?resize=300%2C435&ssl=1&v=1798417813`
        expect(await open(series(SLUG), { images: [cover({ src: sized })] })).toBe(sized)
    })
})

describe("a stand-in with the series' name", () => {
    const blank = `${SITE}/images/blank-cover.jpg`

    it.each<[string, Record<string, string>]>([
        ["data-src", { src: COVER }],
        ["data-src without encryption", { src: COVER.replace("https", "http") }],
        ["data-url", { url: "/covers/lantern-400.jpg" }],
        ["data-lazy-src", { "lazy-src": COVER }],
        ["data-original", { original: COVER }],
        ["data-srcset", { srcset: `${SHARE} 200w, ${COVER} 400w` }],
        ["data-lazy-srcset", { "lazy-srcset": `${SHARE} 1x, ${COVER} 2x` }]
    ])("is not the cover, which is taken once it has loaded: %s", async (_, data) => {
        await hold()
        expect(await open(series(SLUG), { ogTitle: NAME, images: [cover({ src: blank, data })] })).toBeUndefined()
        expect(net.asked).not.toContain(blank)
        expect(await open(series(SLUG), { ogTitle: NAME, images: [cover({ data })] })).toBe(COVER)
    })
})

describe("a picture beside its own address in another spelling", () => {
    const shown = `${SITE}/covers/my%20cover-1.jpg`
    it.each<[string, string, Record<string, string>]>([
        ["relative, with a space", shown, { src: "/covers/my cover-1.jpg" }],
        ["needlessly encoded", shown, { src: "/covers/my%20cover%2D1.jpg" }],
        ["with a fragment", shown, { src: "/covers/my%20cover-1.jpg#x" }],
        ["of another host", shown, { src: "//cdn.example/covers/my%20cover-1.jpg" }],
        ["without its size", `${COVER}?w=300`, { src: COVER }],
        ["with its version", COVER, { src: `${COVER}?v=2` }],
        ["in another format", COVER.replace(".jpg", ".webp"), { src: COVER }],
        ["in another format behind the first", `${COVER}.webp`, { src: COVER }],
        ["in a list without spaces", COVER, { srcset: `${SHARE} 200w,${COVER} 400w` }],
        ["in a list without sizes", COVER, { srcset: `${SHARE}, ${COVER}` }],
        ["in a list with commas in it", `${SITE}/w_300,h_400/a.jpg`, { srcset: `${SITE}/w_300,h_400/a.jpg 1x` }],
        ["and the address of the series", COVER, { url: "/comics/x" }]
    ])("is taken: %s", async (_, src, data) => {
        await hold()
        expect(await open(series(SLUG), { ogTitle: NAME, images: [cover({ src, data })] })).toBe(src)
    })

    it.each<[string, string, string]>([
        ["a route that names its picture in the query", "/image?file=blank.jpg", "/image?file=lantern.jpg"],
        ["an address that cannot be decoded", "/covers/%E0%A4%A.jpg", "/covers/lantern.jpg"]
    ])("is not when it is a stand-in: %s", async (_, src, real) => {
        await hold()
        const image = cover({ src: SITE + src, data: { src: real } })
        expect(await open(series(SLUG), { ogTitle: NAME, images: [image] })).toBeUndefined()
    })
})

describe("a cover that weeb.ltd's route does not find", () => {
    const own = "https://uploads.mangadex.org/covers/aaaa/bbbb.jpg"
    beforeEach(() => void net.gone.add(`https://weeb.ltd/api/cover?u=${encodeURIComponent(own)}`))

    it("is kept by its address when the title's site names it", async () => {
        await hold()
        const row = (await db.manga.get(idOf(SLUG)))!
        await takeSiteCover(row.id, row as SiteTitle, own)
        expect((await db.manga.get(row.id))?.coverUrl).toBe(own)
    })

    it("also when the page shows it", async () => {
        await hold()
        expect(await open(series(SLUG), { ogTitle: NAME, images: [cover({ src: own })] })).toBe(own)
    })
})

describe("the picture of a series page", () => {
    it("is taken in full size, which on a chapter page would be one of its pages", async () => {
        await hold()
        const page = { ogTitle: NAME, images: [cover({ size: [1000, 1450] })] }
        expect(await open(chapter(SLUG, 1), page)).toBeUndefined()
        expect(await open(series(SLUG), page)).toBe(COVER)
    })

    it("is taken without a name when the page shares it too", async () => {
        await hold()
        tab.loads[COVER] = [400, 580]
        const page = { ogTitle: NAME, ogImage: COVER, images: [cover({ alt: "" })] }
        expect(await open(chapter(SLUG, 1), page)).toBeUndefined()
        expect(await open(chapter(SLUG, 2), page)).toBeUndefined()
        expect(await open(series(SLUG), page)).toBe(COVER)
    })
})

describe("a title that has a cover", () => {
    const shown = `${SITE}/uploads/lantern.jpg`
    const page: Page = { ogTitle: NAME, images: [cover({ src: shown })] }

    it("takes the page's in place of one of the same site that is gone", async () => {
        await hold({ coverUrl: SHARE })
        net.gone.add(SHARE)
        net.imagesUp = true
        expect(await open(series(SLUG), page)).toBe(SHARE)
        expect(await open(chapter(SLUG, 1), page)).toBe(SHARE)
        nextDay()
        expect(await open(series(SLUG), page)).toBe(shown)
    })

    it("keeps one that was gone for a moment, also when the clock was set back since", async () => {
        await hold({ coverUrl: SHARE })
        net.imagesUp = true
        net.gone.add(SHARE)
        await open(series(SLUG), page)
        moveClockTo(Date.now() - 400 * 24 * 3_600_000)
        expect(await open(series(SLUG), { ...page, images: [cover()] })).toBe(SHARE)
        net.gone.clear()
        nextDay()
        expect(await open(series(SLUG), page)).toBe(SHARE)
        expect(await (await db.covers.get(idOf(SLUG)))?.blob.text()).toBe(`img:${SHARE}`)
    })

    it("forgets that one was gone once it loads", async () => {
        await hold({ coverUrl: SHARE })
        net.imagesUp = true
        for (const isGone of [true, false, true]) {
            net.gone = new Set(isGone ? [SHARE] : [])
            await db.covers.clear()
            expect(await open(series(SLUG), page)).toBe(SHARE)
            nextDay()
        }
        expect(await open(series(SLUG), page)).toBe(shown)
    })

    it("keeps one that is gone when the page's picture cannot be downloaded here", async () => {
        await hold({ coverUrl: SHARE })
        net.gone.add(SHARE)
        for (let i = 0; i < 3; i++) {
            expect(await open(series(SLUG), page)).toBe(SHARE)
            nextDay()
        }
        expect(net.asked).toContain(shown)
    })

    it("keeps one that loads, and saves its image", async () => {
        await hold({ coverUrl: SHARE })
        net.imagesUp = true
        expect(await open(series(SLUG), page)).toBe(SHARE)
        expect(await (await db.covers.get(idOf(SLUG)))?.blob.text()).toBe(`img:${SHARE}`)
        expect(net.asked).not.toContain(shown)
    })

    it("keeps one that its host refuses or fails to send, and asks once", async () => {
        for (const status of [403, 429, 500, 503]) {
            SLUG = `lantern-${++run}`
            net.asked = []
            net.refusal = status
            await hold({ coverUrl: SHARE })
            for (let i = 0; i < 3; i++) expect(await open(series(SLUG), page)).toBe(SHARE)
            expect(net.asked.filter(url => url === SHARE)).toHaveLength(1)
        }
    })

    it("keeps one that loaded here, and one from a catalog, another site or a host this device cannot read", async () => {
        const keeps = async (coverUrl: string) => {
            await hold({ coverUrl })
            expect(await open(series(SLUG), page)).toBe(coverUrl)
            expect(tab.reads).toBe(0)
        }
        await keeps(CATALOG)
        await keeps("https://other.example/covers/lantern.jpg")
        net.readable = false
        await keeps(SHARE)
        net.readable = true
        await db.covers.put({ mangaId: idOf(SLUG), blob: new Blob(["x"]), cachedAt: 1, fetchedFrom: SHARE })
        await keeps(SHARE)
    })

    it("does not trade it with another device that is shown another one", async () => {
        // Each device: what it keeps for itself, and the picture the site shows it. The other's is gone there.
        const devices = ["a", "b"].map(name => ({
            src: `${SITE}/uploads/${name}.jpg`,
            storage: {} as Record<string, unknown>
        }))
        for (const order of [devices, [...devices].reverse()]) {
            let coverUrl = SHARE
            const seen: string[] = []
            net.imagesUp = true
            for (const device of [...order, ...order, ...order, ...order]) {
                nextDay()
                await db.covers.clear()
                net.gone = new Set([SHARE, ...devices.map(({ src }) => src).filter(src => src !== device.src)])
                await fakeBrowser.storage.local.clear()
                await fakeBrowser.storage.local.set(device.storage)
                await hold({ coverUrl })
                coverUrl = (await open(series(SLUG), { ogTitle: NAME, images: [cover({ src: device.src })] }))!
                device.storage = await fakeBrowser.storage.local.get()
                seen.push(coverUrl)
            }
            const [first, second] = order.map(device => device.src)
            expect(seen).toEqual([SHARE, SHARE, first, first, first, second, second, second])
            for (const device of devices) device.storage = {}
            SLUG = `${SLUG}-again`
        }
    })
})
