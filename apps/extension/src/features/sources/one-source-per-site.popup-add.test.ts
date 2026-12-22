import "fake-indexeddb/auto"
import { sourceRegistry } from "@amr/sources"
import { parseProfile, type SiteProfile } from "@amr/source-engine"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import type { HandlerContext } from "../../background/handler-types"
import { db } from "../../core/db/database"
import { putArchProfile } from "../../core/repositories/sources"
import { _resetProtectedStoreForTests } from "../../core/protected-store"
import { storageReturnsCopies } from "../../test-support/fake-storage"

const settings = { language: "en", autoAdd: false, markReadOnVisit: true }

vi.mock("./seed-profiles", async importOriginal => ({
    ...(await importOriginal<typeof import("./seed-profiles")>()),
    loadSeedProfiles: () => new Map(),
    isCommittedSeedProfile: () => false,
    seedIsBundled: () => false
}))
vi.mock("../updates/chapter-cache", async importOriginal => ({
    ...(await importOriginal<typeof import("../updates/chapter-cache")>()),
    scheduleChapterListRefresh: vi.fn()
}))
vi.mock("../../settings", () => ({
    getSettings: async () => ({ ...settings })
}))
vi.mock("../updates/notifications", () => ({ notifyNewChapters: vi.fn() }))
vi.mock("./tab-fetch", async importOriginal => ({
    ...(await importOriginal<typeof import("./tab-fetch")>()),
    fetchChapterHtmlViaTab: vi.fn(async () => Promise.reject(new Error("no tab")))
}))

storageReturnsCopies()
const permissions = { contains: vi.fn(), request: vi.fn(), remove: vi.fn(), getAll: vi.fn() }
const tabs = { get: vi.fn(), query: vi.fn() }
const scripting = { executeScript: vi.fn(async () => []) }
vi.stubGlobal("browser", {
    permissions,
    tabs,
    scripting,
    storage: fakeBrowser.storage,
    runtime: { getURL: (p: string) => `chrome-extension://amr-id/${p}`, getManifest: () => ({ host_permissions: [] }) },
    action: {
        setBadgeBackgroundColor: vi.fn().mockResolvedValue(undefined),
        setBadgeText: vi.fn().mockResolvedValue(undefined)
    },
    alarms: { create: vi.fn(), clear: vi.fn() }
})
vi.stubGlobal(
    "fetch",
    vi.fn(async () => Promise.reject(new Error("offline")))
)

const { addSourceHandlers } = await import("./add-source-handlers")
const { resyncStoredArchProfiles } = await import("./arch-sources")
const { readerHandlers } = await import("../on-page/handlers")
const { captureChapter } = await import("../on-page/capture")
const { beginUserSourcesInit } = await import("../../background/user-sources-ready")

const HOST = "reader.example"
const OWN = `https://${HOST}/manga/new-title/chapter-3`
const TWIN = `https://www.${HOST}/manga/new-title/chapter-3`
const fromPopup = { sender: { url: "chrome-extension://amr-id/popup.html" } } as unknown as HandlerContext
const fromPage = (url: string) => ({ sender: { tab: { id: 7, url } } }) as unknown as HandlerContext

function userProfile(match: { manga: string; chapter: string }): SiteProfile {
    const parsed = parseProfile({
        profileFormat: 2,
        id: HOST,
        name: "Added Site",
        engine: "generic",
        origin: `https://${HOST}`,
        domains: [HOST],
        languages: ["en"],
        capabilities: ["chapters", "manga"],
        requestRateLimit: { requests: 3, intervalMs: 1000 },
        origins: [`https://${HOST}/*`],
        match,
        series: { titlePattern: "<title>(?<title>[^<]+)</title>" },
        list: { itemPattern: 'href="(?<chapterUrl>/manga/{slug}/chapter-(?<chapterNumber>[0-9.]+))"' }
    })
    if (!parsed.ok) throw new Error(parsed.error)
    return parsed.profile
}

const MATCH = { manga: "^/manga/([^/]+)/?$", chapter: "^/manga/([^/]+)/chapter-([0-9.]+)/?$" }

async function addUserSite(): Promise<void> {
    await putArchProfile(HOST, userProfile(MATCH), "user")
    await resyncStoredArchProfiles()
    expect(sourceRegistry.get(HOST)).toBeDefined()
}

beforeEach(async () => {
    vi.clearAllMocks()
    settings.autoAdd = false
    settings.markReadOnVisit = true
    fakeBrowser.reset()
    await _resetProtectedStoreForTests()
    beginUserSourcesInit(async () => undefined)
    for (const adapter of sourceRegistry.list()) {
        if (adapter.manifest.id === HOST || adapter.manifest.id.startsWith("seed-")) {
            sourceRegistry.unregister(adapter.manifest.id)
        }
    }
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
    await resyncStoredArchProfiles()
    tabs.query.mockResolvedValue([])
    permissions.contains.mockResolvedValue(true)
    permissions.request.mockResolvedValue(true)
    permissions.getAll.mockResolvedValue({ origins: [] })
})

async function pageInFront(url: string) {
    tabs.query.mockResolvedValue([{ id: 7, url, active: true }])
    return (await readerHandlers["page:current"]!({ type: "page:current" }, fromPopup)) as {
        supported: boolean
        pageType?: string
        url?: string
        sourceName?: string
    }
}

async function markReadFromPanel(url: string) {
    return await readerHandlers["chapter:track"]!({ type: "chapter:track", url }, fromPage(url))
}

describe("the toolbar popup on the www twin of an added site, with adding titles automatically off", () => {
    it.each([
        ["the site's own address", OWN],
        ["its www twin", TWIN],
        ["a later page of the chapter on its www twin", `${TWIN}?page=4`]
    ])("offers the add the panel sends the reader there for, on %s", async (_name, url) => {
        await addUserSite()
        expect(await markReadFromPanel(url)).toMatchObject({ supported: true, tracked: false, reason: "not-kept" })

        expect(await pageInFront(url)).toMatchObject({
            supported: true,
            pageType: "chapter",
            sourceName: expect.any(String)
        })
    })

    it("adds the title under the added site, once", async () => {
        await addUserSite()
        const page = await pageInFront(TWIN)
        expect(page.supported).toBe(true)

        const add = () => readerHandlers["chapter:track"]!({ type: "chapter:track", url: page.url! }, fromPopup)
        expect(await add()).toMatchObject({ tracked: true, created: true })
        expect(await add()).toMatchObject({ tracked: true, created: false })
        await captureChapter(TWIN).catch(() => undefined)
        await markReadFromPanel(TWIN)

        const rows = await db.manga.toArray()
        expect(rows.map(row => [row.sourceId, row.lastReadChapterNumber])).toEqual([[HOST, 3]])
        expect((await db.chapters.toArray()).map(row => row.url)).toEqual([OWN])
    })

    it("names an address the site already has access to, so the add asks for none", async () => {
        await addUserSite()
        permissions.contains.mockImplementation(async ({ origins }: { origins: string[] }) =>
            origins.every(origin => origin === `https://${HOST}/*`)
        )

        expect((await pageInFront(TWIN)).url).toBe(OWN)
        expect(permissions.request).not.toHaveBeenCalled()
    })
})

describe("pages on the www twin the popup still offers no add for", () => {
    it.each([
        ["a series page", `https://www.${HOST}/manga/new-title`],
        ["a page the site does not read", `https://www.${HOST}/about`],
        ["another subdomain", `https://forum.${HOST}/manga/new-title/chapter-3`]
    ])("%s", async (_name, url) => {
        await addUserSite()
        expect(await pageInFront(url)).toEqual({ supported: false, pageType: "none", url })
    })

    it("a chapter of a site whose access was taken back, which is offered to be turned on instead", async () => {
        await addUserSite()
        permissions.contains.mockResolvedValue(false)
        expect(sourceRegistry.get(HOST)).toBeDefined()

        expect(await pageInFront(TWIN)).toEqual({ supported: false, pageType: "none", url: TWIN })
        expect(
            await addSourceHandlers["source:detect"]!({ type: "source:detect", url: TWIN, tabId: 7 }, fromPopup)
        ).toMatchObject({ status: "off" })
    })

    it("a chapter of a site that is switched off", async () => {
        permissions.contains.mockResolvedValue(false)
        await putArchProfile(HOST, userProfile(MATCH), "user")
        await resyncStoredArchProfiles()
        expect(sourceRegistry.get(HOST)).toBeUndefined()

        expect(await pageInFront(TWIN)).toEqual({ supported: false, pageType: "none", url: TWIN })
    })
})

describe("news posts on a site whose series sit at its root", () => {
    const addRootSite = async () => {
        await putArchProfile(
            HOST,
            userProfile({ manga: "^/([^/]+)/?$", chapter: "^/([^/]+)/chapter-([0-9.]+)/?$" }),
            "user"
        )
        await resyncStoredArchProfiles()
    }

    it.each([`https://${HOST}`, `https://www.${HOST}`])("are not offered as chapters on %s", async origin => {
        await addRootSite()

        expect(await pageInFront(`${origin}/news/chapter-1100`)).toMatchObject({ supported: false, pageType: "none" })
        expect(await pageInFront(`${origin}/new-title/chapter-3`)).toMatchObject({
            supported: true,
            pageType: "chapter",
            url: `https://${HOST}/new-title/chapter-3`
        })
    })
})
