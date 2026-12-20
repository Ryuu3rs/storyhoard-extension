import "fake-indexeddb/auto"
import { sourceRegistry } from "@amr/sources"
import { parseProfile, type CaptureSignals, type SiteProfile } from "@amr/source-engine"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import type { HandlerContext } from "../../background/handler-types"
import { db } from "../../core/db/database"
import { putArchProfile } from "../../core/repositories/sources"
import { trackExternalChapter } from "../../core/repositories/chapters"
import { _resetProtectedStoreForTests } from "../../core/protected-store"
import { storageReturnsCopies } from "../../test-support/fake-storage"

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
    getSettings: async () => ({ language: "en", autoAdd: true, markReadOnVisit: true })
}))
vi.mock("../updates/notifications", () => ({ notifyNewChapters: vi.fn() }))
vi.mock("./tab-fetch", () => ({ fetchChapterHtmlViaTab: vi.fn() }))
vi.mock("../on-page/panel-injection", () => ({ injectPanelForTab: vi.fn().mockResolvedValue(true) }))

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
const { captureChapter } = await import("../on-page/capture")
const { beginUserSourcesInit } = await import("../../background/user-sources-ready")

const PROFILE_ID = "reader.example"
const WWW_CHAPTER_2 = "https://www.reader.example/manga/demo-title/chapter-2"
const BARE_CHAPTER_3 = "https://reader.example/manga/demo-title/chapter-3"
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

function bareOnlyProfile(): SiteProfile {
    const parsed = parseProfile({
        profileFormat: 2,
        id: PROFILE_ID,
        name: "Added Site",
        engine: "generic",
        origin: `https://${PROFILE_ID}`,
        domains: [PROFILE_ID],
        languages: ["en"],
        capabilities: ["chapters", "manga"],
        requestRateLimit: { requests: 3, intervalMs: 1000 },
        origins: [`https://${PROFILE_ID}/*`],
        match: { manga: "^/manga/([^/]+)/?$", chapter: "^/manga/([^/]+)/chapter-([0-9.]+)/?$" },
        series: { titlePattern: "<title>(?<title>[^<]+)</title>" },
        list: { itemPattern: 'href="(?<chapterUrl>/manga/{slug}/chapter-(?<chapterNumber>[0-9.]+))"' }
    })
    if (!parsed.ok) throw new Error(parsed.error)
    return parsed.profile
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

// Everything the extension does with a chapter page the user opens in a tab: the automatic capture on
// navigation, the followed panel's track, and the observe-only panel's track.
async function visit(url: string, label?: string): Promise<void> {
    await captureChapter(url).catch(() => undefined)
    await readerHandlers["chapter:track"]!({ type: "chapter:track", url }, fromPage(url))
    await readerHandlers["work:track-detected"]!(
        { type: "work:track-detected", url, ...(label ? { label } : {}) },
        fromPage(url)
    )
}

async function chapterRecorded(url: string): Promise<boolean> {
    const rows = await db.chapters.where("url").equals(url).toArray()
    if (rows.length === 0) return false
    const progress = await db.progress.bulkGet(rows.map(row => row.id))
    return progress.some(row => row !== undefined)
}

beforeEach(async () => {
    vi.clearAllMocks()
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

describe("H1: a chapter read on the www twin of a site added from the other address", () => {
    it("is recorded somewhere (the followed title, or at worst a detected title)", async () => {
        await addFromWww()
        await visit(WWW_CHAPTER_2)
        expect(await db.manga.get(`${PROFILE_ID}:manga:demo-title`)).toBeDefined()

        await visit(BARE_CHAPTER_3)

        // The owner's ruling: recorded under the user's own source, on that source's own address.
        expect(await chapterRecorded("https://www.reader.example/manga/demo-title/chapter-3")).toBe(true)
        expect(await db.manga.get(`${PROFILE_ID}:manga:demo-title`)).toMatchObject({ lastReadChapterNumber: 3 })
        expect((await db.manga.toArray()).filter(row => row.sourceId.startsWith("detected:"))).toEqual([])
    })
})

describe("H2: an existing detected title on the twin address, left from before the upgrade", () => {
    it("keeps getting the user's reading on that address", async () => {
        await addFromWww()
        // An older build filed bare-address reading of a title the user never opened on www as a detected title.
        await trackExternalChapter({
            url: "https://reader.example/manga/other-title/chapter-2",
            sourceId: "detected:reader.example",
            completed: true,
            createIfMissing: true,
            mangaInfo: { sourceMangaId: "other-title", mangaUrl: "https://reader.example/manga/other-title" },
            number: 2
        })
        const before = await db.manga.get("detected:reader.example:manga:other-title")
        expect(before?.lastReadChapterNumber).toBe(2)

        await visit("https://reader.example/manga/other-title/chapter-3")

        const after = await db.manga.get("detected:reader.example:manga:other-title")
        const followed = await db.manga.get(`${PROFILE_ID}:manga:other-title`)
        expect(Math.max(after?.lastReadChapterNumber ?? 0, followed?.lastReadChapterNumber ?? 0)).toBe(3)
    })
})

describe("H3: a switched-off site read while off, then turned back on", () => {
    it("still has the chapter read while it was off", async () => {
        const profile = bareOnlyProfile()
        await putArchProfile(profile.id, profile, "user")
        permissions.contains.mockResolvedValue(false)
        expect(sourceRegistry.get(PROFILE_ID)).toBeUndefined()

        await visit(BARE_CHAPTER_3)

        permissions.contains.mockResolvedValue(true)
        tabs.get.mockResolvedValue({ id: 7, url: BARE_CHAPTER_3 })
        const turnedOn = await addSourceHandlers["source:turn-on"]!(
            { type: "source:turn-on", url: BARE_CHAPTER_3, tabId: 7 },
            fromPopup
        )
        expect(turnedOn).toMatchObject({ ok: true, id: PROFILE_ID })

        expect(await chapterRecorded(BARE_CHAPTER_3)).toBe(true)
        const rows = await db.manga.toArray()
        expect(rows.filter(row => row.sourceId === PROFILE_ID).map(row => row.lastReadChapterNumber)).toEqual([3])
    })
})
