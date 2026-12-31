import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { storageReturnsCopies } from "./test-support/fake-storage"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ChapterRecord, SourceLinkRecord } from "@amr/contracts"
import type { LibraryManga } from "./core/db/database"
import { _resetProtectedStoreForTests } from "./core/protected-store"

// The read chapter's link always belongs to the read number, through every path that merges, moves or
// captures a title, and only links the account would store are kept.

vi.stubGlobal("browser", fakeBrowser)
storageReturnsCopies()
const fetchMock = vi.fn<typeof fetch>()
vi.stubGlobal("fetch", fetchMock)

const { db } = await import("./core/db/database")
const { rekeyManga, mergeImportedManga, mergeMangaRecords } = await import("./core/repositories/library")
const { saveResolvedChapter } = await import("./core/repositories/chapters")
const { markCompletedFromAniList } = await import("./core/repositories/titles")
const { saveProgress } = await import("./core/repositories/progress")
const { toSyncItem } = await import("./features/account-sync/account")
const { applyRemoteItem } = await import("./features/account-sync/account-handlers")
const { libraryHandlers } = await import("./features/library/handlers")
const { migrateLegacyImport } = await import("./features/imports/legacy-import")
const { isChapterLink, MAX_CHAPTER_LINK } = await import("./core/chapter-link")

const ctx = { sender: {} as never }
const HOST = "https://reader.example.invalid"

const title = (id: string, extra: Partial<LibraryManga> = {}): LibraryManga => ({
    id,
    title: "Night Walker",
    normalizedTitle: "night walker",
    authors: [],
    status: "ongoing",
    sourceId: "demo",
    sourceUrl: `${HOST}/series/night-walker`,
    addedAt: 1,
    updatedAt: 1,
    ...extra
})

const chapter = (mangaId: string, n: number, url = `${HOST}/night-walker/${n}`): ChapterRecord =>
    ({
        id: `${mangaId}:chapter:${n}`,
        mangaId,
        sourceId: "demo",
        title: `Chapter ${n}`,
        url,
        sortKey: n
    }) as ChapterRecord

const link = (mangaId: string): SourceLinkRecord =>
    ({
        mangaId,
        sourceId: "demo",
        url: `${HOST}/series/night-walker`,
        addedAt: 1,
        updatedAt: 1
    }) as SourceLinkRecord

const resume = async (mangaId: string) =>
    (await libraryHandlers["chapter:resume"]!({ type: "chapter:resume", mangaId } as never, ctx)) as {
        url?: string
    }

beforeEach(async () => {
    _resetProtectedStoreForTests()
    fakeBrowser.reset()
    fetchMock.mockReset()
    await Promise.all([
        db.manga.clear(),
        db.chapters.clear(),
        db.progress.clear(),
        db.sourceLinks.clear(),
        db.syncShadow.clear(),
        db.historyEvents.clear()
    ])
})

describe("link pairing: rekeyManga merging into a row that already exists", () => {
    // A moved series (features/sources/moved-series.ts moveTitle spreads the old row, link included) whose new
    // address already holds a copy that is read further. rekeyManga maxes the number but keeps `next`'s link.
    it("never pairs the merged read number with the other copy's chapter link", async () => {
        const U5 = `${HOST}/night-walker/5`
        const U9 = `${HOST}/night-walker/9`
        await db.manga.put(title("demo:manga:new", { lastReadChapterNumber: 9, lastReadChapterUrl: U9 }))
        await db.manga.put(title("demo:manga:old", { lastReadChapterNumber: 5, lastReadChapterUrl: U5 }))
        const old = (await db.manga.get("demo:manga:old"))!

        await rekeyManga("demo:manga:old", { ...old, id: "demo:manga:new" }, link("demo:manga:new"))

        const row = (await db.manga.get("demo:manga:new"))!
        expect(row.lastReadChapterNumber).toBe(9)
        // Observed: the chapter-5 link now sits next to read number 9.
        expect(row.lastReadChapterUrl === U9 || row.lastReadChapterUrl === undefined).toBe(true)
        // The account would receive number 9 with chapter 5's address, and Resume here opens chapter 5.
        expect(toSyncItem(row).lastReadChapterUrl).not.toBe(U5)
        expect((await resume("demo:manga:new")).url).not.toBe(U5)
    })

    it("also when the existing copy had no link of its own", async () => {
        const U5 = `${HOST}/night-walker/5`
        await db.manga.put(title("demo:manga:new", { lastReadChapterNumber: 9 }))
        await db.manga.put(title("demo:manga:old", { lastReadChapterNumber: 5, lastReadChapterUrl: U5 }))
        const old = (await db.manga.get("demo:manga:old"))!

        await rekeyManga("demo:manga:old", { ...old, id: "demo:manga:new" }, link("demo:manga:new"))

        const row = (await db.manga.get("demo:manga:new"))!
        expect(row.lastReadChapterNumber).toBe(9)
        expect(row.lastReadChapterUrl).toBeUndefined()
    })
})

describe("link pairing: an id-sized chapter number refused by the guard", () => {
    // stripIdSizedNumbersOnUpdate keeps the old read number, but chapterLinkOnUpdate lets the link that came
    // with the refused number through, so read number 5 is paired with the address of another chapter.
    it("does not store the refused chapter's link next to the number that was kept", async () => {
        const U5 = `${HOST}/night-walker/5`
        const poison = `${HOST}/night-walker/chapter-664275`
        await db.manga.put(title("t", { lastReadChapterNumber: 5, lastReadChapterUrl: U5 }))
        await db.chapters.put({ ...chapter("t", 664275, poison), id: "t:chapter:poison" })

        await saveProgress({
            mangaId: "t",
            chapterId: "t:chapter:poison",
            pageIndex: 0,
            pageCount: 1,
            completed: true,
            updatedAt: 100
        })

        const row = (await db.manga.get("t"))!
        expect(row.lastReadChapterNumber).toBe(5)
        expect(row.lastReadChapterUrl).not.toBe(poison)
    })
})

describe("Resume: a read number pulled from the account with its link", () => {
    // The motivating case of the feature: another device read further, this device holds no row for that
    // chapter. A device that has read the title itself keeps lastReadChapterId on its own older row, and
    // chapter:resume falls back to that row before it ever looks at the synced link.
    it("opens the synced link, not the stale lower chapter this device read last", async () => {
        const U9 = `${HOST}/night-walker/9`
        await db.manga.put(title("t", { updatedAt: 10 }))
        await db.chapters.bulkPut([chapter("t", 4), chapter("t", 5)])
        await saveProgress({
            mangaId: "t",
            chapterId: "t:chapter:5",
            pageIndex: 0,
            pageCount: 1,
            completed: true,
            updatedAt: 10
        })
        expect(await db.manga.get("t")).toMatchObject({ lastReadChapterNumber: 5, lastReadChapterId: "t:chapter:5" })

        const pulled = {
            ...toSyncItem((await db.manga.get("t"))!),
            lastReadChapterNumber: 9,
            lastReadChapterUrl: U9,
            lastReadAt: 500,
            clientUpdatedAt: 500
        }
        await applyRemoteItem(pulled)

        const row = (await db.manga.get("t"))!
        expect(row).toMatchObject({ lastReadChapterNumber: 9, lastReadChapterUrl: U9 })
        // Observed: the stale lastReadChapterId (chapter 5) wins over the link for chapter 9.
        expect((await resume("t")).url).toBe(U9)
    })
})

describe("saveResolvedChapter (every chapter capture)", () => {
    const capture = (n: number) =>
        saveResolvedChapter({
            manga: {
                id: "t",
                title: "Night Walker",
                normalizedTitle: "night walker",
                authors: [],
                status: "ongoing",
                addedAt: 1,
                updatedAt: 2
            } as never,
            chapter: chapter("t", n),
            sourceLink: link("t")
        })

    it("keeps the read chapter's link when the read number does not change", async () => {
        const U5 = `${HOST}/night-walker/5`
        await db.manga.put(
            title("t", { lastReadChapterNumber: 5, lastReadChapterUrl: U5, lastReadChapterId: "t:chapter:5" })
        )
        // Revisiting an earlier chapter: capture writes the row back without the link.
        await capture(3)
        const row = (await db.manga.get("t"))!
        expect(row.lastReadChapterNumber).toBe(5)
        expect(row.lastReadChapterUrl).toBe(U5)
    })
})

describe("mergeMangaRecords", () => {
    it("keeps the primary's own clocks", async () => {
        await db.manga.put(
            title("p", {
                readingStatus: "paused",
                readingStatusUpdatedAt: 700,
                progressResetAt: 600,
                displayTitle: "X"
            })
        )
        await db.manga.put(title("l"))
        const merged = await mergeMangaRecords("p", ["l"])
        expect(merged).toMatchObject({ readingStatusUpdatedAt: 700, progressResetAt: 600, displayTitle: "X" })
    })

    it("brings the loser's link with the read number it takes from the loser", async () => {
        const L9 = `${HOST}/night-walker/9`
        await db.manga.put(title("p", { lastReadChapterNumber: 5, lastReadChapterUrl: `${HOST}/night-walker/5` }))
        await db.manga.put(title("l", { lastReadChapterNumber: 9, lastReadChapterUrl: L9 }))
        await mergeMangaRecords("p", ["l"])
        const row = (await db.manga.get("p"))!
        expect(row.lastReadChapterNumber).toBe(9)
        // Never mispaired (the hook clears the primary's chapter-5 link), but the loser's matching link is lost.
        expect(row.lastReadChapterUrl).toBe(L9)
    })
})

describe("saveProgress and library:numbers keep the clocks", () => {
    it("saveProgress keeps stamps and display overrides", async () => {
        await db.manga.put(
            title("t", {
                readingStatusUpdatedAt: 700,
                progressResetAt: 600,
                latestResetAt: 650,
                displayTitle: "X",
                displayCoverUrl: "https://covers.example.invalid/c.jpg"
            })
        )
        await db.chapters.put(chapter("t", 3))
        await saveProgress({
            mangaId: "t",
            chapterId: "t:chapter:3",
            pageIndex: 0,
            pageCount: 1,
            completed: true,
            updatedAt: 100
        })
        expect(await db.manga.get("t")).toMatchObject({
            readingStatusUpdatedAt: 700,
            progressResetAt: 600,
            latestResetAt: 650,
            displayTitle: "X",
            displayCoverUrl: "https://covers.example.invalid/c.jpg"
        })
    })

    it("library:numbers keeps stamps and display overrides", async () => {
        await db.manga.put(
            title("t", { readingStatusUpdatedAt: 700, latestResetAt: 650, displayTitle: "X", lastReadChapterNumber: 2 })
        )
        await libraryHandlers["library:numbers"]!(
            { type: "library:numbers", mangaId: "t", lastReadChapterNumber: 4 } as never,
            ctx
        )
        expect(await db.manga.get("t")).toMatchObject({
            readingStatusUpdatedAt: 700,
            latestResetAt: 650,
            displayTitle: "X",
            lastReadChapterNumber: 4
        })
    })
})

describe("a read number that is not from reading", () => {
    // Another device gets the number and the link through the account, and none of the chapters.
    const numbers = (more: object) =>
        libraryHandlers["library:numbers"]!({ type: "library:numbers", mangaId: "t", ...more } as never, ctx)
    const linkOf = async () => (await db.manga.get("t"))!.lastReadChapterUrl

    beforeEach(async () => {
        await db.manga.put(title("t", { lastReadChapterNumber: 2, lastReadChapterUrl: `${HOST}/night-walker/2` }))
        await db.chapters.bulkPut([2, 18, 18.2].map(n => chapter("t", n)))
    })

    it("brings the link of the chapter with Caught up", async () => {
        const read = { lastReadChapterNumber: 18.2, lastReadChapterId: "t:chapter:18.2" }
        await numbers({ ...read, forwardOnly: true })
        expect(await db.manga.get("t")).toMatchObject({ ...read, lastReadChapterUrl: `${HOST}/night-walker/18.2` })
    })

    it("brings it when it is typed, and none for a chapter that is not stored", async () => {
        await numbers({ lastReadChapterNumber: 18 })
        expect(await linkOf()).toBe(`${HOST}/night-walker/18`)
        await numbers({ lastReadChapterNumber: 17 })
        expect(await linkOf()).toBeUndefined()
    })

    it("brings no link to a site the title was moved away from", async () => {
        await db.chapters.put({ ...chapter("t", 20, "https://left.example.invalid/night-walker/20"), sourceId: "left" })
        await numbers({ lastReadChapterNumber: 20 })
        expect(await linkOf()).toBeUndefined()
    })

    describe("with two chapters of that number", () => {
        const [first, second] = ["es", "en"].map(language => ({
            ...chapter("t", 20, `${HOST}/${language}/night-walker/20`),
            ...{ id: `t:${language}:20`, language }
        }))
        const read = async () => {
            const { lastReadChapterId: id, lastReadChapterUrl: url } = (await db.manga.get("t"))!
            return { id, url }
        }
        const secondRead = { id: second!.id, url: second!.url }
        beforeEach(() => db.chapters.bulkPut([first!, second!]))

        it("takes id and address of the one that was sent", async () => {
            await numbers({ lastReadChapterNumber: 20, lastReadChapterId: second!.id, forwardOnly: true })
            expect(await read()).toEqual(secondRead)
            expect(toSyncItem((await db.manga.get("t"))!).lastReadChapterUrl).toBe(second!.url)
        })

        it.each([{ lastReadChapterId: second!.id }, { lastReadChapterUrl: second!.url }])(
            "keeps the one that was read when the number stays: %j",
            async known => {
                await db.manga.put(title("t", { lastReadChapterNumber: 20, ...known }))
                await numbers({ lastReadChapterNumber: 20 })
                expect(await read()).toEqual(secondRead)
            }
        )

        it("takes both from the site the title is on", async () => {
            const left = { ...first!, sourceId: "left", url: "https://left.example.invalid/night-walker/20" }
            await db.chapters.put(left)
            await numbers({ lastReadChapterNumber: 20 })
            expect(await read()).toEqual(secondRead)
            await db.manga.put(title("t", { lastReadChapterNumber: 2 }))
            await markCompletedFromAniList("t", 20, 500)
            expect(await read()).toEqual(secondRead)
        })
    })

    it("brings it when a file says the title was read further", async () => {
        const raise = (n: number) =>
            mergeImportedManga([title("t", { lastReadChapterNumber: n })], { mergeMatches: true, raiseProgress: true })
        await raise(18.2)
        expect(await db.manga.get("t")).toMatchObject({
            lastReadChapterId: "t:chapter:18.2",
            lastReadChapterUrl: `${HOST}/night-walker/18.2`
        })
        await raise(19)
        expect(await linkOf()).toBeUndefined()
    })

    it("brings it when AniList says the series is finished", async () => {
        await db.chapters.put(chapter("t", 20))
        await markCompletedFromAniList("t", 20, 500)
        expect(await linkOf()).toBe(`${HOST}/night-walker/20`)
    })

    it("brings it from a backup of the old app", () => {
        const l = `${HOST}/night-walker/18.2`
        const mangas = [{ n: "Night Walker", u: `${HOST}/series/night-walker`, l, cn: { name: "Chapter 18.2" } }]
        const { envelope } = migrateLegacyImport({ mangas })
        expect((envelope as { data: { manga: LibraryManga[] } }).data.manga).toMatchObject([
            { lastReadChapterNumber: 18.2, lastReadChapterUrl: l }
        ])
    })
})

describe("link input boundaries", () => {
    // The server (weeb-ltd lib/sync/v2.ts chapterUrl, zod 4.6.7) checks max(2000) on the raw string, then
    // URL-parses the trimmed string, then requires ^https?://. Mirrored here to compare.
    const serverTakes = (u: string) => {
        if (u.length > 2000) return false
        const trimmed = u.trim()
        try {
            new URL(trimmed)
        } catch {
            return false
        }
        return /^https?:\/\//i.test(trimmed.replace(/[\t\n\r]/g, ""))
    }

    it("never accepts a link the server would refuse", () => {
        const corpus = [
            `${HOST}/c1`,
            "HTTP://reader.example.invalid/c1",
            "javascript:alert(1)",
            "data:text/html,x",
            "/relative/c1",
            "//reader.example.invalid/c1",
            "https:reader.example.invalid/c1",
            "https:/reader.example.invalid/c1",
            "  https://reader.example.invalid/c1",
            "https://reader.example.invalid/c1  ",
            "https://reader.example.invalid/c\t1",
            "https://exa mple.invalid/c1",
            "https://例え.example.invalid/c1",
            "https://xn--r8jz45g.example.invalid/c1",
            "https://reader.example.invalid:99999/c1",
            "https://[::1]/c1",
            "https://",
            `https://reader.example.invalid/${"a".repeat(MAX_CHAPTER_LINK - 34)}`,
            `https://reader.example.invalid/${"a".repeat(MAX_CHAPTER_LINK)}`,
            "https://reader.example.invalid/c1 ",
            "https://reader.example.invalid/c1　"
        ]
        const clientOnly = corpus.filter(u => isChapterLink(u) && !serverTakes(u))
        expect(clientOnly).toEqual([])
    })

    // Postgres text refuses a NUL byte. The URL parser percent-encodes it, so both the extension and the
    // server's zod check accept the raw string, and the server would try to store it as is.
    it("refuses a link that carries a NUL or other control character", () => {
        expect(isChapterLink("https://reader.example.invalid/c1\u0000x")).toBe(false)
    })
})
