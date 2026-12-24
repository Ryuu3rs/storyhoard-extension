import "fake-indexeddb/auto"
import { sourceRegistry } from "@amr/sources"
import { addressNumberText, type CaptureSignals, type SiteProfile } from "@amr/source-engine"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { HandlerContext } from "../../background/handler-types"
import { db } from "../../core/db/database"
import { skipPauses } from "../../test-support/skip-pauses"

// The pause an update check takes after each title.
skipPauses(1000)

// One site whose chapters differ in form, added now or by 0.35.3, read and checked with the real engine.

const captureTabSignalsMock = vi.fn()
vi.mock("./arch-sources", async importOriginal => ({
    ...(await importOriginal<typeof import("./arch-sources")>()),
    captureTabSignals: (...args: unknown[]) => captureTabSignalsMock(...args)
}))
vi.mock("../updates/chapter-cache", async importOriginal => ({
    ...(await importOriginal<typeof import("../updates/chapter-cache")>()),
    scheduleChapterListRefresh: vi.fn()
}))
vi.mock("../../settings", () => ({
    getSettings: async () => ({ language: "en", autoAdd: true, markReadOnVisit: true })
}))
const notifyNewChaptersMock = vi.fn()
vi.mock("../updates/notifications", () => ({
    notifyNewChapters: (...args: unknown[]) => notifyNewChaptersMock(...args)
}))
vi.mock("./tab-fetch", () => ({ fetchChapterHtmlViaTab: async () => Promise.reject(new Error("no tab")) }))
vi.mock("../on-page/panel-injection", () => ({ injectPanelForTab: vi.fn(async () => true) }))

const storage = new Map<string, unknown>()
const tabs = { get: vi.fn(), query: vi.fn() }
vi.stubGlobal("browser", {
    permissions: {
        getAll: async () => ({ origins: [] }),
        contains: async () => true,
        request: async () => true,
        remove: async () => true
    },
    tabs,
    runtime: { getURL: (p: string) => `chrome-extension://amr-id/${p}` },
    action: { setBadgeBackgroundColor: async () => undefined, setBadgeText: async () => undefined },
    storage: {
        local: {
            get: async (key: string) => (storage.has(key) ? { [key]: storage.get(key) } : {}),
            set: async (items: Record<string, unknown>) => {
                for (const [key, value] of Object.entries(items)) storage.set(key, value)
            },
            remove: async (key: string) => void storage.delete(key)
        }
    }
})

const { addSourceHandlers, deriveSeedListOnVisit } = await import("./add-source-handlers")
const { captureChapter } = await import("../on-page/capture")
const { checkUpdates } = await import("../updates/handlers")
const { beginUserSourcesInit } = await import("../../background/user-sources-ready")
const { resyncStoredArchProfiles, updateModeOf } = await import("./arch-sources")

const HOST = "reader.example"
const TITLE = `${HOST}:manga:demo-title`
const at = (ending: string, series = "demo-title") => `https://${HOST}/manga/${series}/${ending}`
const fromPopup = { sender: { url: "chrome-extension://amr-id/popup.html" } } as unknown as HandlerContext

let published: string[] = []
// Only ever moves forward: the response cache every source has outlives a test.
let now = Date.now()

const signalsOf = (url: string) =>
    ({
        url,
        ogTitle: "Demo Title | Example Reader",
        ogSiteName: "Example Reader",
        links: [],
        images: [],
        largeImages: 5,
        readerContainer: true
    }) as unknown as CaptureSignals

function showing(url: string): void {
    tabs.get.mockResolvedValue({ id: 7, url })
    tabs.query.mockResolvedValue([{ id: 7, url }])
    captureTabSignalsMock.mockResolvedValue(signalsOf(url))
}

async function add(url: string): Promise<void> {
    showing(url)
    const request = { type: "source:add-from-tab" as const, url, tabId: 7 }
    expect(await addSourceHandlers["source:add-from-tab"]!(request, fromPopup)).toMatchObject({ ok: true })
}

// The row 0.35.3 left for a site added from a chapter with this after its number.
const NUMBER_0353 = "[0-9]{1,6}(?:[._-][0-9]{1,6})?"
const VOLUME_0353 = "(?:[vV](?:ol|olume)?[-_.]?[0-9]{1,4}/)?"
async function addedIn0353(rest: string, extra: Partial<SiteProfile> = {}): Promise<SiteProfile> {
    await add(at("chapter-1"))
    const { profile } = (await db.archProfiles.get(HOST))! as { profile: SiteProfile }
    const chapter = (series: string, group: string) =>
        `/manga/${series}/${VOLUME_0353}chapter-(${group}${NUMBER_0353})${rest}/?`
    const old: SiteProfile = {
        ...profile,
        match: { ...profile.match, chapter: `^${chapter("([^/]+)", "")}$` },
        list: {
            itemPattern: `href=["'](?<chapterUrl>(?:(?:https?:)?//[^"'/]+)?${chapter("{slug}", "?<chapterNumber>")})["']`
        },
        ...extra
    }
    await db.archProfiles.put({ id: HOST, profile: old, importedAt: 1, origin: "user" })
    return old
}

async function check(): Promise<void> {
    now += 60 * 60 * 1000
    await checkUpdates()
}

const title = (id = TITLE) => db.manga.get(id)
const numbers = async () =>
    [...new Set((await db.chapters.where("mangaId").equals(TITLE).toArray()).map(row => row.sortKey))].sort(
        (a, b) => a - b
    )
const announced = () => notifyNewChaptersMock.mock.calls.filter(([titles]) => (titles as string[]).length > 0).length

beforeEach(async () => {
    vi.clearAllMocks()
    storage.clear()
    now += 60 * 60 * 1000
    vi.spyOn(Date, "now").mockImplementation(() => now)
    beginUserSourcesInit(async () => undefined)
    sourceRegistry.unregister(HOST)
    await Promise.all([
        db.archProfiles.clear(),
        db.manga.clear(),
        db.chapters.clear(),
        db.progress.clear(),
        db.historyEvents.clear(),
        db.sourceLinks.clear()
    ])
    published = ["chapter-1", "chapter-2", "chapter-2-5", "chapter-3-the-storm", "chapter-4-part-2", "chapter-5"]
    vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
            const rows = published.map(ending => `<a href="${new URL(at(ending)).pathname}">read</a>`).join("")
            const found = new URL(url).pathname === "/manga/demo-title"
            const response = new Response(found ? `<title>Demo Title</title>${rows}` : "gone", {
                status: found ? 200 : 404
            })
            return Object.defineProperty(response, "url", { value: url })
        })
    )
})

afterEach(() => {
    vi.restoreAllMocks()
})

const LISTED = [1, 2, 2.5, 3, 4.2, 5]

describe("a site added from any form of chapter", () => {
    it.each(["chapter-2", "chapter-2-5", "chapter-3-the-storm", "chapter-4-part-2"])(
        "%s: reads on, lists the rest and announces a new titled chapter once",
        async from => {
            await add(at(from))
            await captureChapter(at(from))
            await captureChapter(at("chapter-4-part-2"))
            await captureChapter(at("chapter-3-the-storm", "other-title"))
            expect(await title()).toMatchObject({ lastReadChapterNumber: 4.2 })
            expect(await title(`${HOST}:manga:other-title`)).toMatchObject({ lastReadChapterNumber: 3 })
            await check()
            expect(await numbers()).toEqual(LISTED)
            notifyNewChaptersMock.mockClear()
            published.push("chapter-6-the-calm")
            await check()
            await check()
            expect(await title()).toMatchObject({ latestChapterNumber: 6 })
            expect(announced()).toBe(1)
        }
    )

    it("a later page of the chapter: reads and lists the next ones", async () => {
        published = published.map(ending => `${ending}/1`)
        await add(at("chapter-2/3"))
        expect(updateModeOf(HOST)).toBe("auto")
        await captureChapter(at("chapter-2/3"))
        await captureChapter(at("chapter-3-the-storm/1"))
        expect(await title()).toMatchObject({ lastReadChapterNumber: 3 })
        await check()
        expect(await numbers()).toEqual(LISTED)
    })
})

describe("a site 0.35.3 added", () => {
    it.each(["", "-the-storm", "-part-2"])("from a chapter ending in '%s' reads and lists every form", async rest => {
        const old = await addedIn0353(rest)
        await resyncStoredArchProfiles()
        await captureChapter(at("chapter-3-the-storm"))
        await captureChapter(at("chapter-4-part-2"))
        expect(await title()).toMatchObject({ lastReadChapterNumber: 4.2 })
        await check()
        expect(await numbers()).toEqual(LISTED)
        expect((await db.archProfiles.get(HOST))!.profile).toEqual(old)
    })

    it("does not announce older chapters it now sees for the first time", async () => {
        published = ["chapter-1", "chapter-2", "chapter-5"]
        await addedIn0353("")
        await resyncStoredArchProfiles()
        await captureChapter(at("chapter-5"))
        await check()
        notifyNewChaptersMock.mockClear()
        published.push("chapter-3-the-storm", "chapter-4-part-2")
        await check()
        expect(await numbers()).toEqual([1, 2, 3, 4.2, 5])
        expect(announced()).toBe(0)
        expect(await title()).toMatchObject({ lastReadChapterNumber: 5, latestChapterNumber: 5 })
    })

    it("on a later page gets its list back on a visit to any chapter", async () => {
        await addedIn0353("/3", { listSource: "on-visit" })
        await resyncStoredArchProfiles()
        expect(updateModeOf(HOST)).toBe("on-visit")
        const open = at("chapter-5/1")
        await captureChapter(open)
        expect(await title()).toMatchObject({ lastReadChapterNumber: 5 })
        showing(open)
        await deriveSeedListOnVisit(7, open)
        expect(updateModeOf(HOST)).toBe("auto")
        await resyncStoredArchProfiles()
        await check()
        expect(await numbers()).toEqual(LISTED)
        await captureChapter(at("chapter-1/3"))
        expect(await title()).toMatchObject({ lastReadChapterNumber: 5 })
    })

    it("still reads every form after a visit repaired its list", async () => {
        await addedIn0353("-the-storm")
        await resyncStoredArchProfiles()
        storage.set("profileHealth", {
            [HOST]: { state: "degraded", badRuns: 2, lastRunAt: now - 1, degradedSince: now - 1 }
        })
        const open = at("chapter-3-the-storm")
        showing(open)
        await deriveSeedListOnVisit(7, open)
        expect((await db.archProfiles.get(HOST))!.previousProfile).toBeDefined()
        await captureChapter(at("chapter-5"))
        expect(await title()).toMatchObject({ lastReadChapterNumber: 5 })
    })

    // "vf" is the site's own ending when it follows more than one chapter, and then says that 12-5 is a half chapter.
    describe("from a chapter ending in words that could be the site's", () => {
        const HALF = "/manga/demo-title/chapter-12-5-vf"
        const stored = (ending: string) =>
            db.chapters.put({
                id: `${HOST}:chapter:demo-title:${ending}`,
                mangaId: TITLE,
                sourceId: HOST,
                title: ending,
                url: at(ending),
                sortKey: Number(/\d+/.exec(ending)![0])
            })
        const reads = (ending: string) => sourceRegistry.get(HOST)!.match(new URL(at(ending))) === "chapter"

        it("keeps the ending after two chapters with it", async () => {
            const { match } = await addedIn0353("-vf")
            await stored("chapter-11-vf")
            await stored("chapter-12-vf")
            await resyncStoredArchProfiles()
            expect([reads("chapter-13-vf"), reads("chapter-13-the-storm")]).toEqual([true, false])
            expect(sourceRegistry.get(HOST)!.chapterNumberOf!(new URL(at("chapter-12-5-vf")))).toBe(
                Number(addressNumberText(match.chapter!, HALF))
            )
        })

        it("takes it for a title after one", async () => {
            await addedIn0353("-vf")
            await stored("chapter-12-vf")
            await stored("chapter-11-the-storm")
            await resyncStoredArchProfiles()
            expect([reads("chapter-13-vf"), reads("chapter-13-the-storm")]).toEqual([true, true])
        })

        it("does not keep a part for one", async () => {
            await addedIn0353("-part-2")
            await stored("chapter-11-part-2")
            await stored("chapter-12-part-2")
            await resyncStoredArchProfiles()
            expect(reads("chapter-13")).toBe(true)
        })
    })
})
