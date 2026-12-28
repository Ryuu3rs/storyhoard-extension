import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../../core/db/database"
import { moveClockTo, skipPauses } from "../../test-support/skip-pauses"

// Until 0.35.1 a title took the cover of whichever series AniList ranked first for its name. The cover pass looks at
// such covers again. Only the network is faked.
skipPauses(2000)

vi.mock("../updates/chapter-cache", () => ({ scheduleChapterListRefresh: vi.fn() }))
vi.stubGlobal("browser", {
    ...fakeBrowser,
    scripting: { executeScript: async () => [] },
    permissions: { ...fakeBrowser.permissions, contains: async () => true },
    action: { setBadgeText: vi.fn(), setBadgeBackgroundColor: vi.fn() }
})

type Entry = { id: number; title: { english: string }; synonyms?: string[]; coverImage: { extraLarge: string } }
const coverOfEntry = (id: number) => `https://s4.anilist.co/file/anilistcdn/media/manga/cover/large/bx${id}-aB3.jpg`
const entry = (id: number, name: string, synonyms: string[] = []): Entry => ({
    id,
    title: { english: name },
    synonyms,
    coverImage: { extraLarge: coverOfEntry(id) }
})

const net = {
    entries: [] as Entry[],
    aniListStatus: 200,
    aniListAsks: [] as string[],
    siteAsks: 0,
    siteStatus: 200,
    siteCover: "",
    imageStatus: 200,
    onAniList: async () => {}
}
const SITE = "https://reader.example"
vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    const answer = async (): Promise<Response> => {
        if (url.startsWith("https://graphql.anilist.co")) {
            const { search = "", id } = (
                JSON.parse(String(init?.body)) as { variables: { search?: string; id?: number } }
            ).variables
            net.aniListAsks.push(search)
            await net.onAniList()
            if (net.aniListStatus !== 200) return new Response("{}", { status: net.aniListStatus })
            const held = net.entries.filter(media => media.id === id)
            return Response.json({ data: { Page: { media: net.entries }, held: { media: held } } })
        }
        if (url.includes("/api/cover/find")) return Response.json({ coverUrl: null })
        if (/\.(jpg|png)$/.test(url)) {
            if (net.imageStatus !== 200) return new Response("", { status: net.imageStatus })
            const image = new Blob([`img:${url}`], { type: "image/jpeg" })
            return new Response(image, { headers: { "content-type": "image/jpeg" } })
        }
        if (url.startsWith(`${SITE}/comics/`)) {
            net.siteAsks++
            if (net.siteStatus !== 200) return new Response("Just a moment...", { status: net.siteStatus })
            const image = net.siteCover && `<meta property="og:image" content="${net.siteCover}"/>`
            return new Response(`<html><head><meta property="og:title" content="A Name"/>${image}</head></html>`, {
                headers: { "content-type": "text/html" }
            })
        }
        return new Response("", { status: 404 })
    }
    return Object.defineProperty(await answer(), "url", { value: url })
})
const wide = new Set<string>()
vi.stubGlobal("createImageBitmap", async (blob: Blob) => ({
    ...(wide.has((await blob.text()).slice("img:".length))
        ? { width: 1200, height: 630 }
        : { width: 400, height: 580 }),
    close: () => {}
}))

const { db } = await import("../../core/db/database")
const { formerIdsUnder } = await import("../../core/repositories/former-ids")
const { draftProfileFromChapterPage, parseProfile } = await import("@amr/source-engine")
const { registerProfile } = await import("../sources/arch-sources")
const { clearSourceResponseCaches } = await import("../sources/sources")
const { libraryHandlers } = await import("./handlers")

const chapterUrl = (slug: string) => `${SITE}/comics/${slug}/chapter-1`
const parsed = parseProfile(
    draftProfileFromChapterPage({
        url: chapterUrl("lantern-keeper"),
        ogTitle: "The Lantern Keeper's Oath Chapter 1",
        ogImage: `${SITE}/covers/lantern.jpg`,
        links: [{ href: chapterUrl("lantern-keeper"), text: "Chapter 1" }]
    } as never)!.profile
)
if (!parsed.ok) throw new Error(`draft rejected ${JSON.stringify(parsed)}`)
const SOURCE = parsed.profile.id

const NAME = "Quiet Baker"
const title = (slug: string, extra: Partial<LibraryManga> = {}): LibraryManga => ({
    id: `${SOURCE}:manga:${slug}`,
    title: NAME,
    normalizedTitle: NAME.toLowerCase(),
    sourceId: SOURCE,
    sourceMangaId: slug,
    mangaUrl: `${SITE}/comics/${slug}`,
    sourceUrl: chapterUrl(slug),
    authors: [],
    status: "completed",
    genres: ["x"],
    addedAt: 1,
    updatedAt: 1,
    ...extra
})
// A title with a cover and its saved image, as the old lookup left it.
async function hold(coverUrl: string, extra: Partial<LibraryManga> = {}): Promise<string> {
    const row = title("quiet-baker", { coverUrl, ...extra })
    await db.manga.put(row)
    await db.covers.put({ mangaId: row.id, blob: new Blob([`img:${coverUrl}`]), cachedAt: 1, fetchedFrom: coverUrl })
    return row.id
}
const pass = () =>
    libraryHandlers["library:covers:backfill"]!(
        { type: "library:covers:backfill", automatic: true } as never,
        { sender: {} } as never
    )
async function shown(id: string) {
    const cover = await db.covers.get(id)
    return { coverUrl: (await db.manga.get(id))?.coverUrl, image: await cover?.blob.text() }
}
const showing = (coverUrl: string) => ({ coverUrl, image: `img:${coverUrl}` })
const HOUR = 3_600_000
const later = (ms: number) => moveClockTo(Date.now() + ms)

beforeEach(async () => {
    for (const level of ["warn", "debug", "info"] as const) vi.spyOn(console, level).mockImplementation(() => {})
    await Promise.all(db.tables.map(table => table.clear()))
    fakeBrowser.reset()
    clearSourceResponseCaches()
    wide.clear()
    Object.assign(net, {
        entries: [],
        aniListStatus: 200,
        aniListAsks: [],
        siteAsks: 0,
        siteStatus: 200,
        siteCover: "",
        imageStatus: 200,
        onAniList: async () => {}
    })
    registerProfile(parsed.profile)
})

describe("an old cover of a similarly named series", () => {
    it("gives way to the cover of the series that has the title's name", async () => {
        const id = await hold(coverOfEntry(2), { anilistId: 2 })
        net.entries = [entry(2, "Quiet Baker of the North"), entry(1, NAME)]
        await pass()
        expect(await shown(id)).toEqual(showing(coverOfEntry(1)))
        // The id is the reader's link to their list, so it is not this pass's to change.
        expect(await db.manga.get(id)).toMatchObject({ anilistId: 2, updatedAt: 1 })
    })

    it("is looked at once, whatever comes of it", async () => {
        const id = await hold(coverOfEntry(2))
        net.entries = [entry(2, "Quiet Baker of the North")]
        await pass()
        expect(net.aniListAsks).toEqual([NAME])
        net.entries.push(entry(1, NAME))
        for (let i = 0; i < 3; i++) {
            later(48 * HOUR)
            await pass()
        }
        expect(net.aniListAsks).toEqual([NAME])
        expect(await shown(id)).toEqual(showing(coverOfEntry(2)))
    })

    it("also when it came by way of weeb.ltd", async () => {
        const id = await hold(`https://weeb.ltd/api/cover?u=${encodeURIComponent(coverOfEntry(2))}&s=x`)
        net.entries = [entry(2, "Loud Butcher"), entry(1, NAME)]
        await pass()
        expect(await shown(id)).toEqual(showing(coverOfEntry(1)))
    })

    it("gives way to the site's own cover when no series has the name and nothing ties it to the title", async () => {
        const id = await hold(coverOfEntry(2))
        net.entries = [entry(2, "Demon Tailor Chronicles")]
        net.siteCover = `${SITE}/covers/quiet-baker.jpg`
        await pass()
        expect(await shown(id)).toEqual(showing(net.siteCover))
    })
})

describe("a cover that may be right", () => {
    const stays = async (id: string, coverUrl = coverOfEntry(2)) => {
        for (let i = 0; i < 2; i++) {
            await pass()
            later(48 * HOUR)
        }
        expect(await shown(id)).toEqual(showing(coverUrl))
    }

    it("stays when its series has the title's name too, though another one is read more", async () => {
        const id = await hold(coverOfEntry(2))
        net.entries = [entry(1, NAME), entry(2, "Shizuka na Panya", ["Quiet Baker"])]
        await stays(id)
    })

    it("stays when its series has the name the account shows for the title", async () => {
        const id = await hold(coverOfEntry(2), { displayTitle: "The Silent Baker" })
        net.entries = [entry(1, NAME), entry(2, "The Silent Baker")]
        await stays(id)
    })

    it("stays when no series has the name and its own is written nearly like it", async () => {
        const id = await hold(coverOfEntry(2))
        net.entries = [entry(2, "The Quiet Bakers")]
        net.siteCover = `${SITE}/covers/quiet-baker.jpg`
        await stays(id)
        expect(net.siteAsks).toBe(0)
    })

    it("stays when no series has the name and the title is linked to its series", async () => {
        const id = await hold(coverOfEntry(2), { anilistId: 2 })
        net.entries = [entry(2, "Demon Tailor Chronicles")]
        net.siteCover = `${SITE}/covers/quiet-baker.jpg`
        await stays(id)
    })

    it("stays when the series that has the name has no picture there", async () => {
        const id = await hold(coverOfEntry(2))
        const standIn = "https://s4.anilist.co/file/anilistcdn/media/manga/cover/large/default.jpg"
        net.entries = [entry(2, "Loud Butcher"), { ...entry(1, NAME), coverImage: { extraLarge: standIn } }]
        await stays(id)
    })

    it("stays when AniList no longer has its series", async () => {
        const id = await hold(coverOfEntry(2))
        net.entries = [entry(1, NAME)]
        await stays(id)
    })

    it("stays when the site names a wide picture, a stand-in or none", async () => {
        net.entries = [entry(2, "Demon Tailor Chronicles")]
        for (const named of [`${SITE}/share/banner.jpg`, `${SITE}/images/no-image.png`, ""]) {
            clearSourceResponseCaches()
            await fakeBrowser.storage.local.clear()
            wide.add(`${SITE}/share/banner.jpg`)
            net.siteCover = named
            await stays(await hold(coverOfEntry(2)))
        }
        expect(net.siteAsks).toBeGreaterThan(0)
    })

    it("stays when the site names a logo it shows for another title too", async () => {
        const logo = `${SITE}/static/logo.jpg`
        await db.manga.put(title("harbor-lights", { title: "Harbor Lights", coverUrl: logo }))
        await db.covers.put({
            mangaId: title("harbor-lights").id,
            blob: new Blob([`img:${logo}`]),
            cachedAt: 1,
            fetchedFrom: logo
        })
        net.entries = [entry(2, "Demon Tailor Chronicles")]
        net.siteCover = logo
        await stays(await hold(coverOfEntry(2)))
    })

    it("stays when it took the place of the site's cover on another device", async () => {
        net.siteCover = `${SITE}/covers/quiet-baker.jpg`
        await db.manga.put(title("quiet-baker"))
        await pass()
        const { id } = title("quiet-baker")
        expect(await shown(id)).toEqual(showing(net.siteCover))
        net.entries = [entry(2, "Demon Tailor Chronicles")]
        await stays(await hold(coverOfEntry(2)))
        expect(net.aniListAsks.length).toBeGreaterThan(0)
    })

    it("is not asked about when the reader picked the series in Discover, a search or their AniList list", async () => {
        const id = `anilist:manga:2`
        const formerIds = formerIdsUnder("x", { id, sourceId: "anilist.co" } as LibraryManga)
        expect(formerIds).toEqual([id])
        net.entries = [entry(2, "Demon Tailor Chronicles"), entry(1, NAME)]
        await stays(await hold(coverOfEntry(2), { id }))
        await stays(await hold(coverOfEntry(2), { id: `${SOURCE}:manga:other`, formerIds: formerIds! }))
        await stays(await hold(coverOfEntry(2), { id: "anilist:manga:9", sourceId: "anilist.co" }))
        expect(net.aniListAsks).toEqual([])
    })

    it("is not asked about when its address does not say which series it is of", async () => {
        const cover = "https://cdn.myanimelist.net/images/manga/3/216464.jpg"
        net.entries = [entry(1, NAME)]
        await stays(await hold(cover), cover)
        expect(net.aniListAsks).toEqual([])
    })

    it("is not written over when another one came in meanwhile", async () => {
        const id = await hold(coverOfEntry(2))
        net.entries = [entry(2, "Demon Tailor Chronicles"), entry(1, NAME)]
        const synced = coverOfEntry(7)
        net.onAniList = async () => void (await db.manga.update(id, { coverUrl: synced }))
        await pass()
        expect((await db.manga.get(id))?.coverUrl).toBe(synced)
    })
})

describe("a look that gets no answer", () => {
    const isFixedLater = async (id: string, asks: () => number, fixed = coverOfEntry(1)) => {
        expect(await shown(id)).toEqual(showing(coverOfEntry(2)))
        const asked = asks()
        expect(asked).toBeGreaterThan(0)
        await pass()
        expect(asks(), "asked again at once").toBe(asked)
        Object.assign(net, { aniListStatus: 200, siteStatus: 200, imageStatus: 200 })
        clearSourceResponseCaches()
        later(25 * HOUR)
        await pass()
        expect(await shown(id)).toEqual(showing(fixed))
    }

    it("from AniList is made again a day later", async () => {
        const id = await hold(coverOfEntry(2))
        net.entries = [entry(2, "Loud Butcher"), entry(1, NAME)]
        net.aniListStatus = 500
        await pass()
        await isFixedLater(id, () => net.aniListAsks.length)
    })

    it("from the image host is made again a day later", async () => {
        const id = await hold(coverOfEntry(2))
        net.entries = [entry(2, "Loud Butcher"), entry(1, NAME)]
        net.imageStatus = 503
        await pass()
        await isFixedLater(id, () => net.aniListAsks.length)
    })

    it("from a site with a bot check is made again a day later", async () => {
        const id = await hold(coverOfEntry(2))
        net.entries = [entry(2, "Demon Tailor Chronicles")]
        net.siteCover = `${SITE}/covers/quiet-baker.jpg`
        net.siteStatus = 403
        await pass()
        await isFixedLater(id, () => net.siteAsks, net.siteCover)
    })

    it("does not wait for a time that a corrected clock put in the future", async () => {
        const id = await hold(coverOfEntry(2))
        net.entries = [entry(2, "Loud Butcher"), entry(1, NAME)]
        net.aniListStatus = 500
        await pass()
        net.aniListStatus = 200
        later(-365 * 24 * HOUR)
        await pass()
        expect(await shown(id)).toEqual(showing(coverOfEntry(1)))
    })
})

describe("a large library", () => {
    const fill = async (count: number) => {
        const rows = Array.from({ length: count }, (_, i) =>
            title(`t${i}`, { title: `Tale Number ${i}`, coverUrl: coverOfEntry(100_000 + i) })
        )
        await db.manga.bulkPut(rows)
        await db.covers.bulkPut(
            rows.map(row => ({ mangaId: row.id, blob: new Blob([row.id]), cachedAt: 1, fetchedFrom: row.coverUrl! }))
        )
    }

    it("is looked at a few titles a pass, no title twice", async () => {
        await fill(100)
        const perPass: number[] = []
        for (let i = 0; i < 4; i++) {
            const before = net.aniListAsks.length
            await pass()
            perPass.push(net.aniListAsks.length - before)
        }
        expect(perPass).toEqual([40, 40, 20, 0])
        expect(new Set(net.aniListAsks).size).toBe(100)
    })

    it("stops at once while AniList gives no answers, and gets to every title after", async () => {
        await fill(10)
        net.aniListStatus = 500
        await pass()
        expect(net.aniListAsks.length).toBeLessThanOrEqual(3)
        net.aniListStatus = 200
        later(25 * HOUR)
        await pass()
        expect(new Set(net.aniListAsks).size).toBe(10)
    })
})
