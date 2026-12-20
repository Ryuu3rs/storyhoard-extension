import "fake-indexeddb/auto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { db, type LibraryManga } from "../../core/db/database"

const mocks = vi.hoisted(() => ({
    findSource: vi.fn(),
    resolveChapterUrl: vi.fn(),
    resolveMangaMetadata: vi.fn(),
    resolveCoverFor: vi.fn(),
    settings: { autoAdd: true, markReadOnVisit: true }
}))

vi.mock("../sources/sources", () => ({
    findSource: mocks.findSource,
    resolveChapterUrl: mocks.resolveChapterUrl,
    resolveMangaMetadata: mocks.resolveMangaMetadata,
    resolveCoverFor: mocks.resolveCoverFor
}))
vi.mock("../sources/arch-sources", () => ({ isProfileSource: () => false }))
vi.mock("../../settings", () => ({ getSettings: async () => ({ ...mocks.settings }) }))
vi.mock("../updates/chapter-cache", () => ({ scheduleChapterListRefresh: vi.fn() }))
vi.mock("../library/covers", () => ({ fetchCoverBlob: vi.fn() }))

const { repairSiteWideStubs } = await import("./capture")

const ORIGIN = "https://reader.example"
const SOURCE_ID = "reader"
const uuid = (n: number) => `d4de9439-f8b7-44f2-9d50-8dc6ecc5${String(n).padStart(4, "0")}`
const pageUrl = (chapter: number, page: number) => `${ORIGIN}/chapter/${uuid(chapter)}/${page}`

function resolved(url: string) {
    const id = new URL(url).pathname.split("/")[2]!
    const mangaId = `${SOURCE_ID}:manga:real-title`
    return {
        manga: {
            sourceId: SOURCE_ID,
            sourceMangaId: "real-title",
            url: `${ORIGIN}/title/real-title`,
            manga: {
                id: mangaId,
                title: "Real Title",
                normalizedTitle: "real title",
                sourceId: SOURCE_ID,
                authors: [],
                status: "unknown" as const,
                addedAt: 1,
                updatedAt: 1
            }
        },
        chapter: {
            id: `${SOURCE_ID}:chapter:${id}`,
            mangaId,
            sourceId: SOURCE_ID,
            title: "Chapter 5",
            url,
            sortKey: 5
        },
        pages: []
    }
}

function stubManga(overrides: Partial<LibraryManga> = {}): LibraryManga {
    return {
        id: `${SOURCE_ID}:manga:/chapter/${uuid(900)}/1`,
        title: "reader.example",
        normalizedTitle: "reader.example",
        sourceId: SOURCE_ID,
        sourceUrl: `${ORIGIN}/chapter/${uuid(900)}/1`,
        mangaUrl: ORIGIN,
        authors: [],
        status: "unknown",
        addedAt: 1,
        updatedAt: 1,
        ...overrides
    }
}

async function seedStub(manga: LibraryManga, chapter: number, pages: number) {
    await db.manga.put(manga)
    for (let page = 1; page <= pages; page += 1) {
        const id = `${manga.id}:ext:${page}`
        await db.chapters.put({
            id,
            mangaId: manga.id,
            sourceId: SOURCE_ID,
            title: "External chapter",
            url: pageUrl(chapter, page),
            sortKey: Number.POSITIVE_INFINITY
        })
        await db.historyEvents.add({ mangaId: manga.id, chapterId: id, type: "completed", occurredAt: page })
        await db.progress.put({
            mangaId: manga.id,
            chapterId: id,
            pageIndex: 0,
            pageCount: 1,
            completed: true,
            updatedAt: page
        })
    }
}

// The reading the placeholder held: either the placeholder is still there, or its chapter is now on another title.
async function readingSurvives(stub: LibraryManga, chapter: number): Promise<boolean> {
    if (await db.manga.get(stub.id)) return true
    const elsewhere = await db.chapters
        .filter(row => row.mangaId !== stub.id && row.url.includes(uuid(chapter)))
        .count()
    return elsewhere > 0
}

const storage = new Map<string, unknown>()

beforeEach(async () => {
    vi.clearAllMocks()
    storage.clear()
    mocks.settings = { autoAdd: true, markReadOnVisit: true }
    vi.stubGlobal("browser", {
        action: { setBadgeText: vi.fn(), setBadgeBackgroundColor: vi.fn() },
        alarms: { create: vi.fn() },
        storage: {
            local: {
                get: async (keys: string | string[]) =>
                    Object.fromEntries(
                        [keys].flat().flatMap(key => (storage.has(key) ? [[key, storage.get(key)]] : []))
                    ),
                set: async (items: Record<string, unknown>) => {
                    for (const [key, value] of Object.entries(items)) storage.set(key, value)
                }
            }
        }
    })
    await Promise.all(db.tables.map(table => table.clear()))
    mocks.findSource.mockReturnValue({
        manifest: { id: SOURCE_ID, name: "Reader" },
        match: () => "chapter",
        parseMangaUrl: () => null
    })
    mocks.resolveChapterUrl.mockImplementation(async (url: string) => resolved(url))
})

describe("the startup placeholder repair keeps reading it could not record again", () => {
    it("control: with auto-add on and the chapter resolving, the chapter moves to the real title", async () => {
        const stub = stubManga()
        await seedStub(stub, 10, 3)

        await repairSiteWideStubs()

        expect(await readingSurvives(stub, 10)).toBe(true)
    })

    it.each([
        { edit: "rated", values: { rating: 4 } },
        { edit: "noted", values: { notes: "my note" } },
        { edit: "given a status", values: { readingStatus: "paused" as const, readingStatusUpdatedAt: 5 } },
        { edit: "labelled", values: { categories: ["Later"] } },
        { edit: "put on hold", values: { onHold: true } },
        { edit: "flagged adult", values: { nsfw: true } },
        { edit: "given its own reader theme", values: { readerTheme: "dark" as const } },
        { edit: "set back to an earlier chapter", values: { progressResetAt: 5 } }
    ])(
        "a placeholder the reader has $edit is theirs: kept with its values, and its site is not asked",
        async ({ values }) => {
            const stub = stubManga(values)
            await seedStub(stub, 30, 2)

            await repairSiteWideStubs()

            expect(await db.manga.get(stub.id)).toMatchObject(values)
            expect(await db.chapters.where("mangaId").equals(stub.id).count()).toBe(2)
            expect(mocks.resolveChapterUrl).not.toHaveBeenCalled()
            expect(storage.get("siteWideStubRepairDone1")).toBe(true)
        }
    )

    it("a placeholder whose status is the default one opening gives is still repaired", async () => {
        const stub = stubManga({ readingStatus: "planning" })
        await seedStub(stub, 31, 2)

        await repairSiteWideStubs()

        expect(await db.manga.get(stub.id)).toBeUndefined()
        expect(await readingSurvives(stub, 31)).toBe(true)
    })

    it("auto-add turned off: the placeholder is kept, because no chapter could be recorded again", async () => {
        mocks.settings = { autoAdd: false, markReadOnVisit: true }
        const stub = stubManga()
        await seedStub(stub, 11, 3)

        await repairSiteWideStubs()

        expect(await readingSurvives(stub, 11), "placeholder removed with its chapter recorded nowhere").toBe(true)
    })

    it("the site is recognised only as a series page: the placeholder is kept and nothing is asked", async () => {
        // A source whose stored shape has no chapter pattern yet: its domain and series pattern match the
        // chapter address, so findSource knows the site, but captureChapter needs match() === "chapter".
        mocks.findSource.mockReturnValue({
            manifest: { id: SOURCE_ID, name: "Reader" },
            match: () => "manga",
            parseMangaUrl: () => null
        })
        const stub = stubManga()
        await seedStub(stub, 12, 3)

        await repairSiteWideStubs()

        expect(mocks.resolveChapterUrl).not.toHaveBeenCalled()
        expect(await readingSurvives(stub, 12), "placeholder removed with its chapter recorded nowhere").toBe(true)
    })

    it("a sync pull renames the placeholder while the repair re-records it: the renamed title stays", async () => {
        let release!: () => void
        const gate = new Promise<void>(resolve => (release = resolve))
        let asked!: () => void
        const askedOnce = new Promise<void>(resolve => (asked = resolve))
        mocks.resolveChapterUrl.mockImplementation(async (url: string) => {
            asked()
            await gate
            return resolved(url)
        })
        const stub = stubManga()
        await seedStub(stub, 13, 2)

        const repair = repairSiteWideStubs()
        await askedOnce
        // What an account pull or the user's own rename writes: the entry now has a name the user chose.
        await db.manga.update(stub.id, {
            title: "My kept series",
            normalizedTitle: "my kept series",
            updatedAt: Date.now()
        })
        release()
        await repair

        expect(
            await db.manga.get(stub.id),
            "a renamed entry is to be left alone, but the repair removed it"
        ).toBeDefined()
    })

    it("a pull that changes the placeholder without renaming it or moving its clock keeps it", async () => {
        let release!: () => void
        const gate = new Promise<void>(resolve => (release = resolve))
        let asked!: () => void
        const askedOnce = new Promise<void>(resolve => (asked = resolve))
        mocks.resolveChapterUrl.mockImplementation(async (url: string) => {
            asked()
            await gate
            return resolved(url)
        })
        const stub = stubManga()
        await seedStub(stub, 14, 2)

        const repair = repairSiteWideStubs()
        await askedOnce
        // A pulled value older than the row's own clock keeps updatedAt where it was.
        await db.manga.update(stub.id, { rating: 4 })
        release()
        await repair

        expect((await db.manga.get(stub.id))?.rating).toBe(4)
        expect(await db.chapters.where("mangaId").equals(stub.id).count()).toBe(2)
    })

    it("a chapter added to the placeholder while the repair runs keeps it", async () => {
        let release!: () => void
        const gate = new Promise<void>(resolve => (release = resolve))
        let asked!: () => void
        const askedOnce = new Promise<void>(resolve => (asked = resolve))
        mocks.resolveChapterUrl.mockImplementation(async (url: string) => {
            asked()
            await gate
            return resolved(url)
        })
        const stub = stubManga()
        await seedStub(stub, 15, 1)

        const repair = repairSiteWideStubs()
        await askedOnce
        await db.chapters.put({
            id: `${stub.id}:ext:late`,
            mangaId: stub.id,
            sourceId: SOURCE_ID,
            title: "External chapter",
            url: pageUrl(16, 1),
            sortKey: Number.POSITIVE_INFINITY
        })
        release()
        await repair

        expect(await db.chapters.get(`${stub.id}:ext:late`)).toBeDefined()
    })

    it("a chapter that cannot be recorded keeps the placeholder, and its site is asked again only after a wait", async () => {
        vi.useFakeTimers({ toFake: ["Date"] })
        try {
            mocks.resolveChapterUrl.mockRejectedValue(new Error("offline"))
            const stub = stubManga()
            await seedStub(stub, 17, 2)

            await repairSiteWideStubs()
            await repairSiteWideStubs()

            expect(await db.manga.get(stub.id)).toBeDefined()
            expect(mocks.resolveChapterUrl).toHaveBeenCalledTimes(1)
            expect(storage.get("siteWideStubRepairDone1")).toBeUndefined()

            mocks.resolveChapterUrl.mockImplementation(async (url: string) => resolved(url))
            vi.setSystemTime(Date.now() + 7 * 60 * 60_000)
            await repairSiteWideStubs()

            expect(await db.manga.get(stub.id)).toBeUndefined()
            expect(await readingSurvives(stub, 17)).toBe(true)
            expect(storage.get("siteWideStubRepairDone1")).toBe(true)
        } finally {
            vi.useRealTimers()
        }
    })

    it("a placeholder with more chapters than one start records goes once all of them are on a real title", async () => {
        const stub = stubManga()
        await db.manga.put(stub)
        for (let chapter = 20; chapter < 33; chapter += 1) {
            await db.chapters.put({
                id: `${stub.id}:ext:${chapter}`,
                mangaId: stub.id,
                sourceId: SOURCE_ID,
                title: "External chapter",
                url: pageUrl(chapter, 1),
                sortKey: Number.POSITIVE_INFINITY
            })
        }

        await repairSiteWideStubs()

        expect(await db.manga.get(stub.id), "removed before its last chapters were recorded").toBeDefined()
        expect(mocks.resolveChapterUrl).toHaveBeenCalledTimes(10)

        await repairSiteWideStubs()

        expect(await db.manga.get(stub.id)).toBeUndefined()
        expect(mocks.resolveChapterUrl).toHaveBeenCalledTimes(13)
        for (let chapter = 20; chapter < 33; chapter += 1) expect(await readingSurvives(stub, chapter)).toBe(true)
    })

    it("a delete that fails is tried again on the next start", async () => {
        const stub = stubManga()
        await seedStub(stub, 18, 2)
        const spy = vi.spyOn(db.manga, "delete").mockRejectedValueOnce(new Error("aborted"))

        await repairSiteWideStubs()
        spy.mockRestore()

        expect(await db.manga.get(stub.id)).toBeDefined()
        expect(storage.get("siteWideStubRepairDone1")).toBeUndefined()
        expect(storage.get("siteWideStubRepairKept1")).toEqual([stub.id])

        await repairSiteWideStubs()

        expect(await db.manga.get(stub.id)).toBeUndefined()
        expect(storage.get("siteWideStubRepairDone1")).toBe(true)
    })

    it("a chapter the capture files back onto the placeholder itself keeps the placeholder", async () => {
        // A reader with no page in its addresses: the placeholder's row is the chapter address, so the placeholder
        // is the title that already lists it.
        const stub = stubManga()
        await db.manga.put(stub)
        await db.chapters.put({
            id: `${stub.id}:ext:1`,
            mangaId: stub.id,
            sourceId: SOURCE_ID,
            title: "External chapter",
            url: `${ORIGIN}/chapter/${uuid(40)}`,
            sortKey: Number.POSITIVE_INFINITY
        })
        await db.historyEvents.add({
            mangaId: stub.id,
            chapterId: `${stub.id}:ext:1`,
            type: "completed",
            occurredAt: 1
        })

        await repairSiteWideStubs()

        expect(await db.manga.get(stub.id)).toBeDefined()
        expect(await db.chapters.get(`${stub.id}:ext:1`)).toBeDefined()
        expect(await db.historyEvents.where("mangaId").equals(stub.id).count()).toBeGreaterThanOrEqual(1)
        expect(storage.get("siteWideStubRepairKept1")).toEqual([stub.id])
    })

    it("does not count its own re-recording as a capture the user made", async () => {
        const stub = stubManga()
        await seedStub(stub, 19, 2)

        await repairSiteWideStubs()

        expect(await db.manga.get(stub.id)).toBeUndefined()
        expect(browser.action.setBadgeText).not.toHaveBeenCalled()
        expect(await db.analyticsEvents.filter(event => event.event.startsWith("capture")).count()).toBe(0)
    })
})

const REAL = `${SOURCE_ID}:manga:real-title`

async function readOnRealTitle(chapter: number): Promise<boolean> {
    const chapterId = `${SOURCE_ID}:chapter:${uuid(chapter)}`
    const progress = await db.progress.where("mangaId").equals(REAL).toArray()
    return progress.some(row => row.chapterId === chapterId && row.completed)
}

async function seedUnreadPageTurns(stub: LibraryManga, chapters: number[]) {
    await db.manga.put(stub)
    for (const chapter of chapters) {
        await db.chapters.put({
            id: `${stub.id}:ext:${chapter}`,
            mangaId: stub.id,
            sourceId: SOURCE_ID,
            title: "External chapter",
            url: pageUrl(chapter, 1),
            sortKey: Number.POSITIVE_INFINITY
        })
    }
}

describe("the startup placeholder repair keeps what it cannot prove is safe", () => {
    it("with mark-read-on-visit off, a chapter read on the placeholder is read on the real title", async () => {
        mocks.settings = { autoAdd: true, markReadOnVisit: false }
        const stub = stubManga({ lastReadChapterId: `${SOURCE_ID}:manga:/chapter/${uuid(900)}/1:ext:1`, lastReadAt: 3 })
        await seedStub(stub, 50, 2)

        await repairSiteWideStubs()

        const left = (await db.manga.get(stub.id)) !== undefined
        expect(
            left || (await readOnRealTitle(50)),
            "the read is neither on the placeholder nor on the real title"
        ).toBe(true)
    })

    it("a read chapter number typed by hand keeps the placeholder", async () => {
        const stub = stubManga({ lastReadChapterNumber: 12, lastReadAt: 3, updatedAt: 3 })
        await seedStub(stub, 55, 2)

        await repairSiteWideStubs()

        expect((await db.manga.get(stub.id))?.lastReadChapterNumber).toBe(12)
        expect(mocks.resolveChapterUrl).not.toHaveBeenCalled()
    })

    it("a latest chapter number typed by hand keeps the placeholder", async () => {
        const stub = stubManga({ latestChapterNumber: 40, latestChapterAt: 3, updatedAt: 3 })
        await seedStub(stub, 56, 2)

        await repairSiteWideStubs()

        expect((await db.manga.get(stub.id))?.latestChapterNumber).toBe(40)
    })

    it("a retry time far in the future (the clock was ahead) is not waited out forever", async () => {
        const stub = stubManga()
        await seedStub(stub, 52, 2)
        storage.set("siteWideStubRepairKept1", [stub.id])
        storage.set("siteWideStubRepairState1", {
            [stub.id]: { recorded: {}, retryAt: Date.now() + 365 * 24 * 60 * 60_000 }
        })

        await repairSiteWideStubs()

        expect(mocks.resolveChapterUrl).toHaveBeenCalled()
        expect(await db.manga.get(stub.id)).toBeUndefined()
    })

    it("a malformed kept list does not stall the repair on every start", async () => {
        const stub = stubManga()
        await seedStub(stub, 53, 2)
        storage.set("siteWideStubRepairKept1", [stub.id, null])

        await repairSiteWideStubs()

        expect(await db.manga.get(stub.id)).toBeUndefined()
    })

    it("a malformed recorded holder is ignored and the chapter is recorded again", async () => {
        const stub = stubManga()
        await seedStub(stub, 54, 2)
        storage.set("siteWideStubRepairKept1", [stub.id])
        storage.set("siteWideStubRepairState1", {
            [stub.id]: { recorded: { [`${ORIGIN}/chapter/${uuid(54)}`]: {} } }
        })

        await expect(repairSiteWideStubs()).resolves.toBeUndefined()
        expect(await db.manga.get(stub.id)).toBeUndefined()
        expect(await readingSurvives(stub, 54)).toBe(true)
    })

    it("a holder removed and added again between starts without the chapter is not trusted", async () => {
        vi.useFakeTimers({ toFake: ["Date"] })
        try {
            const stub = stubManga()
            await seedUnreadPageTurns(stub, [70, 71])
            mocks.resolveChapterUrl.mockImplementation(async (url: string) => {
                if (url.includes(uuid(71))) throw new Error("offline")
                return resolved(url)
            })
            await repairSiteWideStubs()
            expect(await db.manga.get(stub.id)).toBeDefined()
            expect(await db.chapters.where("mangaId").equals(REAL).count()).toBe(1)

            const realRow = (await db.manga.get(REAL))!
            await db.manga.delete(REAL)
            await db.chapters.where("mangaId").equals(REAL).delete()
            await db.progress.where("mangaId").equals(REAL).delete()
            const { lastReadChapterId: _id, lastReadChapterNumber: _number, lastReadAt: _at, ...unread } = realRow
            await db.manga.put(unread)

            mocks.resolveChapterUrl.mockImplementation(async (url: string) => resolved(url))
            vi.setSystemTime(Date.now() + 7 * 60 * 60_000)
            await repairSiteWideStubs()

            const left = (await db.manga.get(stub.id)) !== undefined
            const onRealTitle = await db.chapters
                .where("mangaId")
                .equals(REAL)
                .filter(row => row.url.includes(uuid(70)))
                .count()
            expect(left || onRealTitle > 0, "chapter 70 is on no title after the placeholder went").toBe(true)
        } finally {
            vi.useRealTimers()
        }
    })

    it("a chapter whose holder a later start finds gone is recorded again before the placeholder goes", async () => {
        vi.useFakeTimers({ toFake: ["Date"] })
        try {
            const stub = stubManga()
            await seedUnreadPageTurns(stub, [60, 61])
            mocks.resolveChapterUrl.mockImplementation(async (url: string) => {
                if (url.includes(uuid(61))) throw new Error("offline")
                return resolved(url)
            })
            await repairSiteWideStubs()
            expect(await db.manga.get(stub.id)).toBeDefined()
            await db.manga.delete(REAL)
            await db.chapters.where("mangaId").equals(REAL).delete()

            mocks.resolveChapterUrl.mockImplementation(async (url: string) => resolved(url))
            vi.setSystemTime(Date.now() + 7 * 60 * 60_000)
            await repairSiteWideStubs()

            expect(await db.manga.get(stub.id)).toBeUndefined()
            const urls = (await db.chapters.where("mangaId").equals(REAL).toArray()).map(row => row.url).sort()
            expect(urls).toEqual([`${ORIGIN}/chapter/${uuid(60)}`, `${ORIGIN}/chapter/${uuid(61)}`])
        } finally {
            vi.useRealTimers()
        }
    })
})
