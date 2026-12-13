import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../../core/db/database"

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
    calls: [] as string[]
}
const image = (text: string) =>
    new Response(new Blob([text], { type: "image/jpeg" }), { headers: { "content-type": "image/jpeg" } })
const answer = (url: string): Response => {
    net.calls.push(url)
    if (url.startsWith("https://graphql.anilist.co")) return Response.json({ data: { Page: { media: net.aniList } } })
    if (url.includes("/api/cover/find")) return Response.json({ coverUrl: null })
    if (net.blockedHost && url.includes(net.blockedHost)) throw new TypeError("Failed to fetch")
    if (/\.(jpg|png)|_next\/image/.test(url))
        return net.coverUp ? image(`img:${url}`) : new Response("no", { status: 403 })
    if (url.startsWith("https://reader.example/comics/")) {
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
const { captureChapter, nameTitleFromTab } = await import("../on-page/capture")
const { libraryHandlers } = await import("./handlers")
const { backfillMangaGenres } = await import("../updates/handlers")
const { applyRemoteItem } = await import("../account-sync/account-handlers")
const { toSyncItem } = await import("../account-sync/account")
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
const backfill = () =>
    libraryHandlers["library:covers:backfill"]!({ type: "library:covers:backfill" } as never, { sender: {} } as never)
const settle = () => new Promise(r => setTimeout(r, 60))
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
        const media = (id: number, name: string) => ({
            id,
            title: { english: name },
            coverImage: { extraLarge: `https://s4.anilist.co/cover/bx${id}.jpg` }
        })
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

    it("is replaced once the site itself names another cover", async () => {
        await db.manga.put(title("lantern-keeper", "The Lantern Keeper's Oath", { coverUrl: cover }))
        net.cover = `${ORIGIN}/covers/new.jpg`
        await backfill()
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
