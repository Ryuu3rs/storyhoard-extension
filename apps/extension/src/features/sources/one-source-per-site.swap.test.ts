import "fake-indexeddb/auto"
import { sourceRegistry } from "@amr/sources"
import { parseProfile, type CaptureSignals, type SiteProfile } from "@amr/source-engine"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import type { HandlerContext } from "../../background/handler-types"
import { db } from "../../core/db/database"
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

const { sourceAddressFor } = await import("./arch-sources")
const { createAdapterFromProfile } = await import("@amr/source-engine")

function adapterFor(id: string, host: string, chapter: string): ReturnType<typeof createAdapterFromProfile> {
    const parsed = parseProfile({
        profileFormat: 2,
        id,
        name: id,
        engine: "generic",
        origin: `https://${host}`,
        domains: [host],
        languages: ["en"],
        capabilities: ["chapters", "manga"],
        requestRateLimit: { requests: 3, intervalMs: 1000 },
        origins: [`https://${host}/*`],
        match: { manga: "^/nomatch-manga/([^/]+)/?$", chapter },
        series: { titlePattern: "<title>(?<title>[^<]+)</title>" },
        list: { itemPattern: 'href="(?<chapterUrl>/x/{slug}/c-(?<chapterNumber>[0-9.]+))"' }
    })
    if (!parsed.ok) throw new Error(parsed.error)
    return createAdapterFromProfile(parsed.profile)
}

describe("B2: two registered sources on www.twin-a.example and twin-a.example", () => {
    const WWW_ID = "seed-twin-www"
    const BARE_ID = "twin-a.example"
    const page = "https://twin-a.example/series/foo/ch-3"
    const register = (order: "www-first" | "bare-first") => {
        sourceRegistry.unregister(WWW_ID)
        sourceRegistry.unregister(BARE_ID)
        const www = adapterFor(WWW_ID, "www.twin-a.example", "^/series/([^/]+)/ch-([0-9]+)$")
        const bare = adapterFor(BARE_ID, "twin-a.example", "^/manga/([^/]+)/chapter-([0-9]+)$")
        for (const adapter of order === "www-first" ? [www, bare] : [bare, www]) sourceRegistry.register(adapter)
    }

    it("file a page the same way whatever order the two were registered in", () => {
        register("www-first")
        const wwwFirst = sourceAddressFor(page)
        register("bare-first")
        const bareFirst = sourceAddressFor(page)
        sourceRegistry.unregister(WWW_ID)
        sourceRegistry.unregister(BARE_ID)
        expect(bareFirst).toBe(wwwFirst)
    })

    it("file a www page the bare source reads the same way whatever the order", () => {
        const wwwPage = "https://www.twin-a.example/manga/foo/chapter-3"
        register("www-first")
        const wwwFirst = sourceAddressFor(wwwPage)
        register("bare-first")
        const bareFirst = sourceAddressFor(wwwPage)
        sourceRegistry.unregister(WWW_ID)
        sourceRegistry.unregister(BARE_ID)
        expect(wwwFirst).toBe(bareFirst)
    })
})

describe("B3: the swapped address is the source's own address", () => {
    it("drops a port the twin page carried", async () => {
        await addFromWww()
        expect(sourceAddressFor("https://reader.example:8443/manga/demo-title/chapter-3")).toBe(
            "https://www.reader.example/manga/demo-title/chapter-3"
        )
    })

    it("drops user info the twin page carried", async () => {
        await addFromWww()
        expect(sourceAddressFor("https://someone:secret@reader.example/manga/demo-title/chapter-3")).toBe(
            "https://www.reader.example/manga/demo-title/chapter-3"
        )
    })

    it("keeps the path, query and fragment untouched when they hold the host text", async () => {
        await addFromWww()
        expect(
            sourceAddressFor("https://reader.example/manga/reader.example/chapter-3?from=reader.example#reader.example")
        ).toBe("https://www.reader.example/manga/reader.example/chapter-3?from=reader.example#reader.example")
    })

    it("folds an uppercase, trailing-dot twin host", async () => {
        await addFromWww()
        expect(sourceAddressFor("https://READER.Example./manga/demo-title/chapter-3")).toBe(
            "https://www.reader.example/manga/demo-title/chapter-3"
        )
    })

    it("leaves a deeper subdomain alone", async () => {
        await addFromWww()
        const url = "https://m.reader.example/manga/demo-title/chapter-3"
        expect(sourceAddressFor(url)).toBe(url)
    })
})

const DETECTED_ID = "detected:reader.example"

// A detected copy of a series on the bare address, as another device that never added the site syncs it here.
async function detectedCopyOnBare(): Promise<void> {
    await trackExternalChapter({
        url: "https://reader.example/manga/other-title/chapter-2",
        sourceId: DETECTED_ID,
        completed: true,
        createIfMissing: true,
        mangaInfo: { sourceMangaId: "other-title", mangaUrl: "https://reader.example/manga/other-title" },
        number: 2
    })
}

async function detectedCopies(): Promise<string[]> {
    const rows = await db.manga.where("sourceId").equals(DETECTED_ID).toArray()
    const described: string[] = []
    for (const row of rows) {
        const chapters = await db.chapters.where("mangaId").equals(row.id).toArray()
        described.push(`${row.id} ${chapters.map(chapter => chapter.url).join(",")}`)
    }
    return described
}

describe("a detected title already on the twin address of an added site", () => {
    const COPY = `${DETECTED_ID}:manga:other-title https://reader.example/manga/other-title/chapter-2`

    it("stays where it is when the added site registers again, as at a restart or a restore", async () => {
        const { registerStoredArchProfiles, resyncStoredArchProfiles } = await import("./arch-sources")
        await addFromWww()
        await detectedCopyOnBare()

        await registerStoredArchProfiles({ onlyUnresolved: true })
        await resyncStoredArchProfiles()

        expect(sourceRegistry.get(PROFILE_ID)).toBeDefined()
        expect(await detectedCopies()).toEqual([COPY])
        expect(await db.manga.where("sourceId").equals(PROFILE_ID).count()).toBe(0)
    })

    it("is neither moved nor removed when the series is read on the twin address", async () => {
        await addFromWww()
        await detectedCopyOnBare()

        await visit("https://reader.example/manga/other-title/chapter-3")

        const copies = await detectedCopies()
        expect(copies).toHaveLength(1)
        expect(copies[0]).toContain(COPY)
        expect(await db.manga.get(`${PROFILE_ID}:manga:other-title`)).toMatchObject({ lastReadChapterNumber: 3 })
    })
})

describe("a twin page the added site cannot read", () => {
    const UNREAD_TWIN = "https://reader.example/read/other-title/episode-4"

    it("is still tracked as a detected title, so the reading is not lost", async () => {
        await addFromWww()
        expect(sourceAddressFor(UNREAD_TWIN)).toBe(UNREAD_TWIN)

        await visit(UNREAD_TWIN)

        const rows = await db.manga.where("sourceId").equals(DETECTED_ID).toArray()
        expect(rows).toHaveLength(1)
        expect(await db.chapters.where("mangaId").equals(rows[0]!.id).toArray()).toEqual([
            expect.objectContaining({ url: UNREAD_TWIN })
        ])
        expect(await db.manga.where("sourceId").equals(PROFILE_ID).count()).toBe(0)
    })
})
