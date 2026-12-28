import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { cpuMs } from "../../test-support/cpu-time"
import type { LibraryManga } from "../../core/db/database"
import { skipPauses } from "../../test-support/skip-pauses"

// The pauses between two requests to one site and between two catalog lookups, and before a retry.
skipPauses(2000)

// Covers of a site the reader added, from the visit to the cover pass. Only the network and the chapter-list
// refresh are faked; the profile is the one the "add this site" flow drafts.
vi.mock("../updates/chapter-cache", () => ({ scheduleChapterListRefresh: vi.fn() }))
const executeScript = vi.fn(async (): Promise<unknown[]> => [])
const holdsAccess = vi.fn(async (_wanted: { origins: string[] }) => true)
vi.stubGlobal("browser", {
    ...fakeBrowser,
    storage: fakeBrowser.storage,
    scripting: { executeScript },
    permissions: { ...fakeBrowser.permissions, contains: holdsAccess },
    action: { setBadgeText: vi.fn(), setBadgeBackgroundColor: vi.fn() }
})

const net = {
    seriesUp: true,
    coverUp: true,
    blockedHost: "",
    cover: "https://reader.example/covers/lantern.jpg",
    ogTitle: "The Lantern Keeper's Oath",
    aniList: [] as unknown[],
    aniListStatus: 200,
    page: undefined as undefined | ((url: string) => Response),
    images: { answer: (_url: string): Response | undefined => undefined },
    calls: [] as string[],
    askedAt: [] as number[]
}
const image = (text: string) =>
    new Response(new Blob([text], { type: "image/jpeg" }), { headers: { "content-type": "image/jpeg" } })
const answer = (url: string): Response => {
    net.calls.push(url)
    if (url.startsWith("https://graphql.anilist.co") && net.aniListStatus !== 200) {
        return new Response("{}", { status: net.aniListStatus })
    }
    if (url.startsWith("https://graphql.anilist.co")) return Response.json({ data: { Page: { media: net.aniList } } })
    if (url.includes("/api/cover/find")) return Response.json({ coverUrl: null })
    if (net.blockedHost && url.includes(net.blockedHost)) throw new TypeError("Failed to fetch")
    const special = net.images.answer(url)
    if (special) return special
    if (/\.(jpg|png)|_next\/image/.test(url))
        return net.coverUp ? image(`img:${url}`) : new Response("no", { status: 403 })
    if (url.startsWith("https://reader.example/comics/")) {
        net.askedAt.push(Date.now())
        if (net.page) return net.page(url)
        if (!net.seriesUp) return new Response("Just a moment...", { status: 403 })
        return new Response(
            `<html><head><meta property="og:title" content="${net.ogTitle}"/><meta property="og:image" content="${net.cover}"/></head></html>`,
            { headers: { "content-type": "text/html" } }
        )
    }
    return new Response("", { status: 404 })
}
vi.stubGlobal("fetch", async (input: unknown) => {
    const url = String(input instanceof Request ? input.url : input)
    const res = answer(url)
    Object.defineProperty(res, "url", { value: url })
    return res
})

const { db } = await import("../../core/db/database")
const { draftProfileFromChapterPage, parseProfile } = await import("@amr/source-engine")
const { registerProfile } = await import("../sources/arch-sources")
const { clearSourceResponseCaches, resolveCoverFor, resolveMangaMetadata } = await import("../sources/sources")
const { backgroundWorkSettled, captureChapter, nameTitleFromTab } = await import("../on-page/capture")
const { libraryHandlers } = await import("./handlers")
const { backfillMangaGenres, checkUpdates } = await import("../updates/handlers")
const { applyRemoteItem } = await import("../account-sync/account-handlers")
const { toSyncItem } = await import("../account-sync/account")
const { COVER_ANSWER_MS, COVER_RETRY_MS } = await import("./cover-lookup")
const { updateCoverLookups } = await import("../../core/repositories/covers")
const { updateSettings } = await import("../../settings")

const ORIGIN = "https://reader.example"
const chapterUrl = (slug: string, n: number) => `${ORIGIN}/comics/${slug}/chapter-${n}`
const draft = draftProfileFromChapterPage({
    url: chapterUrl("lantern-keeper", 1),
    ogTitle: "The Lantern Keeper's Oath Chapter 1",
    ogImage: `${ORIGIN}/covers/lantern.jpg`,
    links: [{ href: chapterUrl("lantern-keeper", 1), text: "Chapter 1" }]
} as never)!
const parsed = parseProfile(draft.profile)
if (!parsed.ok) throw new Error(`draft rejected ${JSON.stringify(parsed)}`)
const SOURCE = parsed.profile.id
const idOf = (slug: string) => `${SOURCE}:manga:${slug}`

const title = (slug: string, name: string, extra: Partial<LibraryManga> = {}): LibraryManga => ({
    id: idOf(slug),
    title: name,
    normalizedTitle: name.toLowerCase(),
    sourceId: SOURCE,
    sourceMangaId: slug,
    mangaUrl: `${ORIGIN}/comics/${slug}`,
    sourceUrl: chapterUrl(slug, 1),
    authors: [],
    status: "unknown",
    addedAt: 1,
    updatedAt: 1,
    ...extra
})
const backfill = (mangaId?: string) =>
    libraryHandlers["library:covers:backfill"]!(
        { type: "library:covers:backfill", ...(mangaId ? { mangaId } : { automatic: true }) } as never,
        { sender: {} } as never
    )
const refreshCovers = () =>
    libraryHandlers["library:covers:backfill"]!({ type: "library:covers:backfill" } as never, { sender: {} } as never)
// Ages what the site last answered, as if that much time had passed.
const later = (ms: number) =>
    updateCoverLookups(({ answers, sources }) => {
        for (const answer of Object.values(answers)) answer.at -= ms
        for (const source of Object.values(sources)) if (source.pausedUntil) source.pausedUntil -= ms
    })
const media = (id: number, name: string) => ({
    id,
    title: { english: name },
    coverImage: { extraLarge: `https://s4.anilist.co/cover/bx${id}.jpg` }
})
const coverOf = async (slug: string) => (await db.manga.get(idOf(slug)))?.coverUrl
const seriesAsks = () => net.calls.filter(u => u.startsWith(`${ORIGIN}/comics/`)).length
const page = (tags: string, name = "Some Name") =>
    new Response(`<html><head><meta property="og:title" content="${name}"/>${tags}</head></html>`, {
        headers: { "content-type": "text/html" }
    })
const settle = backgroundWorkSettled
const imageOf = async (id: string) => (await db.covers.get(id))?.blob.text()

beforeEach(async () => {
    for (const level of ["warn", "debug", "info"] as const) vi.spyOn(console, level).mockImplementation(() => {})
    await Promise.all(db.tables.map(t => t.clear()))
    fakeBrowser.reset()
    clearSourceResponseCaches()
    executeScript.mockResolvedValue([])
    holdsAccess.mockReset()
    holdsAccess.mockResolvedValue(true)
    Object.assign(net, {
        seriesUp: true,
        coverUp: true,
        blockedHost: "",
        cover: `${ORIGIN}/covers/lantern.jpg`,
        ogTitle: "The Lantern Keeper's Oath",
        aniList: [],
        aniListStatus: 200,
        page: undefined,
        images: { answer: () => undefined },
        calls: []
    })
    registerProfile(parsed.profile)
    await updateSettings({ autoAdd: true, markReadOnVisit: true } as never)
})

describe("a title on an added site without a cover", () => {
    it("a first visit with the series page up saves the cover", async () => {
        await captureChapter(chapterUrl("lantern-keeper", 1))
        await settle()
        expect((await db.manga.get(idOf("lantern-keeper")))?.coverUrl).toBe(net.cover)
        expect(await imageOf(idOf("lantern-keeper"))).toBe(`img:${net.cover}`)
    })

    it("gets its cover later, once the series page answers", async () => {
        const slug = "lantern-keeper"
        net.seriesUp = false
        await captureChapter(chapterUrl(slug, 1))
        await settle()
        executeScript.mockResolvedValue([
            {
                result: {
                    url: chapterUrl(slug, 1),
                    ogTitle: "The Lantern Keeper's Oath Chapter 1",
                    docTitle: "The Lantern Keeper's Oath Chapter 1"
                }
            }
        ])
        await nameTitleFromTab(7, chapterUrl(slug, 1))
        expect((await db.manga.get(idOf(slug)))?.title).toBe("The Lantern Keeper's Oath")

        net.seriesUp = true
        clearSourceResponseCaches()
        net.calls = []
        for (const n of [2, 3, 4]) await captureChapter(chapterUrl(slug, n))
        await settle()
        await backfill()
        await backfillMangaGenres()
        const asked = net.calls.filter(u => u.startsWith(`${ORIGIN}/`))
        expect({ coverUrl: (await db.manga.get(idOf(slug)))?.coverUrl, askedSite: asked.length }).toEqual({
            coverUrl: net.cover,
            askedSite: expect.any(Number)
        })
    })

    it("imported, synced in or tracked before access: gets its cover on a visit or a cover pass", async () => {
        await db.manga.put(title("lantern-keeper", "The Lantern Keeper's Oath"))
        await captureChapter(chapterUrl("lantern-keeper", 2))
        await settle()
        await backfill()
        expect((await db.manga.get(idOf("lantern-keeper")))?.coverUrl).toBe(net.cover)
    })

    it("the cover lookup asks the site's series page", async () => {
        const where = { sourceId: SOURCE, sourceMangaId: "lantern-keeper", mangaUrl: `${ORIGIN}/comics/lantern-keeper` }
        expect((await resolveMangaMetadata(where))?.coverUrl).toBe(net.cover)
        expect(await resolveCoverFor(where)).toBe(net.cover)
    })
})

describe("a visit to a title that has a cover", () => {
    it("does not replace a good catalog cover with the site's stand-in image", async () => {
        const good = "https://s4.anilist.co/file/anilistcdn/media/manga/cover/large/bx1.jpg"
        // "Lantern Keeper" is the real name AND what the address says, so it counts as a placeholder name.
        await db.manga.put(title("lantern-keeper", "Lantern Keeper", { coverUrl: good }))
        await db.covers.put({
            mangaId: idOf("lantern-keeper"),
            blob: new Blob([`img:${good}`]),
            cachedAt: Date.now(),
            fetchedFrom: good
        })
        net.ogTitle = "Lantern Keeper"
        net.cover = `${ORIGIN}/images/no-image.png`
        await captureChapter(chapterUrl("lantern-keeper", 2))
        await settle()
        expect({
            coverUrl: (await db.manga.get(idOf("lantern-keeper")))?.coverUrl,
            image: await imageOf(idOf("lantern-keeper"))
        }).toEqual({ coverUrl: good, image: `img:${good}` })
    })

    it("does not swap the cover back and forth between the cover pass and each visit (site logo as og:image)", async () => {
        const logo = `${ORIGIN}/static/share-card.png`
        net.aniList = [media(1, "Lantern Keeper"), media(2, "Harbor Lights")]
        net.cover = logo
        const seen: (string | undefined)[] = []
        const look = async () => seen.push((await db.manga.get(idOf("lantern-keeper")))?.coverUrl)
        net.ogTitle = "Harbor Lights"
        await captureChapter(chapterUrl("harbor-lights", 1))
        await settle()
        net.ogTitle = "Lantern Keeper"
        for (let visit = 1; visit <= 3; visit++) {
            clearSourceResponseCaches()
            await captureChapter(chapterUrl("lantern-keeper", visit))
            await settle()
            await look()
            await backfill()
            await look()
        }
        expect(seen.slice(1)).toEqual(Array(5).fill("https://s4.anilist.co/cover/bx1.jpg"))
    }, 30_000)

    it("does not put an address the background cannot load over a working cover", async () => {
        const good = "https://s4.anilist.co/cover/bx1.jpg"
        await db.manga.put(title("lantern-keeper", "Lantern Keeper", { coverUrl: good }))
        net.ogTitle = "Lantern Keeper"
        net.coverUp = false
        await captureChapter(chapterUrl("lantern-keeper", 2))
        await settle()
        expect((await db.manga.get(idOf("lantern-keeper")))?.coverUrl).toBe(good)
    })
})

describe("the saved image follows the cover address", () => {
    it("a cover fixed on another device replaces the old image here", async () => {
        const wrong = `${ORIGIN}/covers/another-series.jpg`
        const right = `${ORIGIN}/covers/lantern.jpg`
        const row = title("lantern-keeper", "The Lantern Keeper's Oath", { coverUrl: wrong })
        await db.manga.put(row)
        await db.covers.put({ mangaId: row.id, blob: new Blob([`img:${wrong}`]), cachedAt: 1, fetchedFrom: wrong })
        await applyRemoteItem({ ...toSyncItem({ ...row, coverUrl: right }), clientUpdatedAt: Date.now() } as never)
        expect((await db.manga.get(row.id))?.coverUrl).toBe(right)
        await captureChapter(chapterUrl("lantern-keeper", 2))
        await settle()
        await backfill()
        await backfill()
        expect(await imageOf(row.id)).toBe(`img:${right}`)
    })

    it("keeps the old image and the new address while the new one cannot be downloaded", async () => {
        const wrong = `${ORIGIN}/covers/another-series.jpg`
        const right = `${ORIGIN}/covers/fixed.jpg`
        const row = title("lantern-keeper", "The Lantern Keeper's Oath", { coverUrl: right })
        await db.manga.put(row)
        await db.covers.put({ mangaId: row.id, blob: new Blob([`img:${wrong}`]), cachedAt: 1, fetchedFrom: wrong })
        net.coverUp = false
        await backfill()
        expect((await db.manga.get(row.id))?.coverUrl).toBe(right)
        expect(await imageOf(row.id)).toBe(`img:${wrong}`)
    })

    it("leaves an image saved before its address was recorded alone", async () => {
        const row = title("lantern-keeper", "The Lantern Keeper's Oath", { coverUrl: net.cover })
        await db.manga.put(row)
        await db.covers.put({ mangaId: row.id, blob: new Blob(["old"]), cachedAt: 1 })
        await backfill()
        expect(await imageOf(row.id)).toBe("old")
        expect(net.calls).toEqual([])
    })
})

describe("a catalog's own 'no image' picture", () => {
    it("is not saved as a cover", async () => {
        net.seriesUp = false
        net.aniList = [
            {
                id: 9,
                title: { english: "Quiet Baker" },
                coverImage: { extraLarge: "https://s4.anilist.co/file/anilistcdn/media/manga/cover/medium/default.jpg" }
            }
        ]
        await db.manga.put(title("qb", "Quiet Baker"))
        const seen: (string | undefined)[] = []
        for (let i = 0; i < 4; i++) {
            await backfill()
            seen.push((await db.manga.get(idOf("qb")))?.coverUrl)
        }
        expect(seen).toEqual([undefined, undefined, undefined, undefined])
    }, 20_000)
})

describe("the address in og:image", () => {
    it("is read as HTML, so &amp; is an ampersand", async () => {
        net.cover = `${ORIGIN}/_next/image?url=%2Fcovers%2Flantern.jpg&amp;w=1200&amp;q=75`
        await captureChapter(chapterUrl("lantern-keeper", 1))
        await settle()
        expect((await db.manga.get(idOf("lantern-keeper")))?.coverUrl).toBe(
            `${ORIGIN}/_next/image?url=%2Fcovers%2Flantern.jpg&w=1200&q=75`
        )
    })

    it("on the site's image host (cdn.) is kept", async () => {
        net.cover = "https://cdn.reader.example/covers/lantern.jpg"
        await captureChapter(chapterUrl("lantern-keeper", 1))
        await settle()
        expect((await db.manga.get(idOf("lantern-keeper")))?.coverUrl).toBe(net.cover)
    })

    it("is read from the series page even when the chapter page the site was added from has none", async () => {
        const bare = draftProfileFromChapterPage({
            url: chapterUrl("lantern-keeper", 1),
            ogTitle: "X Chapter 1",
            links: []
        } as never)!
        const p = parseProfile(bare.profile)
        if (!p.ok) throw new Error("bad")
        registerProfile(p.profile)
        await captureChapter(chapterUrl("lantern-keeper", 1))
        await settle()
        expect((await db.manga.get(idOf("lantern-keeper")))?.coverUrl).toBe(net.cover)
    })
})

describe("a cover on the site's image host, which the extension may not download from", () => {
    const CDN = "cdn.reader.example"
    const cover = `https://${CDN}/covers/lantern.jpg`
    const other = "https://s4.anilist.co/cover/bx1.jpg"
    beforeEach(() => {
        net.cover = cover
        net.blockedHost = CDN
        net.aniList = [{ id: 1, title: { english: "The Lantern Keeper's Oath" }, coverImage: { extraLarge: other } }]
        holdsAccess.mockImplementation(async ({ origins }) => !origins.some(origin => origin.includes(CDN)))
    })

    it("is saved by its address, and the failed download is quiet", async () => {
        await captureChapter(chapterUrl("lantern-keeper", 1))
        await settle()
        const row = await db.manga.get(idOf("lantern-keeper"))
        expect(row?.coverUrl).toBe(cover)
        expect(await imageOf(row!.id)).toBeUndefined()
    })

    it("stays as it is through a cover pass, with no access asked for", async () => {
        const request = vi.spyOn(fakeBrowser.permissions, "request").mockResolvedValue(true as never)
        await db.manga.put(title("lantern-keeper", "The Lantern Keeper's Oath", { coverUrl: cover }))
        for (let pass = 0; pass < 2; pass++) await backfill()
        expect((await db.manga.get(idOf("lantern-keeper")))?.coverUrl).toBe(cover)
        expect(request).not.toHaveBeenCalled()
    })

    it("is replaced by another cover the site names when the reader asks for this title", async () => {
        await db.manga.put(title("lantern-keeper", "The Lantern Keeper's Oath", { coverUrl: cover }))
        net.cover = `${ORIGIN}/covers/new.jpg`
        await backfill(idOf("lantern-keeper"))
        expect((await db.manga.get(idOf("lantern-keeper")))?.coverUrl).toBe(net.cover)
    })
})

describe("a site whose og:image is its logo, with titles no catalog has", () => {
    it("settles instead of saving and dropping the logo on every pass", async () => {
        net.cover = `${ORIGIN}/static/share-card.png`
        await db.manga.bulkPut([title("one-a", "Aaa Real Name"), title("two-b", "Bbb Real Name")])
        const seen: string[] = []
        for (let i = 0; i < 4; i++) {
            clearSourceResponseCaches()
            await backfill()
            seen.push((await db.manga.get(idOf("one-a")))?.coverUrl ? "logo" : "none")
        }
        expect(new Set(seen.slice(1)).size, seen.join(" > ")).toBe(1)
    }, 30_000)
})

describe("a cover pass that gets no answers", () => {
    it("does not delete a real cover that two names of one series share", async () => {
        const cover = `${ORIGIN}/covers/lantern.jpg`
        const rows = [
            title("lantern-keeper", "The Lantern Keeper's Oath", { coverUrl: cover }),
            title("lantern-keeper-colored", "The Lantern Keeper's Oath (Colored)", { coverUrl: cover })
        ]
        await db.manga.bulkPut(rows)
        await db.covers.bulkPut(
            rows.map(r => ({ mangaId: r.id, blob: new Blob([`img:${cover}`]), cachedAt: 1, fetchedFrom: cover }))
        )
        const online = globalThis.fetch
        vi.stubGlobal("fetch", async () => {
            throw new TypeError("Failed to fetch")
        })
        try {
            await backfill()
        } finally {
            vi.stubGlobal("fetch", online)
        }
        expect((await db.manga.get(rows[0]!.id))?.coverUrl).toBe(cover)
        expect(await imageOf(rows[0]!.id)).toBe(`img:${cover}`)
    })

    it("keeps a cover two different names share while the site is down, and drops it once every lookup answers", async () => {
        const shared = `${ORIGIN}/covers/shared.jpg`
        const rows = [
            title("romaji", "Akari no Chikai", { coverUrl: shared }),
            title("english", "Vow of Lanterns", { coverUrl: shared })
        ]
        await db.manga.bulkPut(rows)
        net.seriesUp = false
        await backfill()
        for (const row of rows) expect((await db.manga.get(row.id))?.coverUrl).toBe(shared)

        await later(COVER_RETRY_MS)
        net.seriesUp = true
        net.cover = shared
        clearSourceResponseCaches()
        await backfill()
        expect((await db.manga.get(rows[0]!.id))?.coverUrl).toBeUndefined()
    })

    it("stops asking a site that is down after a few failures", async () => {
        net.seriesUp = false
        await db.manga.bulkPut(Array.from({ length: 12 }, (_, i) => title(`t-${i}`, `Unlisted Story ${i}`)))
        await backfill()
        const asked = new Set(net.calls.filter(url => url.startsWith(`${ORIGIN}/comics/`)))
        expect(asked.size).toBe(3)
    }, 20_000)
})

describe("a cover on the site's image host while the series page is blocked", () => {
    const cover = "https://cdn.reader.example/covers/lantern.jpg"
    const block = () => {
        net.blockedHost = "cdn.reader.example"
        net.aniList = [media(1, "The Lantern Keeper's Oath")]
        holdsAccess.mockImplementation(async ({ origins }) => !origins.some(o => o.includes("cdn.")))
        net.seriesUp = false
    }
    it("is kept by a full pass", async () => {
        block()
        await db.manga.put(title("lantern-keeper", "The Lantern Keeper's Oath", { coverUrl: cover }))
        await backfill()
        expect(await coverOf("lantern-keeper")).toBe(cover)
    })

    it("is kept when the catalog answers with another series", async () => {
        block()
        net.aniList = [media(7, "Lantern")]
        await db.manga.put(title("lantern-keeper", "The Lantern Keeper's Oath", { coverUrl: cover }))
        await backfill()
        expect(await coverOf("lantern-keeper")).toBe(cover)
    })

    it("is kept by a lookup for this title alone", async () => {
        const cover = "https://cdn.reader.example/covers/lantern.jpg"
        net.blockedHost = "cdn.reader.example"
        net.seriesUp = false
        net.aniList = [media(1, "The Lantern Keeper's Oath")]
        holdsAccess.mockImplementation(async ({ origins }) => !origins.some(o => o.includes("cdn.")))
        await db.manga.put(title("lantern-keeper", "The Lantern Keeper's Oath", { coverUrl: cover }))
        await libraryHandlers["library:covers:backfill"]!(
            { type: "library:covers:backfill", mangaId: idOf("lantern-keeper") } as never,
            { sender: {} } as never
        )
        expect(await coverOf("lantern-keeper")).toBe(cover)
    })
})

describe("a catalog that gives no answer", () => {
    it("does not cost two names of one series the cover they share", async () => {
        const shared = `${ORIGIN}/covers/shared.jpg`
        net.cover = shared
        net.aniListStatus = 429
        await db.manga.bulkPut([
            title("romaji", "Akari no Chikai", { coverUrl: shared }),
            title("english", "Vow of Lanterns", { coverUrl: shared })
        ])
        await backfill()
        expect([await coverOf("romaji"), await coverOf("english")]).toEqual([shared, shared])
    }, 30_000)
})

describe("a cover address that other titles have too", () => {
    it("is taken again after the other name of the series was removed", async () => {
        const shared = `${ORIGIN}/covers/shared.jpg`
        net.cover = shared
        await db.manga.bulkPut([
            title("romaji", "Akari no Chikai", { coverUrl: shared }),
            title("english", "Vow of Lanterns", { coverUrl: shared })
        ])
        await backfill()
        await db.manga.delete(idOf("romaji"))
        net.ogTitle = "Vow of Lanterns"
        clearSourceResponseCaches()
        await captureChapter(chapterUrl("english", 2))
        await settle()
        await backfill()
        expect(await coverOf("english")).toBe(shared)
    })

    it("stays with the title that had it when a second name of the series is visited", async () => {
        const shared = `${ORIGIN}/covers/shared.jpg`
        net.cover = shared
        const row = title("romaji", "Akari no Chikai", { coverUrl: shared })
        await db.manga.put(row)
        await db.covers.put({
            mangaId: row.id,
            blob: new Blob([`img:${shared}`]),
            cachedAt: Date.now(),
            fetchedFrom: shared
        })
        net.aniList = [media(5, "Akari")]
        net.ogTitle = "Vow of Lanterns"
        await captureChapter(chapterUrl("vow", 1))
        await settle()
        await backfill()
        expect(await coverOf("romaji")).toBe(shared)
    })

    it("is kept by two seasons with the same art", async () => {
        const shared = `${ORIGIN}/covers/nw.jpg`
        net.cover = shared
        await db.manga.bulkPut([
            title("nw2", "Night Walker Season 2", { coverUrl: shared }),
            title("nw3", "Night Walker Season 3", { coverUrl: shared })
        ])
        await backfill()
        expect([await coverOf("nw2"), await coverOf("nw3")]).toEqual([shared, shared])
    })

    it("is a logo also when the names of the two series start alike", async () => {
        const logo = `${ORIGIN}/static/share-card.png`
        net.cover = logo
        await db.manga.bulkPut([
            title("dragon", "Dragon", { coverUrl: logo }),
            title("dragon-slayer", "Dragon Slayer", { coverUrl: logo })
        ])
        await backfill()
        expect([await coverOf("dragon"), await coverOf("dragon-slayer")]).toEqual([undefined, undefined])
    })

    it("is told by its image when a logo has a new address on every page", async () => {
        let n = 0
        net.page = url =>
            page(
                `<meta property="og:image" content="${ORIGIN}/static/logo.png?t=${++n}"/>`,
                url.endsWith("one-a") ? "Aaa Real" : "Bbb Real"
            )
        const real = globalThis.fetch
        vi.stubGlobal("fetch", async (input: unknown) => {
            const url = String(input)
            if (!url.includes("logo.png")) return real(input as never)
            net.calls.push(url)
            const r = image("same logo bytes")
            Object.defineProperty(r, "url", { value: url })
            return r
        })
        try {
            await db.manga.bulkPut([title("one-a", "Aaa Real"), title("two-b", "Bbb Real")])
            const seen: string[] = []
            for (let i = 0; i < 6; i++) {
                clearSourceResponseCaches()
                await backfill()
                seen.push((await coverOf("one-a")) ? "logo" : "none")
            }
            expect(new Set(seen.slice(2)).size, seen.join(" > ")).toBe(1)
        } finally {
            vi.stubGlobal("fetch", real)
        }
    }, 30_000)
})

describe("how often a site is asked for covers", () => {
    const visits = async (n: number) => {
        for (let i = 1; i <= n; i++) {
            clearSourceResponseCaches() // a chapter read takes longer than the one minute cache
            await captureChapter(chapterUrl("lantern-keeper", i))
            await settle()
        }
    }
    it("a few times at most over ten chapters of a title it has no cover for", async () => {
        net.page = () => page("", "The Lantern Keeper's Oath")
        await db.manga.put(title("lantern-keeper", "The Lantern Keeper's Oath"))
        await visits(10)
        expect(seriesAsks()).toBeLessThanOrEqual(3)
    }, 30_000)

    it("a few times at most over ten chapters when all it names is a logo", async () => {
        net.cover = `${ORIGIN}/static/share-card.png`
        await db.manga.bulkPut([
            title("lantern-keeper", "The Lantern Keeper's Oath"),
            title("other", "Harbor Lights", { coverUrl: net.cover })
        ])
        await visits(10)
        expect(seriesAsks()).toBeLessThanOrEqual(3)
    }, 30_000)

    it("not again in the metadata pass after a few failures", async () => {
        net.seriesUp = false
        await db.manga.bulkPut(Array.from({ length: 12 }, (_, i) => title(`t-${i}`, `Unlisted Story ${i}`)))
        await backfillMangaGenres()
        expect(new Set(net.calls.filter(u => u.startsWith(`${ORIGIN}/comics/`))).size).toBeLessThanOrEqual(3)
    }, 60_000)

    it("once a day for covers on an image host without access, and never the host itself", async () => {
        net.blockedHost = "cdn.reader.example"
        holdsAccess.mockImplementation(async ({ origins }) => !origins.some(o => o.includes("cdn.")))
        net.page = url =>
            page(`<meta property="og:image" content="https://cdn.reader.example/covers/${url.split("/").pop()}.jpg"/>`)
        await db.manga.bulkPut(
            Array.from({ length: 10 }, (_, i) =>
                title(`t-${i}`, `Unlisted Story ${i}`, { coverUrl: `https://cdn.reader.example/covers/t-${i}.jpg` })
            )
        )
        for (let p = 0; p < 3; p++) {
            clearSourceResponseCaches()
            await backfill()
        }
        expect({ series: seriesAsks(), cdn: net.calls.filter(u => u.includes("cdn.reader")).length }).toEqual({
            series: 10,
            cdn: 0
        })
    }, 60_000)

    it("not again soon after it asks to slow down", async () => {
        net.page = () => new Response("slow down", { status: 429 })
        await db.manga.put(title("lantern-keeper", "The Lantern Keeper's Oath"))
        for (let i = 1; i <= 3; i++) {
            clearSourceResponseCaches()
            await captureChapter(chapterUrl("lantern-keeper", i))
            await settle()
        }
        expect(seriesAsks()).toBe(1)
    }, 30_000)

    it("again once a day has passed, as the cover may be there by now", async () => {
        net.page = () => page("", "The Lantern Keeper's Oath")
        await db.manga.put(title("lantern-keeper", "The Lantern Keeper's Oath"))
        await visits(2)
        expect(seriesAsks()).toBe(1)
        await later(COVER_ANSWER_MS)
        net.page = undefined
        await visits(1)
        expect(await coverOf("lantern-keeper")).toBe(net.cover)
    })
})

describe("a cover changed elsewhere to an address on a host without access", () => {
    it("is not hidden behind the old image", async () => {
        net.blockedHost = "cdn.reader.example"
        holdsAccess.mockImplementation(async ({ origins }) => !origins.some(o => o.includes("cdn.")))
        const wrong = `${ORIGIN}/covers/another-series.jpg`
        const right = "https://cdn.reader.example/covers/lantern.jpg"
        const row = title("lantern-keeper", "The Lantern Keeper's Oath", { coverUrl: wrong })
        await db.manga.put(row)
        await db.covers.put({ mangaId: row.id, blob: new Blob([`img:${wrong}`]), cachedAt: 1, fetchedFrom: wrong })
        await applyRemoteItem({ ...toSyncItem({ ...row, coverUrl: right }), clientUpdatedAt: Date.now() } as never)
        for (let i = 0; i < 3; i++) await backfill()
        // The pages show the saved image when there is one, else the address (coverSrcs[id] ?? coverUrl).
        expect((await imageOf(row.id)) ?? (await coverOf("lantern-keeper"))).not.toBe(`img:${wrong}`)
    })
})

describe("the og:image tag", () => {
    it.each([
        ["an extra attribute", `<meta property="og:image" itemprop="image" content="${ORIGIN}/covers/a.jpg"/>`],
        ["single quotes", `<meta property='og:image' content='${ORIGIN}/covers/a.jpg'/>`],
        ["content first", `<meta content="${ORIGIN}/covers/a.jpg" property="og:image"/>`]
    ])("is read with %s", async (_n, tag) => {
        net.page = () => page(tag)
        expect(await resolveCoverFor({ sourceId: SOURCE, sourceMangaId: "a", mangaUrl: `${ORIGIN}/comics/a` })).toBe(
            `${ORIGIN}/covers/a.jpg`
        )
    })

    it("may hold an apostrophe, also for a profile saved without a cover pattern", async () => {
        const { coverPattern: _drop, ...series } = parsed.profile.series
        registerProfile({ ...parsed.profile, series } as never)
        net.page = () => page(`<meta property="og:image" content="${ORIGIN}/covers/keeper's-oath.jpg"/>`)
        expect(await resolveCoverFor({ sourceId: SOURCE, sourceMangaId: "a", mangaUrl: `${ORIGIN}/comics/a` })).toBe(
            `${ORIGIN}/covers/keeper's-oath.jpg`
        )
    })

    it("is refused when the address is longer than the account takes", async () => {
        net.cover = `${ORIGIN}/covers/lantern.jpg?sig=${"a".repeat(2100)}`
        await captureChapter(chapterUrl("lantern-keeper", 1))
        await settle()
        const row = (await db.manga.get(idOf("lantern-keeper")))!
        expect(row.coverUrl).toBeUndefined()
        expect(toSyncItem(row).coverUrl).toBeNull()
    })

    it("may name a file after its size", async () => {
        net.cover = `${ORIGIN}/manga/lantern-keeper/300x400.jpg`
        await captureChapter(chapterUrl("lantern-keeper", 1))
        await settle()
        expect(await coverOf("lantern-keeper")).toBe(net.cover)
    })

    it("is read in little time from a page full of unclosed tags", async () => {
        const { coverPattern: _drop, ...series } = parsed.profile.series
        registerProfile({ ...parsed.profile, series } as never)
        const took: number[] = []
        for (const n of [100, 200, 400]) {
            clearSourceResponseCaches()
            net.page = () =>
                new Response(`<meta property="og:image" `.repeat(n), { headers: { "content-type": "text/html" } })
            const t = cpuMs()
            await resolveCoverFor({ sourceId: SOURCE, sourceMangaId: "a", mangaUrl: `${ORIGIN}/comics/a` })
            took.push(Math.round(cpuMs() - t))
        }
        expect(took[2], took.join(" > ")).toBeLessThan(200)
    }, 60_000)
})

describe("storage failures and races", () => {
    it("a title removed while its cover downloads is not recreated", async () => {
        await db.manga.put(title("lantern-keeper", "The Lantern Keeper's Oath"))
        const real = globalThis.fetch
        vi.stubGlobal("fetch", async (input: unknown) => {
            await db.manga.delete(idOf("lantern-keeper"))
            return real(input as never)
        })
        try {
            await backfill()
        } finally {
            vi.stubGlobal("fetch", real)
        }
        expect(await db.manga.count()).toBe(0)
        expect(await db.covers.count()).toBe(0)
    })

    it("a logo settles when storage is full", async () => {
        net.cover = `${ORIGIN}/static/share-card.png`
        const set = vi.spyOn(fakeBrowser.storage.local, "set").mockRejectedValue(new Error("QuotaExceeded"))
        await db.manga.bulkPut([title("one-a", "Aaa Real Name"), title("two-b", "Bbb Real Name")])
        const seen: string[] = []
        for (let i = 0; i < 5; i++) {
            clearSourceResponseCaches()
            await backfill()
            seen.push((await coverOf("one-a")) ? "logo" : "none")
        }
        set.mockRestore()
        expect(new Set(seen.slice(1)).size, seen.join(" > ")).toBe(1)
    }, 30_000)

    it("an image that cannot be saved leaves the address, and is fetched at the next pass", async () => {
        await db.manga.put(title("lantern-keeper", "The Lantern Keeper's Oath"))
        const put = vi.spyOn(db.covers, "put").mockRejectedValue(new Error("QuotaExceeded") as never)
        await captureChapter(chapterUrl("lantern-keeper", 1))
        await settle()
        put.mockRestore()
        await backfill()
        expect(await coverOf("lantern-keeper")).toBe(net.cover)
        expect(await imageOf(idOf("lantern-keeper"))).toBe(`img:${net.cover}`)
    })

    it.each([404, 429, 500])(
        "a saved cover stays when the series page answers %i",
        async status => {
            const good = `${ORIGIN}/covers/lantern.jpg`
            const row = title("lantern-keeper", "The Lantern Keeper's Oath", { coverUrl: good })
            await db.manga.put(row)
            await db.covers.put({ mangaId: row.id, blob: new Blob(["x"]), cachedAt: 1, fetchedFrom: good })
            net.page = () => new Response("no", { status })
            net.aniList = [media(1, "The Lantern Keeper's Oath")]
            await captureChapter(chapterUrl("lantern-keeper", 1))
            await settle()
            await backfill()
            expect(await coverOf("lantern-keeper")).toBe(good)
        },
        20_000
    )
})

const byPage = (f: (slug: string) => string, names: Record<string, string> = {}) => {
    net.page = url => {
        const slug = url.split("/").pop()!
        return page(`<meta property="og:image" content="${f(slug)}"/>`, names[slug] ?? slug)
    }
}

describe("a cover the site is asked about", () => {
    const cover = `${ORIGIN}/covers/old.jpg`
    const catalog = "https://s4.anilist.co/cover/bx1.jpg"
    const goneImage = (status: number) => {
        net.aniList = [media(1, "The Lantern Keeper's Oath")]
        vi.spyOn(net.images, "answer").mockImplementation(url =>
            url === cover ? new Response("gone", { status }) : undefined
        )
    }

    it.each([404, 410])(
        "gives way to the catalog's when its address is gone (%i) and the site has none",
        async status => {
            goneImage(status)
            net.page = () => page("")
            await db.manga.put(title("lantern-keeper", "The Lantern Keeper's Oath", { coverUrl: cover }))
            await backfill()
            expect(await coverOf("lantern-keeper")).toBe(catalog)
        }
    )

    it.each([403, 429, 500])("is kept when its host answers %i and the site has none", async status => {
        goneImage(status)
        net.page = () => page("")
        await db.manga.put(title("lantern-keeper", "The Lantern Keeper's Oath", { coverUrl: cover }))
        await backfill()
        expect(await coverOf("lantern-keeper")).toBe(cover)
    })

    it.each([404, 410])("gives way to the catalog's when the series page is gone too (%i)", async status => {
        goneImage(404)
        net.page = () => new Response("gone", { status })
        await db.manga.put(title("lantern-keeper", "The Lantern Keeper's Oath", { coverUrl: cover }))
        await backfill()
        expect(await coverOf("lantern-keeper")).toBe(catalog)
    })

    it("is asked about once a day when its address is gone and the site still names it", async () => {
        goneImage(404)
        net.aniList = []
        net.cover = cover
        await db.manga.put(title("lantern-keeper", "The Lantern Keeper's Oath", { coverUrl: cover }))
        for (let pass = 0; pass < 6; pass++) {
            await backfill()
            await later(3_600_000)
            clearSourceResponseCaches()
        }
        expect(net.calls.filter(url => url.startsWith(`${ORIGIN}/comics/`)).length).toBeLessThanOrEqual(2)
    }, 30_000)

    // weeb.ltd's cover route answers 404 for a cover that is gone and for one it cannot reach.
    it.each([
        ["the same one", "/covers/a/b.jpg", "/covers/a/b.jpg"],
        ["none", undefined, "/covers/a/b.jpg"],
        ["one on its own site", `${ORIGIN}/covers/lantern.jpg`, `${ORIGIN}/covers/lantern.jpg`],
        ["a newer one on the same host", "/covers/a/new.jpg", "/covers/a/new.jpg"]
    ])(
        "that loads through weeb.ltd and gets a 404 there, with the source naming %s",
        async (_name, named, expected) => {
            const { PROXIED_COVER_HOSTS } = await import("./cover-crossorigin")
            const { sourceRegistry } = await import("@amr/sources")
            const address = (path: string | undefined) =>
                path && new URL(path, `https://${PROXIED_COVER_HOSTS[0]}`).href
            net.aniList = [media(1, "The Lantern Keeper's Oath")]
            vi.spyOn(net.images, "answer").mockImplementation(url =>
                url.includes("/api/cover?u=") && !url.includes("new.jpg")
                    ? new Response("no", { status: 404 })
                    : undefined
            )
            sourceRegistry.upsert({
                manifest: { id: "official", domains: [], requestRateLimit: { requests: 50, intervalMs: 1000 } },
                resolveCover: async () => address(named)
            } as never)
            const coverUrl = address("/covers/a/b.jpg")!
            await db.manga.put(title("lantern-keeper", "The Lantern Keeper's Oath", { coverUrl, sourceId: "official" }))
            await backfill()
            sourceRegistry.unregister("official")
            expect(await coverOf("lantern-keeper")).toBe(address(expected))
        }
    )

    it("that loads through weeb.ltd and is gone gives way to the catalog's when the reader asks", async () => {
        const { PROXIED_COVER_HOSTS } = await import("./cover-crossorigin")
        const coverUrl = `https://${PROXIED_COVER_HOSTS[0]}/covers/a/b.jpg`
        net.aniList = [media(1, "The Lantern Keeper's Oath")]
        net.page = () => page("", "The Lantern Keeper's Oath")
        vi.spyOn(net.images, "answer").mockImplementation(url =>
            url.includes("/api/cover?u=") ? new Response("no", { status: 404 }) : undefined
        )
        await db.manga.put(title("lantern-keeper", "The Lantern Keeper's Oath", { coverUrl }))
        await backfill()
        expect(await coverOf("lantern-keeper")).toBe(coverUrl)
        await refreshCovers()
        expect(await coverOf("lantern-keeper")).toBe(catalog)
    })

    it.each([404, 410])("that two names of one series share stays when the series page is gone (%i)", async status => {
        net.page = () => new Response("gone", { status })
        const shared = `${ORIGIN}/covers/shared.jpg`
        await db.manga.bulkPut([
            title("night-walker", "Night Walker", { coverUrl: shared }),
            title("yoru-no-tabi", "Yoru no Tabi", { coverUrl: shared })
        ])
        await backfill()
        expect([await coverOf("night-walker"), await coverOf("yoru-no-tabi")]).toEqual([shared, shared])
    })

    it("is kept when its address is gone but the site gives no answer", async () => {
        goneImage(404)
        net.seriesUp = false
        await db.manga.put(title("lantern-keeper", "The Lantern Keeper's Oath", { coverUrl: cover }))
        await backfill()
        expect(await coverOf("lantern-keeper")).toBe(cover)
    })

    it("gives way to another one the site names when its address is gone", async () => {
        goneImage(404)
        await db.manga.put(title("lantern-keeper", "The Lantern Keeper's Oath", { coverUrl: cover }))
        await backfill()
        expect(await coverOf("lantern-keeper")).toBe(net.cover)
    })

    it("is kept when it is a catalog's and only that host is down", async () => {
        net.blockedHost = "anilist.co/cover"
        await db.manga.put(title("lantern-keeper", "The Lantern Keeper's Oath", { coverUrl: catalog }))
        await refreshCovers()
        expect(await coverOf("lantern-keeper")).toBe(catalog)
    })

    it("is kept while the whole site is down, also when its image is not saved here", async () => {
        const good = `${ORIGIN}/covers/lantern.jpg`
        net.blockedHost = "reader.example"
        net.aniList = [media(1, "The Lantern Keeper's Oath")]
        await db.manga.put(title("lantern-keeper", "The Lantern Keeper's Oath", { coverUrl: good }))
        await backfill()
        expect(await coverOf("lantern-keeper")).toBe(good)
    })
})

describe("a dead cover on a host without access", () => {
    beforeEach(() => {
        net.blockedHost = "cdn.reader.example"
        holdsAccess.mockImplementation(
            async ({ origins }) => !origins.some(o => o.includes("cdn.") || o.includes("dead."))
        )
    })

    it("gives way to the new cover the site names", async () => {
        await db.manga.put(
            title("lantern-keeper", "The Lantern Keeper's Oath", {
                coverUrl: "https://cdn.reader.example/covers/old.jpg"
            })
        )
        for (let i = 0; i < 4; i++) {
            await backfill()
            await later(COVER_ANSWER_MS)
            clearSourceResponseCaches()
        }
        expect(await coverOf("lantern-keeper")).toBe(net.cover)
    })

    it("gives way to a new address on that host too", async () => {
        net.cover = "https://cdn.reader.example/covers/new.jpg"
        await db.manga.put(
            title("lantern-keeper", "The Lantern Keeper's Oath", {
                coverUrl: "https://cdn.reader.example/covers/old.jpg"
            })
        )
        await backfill()
        expect(await coverOf("lantern-keeper")).toBe(net.cover)
    })

    it("stays when the site names the same picture on another of its image hosts, until the reader asks", async () => {
        holdsAccess.mockImplementation(async ({ origins }) => !origins.some(o => o.includes("cdn")))
        const on = (host: number) => `https://cdn${host}.reader.example/covers/a.jpg`
        let host = 1
        net.page = () => page(`<meta property="og:image" content="${on(host)}"/>`, "The Lantern Keeper's Oath")
        await db.manga.put(title("lantern-keeper", "The Lantern Keeper's Oath"))
        for (let day = 0; day < 4; day++) {
            await backfill()
            expect(await coverOf("lantern-keeper")).toBe(on(1))
            host = 3 - host
            await later(COVER_ANSWER_MS)
            clearSourceResponseCaches()
        }
        host = 2
        await refreshCovers()
        expect(await coverOf("lantern-keeper")).toBe(on(2))
    })

    const daily = async (count: number) => {
        const seen: unknown[] = []
        for (let day = 0; day < count; day++) {
            await backfill()
            seen.push(await coverOf("lantern-keeper"))
            await later(COVER_ANSWER_MS)
            clearSourceResponseCaches()
        }
        return seen
    }

    it("gives way to the same path on another image host once the site has kept naming it", async () => {
        holdsAccess.mockImplementation(async ({ origins }) => !origins.some(o => o.includes("cdn")))
        const old = "https://cdn1.reader.example/covers/a.jpg"
        net.cover = "https://cdn2.reader.example/covers/a.jpg"
        await db.manga.put(title("lantern-keeper", "The Lantern Keeper's Oath", { coverUrl: old }))
        expect(await daily(4)).toEqual([old, old, net.cover, net.cover])
    })

    it("stays when only the query of the address changes each time", async () => {
        let asks = 0
        net.page = () =>
            page(
                `<meta property="og:image" content="https://cdn.reader.example/covers/a.jpg?t=${++asks}"/>`,
                "The Lantern Keeper's Oath"
            )
        await db.manga.put(title("lantern-keeper", "The Lantern Keeper's Oath"))
        expect(new Set(await daily(5)).size).toBe(1)
        expect(asks).toBe(5)
    })

    it("gives way to the catalog's when its host is not the site's, as in an imported list", async () => {
        net.blockedHost = "dead.example"
        net.seriesUp = false
        net.aniList = [media(1, "The Lantern Keeper's Oath")]
        await db.manga.put(
            title("lantern-keeper", "The Lantern Keeper's Oath", { coverUrl: "https://dead.example/covers/old.jpg" })
        )
        for (let i = 0; i < 4; i++) {
            await backfill()
            await later(COVER_ANSWER_MS)
        }
        expect(await coverOf("lantern-keeper")).toBe("https://s4.anilist.co/cover/bx1.jpg")
    })
})

describe("a site that can be read again", () => {
    it("gives covers to titles that were here before the site was added", async () => {
        const { sourceRegistry } = await import("@amr/sources")
        sourceRegistry.unregister(SOURCE)
        await db.manga.put(title("lantern-keeper", "The Lantern Keeper's Oath"))
        await backfill()
        registerProfile(parsed.profile)
        await captureChapter(chapterUrl("lantern-keeper", 2))
        await settle()
        await backfill()
        expect(await coverOf("lantern-keeper")).toBe(net.cover)
    })

    it("is asked at once when the reader refreshes the covers", async () => {
        await db.manga.put(title("lantern-keeper", "The Lantern Keeper's Oath"))
        net.page = () => page("", "The Lantern Keeper's Oath")
        await backfill()
        net.page = undefined
        clearSourceResponseCaches()
        await backfill()
        expect(await coverOf("lantern-keeper")).toBeUndefined()
        await refreshCovers()
        expect(await coverOf("lantern-keeper")).toBe(net.cover)
    })
})

describe("a picture refused because other titles have it", () => {
    it("is not downloaded again on every visit", async () => {
        const real = globalThis.fetch
        let downloads = 0
        vi.stubGlobal("fetch", async (input: unknown) => {
            const url = String(input)
            if (!url.includes("/og/")) return real(input as never)
            downloads++
            const r = image("same logo bytes")
            Object.defineProperty(r, "url", { value: url })
            return r
        })
        byPage(slug => `${ORIGIN}/og/${slug}.png`, { one: "Aaa Real", two: "Bbb Real" })
        try {
            await db.manga.bulkPut([title("one", "Aaa Real"), title("two", "Bbb Real")])
            await captureChapter(chapterUrl("one", 1))
            await settle()
            downloads = 0
            for (let i = 1; i <= 10; i++) {
                await captureChapter(chapterUrl("two", i))
                await settle()
            }
        } finally {
            vi.stubGlobal("fetch", real)
        }
        expect(await coverOf("two")).toBeUndefined()
        expect(downloads).toBeLessThanOrEqual(2)
    }, 30_000)
})

describe("a large library", () => {
    it("is judged quickly when half of it has one logo", async () => {
        const logo = `${ORIGIN}/static/share-card.png`
        const { suspectCoverIds } = await import("./cover-fill")
        const rows = Array.from({ length: 2000 }, (_, i) =>
            title(`n-${i}`, `Story number ${i} of the long shelf`, i < 1000 ? { coverUrl: logo } : {})
        )
        await updateCoverLookups(({ answers }) => {
            for (const r of rows.slice(0, 1000)) answers[`${SOURCE}:${r.sourceMangaId}`] = { at: Date.now(), url: logo }
        })
        const { coverAddresses } = await import("./cover-fill")
        const start = cpuMs()
        expect((await suspectCoverIds(rows)).size).toBe(1000)
        const addresses = await coverAddresses(rows)
        for (const row of rows) expect(addresses.isShared(row, logo)).toBe(true)
        expect(cpuMs() - start).toBeLessThan(1000)
    }, 120_000)
})

describe("a site is asked for covers by the rules of the update check", () => {
    const slugs = ["one", "two", "three", "four"]
    const addTitles = () => db.manga.bulkPut(slugs.map(slug => title(slug, `Title ${slug}`)))
    const gaps = () => net.askedAt.slice(1).map((at, i) => at - net.askedAt[i]!)
    const pausedUntil = async () => {
        const { updateHostBackoff = {} } = await fakeBrowser.storage.local.get("updateHostBackoff")
        return Object.keys(updateHostBackoff as object).sort()
    }

    beforeEach(() => {
        net.askedAt = []
        net.page = () => page("")
    })

    it("two seconds apart, also when the genre pass asks the site at the same time", async () => {
        await addTitles()
        await Promise.all([backfill(), backfillMangaGenres()])
        expect(net.askedAt.length).toBeGreaterThanOrEqual(slugs.length)
        expect(Math.min(...gaps())).toBeGreaterThanOrEqual(1990)
    })

    it("two seconds apart, also while an update check asks the site for its lists", async () => {
        await addTitles()
        // What is asked for a cover answers for the list too, so the check gets titles of its own.
        const others = ["five", "six", "seven", "eight"]
        await db.manga.bulkPut(others.map(slug => title(slug, `Title ${slug}`, { coverUrl: `${ORIGIN}/${slug}.jpg` })))
        await db.covers.bulkPut(others.map(slug => ({ mangaId: idOf(slug), blob: new Blob(["x"]), cachedAt: 1 })))
        await db.sourceLinks.bulkPut(
            others.map(slug => ({
                id: `${idOf(slug)}:link`,
                mangaId: idOf(slug),
                sourceId: SOURCE,
                sourceMangaId: slug,
                url: `${ORIGIN}/comics/${slug}`,
                primary: true
            })) as never
        )
        await Promise.all([backfill(), checkUpdates(undefined, others.map(idOf))])
        expect(net.askedAt.length).toBeGreaterThanOrEqual(slugs.length + others.length)
        expect(Math.min(...gaps())).toBeGreaterThanOrEqual(1990)
    })

    it("not at all while the site wants to be left alone, unless the reader waits on the one title", async () => {
        await addTitles()
        await fakeBrowser.storage.local.set({
            updateHostBackoff: { "reader.example": { until: Date.now() + 3_600_000, failures: 1 } }
        })
        await backfill()
        await refreshCovers()
        expect(net.askedAt).toEqual([])
        await backfill(idOf("one"))
        expect(net.askedAt).toHaveLength(1)
    })

    it("and what it answers a cover request with holds for the update check", async () => {
        await addTitles()
        net.page = () => new Response("", { status: 429, headers: { "retry-after": "600" } })
        await backfill()
        expect(net.askedAt).toHaveLength(1)
        expect(await pausedUntil()).toEqual(["reader.example", `source:${SOURCE}`])
    })
})
