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
const { beginUserSourcesInit } = await import("../../background/user-sources-ready")
const { resyncStoredArchProfiles } = await import("./arch-sources")

const PROFILE_ID = "reader.example"
const WWW_CHAPTER_URL = "https://www.reader.example/manga/demo-title/chapter-2"
const BARE_CHAPTER_URL = "https://reader.example/manga/demo-title/chapter-3"
const fromPopup = { sender: { url: "chrome-extension://amr-id/popup.html" } } as unknown as HandlerContext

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
const WWW_PATTERN = "https://www.reader.example/*"
const BARE_PATTERN = "https://reader.example/*"

// Host grants as the browser holds them. The background has no user gesture, so a request it makes is refused.
function grantState(initial: string[]): Set<string> {
    const granted = new Set(initial)
    permissions.contains.mockImplementation(async ({ origins }: { origins: string[] }) =>
        origins.every(origin => granted.has(origin))
    )
    permissions.request.mockResolvedValue(false)
    permissions.remove.mockImplementation(async ({ origins }: { origins: string[] }) => {
        for (const origin of origins) granted.delete(origin)
        return true
    })
    return granted
}

describe("adding a site while other adds, visits and resyncs run", () => {
    it("a store error inside the site-add lock still gives back the access the add obtained", async () => {
        tabs.get.mockResolvedValue({ id: 7, url: WWW_CHAPTER_URL })
        captureTabSignalsMock.mockResolvedValue(wwwSignals)
        const granted = grantState([WWW_PATTERN, BARE_PATTERN])
        const get = vi.spyOn(db.archProfiles, "get").mockRejectedValueOnce(new Error("DatabaseClosedError"))
        const outcome = await (
            addSourceHandlers["source:add-from-tab"]!(
                {
                    type: "source:add-from-tab",
                    url: WWW_CHAPTER_URL,
                    tabId: 7,
                    grantedOrigins: ["https://www.reader.example/*", "https://reader.example/*"]
                },
                fromPopup
            ) as Promise<{ ok: boolean }>
        ).then(
            value => ({ settled: "resolved" as const, value }),
            error => ({ settled: "rejected" as const, error: String(error) })
        )
        get.mockRestore()
        expect(await db.archProfiles.count()).toBe(0)
        expect(sourceRegistry.get(PROFILE_ID)).toBeUndefined()
        expect({ outcome, grantsLeft: [...granted].sort() }).toMatchObject({
            outcome: { settled: "resolved", value: { ok: false } },
            grantsLeft: []
        })
    })

    it("the lock is released after its body throws: the next add of the site goes through", async () => {
        tabs.get.mockResolvedValue({ id: 7, url: WWW_CHAPTER_URL })
        captureTabSignalsMock.mockResolvedValue(wwwSignals)
        const get = vi.spyOn(db.archProfiles, "get").mockRejectedValueOnce(new Error("DatabaseClosedError"))
        await Promise.resolve(
            addSourceHandlers["source:add-from-tab"]!(
                { type: "source:add-from-tab", url: WWW_CHAPTER_URL, tabId: 7 },
                fromPopup
            )
        ).catch(() => undefined)
        get.mockRestore()
        await addFromWww()
    })

    it("a failing add on the bare tab does not take away the access the www add, still running, was granted", async () => {
        tabs.get.mockImplementation(async (id: number) => ({
            id,
            url: id === 7 ? WWW_CHAPTER_URL : BARE_CHAPTER_URL
        }))
        captureTabSignalsMock.mockImplementation(async (id: number) => (id === 7 ? wwwSignals : bareSignals))
        // Both popups asked for the site and its twin; the browser holds both.
        const granted = grantState([WWW_PATTERN, BARE_PATTERN])
        let releaseWww!: () => void
        const wwwGate = new Promise<void>(resolve => (releaseWww = resolve))
        const base = probeSourceMock.getMockImplementation()!
        probeSourceMock.mockImplementation(async (profile: SiteProfile, ...rest: unknown[]) => {
            if (profile.origin === "https://reader.example") {
                return {
                    ok: false,
                    effectiveOrigin: profile.origin,
                    originCorrected: false,
                    profile,
                    stages: [{ stage: "series", ok: false, detail: "HTTP 404" }]
                }
            }
            await wwwGate
            return (base as (...a: unknown[]) => unknown)(profile, ...rest)
        })
        const www = addSourceHandlers["source:add-from-tab"]!(
            {
                type: "source:add-from-tab",
                url: WWW_CHAPTER_URL,
                tabId: 7,
                grantedOrigins: ["https://www.reader.example/*", "https://reader.example/*"]
            },
            fromPopup
        ) as Promise<{ ok: boolean; message?: string }>
        await vi.waitFor(() =>
            expect(
                probeSourceMock.mock.calls.some(
                    call => (call[0] as SiteProfile).origin === "https://www.reader.example"
                )
            ).toBe(true)
        )
        const bare = (await addSourceHandlers["source:add-from-tab"]!(
            {
                type: "source:add-from-tab",
                url: BARE_CHAPTER_URL,
                tabId: 8,
                grantedOrigins: ["https://www.reader.example/*", "https://reader.example/*"]
            },
            fromPopup
        )) as { ok: boolean }
        expect(bare.ok).toBe(false)
        releaseWww()
        const wwwResult = await www
        expect({ ok: wwwResult.ok, message: wwwResult.message, wwwGrantHeld: granted.has(WWW_PATTERN) }).toEqual({
            ok: true,
            message: undefined,
            wwwGrantHeld: true
        })
    })

    it("a stored-site resync that runs while another site is being added keeps the new site registered", async () => {
        await addFromWww()
        const SECOND = "second.example"
        const SECOND_URL = "https://second.example/manga/demo-title/chapter-2"
        const secondSignals: CaptureSignals = { ...wwwSignals, url: SECOND_URL }
        sourceRegistry.unregister(SECOND)
        let releaseResync!: () => void
        const resyncGate = new Promise<void>(resolve => (releaseResync = resolve))
        let resyncWaiting = false
        permissions.contains.mockImplementation(async ({ origins }: { origins: string[] }) => {
            if (origins.includes(WWW_PATTERN) && !resyncWaiting) {
                resyncWaiting = true
                await resyncGate
            }
            return true
        })
        // A restore, import or sample cleanup re-applies the stored sites.
        const resync = resyncStoredArchProfiles()
        await vi.waitFor(() => expect(resyncWaiting).toBe(true))
        tabs.get.mockResolvedValue({ id: 9, url: SECOND_URL })
        captureTabSignalsMock.mockResolvedValue(secondSignals)
        const added = (await addSourceHandlers["source:add-from-tab"]!(
            { type: "source:add-from-tab", url: SECOND_URL, tabId: 9 },
            fromPopup
        )) as { ok: boolean }
        expect(added.ok).toBe(true)
        expect(sourceRegistry.get(SECOND)).toBeDefined()
        releaseResync()
        await resync
        expect({
            stored: (await db.archProfiles.get(SECOND)) !== undefined,
            registered: sourceRegistry.get(SECOND) !== undefined
        }).toEqual({ stored: true, registered: true })
        sourceRegistry.unregister(SECOND)
    })
})
