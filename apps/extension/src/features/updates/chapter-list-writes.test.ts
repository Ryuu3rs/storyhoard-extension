import "fake-indexeddb/auto"
import type { ChapterRecord } from "@amr/contracts"
import { sourceRegistry } from "@amr/sources"
import { draftProfileFromChapterPage, parseProfile, type SiteProfile } from "@amr/source-engine"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import { db } from "../../core/db/database"
import { putArchProfile } from "../../core/repositories/sources"
import { _resetProtectedStoreForTests } from "../../core/protected-store"
import { recordChanges } from "../../test-support/change-recorder"

// Every path that reads a title's chapter list and stores it, run over the same table: whichever one happens to run,
// the title must end up with the same chapters. Add a new path to `paths` below.

vi.mock("../../settings", async importOriginal => ({
    ...(await importOriginal<typeof import("../../settings")>()),
    getSettings: async () => ({
        language: "en",
        autoAdd: true,
        markReadOnVisit: true,
        updateIntervalMinutes: 60,
        autoPauseDays: 0
    })
}))
vi.mock("../../background/handler-types", async importOriginal => ({
    ...(await importOriginal<typeof import("../../background/handler-types")>()),
    delay: async () => undefined
}))

const pages = new Map<string, { body: string; wait?: Promise<void> }>()
const requested: string[] = []
async function answer(address: string): Promise<string | undefined> {
    requested.push(address)
    const page = pages.get(address)
    await page?.wait
    return page?.body
}
vi.mock("../sources/tab-fetch", async importOriginal => ({
    ...(await importOriginal<typeof import("../sources/tab-fetch")>()),
    fetchChapterHtmlViaTab: async (address: string) => (await answer(address)) ?? ""
}))
vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL) => {
        const body = await answer(String(input))
        const response = new Response(body ?? "not found", {
            status: body === undefined ? 404 : 200,
            headers: { "content-type": "text/html" }
        })
        Object.defineProperty(response, "url", { value: String(input) })
        return response
    })
)

const granted = new Set<string>()
vi.stubGlobal("browser", {
    permissions: {
        contains: async ({ origins = [] }: { origins?: string[] }) => origins.every(origin => granted.has(origin)),
        getAll: async () => ({ origins: [...granted] })
    },
    tabs: { get: vi.fn(), query: async () => [] },
    storage: fakeBrowser.storage,
    runtime: {
        getURL: (path: string) => `chrome-extension://demo/${path}`,
        getManifest: () => ({ version: "1.0.0", host_permissions: [] })
    },
    notifications: { create: async () => "x" },
    action: { setBadgeBackgroundColor: async () => undefined, setBadgeText: async () => undefined }
})

const { clearSourceResponseCaches, listChaptersForSource } = await import("../sources/sources")
const { registerProfile, chapterListForUrl } = await import("../sources/arch-sources")
const { beginUserSourcesInit } = await import("../../background/user-sources-ready")
const { switchSource, libraryHandlers } = await import("../library/handlers")
const { readerHandlers } = await import("../on-page/handlers")
const { checkUpdates } = await import("./handlers")
const { removeManga } = await import("../../core/repositories/library")
const { linkMangaToUrl, saveLinkedChapters, startListReading } = await import("../../core/repositories/chapters")
const cache = await import("./chapter-cache")

const OLD = "old-reader.example"
const NEW = "reader.example"
const SLUG = "demo-title"
const series = (host: string, slug = SLUG) => `https://${host}/manga/${slug}`
const episodeList = (host: string) => `https://${host}/list?title_no=${SLUG}`
const upTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1)

function profile(host: string): SiteProfile {
    const parsed = parseProfile({
        profileFormat: 2,
        id: host,
        name: host,
        engine: "generic",
        origin: `https://${host}`,
        domains: [host],
        languages: ["en"],
        capabilities: ["chapters", "manga"],
        requestRateLimit: { requests: 100, intervalMs: 1000 },
        origins: [`https://${host}/*`],
        match: { manga: "^/manga/([^/]+)/?$", chapter: "^/manga/([^/]+)/chapter-([0-9.]+)/?$" },
        series: { urlTemplate: "/manga/{slug}", titlePattern: "<title>(?<title>[^<]+)</title>" },
        list: { itemPattern: 'href="(?<chapterUrl>/manga/{slug}/chapter-(?<chapterNumber>[0-9.]+))"' }
    })
    if (!parsed.ok) throw new Error(parsed.error)
    return parsed.profile
}

async function addSite(host: string, own = profile(host)): Promise<void> {
    for (const origin of [...own.origins, ...(own.imageOrigins ?? [])]) granted.add(origin)
    await putArchProfile(host, own, "user")
    registerProfile(own)
}

function siteLists(host: string, numbers: number[], wait?: Promise<void>): void {
    const anchors = (href: (n: number) => string) => numbers.map(n => `<a href="${href(n)}">Chapter ${n}</a>`).join("")
    const held = wait ? { wait } : {}
    pages.set(series(host), {
        body: `<title>Demo Title</title>${anchors(n => `/manga/${SLUG}/chapter-${n}`)}`,
        ...held
    })
    pages.set(episodeList(host), {
        body: anchors(n => `/manga/${SLUG}/viewer?title_no=${SLUG}&amp;episode_no=${n}`),
        ...held
    })
}

const episode = (host: string, n: number) => `https://${host}/manga/${SLUG}/viewer?title_no=${SLUG}&episode_no=${n}`

const listedId = (host: string, n: number) => `${host}:chapter:${SLUG}:${n}`

// A title on `host` with chapters 1 to `latest`, all read.
async function follow(host: string, latest: number): Promise<string> {
    const id = `${host}:manga:${SLUG}`
    await db.manga.put({
        id,
        title: "Demo Title",
        normalizedTitle: "demo title",
        authors: [],
        status: "ongoing",
        addedAt: 1,
        updatedAt: 1,
        sourceId: host,
        sourceMangaId: SLUG,
        mangaUrl: series(host),
        sourceUrl: `${series(host)}/chapter-${latest}`,
        latestChapterNumber: latest,
        latestChapterId: listedId(host, latest),
        lastReadChapterNumber: latest,
        lastReadChapterId: listedId(host, latest)
    })
    await db.sourceLinks.put({
        mangaId: id,
        sourceId: host,
        sourceMangaId: SLUG,
        url: series(host),
        title: "Demo Title",
        addedAt: 1,
        updatedAt: 1
    })
    await db.chapters.bulkPut(upTo(latest).map(n => row(id, host, n, `${series(host)}/chapter-${n}`)))
    return id
}

const row = (mangaId: string, host: string, n: number, url: string): ChapterRecord => ({
    id: listedId(host, n),
    mangaId,
    sourceId: host,
    title: `Ch.${n}`,
    url,
    sortKey: n,
    language: "en"
})

const changeSource = (mangaId: string) =>
    switchSource({
        type: "library:switch",
        mangaId,
        sourceId: NEW,
        sourceMangaId: SLUG,
        mangaUrl: series(NEW)
    })

const numbersOf = async (id: string) =>
    (await db.chapters.where("mangaId").equals(id).toArray()).map(c => c.sortKey).sort((a, b) => a - b)

type Path = {
    name: string
    list: (host: string) => string
    read: (host: string, mangaId: string) => Promise<unknown>
    // Linking an address takes the latest chapter of its list as it is, also when that is lower.
    takesListedLatest?: true
}

const episodeSource = (host: string) =>
    ({ manifest: { id: host }, getChapterListUrl: () => episodeList(host) }) as unknown as Parameters<
        typeof cache.listChaptersWithTabFallback
    >[0]

const paths: Path[] = [
    { name: "an update check", list: series, read: () => checkUpdates() },
    {
        name: "the panel's list refresh",
        list: series,
        read: async host => {
            await chapterListForUrl(`${series(host)}/chapter-6`)
            await cache._awaitRefreshesForTests()
        }
    },
    {
        name: "Next past the last known chapter",
        list: series,
        read: async (_host, mangaId) =>
            libraryHandlers["chapter:adjacent"]!({ type: "chapter:adjacent", mangaId }, {} as never)
    },
    {
        name: "the reader's chapter list",
        list: series,
        read: async (host, mangaId) =>
            readerHandlers["reader:chapters"]!(
                { type: "reader:chapters", sourceId: host, sourceMangaId: SLUG, mangaUrl: series(host), mangaId },
                {} as never
            )
    },
    {
        name: "the list read after linking an address",
        takesListedLatest: true,
        list: series,
        read: async (host, mangaId) => {
            const manga = (await db.manga.get(mangaId))!
            const reading = await startListReading(mangaId)
            const chapters = await listChaptersForSource(manga, host, SLUG, series(host))
            const latest = chapters.reduce((top, chapter) => (chapter.sortKey > top.sortKey ? chapter : top))
            await saveLinkedChapters(
                mangaId,
                chapters,
                { latestChapterId: latest.id, latestChapterNumber: latest.sortKey },
                { reading, foldVisits: true }
            )
        }
    },
    {
        name: "a list page mined in a tab",
        list: episodeList,
        read: (host, mangaId) => cache.ensureChapterListRefreshed(episodeSource(host), SLUG, series(host), mangaId)
    }
]

const changes = recordChanges()

beforeEach(async () => {
    fakeBrowser.reset()
    await _resetProtectedStoreForTests()
    cache._resetRefreshCooldownForTests()
    clearSourceResponseCaches()
    pages.clear()
    requested.length = 0
    granted.clear()
    beginUserSourcesInit(async () => undefined)
    for (const host of [OLD, NEW]) sourceRegistry.unregister(host)
    await Promise.all(db.tables.map(table => table.clear()))
})

// Runs `meanwhile` while the site has been asked for the list and has not answered yet.
async function duringRead(path: Path, host: string, mangaId: string, meanwhile: () => Promise<unknown>) {
    let release = () => {}
    siteLists(host, upTo(40), new Promise<void>(resolve => (release = resolve)))
    const reading = path.read(host, mangaId)
    await vi.waitFor(() => expect(requested).toContain(path.list(host)))
    await meanwhile()
    release()
    await reading
}

describe.each(paths)("a chapter list stored by $name", path => {
    it("belongs to a title that was moved here with Change source", async () => {
        await addSite(OLD)
        await addSite(NEW)
        const id = await follow(OLD, 10)
        siteLists(NEW, upTo(10))
        await changeSource(id)
        siteLists(NEW, upTo(12))
        clearSourceResponseCaches()

        await path.read(NEW, id)

        expect(await numbersOf(id)).toEqual(upTo(12))
        expect(await db.chapters.count()).toBe(12)
        expect(await db.manga.toArray()).toMatchObject([{ id, sourceId: NEW, lastReadChapterNumber: 10 }])
    })

    it("is dropped when the title was removed meanwhile", async () => {
        await addSite(OLD)
        const id = await follow(OLD, 10)

        await duringRead(path, OLD, id, () => removeManga(id))

        expect(await db.manga.count()).toBe(0)
        expect(await db.chapters.count()).toBe(0)
    })

    it("is dropped when the title moved to another site meanwhile", async () => {
        await addSite(OLD)
        await addSite(NEW)
        const id = await follow(OLD, 10)
        siteLists(NEW, upTo(12))

        await duringRead(path, OLD, id, () => changeSource(id))

        expect(await numbersOf(id)).toEqual(upTo(12))
        expect(await db.chapters.count()).toBe(12)
        expect(await db.manga.get(id)).toMatchObject({
            sourceId: NEW,
            latestChapterNumber: 12,
            latestChapterId: listedId(NEW, 12)
        })
    })

    it("is not taken from the old site once the title has moved", async () => {
        await addSite(OLD)
        await addSite(NEW)
        const id = await follow(OLD, 10)
        siteLists(NEW, upTo(12))
        await changeSource(id)
        siteLists(OLD, upTo(40))

        await path.read(OLD, id)

        expect(await numbersOf(id)).toEqual(upTo(12))
        expect(await db.manga.get(id)).toMatchObject({ sourceId: NEW, latestChapterNumber: 12 })
    })

    it("is dropped when the title moved to another series of the site meanwhile", async () => {
        await addSite(OLD)
        const id = await follow(OLD, 10)
        const link = (await db.sourceLinks.get(id))!
        const other = { sourceMangaId: "demo-remake", url: series(OLD, "demo-remake") }

        await duringRead(path, OLD, id, () =>
            linkMangaToUrl(id, { sourceMangaId: other.sourceMangaId, mangaUrl: other.url }, { ...link, ...other })
        )

        expect(await numbersOf(id)).toEqual(upTo(10))
        expect(await db.manga.get(id)).toMatchObject({ latestChapterNumber: 10 })
    })

    it("takes over the row of a visit with its progress and history", async () => {
        await addSite(OLD)
        const id = await follow(OLD, 10)
        const visit = `${id}:ext:ch-11`
        await db.chapters.put({ ...row(id, OLD, 11, `${series(OLD)}/chapter-11/`), id: visit })
        await db.progress.put({
            mangaId: id,
            chapterId: visit,
            pageIndex: 0,
            pageCount: 1,
            completed: true,
            updatedAt: 5
        })
        await db.historyEvents.add({ mangaId: id, chapterId: visit, type: "completed", occurredAt: 5 })
        await db.manga.update(id, {
            latestChapterNumber: 11,
            latestChapterId: visit,
            lastReadChapterNumber: 11,
            lastReadChapterId: visit
        })
        siteLists(OLD, upTo(12))

        await path.read(OLD, id)

        const listed = listedId(OLD, 11)
        expect(await numbersOf(id)).toEqual(upTo(12))
        expect(await db.progress.toArray()).toMatchObject([{ chapterId: listed, completed: true, updatedAt: 5 }])
        expect(await db.historyEvents.toArray()).toMatchObject([{ chapterId: listed, occurredAt: 5 }])
        expect(await db.manga.get(id)).toMatchObject({ lastReadChapterNumber: 11, lastReadChapterId: listed })
    })

    it("reports no change when it is read again and nothing is new", async () => {
        await addSite(OLD)
        const id = await follow(OLD, 10)
        siteLists(OLD, upTo(10))
        await path.read(OLD, id)
        changes.clear()
        cache._resetRefreshCooldownForTests()
        clearSourceResponseCaches()
        requested.length = 0

        await path.read(OLD, id)

        expect(requested).toContain(path.list(OLD))
        expect(changes.of("chapters")).toBeUndefined()
    })
})

// A list mined in a tab numbers its episodes by the address, so there is no half chapter for it to misread.
describe.each(paths.filter(({ list }) => list === series))("a half chapter in a list stored by $name", path => {
    const WHOLE = `${series(OLD)}/chapter-12-the-middle`
    const HALF = `${series(OLD)}/chapter-12-5-the-extra`

    it.each([
        ["only the half", [HALF]],
        ["the half first", [HALF, WHOLE]],
        ["the half last", [WHOLE, HALF]]
    ])("stays beside the whole one when the page shows %s", async (_shown, listed) => {
        const draft = parseProfile(draftProfileFromChapterPage({ url: WHOLE, links: [], images: [] })!.profile)
        if (!draft.ok) throw new Error(draft.error)
        await addSite(OLD, { ...draft.profile, id: OLD })
        const id = await follow(OLD, 1)
        await db.chapters.clear()
        await db.chapters.bulkPut([row(id, OLD, 12, WHOLE), row(id, OLD, 12.5, HALF)])
        await db.manga.update(id, {
            latestChapterNumber: 12.5,
            latestChapterId: listedId(OLD, 12.5),
            lastReadChapterNumber: 12.5,
            lastReadChapterId: listedId(OLD, 12.5)
        })
        pages.set(series(OLD), {
            body: `<title>Demo Title</title>${listed.map(url => `<a href="${url}">Read</a>`).join("")}`
        })
        if (path.name === "the panel's list refresh") await chapterListForUrl(HALF)

        await path.read(OLD, id)
        await cache._awaitRefreshesForTests()

        expect(requested).toContain(series(OLD))
        const rows = await db.chapters.where("mangaId").equals(id).sortBy("sortKey")
        expect(rows.map(({ sortKey, url }) => [sortKey, url])).toEqual([
            [12, WHOLE],
            [12.5, HALF]
        ])
        const title = (await db.manga.get(id))!
        expect(title.lastReadChapterNumber).toBe(12.5)
        if (path.takesListedLatest && listed.length > 1) return
        expect(title).toMatchObject({ latestChapterNumber: 12.5, latestChapterId: listedId(OLD, 12.5) })
    })
})

// Chapters 1 to 5 and 9 to 10 of the old site, of which 3, 5 and 9 were opened. The new site lists 1 to 8.
describe("a title linked by hand to another site", () => {
    const linked: { name: string; url: (n: number) => string; read: (id: string) => Promise<unknown> }[] = [
        {
            name: "read by a plain fetch",
            url: n => `${series(NEW)}/chapter-${n}`,
            read: async id => {
                await libraryHandlers["library:link-url"]!(
                    { type: "library:link-url", mangaId: id, mangaUrl: series(NEW) },
                    {} as never
                )
                await vi.waitFor(async () => expect(await db.chapters.get(listedId(NEW, 1))).toBeDefined())
            }
        },
        {
            name: "read in a tab",
            url: n => episode(NEW, n),
            read: async id => {
                const at = { sourceId: NEW, sourceMangaId: SLUG }
                const link = (await db.sourceLinks.get(id))!
                await linkMangaToUrl(id, { ...at, mangaUrl: series(NEW) }, { ...link, ...at, url: series(NEW) })
                await cache.ensureChapterListRefreshed(episodeSource(NEW), SLUG, series(NEW), id)
            }
        }
    ]

    it.each(linked)("holds each chapter once, with every read mark, when its list is $name", async ({ url, read }) => {
        await addSite(OLD)
        await addSite(NEW)
        const id = await follow(OLD, 10)
        await db.chapters.bulkDelete([6, 7, 8].map(n => listedId(OLD, n)))
        for (const n of [3, 5, 9]) {
            const at = { mangaId: id, chapterId: listedId(OLD, n) }
            await db.progress.put({ ...at, pageIndex: 0, pageCount: 1, completed: true, updatedAt: n })
            await db.historyEvents.add({ ...at, type: "completed", occurredAt: n })
        }
        await db.manga.update(id, { lastReadChapterNumber: 5, lastReadChapterId: listedId(OLD, 5) })
        siteLists(NEW, upTo(8))

        await read(id)

        const rows = await db.chapters.where("mangaId").equals(id).sortBy("sortKey")
        expect(rows.map(row => [row.sortKey, row.url])).toEqual([
            ...upTo(8).map(n => [n, url(n)]),
            [9, `${series(OLD)}/chapter-9`]
        ])
        const marked = [listedId(NEW, 3), listedId(NEW, 5), listedId(OLD, 9)]
        const progress = (await db.progress.toArray()).sort((a, b) => a.updatedAt - b.updatedAt)
        expect(progress.map(({ chapterId, updatedAt }) => [chapterId, updatedAt])).toEqual(
            marked.map((chapterId, i) => [chapterId, [3, 5, 9][i]])
        )
        expect((await db.historyEvents.orderBy("occurredAt").toArray()).map(event => event.chapterId)).toEqual(marked)
        expect(await db.manga.get(id)).toMatchObject({
            sourceId: NEW,
            lastReadChapterNumber: 5,
            lastReadChapterId: listedId(NEW, 5)
        })
        expect(
            await readerHandlers["chapter:siblings"]!({ type: "chapter:siblings", url: url(6) }, {} as never)
        ).toMatchObject({ prevUrl: url(5), nextUrl: url(7) })
    })
})

describe("a chapter list mined in a tab", () => {
    const mine = (mangaId: string, numbers: number[]) =>
        cache.mineAndCacheEpisodesFromHtml(
            mangaId,
            OLD,
            SLUG,
            OLD,
            numbers.map(n => `<a href="/manga/${SLUG}/viewer?title_no=${SLUG}&amp;episode_no=${n}">x</a>`).join("")
        )

    it("keeps a visited chapter it does not show", async () => {
        const id = await follow(OLD, 0)
        const visit = `${id}:ext:ch-3`
        await db.chapters.put({ ...row(id, OLD, 3, `${series(OLD)}/chapter-3`), id: visit })

        await mine(id, [8, 9, 10])

        expect(await numbersOf(id)).toEqual([3, 8, 9, 10])
        expect(await db.chapters.get(visit)).toBeDefined()
    })

    it("still serves the reader for a title that is not in the library", async () => {
        const id = `${OLD}:manga:${SLUG}`
        expect(await mine(id, [1, 2, 3])).toEqual([1, 2, 3])
        expect(await numbersOf(id)).toEqual([1, 2, 3])
    })

    it("is read again soon when a visit rewrites the link halfway", async () => {
        let now = Date.now()
        const clock = vi.spyOn(Date, "now").mockImplementation(() => now)
        const id = await follow(OLD, 0)
        const first = episodeList(OLD)
        const second = `${first}&page=2`
        const body = (numbers: number[], next: string) =>
            numbers.map(n => `<a href="/manga/${SLUG}/viewer?title_no=${SLUG}&amp;episode_no=${n}">x</a>`).join("") +
            next
        let release = () => {}
        pages.set(first, { body: body([4, 5, 6], `<a href="?title_no=${SLUG}&amp;page=2">2</a>`) })
        pages.set(second, { body: body([1, 2, 3], ""), wait: new Promise<void>(resolve => (release = resolve)) })
        const refresh = () => cache.ensureChapterListRefreshed(episodeSource(OLD), SLUG, series(OLD), id)
        const crawl = refresh()
        await vi.waitFor(() => expect(requested).toContain(second))
        await db.sourceLinks.update(id, { url: `${series(OLD)}/` })
        release()
        await crawl

        now += 61_000
        await refresh()
        clock.mockRestore()

        expect(await numbersOf(id)).toEqual(upTo(6))
    })

    it("asks for no further page once the title is gone", async () => {
        const id = await follow(OLD, 10)
        let release = () => {}
        const page = episodeList(OLD)
        pages.set(page, {
            body: `${upTo(5)
                .map(n => `<a href="/manga/${SLUG}/viewer?title_no=${SLUG}&amp;episode_no=${n}">x</a>`)
                .join("")}<a href="?title_no=${SLUG}&amp;page=2">2</a>`,
            wait: new Promise<void>(resolve => (release = resolve))
        })
        const crawl = cache.listChaptersWithTabFallback(episodeSource(OLD), SLUG, series(OLD), id)
        await vi.waitFor(() => expect(requested).toContain(page))
        await removeManga(id)
        release()

        expect(await crawl).toBe(0)
        expect(requested).toEqual([page])
    })
})
