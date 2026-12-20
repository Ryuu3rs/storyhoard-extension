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
const { existingSourceIdFor, registerProfile } = await import("./arch-sources")
const { detectedPageFor } = await import("./detected-site")

const fromPopup = { sender: { url: "chrome-extension://amr-id/popup.html" } } as unknown as HandlerContext
const fromPage = (url: string) => ({ sender: { tab: { id: 7, url } } }) as unknown as HandlerContext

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

async function followApex(host: string): Promise<void> {
    const profile = apexProfile(host)
    await putArchProfile(profile.id, profile, "user")
    expect(registerProfile(profile)).toBe(true)
}

function signalsFor(url: string): CaptureSignals {
    const u = new URL(url)
    return {
        url,
        ogTitle: "Demo Title Chapter 2 | Example Reader",
        ogSiteName: "Example Reader",
        links: [
            { href: `${u.origin}/manga/demo-title/chapter-1`, text: "Prev" },
            { href: `${u.origin}/manga/demo-title/chapter-3`, text: "Next" }
        ],
        images: []
    }
}

async function trackDetected(url: string): Promise<unknown> {
    return readerHandlers["work:track-detected"]!({ type: "work:track-detected", url }, fromPage(url))
}

beforeEach(async () => {
    vi.clearAllMocks()
    fakeBrowser.reset()
    await _resetProtectedStoreForTests()
    beginUserSourcesInit(async () => undefined)
    for (const id of ["reader-x.example", "reader-site.example"]) sourceRegistry.unregister(id)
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

describe("H1: hosts that differ only in a character outside [a-z0-9.-] are different sites", () => {
    const UNDERSCORE = "https://reader_x.example/manga/demo-title/chapter-2"
    const HYPHEN = "https://reader-x.example/manga/demo-title/chapter-2"

    // A name outside [a-z0-9.-] cannot be added as a site (its id would be folded onto another site's), but its
    // pages are still observed as a detected site, as before.
    it("still observes the underscore site", () => {
        expect(new URL(UNDERSCORE).hostname).toBe("reader_x.example")
        expect(detectedPageFor(UNDERSCORE)).toBeDefined()
        expect(detectedPageFor(HYPHEN)?.sourceId).toBe("detected:reader-x.example")
    })

    it("does not map the underscore site's pages onto the followed hyphen site", async () => {
        await followApex("reader-x.example")
        expect(await existingSourceIdFor(new URL(UNDERSCORE))).toBeUndefined()
        await trackDetected(UNDERSCORE)
        const underHyphen = (await db.manga.toArray()).filter(row => row.sourceId === "reader-x.example")
        expect(underHyphen.map(row => row.id)).toEqual([])
    })

    // Known, as on main: the underscore host's detected id is folded onto the hyphen host's, so the add-time move of
    // detected titles carries them over. Moves are out of this branch; the later detected-title merge PR owns this.
    it.fails(
        "does not carry the underscore site's titles into the hyphen site when the hyphen site is followed",
        async () => {
            expect(await trackDetected(UNDERSCORE)).toMatchObject({ supported: true, tracked: true })
            tabs.get.mockResolvedValue({ id: 7, url: HYPHEN })
            captureTabSignalsMock.mockResolvedValue(signalsFor(HYPHEN))
            const added = (await addSourceHandlers["source:add-from-tab"]!(
                { type: "source:add-from-tab", url: HYPHEN, tabId: 7 },
                fromPopup
            )) as { ok: boolean; id?: string }
            expect(added.ok).toBe(true)
            const underHyphen = (await db.manga.toArray()).filter(row => row.sourceId === added.id)
            const fromUnderscoreSite = underHyphen.filter(row =>
                [row.sourceUrl, row.mangaUrl].some(u => typeof u === "string" && u.includes("reader_x.example"))
            )
            expect(fromUnderscoreSite.map(row => [row.id, row.sourceUrl ?? row.mangaUrl])).toEqual([])
        }
    )

    it("does not tell the user on the underscore site that it is already added under its other address", async () => {
        await followApex("reader-x.example")
        tabs.get.mockResolvedValue({ id: 7, url: UNDERSCORE })
        captureTabSignalsMock.mockResolvedValue(signalsFor(UNDERSCORE))
        const result = (await addSourceHandlers["source:add-from-tab"]!(
            { type: "source:add-from-tab", url: UNDERSCORE, tabId: 7 },
            fromPopup
        )) as { ok: boolean; message?: string }
        expect(result.message ?? "").not.toContain("other address")
    })
})

describe("H2: a deeper www subdomain is another site for detection", () => {
    const DOUBLE_WWW = "https://www.www.reader-site.example/manga/demo-title/chapter-2"

    it("is not the followed site, so its pages are still observed", async () => {
        await followApex("reader-site.example")
        expect(await existingSourceIdFor(new URL(DOUBLE_WWW))).toBeUndefined()
        expect(await trackDetected(DOUBLE_WWW)).toMatchObject({ supported: true, tracked: true })
    })
})

describe("controls: the twin rule itself holds", () => {
    it("keeps www-prefixed names that are not the www label apart", async () => {
        await followApex("reader-site.example")
        for (const raw of [
            "https://wwwreader-site.example/manga/x/chapter-1",
            "https://www2.reader-site.example/manga/x/chapter-1",
            "https://www-reader-site.example/manga/x/chapter-1",
            "https://m.reader-site.example/manga/x/chapter-1",
            "https://reader-site.example.example/manga/x/chapter-1",
            "https://reader-sité.example/manga/x/chapter-1",
            "https://www.reader-sité.example/manga/x/chapter-1"
        ]) {
            expect(await existingSourceIdFor(new URL(raw)), raw).toBeUndefined()
        }
    })

    it("does not refuse detection on a sibling subdomain of an added subdomain site", async () => {
        const parsed = parseProfile({
            ...apexProfile("reader-site.example"),
            id: "read.reader-site.example",
            origin: "https://read.reader-site.example",
            domains: ["read.reader-site.example"],
            origins: ["https://read.reader-site.example/*"]
        })
        if (!parsed.ok) throw new Error(parsed.error)
        await putArchProfile(parsed.profile.id, parsed.profile, "user")
        expect(registerProfile(parsed.profile)).toBe(true)
        expect(await existingSourceIdFor(new URL("https://www.read.reader-site.example/manga/x/chapter-1"))).toBe(
            "read.reader-site.example"
        )
        expect(await existingSourceIdFor(new URL("https://reader-site.example/manga/x/chapter-1"))).toBeUndefined()
        expect(await existingSourceIdFor(new URL("https://www.reader-site.example/manga/x/chapter-1"))).toBeUndefined()
        expect(
            await existingSourceIdFor(new URL("https://other.reader-site.example/manga/x/chapter-1"))
        ).toBeUndefined()
        sourceRegistry.unregister("read.reader-site.example")
    })

    it("does not refuse detection on a sibling of a switched-off subdomain site", async () => {
        const parsed = parseProfile({
            ...apexProfile("reader-site.example"),
            id: "read.reader-site.example",
            origin: "https://read.reader-site.example",
            domains: ["read.reader-site.example"],
            origins: ["https://read.reader-site.example/*"]
        })
        if (!parsed.ok) throw new Error(parsed.error)
        await putArchProfile(parsed.profile.id, parsed.profile, "user")
        permissions.contains.mockResolvedValue(false)
        expect(await existingSourceIdFor(new URL("https://read.reader-site.example/manga/x/chapter-1"))).toBe(
            "read.reader-site.example"
        )
        expect(await existingSourceIdFor(new URL("https://reader-site.example/manga/x/chapter-1"))).toBeUndefined()
        expect(
            await existingSourceIdFor(new URL("https://other.reader-site.example/manga/x/chapter-1"))
        ).toBeUndefined()
    })
})
