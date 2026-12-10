import "fake-indexeddb/auto"
import { sourceRegistry } from "@amr/sources"
import type { CaptureSignals, SiteProfile } from "@amr/source-engine"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import type { HandlerContext } from "../background/handler-types"
import { db } from "../database"
import { _resetProtectedStoreForTests, setProtected } from "../protected-store"
import { storageReturnsCopies } from "../test-support/fake-storage"

const captureTabSignalsMock = vi.fn()
vi.mock("../arch-sources", async importOriginal => ({
    ...(await importOriginal<typeof import("../arch-sources")>()),
    captureTabSignals: (...args: unknown[]) => captureTabSignalsMock(...args)
}))

const probeSourceMock = vi.fn()
vi.mock("@amr/source-engine", async importOriginal => ({
    ...(await importOriginal<typeof import("@amr/source-engine")>()),
    probeSource: (...args: unknown[]) => probeSourceMock(...args)
}))

vi.mock("../background/chapter-cache", async importOriginal => ({
    ...(await importOriginal<typeof import("../background/chapter-cache")>()),
    scheduleChapterListRefresh: vi.fn()
}))
const settingsGate = vi.hoisted(() => ({ wait: undefined as Promise<void> | undefined }))
vi.mock("../settings", () => ({
    getSettings: async () => {
        await settingsGate.wait
        return { language: "en", autoAdd: true, markReadOnVisit: true }
    }
}))
vi.mock("../live", () => ({ publishLive: vi.fn() }))
vi.mock("../notifications", () => ({ notifyNewChapters: vi.fn() }))
vi.mock("../background/tab-fetch", () => ({ fetchChapterHtmlViaTab: vi.fn() }))

const injectPanelForTabMock = vi.fn()
vi.mock("../background/panel-injection", () => ({
    injectPanelForTab: (...args: unknown[]) => injectPanelForTabMock(...args)
}))

storageReturnsCopies()
const permissions = { contains: vi.fn(), request: vi.fn(), remove: vi.fn() }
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

const { addSourceHandlers } = await import("./add-source")
const { readerHandlers } = await import("./reader")
const { beginUserSourcesInit } = await import("../background/user-sources-ready")
const { getTombstoneMoves, getTombstones } = await import("../account")

const CHAPTER_URL = "https://reader.example/manga/demo-title/chapter-2"
const PROFILE_ID = "reader.example"
const DETECTED_ID = "detected:reader.example:manga:demo-title"
const FOLLOWED_ID = "reader.example:manga:demo-title"
const fromTab = { sender: { tab: { id: 7, url: CHAPTER_URL } } } as unknown as HandlerContext
const fromPopup = { sender: { url: "chrome-extension://amr-id/popup.html" } } as unknown as HandlerContext

const signals: CaptureSignals = {
    url: CHAPTER_URL,
    ogTitle: "Demo Title Chapter 2 | Example Reader",
    ogSiteName: "Example Reader",
    links: [
        { href: "/manga/demo-title/chapter-1", text: "Prev" },
        { href: "/manga/demo-title/chapter-3", text: "Next" }
    ],
    images: []
}

const link = (n: number) => ({ url: `https://reader.example/manga/demo-title/chapter-${n}`, text: `Chapter ${n}` })

async function trackDetectedVisit(): Promise<void> {
    await readerHandlers["work:track-detected"]!({ type: "work:track-detected", url: CHAPTER_URL }, fromTab)
    await readerHandlers["work:record-chapter-list"]!(
        { type: "work:record-chapter-list", url: CHAPTER_URL, items: [link(1), link(2), link(3)] },
        fromTab
    )
}

const follow = () =>
    addSourceHandlers["source:add-from-tab"]!(
        { type: "source:add-from-tab", url: CHAPTER_URL, tabId: 7 },
        fromPopup
    ) as Promise<{ ok: boolean }>

beforeEach(async () => {
    vi.clearAllMocks()
    fakeBrowser.reset()
    await _resetProtectedStoreForTests()
    beginUserSourcesInit(async () => undefined)
    injectPanelForTabMock.mockResolvedValue(true)
    sourceRegistry.unregister(PROFILE_ID)
    await Promise.all([
        db.archProfiles.clear(),
        db.manga.clear(),
        db.chapters.clear(),
        db.progress.clear(),
        db.historyEvents.clear(),
        db.sourceLinks.clear()
    ])
    tabs.get.mockResolvedValue({ id: 7, url: CHAPTER_URL })
    tabs.query.mockResolvedValue([{ id: 7, url: CHAPTER_URL }])
    permissions.contains.mockResolvedValue(true)
    permissions.request.mockResolvedValue(true)
    captureTabSignalsMock.mockResolvedValue(signals)
    probeSourceMock.mockImplementation(async (profile: SiteProfile) => ({
        ok: true,
        effectiveOrigin: profile.origin,
        originCorrected: false,
        profile,
        stages: [{ stage: "chapters", ok: true, detail: "2 chapter(s)" }]
    }))
})

describe("Adding a detected site from the toolbar popup promotes it to followed", () => {
    it("acts on the tab the popup names, and says the visit was carried over so the popup does not record it again", async () => {
        await trackDetectedVisit()
        const result = await follow()
        expect(result).toMatchObject({ ok: true, carriedOver: true })
        expect(tabs.get).toHaveBeenCalledWith(7)
    })

    it("says nothing was carried over for a site with no detected titles", async () => {
        const result = await follow()
        expect(result.ok).toBe(true)
        expect(result).not.toHaveProperty("carriedOver")
    })

    it("refuses a follow sent from the page itself", async () => {
        await trackDetectedVisit()
        await expect(
            addSourceHandlers["source:add-from-tab"]!({ type: "source:add-from-tab", url: CHAPTER_URL }, fromTab)
        ).rejects.toThrow(/Not allowed/)
        expect(await db.archProfiles.count()).toBe(0)
        expect(await db.manga.get(DETECTED_ID)).toBeDefined()
    })

    it("still honours the tab id the toolbar popup names, which has no sender tab", async () => {
        await trackDetectedVisit()
        tabs.get.mockResolvedValue({ id: 5, url: CHAPTER_URL })
        await (addSourceHandlers["source:add-from-tab"]!({ type: "source:add-from-tab", url: CHAPTER_URL, tabId: 5 }, {
            sender: {}
        } as unknown as HandlerContext) as Promise<{ ok: boolean }>)
        expect(tabs.get).toHaveBeenCalledWith(5)
    })

    it("moves the panel to followed mode once the site is registered", async () => {
        await trackDetectedVisit()
        await follow()
        const mode = await readerHandlers["panel:resolve-mode"]!(
            { type: "panel:resolve-mode", url: CHAPTER_URL },
            fromTab
        )
        expect(mode).toMatchObject({ mode: "followed" })
    })

    it("re-files the tracked title, its chapters, progress and links under the followed source", async () => {
        await trackDetectedVisit()
        const before = await db.manga.get(DETECTED_ID)
        expect(before).toMatchObject({ sourceId: "detected:reader.example", lastReadChapterNumber: 2 })
        expect(await db.chapters.where("mangaId").equals(DETECTED_ID).count()).toBeGreaterThan(0)

        expect((await follow()).ok).toBe(true)

        expect(await db.manga.get(DETECTED_ID)).toBeUndefined()
        const after = await db.manga.get(FOLLOWED_ID)
        expect(after).toMatchObject({
            sourceId: PROFILE_ID,
            sourceMangaId: "demo-title",
            title: "Demo Title",
            lastReadChapterNumber: 2
        })
        expect(await db.manga.count()).toBe(1)
        expect(await db.chapters.where("mangaId").equals(DETECTED_ID).count()).toBe(0)
        const chapters = await db.chapters.where("mangaId").equals(FOLLOWED_ID).toArray()
        expect(chapters.length).toBeGreaterThan(0)
        expect(chapters.every(c => c.sourceId === PROFILE_ID)).toBe(true)
        expect((await db.progress.toArray()).every(p => p.mangaId === FOLLOWED_ID)).toBe(true)
        expect((await db.historyEvents.toArray()).every(h => h.mangaId === FOLLOWED_ID)).toBe(true)
        expect(await db.sourceLinks.get(DETECTED_ID)).toBeUndefined()
        expect(await db.sourceLinks.get(FOLLOWED_ID)).toMatchObject({
            sourceId: PROFILE_ID,
            sourceMangaId: "demo-title"
        })
    })

    it("registers the profile and brings up the followed panel, which replaces the detected one", async () => {
        await trackDetectedVisit()
        await follow()

        expect(sourceRegistry.get(PROFILE_ID)).toBeDefined()
        expect(injectPanelForTabMock).toHaveBeenCalledWith(7, CHAPTER_URL)
        const stored = await db.archProfiles.get(PROFILE_ID)
        expect(stored).toBeDefined()
    })

    it("hands the page to the registered source from then on: no second copy of the title", async () => {
        await trackDetectedVisit()
        await follow()

        const declined = await readerHandlers["work:track-detected"]!(
            { type: "work:track-detected", url: CHAPTER_URL },
            fromTab
        )
        expect(declined).toEqual({ supported: false })

        const tracked = (await readerHandlers["chapter:track"]!(
            { type: "chapter:track", url: "https://reader.example/manga/demo-title/chapter-3" },
            fromTab
        )) as { supported: boolean; mangaId?: string; created?: boolean }
        expect(tracked).toMatchObject({ supported: true, mangaId: FOLLOWED_ID, created: false })
        expect(await db.manga.count()).toBe(1)
        expect((await db.manga.get(FOLLOWED_ID))?.lastReadChapterNumber).toBe(3)
    })

    it("leaves the detected title alone when the follow fails", async () => {
        await trackDetectedVisit()
        permissions.contains.mockResolvedValue(false)
        permissions.request.mockResolvedValue(false)

        const result = await follow()

        expect(result.ok).toBe(false)
        expect(await db.manga.get(DETECTED_ID)).toBeDefined()
        expect(await db.manga.get(FOLLOWED_ID)).toBeUndefined()
        expect(sourceRegistry.get(PROFILE_ID)).toBeUndefined()
        expect(injectPanelForTabMock).not.toHaveBeenCalled()
    })

    it("persists nothing about the site until it is added", async () => {
        await trackDetectedVisit()

        expect(await db.archProfiles.count()).toBe(0)
        expect(sourceRegistry.get(PROFILE_ID)).toBeUndefined()
        expect(permissions.request).not.toHaveBeenCalled()
        expect(probeSourceMock).not.toHaveBeenCalled()
    })

    it("merges into a title the followed source already has instead of overwriting it", async () => {
        await trackDetectedVisit()
        await db.manga.put({
            id: FOLLOWED_ID,
            title: "Demo Title",
            normalizedTitle: "demo title",
            authors: [],
            status: "ongoing",
            addedAt: 1,
            updatedAt: 1,
            sourceId: PROFILE_ID,
            sourceUrl: "https://reader.example/manga/demo-title",
            sourceMangaId: "demo-title",
            lastReadChapterNumber: 9
        })

        expect((await follow()).ok).toBe(true)

        expect(await db.manga.get(DETECTED_ID)).toBeUndefined()
        expect(await db.manga.count()).toBe(1)
        expect((await db.manga.get(FOLLOWED_ID))?.lastReadChapterNumber).toBe(9)
    })
})

describe("adding a detected site on a device linked to an account", () => {
    it("parks a removal for the detected row so the next sync does not bring it back as a second source", async () => {
        await setProtected("account", { token: "weeb_test_token_1234567890", userId: "u1" })
        await trackDetectedVisit()

        expect((await follow()).ok).toBe(true)

        expect(await getTombstones()).toHaveProperty([DETECTED_ID])
        expect(await getTombstoneMoves()).toEqual({ [DETECTED_ID]: FOLLOWED_ID })
    })
})

describe("following a detected site while reading a title it did not keep", () => {
    const keepOtherTitle = async () => {
        const other = "https://reader.example/manga/other-title/chapter-5"
        await readerHandlers["work:track-detected"]!({ type: "work:track-detected", url: other }, {
            sender: { tab: { id: 9, url: other } }
        } as unknown as HandlerContext)
    }
    const capture = () => readerHandlers["page:capture"]!({ type: "page:capture", url: CHAPTER_URL }, fromPopup)
    const progressOnScreen = async () => {
        const ids = (await db.chapters.where("url").equals(CHAPTER_URL).toArray()).map(c => c.id)
        return (await db.progress.toArray()).filter(p => ids.includes(p.chapterId))
    }

    it("does not say carriedOver when only another title moved, so the popup records the page", async () => {
        await keepOtherTitle()
        const result = (await follow()) as { ok: boolean; carriedOver?: boolean }
        expect(result.ok).toBe(true)
        expect(result).not.toHaveProperty("carriedOver")
        await capture()
        expect(await db.manga.get(FOLLOWED_ID)).toMatchObject({ lastReadChapterNumber: 2 })
        expect(await db.manga.get("reader.example:manga:other-title")).toBeDefined()
    })

    it("records the page once even when the popup captures a page the move already carried", async () => {
        await trackDetectedVisit()
        expect(await follow()).toMatchObject({ carriedOver: true })
        await capture()
        expect(await db.manga.count()).toBe(1)
        expect(await progressOnScreen()).toHaveLength(1)
    })
})

describe("a visit that races the follow", () => {
    it("lands on the followed source or is dropped, and never recreates the detected title", async () => {
        await trackDetectedVisit()
        let release: () => void = () => undefined
        settingsGate.wait = new Promise<void>(resolve => (release = resolve))
        const otherTitle = "https://reader.example/manga/other-title/chapter-1"
        const late = readerHandlers["work:track-detected"]!({ type: "work:track-detected", url: otherTitle }, {
            sender: { tab: { id: 7, url: otherTitle } }
        } as unknown as HandlerContext) as Promise<{ supported: boolean }>

        settingsGate.wait = undefined
        expect((await follow()).ok).toBe(true)
        release()

        expect(await late).toEqual({ supported: false })
        expect(await db.manga.where("sourceId").equals("detected:reader.example").count()).toBe(0)
        expect(await db.manga.get("detected:reader.example:manga:other-title")).toBeUndefined()
        expect(await db.manga.get(FOLLOWED_ID)).toBeDefined()
    })
})
