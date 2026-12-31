import "fake-indexeddb/auto"
import { sourceRegistry } from "@amr/sources"
import { parseProfile, type CaptureSignals, type SiteProfile } from "@amr/source-engine"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { db, type StoredArchProfile } from "../../core/db/database"
import { skipPauses } from "../../test-support/skip-pauses"

// The pause an update check takes after each title.
skipPauses(1000)

// D2: an added site whose list stopped working repairs itself from the user's next chapter page, behind the
// same evidence gates the add-site flow uses plus one more: the repaired list must reach the latest chapter
// the library already has. Only the network and the tab capture are stubbed.

const SEED_ID = "seed-reader"
const HOST = "heal-reader.example"
const CHAPTER_URL = `https://${HOST}/series/demo-title/chapter-2`
const TITLE_PATH = "/series/demo-title"
const MANGA_ID = `${SEED_ID}:manga:demo-title`
const DAY = 24 * 60 * 60 * 1000

const STALE_LIST = {
    list: { itemPattern: 'href="(?<chapterUrl>/series/{slug}/episode-(?<chapterNumber>[0-9]+))"' }
}

function seedProfile(): SiteProfile {
    const parsed = parseProfile({
        profileFormat: 2,
        id: SEED_ID,
        name: "Seed Reader",
        engine: "generic",
        numberingKind: "chapter",
        origin: `https://${HOST}`,
        domains: [HOST, `*.${HOST}`],
        languages: ["en"],
        capabilities: ["manga"],
        requestRateLimit: { requests: 3, intervalMs: 1000 },
        origins: [`https://${HOST}/*`, `*://*.${HOST}/*`],
        match: { manga: "^/series/([^/]+)/?$", chapter: "^/series/([^/]+)/chapter-(\\d+(?:\\.\\d+)?)/?$" },
        series: { urlTemplate: "/series/{slug}", titlePattern: "<title>(?<title>[^<]+)</title>" }
    })
    if (!parsed.ok) throw new Error(`fixture profile must parse: ${parsed.error}`)
    return parsed.profile
}

// A seed that brings a list of its own, for markup only an opened page of the site has.
function seedWithList(): SiteProfile {
    const parsed = parseProfile({
        ...seedProfile(),
        capabilities: ["manga", "chapters"],
        match: {
            manga: "^/series/([^/]+)/?$",
            chapter: "^/series/([^/]+)/(?:vol(?:ume)?[-_][^/]+/)?chapter(?=[^/])(?:-(\\d+(?:[.-]\\d+)?))?[^/]*(?:/|$)"
        },
        list: {
            itemPattern:
                '<li[^>]*\\bwp-manga-chapter\\b[^>]*>\\s*<a\\s+href="(?<chapterUrl>[^"]*chapter-(?<chapterNumber>\\d+(?:[.-]\\d+)?)[^"]*)"'
        }
    })
    if (!parsed.ok) throw new Error(`fixture profile must parse: ${parsed.error}`)
    return parsed.profile
}

function userSite(itemPattern: string, extra: Record<string, unknown> = {}): SiteProfile {
    const parsed = parseProfile({
        ...seedProfile(),
        id: HOST,
        name: "Heal Reader",
        domains: [HOST],
        origins: [`https://${HOST}/*`],
        capabilities: ["manga", "chapters"],
        list: { itemPattern },
        ...extra
    })
    if (!parsed.ok) throw new Error(`fixture profile must parse: ${parsed.error}`)
    return parsed.profile
}

const captureTabSignalsMock = vi.fn()
vi.mock("./arch-sources", async importOriginal => ({
    ...(await importOriginal<typeof import("./arch-sources")>()),
    captureTabSignals: (...args: unknown[]) => captureTabSignalsMock(...args)
}))
vi.mock("./seed-profiles", async importOriginal => ({
    ...(await importOriginal<typeof import("./seed-profiles")>()),
    isCommittedSeedProfile: (profile: unknown) =>
        [seedProfile(), seedWithList()].some(seed => JSON.stringify(profile) === JSON.stringify(seed))
}))
vi.mock("../../settings", () => ({ getSettings: async () => ({ language: "en" }) }))
const notifyNewChaptersMock = vi.fn()
vi.mock("../updates/notifications", () => ({
    notifyNewChapters: (...args: unknown[]) => notifyNewChaptersMock(...args)
}))
const fetchChapterHtmlViaTabMock = vi.fn()
vi.mock("./tab-fetch", () => ({
    fetchChapterHtmlViaTab: (...args: unknown[]) => fetchChapterHtmlViaTabMock(...args)
}))
vi.mock("../on-page/panel-injection", () => ({ injectPanelForTab: vi.fn(async () => true) }))

const storage = new Map<string, unknown>()
const permissions = {
    getAll: vi.fn(async () => ({ origins: [] as string[] })),
    contains: vi.fn(),
    request: vi.fn(),
    remove: vi.fn()
}
const tabs = { get: vi.fn(), query: vi.fn() }
vi.stubGlobal("browser", {
    permissions,
    tabs,
    action: {
        setBadgeBackgroundColor: vi.fn().mockResolvedValue(undefined),
        setBadgeText: vi.fn().mockResolvedValue(undefined)
    },
    storage: {
        local: {
            get: vi.fn(async (key: string) => (storage.has(key) ? { [key]: storage.get(key) } : {})),
            set: vi.fn(async (items: Record<string, unknown>) => {
                for (const [key, value] of Object.entries(items)) storage.set(key, value)
            }),
            remove: vi.fn(async (key: string) => void storage.delete(key))
        }
    }
})

const { deriveSeedListOnVisit } = await import("./add-source-handlers")
const { checkUpdates } = await import("../updates/handlers")
const { beginUserSourcesInit } = await import("../../background/user-sources-ready")
const { readPageBudget } = await import("../updates")
const { isTrackingOnlySource, resyncStoredArchProfiles } = await import("./arch-sources")

const readerSignals: CaptureSignals = {
    url: CHAPTER_URL,
    links: [],
    images: [],
    largeImages: 5,
    readerContainer: true
}

function seriesPage(latest: number): string {
    const rows = Array.from({ length: latest }, (_, index) => {
        const n = latest - index
        return `<li><a href="${TITLE_PATH}/chapter-${n}">Chapter ${n}</a></li>`
    }).join("")
    return `<html><head><title>Demo Title</title></head><body><ul>${rows}</ul></body></html>`
}
const EMPTY_PAGE = "<html><head><title>Demo Title</title></head><body>Gone</body></html>"

let titlePage: string | undefined
let now = Date.now()
let fetched: string[] = []

type Health = {
    state: string
    badRuns: number
    heal?: { ok: boolean; message?: string; rolledBack?: boolean }
    healedAt?: number
    runsSinceHeal?: number
}
const healthOf = (id: string) => (storage.get("profileHealth") as Record<string, Health> | undefined)?.[id]
function setHealth(id: string, record: Partial<Health> & { state: string }) {
    storage.set("profileHealth", { [id]: { badRuns: 2, lastRunAt: now - DAY, degradedSince: now - DAY, ...record } })
}

async function installRow(row: StoredArchProfile): Promise<void> {
    await db.archProfiles.put(row)
    await resyncStoredArchProfiles()
    expect(sourceRegistry.get(row.id)).toBeDefined()
    expect(isTrackingOnlySource(row.id)).toBe(false)
}

const installStaleSeed = (extra: Partial<StoredArchProfile> = {}) =>
    installRow({
        id: SEED_ID,
        profile: seedProfile(),
        importedAt: 1,
        origin: "seed",
        derivedList: STALE_LIST,
        ...extra
    })

async function installTitle(sourceId: string, latestChapterNumber?: number): Promise<void> {
    await db.manga.put({
        id: MANGA_ID,
        title: "Demo Title",
        normalizedTitle: "demo title",
        authors: [],
        status: "ongoing",
        addedAt: 1,
        updatedAt: 1,
        sourceId,
        sourceUrl: CHAPTER_URL,
        mangaUrl: `https://${HOST}${TITLE_PATH}`,
        sourceMangaId: "demo-title",
        ...(latestChapterNumber !== undefined ? { latestChapterNumber } : {})
    })
    await db.sourceLinks.put({
        mangaId: MANGA_ID,
        sourceId,
        url: `https://${HOST}${TITLE_PATH}`,
        sourceMangaId: "demo-title",
        title: "Demo Title",
        addedAt: 1,
        updatedAt: 1
    })
}

async function check() {
    now += 60 * 60 * 1000
    await checkUpdates()
    return storage.get("updateStatus") as { checked: number; updated: number; emptyLists: Record<string, number> }
}

beforeEach(async () => {
    vi.clearAllMocks()
    storage.clear()
    now += 60 * 60 * 1000
    vi.spyOn(Date, "now").mockImplementation(() => now)
    beginUserSourcesInit(async () => undefined)
    sourceRegistry.unregister(SEED_ID)
    sourceRegistry.unregister(HOST)
    await Promise.all([
        db.archProfiles.clear(),
        db.manga.clear(),
        db.chapters.clear(),
        db.progress.clear(),
        db.historyEvents.clear(),
        db.sourceLinks.clear()
    ])
    permissions.contains.mockResolvedValue(true)
    permissions.request.mockResolvedValue(false)
    tabs.get.mockResolvedValue({ id: 7, url: CHAPTER_URL })
    captureTabSignalsMock.mockResolvedValue(readerSignals)
    fetchChapterHtmlViaTabMock.mockRejectedValue(new Error("no tab"))
    titlePage = seriesPage(5)
    fetched = []
    vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
            fetched.push(url)
            const { pathname } = new URL(url)
            const served = titlePage !== undefined && pathname === TITLE_PATH
            const response = served ? new Response(titlePage, { status: 200 }) : new Response("gone", { status: 404 })
            return Object.defineProperty(response, "url", { value: url })
        })
    )
})

afterEach(() => {
    vi.restoreAllMocks()
})

describe("a visit repairs a degraded site's list", () => {
    it("replaces a seed's list, keeps the old one, and makes the next check a silent baseline", async () => {
        await installStaleSeed()
        await installTitle(SEED_ID, 2)
        setHealth(SEED_ID, { state: "degraded" })

        await deriveSeedListOnVisit(7, CHAPTER_URL)

        const row = await db.archProfiles.get(SEED_ID)
        expect(row?.profile).toEqual(seedProfile())
        expect((row?.derivedList as typeof STALE_LIST).list.itemPattern).toContain("chapter-")
        expect(row?.previousDerivedList).toEqual(STALE_LIST)
        expect(healthOf(SEED_ID)).toMatchObject({ state: "healthy", badRuns: 0, heal: { ok: true }, runsSinceHeal: 0 })
        expect(healthOf(SEED_ID)?.healedAt).toBe(now)

        const baseline = await check()
        expect(baseline).toMatchObject({ checked: 1, updated: 0, emptyLists: {} })
        expect(notifyNewChaptersMock).not.toHaveBeenCalledWith(["Demo Title"])
        expect((await db.manga.get(MANGA_ID))?.latestChapterNumber).toBe(5)
    })

    it("tells the next new chapter when the repaired list comes out as it was", async () => {
        await installStaleSeed()
        await installTitle(SEED_ID, 2)
        setHealth(SEED_ID, { state: "degraded" })
        await deriveSeedListOnVisit(7, CHAPTER_URL)
        await check()
        now += DAY
        setHealth(SEED_ID, { state: "degraded" })
        await deriveSeedListOnVisit(7, CHAPTER_URL)
        expect(healthOf(SEED_ID)).toMatchObject({ state: "healthy", heal: { ok: true } })

        titlePage = seriesPage(6)
        expect(await check()).toMatchObject({ checked: 1, updated: 1 })
        expect(notifyNewChaptersMock).toHaveBeenCalledWith(["Demo Title"])
    })

    it("repairs a broken one too", async () => {
        await installStaleSeed()
        setHealth(SEED_ID, { state: "broken" })

        await deriveSeedListOnVisit(7, CHAPTER_URL)

        expect((await db.archProfiles.get(SEED_ID))?.previousDerivedList).toEqual(STALE_LIST)
    })

    it("replaces a user-added site's list and keeps its earlier profile", async () => {
        const stale = userSite('href="(?<chapterUrl>/series/{slug}/episode-(?<chapterNumber>[0-9]+))"')
        await installRow({ id: HOST, profile: stale, importedAt: 1, origin: "user" })
        setHealth(HOST, { state: "degraded" })

        await deriveSeedListOnVisit(7, CHAPTER_URL)

        const row = await db.archProfiles.get(HOST)
        const profile = row?.profile as SiteProfile
        expect(profile.list?.itemPattern).toContain("chapter-")
        expect(profile.listSource).toBeUndefined()
        expect(profile.domains).toEqual([HOST])
        expect(row?.previousProfile).toEqual(stale)
        expect(healthOf(HOST)).toMatchObject({ state: "healthy", heal: { ok: true } })
        sourceRegistry.unregister(HOST)
    })

    it.each([
        ["android", 0],
        ["win", 1]
    ])("reads a list the plain fetch cannot in a tab, but not where the reader sees it (%s)", async (os, opened) => {
        await installStaleSeed()
        setHealth(SEED_ID, { state: "degraded" })
        titlePage = "<html><head><title>Demo Title</title></head><body>Loading</body></html>"
        fetchChapterHtmlViaTabMock.mockResolvedValue(seriesPage(5))
        Object.assign(browser, { runtime: { getPlatformInfo: async () => ({ os }) } })

        await deriveSeedListOnVisit(7, CHAPTER_URL).finally(() => Reflect.deleteProperty(browser, "runtime"))

        expect(fetchChapterHtmlViaTabMock).toHaveBeenCalledTimes(opened)
    })
})

describe("nothing is repaired without good evidence", () => {
    it("refuses a list whose newest chapter is below the latest the library has", async () => {
        await installStaleSeed()
        await installTitle(SEED_ID, 9)
        setHealth(SEED_ID, { state: "degraded" })

        await deriveSeedListOnVisit(7, CHAPTER_URL)

        const row = await db.archProfiles.get(SEED_ID)
        expect(row?.derivedList).toEqual(STALE_LIST)
        expect(row?.previousDerivedList).toBeUndefined()
        expect(healthOf(SEED_ID)).toMatchObject({ state: "degraded", heal: { ok: false } })
        expect(healthOf(SEED_ID)?.heal?.message).toMatch(/latest chapter you already have/)
    })

    it("never re-drafts a healthy site", async () => {
        await installStaleSeed()
        setHealth(SEED_ID, { state: "healthy", badRuns: 1 })

        await deriveSeedListOnVisit(7, CHAPTER_URL)

        expect(fetched).toEqual([])
        expect(captureTabSignalsMock).not.toHaveBeenCalled()
        expect((await db.archProfiles.get(SEED_ID))?.derivedList).toEqual(STALE_LIST)
    })

    it("does nothing without host access, and asks for none", async () => {
        await installStaleSeed()
        setHealth(SEED_ID, { state: "degraded" })
        permissions.contains.mockResolvedValue(false)

        await deriveSeedListOnVisit(7, CHAPTER_URL)

        expect(fetched).toEqual([])
        expect(permissions.request).not.toHaveBeenCalled()
        expect(captureTabSignalsMock).not.toHaveBeenCalled()
    })

    it("tries once a day, and says why the last try failed", async () => {
        await installStaleSeed()
        setHealth(SEED_ID, { state: "degraded" })
        titlePage = EMPTY_PAGE
        fetchChapterHtmlViaTabMock.mockResolvedValue(EMPTY_PAGE)

        await deriveSeedListOnVisit(7, CHAPTER_URL)
        expect(fetched.length).toBeGreaterThan(0)
        expect(healthOf(SEED_ID)?.heal).toMatchObject({ ok: false })

        fetched = []
        now += 60 * 60 * 1000
        await deriveSeedListOnVisit(7, CHAPTER_URL)
        expect(fetched).toEqual([])

        now += DAY
        titlePage = seriesPage(5)
        await deriveSeedListOnVisit(7, CHAPTER_URL)
        expect(fetched.length).toBeGreaterThan(0)
        expect((await db.archProfiles.get(SEED_ID))?.previousDerivedList).toEqual(STALE_LIST)
    })
})

describe("a seed with a list of its own, on a site that groups its chapters by volume", () => {
    const at = (volume: number, n: number) => `https://${HOST}${TITLE_PATH}/volume-${volume}/chapter-${n}/`
    const button = (volume: number, n: number) => `<a href="${at(volume, n)}">Read</a>`
    const BUTTONS = button(3, 18) + button(2, 8)
    const rows = (volume: number, numbers: number[]) =>
        `<li class="parent"><a href="javascript:void(0)">Volume ${volume}</a><ul>${numbers
            .map(n => `<li class="wp-manga-chapter    ">\n<a href="${at(volume, n)}">\nChapter ${n} - Night</a></li>`)
            .join("")}</ul></li>`
    const LIST = rows(3, [18, 17, 16, 15, 13, 14]) + rows(2, [8, 9, 10, 7, 12, 11])
    const page = (body: string) => `<html><head><title>Demo Title</title></head><body>${body}</body></html>`
    const listed = async () =>
        (await db.chapters.orderBy("sortKey").toArray()).map(({ sortKey, url }) => [sortKey, url])

    it.each([
        ["not on a button", 2, 11],
        ["on the button to the newest", 3, 18]
    ])("reads the list again from a visit to a chapter that is %s", async (_, volume, n) => {
        await installRow({ id: SEED_ID, profile: seedWithList(), importedAt: 1, origin: "seed" })
        await installTitle(SEED_ID, 11)
        const id = `${SEED_ID}:chapter:demo-title:11`
        // What an earlier version made of chapter 11: the name and address of the first chapter of the site's menu.
        await db.chapters.put({
            ...{ id, mangaId: MANGA_ID, sourceId: SEED_ID, title: "Chapter 8 - Night" },
            ...{ url: `${at(2, 11)}chapter-8`, sortKey: 11, language: "en" }
        })
        await db.progress.put({ chapterId: id, mangaId: MANGA_ID, completed: true, updatedAt: 1 } as never)
        await db.manga.update(MANGA_ID, { lastReadChapterId: id, lastReadChapterNumber: 11, latestChapterId: id })
        titlePage = page(BUTTONS)
        fetchChapterHtmlViaTabMock.mockResolvedValue(page(BUTTONS + LIST))
        expect((await check()).emptyLists).toEqual({ [SEED_ID]: 1 })
        await check()
        expect(healthOf(SEED_ID)?.state).toBe("degraded")

        const visited = at(volume, n)
        tabs.get.mockResolvedValue({ id: 7, url: visited })
        captureTabSignalsMock.mockResolvedValue({ ...readerSignals, url: visited })
        await deriveSeedListOnVisit(7, visited)
        expect(healthOf(SEED_ID)).toMatchObject({ state: "healthy", heal: { ok: true } })
        const row = await db.archProfiles.get(SEED_ID)
        expect(row?.profile).toEqual(seedWithList())
        expect(row?.derivedList).toMatchObject({ listSource: "tab" })
        expect(row?.previousDerivedList).toBeNull()

        expect(await check()).toMatchObject({ checked: 1, emptyLists: {} })
        const right = [7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18].map(n => [n, at(n > 12 ? 3 : 2, n)])
        expect(await listed()).toEqual(right)
        expect((await db.chapters.get(id))?.title).not.toContain("Chapter 8")
        expect(await db.progress.get(id)).toMatchObject({ completed: true })
        expect(await db.manga.get(MANGA_ID)).toMatchObject({ lastReadChapterNumber: 11, latestChapterNumber: 18 })
    })

    it("gets its own list back when the repaired one goes bad soon", async () => {
        await installRow({ id: SEED_ID, profile: seedWithList(), importedAt: 1, origin: "seed" })
        await installTitle(SEED_ID, 11)
        setHealth(SEED_ID, { state: "degraded" })
        titlePage = page(BUTTONS)
        fetchChapterHtmlViaTabMock.mockResolvedValue(page(BUTTONS + LIST))
        tabs.get.mockResolvedValue({ id: 7, url: at(2, 11) })
        captureTabSignalsMock.mockResolvedValue({ ...readerSignals, url: at(2, 11) })
        await deriveSeedListOnVisit(7, at(2, 11))
        expect(sourceRegistry.get(SEED_ID)?.chapterListViaMangaPageTab).toBe(true)

        titlePage = EMPTY_PAGE
        fetchChapterHtmlViaTabMock.mockResolvedValue(EMPTY_PAGE)
        for (let i = 0; i < 3; i++) {
            await check()
            now += DAY
        }

        const row = await db.archProfiles.get(SEED_ID)
        expect(row).toMatchObject({ origin: "seed", profile: seedWithList() })
        expect(row).not.toHaveProperty("derivedList")
        expect(row).not.toHaveProperty("previousDerivedList")
        expect(healthOf(SEED_ID)?.heal).toMatchObject({ ok: true, rolledBack: true })
        expect(sourceRegistry.get(SEED_ID)?.chapterListViaMangaPageTab).toBeFalsy()
        expect(isTrackingOnlySource(SEED_ID)).toBe(false)
    })

    it("gets its own list back after a second repair too, and has what its pages showed before forgotten", async () => {
        const earlier = {
            list: { itemPattern: 'href="(?<chapterUrl>/series/{slug}/episode-(?<chapterNumber>[0-9]+))"' }
        }
        const seed = { id: SEED_ID, profile: seedWithList(), importedAt: 1, origin: "seed" as const }
        await installRow({ ...seed, derivedList: earlier, previousDerivedList: null })
        await installTitle(SEED_ID, 11)
        setHealth(SEED_ID, { state: "degraded" })
        titlePage = page(BUTTONS)
        fetchChapterHtmlViaTabMock.mockResolvedValue(page(BUTTONS + LIST))
        tabs.get.mockResolvedValue({ id: 7, url: at(2, 11) })
        captureTabSignalsMock.mockResolvedValue({ ...readerSignals, url: at(2, 11) })
        const named = { names: "18,8", at: now, isSure: true }
        await browser.storage.local.set({
            tabListRenderedAt: {
                looks: { [`${SEED_ID}:demo-title`]: { named }, "other:demo": { named } },
                pages: [],
                short: {}
            }
        })

        await deriveSeedListOnVisit(7, at(2, 11))

        const row = await db.archProfiles.get(SEED_ID)
        expect(row?.derivedList).toMatchObject({ listSource: "tab" })
        expect(row?.previousDerivedList).toBeNull()
        const { looks } = await readPageBudget()
        expect(looks[`${SEED_ID}:demo-title`]).not.toHaveProperty("named")
        expect(looks["other:demo"]).toEqual({ named })
    })

    it("keeps its own list when the opened page shows no more than the buttons", async () => {
        await installRow({ id: SEED_ID, profile: seedWithList(), importedAt: 1, origin: "seed" })
        await installTitle(SEED_ID, 18)
        setHealth(SEED_ID, { state: "degraded" })
        titlePage = page(BUTTONS)
        fetchChapterHtmlViaTabMock.mockResolvedValue(page(BUTTONS))
        tabs.get.mockResolvedValue({ id: 7, url: at(3, 18) })
        captureTabSignalsMock.mockResolvedValue({ ...readerSignals, url: at(3, 18) })

        await deriveSeedListOnVisit(7, at(3, 18))

        expect(healthOf(SEED_ID)?.heal).toMatchObject({ ok: false })
        expect(await db.archProfiles.get(SEED_ID)).not.toHaveProperty("derivedList")
    })
})

describe("a repaired list that goes bad again soon is undone", () => {
    it("puts the earlier list back after two bad runs, and says so", async () => {
        await installStaleSeed()
        await installTitle(SEED_ID, 2)
        setHealth(SEED_ID, { state: "degraded" })
        await deriveSeedListOnVisit(7, CHAPTER_URL)
        expect((await db.archProfiles.get(SEED_ID))?.previousDerivedList).toEqual(STALE_LIST)

        titlePage = EMPTY_PAGE
        await check()
        await db.manga.update(MANGA_ID, { listBaselinePending: false })
        await check()

        const row = await db.archProfiles.get(SEED_ID)
        expect(row?.derivedList).toEqual(STALE_LIST)
        expect(row).not.toHaveProperty("previousDerivedList")
        expect((await db.manga.get(MANGA_ID))?.listBaselinePending).toBe(true)
        expect(healthOf(SEED_ID)).toMatchObject({ state: "degraded", heal: { ok: true, rolledBack: true } })
        expect(isTrackingOnlySource(SEED_ID)).toBe(false)
    })

    it("ignores a kept profile that a restore pointed at another site", async () => {
        const current = userSite('href="(?<chapterUrl>/series/{slug}/chapter-(?<chapterNumber>[0-9]+))"')
        const hostile = { ...current, origin: "https://elsewhere.example", domains: ["elsewhere.example"] }
        await installRow({ id: HOST, profile: current, importedAt: 1, origin: "user", previousProfile: hostile })
        await installTitle(HOST)
        setHealth(HOST, { state: "healthy", badRuns: 0, heal: { ok: true }, healedAt: now, runsSinceHeal: 0 })
        titlePage = EMPTY_PAGE

        await check()
        await check()

        const row = await db.archProfiles.get(HOST)
        expect(row?.profile).toEqual(current)
        expect(healthOf(HOST)?.state).toBe("degraded")
        expect(healthOf(HOST)?.heal?.rolledBack).toBeUndefined()
        expect(sourceRegistry.get(HOST)?.manifest.domains).toEqual([HOST])
        sourceRegistry.unregister(HOST)
    })

    it("ignores a kept seed list that is not one a heal could have written", async () => {
        await installRow({
            id: SEED_ID,
            profile: seedProfile(),
            importedAt: 1,
            origin: "seed",
            derivedList: {
                list: { itemPattern: 'href="(?<chapterUrl>/series/{slug}/chapter-(?<chapterNumber>[0-9]+))"' }
            },
            previousDerivedList: { list: { itemPattern: 'href="(?<chapterUrl>/x-(?<chapterNumber>[0-9]+))"' } }
        })
        await installTitle(SEED_ID)
        setHealth(SEED_ID, { state: "healthy", badRuns: 0, heal: { ok: true }, healedAt: now, runsSinceHeal: 0 })
        titlePage = EMPTY_PAGE

        await check()
        await check()

        const row = await db.archProfiles.get(SEED_ID)
        expect((row?.derivedList as typeof STALE_LIST).list.itemPattern).toContain("chapter-")
        expect(healthOf(SEED_ID)?.heal?.rolledBack).toBeUndefined()
    })
})

describe("the repaired recipe", () => {
    it("drops every list field of a user-added site's old recipe, its numbering kind included", async () => {
        const { healCandidate } = await import("./arch-sources")
        const old = userSite('href="(?<chapterUrl>/series/{slug}/episode-(?<chapterNumber>[0-9]+))"', {
            numberingKind: "unreliable"
        })
        const row: StoredArchProfile = { id: HOST, profile: old, importedAt: 1, origin: "user" }
        const next = healCandidate(
            { kind: "user", profile: old, row },
            { list: { itemPattern: 'href="(?<chapterUrl>/series/{slug}/chapter-(?<chapterNumber>[0-9]+))"' } }
        )
        expect(next?.numberingKind).toBeUndefined()
        expect(next?.list?.itemPattern).toContain("chapter-")
        expect(next?.id).toBe(HOST)
    })
})
