import "fake-indexeddb/auto"
import { sourceRegistry } from "@amr/sources"
import { type CaptureSignals, type SiteProfile } from "@amr/source-engine"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import type { HandlerContext } from "../../background/handler-types"
import { db } from "../../core/db/database"
import { trackExternalChapter } from "../../core/repositories/chapters"
import { removeManga } from "../../core/repositories/library"
import { _resetProtectedStoreForTests } from "../../core/protected-store"
import { storageReturnsCopies } from "../../test-support/fake-storage"

const settings = vi.hoisted(() => ({ autoAdd: true, markReadOnVisit: true }))
const captureTabSignalsMock = vi.fn()
vi.mock("./arch-sources", async importOriginal => ({
    ...(await importOriginal<typeof import("./arch-sources")>()),
    captureTabSignals: (...args: unknown[]) => captureTabSignalsMock(...args)
}))

const probeSourceMock = vi.fn()
vi.mock("@amr/source-engine", async importOriginal => ({
    ...(await importOriginal<typeof import("@amr/source-engine")>()),
    probeSource: (...args: unknown[]) => probeSourceMock(...args)
}))

vi.mock("../updates/chapter-cache", async importOriginal => ({
    ...(await importOriginal<typeof import("../updates/chapter-cache")>()),
    scheduleChapterListRefresh: vi.fn()
}))
vi.mock("../../settings", () => ({
    getSettings: async () => ({ language: "en", ...settings })
}))
vi.mock("../updates/notifications", () => ({ notifyNewChapters: vi.fn() }))
vi.mock("./tab-fetch", async importOriginal => ({
    ...(await importOriginal<typeof import("./tab-fetch")>()),
    fetchChapterHtmlViaTab: vi.fn()
}))
const panelMock = vi.fn(async (..._args: unknown[]) => true)
vi.mock("../on-page/panel-injection", () => ({ injectPanelForTab: (...args: unknown[]) => panelMock(...args) }))

storageReturnsCopies()
const permissions = { contains: vi.fn(), request: vi.fn(), remove: vi.fn(), getAll: vi.fn() }
const tabs = { get: vi.fn(), query: vi.fn() }
vi.stubGlobal("browser", {
    permissions,
    tabs,
    storage: fakeBrowser.storage,
    runtime: { getURL: (p: string) => `chrome-extension://amr-id/${p}` },
    action: {
        setBadgeBackgroundColor: vi.fn().mockResolvedValue(undefined),
        setBadgeText: vi.fn().mockResolvedValue(undefined)
    }
})

const { addSourceHandlers } = await import("./add-source-handlers")
const { readerHandlers } = await import("../on-page/handlers")
const { handleTabUpdated } = await import("../on-page/tab-updated")
const { beginUserSourcesInit } = await import("../../background/user-sources-ready")

const PROFILE_ID = "reader.example"
const WWW_CHAPTER_2 = "https://www.reader.example/manga/demo-title/chapter-2"
const fromPopup = { sender: { url: "chrome-extension://amr-id/popup.html" } } as unknown as HandlerContext
const fromPage = (url: string) => ({ sender: { tab: { id: 7, url } } }) as unknown as HandlerContext

const wwwSignals: CaptureSignals = {
    url: WWW_CHAPTER_2,
    ogTitle: "Demo Title Chapter 2 | Example Reader",
    ogSiteName: "Example Reader",
    links: [
        { href: "/manga/demo-title/chapter-1", text: "Prev" },
        { href: "/manga/demo-title/chapter-3", text: "Next" }
    ],
    images: []
}

async function addFromWww(): Promise<void> {
    tabs.get.mockResolvedValue({ id: 7, url: WWW_CHAPTER_2 })
    captureTabSignalsMock.mockResolvedValue(wwwSignals)
    const added = (await addSourceHandlers["source:add-from-tab"]!(
        { type: "source:add-from-tab", url: WWW_CHAPTER_2, tabId: 7 },
        fromPopup
    )) as { ok: boolean }
    expect(added.ok).toBe(true)
    expect(sourceRegistry.get(PROFILE_ID)?.manifest.domains).toEqual(["www.reader.example"])
}

// The page opened in a tab, as the tab listener sees it, and then what the panel it puts on that page sends.
async function open(url: string): Promise<void> {
    tabs.get.mockResolvedValue({ id: 7, url, status: "complete" })
    panelMock.mockClear()
    await handleTabUpdated(7, { url }, { id: 7, url, status: "loading" } as never)
    await handleTabUpdated(7, { status: "complete" }, { id: 7, url, status: "complete" } as never)
    await vi.waitFor(() => expect(panelMock).toHaveBeenCalled())
    const type = panelMock.mock.calls.at(-1)?.[2] === "detected" ? "work:track-detected" : "chapter:track"
    await readerHandlers[type]!({ type, url } as never, fromPage(url))
}

beforeEach(async () => {
    vi.clearAllMocks()
    Object.assign(settings, { autoAdd: true, markReadOnVisit: true })
    fakeBrowser.reset()
    await _resetProtectedStoreForTests()
    beginUserSourcesInit(async () => undefined)
    sourceRegistry.unregister(PROFILE_ID)
    await Promise.all([
        db.archProfiles.clear(),
        db.manga.clear(),
        db.chapters.clear(),
        db.progress.clear(),
        db.historyEvents.clear(),
        db.sourceLinks.clear(),
        db.sourcePrefs.clear(),
        db.versions.clear()
    ])
    tabs.query.mockResolvedValue([])
    permissions.contains.mockResolvedValue(true)
    permissions.request.mockResolvedValue(true)
    permissions.getAll.mockResolvedValue({ origins: [] })
    probeSourceMock.mockImplementation(async (profile: SiteProfile) => ({
        ok: true,
        effectiveOrigin: profile.origin,
        originCorrected: false,
        profile,
        stages: [{ stage: "chapters", ok: true, detail: "2 chapter(s)" }]
    }))
})

const BARE = "https://reader.example"
const WWW = "https://www.reader.example"
const HELD = "detected:reader.example:manga:other-title"
const OWN = `${PROFILE_ID}:manga:other-title`

// What an older version left: a site added from www, and a series read only where that version did not read the site,
// so it was kept under the detected one.
async function heldBefore(folder = "manga", chapters = [1, 2]): Promise<void> {
    await addFromWww()
    for (const number of chapters)
        await trackExternalChapter({
            url: `${BARE}/${folder}/other-title/chapter-${number}`,
            sourceId: "detected:reader.example",
            completed: true,
            createIfMissing: true,
            mangaInfo: { sourceMangaId: "other-title", mangaUrl: `${BARE}/${folder}/other-title` },
            number
        })
    await db.manga.update(HELD, { rating: 5, categories: ["keep"] })
}

// Everything the reader would miss, title by title.
async function library() {
    const titles = await db.manga.orderBy("id").toArray()
    return Promise.all(
        titles.map(async ({ id, rating, categories, lastReadChapterNumber }) => {
            const rows = await db.chapters.where("mangaId").equals(id).sortBy("sortKey")
            const progress = await db.progress.where("mangaId").equals(id).toArray()
            const done = new Set(progress.filter(row => row.completed).map(row => row.chapterId))
            const events = await db.historyEvents.where("mangaId").equals(id).toArray()
            return {
                id,
                rating,
                categories,
                read: lastReadChapterNumber,
                chapters: rows.map(row => row.sortKey),
                marked: rows.filter(row => done.has(row.id)).map(row => row.sortKey),
                finished: events.filter(event => event.type === "completed").length
            }
        })
    )
}

const upTo = (read: number, id = HELD) => {
    const numbers = Array.from({ length: read }, (_, at) => at + 1)
    return { id, rating: 5, categories: ["keep"], read, chapters: numbers, marked: numbers, finished: read }
}

const chapter = (n: number, host = BARE) => `${host}/manga/other-title/chapter-${n}`

describe("a series kept under the detected site of a site that is added", () => {
    it.each([
        ["the bare address", [chapter(3)]],
        ["the site's own address", [chapter(3, WWW)]],
        ["one address after the other", [chapter(3), chapter(4, WWW), chapter(5)]],
        ["the same chapter on both addresses", [chapter(3), chapter(3, WWW), chapter(3)]]
    ])("goes on as one title when read on %s", async (_name, visits) => {
        await heldBefore()
        expect(await library()).toEqual([upTo(2)])

        for (const url of visits) await open(url)

        expect(await library()).toEqual([upTo(Math.max(...visits.map(url => Number(url.split("-").at(-1)))))])
        expect((await db.manga.get(HELD))?.sourceId).toBe("detected:reader.example")
        const sources = (await db.chapters.where("mangaId").equals(HELD).toArray()).map(row => row.sourceId)
        expect(new Set(sources)).toEqual(new Set(["detected:reader.example"]))
    })

    it("goes on with auto-add off", async () => {
        await heldBefore()
        settings.autoAdd = false
        await open(chapter(3))
        expect(await library()).toEqual([upTo(3)])
    })

    it("goes on from a Mark read click on a detected panel that was already up", async () => {
        await heldBefore()
        await readerHandlers["work:track-detected"]!(
            { type: "work:track-detected", url: chapter(3), markRead: true },
            fromPage(chapter(3))
        )
        expect(await library()).toEqual([upTo(3)])
    })

    it("takes the list shown on its page, and the panel names it", async () => {
        await heldBefore()
        await open(chapter(3))
        const items = [1, 2, 3, 4, 5].map(n => ({ url: chapter(n), text: `Chapter ${n}` }))
        const listed = await readerHandlers["work:record-chapter-list"]!(
            { type: "work:record-chapter-list", url: chapter(3), items },
            fromPage(chapter(3))
        )
        expect(listed).toMatchObject({ recorded: 5 })
        expect(await library()).toEqual([{ ...upTo(3), chapters: [1, 2, 3, 4, 5] }])
        for (const host of [BARE, WWW]) {
            const beside = await readerHandlers["chapter:siblings"]!(
                { type: "chapter:siblings", url: chapter(3, host) },
                fromPage(chapter(3, host))
            )
            expect(beside).toMatchObject({ mangaId: HELD })
        }
    })

    it("is not mixed with a series of the same name in another folder of the site", async () => {
        await heldBefore("novel")
        const before = await library()
        await open(chapter(3))
        const after = await library()
        expect(after.filter(row => row.id === HELD)).toEqual(before)
        expect(after.filter(row => row.id !== HELD)).toMatchObject([{ id: OWN, read: 3, chapters: [3] }])
    })

    it("stays where the reader moved it, and still takes the reading", async () => {
        await heldBefore()
        const elsewhere = "https://elsewhere.example/title/other"
        await db.chapters.where("mangaId").equals(HELD).delete()
        await db.manga.update(HELD, {
            sourceId: "elsewhere.example",
            sourceMangaId: "other",
            mangaUrl: elsewhere,
            sourceUrl: `${elsewhere}/2`
        })
        await open(chapter(3))
        expect(await db.manga.toArray()).toMatchObject([
            { id: HELD, sourceId: "elsewhere.example", mangaUrl: elsewhere, rating: 5, lastReadChapterNumber: 3 }
        ])
    })

    it("starts under the site once the reader removed the old one", async () => {
        await heldBefore()
        await removeManga(HELD)
        await open(chapter(3))
        expect(await library()).toMatchObject([{ id: OWN, read: 3, chapters: [3] }])
    })

    it("leaves a pair that is already there as two, each with its own", async () => {
        await heldBefore()
        await trackExternalChapter({
            url: chapter(3, WWW),
            sourceId: PROFILE_ID,
            completed: true,
            mangaInfo: { sourceMangaId: "other-title", mangaUrl: `${WWW}/manga/other-title` }
        })
        await open(chapter(4))
        expect(await library()).toMatchObject([upTo(2), { id: OWN, read: 4, chapters: [3, 4] }])
    })

    it.each(["added again from that page", "turned on again"])("is one title after the site is %s", async how => {
        await heldBefore()
        await open(chapter(3))
        tabs.get.mockResolvedValue({ id: 7, url: chapter(3, WWW) })
        if (how === "turned on again") {
            sourceRegistry.unregister(PROFILE_ID)
            const on = { type: "source:turn-on", url: chapter(3, WWW), tabId: 7 } as const
            expect(await addSourceHandlers["source:turn-on"]!(on, fromPopup)).toMatchObject({ ok: true })
        } else {
            const add = { type: "source:add-from-tab", url: chapter(3, WWW), tabId: 7 } as const
            await addSourceHandlers["source:add-from-tab"]!(add, fromPopup)
        }
        await open(chapter(4))
        const [only, ...others] = await library()
        expect(others).toEqual([])
        expect(only).toEqual(upTo(4, only!.id))
    })
})
