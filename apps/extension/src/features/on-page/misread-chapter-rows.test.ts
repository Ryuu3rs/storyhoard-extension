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

// What happens in the moment between a visit's two writes.
let onceVisitSaved: (() => Promise<void>) | undefined
vi.mock("../../core/repositories/chapters", async importOriginal => {
    const original = await importOriginal<typeof import("../../core/repositories/chapters")>()
    const saveResolvedChapter: typeof original.saveResolvedChapter = async input => {
        const saved = await original.saveResolvedChapter(input)
        const act = onceVisitSaved
        onceVisitSaved = undefined
        await act?.()
        return saved
    }
    return { ...original, saveResolvedChapter }
})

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
const { putChapters, saveResolvedChapter, trackExternalChapter } = await import("../../core/repositories/chapters")
const { applyUpdateCheckResult } = await import("../../core/repositories/library")
const { recordObservedChapters } = await import("./observed-chapter-list")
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
    const title = `${id.includes(":ext:") ? "Chapter " : "Ch."}${number}`
    await db.chapters.put({ id, mangaId, sourceId, title, url, sortKey: number })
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
        [12.2, 12, "/chapter-12-2-the-title"],
        [45.1, 45, "/chapter-45-1-v-1"],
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

    describe.each([
        ["a page in its hash", `${DATED}#page-2`],
        ["the old scheme", DATED.replace("https:", "http:")],
        ["a parameter that says how it is shown", `${DATED}?quality=low`]
    ])("stored with %s", (_, address) => {
        const listed = {
            id: `${DETECTED}:chapter:demo-title:6`,
            mangaId: DETECTED_TITLE,
            sourceId: DETECTED,
            title: "Ch.6",
            url: DATED,
            sortKey: 6
        }
        const WAYS: Record<string, () => Promise<unknown>> = {
            visited: () => visitAs(6, DATED),
            listed: () => recordObservedChapters({ mangaId: DETECTED_TITLE, chapters: [listed] })
        }
        it.each(Object.keys(WAYS))("moves it when the chapter is %s", async how => {
            await readBefore(DETECTED_TITLE, 6.2024, address, { latestChapterNumber: 6.2024 })
            await db.chapters.put({
                ...listed,
                id: `${DETECTED}:chapter:demo-title:13`,
                url: at("/chapter-13"),
                sortKey: 13
            })
            await WAYS[how]!()
            const { rows, history, title } = await stored()
            const [row] = rows.filter(row => row.url !== at("/chapter-13"))
            expect(rows).toHaveLength(2)
            expect(row).toMatchObject({ url: DATED, sortKey: 6 })
            expect(history.map(event => event.chapterId)).toEqual([row!.id, row!.id])
            expect(unreadChapterCount(title)).toBe(0)
        })
    })

    it("is not kept as a half because the site the title was on before has the whole chapter", async () => {
        await readBefore(DETECTED_TITLE, 14.2, TITLED)
        const other = { id: "other:chapter:demo-title:14", sourceId: "other", title: "Ch.14", sortKey: 14 }
        await db.chapters.put({
            ...other,
            mangaId: DETECTED_TITLE,
            url: "https://second.example/manga/demo/chapter-14"
        })
        await visitAs(14, TITLED)
        // The row of the other site stays what it is: a chapter of that site.
        const { rows } = await stored()
        expect(rows.map(row => [row.sourceId, row.sortKey]).sort()).toEqual([
            [DETECTED, 14],
            ["other", 14]
        ])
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

    it("reads up to the latest it was, so the title shows nothing new", async () => {
        await misreadLatest([[13, "/chapter-13"]])
        expect(unreadChapterCount((await stored()).title)).toBe(1)
        for (let i = 0; i < 2; i++) {
            await visitAs(14, TITLED)
            const { title } = await stored()
            expect(title).toMatchObject({
                latestChapterId: `${DETECTED_TITLE}:ext:ch-14`,
                latestChapterNumber: 14,
                lastReadChapterNumber: 14.2
            })
            expect(title.latestResetAt).toBeUndefined()
            expect(unreadChapterCount(title)).toBe(0)
        }
        await visitAs(15, at("/chapter-15"))
        expect((await stored()).title).toMatchObject({ latestChapterNumber: 15, lastReadChapterNumber: 15 })
    })

    it.each(["sid=a", "token=9f", "t=176600000", "from=home", "_=176600000"])(
        "shows nothing new when every visit has another %s",
        async parameter => {
            await misreadLatest([[13, "/chapter-13"]])
            for (const shown of [`?${parameter}1`, "", `?${parameter}2`, ""]) {
                await visitAs(14, `${TITLED}${shown}`)
                expect(unreadChapterCount((await stored()).title)).toBe(0)
            }
            expect((await stored()).numbers).toEqual([13, 14])
        }
    )

    it("shows nothing new when it is first opened at the page with its own number", async () => {
        await misreadLatest([[13, "/chapter-13"]])
        for (const shown of ["?page=14", "?page=15", ""]) {
            await visitAs(14, `${TITLED}${shown}`)
            expect(unreadChapterCount((await stored()).title)).toBe(0)
        }
        expect((await stored()).numbers).toEqual([13, 14])
    })

    it("does not read past another chapter that is still unread", async () => {
        await misreadLatest([[14.1, "/chapter-14-1"]])
        await visitAs(14, TITLED)
        const { title } = await stored()
        expect([title.lastReadChapterNumber, unreadChapterCount(title)]).toEqual([14, 1])
        await visitAs(14.1, at("/chapter-14-1"))
        await visitAs(14, TITLED)
        expect(unreadChapterCount((await stored()).title)).toBe(0)
    })

    it("does so with no row for it, when the number came from another device", async () => {
        await readBefore(DETECTED_TITLE, 13, at("/chapter-13"), { latestChapterNumber: 14.2 })
        await visitDetected(TITLED)
        expect(unreadChapterCount((await stored()).title)).toBe(0)
    })

    it("does so when the site records the chapter itself", async () => {
        const mangaId = `${SITE}:manga:demo-title`
        await readBefore(mangaId, 6.2024, DATED, { latestChapterNumber: 6.2024, lastReadChapterNumber: 5 })
        await saveLibrarySiteProfile((await librarySiteProfile(SITE))!)
        await resyncStoredArchProfiles()
        await captureChapter(DATED)
        expect(unreadChapterCount((await stored()).title)).toBe(0)
    })

    it.each([
        ["another chapter has that number", 14.2, [[14.2, "/chapter-14-2"]]],
        ["a later chapter is known", 15, [[15, "/chapter-15"]]],
        ["it did not come from the row", 14.5, []]
    ] as const)("reads only its own number when %s", async (_why, latest, chapters) => {
        await misreadLatest(chapters as unknown as [number, string][])
        await db.manga.update(DETECTED_TITLE, { latestChapterNumber: latest })
        await visitAs(14, TITLED)
        const { title } = await stored()
        expect(title).toMatchObject({ latestChapterNumber: latest, lastReadChapterNumber: 14 })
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

describe("a half chapter with a title in its address", () => {
    const WHOLE = at("/chapter-12-the-middle")
    const HALF = at("/chapter-12-5-the-extra")
    const ids = { detected: DETECTED_TITLE, added: `${SITE}:manga:demo-title` }
    type Site = keyof typeof ids
    const rowId = (site: Site, number: number) =>
        `${site === "detected" ? DETECTED : SITE}:chapter:demo-title:${number}`
    const call = (type: string, url: string, extra: object = {}) =>
        (readerHandlers as unknown as Record<string, (request: unknown, ctx: unknown) => Promise<unknown>>)[type]!(
            { type, url, ...extra },
            { sender: { url, tab: { id: 7, url } } }
        )
    const showList = (page: string, urls: string[]) =>
        call("work:record-chapter-list", page, { items: urls.map(url => ({ url, text: "Read" })) })
    const visits: Record<Site, Record<string, (url: string) => Promise<unknown>>> = {
        detected: { visit: visitDetected },
        added: { visit: captureChapter, "Mark read": url => call("chapter:track", url) }
    }
    const EVERY_WAY = [
        ["detected", "visit"],
        ["added", "visit"],
        ["added", "Mark read"]
    ] as [Site, string][]

    // Chapters as 0.35.3 kept them, each finished on its own day.
    async function keptBefore(site: Site, rows: [number, string][], title: Partial<LibraryManga>): Promise<void> {
        for (const [number, url] of rows) await readBefore(ids[site], number, url, { id: rowId(site, number) })
        await db.manga.update(ids[site], title)
        if (site === "added") {
            await saveLibrarySiteProfile((await librarySiteProfile(SITE))!)
            await resyncStoredArchProfiles()
        }
    }
    const addresses = async () =>
        (await db.chapters.toArray()).sort((a, b) => a.sortKey - b.sortKey).map(row => [row.sortKey, row.url])

    it.each(EVERY_WAY)("stays its own chapter beside the whole one (%s, %s)", async (site, how) => {
        await keptBefore(
            site,
            [
                [12, WHOLE],
                [12.5, HALF]
            ],
            { latestChapterNumber: 12.5, lastReadChapterNumber: 12 }
        )
        for (let i = 0; i < 2; i++) await visits[site][how]!(HALF)

        const { title, progress, history, titles } = await stored()
        expect(await addresses()).toEqual([
            [12, WHOLE],
            [12.5, HALF]
        ])
        expect(progress.map(row => [row.chapterId, row.completed]).sort()).toEqual([
            [rowId(site, 12), true],
            [rowId(site, 12.5), true]
        ])
        for (const number of [12, 12.5]) {
            expect(history).toContainEqual({ chapterId: rowId(site, number), type: "completed", occurredAt: 5 })
        }
        expect(title).toMatchObject({ lastReadChapterNumber: 12.5, latestChapterNumber: 12.5 })
        expect(title.latestResetAt).toBeUndefined()
        expect([unreadChapterCount(title), titles]).toEqual([0, 1])
    })

    const SAME_PAGE = ["#page-3", "?page=3", "?style=list", "/", "/?utm_source=x#top", "?sid=a17", "?quality=720"]
    const EVERY_ADDRESS = EVERY_WAY.flatMap(([site, how]) => SAME_PAGE.map(shown => [shown, site, how] as const))

    it.each(EVERY_ADDRESS)("stays when the whole one was opened as %s (%s, %s)", async (shown, site, how) => {
        await keptBefore(
            site,
            [
                [12, WHOLE],
                [12.5, HALF]
            ],
            { latestChapterNumber: 12.5, lastReadChapterNumber: 12.5 }
        )
        await visits[site][how]!(`${WHOLE}${shown}`)
        await visits[site][how]!(HALF)
        const { numbers, history } = await stored()
        expect(numbers).toEqual([12, 12.5])
        expect(history.filter(event => event.chapterId === rowId(site, 12.5))).toHaveLength(2)
    })

    it.each(EVERY_ADDRESS)("stays when the whole one is kept as %s (%s, %s)", async (shown, site, how) => {
        await keptBefore(
            site,
            [
                [12, `${WHOLE}${shown}`],
                [12.5, HALF]
            ],
            { latestChapterNumber: 12.5, lastReadChapterNumber: 12.5 }
        )
        await visits[site][how]!(HALF)
        expect((await stored()).numbers).toEqual([12, 12.5])
    })

    it.each(EVERY_ADDRESS)("is the chapter read when it is opened as %s (%s, %s)", async (shown, site, how) => {
        await keptBefore(
            site,
            [
                [12, WHOLE],
                [12.5, HALF]
            ],
            { latestChapterNumber: 12.5, lastReadChapterNumber: 11 }
        )
        await db.progress.clear()
        await visits[site][how]!(`${HALF}${shown}`)
        const { numbers, progress } = await stored()
        expect(numbers).toEqual([12, 12.5])
        expect(progress.map(row => row.chapterId)).toEqual([rowId(site, 12.5)])
    })

    const WORDS = ["chapter", "ch", "chap", "ep", "episode"]
    const EVERY_WORD = (["detected", "added"] as Site[]).flatMap(site => WORDS.map(word => [word, site] as const))

    it.each(EVERY_WORD)("stays beside the parts of its chapter (%s, %s)", async (word, site) => {
        const half = at(`/${word}-12-5-the-extra`)
        const kept: [number, string][] = [
            [12.1, at(`/${word}-12-part-1`)],
            [12.2, at(`/${word}-12-part-2`)],
            [12.5, half]
        ]
        await keptBefore(site, kept, { latestChapterNumber: 12.5, lastReadChapterNumber: 12.2 })
        for (let i = 0; i < 2; i++) await visits[site].visit!(half)
        expect(await addresses()).toEqual(kept)
        const { title, progress, history } = await stored()
        expect(progress).toHaveLength(3)
        expect(history).toContainEqual({ chapterId: rowId(site, 12.5), type: "completed", occurredAt: 5 })
        expect([title.lastReadChapterNumber, unreadChapterCount(title)]).toEqual([12.5, 0])
    })

    it.each(EVERY_WORD)("stays once a list files an old part under its own number (%s, %s)", async (word, site) => {
        const [first, second, half] = ["12-part-1", "12-part-2", "12-5-the-extra"].map(tail => at(`/${word}-${tail}`))
        await keptBefore(
            site,
            [
                [12, first!],
                [12.5, half!]
            ],
            { latestChapterNumber: 12.5, lastReadChapterNumber: 11 }
        )
        await showList(half!, [half!, second!, first!])
        await visits[site].visit!(half!)
        expect(await addresses()).toEqual([
            [12.1, first],
            [12.2, second],
            [12.5, half]
        ])
        const { title } = await stored()
        expect([title.lastReadChapterNumber, unreadChapterCount(title)]).toEqual([12.5, 0])
    })

    it("stays when the list that shows it brings the first parts", async () => {
        const parts = [at("/chapter-12-part-1"), at("/chapter-12-part-2")]
        await keptBefore("detected", [[12.5, HALF]], { latestChapterNumber: 12.5, lastReadChapterNumber: 11 })
        await showList(HALF, [HALF, ...parts])
        await visitDetected(HALF)
        expect(await addresses()).toEqual([
            [12.1, parts[0]],
            [12.2, parts[1]],
            [12.5, HALF]
        ])
    })

    // The site names its parts by the word, so "chapter-14-2-years-later" is chapter 14 and no part of it.
    describe.each(EVERY_WORD)("is the whole chapter beside a part named by the word (%s, %s)", (word, site) => {
        const [titled, first, second] = ["14-2-years-later", "14-part-1", "14-part-2"].map(tail =>
            at(`/${word}-${tail}`)
        ) as [string, string, string]
        const ALL = { T: titled, 1: first, 2: second }
        beforeEach(async () => {
            await keptBefore(
                site,
                [
                    [13, at(`/${word}-13`)],
                    [14.1, first],
                    [14.2, titled]
                ],
                { latestChapterNumber: 14.2, lastReadChapterNumber: 13 }
            )
            await db.progress.where("chapterId").notEqual(rowId(site, 13)).delete()
            await db.historyEvents.where("chapterId").notEqual(rowId(site, 13)).delete()
        })

        it("and leaves that part new when it is opened first", async () => {
            for (let i = 0; i < 2; i++) await visits[site].visit!(titled)
            const { title, progress } = await stored()
            expect((await addresses()).slice(1)).toEqual([
                [14, titled],
                [14.1, first]
            ])
            expect(progress).toHaveLength(2)
            expect([title.lastReadChapterNumber, unreadChapterCount(title)]).toEqual([14, 1])
        })

        it.each(["T12", "T21", "12T", "1T2", "21T", "2T1"])("in the order %s, each read once", async order => {
            for (const page of order) await visits[site].visit!(ALL[page as keyof typeof ALL])
            expect((await addresses()).slice(1)).toEqual([
                [14, titled],
                [14.1, first],
                [14.2, second]
            ])
            const { title, rows, progress, history } = await stored()
            for (const { id } of rows) {
                expect(progress.filter(row => row.chapterId === id && row.completed)).toHaveLength(1)
                expect(history.filter(event => event.chapterId === id && event.type === "completed")).toHaveLength(1)
            }
            expect([title.lastReadChapterNumber, unreadChapterCount(title)]).toEqual([14.2, 0])
        })
    })

    const BEHIND = ["", "?from=chapter-12-part-2", "#chapter-12-part-2"]
    it.each((["detected", "added"] as Site[]).flatMap(site => BEHIND.map(behind => [behind, site] as const)))(
        "leaves a part its row and mark when the whole one is opened%s (%s)",
        async (behind, site) => {
            const [whole, part] = [at(`/chapter-12${behind}`), at("/chapter-12-part-2")]
            await keptBefore(site, [[12, part]], { latestChapterNumber: 12, lastReadChapterNumber: 12 })
            await visits[site].visit!(whole)
            const { rows, history } = await stored()
            const isRead = (url: string) =>
                history.some(event => rows.some(row => row.id === event.chapterId && row.url === url))
            expect([rows.length, isRead(whole), isRead(part)]).toEqual([2, true, true])
        }
    )

    it("is the whole chapter after all when a list has another chapter with its number", async () => {
        const parts = [at("/chapter-14-part-1"), at("/chapter-14-part-2")] as const
        await keptBefore(
            "detected",
            [
                [14.1, parts[0]],
                [14.2, TITLED]
            ],
            { latestChapterNumber: 14.2, lastReadChapterNumber: 14.2 }
        )
        await showList(TITLED, [TITLED, parts[1], parts[0]])
        await visitDetected(TITLED)
        expect(await addresses()).toEqual([
            [14, TITLED],
            [14.1, parts[0]],
            [14.2, parts[1]]
        ])
    })

    it.each([
        ["with a date", 12.2024, "/chapter-12-2024-01-05"],
        ["with three digits", 12.105, "/chapter-12-105"]
    ])("stays when the whole one is itself misread %s", async (_how, wrong, path) => {
        await keptBefore(
            "detected",
            [
                [wrong, at(path)],
                [12.5, HALF]
            ],
            { latestChapterNumber: 12.5, lastReadChapterNumber: 11 }
        )
        await visitDetected(HALF)
        expect((await stored()).numbers).toEqual([wrong, 12.5])
        await visitDetected(at(path))
        expect(await addresses()).toEqual([
            [12, at(path)],
            [12.5, HALF]
        ])
    })

    it.each([
        ["a decimal", 12.1, "/chapter-12-1"],
        ["a title of its own", 12.2, "/chapter-12-2-the-start"]
    ])("keeps its row beside another decimal of the chapter: %s", async (_what, number, path) => {
        const other = at(path)
        await keptBefore(
            "detected",
            [
                [number, other],
                [12.5, HALF]
            ],
            { latestChapterNumber: 12.5, lastReadChapterNumber: number }
        )
        await visitDetected(HALF)
        const { title, rows, history } = await stored()
        expect(rows).toContainEqual(expect.objectContaining({ id: rowId("detected", 12.5), url: HALF }))
        expect(history).toContainEqual({ chapterId: rowId("detected", 12.5), type: "completed", occurredAt: 5 })
        expect(unreadChapterCount(title)).toBe(0)
    })

    it.each(EVERY_WORD.flatMap(way => Array.from({ length: 8 }, (_, seed) => [...way, seed + 1] as const)))(
        "stays in any order of visits and lists, beside an old part (%s, %s, order %i)",
        async (word, site, seed) => {
            let state = seed * 7919
            const random = () => (state = (state * 1103515245 + 12345) & 0x7fffffff) / 0x80000000
            const pages: [number, string][] = [
                [11, "11"],
                [12.1, "12-part-1"],
                [12.2, "12-part-2"],
                [12.5, "12-5-the-extra"],
                [13, "13"]
            ].map(([number, tail]) => [number as number, at(`/${word}-${tail}`)])
            const urls = pages.map(([, url]) => url)
            await keptBefore(
                site,
                [
                    [11, urls[0]!],
                    [12, urls[random() < 0.5 ? 1 : 2]!],
                    [12.5, urls[3]!]
                ],
                { latestChapterNumber: 12.5, lastReadChapterNumber: 12 }
            )
            const acts = [...urls, ...urls, "list", "list"]
            for (let left = acts.length; left > 0; left--) {
                const [act] = acts.splice(Math.floor(random() * left), 1)
                if (act === "list") await showList(urls[3]!, [...urls].reverse())
                else await visits[site].visit!(act!)
                const half = await db.chapters.get(rowId(site, 12.5))
                expect(half?.url).toBe(urls[3])
            }
            await showList(urls[3]!, urls)
            expect(await addresses()).toEqual(pages)
            const { title, progress } = await stored()
            expect(progress).toHaveLength(5)
            expect([title.lastReadChapterNumber, unreadChapterCount(title)]).toEqual([13, 0])
        }
    )

    it("is not proven by the same page opened another way", async () => {
        await keptBefore(
            "detected",
            [
                [14, `${TITLED}?style=list`],
                [14.2, TITLED]
            ],
            {}
        )
        await visitDetected(TITLED)
        expect((await stored()).numbers).toEqual([14])
    })

    it("stays, and is the one read, when a list brings the whole one while the visit is being saved", async () => {
        // A half (12.5) is known by its own row, any other part by the whole chapter beside it.
        const PART = at("/chapter-12-2-the-extra")
        await keptBefore("added", [[12.2, PART]], { latestChapterNumber: 12.2, lastReadChapterNumber: 11 })
        await db.progress.clear()
        onceVisitSaved = async () => {
            const [saved] = await db.chapters.where("sortKey").equals(12).toArray()
            expect(saved).toMatchObject({ url: PART })
            await recordObservedChapters({ mangaId: ids.added, chapters: [{ ...saved!, url: WHOLE }] })
        }
        await captureChapter(PART)
        const { progress, history } = await stored()
        expect(await addresses()).toEqual([
            [12, WHOLE],
            [12.2, PART]
        ])
        expect(progress.map(row => row.chapterId)).toEqual([rowId("added", 12.2)])
        expect(history.filter(event => event.occurredAt <= 5 && event.chapterId === rowId("added", 12.2))).toHaveLength(
            2
        )
    })
    it("is read, and not left as new, on a device that only has the whole one", async () => {
        await keptBefore("detected", [[12, WHOLE]], { latestChapterNumber: 12.5, lastReadChapterNumber: 12 })
        await visitDetected(HALF)
        const { title } = await stored()
        expect(await addresses()).toEqual([
            [12, WHOLE],
            [12.5, HALF]
        ])
        expect([title.lastReadChapterNumber, unreadChapterCount(title)]).toEqual([12.5, 0])
    })

    it.each(EVERY_WAY)("is marked read when it was not (%s, %s)", async (site, how) => {
        await keptBefore(
            site,
            [
                [12, WHOLE],
                [12.5, HALF]
            ],
            { latestChapterNumber: 12.5, lastReadChapterNumber: 12 }
        )
        await db.progress.delete(rowId(site, 12.5))
        await visits[site][how]!(HALF)
        expect(await db.progress.get(rowId(site, 12.5))).toMatchObject({ completed: true })
        expect(unreadChapterCount((await stored()).title)).toBe(0)
    })

    it.each(["detected", "added"] as Site[])("survives a list that shows only it, or both (%s)", async site => {
        await keptBefore(
            site,
            [
                [12, WHOLE],
                [12.5, HALF]
            ],
            { latestChapterNumber: 12.5, lastReadChapterNumber: 12.5 }
        )
        await db.chapters.toCollection().modify({ title: "Read" })
        for (const urls of [[HALF], [WHOLE, HALF], [HALF, WHOLE]]) {
            await showList(HALF, urls)
            expect(await addresses()).toEqual([
                [12, WHOLE],
                [12.5, HALF]
            ])
        }
        const { title, history } = await stored()
        expect(title.latestChapterNumber).toBe(12.5)
        expect(history.filter(event => event.chapterId === rowId(site, 12.5))).toHaveLength(2)
    })

    it.each(["an update check", "a refreshed list", "a title saved again"])(
        "survives %s that read only it, as the whole number",
        async how => {
            await keptBefore(
                "added",
                [
                    [12, WHOLE],
                    [12.5, HALF]
                ],
                { latestChapterNumber: 12.5, lastReadChapterNumber: 12.5 }
            )
            await db.chapters.toCollection().modify({ title: "Read" })
            const listed = {
                id: rowId("added", 12),
                mangaId: ids.added,
                sourceId: SITE,
                title: "Read",
                url: HALF,
                sortKey: 12
            }
            if (how === "a refreshed list") await putChapters([listed])
            else if (how === "a title saved again") {
                const manga = (await db.manga.get(ids.added))!
                const sourceLink = {
                    mangaId: manga.id,
                    sourceId: SITE,
                    url: at(""),
                    title: manga.title,
                    addedAt: 5,
                    updatedAt: 5
                }
                await saveResolvedChapter({ manga, chapter: listed, sourceLink, chapters: [listed] })
            } else {
                const result = await applyUpdateCheckResult({
                    mangaId: ids.added,
                    chapters: [listed],
                    latest: listed,
                    previousLatestChapterId: undefined,
                    previousLatestChapterNumber: 12.5,
                    profileListed: true
                })
                expect(result.stoppedShort).toBe(false)
            }
            expect(await addresses()).toEqual([
                [12, WHOLE],
                [12.5, HALF]
            ])
            const { title, history } = await stored()
            expect(title).toMatchObject({ latestChapterNumber: 12.5, lastReadChapterNumber: 12.5 })
            expect(history.filter(event => event.chapterId === rowId("added", 12.5))).toHaveLength(2)
        }
    )

    it("keeps a misread number beside a plain chapter, and is not left as new once opened", async () => {
        await keptBefore(
            "detected",
            [
                [14, at("/chapter-14")],
                [14.2, TITLED]
            ],
            {
                latestChapterNumber: 14.2,
                lastReadChapterNumber: 14
            }
        )
        expect(unreadChapterCount((await stored()).title)).toBe(1)
        await visitDetected(TITLED)
        const { title } = await stored()
        expect(await addresses()).toEqual([
            [14, at("/chapter-14")],
            [14.2, TITLED]
        ])
        expect([title.lastReadChapterNumber, unreadChapterCount(title)]).toEqual([14.2, 0])
    })

    // Accepted: after chapter 14 was filed as 14.9 and read, a real 14.5 that comes out later is not shown as new. It
    // takes both the old mistake and a later half; without the raise every such title would show a new chapter forever.
    it("is not shown as new when it comes out later under the number its whole chapter was misread as", async () => {
        const tails = at("/chapter-14-9-tails")
        await keptBefore("detected", [[14.9, tails]], { latestChapterNumber: 14.9, lastReadChapterNumber: 13 })
        await visitDetected(tails)
        const [read] = await db.chapters.toArray()
        const later = { ...read!, id: rowId("detected", 14.5), url: at("/chapter-14-5"), sortKey: 14.5 }
        await recordObservedChapters({ mangaId: DETECTED_TITLE, chapters: [later] })
        const { title, numbers } = await stored()
        expect(numbers).toEqual([14, 14.5])
        expect([title.lastReadChapterNumber, unreadChapterCount(title)]).toEqual([14.9, 0])
    })

    it.each(EVERY_WAY)("stays when nothing else tells it is one, on every visit (%s, %s)", async (site, how) => {
        await keptBefore(site, [[12.5, HALF]], { latestChapterNumber: 12.5, lastReadChapterNumber: 12.5 })
        for (let i = 0; i < 3; i++) {
            await visits[site][how]!(HALF)
            expect(await addresses()).toEqual([[12.5, HALF]])
        }
        const { title, progress } = await stored()
        expect(progress.map(row => row.chapterId)).toEqual([rowId(site, 12.5)])
        expect(title).toMatchObject({ latestChapterNumber: 12.5, lastReadChapterNumber: 12.5 })
    })

    it("stays when the whole one is only seen after it was opened", async () => {
        await keptBefore("detected", [[12.5, HALF]], { latestChapterNumber: 12.5, lastReadChapterNumber: 12.5 })
        await visitDetected(HALF)
        await showList(HALF, [WHOLE, HALF])
        await visitDetected(HALF)
        const { title, progress, history } = await stored()
        expect(await addresses()).toEqual([
            [12, WHOLE],
            [12.5, HALF]
        ])
        expect(progress).toMatchObject([{ completed: true }])
        expect(history.filter(event => event.occurredAt === 5)).toHaveLength(1)
        expect([title.lastReadChapterNumber, unreadChapterCount(title)]).toEqual([12.5, 0])
    })

    it.each([
        ["a date", 12.2024, "/chapter-12-2024-01-05"],
        ["three digits", 12.105, "/chapter-12-105"]
    ])("is never read from %s", async (_what, wrong, path) => {
        await keptBefore(
            "detected",
            [
                [12, at("/chapter-12")],
                [wrong, at(path)]
            ],
            {
                latestChapterNumber: wrong,
                lastReadChapterNumber: 12
            }
        )
        await visitDetected(at(path))
        const { title } = await stored()
        expect(await addresses()).toEqual([[12, at("/chapter-12")]])
        expect(unreadChapterCount(title)).toBe(0)
    })

    it.each([
        [
            "titled",
            [
                [13, "/chapter-13-the-door"],
                [14.2, "/chapter-14-2-years-later"]
            ],
            // It can be a part or half, so a list leaves it as it is.
            14.2
        ],
        [
            "dated",
            [
                [13.2024, "/chapter-13-2024-01-08"],
                [14.2024, "/chapter-14-2024-01-15"]
            ],
            14
        ],
        [
            "three digits",
            [
                [13.105, "/chapter-13-105"],
                [14.106, "/chapter-14-106"]
            ],
            14
        ]
    ] as [string, [number, string][], number][])(
        "a misread latest is not left as new when the page's list is read first (%s)",
        async (_form, rows, listed) => {
            const [older, newest] = rows.map(([number, path]) => [number, at(path)] as [number, string])
            await keptBefore("detected", [older!, newest!], {
                latestChapterId: rowId("detected", newest![0]),
                latestChapterNumber: newest![0],
                lastReadChapterNumber: older![0]
            })
            await db.chapters.toCollection().modify({ title: "Read" })
            await visitDetected(older![1])
            await showList(older![1], [older![1], newest![1]])
            expect((await stored()).numbers).toEqual([13, listed])
            expect(unreadChapterCount((await stored()).title)).toBe(1)
            await visitDetected(newest![1])
            expect(unreadChapterCount((await stored()).title)).toBe(0)
        }
    )
})
