import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { beforeEach, expect, it, vi } from "vitest"
import { isCoverPassDue } from "../../core/cover-pass"
import type { LibraryManga } from "../../core/db/database"
import { moveClockTo, skipPauses } from "../../test-support/skip-pauses"

// A check for new chapters, the cover pass and the genre pass, all under way at the same time. Whatever they ask one
// site for, it is asked at most once in two seconds and not while it wants to be left alone. Only the network and the
// site access are faked.
const GAP_MS = 2000
skipPauses(GAP_MS + 500)

vi.mock("../sources/site-approvals", async original => ({
    ...(await original<object>()),
    holdsChosenAccess: async () => true
}))
vi.stubGlobal("browser", {
    ...fakeBrowser,
    scripting: { executeScript: async () => [] },
    permissions: { ...fakeBrowser.permissions, contains: async () => true },
    action: { setBadgeText: vi.fn(), setBadgeBackgroundColor: vi.fn() }
})

const web = {
    asked: [] as { at: number; url: string; name: string }[],
    takes: (_name: string) => 0,
    page: (_name: string): Response => new Response(""),
    aniList: [] as unknown[],
    isAsked: () => {}
}
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
vi.stubGlobal("fetch", async (input: unknown) => {
    const url = String(input instanceof Request ? input.url : input)
    const answer = async () => {
        const name = /\.example\/comics\/([^/]+)$/.exec(url)?.[1]
        if (name) {
            web.asked.push({ at: Date.now(), url, name })
            web.isAsked()
            await sleep(web.takes(name))
            return web.page(name)
        }
        if (url.startsWith("https://graphql.anilist.co"))
            return Response.json({ data: { Page: { media: web.aniList } } })
        if (url.includes("/api/cover/find")) return Response.json({ coverUrl: null })
        if (/\.jpg/.test(url))
            return new Response(new Blob([url], { type: "image/jpeg" }), { headers: { "content-type": "image/jpeg" } })
        return new Response("", { status: 404 })
    }
    return Object.defineProperty(await answer(), "url", { value: url })
})

const { db } = await import("../../core/db/database")
const { draftProfileFromChapterPage, parseProfile } = await import("@amr/source-engine")
const { registerProfile } = await import("../sources/arch-sources")
const { clearSourceResponseCaches } = await import("../sources/sources")
const { libraryHandlers } = await import("./handlers")
const { abortLongRunningTasks, backfillMangaGenres, checkUpdates } = await import("../updates/handlers")

const siteAt = (host: string) => {
    const chapter = (name: string, n: number) => `https://${host}/comics/${name}/chapter-${n}`
    const draft = draftProfileFromChapterPage({
        url: chapter("lantern-keeper", 1),
        ogTitle: "The Lantern Keeper's Oath Chapter 1",
        ogImage: `https://${host}/covers/lantern.jpg`,
        links: [1, 2, 3, 4].map(n => ({ href: chapter("lantern-keeper", n), text: `Chapter ${n}` }))
    } as never)!
    const parsed = parseProfile(draft.profile)
    if (!parsed.ok) throw new Error(`${host}: ${JSON.stringify(parsed)}`)
    const { profile } = parsed
    const title = (name: string): LibraryManga => ({
        id: `${profile.id}:manga:${name}`,
        title: `Title ${name}`,
        normalizedTitle: `title ${name}`,
        sourceId: profile.id,
        sourceMangaId: name,
        mangaUrl: `https://${host}/comics/${name}`,
        sourceUrl: chapter(name, 1),
        authors: [],
        status: "unknown",
        addedAt: 1,
        updatedAt: 1
    })
    return { host, profile, title }
}
const reader = siteAt("reader.example")
const second = siteAt("second.example")
type Site = typeof reader

const withoutCover = (names: string[], site: Site = reader) => db.manga.bulkPut(names.map(site.title))
async function toCheck(names: string[], site: Site = reader): Promise<string[]> {
    const titles = names.map(name => ({
        ...site.title(name),
        coverUrl: `https://${site.host}/${name}.jpg`,
        genres: ["x"]
    }))
    await db.manga.bulkPut(titles)
    await db.covers.bulkPut(titles.map(({ id }) => ({ mangaId: id, blob: new Blob([id]), cachedAt: 1 })))
    await db.sourceLinks.bulkPut(
        titles.map(({ id, sourceId, sourceMangaId, mangaUrl }) => ({
            id: `${id}:link`,
            mangaId: id,
            sourceId,
            sourceMangaId,
            url: mangaUrl,
            primary: true
        })) as never
    )
    return titles.map(({ id }) => id)
}
const covers = (how: { automatic?: true; mangaId?: string } = { automatic: true }) =>
    libraryHandlers["library:covers:backfill"]!(
        { type: "library:covers:backfill", ...how } as never,
        { sender: {} } as never
    )
const names = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i}`)
const asked = () => web.asked.map(({ name }) => name)
const smallestGap = () => Math.min(...web.asked.slice(1).map(({ at }, i) => at - web.asked[i]!.at))
const firstRequest = () => new Promise<void>(resolve => (web.isAsked = resolve))
const tooMany = () => new Response("", { status: 429, headers: { "retry-after": "600" } })
const pausedSites = async () => {
    const { updateHostBackoff = {} } = await fakeBrowser.storage.local.get("updateHostBackoff")
    return Object.keys(updateHostBackoff as object).sort()
}
const keysOf = (...sites: Site[]) => sites.flatMap(({ host, profile }) => [host, `source:${profile.id}`]).sort()

beforeEach(async () => {
    for (const level of ["warn", "debug", "info"] as const) vi.spyOn(console, level).mockImplementation(() => {})
    await Promise.all(db.tables.map(table => table.clear()))
    fakeBrowser.reset()
    clearSourceResponseCaches()
    for (const { profile } of [reader, second]) registerProfile(profile)
    // What the test before asked last.
    await sleep(GAP_MS)
    web.asked = []
    web.takes = () => 100
    web.page = name =>
        new Response(`<html><head><meta property="og:title" content="Title ${name}"/></head></html>`, {
            headers: { "content-type": "text/html" }
        })
    web.aniList = []
})

it("covers and genres are asked for one after another", async () => {
    await withoutCover(names("a", 4))
    await Promise.all([covers(), backfillMangaGenres()])
    expect(new Set(asked()).size).toBe(4)
    expect(smallestGap()).toBeGreaterThanOrEqual(GAP_MS - 5)
})

it.each([0, 400, 700, 1000, 1500])(
    "a check begun %i ms after a cover request takes turns with the covers",
    async ms => {
        await withoutCover(names("a", 4))
        const checked = await toCheck(names("c", 4))
        const pass = covers()
        await firstRequest()
        await sleep(ms)
        await Promise.all([pass, checkUpdates(undefined, checked)])
        expect(asked().sort()).toEqual([...names("a", 4), ...names("c", 4)])
        expect(smallestGap()).toBeGreaterThanOrEqual(GAP_MS - 5)
    }
)

it("a long check does not keep covers waiting until its end, nor covers the check", async () => {
    await withoutCover(names("a", 3))
    const checked = await toCheck(names("c", 12))
    const check = checkUpdates(undefined, checked)
    await firstRequest()
    await Promise.all([check, covers()])
    // The first cover comes some titles later: the pass looks at the whole library first.
    const turns = asked().map(name => name[0])
    expect(turns.join("")).toMatch(/^c+acacac+$/)
    expect(turns).toHaveLength(15)
    expect(smallestGap()).toBeGreaterThanOrEqual(GAP_MS - 5)
})

it("a cover that waits for its turn is not asked for once the check was told to stop", async () => {
    await withoutCover(["a"])
    const checked = await toCheck(["c0", "c1"])
    web.takes = () => 1500
    web.page = tooMany
    const check = checkUpdates(undefined, checked)
    await firstRequest()
    await Promise.all([check, covers()])
    expect(asked()).toEqual(["c0"])
})

it("a check that waits for its turn asks nothing once a cover request was told to stop", async () => {
    await withoutCover(["a"])
    const checked = await toCheck(["c0", "c1"])
    web.takes = () => 1000
    web.page = tooMany
    const pass = covers()
    await firstRequest()
    await Promise.all([pass, checkUpdates(undefined, checked)])
    expect(asked()).toEqual(["a"])
    expect(await pausedSites()).toEqual(keysOf(reader))
})

it("two sites that ask for a pause at the same time both get it", async () => {
    await withoutCover(["a"])
    await withoutCover(["z"], second)
    web.page = tooMany
    await covers()
    expect(await pausedSites()).toEqual(keysOf(reader, second))
})

it("a title whose site wants a pause gets its site's cover afterwards, not another one now", async () => {
    const own = `https://${reader.host}/covers/a.jpg`
    const { id } = reader.title("a")
    await withoutCover(["a", "b"])
    web.aniList = [
        { id: 1, title: { english: "Title a" }, coverImage: { extraLarge: "https://s4.anilist.co/cover/bx1.jpg" } }
    ]
    web.page = name =>
        new Response(
            `<html><head><meta property="og:title" content="Title ${name}"/><meta property="og:image" content="https://${reader.host}/covers/${name}.jpg"/></head></html>`,
            { headers: { "content-type": "text/html" } }
        )
    await fakeBrowser.storage.local.set({
        updateHostBackoff: { [reader.host]: { until: Date.now() + 60_000, step: 0, limited: true } }
    })
    expect(await covers()).toMatchObject({ remaining: 0 })
    await covers({})
    expect(asked()).toEqual([])
    expect((await db.manga.get(id))?.coverUrl).toBeUndefined()

    await covers({ mangaId: reader.title("b").id })
    expect(asked(), "the reader waits on this one").toEqual(["b"])

    await fakeBrowser.storage.local.set({ updateHostBackoff: {} })
    await covers()
    expect((await db.manga.get(id))?.coverUrl).toBe(own)
})

const catalogHas = (...names: string[]) => {
    web.aniList = names.map((name, id) => ({
        id,
        title: { english: `Title ${name}` },
        coverImage: { extraLarge: `https://s4.anilist.co/cover/bx${id}.jpg` }
    }))
}
const coverUrls = async () => (await db.manga.toArray()).map(({ coverUrl }) => coverUrl)

it("covers of a site saved under two hosts get their turn during a check", async () => {
    const checked = await toCheck(names("c", 16))
    const links = await db.sourceLinks.toArray()
    await db.sourceLinks.bulkPut(
        links.map((link, i) => (i % 2 ? { ...link, url: link.url.replace("reader.", "www.reader.") } : link))
    )
    await withoutCover(names("a", 3))
    await Promise.all([checkUpdates(undefined, checked), covers()])
    const turns = asked().map(name => name[0])
    expect(turns.lastIndexOf("a")).toBeLessThan(turns.lastIndexOf("c"))
    expect(turns).toHaveLength(19)
})

it("a cover request the site refuses for now leaves all its titles waiting for the site", async () => {
    catalogHas("a", "b")
    await withoutCover(["a", "b"])
    await fakeBrowser.storage.local.set({ lastCoverBackfillAt: Date.now() })
    web.page = tooMany
    await covers()
    await covers()
    expect(asked()).toHaveLength(1)
    expect(await coverUrls()).toEqual([undefined, undefined])
    const now = Date.now()
    expect(await isCoverPassDue()).toBe(false)
    vi.spyOn(Date, "now").mockReturnValue(now + 61 * 60_000)
    expect(await isCoverPassDue(), "once the site may be asked again").toBe(true)
    vi.mocked(Date.now).mockRestore()
})

it("a site that never lets go of its limit does not keep its titles without a cover", async () => {
    catalogHas("a")
    await withoutCover(["a"])
    web.page = tooMany
    for (let hour = 0; hour < 3; hour++) {
        expect(await coverUrls()).toEqual([undefined])
        await fakeBrowser.storage.local.set({ updateHostBackoff: {} })
        const { coverLookups } = (await fakeBrowser.storage.local.get("coverLookups")) as {
            coverLookups?: { answers: object; sources: Record<string, { pausedUntil: number }> }
        }
        for (const state of Object.values(coverLookups?.sources ?? {})) state.pausedUntil = 0
        if (coverLookups) await fakeBrowser.storage.local.set({ coverLookups: { ...coverLookups, answers: {} } })
        await covers()
    }
    expect((await coverUrls())[0]).toContain("anilist")
})

it("nor does one that only ever says so to the update check", async () => {
    catalogHas("a")
    await withoutCover(["a"])
    const said = (step: number) => ({
        updateHostBackoff: { [reader.host]: { until: Date.now() + 3_600_000, step, limited: true } }
    })
    for (const step of [0, 1]) {
        await fakeBrowser.storage.local.set(said(step))
        await covers()
        expect(await coverUrls()).toEqual([undefined])
    }
    await fakeBrowser.storage.local.set(said(2))
    await covers()
    expect(asked()).toEqual([])
    expect((await coverUrls())[0]).toContain("anilist")
})

it("a title whose request met the limit waits on when its site answers for another one", async () => {
    catalogHas("a")
    await withoutCover(["a", "b"])
    const answers = web.page
    web.page = name => (name === "a" ? tooMany() : answers(name))
    await covers()
    await covers({ mangaId: reader.title("b").id })
    await covers()
    expect(asked()).toEqual(["a", "b"])
    expect((await db.manga.get(reader.title("a").id))?.coverUrl).toBeUndefined()
})

it("a site that answers only two at a time gets to every title", async () => {
    await withoutCover(["a", "b", "c", "d", "e"])
    const answers = web.page
    for (let day = 0; day < 3; day++) {
        let left = 2
        web.page = name => (left-- > 0 ? answers(name) : tooMany())
        await covers()
        await fakeBrowser.storage.local.set({ updateHostBackoff: {} })
        moveClockTo(Date.now() + 25 * 3_600_000)
    }
    expect(new Set(asked()).size).toBe(5)
})

it("the genre pass leaves a title of a paused site to its own cover", async () => {
    catalogHas("a")
    await withoutCover(["a"])
    await fakeBrowser.storage.local.set({
        updateHostBackoff: { [reader.host]: { until: Date.now() + 60_000, step: 0, limited: true } }
    })
    await backfillMangaGenres()
    expect(asked()).toEqual([])
    expect(await coverUrls()).toEqual([undefined])
})

it("a clock set back an hour costs a check one pause, not one for every title", async () => {
    const checked = await toCheck(names("c", 6))
    const takes = async () => {
        clearSourceResponseCaches()
        const from = Date.now()
        await checkUpdates(undefined, checked)
        return Date.now() - from
    }
    const before = await takes()
    await withoutCover(["a"])
    await covers()
    const now = Date.now
    Date.now = () => now() - 3_600_000
    try {
        expect(await takes()).toBeLessThan(before + 2 * GAP_MS)
    } finally {
        Date.now = now
    }
})

// Last: covers rest for a while after it.
it("covers stop at once when the reader installs an update", async () => {
    await withoutCover(names("a", 20))
    const pass = covers()
    await firstRequest()
    abortLongRunningTasks()
    const from = Date.now()
    await pass
    expect(asked()).toEqual(["a0"])
    expect(Date.now() - from).toBeLessThan(2 * GAP_MS)
})
