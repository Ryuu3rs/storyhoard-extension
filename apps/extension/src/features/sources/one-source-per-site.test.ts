import "fake-indexeddb/auto"
import { sourceRegistry } from "@amr/sources"
import { parseProfile, type CaptureSignals, type SiteProfile } from "@amr/source-engine"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import type { HandlerContext } from "../../background/handler-types"
import { db } from "../../core/db/database"
import { putArchProfile } from "../../core/repositories/sources"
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
const { onSourceDomain } = await import("./source-scope")
const { listSourceLabels, setSourceName } = await import("./source-prefs")
const { detectedPageFor } = await import("./detected-site")

const PROFILE_ID = "reader.example"
const WWW_CHAPTER_URL = "https://www.reader.example/manga/demo-title/chapter-2"
const BARE_CHAPTER_URL = "https://reader.example/manga/demo-title/chapter-3"
const OPAQUE_CHAPTER_URL = "https://reader.example/title/demo-title.abc/chapter/9475194"
const fromPopup = { sender: { url: "chrome-extension://amr-id/popup.html" } } as unknown as HandlerContext
const fromPage = (url: string) => ({ sender: { tab: { id: 7, url } } }) as unknown as HandlerContext
// No tab id: the mode answer then rests on the site alone, not on re-reading the tab.
const fromPanel = (url: string) => ({ sender: { tab: { url } } }) as unknown as HandlerContext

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

function apexProfile(host: string): SiteProfile {
    const parsed = parseProfile({
        profileFormat: 2,
        id: host,
        name: "Added Site",
        engine: "generic",
        origin: `https://${host}`,
        domains: [host, `www.${host}`],
        languages: ["en"],
        capabilities: ["chapters", "manga"],
        requestRateLimit: { requests: 3, intervalMs: 1000 },
        origins: [`https://${host}/*`, `https://www.${host}/*`],
        match: { manga: "^/manga/([^/]+)/?$", chapter: "^/manga/([^/]+)/chapter-([0-9.]+)/?$" },
        series: { titlePattern: "<title>(?<title>[^<]+)</title>" },
        list: { itemPattern: 'href="(?<chapterUrl>/manga/{slug}/chapter-(?<chapterNumber>[0-9.]+))"' }
    })
    if (!parsed.ok) throw new Error(parsed.error)
    return parsed.profile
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

describe("one site, one host: the www twin, case and a trailing dot are the same site", () => {
    it("matches a host against a source's domains either way round", () => {
        expect(onSourceDomain("reader.example", ["www.reader.example"])).toBe(true)
        expect(onSourceDomain("www.reader.example", ["reader.example"])).toBe(true)
        expect(onSourceDomain("WWW.Reader.Example.", ["reader.example"])).toBe(true)
    })

    it("keeps a subdomain, a parent domain and a lookalike suffix apart", () => {
        expect(onSourceDomain("sub.reader-site.example", ["reader-site.example", "www.reader-site.example"])).toBe(
            false
        )
        expect(onSourceDomain("reader-site.example", ["sub.reader-site.example"])).toBe(false)
        expect(onSourceDomain("www.sub.reader-site.example", ["reader-site.example"])).toBe(false)
        expect(onSourceDomain("reader-site.exampl", ["reader-site.example", "www.reader-site.example"])).toBe(false)
        expect(onSourceDomain("reader-site.example", ["reader-site.exampl"])).toBe(false)
        expect(onSourceDomain("wwwreader-site.example", ["reader-site.example"])).toBe(false)
    })
})

describe("the source that already owns a page's site", () => {
    it("is found whatever the address's case, www, scheme, port, trailing slash or path", async () => {
        await addFromWww()
        for (const raw of [
            BARE_CHAPTER_URL,
            WWW_CHAPTER_URL,
            "https://READER.example./manga/demo-title/chapter-3",
            "http://reader.example/",
            "https://reader.example:8443/manga/demo-title/",
            "https://www.reader.example",
            OPAQUE_CHAPTER_URL,
            `https://reader.example/read/${"a1b2c3d4e5f6".repeat(20)}`
        ]) {
            expect(await existingSourceIdFor(new URL(raw)), raw).toBe(PROFILE_ID)
        }
    })

    it("is not found for a subdomain or a lookalike host of an added site", async () => {
        const profile = apexProfile("reader-site.example")
        await putArchProfile(profile.id, profile, "user")
        const { registerProfile } = await import("./arch-sources")
        expect(registerProfile(profile)).toBe(true)

        expect(await existingSourceIdFor(new URL("https://www.reader-site.example/manga/x/chapter-1"))).toBe(
            "reader-site.example"
        )
        expect(await existingSourceIdFor(new URL("https://sub.reader-site.example/manga/x/chapter-1"))).toBeUndefined()
        expect(await existingSourceIdFor(new URL("https://reader-site.exampl/manga/x/chapter-1"))).toBeUndefined()
        expect(await existingSourceIdFor(new URL("https://reader-site.example.evil.example/manga/x/chapter-1"))).toBe(
            undefined
        )
    })

    it("includes a stored site that is switched off", async () => {
        const profile = apexProfile(PROFILE_ID)
        await putArchProfile(profile.id, profile, "user")
        permissions.contains.mockResolvedValue(false)
        expect(sourceRegistry.get(PROFILE_ID)).toBeUndefined()

        expect(await existingSourceIdFor(new URL("https://www.reader.example/manga/demo-title/chapter-3"))).toBe(
            PROFILE_ID
        )
    })
})

describe("a site the user added from www and named, visited at its bare address", () => {
    beforeEach(async () => {
        await addFromWww()
        await setSourceName(PROFILE_ID, "My Reader")
    })

    it("files no detected title beside the added site", async () => {
        expect(detectedPageFor(BARE_CHAPTER_URL)?.sourceId).toBe("detected:reader.example")
        expect(await trackDetected(BARE_CHAPTER_URL)).toMatchObject({
            tracked: true,
            mangaId: expect.not.stringMatching(/^detected:/)
        })
        expect(await detectedRows()).toBe(0)
    })

    it("records the chapter read there under the added site, on its own address", async () => {
        await readerHandlers["chapter:track"]!(
            { type: "chapter:track", url: BARE_CHAPTER_URL },
            fromPage(BARE_CHAPTER_URL)
        )
        expect(await db.manga.get(`${PROFILE_ID}:manga:demo-title`)).toMatchObject({ lastReadChapterNumber: 3 })
        expect(await db.chapters.where("url").equals(BARE_CHAPTER_URL.replace("://", "://www.")).count()).toBe(1)
        expect(await detectedRows()).toBe(0)
    })

    it("still observes a twin page the added site does not read", async () => {
        expect(detectedPageFor(OPAQUE_CHAPTER_URL)).toBeDefined()
        expect(await trackDetected(OPAQUE_CHAPTER_URL, "Chapter 5")).toMatchObject({ supported: true, tracked: true })
    })

    it("puts the site's own panel up, not an observe-only one", async () => {
        const mode = await readerHandlers["panel:resolve-mode"]!(
            { type: "panel:resolve-mode", url: BARE_CHAPTER_URL },
            fromPanel(BARE_CHAPTER_URL)
        )
        expect(mode).toMatchObject({ mode: "followed" })
    })

    it("shows the popup the added site under the name the user typed", async () => {
        tabs.get.mockResolvedValue({ id: 7, url: BARE_CHAPTER_URL })
        const detected = await addSourceHandlers["source:detect"]!(
            { type: "source:detect", url: BARE_CHAPTER_URL, tabId: 7 },
            fromPopup
        )
        expect(detected).toMatchObject({ status: "known", name: "My Reader" })
    })

    it("refuses a second add from the bare address and keeps the one row", async () => {
        tabs.get.mockResolvedValue({ id: 7, url: BARE_CHAPTER_URL })
        captureTabSignalsMock.mockResolvedValue({ ...wwwSignals, url: BARE_CHAPTER_URL })
        const result = await addSourceHandlers["source:add-from-tab"]!(
            { type: "source:add-from-tab", url: BARE_CHAPTER_URL, tabId: 7 },
            fromPopup
        )
        expect(result).toMatchObject({ ok: false, reason: "unsupported" })
        expect((result as { message: string }).message).toContain("other address")
        expect(await db.archProfiles.count()).toBe(1)
    })

    it("lists the site once in Sources, under the user's name", async () => {
        await trackDetected(BARE_CHAPTER_URL)
        const forSite = (await listSourceLabels()).filter(
            info => info.used && info.domains.some(domain => onSourceDomain(domain, ["reader.example"]))
        )
        expect(forSite.map(info => [info.id, info.label])).toEqual([[PROFILE_ID, "My Reader"]])
    })
})

describe("a site the user added that is switched off", () => {
    beforeEach(async () => {
        const profile = apexProfile(PROFILE_ID)
        await putArchProfile(profile.id, profile, "user")
        await setSourceName(PROFILE_ID, "My Reader")
        permissions.contains.mockResolvedValue(false)
    })

    it("keeps observing its pages, so turning it on can carry the reading over", async () => {
        expect(await trackDetected(BARE_CHAPTER_URL)).toMatchObject({ supported: true, tracked: true })
        const mode = await readerHandlers["panel:resolve-mode"]!(
            { type: "panel:resolve-mode", url: BARE_CHAPTER_URL },
            fromPanel(BARE_CHAPTER_URL)
        )
        expect(mode).toMatchObject({ mode: "detected" })
    })

    it("is offered to turn on, not to add a second time", async () => {
        tabs.get.mockResolvedValue({ id: 7, url: BARE_CHAPTER_URL })
        const detected = await addSourceHandlers["source:detect"]!(
            { type: "source:detect", url: BARE_CHAPTER_URL, tabId: 7 },
            fromPopup
        )
        expect(detected).toMatchObject({ status: "off", name: "My Reader" })
    })
})

describe("a worker whose registration has not caught up yet", () => {
    it("never overwrites a site added from www with a fresh add from its bare address", async () => {
        await addFromWww()
        await setSourceName(PROFILE_ID, "My Reader")
        const before = await db.archProfiles.get(PROFILE_ID)
        sourceRegistry.unregister(PROFILE_ID)

        tabs.get.mockResolvedValue({ id: 7, url: BARE_CHAPTER_URL })
        captureTabSignalsMock.mockResolvedValue({ ...wwwSignals, url: BARE_CHAPTER_URL })
        const result = await addSourceHandlers["source:add-from-tab"]!(
            { type: "source:add-from-tab", url: BARE_CHAPTER_URL, tabId: 7 },
            fromPopup
        )

        expect(result).toMatchObject({ ok: false, reason: "unsupported" })
        expect(await db.archProfiles.get(PROFILE_ID)).toEqual(before)
        expect(await db.archProfiles.count()).toBe(1)
        expect((await listSourceLabels()).find(info => info.id === PROFILE_ID)?.label).toBe("My Reader")
    })
})

describe("different sites on similar hosts stay separate", () => {
    beforeEach(async () => {
        const profile = apexProfile("reader-site.example")
        await putArchProfile(profile.id, profile, "user")
        const { registerProfile } = await import("./arch-sources")
        expect(registerProfile(profile)).toBe(true)
    })

    it("still tracks a subdomain of an added site as its own site", async () => {
        const url = "https://sub.reader-site.example/manga/demo-title/chapter-2"
        expect(await trackDetected(url)).toMatchObject({ supported: true, tracked: true })
        expect(await db.manga.get("detected:sub.reader-site.example:manga:demo-title")).toBeDefined()
    })

    it("still tracks a lookalike suffix of an added site as its own site", async () => {
        const url = "https://reader-site.exampl/manga/demo-title/chapter-2"
        expect(await trackDetected(url)).toMatchObject({ supported: true, tracked: true })
        expect(await db.manga.get("detected:reader-site.exampl:manga:demo-title")).toBeDefined()
    })
})
