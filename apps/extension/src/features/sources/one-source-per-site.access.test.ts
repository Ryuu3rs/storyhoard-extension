import "fake-indexeddb/auto"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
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

const { addSourceHandlers, detectSource } = await import("./add-source-handlers")
const { beginUserSourcesInit } = await import("../../background/user-sources-ready")
const { resyncStoredArchProfiles, deleteImportedProfile } = await import("./arch-sources")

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
const bareSignals: CaptureSignals = { ...wwwSignals, url: BARE_CHAPTER_URL }
const WWW_PATTERN = "https://www.reader.example/*"
const BARE_PATTERN = "https://reader.example/*"

type AddResult = { ok: boolean; message?: string }
// `true`: the popup was given both of the site's addresses by the click; `false`: it held them already.
const add = (url: string, tabId: number, granted?: boolean | string[]) =>
    addSourceHandlers["source:add-from-tab"]!(
        {
            type: "source:add-from-tab",
            url,
            tabId,
            ...(granted !== undefined
                ? { grantedOrigins: granted === true ? [WWW_PATTERN, BARE_PATTERN] : granted === false ? [] : granted }
                : {})
        },
        fromPopup
    ) as Promise<AddResult>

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

// The bare address's probe fails (title page 404); the www probe waits on the returned gate.
function bareFailsWwwGated(): () => void {
    let release!: () => void
    const gate = new Promise<void>(resolve => (release = resolve))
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
        await gate
        return (base as (...a: unknown[]) => unknown)(profile, ...rest)
    })
    return release
}

// The popup is not mounted under vitest; what its add does is read from the source.
function popupAddSite(): string {
    const popup = readFileSync(fileURLToPath(new URL("../../../entrypoints/popup/App.svelte", import.meta.url)), "utf8")
    const start = popup.indexOf("async function addSite(")
    const end = popup.indexOf("\n    async function ", start + 1)
    expect(start).toBeGreaterThan(-1)
    return popup.slice(start, end)
}
const popupRemovesOnFailedAdd = () => popupAddSite().includes("permissions.remove")

const wwwProbeStarted = () =>
    vi.waitFor(() =>
        expect(
            probeSourceMock.mock.calls.some(call => (call[0] as SiteProfile).origin === "https://www.reader.example")
        ).toBe(true)
    )

describe("site access and lock state around adds and removals", () => {
    it("the popup of a failed bare add leaves the running www add its access", async () => {
        const granted = grantState([WWW_PATTERN, BARE_PATTERN])
        // The bare popup was opened before either grant, so it requested now (App.svelte requestedNow = true).
        const bareDetected = (await detectSource({ url: BARE_CHAPTER_URL, tabId: 8 })) as {
            status: string
            permissionOrigins?: string[]
        }
        const releaseWww = bareFailsWwwGated()
        const www = add(WWW_CHAPTER_URL, 7, true)
        await wwwProbeStarted()
        const bare = await add(BARE_CHAPTER_URL, 8, true)
        expect(bare.ok).toBe(false)
        // What the popup's addSite() does with a failed add's access, after the background answered.
        if (popupRemovesOnFailedAdd())
            await browser.permissions.remove({ origins: bareDetected.permissionOrigins ?? [] })
        releaseWww()
        const wwwResult = await www
        expect({
            popupOrigins: bareDetected.permissionOrigins,
            ok: wwwResult.ok,
            message: wwwResult.message,
            wwwGrantHeld: granted.has(WWW_PATTERN)
        }).toEqual({
            popupOrigins: bareDetected.permissionOrigins,
            ok: true,
            message: undefined,
            wwwGrantHeld: true
        })
    })

    it("a bare add failing before the www add gets going leaves the www popup's grant", async () => {
        const granted = grantState([WWW_PATTERN, BARE_PATTERN])
        let releaseTab!: () => void
        const tabGate = new Promise<void>(resolve => (releaseTab = resolve))
        let wwwAtTab = false
        tabs.get.mockImplementation(async (id: number) => {
            if (id === 7) {
                wwwAtTab = true
                await tabGate
            }
            return { id, url: id === 7 ? WWW_CHAPTER_URL : BARE_CHAPTER_URL }
        })
        bareFailsWwwGated()()
        const www = add(WWW_CHAPTER_URL, 7, true)
        await vi.waitFor(() => expect(wwwAtTab).toBe(true))
        const bare = await add(BARE_CHAPTER_URL, 8, true)
        expect(bare.ok).toBe(false)
        releaseTab()
        const wwwResult = await www
        expect({ ok: wwwResult.ok, message: wwwResult.message, wwwGrantHeld: granted.has(WWW_PATTERN) }).toEqual({
            ok: true,
            message: undefined,
            wwwGrantHeld: true
        })
    })

    it("grants a failed add hands to a running add are gone once the site is removed", async () => {
        // The bare popup granted both addresses; the www add starts after, finds access held and obtains nothing.
        const granted = grantState([WWW_PATTERN, BARE_PATTERN])
        const releaseWww = bareFailsWwwGated()
        const www = add(WWW_CHAPTER_URL, 7, false)
        await wwwProbeStarted()
        const bare = await add(BARE_CHAPTER_URL, 8, true)
        expect(bare.ok).toBe(false)
        releaseWww()
        const wwwResult = await www
        expect(wwwResult.ok).toBe(true)
        const domains = sourceRegistry.get(PROFILE_ID)?.manifest.domains
        expect(await deleteImportedProfile(PROFILE_ID)).toBe(true)
        expect({ domains, grantsLeft: [...granted].sort() }).toEqual({ domains, grantsLeft: [] })
    })

    it("a popup add from www gives back the bare grant the site does not use", async () => {
        const granted = grantState([WWW_PATTERN, BARE_PATTERN])
        const added = await add(WWW_CHAPTER_URL, 7, true)
        expect(added.ok).toBe(true)
        const domains = sourceRegistry.get(PROFILE_ID)?.manifest.domains
        expect(await deleteImportedProfile(PROFILE_ID)).toBe(true)
        expect({ domains, grantsLeft: [...granted].sort() }).toEqual({ domains, grantsLeft: [] })
    })

    it("removing a site while a resync checks its access leaves it unregistered", async () => {
        const added = await add(WWW_CHAPTER_URL, 7, true)
        expect(added.ok).toBe(true)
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
        expect(await deleteImportedProfile(PROFILE_ID)).toBe(true)
        releaseResync()
        await resync
        expect({
            stored: (await db.archProfiles.get(PROFILE_ID)) !== undefined,
            registered: sourceRegistry.get(PROFILE_ID) !== undefined
        }).toEqual({ stored: false, registered: false })
    })

    it("a site changed while a resync checks its access registers as it is stored now", async () => {
        const added = await add(WWW_CHAPTER_URL, 7, true)
        expect(added.ok).toBe(true)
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
        const row = (await db.archProfiles.get(PROFILE_ID))!
        await db.archProfiles.put({ ...row, profile: { ...(row.profile as object), name: "Renamed Reader" } })
        releaseResync()
        await resync
        expect(sourceRegistry.get(PROFILE_ID)?.manifest.name).toBe("Renamed Reader")
    })

    it("a failed add leaves the site grant the user held before the click", async () => {
        // An earlier per-site grant (the browser's own site-access menu) lets the observe-only panel run here.
        const granted = grantState([BARE_PATTERN])
        const detected = (await detectSource({ url: BARE_CHAPTER_URL, tabId: 8 })) as {
            status: string
            permissionOrigins?: string[]
        }
        expect(detected.status).toBe("found")
        const origins = detected.permissionOrigins ?? []
        // What the popup's addSite() tells the add it was given, from what it held when it opened.
        const heldBefore: string[] = []
        for (const origin of origins) {
            if (await browser.permissions.contains({ origins: [origin] })) heldBefore.push(origin)
        }
        const perOrigin = popupAddSite().includes("grantedOrigins")
        for (const origin of origins) granted.add(origin)
        probeSourceMock.mockImplementation(async (profile: SiteProfile) => ({
            ok: false,
            effectiveOrigin: profile.origin,
            originCorrected: false,
            profile,
            stages: [{ stage: "series", ok: false, detail: "HTTP 404" }]
        }))
        const result = await add(
            BARE_CHAPTER_URL,
            8,
            perOrigin ? origins.filter(origin => !heldBefore.includes(origin)) : heldBefore.length < origins.length
        )
        expect(result.ok).toBe(false)
        expect({ origins, bareHeld: granted.has(BARE_PATTERN), wwwHeld: granted.has(WWW_PATTERN) }).toEqual({
            origins,
            bareHeld: true,
            wwwHeld: false
        })
    })

    it("a resync while the row is rewritten during its access checks keeps the live site registered", async () => {
        expect((await add(WWW_CHAPTER_URL, 7, true)).ok).toBe(true)
        expect(sourceRegistry.get(PROFILE_ID)).toBeDefined()
        let rewrites = 0
        permissions.contains.mockImplementation(async () => {
            const row = await db.archProfiles.get(PROFILE_ID)
            if (row && rewrites < 3) {
                rewrites++
                await db.archProfiles.put({ ...row, importedAt: (row.importedAt ?? 0) + 1 })
            }
            return true
        })
        await resyncStoredArchProfiles()
        expect(rewrites).toBeGreaterThan(0)
        expect(sourceRegistry.get(PROFILE_ID)).toBeDefined()
    })

    it("a resync while the row never stops changing keeps the live site registered", async () => {
        expect((await add(WWW_CHAPTER_URL, 7, true)).ok).toBe(true)
        permissions.contains.mockImplementation(async () => {
            const row = await db.archProfiles.get(PROFILE_ID)
            if (row) await db.archProfiles.put({ ...row, importedAt: row.importedAt + 1 })
            return true
        })
        await resyncStoredArchProfiles()
        expect(sourceRegistry.get(PROFILE_ID)).toBeDefined()
    })

    it("an add that throws gives back the access it was given", async () => {
        const granted = grantState([WWW_PATTERN, BARE_PATTERN])
        captureTabSignalsMock.mockRejectedValueOnce(new Error("boom"))
        await expect(add(WWW_CHAPTER_URL, 7, true)).rejects.toThrow("boom")
        expect([...granted].sort()).toEqual([])
    })

    it("in-flight state is cleared after an add throws, so a later failing add gives its grant back", async () => {
        const granted = grantState([WWW_PATTERN, BARE_PATTERN])
        captureTabSignalsMock.mockRejectedValueOnce(new Error("boom"))
        await add(WWW_CHAPTER_URL, 7, true).catch(() => undefined)
        granted.add(WWW_PATTERN)
        granted.add(BARE_PATTERN)
        bareFailsWwwGated()
        const bare = await add(BARE_CHAPTER_URL, 8, true)
        expect(bare.ok).toBe(false)
        expect([...granted].sort()).toEqual([])
    })
})

describe("the Sources page", () => {
    const registered = async () => {
        const labels = (await addSourceHandlers["source:labels"]!({ type: "source:labels" }, fromPopup)) as {
            id: string
            registered: boolean
        }[]
        return labels.find(info => info.id === PROFILE_ID)?.registered
    }

    it("is told that an added site needs access once the browser took it back, until it is given again", async () => {
        expect(await add(WWW_CHAPTER_URL, 7, true)).toMatchObject({ ok: true })
        expect(await registered()).toBe(true)

        permissions.contains.mockResolvedValue(false)
        expect(await registered()).toBe(false)

        permissions.contains.mockResolvedValue(true)
        expect(await registered()).toBe(true)
    })
})
