import "fake-indexeddb/auto"
import { sourceRegistry } from "@amr/sources"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import { db, type LibraryManga } from "../../core/db/database"
import { _resetProtectedStoreForTests } from "../../core/protected-store"
import { storageReturnsCopies } from "../../test-support/fake-storage"

vi.mock("../sources/seed-profiles", async importOriginal => ({
    ...(await importOriginal<typeof import("../sources/seed-profiles")>()),
    loadSeedProfiles: () => new Map(),
    isCommittedSeedProfile: () => false,
    seedIsBundled: () => false
}))
vi.mock("../updates/chapter-cache", async importOriginal => ({
    ...(await importOriginal<typeof import("../updates/chapter-cache")>()),
    scheduleChapterListRefresh: vi.fn()
}))
vi.mock("../../settings", () => ({
    getSettings: async () => ({ language: "en", autoAdd: true, markReadOnVisit: true })
}))
vi.mock("../updates/notifications", () => ({ notifyNewChapters: vi.fn() }))
vi.mock("../sources/tab-fetch", async importOriginal => ({
    ...(await importOriginal<typeof import("../sources/tab-fetch")>()),
    fetchChapterHtmlViaTab: vi.fn(async () => Promise.reject(new Error("no tab")))
}))
vi.mock("./panel-injection", () => ({ injectPanelForTab: vi.fn(async () => true) }))

storageReturnsCopies()
const yes = async () => true
vi.stubGlobal("browser", {
    permissions: { contains: yes, request: yes, remove: yes, getAll: async () => ({ origins: [] }) },
    tabs: { get: vi.fn(), query: async () => [] },
    scripting: { executeScript: async () => [] },
    storage: fakeBrowser.storage,
    runtime: { getURL: (p: string) => `chrome-extension://amr-id/${p}`, getManifest: () => ({ host_permissions: [] }) },
    action: { setBadgeBackgroundColor: async () => undefined, setBadgeText: async () => undefined },
    alarms: { create: vi.fn(), clear: vi.fn() }
})
vi.stubGlobal("fetch", async () => Promise.reject(new Error("offline")))

const { librarySiteProfile, saveLibrarySiteProfile } = await import("../sources/library-site")
const { resyncStoredArchProfiles } = await import("../sources/arch-sources")
const { trackExternalChapter } = await import("../../core/repositories/chapters")
const { beginUserSourcesInit } = await import("../../background/user-sources-ready")
const { readerHandlers } = await import("./handlers")
const { captureChapter } = await import("./capture")
const { unreadChapterCount } = await import("../library/reading-status")

const HOST = "reader.example"
const SITE = "seed-demo"
const DETECTED = `detected:${HOST}`
const DETECTED_TITLE = `${DETECTED}:manga:demo-title`
const at = (tail: string) => `https://${HOST}/manga/demo-title${tail}`
const DATED = at("/chapter-6-2024-01-06")
const TITLED = at("/chapter-14-2-years-later")

beforeEach(async () => {
    fakeBrowser.reset()
    await _resetProtectedStoreForTests()
    beginUserSourcesInit(async () => undefined)
    for (const table of db.tables) await table.clear()
    await resyncStoredArchProfiles()
    sourceRegistry.unregister(SITE)
})

// A chapter as 0.35.3 stored it: its row, a finished read, and the two history dates.
async function readBefore(
    mangaId: string,
    number: number,
    url: string,
    { id = `${mangaId}:ext:ch-${number}`, ...extra }: Partial<LibraryManga> & { id?: string } = {}
): Promise<string> {
    const sourceId = mangaId === DETECTED_TITLE ? DETECTED : SITE
    await db.manga.put({
        id: mangaId,
        title: "Demo Title",
        normalizedTitle: "demo title",
        authors: [],
        status: "unknown",
        addedAt: 1,
        updatedAt: 5,
        sourceId,
        sourceMangaId: "demo-title",
        sourceUrl: url,
        mangaUrl: at(""),
        lastReadChapterId: id,
        lastReadChapterNumber: number,
        lastReadChapterUrl: url,
        lastReadAt: 5,
        ...extra
    })
    await db.chapters.put({ id, mangaId, sourceId, title: `Chapter ${number}`, url, sortKey: number })
    await db.progress.put({ mangaId, chapterId: id, pageIndex: 0, pageCount: 1, completed: true, updatedAt: 5 })
    await db.historyEvents.bulkAdd([
        { mangaId, chapterId: id, type: "started", occurredAt: 4 },
        { mangaId, chapterId: id, type: "completed", occurredAt: 5 }
    ])
    return id
}

const visitDetected = (url: string) =>
    (readerHandlers as unknown as Record<string, (request: unknown, ctx: unknown) => Promise<unknown>>)[
        "work:track-detected"
    ]!({ type: "work:track-detected", url }, { sender: { url, tab: { id: 7, url } } })

const visitAs = (number: number | undefined, url: string) =>
    trackExternalChapter({
        url,
        sourceId: DETECTED,
        createIfMissing: false,
        mangaInfo: { sourceMangaId: "demo-title", mangaUrl: at("") },
        ...(number !== undefined ? { number } : {})
    })

async function stored() {
    const [rows, progress, history, titles] = await Promise.all([
        db.chapters.toArray(),
        db.progress.toArray(),
        db.historyEvents.toArray(),
        db.manga.toArray()
    ])
    return {
        numbers: rows.map(row => row.sortKey).sort((a, b) => a - b),
        rows,
        progress,
        history: history.map(({ chapterId, type, occurredAt }) => ({ chapterId, type, occurredAt })),
        title: titles[0]!,
        titles: titles.length
    }
}

async function expectMovedOnto(chapterId: string, number: number) {
    const now = await stored()
    expect(now.numbers).toEqual([number])
    expect(now.rows[0]!.id).toBe(chapterId)
    expect(now.progress).toMatchObject([{ chapterId, completed: true }])
    expect(now.history).toEqual([
        { chapterId, type: "started", occurredAt: 4 },
        { chapterId, type: "completed", occurredAt: 5 }
    ])
    expect(now.titles).toBe(1)
    expect(now.title.lastReadChapterId).toBe(chapterId)
    return now
}

describe("a chapter an older release filed under a number it misread, opened again", () => {
    it("moves a dated address onto its chapter on a detected site, once", async () => {
        await readBefore(DETECTED_TITLE, 6.2024, DATED)
        for (let i = 0; i < 2; i++) {
            await visitDetected(DATED)
            const { title } = await expectMovedOnto(`${DETECTED_TITLE}:ext:ch-6`, 6)
            expect(title.lastReadChapterNumber).toBe(6.2024)
        }
        await visitDetected(at("/chapter-7-2024-01-13"))
        expect((await stored()).title.lastReadChapterNumber).toBe(7)
    })

    it.each([
        [14.2, 14, "/chapter-14-2-years-later"],
        [12.5, 12, "/chapter-12-5-the-title"],
        [12.105, 12, "/chapter-12-105"],
        [12.2024, 12, "/chapter-12-2024-01-05"]
    ])("moves the row filed as %d onto chapter %d (%s), once", async (wrong, right, path) => {
        await readBefore(DETECTED_TITLE, wrong, at(path))
        for (let i = 0; i < 2; i++) {
            await visitAs(right, at(path))
            const { title } = await expectMovedOnto(`${DETECTED_TITLE}:ext:ch-${right}`, right)
            expect(title.lastReadChapterNumber).toBe(wrong)
        }
        await visitAs(right + 1, at(`/chapter-${right + 1}`))
        expect((await stored()).title.lastReadChapterNumber).toBe(right + 1)
    })

    it.each([
        ["the site's own title", `${SITE}:manga:demo-title`],
        ["a title kept under another id", "f1"]
    ])("moves it when the site records the chapter itself, on %s", async (_name, mangaId) => {
        await readBefore(mangaId, 6.2024, DATED)
        await saveLibrarySiteProfile((await librarySiteProfile(SITE))!)
        await resyncStoredArchProfiles()

        for (let i = 0; i < 2; i++) {
            expect(await captureChapter(DATED)).toMatchObject({ added: true })
            const [row] = await db.chapters.toArray()
            await expectMovedOnto(row!.id, 6)
        }
    })

    it("moves it onto the row the site's list already has", async () => {
        await readBefore(DETECTED_TITLE, 6.2024, DATED)
        const listed = `${DETECTED}:chapter:demo-title:6`
        await db.chapters.put({
            id: listed,
            mangaId: DETECTED_TITLE,
            sourceId: DETECTED,
            title: "Ch.6",
            url: DATED,
            sortKey: 6
        })
        await visitDetected(DATED)
        await expectMovedOnto(listed, 6)
    })

    it("moves a row that came from a list, under the address written another way", async () => {
        await readBefore(DETECTED_TITLE, 6.2024, `${DATED}/?utm_source=x`, {
            id: `${DETECTED}:chapter:demo-title:6.2024`
        })
        await visitDetected(DATED)
        await expectMovedOnto(`${DETECTED_TITLE}:ext:ch-6`, 6)
    })

    it("keeps a read number the reader set by hand", async () => {
        await readBefore(DETECTED_TITLE, 6.2024, DATED, { lastReadChapterNumber: 40 })
        await visitDetected(DATED)
        const { title } = await expectMovedOnto(`${DETECTED_TITLE}:ext:ch-6`, 6)
        expect(title.lastReadChapterNumber).toBe(40)
        expect(title.progressResetAt).toBeUndefined()
    })

    // The title's latest chapter as the misread row left it, with chapter 13 the last one read.
    async function misreadLatest(chapters: readonly [number, string][] = []): Promise<void> {
        const id = await readBefore(DETECTED_TITLE, 14.2, TITLED, { lastReadChapterNumber: 13 })
        await db.manga.update(DETECTED_TITLE, { latestChapterId: id, latestChapterNumber: 14.2 })
        await db.chapters.bulkPut(
            chapters.map(([number, path]) => ({
                id: `${DETECTED}:chapter:demo-title:${number}`,
                mangaId: DETECTED_TITLE,
                sourceId: DETECTED,
                title: `Ch.${number}`,
                url: at(path),
                sortKey: number
            }))
        )
    }

    it("lowers the latest chapter with the row, so the title shows nothing new", async () => {
        await misreadLatest([[13, "/chapter-13"]])
        expect(unreadChapterCount((await stored()).title)).toBe(1)
        for (let i = 0; i < 2; i++) {
            await visitAs(14, TITLED)
            const { title } = await stored()
            expect(title).toMatchObject({
                latestChapterId: `${DETECTED_TITLE}:ext:ch-14`,
                latestChapterNumber: 14,
                lastReadChapterNumber: 14
            })
            expect(title.latestResetAt).toBeGreaterThan(0)
            expect(unreadChapterCount(title)).toBe(0)
        }
        const [first, second] = [(await stored()).title.latestResetAt, await visitAs(14, TITLED)]
        expect(second.tracked && (await stored()).title.latestResetAt).toBe(first)
    })

    it("lowers it to the highest chapter left", async () => {
        await misreadLatest([[14.1, "/chapter-14-1"]])
        await visitAs(14, TITLED)
        expect((await stored()).title).toMatchObject({
            latestChapterId: `${DETECTED}:chapter:demo-title:14.1`,
            latestChapterNumber: 14.1
        })
    })

    it("lowers it when the site records the chapter itself", async () => {
        const mangaId = `${SITE}:manga:demo-title`
        await readBefore(mangaId, 6.2024, DATED, { latestChapterNumber: 6.2024 })
        await saveLibrarySiteProfile((await librarySiteProfile(SITE))!)
        await resyncStoredArchProfiles()
        await captureChapter(DATED)
        expect((await stored()).title.latestChapterNumber).toBe(6)
    })

    it.each([
        ["another chapter has that number", 14.2, [[14.2, "/chapter-14-2"]]],
        ["a later chapter is known", 15, [[15, "/chapter-15"]]],
        ["it did not come from the row", 14.5, []],
        ["a later chapter is listed", 14.2, [[15, "/chapter-15"]]]
    ] as const)("leaves the latest number alone when %s", async (_why, latest, chapters) => {
        await misreadLatest(chapters as unknown as [number, string][])
        await db.manga.update(DETECTED_TITLE, { latestChapterNumber: latest })
        await visitAs(14, TITLED)
        const { title } = await stored()
        expect(title.latestChapterNumber).toBe(latest)
        expect(title.latestResetAt).toBeUndefined()
    })
})

describe("a chapter that only looks like a misread one", () => {
    it.each([
        ["another chapter with the same date", 7.2024, at("/chapter-7-2024-01-06"), 6, DATED],
        ["the same number dated another day", 6.2024, at("/chapter-6-2024-01-07"), 6, DATED],
        ["the same number under another title", 14.2, at("/chapter-14-2-days-later"), 14, TITLED],
        ["the address on another site", 6.2024, DATED.replace(HOST, "other.example"), 6, DATED],
        ["a second page of the chapter", 14.2, `${TITLED}/2`, 14, TITLED],
        ["a real decimal", 12.5, at("/chapter-12-5"), 12, at("/chapter-12")],
        ["a number the page gave the address", 6.5, DATED, 6, DATED],
        ["a number the page gave a decimal address", 12.5, at("/chapter-12-5"), 12, at("/chapter-12-5")]
    ])("leaves %s alone", async (_name, oldNumber, oldUrl, number, url) => {
        const oldId = await readBefore(DETECTED_TITLE, oldNumber, oldUrl)
        await visitAs(number, url)
        const now = await stored()
        expect(now.numbers).toEqual([number, oldNumber].sort((a, b) => a - b))
        expect(now.progress.find(row => row.chapterId === oldId)).toMatchObject({ completed: true, updatedAt: 5 })
        expect(now.history.filter(event => event.chapterId === oldId)).toHaveLength(2)
    })

    it("leaves the row of another title alone", async () => {
        await readBefore(DETECTED_TITLE, 5, at("/chapter-5"))
        await db.chapters.put({
            id: "other:ext:ch-6.2024",
            mangaId: "other",
            sourceId: DETECTED,
            title: "Chapter 6.2024",
            url: DATED,
            sortKey: 6.2024
        })
        await visitDetected(DATED)
        expect(await db.chapters.get("other:ext:ch-6.2024")).toBeDefined()
    })

    it("does not move a titled address on the word of the path alone", async () => {
        await readBefore(DETECTED_TITLE, 14.2, TITLED)
        await visitAs(undefined, TITLED)
        expect((await stored()).numbers).toEqual([14, 14.2])
    })
})
