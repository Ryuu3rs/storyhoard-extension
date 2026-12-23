import "fake-indexeddb/auto"
import { sourceRegistry } from "@amr/sources"
import { parseProfile, type SiteProfile } from "@amr/source-engine"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import { db } from "../../core/db/database"
import { putArchProfile } from "../../core/repositories/sources"
import { skipPauses } from "../../test-support/skip-pauses"

// An address change nothing recognises waits 1.2 s for the page to settle before anything is offered.
skipPauses(2000)

// A site whose row an older build wrote is turned on from one tab, while a second tab shows a chapter of it under an
// address shape the site has not learned.

const SEED_ID = "seed-reader"
const HOST = "seed-reader.example"
const ASKING = `https://${HOST}/series/demo-title/chapter-2`
const UNLEARNED = `https://${HOST}/read/other-title/chapter-7`

vi.mock("./seed-profiles", async importOriginal => ({
    ...(await importOriginal<typeof import("./seed-profiles")>()),
    loadSeedProfiles: () => new Map(),
    isCommittedSeedProfile: () => false,
    seedIsBundled: () => false
}))
vi.mock("../../settings", () => ({
    getSettings: async () => ({ language: "en", autoAdd: true, markReadOnVisit: true })
}))
vi.mock("../updates/notifications", () => ({ notifyNewChapters: vi.fn() }))
vi.mock("../on-page/panel-injection", () => ({ injectPanelForTab: vi.fn(async () => true) }))

const permissions = { contains: vi.fn(), getAll: vi.fn(async () => ({ origins: [] })), request: vi.fn() }
const tabs = { get: vi.fn(), query: vi.fn() }
vi.stubGlobal("browser", {
    permissions,
    tabs,
    scripting: { executeScript: vi.fn(async () => []) },
    storage: fakeBrowser.storage,
    action: { setBadgeBackgroundColor: vi.fn(), setBadgeText: vi.fn() }
})
vi.stubGlobal(
    "fetch",
    vi.fn(async () => Promise.reject(new Error("offline")))
)

const { findSource } = await import("./sources")
const { turnOnSiteFromTab } = await import("./add-source-handlers")
const { resyncStoredArchProfiles } = await import("./arch-sources")
const { handleTabUpdated, closeTab } = await import("../on-page/tab-updated")
const { backgroundWorkSettled } = await import("../on-page/capture")
const { beginUserSourcesInit } = await import("../../background/user-sources-ready")

function seedProfile(): SiteProfile {
    const parsed = parseProfile({
        profileFormat: 2,
        id: SEED_ID,
        name: "Seed Reader",
        engine: "generic",
        numberingKind: "chapter",
        origin: `https://${HOST}`,
        domains: [HOST],
        languages: ["en"],
        capabilities: ["manga"],
        requestRateLimit: { requests: 3, intervalMs: 1000 },
        origins: [`https://${HOST}/*`],
        match: { manga: "^/series/([^/]+)/?$", chapter: "^/series/([^/]+)/chapter-(\\d+(?:\\.\\d+)?)/?$" },
        series: { urlTemplate: "/series/{slug}", titlePattern: "<title>(?<title>[^<]+)</title>" }
    })
    if (!parsed.ok) throw new Error(`fixture profile must parse: ${parsed.error}`)
    return parsed.profile
}

async function titlesRecordedAt(url: string): Promise<string[]> {
    for (let i = 0; i < 10; i++) {
        await new Promise(resolve => setTimeout(resolve, 0))
        await backgroundWorkSettled()
    }
    return (await db.chapters.where("url").equals(url).toArray()).map(chapter => chapter.mangaId)
}

beforeEach(async () => {
    fakeBrowser.reset()
    closeTab(8)
    beginUserSourcesInit(async () => undefined)
    sourceRegistry.unregister(SEED_ID)
    await Promise.all([db.archProfiles.clear(), db.manga.clear(), db.chapters.clear(), db.progress.clear()])
    const profile = seedProfile()
    await putArchProfile(SEED_ID, profile, "seed", [profile.match.chapter!])
    await db.manga.bulkPut(
        ["demo-title", "other-title"].map(slug => ({
            id: `${SEED_ID}:manga:${slug}`,
            title: slug,
            normalizedTitle: slug,
            authors: [],
            status: "ongoing" as const,
            addedAt: 1,
            updatedAt: 1,
            sourceId: SEED_ID,
            sourceUrl: `https://${HOST}/series/${slug}`,
            mangaUrl: `https://${HOST}/series/${slug}`,
            sourceMangaId: slug
        }))
    )
    permissions.contains.mockResolvedValue(false)
    await resyncStoredArchProfiles()
    expect(findSource(new URL(ASKING))).toBeUndefined()

    await handleTabUpdated(8, { url: UNLEARNED, status: "loading" }, { url: UNLEARNED })
    tabs.query.mockResolvedValue([
        { id: 7, url: ASKING, status: "complete" },
        { id: 8, url: UNLEARNED, status: "complete" }
    ])
    permissions.contains.mockResolvedValue(true)
    expect(await turnOnSiteFromTab({ url: ASKING, tabId: 7 })).toMatchObject({ ok: true })
})

describe("a chapter on an address its site has not learned, open when the site is turned on", () => {
    it("teaches the site and is recorded at once", async () => {
        expect(await titlesRecordedAt(UNLEARNED)).toEqual([`${SEED_ID}:manga:other-title`])
        expect(findSource(new URL(UNLEARNED))?.match(new URL(UNLEARNED))).toBe("chapter")
    })

    it("is recorded once when its tab is reloaded after", async () => {
        await handleTabUpdated(8, { status: "loading" }, { url: UNLEARNED })
        await handleTabUpdated(8, { status: "complete" }, { url: UNLEARNED })
        expect(await titlesRecordedAt(UNLEARNED)).toEqual([`${SEED_ID}:manga:other-title`])
    })
})
