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
const { resyncStoredArchProfiles, deleteImportedProfile } = await import("./arch-sources")

const PROFILE_ID = "reader.example"
const WWW_CHAPTER_URL = "https://www.reader.example/manga/demo-title/chapter-2"
const BARE_CHAPTER_URL = "https://reader.example/manga/demo-title/chapter-3"
const WWW_PATTERN = "https://www.reader.example/*"
const BARE_PATTERN = "https://reader.example/*"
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
const bareSignals: CaptureSignals = { ...wwwSignals, url: BARE_CHAPTER_URL }

type AddResult = { ok: boolean; message?: string }
const add = (url: string, tabId: number, grantedOrigins?: string[]) =>
    addSourceHandlers["source:add-from-tab"]!(
        { type: "source:add-from-tab", url, tabId, ...(grantedOrigins ? { grantedOrigins } : {}) },
        fromPopup
    ) as Promise<AddResult>

beforeEach(async () => {
    vi.clearAllMocks()
    vi.restoreAllMocks()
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
    tabs.get.mockImplementation(async (id: number) => ({ id, url: id === 7 ? WWW_CHAPTER_URL : BARE_CHAPTER_URL }))
    captureTabSignalsMock.mockImplementation(async (id: number) => (id === 7 ? wwwSignals : bareSignals))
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

describe("site access when adds and removals overlap", () => {
    it("a site removed while a resync re-reads its row is not left registered without a row", async () => {
        expect((await add(WWW_CHAPTER_URL, 7, [WWW_PATTERN, BARE_PATTERN])).ok).toBe(true)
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
        const resync = resyncStoredArchProfiles()
        await vi.waitFor(() => expect(resyncWaiting).toBe(true))
        let releaseDelete!: () => void
        const deleteGate = new Promise<void>(resolve => (releaseDelete = resolve))
        let deleteStarted = false
        const realDelete = db.archProfiles.delete.bind(db.archProfiles)
        vi.spyOn(db.archProfiles, "delete").mockImplementation(((key: string) => {
            deleteStarted = true
            return deleteGate.then(() => realDelete(key))
        }) as never)
        const removal = deleteImportedProfile(PROFILE_ID)
        await vi.waitFor(() => expect(deleteStarted).toBe(true))
        releaseResync()
        await resync
        releaseDelete()
        expect(await removal).toBe(true)
        expect({
            stored: (await db.archProfiles.get(PROFILE_ID)) !== undefined,
            registered: sourceRegistry.get(PROFILE_ID) !== undefined
        }).toEqual({ stored: false, registered: false })
    })

    it("a failing add that already decided to give back does not take access a same-site add started meanwhile holds", async () => {
        const granted = grantState([WWW_PATTERN, BARE_PATTERN])
        let armed = false
        probeSourceMock.mockImplementation(async (profile: SiteProfile) => {
            if (profile.origin === "https://reader.example") armed = true
            return {
                ok: profile.origin !== "https://reader.example",
                effectiveOrigin: profile.origin,
                originCorrected: false,
                profile,
                stages:
                    profile.origin === "https://reader.example"
                        ? [{ stage: "series", ok: false, detail: "HTTP 404" }]
                        : [{ stage: "chapters", ok: true, detail: "2 chapter(s)" }]
            }
        })
        let releaseRows!: () => void
        const rowsGate = new Promise<void>(resolve => (releaseRows = resolve))
        let rowsWaiting = false
        const realToArray = db.archProfiles.toArray.bind(db.archProfiles)
        vi.spyOn(db.archProfiles, "toArray").mockImplementation((async () => {
            if (armed && !rowsWaiting) {
                rowsWaiting = true
                await rowsGate
            }
            return realToArray()
        }) as never)
        const bare = add(BARE_CHAPTER_URL, 8, [WWW_PATTERN, BARE_PATTERN])
        await vi.waitFor(() => expect(rowsWaiting).toBe(true))
        const www = add(WWW_CHAPTER_URL, 7, [])
        releaseRows()
        expect((await bare).ok).toBe(false)
        const wwwResult = await www
        expect({ ok: wwwResult.ok, message: wwwResult.message, wwwHeld: granted.has(WWW_PATTERN) }).toEqual({
            ok: true,
            message: undefined,
            wwwHeld: true
        })
    })

    it("grantedOrigins naming a foreign host or the wrong scheme revokes nothing outside the site", async () => {
        const granted = grantState(["https://other.example/*", "http://reader.example/*", WWW_PATTERN, BARE_PATTERN])
        probeSourceMock.mockResolvedValue({
            ok: false,
            effectiveOrigin: "https://reader.example",
            originCorrected: false,
            profile: {},
            stages: [{ stage: "series", ok: false, detail: "HTTP 404" }]
        })
        const result = await add(BARE_CHAPTER_URL, 8, [
            "https://other.example/*",
            "http://reader.example/*",
            "<all_urls>",
            "*://*/*"
        ])
        expect(result.ok).toBe(false)
        expect(permissions.remove).not.toHaveBeenCalled()
        expect([...granted].sort()).toEqual(
            ["http://reader.example/*", "https://other.example/*", BARE_PATTERN, WWW_PATTERN].sort()
        )
    })

    it("a non-https add request does not revoke the https www twin", async () => {
        const granted = grantState([WWW_PATTERN])
        tabs.get.mockResolvedValue({ id: 9, url: "http://reader.example/manga/demo-title/chapter-3" })
        const result = await add("http://reader.example/manga/demo-title/chapter-3", 9, [WWW_PATTERN])
        expect(result.ok).toBe(false)
        expect(granted.has(WWW_PATTERN)).toBe(true)
    })

    it("two popups adding the same address at once leave no grant behind and keep the site's", async () => {
        const granted = grantState([WWW_PATTERN, BARE_PATTERN])
        const [a, b] = await Promise.all([
            add(WWW_CHAPTER_URL, 7, [WWW_PATTERN, BARE_PATTERN]),
            add(WWW_CHAPTER_URL, 7, [WWW_PATTERN, BARE_PATTERN])
        ])
        expect([a.ok, b.ok].sort()).toEqual([false, true])
        const domains = sourceRegistry.get(PROFILE_ID)?.manifest.domains ?? []
        const used = domains.map(d => `https://${d}/*`)
        expect({ used, left: [...granted].sort() }).toEqual({ used, left: [...used].sort() })
    })
})

describe("an add refused because a bundled source already covers the site", () => {
    it("says the site is already supported, not that it was added under its other address", async () => {
        const { createAdapterFromProfile, parseProfile } = await import("@amr/source-engine")
        const parsed = parseProfile({
            profileFormat: 2,
            id: "bundled-reader",
            name: "Bundled Reader",
            engine: "generic",
            origin: "https://reader.example",
            domains: ["reader.example"],
            languages: ["en"],
            capabilities: ["chapters", "manga"],
            requestRateLimit: { requests: 3, intervalMs: 1000 },
            origins: [BARE_PATTERN],
            match: { manga: "^/elsewhere/([^/]+)/?$", chapter: "^/elsewhere/([^/]+)/part-([0-9]+)$" },
            series: { titlePattern: "<title>(?<title>[^<]+)</title>" },
            list: { itemPattern: 'href="(?<chapterUrl>/elsewhere/{slug}/part-(?<chapterNumber>[0-9.]+))"' }
        })
        if (!parsed.ok) throw new Error(parsed.error)
        sourceRegistry.register(createAdapterFromProfile(parsed.profile))
        try {
            const result = await add(WWW_CHAPTER_URL, 7, [WWW_PATTERN, BARE_PATTERN])
            expect({ ok: result.ok, message: result.message }).toEqual({
                ok: false,
                message: "This site is already supported."
            })
            expect(sourceRegistry.get(PROFILE_ID)).toBeUndefined()
        } finally {
            sourceRegistry.unregister("bundled-reader")
        }
    })
})
describe("adding a site whose host an id cannot hold", () => {
    it("is refused", async () => {
        const url = "https://reader_x.example/manga/demo-title/chapter-2"
        tabs.get.mockResolvedValue({ id: 9, url })
        const result = await add(url, 9, ["https://reader_x.example/*"])
        expect({ ok: result.ok, message: result.message }).toEqual({
            ok: false,
            message: "This page can't be added as a site."
        })
        expect(sourceRegistry.list().some(adapter => adapter.manifest.domains.includes("reader_x.example"))).toBe(false)
    })
})
