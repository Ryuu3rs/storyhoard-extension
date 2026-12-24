import "fake-indexeddb/auto"
import { sourceRegistry } from "@amr/sources"
import type { CaptureSignals } from "@amr/source-engine"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import type { HandlerContext, HandlerMap } from "../../background/handler-types"
import { db, type LibraryManga } from "../../core/db/database"
import { _resetProtectedStoreForTests } from "../../core/protected-store"
import { setOnHold } from "../../core/repositories/titles"
import { invalidateAllViews } from "../../core/views/keyed-view"
import { storageReturnsCopies } from "../../test-support/fake-storage"
import { skipPauses } from "../../test-support/skip-pauses"

// The real capture, engine, chapter list refresh and update check. Only the browser, the network and the pauses
// are stood in for.

const HOUR_MS = 60 * 60 * 1000
skipPauses(HOUR_MS)
storageReturnsCopies()

const captureTabSignalsMock = vi.fn()
vi.mock("./arch-sources", async importOriginal => ({
    ...(await importOriginal<typeof import("./arch-sources")>()),
    captureTabSignals: (...args: unknown[]) => captureTabSignalsMock(...args)
}))
const notifyMock = vi.fn()
vi.mock("../updates/notifications", () => ({ notifyNewChapters: (...args: unknown[]) => notifyMock(...args) }))

const tabs = { get: vi.fn(), query: vi.fn(async () => []), create: async () => Promise.reject(new Error("no tab")) }
const contains = vi.fn(async () => true)
const shownOnPage = vi.fn<() => unknown>()
vi.stubGlobal("browser", {
    permissions: { contains, request: async () => true, getAll: async () => ({ origins: [] }) },
    tabs,
    scripting: { executeScript: async () => [{ result: shownOnPage() }] },
    storage: fakeBrowser.storage,
    runtime: { getURL: (p: string) => `chrome-extension://amr-id/${p}`, getManifest: () => ({ version: "1.0.0" }) },
    action: { setBadgeBackgroundColor: async () => undefined, setBadgeText: async () => undefined }
})

const BARE = "https://reader.example"
const WWW = "https://www.reader.example"
let answer: (url: string) => Response
const asked: string[] = []
const siteAnswers = (next: typeof answer) => {
    clearSourceResponseCaches()
    answer = next
}
vi.stubGlobal("fetch", async (input: unknown) => {
    const url = String(input instanceof Request ? input.url : input)
    asked.push(url)
    return Object.defineProperty(answer(url), "url", { value: url })
})
// The site lists every series of its /manga folder up to this chapter, on both addresses.
const siteLists = (last: number) =>
    siteAnswers(url => {
        const { pathname } = new URL(url)
        if (!/^\/manga\/[^/]+\/?$/.test(pathname)) return new Response("gone", { status: 404 })
        const links = Array.from(
            { length: last },
            (_, i) => `<a href="${pathname}/chapter-${i + 1}">Chapter ${i + 1}</a>`
        )
        return new Response(`<html><body>${links.join("")}</body></html>`, {
            headers: { "content-type": "text/html" }
        })
    })

const { addSourceHandlers } = await import("./add-source-handlers")
const { resyncStoredArchProfiles } = await import("./arch-sources")
const { readerHandlers } = await import("../on-page/handlers")
const { captureChapter, nameTitleFromTab } = await import("../on-page/capture")
const { clearSourceResponseCaches, resolveCoverFor } = await import("./sources")
const { checkScheduledUpdates, checkUpdates, statusWithSiteOffTitles, updatesSourcesHandlers } =
    await import("../updates/handlers")
const { _awaitRefreshesForTests, _resetRefreshCooldownForTests, scheduleChapterListRefresh } =
    await import("../updates/chapter-cache")
const { listSiteSessions } = await import("./site-session")
const { beginUserSourcesInit } = await import("../../background/user-sources-ready")

const SITE = "reader.example"
const HELD = `detected:${SITE}:manga:other-title`
const OWN = `${SITE}:manga:other-title`
const IMPORTED = "import:manga:77"
const chapter = (n: number | string, host = BARE, folder = "manga") => `${host}/${folder}/other-title/chapter-${n}`
const fromPopup = { sender: { url: "chrome-extension://amr-id/popup.html" } } as unknown as HandlerContext
const fromPage = (url: string) => ({ sender: { tab: { id: 7, url } } }) as unknown as HandlerContext
const ask = async (type: string, url: string, more: object = {}) =>
    (await readerHandlers[type as keyof HandlerMap]!({ type, url, ...more } as never, fromPage(url))) as Record<
        string,
        unknown
    >

async function addSite(): Promise<void> {
    const url = `${WWW}/manga/demo-title/chapter-2`
    tabs.get.mockResolvedValue({ id: 7, url })
    captureTabSignalsMock.mockResolvedValue({
        url,
        ogTitle: "Demo Title Chapter 2 | Example Reader",
        ogSiteName: "Example Reader",
        links: [1, 3].map(n => ({ href: `/manga/demo-title/chapter-${n}`, text: `Chapter ${n}` })),
        images: []
    } satisfies CaptureSignals)
    const added = await addSourceHandlers["source:add-from-tab"]!(
        { type: "source:add-from-tab", url, tabId: 7 },
        fromPopup
    )
    expect(added).toMatchObject({ ok: true })
    expect(sourceRegistry.get(SITE)?.manifest.domains).toEqual(["www.reader.example"])
    await _awaitRefreshesForTests()
    await Promise.all(["manga", "sourceLinks", "chapters", "progress"].map(name => db.table(name).clear()))
}

async function switchSite(on: boolean, row = undefined as unknown): Promise<unknown> {
    const stored = row ?? (await db.archProfiles.get(SITE))
    if (on) await db.archProfiles.put(stored as never)
    else await db.archProfiles.delete(SITE)
    await resyncStoredArchProfiles()
    expect(sourceRegistry.get(SITE) !== undefined).toBe(on)
    return stored
}

// The page opened in a tab, and then what the panel it gets sends.
async function open(url: string): Promise<void> {
    tabs.get.mockResolvedValue({ id: 7, url, status: "complete" })
    const { supported } = await captureChapter(url)
    await ask(supported ? "chapter:track" : "work:track-detected", url)
    await _awaitRefreshesForTests()
}

// A title of the series with its own chapters read, and one far ahead that only it has.
async function put(id: string, sourceId: string, read: number[], only: number, at: Partial<LibraryManga> = {}) {
    const mangaUrl = at.mangaUrl ?? `${WWW}/manga/other-title`
    const last = Math.max(...read)
    await db.manga.put({
        id,
        sourceId,
        title: "Other Title",
        normalizedTitle: "other title",
        authors: [],
        status: "unknown",
        addedAt: 1,
        updatedAt: 1,
        sourceMangaId: "other-title",
        mangaUrl,
        sourceUrl: `${mangaUrl}/chapter-${last}`,
        lastReadChapterNumber: last,
        lastReadChapterId: `${id}:ext:ch-${last}`,
        latestChapterNumber: 5,
        ...at
    } as LibraryManga)
    await db.sourceLinks.put({
        mangaId: id,
        sourceId,
        sourceMangaId: "other-title",
        url: mangaUrl,
        addedAt: 1,
        updatedAt: 1
    })
    await db.chapters.bulkPut(
        [...read, only].map(n => ({
            id: `${id}:ext:ch-${n}`,
            mangaId: id,
            sourceId,
            title: `Chapter ${n}`,
            url: `${mangaUrl}/chapter-${n}`,
            sortKey: n
        }))
    )
    await db.progress.bulkPut(
        read.map(n => ({
            mangaId: id,
            chapterId: `${id}:ext:ch-${n}`,
            pageIndex: 0,
            pageCount: 1,
            completed: true,
            updatedAt: 1
        }))
    )
}

const LIBRARY: Record<string, () => Promise<void>> = {
    held: () => put(HELD, `detected:${SITE}`, [1, 2], 41, { mangaUrl: `${BARE}/manga/other-title` }),
    own: () => put(OWN, SITE, [1, 2], 42),
    imported: () => put(IMPORTED, SITE, [1, 2], 43),
    moved: () => put(HELD, "elsewhere.example", [1, 2], 44, { mangaUrl: "https://elsewhere.example/title/other" })
}

// Each title with the chapters it lists, and the ones marked read.
async function chaptersOf(id: string) {
    const rows = await db.chapters.where("mangaId").equals(id).sortBy("sortKey")
    const done = new Set((await db.progress.toArray()).filter(row => row.completed).map(row => row.chapterId))
    return {
        listed: rows.map(row => row.sortKey),
        marked: rows.filter(row => done.has(row.id)).map(row => row.sortKey)
    }
}
const upTo = (last: number) => Array.from({ length: last }, (_, i) => i + 1)
type Status = { checked: number; updated: number; failed: number; relinkTitles?: { mangaId: string }[] } & Record<
    string,
    unknown
>
const status = async () => (await fakeBrowser.storage.local.get("updateStatus"))["updateStatus"] as Status

beforeEach(async () => {
    vi.clearAllMocks()
    fakeBrowser.reset()
    await _resetProtectedStoreForTests()
    beginUserSourcesInit(async () => undefined)
    sourceRegistry.unregister(SITE)
    await Promise.all(db.tables.map(table => table.clear()))
    await resyncStoredArchProfiles()
    invalidateAllViews()
    _resetRefreshCooldownForTests()
    contains.mockResolvedValue(true)
    siteLists(5)
    await addSite()
    asked.length = 0
})

describe("new chapters of a series the added site reads", () => {
    const FIRST = chapter("1-the-storm")
    it.each([
        ["opened at a titled chapter on the other address", [FIRST, chapter(2, WWW), chapter(3, WWW)]],
        ["read on the other address throughout", [FIRST, chapter(2), chapter(3)]]
    ])("%s: they are found once and announced once", async (_name, urls) => {
        for (const url of urls) await open(url)
        const titles = await db.manga.toArray()
        expect(titles).toHaveLength(1)
        const { id } = titles[0]!

        siteLists(9)
        await checkUpdates()
        expect(await status()).toMatchObject({ checked: 1, updated: 1, failed: 0 })
        expect(await db.manga.toArray()).toMatchObject([{ id, latestChapterNumber: 9, lastReadChapterNumber: 3 }])
        expect(await chaptersOf(id)).toEqual({ listed: upTo(9), marked: [1, 2, 3] })
        const announced = () => notifyMock.mock.calls.flatMap(([titles]) => titles)
        expect(announced()).toEqual(["Other Title"])

        await checkUpdates()
        expect(await status()).toMatchObject({ checked: 1, updated: 0 })
        expect(announced()).toEqual(["Other Title"])
    })

    it("read while the site was off, which then registers without Turn on", async () => {
        const row = await switchSite(false)
        for (const n of [1, 2]) await open(chapter(n))
        siteLists(9)
        await checkUpdates()
        expect(await status()).toMatchObject({ checked: 0 })

        siteLists(5)
        await switchSite(true, row)
        await open(chapter(3))
        siteLists(9)
        await checkScheduledUpdates()
        expect(await status()).toMatchObject({ checked: 1, updated: 1 })
        expect(await chaptersOf(HELD)).toEqual({ listed: upTo(9), marked: [1, 2, 3] })
        expect(await db.manga.count()).toBe(1)
    })

    it.each([
        ["held", HELD],
        ["held own", OWN],
        ["held imported", IMPORTED]
    ])("a library with %s checks the series under one title", async (kinds, checked) => {
        for (const kind of kinds.split(" ")) await LIBRARY[kind]!()
        const others = (await db.manga.toArray()).filter(row => row.id !== checked)
        siteLists(9)
        await checkUpdates()
        expect(await status()).toMatchObject({ checked: 1, updated: 1, failed: 0 })
        siteLists(10)
        await checkUpdates([SITE])
        expect((await db.manga.get(checked))?.latestChapterNumber).toBe(10)
        for (const other of others) expect(await db.manga.get(other.id)).toEqual(other)
    })

    it.each([
        ["held", HELD],
        ["held own", OWN],
        ["held imported", IMPORTED]
    ])("a library with %s is listed once when the site is off, and once when it refuses", async (kinds, listed) => {
        for (const kind of kinds.split(" ")) await LIBRARY[kind]!()
        siteAnswers(() => new Response("no", { status: 403 }))
        await checkUpdates()
        expect(await status()).toMatchObject({ checked: 0, skippedSources: { [SITE]: 1 } })

        await _resetProtectedStoreForTests()
        contains.mockResolvedValue(false)
        invalidateAllViews()
        await checkUpdates()
        expect((await status()).relinkTitles).toMatchObject([{ mangaId: listed, sourceId: SITE, reason: "site-off" }])
        expect(((await statusWithSiteOffTitles()) as unknown as Status).relinkTitles).toHaveLength(1)

        await setOnHold(listed, true)
        expect(((await statusWithSiteOffTitles()) as unknown as Status).relinkTitles).toEqual([])
    })

    it("does not check a series the site cannot read, or one kept on a site that is gone", async () => {
        const lastChecked = () =>
            updatesSourcesHandlers["updates:last-checked"]!(
                { type: "updates:last-checked", mangaId: HELD } as never,
                fromPopup
            )
        await put(HELD, `detected:${SITE}`, [1, 2], 41, { mangaUrl: `${BARE}/novel/read/other-title/volume` })
        const before = await db.manga.toArray()
        await checkUpdates()
        expect(await status()).toMatchObject({ checked: 0, needsRelink: {} })
        expect(await db.manga.toArray()).toEqual(before)
        expect(await lastChecked()).toBeNull()

        await LIBRARY["held"]!()
        await checkUpdates()
        expect(await lastChecked()).toEqual(expect.any(Number))
        await switchSite(false)
        expect(await lastChecked()).toBeNull()
        await LIBRARY["moved"]!()
        expect(await lastChecked()).toEqual(expect.any(Number))
    })
})

describe("every path of one page works on the same title", () => {
    const FAR = 6
    const items = (host: string) => upTo(8).map(n => ({ url: chapter(n, host), text: `Chapter ${n}` }))
    // Which title each path chose, told by the title it names, lists or changes.
    const PATHS: Record<string, (host: string) => Promise<string | undefined>> = {
        "the visit": async host => {
            await open(chapter(3, host))
            const read = (await db.manga.toArray()).filter(row => row.lastReadChapterNumber === 3)
            return read.map(row => row.id).join()
        },
        "a Mark read click": async host => {
            await ask("chapter:track", chapter(3, host))
            const read = (await db.manga.toArray()).filter(row => row.lastReadChapterNumber === 3)
            return read.map(row => row.id).join()
        },
        "the panel on a chapter read before": async host =>
            (await ask("chapter:siblings", chapter(2, host)))["mangaId"] as string,
        "the panel on a chapter known by its number": async host => {
            await db.chapters.toCollection().modify(row => {
                row.url = `${row.url}?from=list`
            })
            return (await ask("chapter:siblings", chapter(2, host)))["mangaId"] as string
        },
        "the panel's chapter list": async host => {
            const listed = (await ask("work:chapter-list", chapter(2, host))) as unknown as { sortKey: number }[]
            const last = Math.max(...listed.map(row => row.sortKey))
            return (await db.chapters.filter(row => row.sortKey === last).first())?.mangaId
        },
        "the list its page shows": async host => {
            await ask("work:record-chapter-list", chapter(2, host), { items: items(host) })
            const rows = (await db.chapters.toArray()).filter(row => row.sortKey === FAR)
            return rows.map(row => row.mangaId).join()
        },
        "the list the site gives": async host => {
            siteLists(8)
            await ask("work:chapter-list", chapter(2, host))
            await _awaitRefreshesForTests()
            const rows = (await db.chapters.toArray()).filter(row => row.sortKey === FAR)
            return rows.map(row => row.mangaId).join()
        },
        "the name its page shows": async () => {
            const url = chapter(2, WWW)
            shownOnPage.mockReturnValue({
                url,
                ogTitle: "Other Title: The Long Way Home Chapter 2",
                docTitle: "Other Title: The Long Way Home Chapter 2",
                headings: ["Other Title: The Long Way Home"]
            })
            await nameTitleFromTab(7, url)
            const named = (await db.manga.toArray()).filter(row => row.title !== "Other Title")
            return named.map(row => row.id).join()
        }
    }
    const expected: Record<string, string> = {
        held: HELD,
        own: OWN,
        imported: IMPORTED,
        "held own": OWN,
        "held imported": IMPORTED
    }

    for (const [kinds, title] of Object.entries(expected))
        for (const host of [BARE, WWW])
            it.each(Object.keys(PATHS))(`${kinds} on ${host}: %s`, async path => {
                for (const kind of kinds.split(" ")) await LIBRARY[kind]!()
                const before = await db.manga.count()
                expect(await PATHS[path]!(host)).toBe(title)
                expect(await db.manga.count()).toBe(before)
            })

    it.each([BARE, WWW])("a title moved to another site gets the reading on %s, and no list or name", async host => {
        await LIBRARY["moved"]!()
        expect(await PATHS["the visit"]!(host)).toBe(HELD)
        expect(await PATHS["the list its page shows"]!(host)).toBe("")
        expect(await PATHS["the name its page shows"]!(host)).toBe("")
        expect((await ask("chapter:siblings", chapter(3, host)))["mangaId"]).toBe(HELD)
    })
})

describe("a title whose stored address is the other one of its site", () => {
    const addedFromBare = async () => {
        const row = (await switchSite(false)) as { profile: object }
        const profile = { ...row.profile, origin: BARE, domains: [SITE], origins: [`${BARE}/*`] }
        await switchSite(true, { ...row, profile })
    }
    // The first list of a title moved under an added site is where its counting starts, so it announces nothing.
    const STORED: [string, string, string, () => Promise<unknown>, string[]][] = [
        [
            "read there before the site was added",
            BARE,
            WWW,
            async () => {
                await LIBRARY["held"]!()
                await switchSite(true, await switchSite(false))
                const { promoteDetectedManga } = await import("../../core/repositories/library")
                const { identifyUnder } = await import("./sources")
                await promoteDetectedManga(`detected:${SITE}`, SITE, identifyUnder(SITE))
            },
            []
        ],
        [
            "synced from a device that added the site from there",
            BARE,
            WWW,
            () => put(OWN, SITE, [1, 2], 41, { mangaUrl: `${BARE}/manga/other-title` }),
            ["Other Title"]
        ],
        [
            "synced with www to a device that added the site without it",
            WWW,
            BARE,
            async () => {
                await addedFromBare()
                await LIBRARY["own"]!()
            },
            ["Other Title"]
        ]
    ]
    const originsAsked = () => [...new Set(asked.map(url => new URL(url).origin))]
    const announced = () => notifyMock.mock.calls.flatMap(([titles]) => titles)

    it.each(STORED)(
        "%s: it is checked at the address the site may read",
        async (_name, stored, allowed, store, first) => {
            await store()
            const before = await db.manga.toArray()
            expect(before).toMatchObject([{ id: OWN, mangaUrl: `${stored}/manga/other-title` }])
            siteLists(9)
            await checkUpdates()
            expect((await status())["errors"]).toEqual([])
            expect(await status()).toMatchObject({ checked: 1, updated: first.length, failed: 0 })
            expect(announced()).toEqual(first)
            expect(originsAsked()).toEqual([allowed])
            expect(await db.manga.toArray()).toMatchObject([
                { id: OWN, mangaUrl: before[0]!.mangaUrl, lastReadChapterNumber: 2, latestChapterNumber: 9 }
            ])
            expect((await db.sourceLinks.toArray()).map(row => row.url)).toEqual([before[0]!.mangaUrl])
            const { listed, marked } = await chaptersOf(OWN)
            expect(listed.filter(n => n < 10)).toEqual(upTo(9))
            expect(marked).toEqual([1, 2])

            siteLists(10)
            await checkUpdates()
            expect(await status()).toMatchObject({ checked: 1, updated: 1, failed: 0 })
            expect(announced()).toEqual([...first, "Other Title"])
        }
    )

    it.each(STORED)(
        "%s: nothing is announced when the site has nothing new",
        async (_name, _stored, _allowed, store) => {
            await store()
            siteLists(5)
            await checkUpdates()
            expect(await status()).toMatchObject({ checked: 1, updated: 0, failed: 0 })
            expect(announced()).toEqual([])
        }
    )

    it.each(STORED)("%s: its list and cover are read there too", async (_name, stored, allowed, store) => {
        await store()
        const { mangaUrl } = (await db.manga.get(OWN))!
        const source = sourceRegistry.get(SITE)!
        siteLists(9)
        scheduleChapterListRefresh(source, "other-title", mangaUrl!, OWN)
        await _awaitRefreshesForTests()
        expect((await chaptersOf(OWN)).listed.filter(n => n < 10)).toEqual(upTo(9))

        siteAnswers(() => new Response(`<meta property="og:image" content="${allowed}/covers/1.jpg">`))
        expect(await resolveCoverFor({ sourceId: SITE, sourceMangaId: "other-title", mangaUrl: mangaUrl! })).toBe(
            `${allowed}/covers/1.jpg`
        )
        expect(originsAsked()).toEqual([allowed])
        expect(source.chapterListRenderUrl!("other-title", `${stored}/manga/other-title`)).toBe(
            `${allowed}/manga/other-title`
        )
    })

    const CHALLENGED = "<title>Just a moment...</title><script src='/cdn-cgi/challenge-platform/x'></script>"
    const siteAsksForACheck = () =>
        siteAnswers(() => new Response(CHALLENGED, { status: 403, headers: { "cf-mitigated": "challenge" } }))
    const expectOpenedAt = async (origin: string) => {
        const openUrl = `${origin}/manga/other-title`
        expect((await status())["needsVerify"]).toMatchObject([{ origin, count: 1, openUrl }])
        expect(await listSiteSessions()).toMatchObject([{ origin, openUrl }])
    }

    it.each(STORED)("%s: a bot check is opened where it was met", async (_name, stored, allowed, store) => {
        await store()
        siteAsksForACheck()
        await checkUpdates()
        await expectOpenedAt(allowed)
        expect((await db.manga.get(OWN))!.mangaUrl).toBe(`${stored}/manga/other-title`)
    })

    it.each(STORED)("%s: so is a bot check met in a tab", async (_name, _stored, allowed, store) => {
        await store()
        const row = (await switchSite(false)) as { profile: object }
        await switchSite(true, { ...row, profile: { ...row.profile, listSource: "tab" } })
        const opened: string[] = []
        const { create } = tabs
        Object.assign(tabs, {
            create: async ({ url }: { url: string }) => {
                opened.push(url)
                tabs.get.mockResolvedValue({ id: 9, url, status: "complete" })
                return { id: 9 }
            },
            remove: async () => undefined,
            onUpdated: { addListener: () => undefined, removeListener: () => undefined }
        })
        shownOnPage.mockReturnValue(CHALLENGED)
        siteAsksForACheck()
        try {
            await checkUpdates()
        } finally {
            Object.assign(tabs, { create })
            shownOnPage.mockReset()
        }
        expect(opened).toEqual([`${allowed}/manga/other-title`])
        await expectOpenedAt(allowed)
    })

    it("fails and keeps everything when the two addresses are different sites", async () => {
        await put(OWN, SITE, [1, 2], 41, { mangaUrl: `${BARE}/manga/other-title` })
        const library = async () => [await db.manga.toArray(), await db.chapters.toArray(), await db.progress.toArray()]
        const before = await library()
        siteAnswers(() => new Response("gone", { status: 404 }))
        await checkUpdates()
        expect(await status()).toMatchObject({ updated: 0, failed: 1 })
        expect(originsAsked()).toEqual([WWW])
        expect(await library()).toEqual(before)
    })
})

describe("a title synced to a device without the site", () => {
    it.each([BARE, WWW].flatMap(host => ["3", "5-2-years-later"].map(tail => [tail, host] as const)))(
        "stays one title when chapter %s is opened there on %s",
        async (tail, host) => {
            await LIBRARY["own"]!()
            await switchSite(false)
            await open(chapter(tail, host))
            expect((await db.manga.toArray()).map(row => [row.id, row.lastReadChapterNumber, row.mangaUrl])).toEqual([
                [OWN, parseInt(tail), `${WWW}/manga/other-title`]
            ])
        }
    )

    it("leaves a series with a longer name on the other address alone", async () => {
        await LIBRARY["own"]!()
        await switchSite(false)
        await open(`${BARE}/manga/other-title-two/chapter-3`)
        expect((await db.manga.toArray()).map(row => row.id).sort()).toEqual([
            `detected:${SITE}:manga:other-title-two`,
            OWN
        ])
    })
})
