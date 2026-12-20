import "fake-indexeddb/auto"
import { sourceRegistry } from "@amr/sources"
import type { CaptureSignals, SiteProfile } from "@amr/source-engine"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import type { HandlerContext } from "../../background/handler-types"
import { db } from "../../core/db/database"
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
const { beginUserSourcesInit } = await import("../../background/user-sources-ready")
const { existingSourceIdFor } = await import("./arch-sources")
const { listSourceLabels, setSourceName } = await import("./source-prefs")

const PROFILE_ID = "reader.example"
const WWW_CHAPTER_URL = "https://www.reader.example/manga/demo-title/chapter-2"
const BARE_CHAPTER_URL = "https://reader.example/manga/demo-title/chapter-3"
const fromPopup = { sender: { url: "chrome-extension://amr-id/popup.html" } } as unknown as HandlerContext
const fromPage = (url: string) => ({ sender: { tab: { id: 7, url } } }) as unknown as HandlerContext

const wwwSignals: CaptureSignals = {
    url: WWW_CHAPTER_URL,
    ogTitle: "Demo Title Chapter 2 | Example Reader",
    ogSiteName: "Example Reader",
    links: [
        { href: "/manga/demo-title/chapter-1", text: "Prev" },
        { href: "/manga/demo-title/chapter-3", text: "Next" }
    ],
    images: []
}

async function addFromWww(): Promise<void> {
    tabs.get.mockResolvedValue({ id: 7, url: WWW_CHAPTER_URL })
    captureTabSignalsMock.mockResolvedValue(wwwSignals)
    const added = (await addSourceHandlers["source:add-from-tab"]!(
        { type: "source:add-from-tab", url: WWW_CHAPTER_URL, tabId: 7 },
        fromPopup
    )) as { ok: boolean }
    expect(added.ok).toBe(true)
    expect(sourceRegistry.get(PROFILE_ID)?.manifest.domains).toEqual(["www.reader.example"])
}

async function trackDetected(url: string, label?: string): Promise<unknown> {
    return readerHandlers["work:track-detected"]!(
        { type: "work:track-detected", url, ...(label ? { label } : {}) },
        fromPage(url)
    )
}

async function detectedRows(): Promise<number> {
    return (await db.manga.toArray()).filter(row => row.sourceId.startsWith("detected:")).length
}

beforeEach(async () => {
    vi.clearAllMocks()
    fakeBrowser.reset()
    await _resetProtectedStoreForTests()
    beginUserSourcesInit(async () => undefined)
    for (const id of [PROFILE_ID, "reader-site.example"]) sourceRegistry.unregister(id)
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

const bareSignals: CaptureSignals = { ...wwwSignals, url: BARE_CHAPTER_URL }

function holdProbes(): { release: () => void; reached: (origin: string) => boolean } {
    let release!: () => void
    const gate = new Promise<void>(resolve => (release = resolve))
    const base = probeSourceMock.getMockImplementation()!
    probeSourceMock.mockImplementation(async (...args: unknown[]) => {
        await gate
        return (base as (...a: unknown[]) => unknown)(...args)
    })
    const reached = (origin: string) =>
        probeSourceMock.mock.calls.some(call => (call[0] as SiteProfile).origin === origin)
    return { release, reached }
}

describe("adds, visits and removals on the www and bare addresses at once", () => {
    it("two adds of one site from its www and bare tabs at once: only one may succeed, the row is not overwritten", async () => {
        tabs.get.mockImplementation(async (id: number) => ({
            id,
            url: id === 7 ? WWW_CHAPTER_URL : BARE_CHAPTER_URL
        }))
        captureTabSignalsMock.mockImplementation(async (id: number) => (id === 7 ? wwwSignals : bareSignals))
        const probes = holdProbes()

        const www = addSourceHandlers["source:add-from-tab"]!(
            { type: "source:add-from-tab", url: WWW_CHAPTER_URL, tabId: 7 },
            fromPopup
        ) as Promise<{ ok: boolean; domain?: string }>
        const bare = addSourceHandlers["source:add-from-tab"]!(
            { type: "source:add-from-tab", url: BARE_CHAPTER_URL, tabId: 8 },
            fromPopup
        ) as Promise<{ ok: boolean; domain?: string }>
        await vi.waitFor(() => {
            expect(probes.reached("https://www.reader.example")).toBe(true)
            expect(probes.reached("https://reader.example")).toBe(true)
        })
        probes.release()
        const results = await Promise.all([www, bare])

        expect(results.map(result => result.ok)).toEqual([true, false])
        expect(await db.archProfiles.count()).toBe(1)
        const stored = (await db.archProfiles.get(PROFILE_ID))?.profile as { domains: string[] }
        expect(stored.domains).toEqual(["www.reader.example"])
        expect(sourceRegistry.get(PROFILE_ID)?.manifest.domains).toEqual(["www.reader.example"])
    })

    it("the www add that reported success still owns the stored and registered row afterwards", async () => {
        tabs.get.mockImplementation(async (id: number) => ({
            id,
            url: id === 7 ? WWW_CHAPTER_URL : BARE_CHAPTER_URL
        }))
        captureTabSignalsMock.mockImplementation(async (id: number) => (id === 7 ? wwwSignals : bareSignals))
        const probes = holdProbes()
        const www = addSourceHandlers["source:add-from-tab"]!(
            { type: "source:add-from-tab", url: WWW_CHAPTER_URL, tabId: 7 },
            fromPopup
        ) as Promise<{ ok: boolean; domain?: string }>
        const bare = addSourceHandlers["source:add-from-tab"]!(
            { type: "source:add-from-tab", url: BARE_CHAPTER_URL, tabId: 8 },
            fromPopup
        ) as Promise<{ ok: boolean; domain?: string }>
        await vi.waitFor(() => {
            expect(probes.reached("https://www.reader.example")).toBe(true)
            expect(probes.reached("https://reader.example")).toBe(true)
        })
        probes.release()
        const [wwwResult] = await Promise.all([www, bare])
        expect(wwwResult).toMatchObject({ ok: true, domain: "www.reader.example" })
        const stored = (await db.archProfiles.get(PROFILE_ID))?.profile as { domains: string[]; origin: string }
        expect({ domains: stored.domains, origin: stored.origin }).toEqual({
            domains: ["www.reader.example"],
            origin: "https://www.reader.example"
        })
    })

    it("a bare visit tracked while the www add is probing is carried over, not left beside the site", async () => {
        tabs.get.mockResolvedValue({ id: 7, url: WWW_CHAPTER_URL })
        captureTabSignalsMock.mockResolvedValue(wwwSignals)
        const probes = holdProbes()
        const add = addSourceHandlers["source:add-from-tab"]!(
            { type: "source:add-from-tab", url: WWW_CHAPTER_URL, tabId: 7 },
            fromPopup
        ) as Promise<{ ok: boolean }>
        await vi.waitFor(() => expect(probes.reached("https://www.reader.example")).toBe(true))
        const visit = trackDetected(BARE_CHAPTER_URL)
        probes.release()
        await Promise.all([add, visit])
        expect((await add).ok).toBe(true)
        expect(await detectedRows()).toBe(0)
    })

    it("removing the site while its twin address is open lets detection come back", async () => {
        await addFromWww()
        // The owner's ruling: the reading on the twin goes to the added site, and no detected title is created.
        expect(await trackDetected(BARE_CHAPTER_URL)).toMatchObject({
            tracked: true,
            mangaId: expect.not.stringMatching(/^detected:/)
        })
        expect(await detectedRows()).toBe(0)
        expect(await addSourceHandlers["source:remove"]!({ type: "source:remove", id: PROFILE_ID }, fromPopup)).toEqual(
            {
                removed: true
            }
        )
        expect(await existingSourceIdFor(new URL(BARE_CHAPTER_URL))).toBeUndefined()
        expect(await trackDetected(BARE_CHAPTER_URL)).toMatchObject({ supported: true, tracked: true })
    })

    it("a bare visit during a removal is refused until the row is gone, then tracked", async () => {
        await addFromWww()
        const removing = addSourceHandlers["source:remove"]!({ type: "source:remove", id: PROFILE_ID }, fromPopup)
        const during = trackDetected(BARE_CHAPTER_URL)
        await Promise.all([removing, during])
        expect(await trackDetected(BARE_CHAPTER_URL)).toMatchObject({ supported: true })
        expect(await detectedRows()).toBe(1)
    })

    it("the user's name survives remove and re-add from the twin address", async () => {
        await addFromWww()
        await setSourceName(PROFILE_ID, "My Reader")
        await addSourceHandlers["source:remove"]!({ type: "source:remove", id: PROFILE_ID }, fromPopup)
        tabs.get.mockResolvedValue({ id: 7, url: BARE_CHAPTER_URL })
        captureTabSignalsMock.mockResolvedValue(bareSignals)
        const readded = (await addSourceHandlers["source:add-from-tab"]!(
            { type: "source:add-from-tab", url: BARE_CHAPTER_URL, tabId: 7 },
            fromPopup
        )) as { ok: boolean }
        expect(readded.ok).toBe(true)
        expect((await listSourceLabels()).filter(info => info.id === PROFILE_ID).map(info => info.label)).toEqual([
            "My Reader"
        ])
    })
})
