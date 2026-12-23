import "fake-indexeddb/auto"
import { sourceRegistry } from "@amr/sources"
import { parseProfile, type CaptureSignals, type SiteProfile } from "@amr/source-engine"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { db, type StoredArchProfile } from "../../core/db/database"
import { putArchProfile } from "../../core/repositories/sources"

// Tab A works out a site's chapter list (a live check that takes a while) while tab B opens a chapter of another
// title of the site under a second address shape, which the site learns.

const SEED_ID = "seed-reader"
const HOST = "seed-reader.example"
const CHAPTER_URL = `https://${HOST}/series/demo-title/chapter-2`
const TITLE_PATH = "/series/demo-title"
const MANGA_ID = `${SEED_ID}:manga:demo-title`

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

const captureTabSignalsMock = vi.fn()
vi.mock("./arch-sources", async importOriginal => ({
    ...(await importOriginal<typeof import("./arch-sources")>()),
    captureTabSignals: (...args: unknown[]) => captureTabSignalsMock(...args)
}))
vi.mock("./seed-profiles", async importOriginal => ({
    ...(await importOriginal<typeof import("./seed-profiles")>()),
    loadSeedProfiles: () => new Map(),
    isCommittedSeedProfile: () => true,
    seedIsBundled: () => false
}))
vi.mock("../../settings", () => ({
    getSettings: async () => ({ language: "en", autoAdd: true, markReadOnVisit: true })
}))
const notifyNewChaptersMock = vi.fn()
vi.mock("../updates/notifications", () => ({
    notifyNewChapters: (...args: unknown[]) => notifyNewChaptersMock(...args)
}))
const fetchChapterHtmlViaTabMock = vi.fn()
vi.mock("./tab-fetch", () => ({
    isInternalTab: () => false,
    isInternalUrl: () => false,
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

const { findSource } = await import("./sources")
const { addSourceFromTab, deriveSeedListOnVisit, turnOnSiteFromTab } = await import("./add-source-handlers")
const { handleTabUpdated } = await import("../on-page/tab-updated")
const { backgroundWorkSettled } = await import("../on-page/capture")
const { beginUserSourcesInit } = await import("../../background/user-sources-ready")
const {
    isTrackingOnlySource,
    learnSiteChapterAddress,
    listReadFailures,
    resyncStoredArchProfiles,
    saveDerivedSeedList
} = await import("./arch-sources")

const readerSignals: CaptureSignals = {
    url: CHAPTER_URL,
    links: [],
    images: [],
    largeImages: 5,
    readerContainer: true
}

function seriesPage(latest: number, extra = ""): string {
    const rows = Array.from({ length: latest }, (_, index) => {
        const n = latest - index
        return `<li><a href="${TITLE_PATH}/chapter-${n}">Chapter ${n}</a></li>`
    }).join("")
    return `<html><head><title>Demo Title</title></head><body><ul>${rows}</ul>${extra}</body></html>`
}

let titlePage: string | undefined
// Only ever moves forward: the response cache every source has outlives a test.
let now = Date.now()
let fetched: string[] = []
let onFetch: (() => Promise<void>) | undefined

// The row as the fix-it page writes it in a store build: no bundled seed vouches for it, and the chapter address
// it was turned on with is stored as learned.
async function installSeed(): Promise<void> {
    const profile = seedProfile()
    await putArchProfile(SEED_ID, profile, "seed", [profile.match.chapter!])
    await resyncStoredArchProfiles()
    expect(isTrackingOnlySource(SEED_ID)).toBe(true)
}

// A title the bundled adapter used to list, with a visit recorded on it.
async function installTitle(): Promise<void> {
    await db.manga.put({
        id: MANGA_ID,
        title: "Demo Title",
        normalizedTitle: "demo title",
        authors: [],
        status: "ongoing",
        addedAt: 1,
        updatedAt: 1,
        sourceId: SEED_ID,
        sourceUrl: CHAPTER_URL,
        mangaUrl: `https://${HOST}${TITLE_PATH}`,
        sourceMangaId: "demo-title",
        latestChapterNumber: 2,
        latestChapterId: `${MANGA_ID}:ext:ch-2`,
        lastReadChapterNumber: 2,
        lastReadChapterId: `${MANGA_ID}:ext:ch-2`
    })
    await db.sourceLinks.put({
        mangaId: MANGA_ID,
        sourceId: SEED_ID,
        url: `https://${HOST}${TITLE_PATH}`,
        sourceMangaId: "demo-title",
        title: "Demo Title",
        addedAt: 1,
        updatedAt: 1
    })
    await db.chapters.put({
        id: `${MANGA_ID}:ext:ch-2`,
        mangaId: MANGA_ID,
        sourceId: SEED_ID,
        title: "Chapter 2",
        url: CHAPTER_URL,
        sortKey: 2
    })
    await db.progress.put({
        mangaId: MANGA_ID,
        chapterId: `${MANGA_ID}:ext:ch-2`,
        pageIndex: 7,
        pageCount: 20,
        completed: true,
        updatedAt: 5
    })
}

beforeEach(async () => {
    vi.clearAllMocks()
    storage.clear()
    now += 60 * 60 * 1000
    vi.spyOn(Date, "now").mockImplementation(() => now)
    beginUserSourcesInit(async () => undefined)
    sourceRegistry.unregister(SEED_ID)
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
    onFetch = undefined
    vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
            fetched.push(url)
            await onFetch?.()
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

const OTHER_CHAPTER = `https://${HOST}/read/other-title/chapter-7`

async function installOtherTitle(): Promise<void> {
    await db.manga.put({
        id: `${SEED_ID}:manga:other-title`,
        title: "Other Title",
        normalizedTitle: "other title",
        authors: [],
        status: "ongoing",
        addedAt: 1,
        updatedAt: 1,
        sourceId: SEED_ID,
        sourceUrl: `https://${HOST}/series/other-title`,
        mangaUrl: `https://${HOST}/series/other-title`,
        sourceMangaId: "other-title"
    })
}

const SEED_ROW = () => db.archProfiles.get(SEED_ID)

// Tab A works the list out and `during` happens while the live check waits for the site's answer.
async function whileTheListIsWorkedOut(during: () => Promise<unknown>): Promise<void> {
    let release!: () => void
    const gate = new Promise<void>(resolve => (release = resolve))
    onFetch = () => gate
    const deriving = deriveSeedListOnVisit(7, CHAPTER_URL)
    await vi.waitFor(() => expect(fetched.length).toBeGreaterThan(0))
    await during()
    release()
    await deriving
    onFetch = undefined
}

const learnOther = async () => expect(await learnSiteChapterAddress(new URL(OTHER_CHAPTER))).toBe(true)

function expectBothChaptersRead(): void {
    for (const url of [CHAPTER_URL, OTHER_CHAPTER]) {
        expect(findSource(new URL(url))?.match(new URL(url)), url).toBe("chapter")
    }
}

beforeEach(async () => {
    await installSeed()
    await installTitle()
    await installOtherTitle()
})

describe("a site learns a second chapter address around its chapter list being worked out", () => {
    it.each([
        ["none learned", () => deriveSeedListOnVisit(7, CHAPTER_URL)],
        ["learned before", async () => (await learnOther(), await deriveSeedListOnVisit(7, CHAPTER_URL))],
        ["learned meanwhile", () => whileTheListIsWorkedOut(learnOther)],
        [
            "learned after",
            async () => (
                await deriveSeedListOnVisit(7, CHAPTER_URL),
                await learnSiteChapterAddress(new URL(OTHER_CHAPTER))
            )
        ]
    ])("keeps the list with a second address: %s", async (_when, run) => {
        await run()
        expect(isTrackingOnlySource(SEED_ID)).toBe(false)
        expect((await SEED_ROW())?.derivedList).toBeDefined()
        expect((await listReadFailures())[SEED_ID]).toBeUndefined()
    })

    it("keeps the list and both addresses through a restart", async () => {
        await whileTheListIsWorkedOut(learnOther)
        expectBothChaptersRead()
        sourceRegistry.unregister(SEED_ID)
        await resyncStoredArchProfiles()
        expect(isTrackingOnlySource(SEED_ID)).toBe(false)
        expectBothChaptersRead()
    })
})

it("keeps the list and records the chapter when a second open tab teaches the site while it is worked out", async () => {
    permissions.contains.mockResolvedValue(false)
    await resyncStoredArchProfiles()
    await handleTabUpdated(8, { url: OTHER_CHAPTER, status: "loading" }, { url: OTHER_CHAPTER })
    tabs.query.mockResolvedValue([
        { id: 7, url: CHAPTER_URL, status: "complete" },
        { id: 8, url: OTHER_CHAPTER, status: "loading" }
    ])
    permissions.contains.mockResolvedValue(true)
    expect(await turnOnSiteFromTab({ url: CHAPTER_URL, tabId: 7 })).toMatchObject({ ok: true })

    await whileTheListIsWorkedOut(() => handleTabUpdated(8, { status: "complete" }, { url: OTHER_CHAPTER }))
    for (let i = 0; i < 10; i++) {
        await new Promise(resolve => setTimeout(resolve, 0))
        await backgroundWorkSettled()
    }
    const recorded = await db.chapters.where("url").equals(OTHER_CHAPTER).toArray()
    expect(recorded.map(chapter => chapter.mangaId)).toEqual([`${SEED_ID}:manga:other-title`])
    expect(isTrackingOnlySource(SEED_ID)).toBe(false)
    expectBothChaptersRead()
})

describe("a site changed in another way while its chapter list is being worked out", () => {
    const edited = () => ({ ...seedProfile(), name: "Edited Reader" })
    const otherList = { list: { itemPattern: "other {slug}" } }

    it.each<[string, () => Promise<unknown>, () => Promise<void>]>([
        ["removed", () => db.archProfiles.delete(SEED_ID), async () => expect(await SEED_ROW()).toBeUndefined()],
        [
            "edited",
            () => db.archProfiles.update(SEED_ID, { profile: edited() }),
            async () => expect((await SEED_ROW())?.profile).toEqual(edited())
        ],
        [
            "removed and added again as it was",
            async () => {
                await db.archProfiles.delete(SEED_ID)
                now += 1000
                await putArchProfile(SEED_ID, seedProfile(), "seed", [seedProfile().match.chapter!])
            },
            async () => expect((await SEED_ROW())?.importedAt).toBe(now)
        ],
        [
            "added again by the user",
            () => putArchProfile(SEED_ID, seedProfile(), "user"),
            async () => expect((await SEED_ROW())?.origin).toBe("user")
        ],
        [
            "given another list",
            () => db.archProfiles.update(SEED_ID, { derivedList: otherList }),
            async () => expect((await SEED_ROW())?.derivedList).toEqual(otherList)
        ]
    ])("leaves a site that was %s as it is, and says nothing about its list", async (what, change, unchanged) => {
        await whileTheListIsWorkedOut(change)
        await unchanged()
        expect((await SEED_ROW())?.derivedList).toEqual(what === "given another list" ? otherList : undefined)
        expect(await listReadFailures()).toEqual({})
    })

    it("works the list out at the next visit, not a day later", async () => {
        await whileTheListIsWorkedOut(() => db.archProfiles.update(SEED_ID, { profile: edited() }))
        await resyncStoredArchProfiles()
        now += 60 * 60 * 1000
        await deriveSeedListOnVisit(7, CHAPTER_URL)
        expect((await SEED_ROW())?.derivedList).toBeDefined()
        expect(isTrackingOnlySource(SEED_ID)).toBe(false)
    })

    it("tells a list the site cannot take from a site that changed", async () => {
        const before = (await SEED_ROW())!
        const unscoped = { list: { itemPattern: "every title" } } as never
        expect(await saveDerivedSeedList(before, unscoped)).toBe("refused")
        expect(await SEED_ROW()).toEqual(before)
        await db.archProfiles.update(SEED_ID, { profile: edited() })
        expect(await saveDerivedSeedList(before, unscoped)).toBe("changed")
    })

    it("still waits a day after a list that could not be worked out", async () => {
        titlePage = undefined
        await deriveSeedListOnVisit(7, CHAPTER_URL)
        expect((await listReadFailures())[SEED_ID]?.message).toBeDefined()
        titlePage = seriesPage(5)
        now += 60 * 60 * 1000
        await deriveSeedListOnVisit(7, CHAPTER_URL)
        expect(isTrackingOnlySource(SEED_ID)).toBe(true)
    })
})

describe("a site whose list two checks work out at once", () => {
    const access = `https://www.${HOST}/*`
    const add = () => addSourceFromTab({ url: CHAPTER_URL, tabId: 7, grantedOrigins: [access] })
    const visit = () => deriveSeedListOnVisit(7, CHAPTER_URL)

    it.each([
        ["the visit's own check first", visit, add, "seed" as const],
        ["the popup's Add first", add, visit, "seed" as const],
        ["the visit's first, on a row that does not say who wrote it", visit, add, undefined]
    ])("is upgraded for the popup: %s", async (_order, first, second, origin) => {
        const { origin: _origin, ...row } = (await SEED_ROW())!
        await db.archProfiles.put({ ...row, ...(origin ? { origin } : {}) })
        tabs.query.mockResolvedValue([{ id: 7, url: CHAPTER_URL }])
        let release!: () => void
        const gate = new Promise<void>(resolve => (release = resolve))
        onFetch = () => gate
        const one = first()
        await vi.waitFor(() => expect(fetched.length).toBeGreaterThan(0))
        const two = second()
        await new Promise(resolve => setTimeout(resolve, 30))
        release()
        const answers = await Promise.all([one, two])
        expect(answers.find(answer => answer !== undefined)).toMatchObject({ ok: true, upgraded: true })
        expect((await SEED_ROW())?.derivedList).toBeDefined()
        expect(isTrackingOnlySource(SEED_ID)).toBe(false)
        expect(await listReadFailures()).toEqual({})
    })
})

describe("a list landing at the same moment as another write", () => {
    const list = {
        list: { itemPattern: `href="(?<chapterUrl>/series/{slug}/chapter-(?<chapterNumber>\\d+))"` }
    } as Parameters<typeof saveDerivedSeedList>[1]

    // Starts `one`, then `two` after a different number of turns each time, so every interleaving is met.
    async function interleaved(
        one: (row: StoredArchProfile) => Promise<unknown>,
        two: (row: StoredArchProfile) => Promise<unknown>,
        turns: number
    ) {
        sourceRegistry.unregister(SEED_ID)
        await db.archProfiles.clear()
        await installSeed()
        const row = (await SEED_ROW())!
        const first = one(row)
        for (let turn = 0; turn < turns; turn++) {
            await (turn % 7 === 6 ? new Promise(resolve => setTimeout(resolve, 0)) : Promise.resolve())
        }
        return await Promise.all([first, two(row)])
    }

    it("keeps the list and both addresses beside a chapter address being learned", async () => {
        for (let turns = 0; turns < 40; turns++) {
            const [, saved] = await interleaved(learnOther, before => saveDerivedSeedList(before, list), turns)
            expect(saved, `${turns} turns`).toBe("saved")
            expect(isTrackingOnlySource(SEED_ID), `${turns} turns`).toBe(false)
            expectBothChaptersRead()
        }
    })

    it("leaves the site as the row says beside a restore", async () => {
        const restore = async () => {
            await db.archProfiles.put({ id: SEED_ID, profile: seedProfile(), importedAt: 9, origin: "seed" })
            await resyncStoredArchProfiles()
        }
        for (let turns = 0; turns < 30; turns++) {
            await interleaved(before => saveDerivedSeedList(before, list), restore, turns)
            expect(isTrackingOnlySource(SEED_ID), `${turns} turns`).toBe((await SEED_ROW())?.derivedList === undefined)
        }
    })
})
