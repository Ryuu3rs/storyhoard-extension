import "fake-indexeddb/auto"
import { sourceRegistry } from "@amr/sources"
import { parseProfile, type SiteProfile } from "@amr/source-engine"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import type { HandlerContext } from "../../background/handler-types"
import { db } from "../../core/db/database"
import { putArchProfile } from "../../core/repositories/sources"
import { trackExternalChapter } from "../../core/repositories/chapters"
import { _resetProtectedStoreForTests } from "../../core/protected-store"
import { storageReturnsCopies } from "../../test-support/fake-storage"

const settings = { language: "en", autoAdd: true, markReadOnVisit: true }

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

async function addUserSite(match = MATCH): Promise<void> {
    await putArchProfile(HOST, userProfile(match), "user")
    await resyncStoredArchProfiles()
    expect(sourceRegistry.get(HOST)).toBeDefined()
}

async function progressOf(url: string) {
    const rows = await db.chapters.where("url").equals(url).toArray()
    return (await db.progress.bulkGet(rows.map(r => r.id))).filter(Boolean)
}

beforeEach(async () => {
    vi.clearAllMocks()
    settings.autoAdd = true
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

describe("a detected panel's automatic report on a twin page, with mark read on visit off", () => {
    it("control: the automatic capture of the same twin page does not mark it read", async () => {
        settings.markReadOnVisit = false
        await addUserSite()
        const twin = `https://www.${HOST}/manga/demo-title/chapter-3`
        await captureChapter(twin)
        const progress = await progressOf(`https://${HOST}/manga/demo-title/chapter-3`)
        expect(progress.filter(p => p!.completed === true)).toEqual([])
        expect((await db.manga.get(`${HOST}:manga:demo-title`))?.lastReadChapterNumber ?? null).toBeNull()
    })
    it("does not mark the chapter read under the site", async () => {
        settings.markReadOnVisit = false
        await addUserSite()
        const twin = `https://www.${HOST}/manga/demo-title/chapter-3`
        await readerHandlers["work:track-detected"]!({ type: "work:track-detected", url: twin }, fromPage(twin))
        const progress = await progressOf(`https://${HOST}/manga/demo-title/chapter-3`)
        expect(progress.filter(p => p!.completed === true)).toEqual([])
        expect((await db.manga.get(`${HOST}:manga:demo-title`))?.lastReadChapterNumber ?? null).toBeNull()
    })
    it("still records the chapter under the site, unread", async () => {
        settings.markReadOnVisit = false
        await addUserSite()
        const twin = `https://www.${HOST}/manga/demo-title/chapter-3`
        await readerHandlers["work:track-detected"]!({ type: "work:track-detected", url: twin }, fromPage(twin))
        const chapters = await db.chapters.where("url").equals(`https://${HOST}/manga/demo-title/chapter-3`).toArray()
        expect(chapters.map(chapter => chapter.sourceId)).toEqual([HOST])
        expect((await db.manga.toArray()).filter(row => row.sourceId.startsWith("detected:"))).toEqual([])
    })
})

describe("Mark read on a detected panel left on a twin page", () => {
    it("answers that the chapter was marked when it was recorded under the site", async () => {
        await addUserSite()
        const twin = `https://www.${HOST}/manga/demo-title/chapter-3`
        const r = (await readerHandlers["work:track-detected"]!(
            { type: "work:track-detected", url: twin, markRead: true },
            fromPage(twin)
        )) as { tracked?: boolean; reason?: string; mangaId?: string }
        const underSite = (await db.manga.toArray()).filter(row => row.sourceId === HOST)
        expect(underSite.length).toBe(1)
        expect(r).toMatchObject({ tracked: true })
    })
    it("answers the automatic report with the site's title, so the panel goes on as for a kept page", async () => {
        await addUserSite()
        const twin = `https://www.${HOST}/manga/demo-title/chapter-3`
        const r = (await readerHandlers["work:track-detected"]!(
            { type: "work:track-detected", url: twin },
            fromPage(twin)
        )) as { supported?: boolean; tracked?: boolean; mangaId?: string }
        expect(r).toMatchObject({ supported: true, tracked: true, mangaId: `${HOST}:manga:demo-title` })
    })
})

describe("a twin page whose address does not number the chapter for the detected panel", () => {
    const TITLE = `${HOST}:manga:demo-title`
    const report = (url: string, extra: { label?: string; markRead?: boolean } = {}) =>
        readerHandlers["work:track-detected"]!({ type: "work:track-detected", url, ...extra }, fromPage(url))
    const recorded = async () => (await db.chapters.toArray()).map(row => [row.mangaId, row.url, row.sortKey])

    describe("but does for the site", () => {
        const PATH = `${HOST}/title/demo-title/12/0f8fad5b-d9cb-469f-a165-70867728950e`
        beforeEach(() =>
            addUserSite({ manga: "^/title/([^/]+)/?$", chapter: "^/title/([^/]+)/([0-9.]+)/[0-9a-f-]+/?$" })
        )

        it("is recorded under the site at the panel's first report", async () => {
            const answer = await report(`https://www.${PATH}`)
            expect(answer).toMatchObject({ tracked: true, retry: false, mangaId: TITLE, chapterNumber: 12 })
            expect(await recorded()).toEqual([[TITLE, `https://${PATH}`, 12]])
            expect(await db.manga.get(TITLE)).toMatchObject({ lastReadChapterNumber: 12 })
        })

        it("is marked read by a Mark read, and by nothing else with mark read on visit off", async () => {
            settings.markReadOnVisit = false
            await report(`https://www.${PATH}`)
            expect(await recorded()).toEqual([[TITLE, `https://${PATH}`, 12]])
            expect(await progressOf(`https://${PATH}`)).toEqual([])
            expect(await report(`https://www.${PATH}`, { markRead: true })).toMatchObject({ tracked: true })
            expect(await progressOf(`https://${PATH}`)).toMatchObject([{ completed: true }])
        })
    })

    it("waits for the number the page shows when the site reads none either", async () => {
        await addUserSite({ manga: "^/title/([^/]+)/?$", chapter: "^/title/([^/]+)/chapter/([0-9]+)/?$" })
        const path = `${HOST}/title/demo-title/chapter/9475194`
        expect(await report(`https://www.${path}`)).toMatchObject({ tracked: false, retry: true })
        expect(await recorded()).toEqual([])
        expect(await report(`https://www.${path}`, { label: "Ch. 86" })).toMatchObject({ chapterNumber: 86 })
        expect(await recorded()).toEqual([[TITLE, `https://${path}`, 86]])
    })
})

describe("a detected title already on the twin address", () => {
    it("one detected report records the chapter on at most the detected title and the site title, once each", async () => {
        await addUserSite()
        await trackExternalChapter({
            url: `https://www.${HOST}/manga/demo-title/chapter-2`,
            sourceId: `detected:www.${HOST}`,
            completed: true,
            createIfMissing: true,
            mangaInfo: { sourceMangaId: "demo-title", mangaUrl: `https://www.${HOST}/manga/demo-title` },
            number: 2
        })
        const twin = `https://www.${HOST}/manga/demo-title/chapter-3`
        await readerHandlers["work:track-detected"]!({ type: "work:track-detected", url: twin }, fromPage(twin))
        const rows = await db.manga.toArray()
        const site = rows.filter(row => row.sourceId === HOST)
        const det = rows.filter(row => row.sourceId.startsWith("detected:"))
        expect(site.length).toBeLessThanOrEqual(1)
        expect(det.length).toBe(1)
        const ch = await db.chapters.toArray()
        const urls = ch.map(c => `${c.sourceId}|${c.url}`).sort()
        expect(new Set(urls).size).toBe(urls.length)
        expect(site[0]?.lastReadChapterNumber ?? det[0]?.lastReadChapterNumber).toBe(3)
    })
})

describe("a switched-off site read on its www twin", () => {
    it("keeps the reading, and once turned on it sits under the site with no detected copy left", async () => {
        await putArchProfile(HOST, userProfile(MATCH), "user")
        permissions.contains.mockResolvedValue(false)
        await resyncStoredArchProfiles()
        expect(sourceRegistry.get(HOST)).toBeUndefined()
        const twin = `https://www.${HOST}/manga/demo-title/chapter-3`
        await captureChapter(twin).catch(() => undefined)
        await readerHandlers["work:track-detected"]!({ type: "work:track-detected", url: twin }, fromPage(twin))
        const whileOff = (await db.manga.toArray()).map(r => `${r.sourceId}=${r.lastReadChapterNumber}`)
        expect(whileOff.length).toBeGreaterThan(0)
        permissions.contains.mockResolvedValue(true)
        tabs.get.mockResolvedValue({ id: 7, url: `https://${HOST}/manga/demo-title/chapter-3` })
        const on = await addSourceHandlers["source:turn-on"]!(
            { type: "source:turn-on", url: `https://${HOST}/manga/demo-title/chapter-3`, tabId: 7 },
            { sender: { url: "chrome-extension://amr-id/popup.html" } } as unknown as HandlerContext
        )
        expect(on).toMatchObject({ ok: true, id: HOST })
        const after = (await db.manga.toArray()).map(r => `${r.sourceId}=${r.lastReadChapterNumber}`).sort()
        expect({ whileOff, after }).toEqual({ whileOff, after: [`${HOST}=3`] })
    })
})
