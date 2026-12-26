import "fake-indexeddb/auto"
import { sourceRegistry } from "@amr/sources"
import type { SourceAdapter } from "@amr/source-sdk"
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("../updates/notifications", () => ({ notifyNewChapters: vi.fn() }))
const settings = vi.hoisted(() => ({ language: "en", autoAdd: true, markReadOnVisit: true }))
vi.mock("../../settings", () => ({ getSettings: async () => settings }))
vi.mock("../sources/tab-fetch", () => ({ fetchChapterHtmlViaTab: vi.fn() }))
vi.mock("../updates/chapter-cache", async importOriginal => ({
    ...(await importOriginal<typeof import("../updates/chapter-cache")>()),
    scheduleChapterListRefresh: vi.fn()
}))
vi.stubGlobal(
    "fetch",
    vi.fn(async () => Promise.reject(new Error("offline")))
)
vi.stubGlobal("browser", {
    action: {
        setBadgeBackgroundColor: vi.fn().mockResolvedValue(undefined),
        setBadgeText: vi.fn().mockResolvedValue(undefined)
    },
    storage: { local: { get: vi.fn(async () => ({})), set: vi.fn(async () => undefined) } }
})

const { db } = await import("../../core/db/database")
const { readerHandlers } = await import("./handlers")
const { backgroundWorkSettled, captureChapter } = await import("./capture")
const { libraryHandlers } = await import("../library/handlers")
const ctx = { sender: {} } as never

type Opts = {
    id: string
    hosts: string[]
    // chapter number of a path, as the page (not the address) says it
    numberOf?: (path: string) => number
    noAddressSeries?: boolean
    meta?: { title: string; coverUrl: string }
    blocked?: boolean
}
// /manga/<slug>/chapter-<n> or /chapter/<opaque id>
function adapter(o: Opts): SourceAdapter {
    const parse = (url: URL) => /^\/manga\/([^/]+)(?:\/chapter-([\d.]+))?$/.exec(url.pathname)
    const base = `https://${o.hosts[0]}`
    const mangaOf = (slug: string) => ({
        manga: {
            id: `${o.id}:manga:${slug}`,
            title: o.meta?.title ?? slug,
            normalizedTitle: slug,
            authors: [],
            status: "unknown" as const,
            addedAt: 5,
            updatedAt: 5,
            ...(o.meta ? { coverUrl: o.meta.coverUrl } : {})
        },
        sourceId: o.id,
        sourceMangaId: slug,
        url: `${base}/manga/${slug}`
    })
    return {
        manifest: {
            id: o.id,
            name: o.id,
            domains: o.hosts,
            languages: ["en"],
            capabilities: ["manga", "chapters"],
            requestRateLimit: { requests: 1, intervalMs: 1 },
            fixtureVersion: 1
        },
        match: url =>
            !o.hosts.includes(url.hostname)
                ? "none"
                : /^\/chapter\/\d+$/.test(url.pathname) || parse(url)?.[2]
                  ? "chapter"
                  : parse(url)
                    ? "manga"
                    : "none",
        resolveManga: async input => mangaOf(input.sourceMangaId ?? "demo-title") as never,
        listChapters: async () => [],
        resolveChapter: async input => {
            if (o.blocked) throw new Error("blocked")
            const url = input.url!
            const p = parse(url)
            const slug = p?.[1] ?? "demo-title"
            const n = o.numberOf ? o.numberOf(url.pathname) : Number(p?.[2])
            return {
                manga: mangaOf(slug) as never,
                chapter: {
                    id: `${o.id}:chapter:${slug}:${n}`,
                    mangaId: `${o.id}:manga:${slug}`,
                    sourceId: o.id,
                    title: `Chapter ${n}`,
                    url: url.toString(),
                    sortKey: n,
                    sourceChapterId: String(n),
                    language: "en"
                },
                pages: []
            }
        },
        ...(o.noAddressSeries
            ? {}
            : {
                  parseMangaUrl: (url: URL) => {
                      const p = parse(url)
                      return p ? { sourceMangaId: p[1]!, mangaUrl: `${url.origin}/manga/${p[1]}` } : null
                  }
              })
    }
}

const OLD_ID = "old.example"
const NEW_ID = "new.example"
const ID = `${OLD_ID}:manga:demo-title`
const oldCh = (n: number) => `https://old.example/manga/demo-title/chapter-${n}`
const newCh = (n: number) => `https://new.example/manga/demo-title/chapter-${n}`

async function moved(over: Record<string, unknown> = {}, id = ID) {
    await db.manga.put({
        id,
        title: "Demo Title",
        normalizedTitle: "demo title",
        authors: [],
        status: "ongoing",
        addedAt: 1,
        updatedAt: 1,
        coverUrl: "https://new.example/cover.jpg",
        sourceId: NEW_ID,
        sourceMangaId: "demo-title",
        mangaUrl: "https://new.example/manga/demo-title",
        sourceUrl: newCh(10),
        latestChapterNumber: 10,
        latestChapterId: `${NEW_ID}:chapter:demo-title:10`,
        lastReadChapterNumber: 8,
        ...over
    } as never)
    await db.sourceLinks.put({
        mangaId: id,
        sourceId: NEW_ID,
        sourceMangaId: "demo-title",
        url: "https://new.example/manga/demo-title",
        title: "Demo Title",
        addedAt: 1,
        updatedAt: 1
    })
    for (const n of [8, 9, 10]) {
        await db.chapters.put({
            id: `${NEW_ID}:chapter:demo-title:${n}`,
            mangaId: id,
            sourceId: NEW_ID,
            title: `Chapter ${n}`,
            url: newCh(n),
            sortKey: n
        })
    }
}
const resume = async (mangaId: string) =>
    ((await libraryHandlers["chapter:resume"]!({ type: "chapter:resume", mangaId } as never, ctx)) as { url?: string })
        .url
const settle = backgroundWorkSettled

beforeEach(async () => {
    settings.autoAdd = true
    for (const s of sourceRegistry.list())
        if (s.manifest.id.endsWith(".example")) sourceRegistry.unregister(s.manifest.id)
    await Promise.all(db.tables.map(t => t.clear()))
    sourceRegistry.register(adapter({ id: NEW_ID, hosts: ["new.example"] }))
})

describe("a moved title, its old site visited", () => {
    it("old registered site's list, both sites using the same slug", async () => {
        sourceRegistry.register(adapter({ id: OLD_ID, hosts: ["old.example"] }))
        await moved()
        await readerHandlers["work:record-chapter-list"]!(
            {
                type: "work:record-chapter-list",
                url: oldCh(9),
                items: [9, 10, 11, 12, 13].map(n => ({ url: oldCh(n), text: `Chapter ${n}` }))
            } as never,
            ctx
        )
        const row = await db.manga.get(ID)
        expect({ latest: row?.latestChapterNumber, url: row?.sourceUrl }).toEqual({ latest: 10, url: newCh(10) })
    })

    it("old detected (never added) site's list", async () => {
        const id = "detected:old-detected.com:manga:demo-title"
        const at = (n: number) => `https://old-detected.com/manga/demo-title/chapter-${n}`
        await moved({ sourceMangaId: "demo-novel" }, id)
        await readerHandlers["work:record-chapter-list"]!(
            {
                type: "work:record-chapter-list",
                url: at(9),
                items: [9, 10, 11, 12, 13].map(n => ({ url: at(n), text: `Chapter ${n}` }))
            } as never,
            ctx
        )
        const row = await db.manga.get(id)
        expect({ latest: row?.latestChapterNumber, url: row?.sourceUrl }).toEqual({ latest: 10, url: newCh(10) })
    })

    it.each(["Mark read", "visit, page unreadable"])("title and cover stay (%s)", async how => {
        sourceRegistry.register(
            adapter({
                id: OLD_ID,
                hosts: ["old.example"],
                blocked: true,
                meta: { title: "Demo Title (Old Site)", coverUrl: "https://old.example/cover.jpg" }
            })
        )
        await moved()
        if (how === "Mark read")
            await readerHandlers["chapter:track"]!({ type: "chapter:track", url: oldCh(9) } as never, ctx)
        else await captureChapter(oldCh(9))
        await settle()
        const row = await db.manga.get(ID)
        expect(row?.lastReadChapterNumber).toBe(9)
        expect([row?.title, row?.coverUrl]).toEqual(["Demo Title", "https://new.example/cover.jpg"])
    })

    it.each([45231, 664275])("page-numbered chapter far ahead, address holds id %s", async opaque => {
        sourceRegistry.register(
            adapter({ id: OLD_ID, hosts: ["old.example"], noAddressSeries: true, numberOf: () => 100 })
        )
        await moved()
        await captureChapter(`https://old.example/chapter/${opaque}`)
        expect((await db.manga.get(ID))?.lastReadChapterNumber).toBe(100)
    })
})

describe("a moved title after a visit to its old site", () => {
    it("library Prev steps on the new site after reading two chapters only the old site has", async () => {
        sourceRegistry.register(adapter({ id: OLD_ID, hosts: ["old.example"] }))
        await moved()
        await captureChapter(oldCh(11))
        await captureChapter(oldCh(12))
        const res = (await libraryHandlers["chapter:adjacent"]!(
            { type: "chapter:adjacent", mangaId: ID } as never,
            ctx
        )) as {
            prev?: { url: string }
        }
        expect(res.prev?.url).toBe(newCh(10))
    })
    it("the old site's page does not rename the moved title", async () => {
        const { nameTitleFromTab } = await import("./capture")
        sourceRegistry.register(adapter({ id: OLD_ID, hosts: ["old.example"] }))
        await moved()
        Object.assign(browser, {
            scripting: {
                executeScript: async () => [
                    {
                        result: {
                            url: oldCh(9),
                            ogTitle: "Demo Title Reborn Chapter 9",
                            siteName: "",
                            docTitle: "Demo Title Reborn Chapter 9",
                            heading: "Demo Title Reborn Chapter 9"
                        }
                    }
                ]
            }
        })
        await nameTitleFromTab(1, oldCh(9))
        expect((await db.manga.get(ID))?.title).toBe("Demo Title")
    })
    it("with mark read on visit turned off, a visit to the old site leaves the read chapter", async () => {
        sourceRegistry.register(adapter({ id: OLD_ID, hosts: ["old.example"] }))
        await moved()
        settings.markReadOnVisit = false
        await captureChapter(oldCh(10)).finally(() => (settings.markReadOnVisit = true))
        expect((await db.manga.get(ID))?.lastReadChapterNumber).toBe(8)
    })
    it("two language rows keep the source and Resume", async () => {
        sourceRegistry.register(adapter({ id: OLD_ID, hosts: ["old.example"] }))
        await moved()
        await db.chapters.put({
            id: "new-fr-9",
            mangaId: ID,
            sourceId: NEW_ID,
            title: "9",
            url: `${newCh(9)}/fr`,
            sortKey: 9,
            language: "fr"
        } as never)
        await captureChapter(oldCh(9))
        expect((await db.manga.get(ID))?.lastReadChapterNumber).toBe(9)
        expect(await resume(ID)).toBe(newCh(10))
        expect((await db.manga.get(ID))?.sourceId).toBe(NEW_ID)
    })
})

// Change source keeps what was read on the old site and is not on the new one, so its number stays known.
describe("a title moved to a site that lacks chapters that were read", () => {
    const listing = (id: string, at: (n: number) => string, numbers: number[]) =>
        numbers.map(n => ({
            id: `${id}:chapter:demo-title:${n}`,
            mangaId: ID,
            sourceId: id,
            title: `Chapter ${n}`,
            url: at(n),
            sortKey: n,
            sourceChapterId: String(n)
        }))
    const NUMBERS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
    const change = (sourceId: string) =>
        libraryHandlers["library:switch"]!(
            {
                type: "library:switch",
                mangaId: ID,
                sourceId,
                sourceMangaId: "demo-title",
                mangaUrl: `https://${sourceId}/manga/demo-title`
            } as never,
            ctx
        )
    beforeEach(async () => {
        for (const [id, at, numbers] of [
            [OLD_ID, oldCh, NUMBERS],
            [NEW_ID, newCh, [6, 8, 10]]
        ] as const) {
            const site = adapter({ id, hosts: [id] })
            site.listChapters = async () => listing(id, at, [...numbers]) as never
            sourceRegistry.unregister(id)
            sourceRegistry.register(site)
        }
        await moved()
        await change(OLD_ID)
        for (const n of [1, 2, 3, 4, 5, 6, 7]) await captureChapter(oldCh(n))
        await change(NEW_ID)
    })
    const steps = async (url: string) => {
        const { prevUrl, nextUrl } = (await readerHandlers["chapter:siblings"]!(
            { type: "chapter:siblings", url },
            ctx
        )) as { prevUrl: string | null; nextUrl: string | null }
        return [prevUrl, nextUrl]
    }
    const listOn = async (url: string) =>
        (
            (await readerHandlers["work:chapter-list"]!({ type: "work:chapter-list", url }, ctx)) as { url: string }[]
        ).map(chapter => chapter.url)

    it("its panel goes only to chapters of the site it is on", async () => {
        expect(await steps(newCh(6))).toEqual([null, newCh(8)])
        expect(await steps(newCh(8))).toEqual([newCh(6), newCh(10)])
        expect(await listOn(newCh(8))).toEqual([newCh(6), newCh(8), newCh(10)])
    })
    it("nor from a chapter the site has and does not list", async () => {
        for (const read of [false, true]) {
            if (read) await captureChapter(newCh(7))
            for (const url of [...(await steps(newCh(7))), ...(await listOn(newCh(7)))])
                expect(url ?? newCh(7)).toContain("https://new.example/")
        }
    })
    // Chapter 7 was read on the old site. The new one has its page and leaves it out of its list.
    it.each([
        ["by a visit", true, () => captureChapter(newCh(7))],
        [
            "with Mark read",
            true,
            () => readerHandlers["chapter:track"]!({ type: "chapter:track", url: newCh(7) } as never, ctx)
        ],
        ["by a visit whose page cannot be read", false, () => captureChapter(newCh(7))]
    ])("a chapter read again there is one of that site, %s", async (_how, isReadable, readAgain) => {
        if (!isReadable) {
            const site = adapter({ id: NEW_ID, hosts: [NEW_ID], blocked: true })
            site.listChapters = async () => listing(NEW_ID, newCh, [6, 8, 10]) as never
            sourceRegistry.unregister(NEW_ID)
            sourceRegistry.register(site)
        }
        await readAgain()
        await settle()
        expect(await steps(newCh(7))).toEqual([newCh(6), newCh(8)])
        expect(await steps(`${newCh(7)}?page=2`)).toEqual([newCh(6), newCh(8)])
        expect(await listOn(newCh(7))).toEqual([6, 7, 8, 10].map(newCh))
        const history = (await libraryHandlers["history:list"]!({ type: "history:list" }, ctx)) as {
            chapterNumber: number
            chapterUrl: string
        }[]
        const ofSeven = history.filter(event => event.chapterNumber === 7).map(event => event.chapterUrl)
        expect([...new Set(ofSeven)]).toEqual([newCh(7), oldCh(7)])
        const stats = await libraryHandlers["stats:get"]!({ type: "stats:get" }, ctx)
        expect(stats).toMatchObject({ completedChapters: 7 })
    })
    it("its new chapters are those of that site", async () => {
        const { updatesSourcesHandlers } = await import("../updates/handlers")
        const preview = async () =>
            (
                (await updatesSourcesHandlers["updates:new-chapters"]!(
                    { type: "updates:new-chapters", mangaId: ID },
                    ctx
                )) as {
                    url: string
                }[]
            ).map(chapter => chapter.url)
        expect(await preview()).toEqual([newCh(10)])
        await db.manga.update(ID, { lastReadChapterNumber: 0 })
        expect(await preview()).toEqual([newCh(6), newCh(8), newCh(10)])
    })
    it("keeps the pages bookmarked and the copies saved of a chapter that was not read, for a site that has it", async () => {
        const { downloadsBookmarksHandlers: handlers } =
            await import("../data-sync/downloads-bookmarks-analytics-handlers")
        const site = adapter({ id: "third.example", hosts: ["third.example"] })
        const thirdCh = (n: number) => `https://third.example/manga/demo-title/chapter-${n}`
        site.listChapters = async () => listing("third.example", thirdCh, NUMBERS) as never
        sourceRegistry.unregister("third.example")
        sourceRegistry.register(site)
        await change(OLD_ID)
        const [marked, saved] = [4, 9].map(n => `${OLD_ID}:chapter:demo-title:${n}`) as [string, string]
        await db.progress.bulkDelete([marked, saved])
        await db.historyEvents.where("chapterId").anyOf([marked, saved]).delete()
        const page = { mangaId: ID, chapterId: marked, pageIndex: 2, chapterUrl: oldCh(4) }
        await handlers["bookmark:toggle"]!(
            { type: "bookmark:toggle", ...page, mangaTitle: "Demo Title", chapterTitle: "Chapter 4" } as never,
            ctx
        )
        await db.downloads.put({ chapterId: saved, mangaId: ID, pages: [], downloadedAt: 1 } as never)
        await change(NEW_ID)
        expect(await steps(newCh(6))).toEqual([null, newCh(8)])
        await change("third.example")
        const [markedNow, savedNow] = [4, 9].map(n => `third.example:chapter:demo-title:${n}`) as [string, string]
        const pages = await handlers["bookmark:pages"]!({ type: "bookmark:pages", chapterId: markedNow }, ctx)
        expect(pages).toEqual([2])
        const copy = { type: "chapter:download:get", chapterId: savedNow } as const
        expect(await handlers["chapter:download:get"]!(copy, ctx)).toMatchObject({ mangaId: ID })
    })
    it("keeps its own readings of a chapter that another title of the library was read in", async () => {
        const readingsOf = async (mangaId: string) =>
            ((await libraryHandlers["history:list"]!({ type: "history:list" }, ctx)) as any[])
                .filter(event => event.mangaId === mangaId)
                .map(event => [event.type, event.chapterNumber])
                .sort()
        const before = await readingsOf(ID)
        await change(OLD_ID)
        // The other title was set back since: it has no read mark there.
        await db.manga.put({ ...(await db.manga.get(ID))!, id: "other", title: "Demo Title (colour)" })
        const there = { mangaId: "other", chapterId: `${NEW_ID}:chapter:demo-title:6`, occurredAt: 5 }
        await db.historyEvents.bulkAdd([
            { ...there, type: "started" },
            { ...there, type: "completed" }
        ])
        await change(NEW_ID)
        expect(before).toContainEqual(["completed", 6])
        expect(await readingsOf(ID)).toEqual(before)
    })
    it("has the address of the site it is on for a chapter whose page neither site could be read on", async () => {
        for (const id of [OLD_ID, NEW_ID]) {
            const site = adapter({ id, hosts: [id], blocked: true })
            site.listChapters = async () => (id === NEW_ID ? listing(NEW_ID, newCh, [6, 8, 10]) : []) as never
            site.match = url =>
                url.hostname === id ? (url.pathname.includes("/chapter-") ? "chapter" : "manga") : "none"
            site.parseMangaUrl = url => ({ sourceMangaId: "demo-title", mangaUrl: `${url.origin}/manga/demo-title` })
            sourceRegistry.unregister(id)
            sourceRegistry.register(site)
        }
        await captureChapter(oldCh(12))
        const there = `${newCh(12)}-50-lanterns`
        await captureChapter(there)
        const rows = (await db.chapters.where("mangaId").equals(ID).toArray()).filter(row => row.sortKey === 12)
        expect(rows.filter(row => row.sourceId === NEW_ID).map(row => row.url)).toEqual([there])
    })
    // A title takes the id of the site it is on when that site is followed, or when its series has another name there.
    describe.each([
        ["the site is followed", `detected:${NEW_ID}`, false],
        ["the site is followed and another device had it there first", `detected:${NEW_ID}`, true],
        ["its series got another name", NEW_ID, false],
        ["its series got another name that the library has", NEW_ID, true]
    ])("and that then takes the id of that site, as %s", (_when, from, isThere) => {
        const MOVED_ID = `${NEW_ID}:manga:demo-title`
        beforeEach(async () => {
            if (from !== NEW_ID) {
                await db.manga.update(ID, { sourceId: from })
                await db.chapters.where("sourceId").equals(NEW_ID).modify({ sourceId: from })
            }
            if (isThere) await db.manga.put({ ...(await db.manga.get(ID))!, id: MOVED_ID, sourceId: NEW_ID })
            const { carryDetectedTitlesOver, moveTitlesUnder } = await import("../sources/add-source-handlers")
            const moves = from === NEW_ID ? moveTitlesUnder(from, NEW_ID) : carryDetectedTitlesOver(at, NEW_ID)
            expect(await moves).toBe(1)
        })
        const at = new URL(newCh(8))

        it("keeps what was read on the old site as chapters of the old site", async () => {
            expect((await db.manga.toArray()).map(title => title.id)).toEqual([MOVED_ID])
            const rows = await db.chapters.orderBy("sortKey").toArray()
            expect(rows.map(row => [row.mangaId, row.sourceId, row.sortKey])).toEqual(
                NUMBERS.filter(n => n !== 9).map(n => [MOVED_ID, [6, 8, 10].includes(n) ? NEW_ID : OLD_ID, n])
            )
            expect(await steps(newCh(6))).toEqual([null, newCh(8)])
            expect(await listOn(newCh(8))).toEqual([newCh(6), newCh(8), newCh(10)])
            const stats = await libraryHandlers["stats:get"]!({ type: "stats:get" }, ctx)
            expect(stats).toMatchObject({ completedChapters: 7 })
        })
    })
    it("and a page of the old site still steps to its chapters", async () => {
        expect(await steps(oldCh(4))).toEqual([oldCh(3), oldCh(5)])
    })
})

describe("a title that came back to a site that is only detected", () => {
    it("has a chapter in its list that was read on the site it was on in between", async () => {
        const id = "detected:old-detected.com:manga:demo-title"
        const at = (n: number) => `https://old-detected.com/manga/demo-title/chapter-${n}`
        await moved({ sourceId: "detected:old-detected.com", mangaUrl: at(9).replace(/.chapter-9$/, "") }, id)
        await db.chapters.bulkDelete([8, 9].map(n => `${NEW_ID}:chapter:demo-title:${n}`))
        await readerHandlers["work:record-chapter-list"]!(
            {
                type: "work:record-chapter-list",
                url: at(9),
                items: [8, 9, 10, 11, 12].map(n => ({ url: at(n), text: `Chapter ${n}` }))
            } as never,
            ctx
        )
        const urls = (await db.chapters.where("mangaId").equals(id).toArray()).map(chapter => chapter.url)
        expect(urls).toContain(at(10))
    })
})

describe("a title that was not moved", () => {
    const M = "multi.example"
    const MID = `${M}:manga:demo-title`
    const hosts = [M, "read.multi.example"]
    const at = (h: string, n: number) => `https://${h}/manga/demo-title/chapter-${n}`
    async function own(over: Record<string, unknown>, numbers: number[]) {
        await moved({ sourceId: M, mangaUrl: `https://${M}/manga/demo-title`, sourceUrl: at(M, 10), ...over }, MID)
        await db.chapters.clear()
        for (const n of numbers)
            await db.chapters.put({
                id: `${M}:chapter:demo-title:${n}`,
                mangaId: MID,
                sourceId: M,
                title: `Chapter ${n}`,
                url: at(M, n),
                sortKey: n
            })
    }

    it("dismissed row of a site with two addresses comes back on a visit to the other address", async () => {
        sourceRegistry.register(adapter({ id: M, hosts }))
        await own({ sourceId: "manual", manualTracking: true }, [8, 9, 10])
        await captureChapter(at("read.multi.example", 11))
        const row = await db.manga.get(MID)
        expect([row?.sourceId, row?.latestChapterNumber]).toEqual([M, 11])
    })

    it("resume keeps the read link on the site's other address while the site is not registered", async () => {
        await own({ lastReadChapterNumber: 20, lastReadChapterUrl: at("read.multi.example", 20) }, [1, 2])
        expect(await resume(MID)).toBe(at("read.multi.example", 20))
    })

    it("resume on an imported www row whose site was added later opens the next chapter", async () => {
        const host = "www.late.example"
        const id = `${host}:manga:demo-title`
        sourceRegistry.register(adapter({ id: "late.example", hosts: ["late.example", host] }))
        await db.manga.put({
            id,
            title: "Demo Title",
            normalizedTitle: "demo title",
            authors: [],
            status: "unknown",
            addedAt: 1,
            updatedAt: 1,
            sourceId: host,
            sourceMangaId: "demo-title",
            manualTracking: true,
            mangaUrl: `https://${host}/manga/demo-title`,
            sourceUrl: at(host, 90),
            lastReadChapterNumber: 90,
            lastReadChapterId: `${id}:ext:ch-90`,
            latestChapterNumber: 90,
            latestChapterId: `${id}:ext:ch-90`
        } as never)
        await db.chapters.put({
            id: `${id}:ext:ch-90`,
            mangaId: id,
            sourceId: host,
            title: "Chapter 90",
            url: at(host, 90),
            sortKey: 90
        })
        await readerHandlers["chapter:track"]!({ type: "chapter:track", url: at(host, 100) } as never, ctx)
        expect(await db.manga.count()).toBe(1)
        await readerHandlers["work:record-chapter-list"]!(
            {
                type: "work:record-chapter-list",
                url: at(host, 100),
                items: Array.from({ length: 31 }, (_, i) => 95 + i).map(n => ({
                    url: at(host, n),
                    text: `Chapter ${n}`
                }))
            } as never,
            ctx
        )
        expect((await db.manga.get(id))?.lastReadChapterNumber).toBe(100)
        expect(await resume(id)).toBe(at(host, 101))
    })

    it("same row, read chapter stored before its link was kept", async () => {
        const host = "www.late.example"
        const id = `${host}:manga:demo-title`
        await own({}, [])
        await db.manga.clear()
        await db.manga.put({
            id,
            title: "Demo Title",
            normalizedTitle: "demo title",
            authors: [],
            status: "unknown",
            addedAt: 1,
            updatedAt: 1,
            sourceId: host,
            mangaUrl: `https://${host}/manga/demo-title`,
            sourceUrl: at(host, 5),
            lastReadChapterNumber: 5,
            lastReadChapterId: `${id}:ext:ch-5`
        } as never)
        for (const [n, sourceId] of [
            [1, host],
            [5, "late.example"]
        ] as const)
            await db.chapters.put({
                id: `${id}:ext:ch-${n}`,
                mangaId: id,
                sourceId,
                title: `Chapter ${n}`,
                url: at(host, n),
                sortKey: n
            })
        expect(await resume(id)).toBe(at(host, 5))
    })
})

describe("what counts as the same site", () => {
    it("www, http and port variants of the own host are the same site", async () => {
        const { isOnAnotherSite } = await import("../../core/repositories/titles")
        for (const mangaUrl of ["http://a.example/x", "https://www.a.example/x", "https://a.example:8443/x"])
            expect(
                isOnAnotherSite(
                    { sourceId: "manual", mangaUrl, sourceUrl: "" },
                    { sourceId: "a", url: "https://a.example/y" }
                )
            ).toBe(false)
        expect(
            isOnAnotherSite({ sourceId: "manual", sourceUrl: "" }, { sourceId: "a", url: "https://a.example/y" })
        ).toBe(false)
    })

    it.each([
        ["first.shared.example", "second.shared.example"],
        ["example.com", "notexample.com"],
        ["old.example", "new.example"]
    ])("%s and %s are two sites", async (own, visited) => {
        const { isOnAnotherSite } = await import("../../core/repositories/titles")
        const title = { sourceId: "a", mangaUrl: `https://${own}/x`, sourceUrl: "" }
        expect(isOnAnotherSite(title, { sourceId: "b", url: `https://${visited}/x`, domains: [visited] })).toBe(true)
    })
    it("detected page visit of a moved title counts as reading only", async () => {
        const id = "detected:old-detected.com:manga:demo-title"
        await moved({}, id)
        const before = await db.manga.get(id)
        const url = "https://old-detected.com/manga/demo-title/chapter-12"
        await readerHandlers["work:track-detected"]!(
            { type: "work:track-detected", url } as never,
            { sender: { tab: { id: 1, url }, url, frameId: 0 } } as never
        )
        const row = await db.manga.get(id)
        expect(row?.lastReadChapterNumber).toBe(12)
        for (const f of ["sourceId", "mangaUrl", "sourceUrl", "latestChapterNumber", "title"] as const)
            expect(row?.[f]).toEqual(before?.[f])
        expect(await resume(id)).toBe(newCh(10))
    })
    it("switch back to the old site after reading there", async () => {
        const back = adapter({ id: OLD_ID, hosts: ["old.example"] })
        back.listChapters = async () =>
            [9, 10, 11, 12].map(n => ({
                id: `${OLD_ID}:chapter:demo-title:${n}`,
                mangaId: ID,
                sourceId: OLD_ID,
                title: `Chapter ${n}`,
                url: oldCh(n),
                sortKey: n,
                sourceChapterId: String(n),
                language: "en"
            }))
        sourceRegistry.register(back)
        await moved()
        await captureChapter(oldCh(11))
        await libraryHandlers["library:switch"]!(
            {
                type: "library:switch",
                mangaId: ID,
                sourceId: OLD_ID,
                sourceMangaId: "demo-title",
                mangaUrl: "https://old.example/manga/demo-title"
            } as never,
            ctx
        )
        const row = await db.manga.get(ID)
        expect([row?.sourceId, row?.lastReadChapterNumber, row?.latestChapterNumber]).toEqual([OLD_ID, 11, 12])
        expect(await resume(ID)).toBe(oldCh(12))
        expect((await db.chapters.where("mangaId").equals(ID).toArray()).every(c => c.sourceId === OLD_ID)).toBe(true)
    })
})
