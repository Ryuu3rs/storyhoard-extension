import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ChapterRecord, SourceLinkRecord } from "@amr/contracts"
import type { LibraryManga } from "../db/database"

// The latest chapter of a title is one thing, whoever writes it: a check, a page, a visit, the reader, AniList, a file
// or the account. What is told of it goes by where the site's list ended last here, not by the number shown.

vi.stubGlobal("browser", fakeBrowser)
const { db } = await import("../db/database")
const library = await import("./library")
const chapters = await import("./chapters")
const backups = await import("./backups")
const titles = await import("./titles")
const { toSyncItem } = await import("../../features/account-sync/account")
const { applyRemoteItem } = await import("../../features/account-sync/account-handlers")
const { recordObservedChapters } = await import("../../features/on-page/observed-chapter-list")

const HOST = "https://reader.example.invalid"
const ID = "demo:manga:night-walker"
type Row = LibraryManga
type More = Partial<Record<keyof Row, unknown>>

const at = (n: number, slug = "night-walker", tag = ""): ChapterRecord => ({
    id: `demo:chapter:${slug}${tag}:${n}`,
    mangaId: ID,
    sourceId: "demo",
    title: `Chapter ${n}`,
    url: `${HOST}/series/${slug}${tag}/chapter-${n}`,
    sortKey: n
})
const upTo = (n: number, slug?: string, tag?: string) => Array.from({ length: n }, (_, i) => at(i + 1, slug, tag))
const plain = (id: string, more: More = {}): Row =>
    ({
        id,
        title: "Night Walker Chronicles",
        normalizedTitle: "night walker chronicles",
        authors: [],
        status: "ongoing",
        sourceId: "demo",
        sourceUrl: `${HOST}/series/night-walker/chapter-50`,
        sourceMangaId: "night-walker",
        mangaUrl: `${HOST}/series/night-walker`,
        addedAt: 100,
        updatedAt: 1000,
        ...more
    }) as Row
const link = (id = ID): SourceLinkRecord => ({
    mangaId: id,
    sourceId: "demo",
    sourceMangaId: "night-walker",
    url: `${HOST}/series/night-walker`,
    addedAt: 1,
    updatedAt: 1
})
const row = async () => (await db.manga.get(ID)) as Row
const held = (n = 50, more: More = {}) => plain(ID, { latestChapterNumber: n, latestChapterId: at(n).id, ...more })
const seed = async (title = held(), rows = upTo(50)) => {
    await db.manga.put(title)
    await db.sourceLinks.put(link(title.id))
    await db.chapters.bulkPut(rows)
}
const type = (latestChapterNumber: number | null) => titles.setChapterNumbers(ID, { latestChapterNumber })
const check = async (list: ChapterRecord[], added = false, latest = list.at(-1)!) => {
    const { latestChapterId: id, latestChapterNumber: number } = await row()
    const { advanced } = await library.applyUpdateCheckResult({
        ...{ mangaId: ID, chapters: list, latest, previousLatestChapterId: id, previousLatestChapterNumber: number },
        ...(added ? { profileListed: true } : {})
    })
    return advanced
}
const pull = async (latestChapterNumber: number | null, latestResetAt?: number) => {
    const mine = toSyncItem(await row())
    const clientUpdatedAt = Date.now() + 5
    await applyRemoteItem({
        ...mine,
        ...{ latestChapterNumber, clientUpdatedAt },
        ...(latestResetAt === undefined ? {} : { latestResetAt })
    } as never)
}

beforeEach(async () => {
    fakeBrowser.reset()
    await Promise.all(db.tables.map(table => table.clear()))
})

describe.each([false, true])("of an added site: %s", added => {
    it("a typed number above the list: the site's new address reaches the title", async () => {
        await seed()
        await type(60)
        expect(await check(upTo(50, "night-walker-2"), added)).toBe(false)
        const { sourceUrl, latestChapterNumber } = await row()
        expect({ sourceUrl, latestChapterNumber }).toEqual({
            sourceUrl: at(50, "night-walker-2").url,
            latestChapterNumber: 60
        })
    })

    it("a typed number, then the list's own number from the account: the next check gives the chapter back", async () => {
        await seed()
        await type(60)
        await pull(50, Date.now() + 5)
        expect((await row()).latestChapterNumber).toBe(50)
        expect(await check(upTo(50), added)).toBe(false)
        expect((await row()).latestChapterId).toBe(at(50).id)
    })

    it("a typed number, then another from the account that is above it: the next chapter is news", async () => {
        await seed()
        await type(60)
        await pull(70)
        expect((await row()).latestChapterNumber).toBe(70)
        expect(await check(upTo(51), added)).toBe(true)
    })

    it.each([
        ["a lower number", [8]],
        ["a lower number twice", [8, 7]],
        ["a lower number that is no chapter", [45.3]],
        ["a lower number, typed over with a higher one", [8, "60"]],
        ["a lower number that is no chapter, typed over with a higher one", [45.3, "60"]]
    ])("%s from the account, then an empty one: the next chapter is news", async (_, numbers) => {
        await seed()
        let clock = Date.now()
        for (const number of numbers)
            if (typeof number === "string") await type(Number(number))
            else await pull(number, (clock += 5))
        await pull(null, clock + 5)
        expect((await row()).latestChapterNumber).toBeUndefined()
        expect(await check(upTo(51), added)).toBe(true)
        expect(await check(upTo(51), added)).toBe(false)
    })

    it("an emptied number, then one from the account: the next chapter is news", async () => {
        await seed()
        await type(null)
        await pull(60, Date.now() + 5)
        expect((await row()).latestChapterNumber).toBe(60)
        expect(await check(upTo(51), added)).toBe(true)
    })

    it("a number from the account above this device's list: the same list leaves it, the next chapter is news", async () => {
        await seed()
        await pull(60)
        const same = { said: await check(upTo(50), added), number: (await row()).latestChapterNumber }
        const next = await check(upTo(51), added)
        expect({ same, next }).toEqual({ same: { said: false, number: 60 }, next: true })
    })

    it("a number from the account that the list then reaches is not told a second time", async () => {
        await seed()
        await pull(52)
        expect(await check(upTo(52), added)).toBe(false)
    })

    it("the number the list ends with, typed back after a lower one, takes the same chapter back", async () => {
        const other = (n: number) => at(n, "a-night-walker")
        await seed(held(), [...upTo(50), other(40), other(50)])
        await type(40)
        await type(50)
        const { latestChapterId, latestWas } = await row()
        expect({ latestChapterId, latestWas }).toEqual({ latestChapterId: at(50).id, latestWas: undefined })
    })

    it("a lower typed number, then the list of a page the reader opens: no new time for a known chapter", async () => {
        await seed()
        await type(40)
        await chapters.putChapters(upTo(50), {
            counted: upTo(50),
            reading: { mangaId: ID, held: false, from: undefined }
        } as never)
        expect((await row()).latestChapterAt).toBeUndefined()
    })

    it("a lower typed number, then the same list on a page: quiet, and the number stays", async () => {
        await seed()
        await type(40)
        expect((await recordObservedChapters({ mangaId: ID, chapters: upTo(50) })).advanced).toBe(false)
        expect((await row()).latestChapterNumber).toBe(40)
    })

    it("a completion by the total: the site's next chapter below it is news", async () => {
        await seed()
        await titles.markCompletedFromAniList(ID, 100, Date.now())
        expect(await check(upTo(50), added)).toBe(false)
        expect(await check(upTo(51), added)).toBe(true)
    })

    it("a typed number that the title keeps when a copy of it is merged in", async () => {
        await seed()
        await type(60)
        const copy = plain("demo:manga:copy", { latestChapterNumber: 45, sourceMangaId: "night-walker" })
        await db.manga.put(copy)
        await library.mergeMangaRecords(ID, [copy.id])
        expect((await row()).latestChapterNumber).toBe(60)
        const same = { said: await check(upTo(50), added), number: (await row()).latestChapterNumber }
        const next = await check(upTo(51), added)
        expect({ same, next }).toEqual({ same: { said: false, number: 60 }, next: true })
    })
})

describe("a file and an undo", () => {
    it("a file's note about the latest is not joined to a latest it does not belong to", async () => {
        await seed()
        await type(60)
        const file = await backups.exportDatabase()
        await db.manga.put(plain(ID, { latestChapterNumber: 60, latestChapterId: at(60).id }) as never)
        await db.chapters.bulkPut(upTo(60))
        await backups.importDatabase(file)
        expect((await row()).latestWas).toBeUndefined()
        expect(await check(upTo(60, "night-walker-2"))).toBe(false)
    })

    it("a typed number of a title whose change of source is undone: the site's next chapter is news", async () => {
        await seed()
        await type(60)
        const point = await backups.createBackup("source-change" as never)
        const there = { ...at(9), id: "other:chapter:9", sourceId: "other", url: "https://other.example.invalid/x/9" }
        await library.switchMangaSource({
            ...{ mangaId: ID, sourceId: "other", chapters: [there], numberingUnreliable: false },
            mangaPatch: { sourceId: "other", latestChapterNumber: 9, latestChapterId: there.id } as never,
            sourceLink: { ...link(), sourceId: "other", sourceMangaId: "x", url: "https://other.example.invalid/x" }
        })
        expect((await row()).latestWas).toBeUndefined()
        await backups.restoreTitleFromBackup(point, ID)
        expect((await row()).latestChapterNumber).toBe(60)
        const same = { said: await check(upTo(50)), number: (await row()).latestChapterNumber }
        const next = await check(upTo(51))
        expect({ same, next }).toEqual({ same: { said: false, number: 60 }, next: true })
    })
})

describe("a wrong chapter at the end of the list", () => {
    it("a chapter that a check found below it is not told by itself, the one after it is", async () => {
        await seed()
        expect(await check([...upTo(50), at(1000)])).toBe(true)
        expect(await check([...upTo(51), at(1000)])).toBe(false)
        expect(await check(upTo(51))).toBe(false)
        expect((await row()).latestChapterNumber).toBe(51)
        expect(await check(upTo(52))).toBe(true)
    })

    it("a chapter that comes out below it after the correction: the real one at its address is told", async () => {
        await seed()
        expect(await check([...upTo(50), at(52)])).toBe(true)
        expect(await check(upTo(50))).toBe(false)
        expect(await check(upTo(51))).toBe(true)
        expect(await check(upTo(52))).toBe(true)
    })

    it("two chapters that come out together with the correction are told", async () => {
        await seed()
        expect(await check([...upTo(50), at(1000)])).toBe(true)
        expect(await check(upTo(52))).toBe(true)
    })

    it("a number typed over it, or sent by the account, does not hide the chapters after the correction", async () => {
        for (const change of [() => type(997), () => type(1003), () => pull(997, Date.now() + 5), () => pull(1003)]) {
            await Promise.all(db.tables.map(table => table.clear()))
            await seed()
            expect(await check([...upTo(50), at(1000)])).toBe(true)
            await change()
            expect(await check(upTo(51))).toBe(true)
        }
    })

    it("the first chapter that comes out together with the correction is told", async () => {
        await seed()
        expect(await check([...upTo(50), at(1000)])).toBe(true)
        expect(await check(upTo(51))).toBe(true)
    })

    it("the first chapter after the correction is told, also when its row was stored from a page before", async () => {
        await seed()
        expect(await check([...upTo(50), at(1000)])).toBe(true)
        await db.chapters.put(at(51))
        expect(await check(upTo(50))).toBe(false)
        expect(await check(upTo(51))).toBe(true)
    })

    it("the same, stored from a page after the correction", async () => {
        await seed()
        expect(await check([...upTo(50), at(1000)])).toBe(true)
        expect(await check(upTo(50))).toBe(false)
        await db.chapters.put(at(51))
        expect(await check(upTo(51))).toBe(true)
    })
})

describe.each([false, true])("what a list says of a chapter that the number was put below (added site: %s)", added => {
    const opened = (n: number) =>
        chapters.trackExternalChapter({
            url: at(n).url,
            sourceId: "demo",
            mangaInfo: { sourceMangaId: "night-walker", mangaUrl: `${HOST}/series/night-walker` }
        })
    const isStamped = async (reads: () => Promise<unknown>) => {
        await db.manga.update(ID, { latestChapterAt: 1 })
        await reads()
        return (await row()).latestChapterAt !== 1
    }
    const LISTS: Record<string, (list: ChapterRecord[]) => Promise<boolean>> = {
        "a check": list => check(list, added),
        "a page": list => isStamped(() => recordObservedChapters({ mangaId: ID, chapters: list })),
        "a list read for the app": async list => {
            const onNew = vi.fn()
            const reading = { mangaId: ID, held: false, from: undefined }
            await chapters.putChapters(list, { counted: list, onNew, reading } as never)
            return onNew.mock.calls.length === 1
        }
    }
    const CHANGES: [string, () => Promise<unknown>][] = [
        ["typed", () => type(50)],
        ["emptied", () => type(null)],
        ["typed on another device", () => pull(50, Date.now() + 5)],
        ["emptied on another device", () => pull(null, Date.now() + 5)],
        ["typed lower, with an older chapter opened after it", () => type(45).then(() => opened(47))]
    ]
    const ways = CHANGES.flatMap(([name, change]) => Object.keys(LISTS).map(by => [name, by, change] as const))

    it.each(ways)("%s, then %s ends below it: the real one at its address is told", async (_, by, change) => {
        await seed(held(50, { lastReadChapterNumber: 5 }))
        expect(await check(upTo(52), added)).toBe(true)
        await change()
        expect(await LISTS[by]!(upTo(50))).toBe(false)
        expect(await LISTS[by]!(upTo(52))).toBe(true)
        expect(await check(upTo(52), added)).toBe(false)
    })

    it.each(ways)("%s, then %s still ends with it: quiet, and the next one is told", async (_, by, change) => {
        await seed(held(50, { lastReadChapterNumber: 5 }))
        expect(await check(upTo(52), added)).toBe(true)
        await change()
        expect(await LISTS[by]!(upTo(52))).toBe(false)
        expect(await LISTS[by]!(upTo(53))).toBe(true)
        expect(await check(upTo(53), added)).toBe(false)
    })
})

describe("a chapter that the reader opens while the title shows a higher number", () => {
    const track = (n: number) =>
        chapters.trackExternalChapter({
            url: at(n).url,
            sourceId: "demo",
            mangaInfo: { sourceMangaId: "night-walker", mangaUrl: `${HOST}/series/night-walker` }
        })
    const capture = async (n: number) =>
        chapters.saveResolvedChapter({ manga: plain(ID), chapter: at(n), sourceLink: link() })
    const NUMBERS: [string, () => Promise<unknown>][] = [
        ["typed", () => type(60)],
        ["typed and checked", () => type(60).then(() => check(upTo(50)))],
        ["AniList's total", () => titles.markCompletedFromAniList(ID, 100, Date.now())],
        ["sent by the account", () => pull(60)],
        // 0.35.3 left the chapter's id beside it.
        ["typed in 0.35.3", () => db.manga.update(ID, { latestChapterNumber: 60 })],
        ["emptied", () => type(null)]
    ]
    const ways = NUMBERS.flatMap(([name, change]) =>
        [track, capture].flatMap(open => [false, true].map(added => [name, open.name, added, change, open] as const))
    )
    it.each(ways)("%s, opened by %s (added site: %s): it is no news, the next one is", async (...way) => {
        const [, , added, change, open] = way
        await seed()
        await change()
        await open(51)
        expect((await row()).latestChapterAt).toBeGreaterThan(0)
        await db.manga.update(ID, { latestChapterAt: 1 })
        await recordObservedChapters({ mangaId: ID, chapters: upTo(51) })
        expect((await row()).latestChapterAt).toBe(1)
        expect(await check(upTo(51), added)).toBe(false)
        expect(await check(upTo(52), added)).toBe(true)
    })

    it("one far above the end of the list says nothing of where the list ends", async () => {
        await seed()
        await type(1100)
        await track(1000)
        expect((await row()).latestWas).toMatchObject({ id: at(50).id, number: 50 })
    })
})

describe("a list that another read has overtaken", () => {
    const checkFrom = async (list: ChapterRecord[], { latestChapterId, latestChapterNumber }: Row) =>
        library.applyUpdateCheckResult({
            ...{ mangaId: ID, chapters: list, latest: list.at(-1)! },
            ...{ previousLatestChapterId: latestChapterId, previousLatestChapterNumber: latestChapterNumber }
        })

    it.each([51, 50])("a check whose list ends at %s sends no lowering to the account", async end => {
        await seed()
        const before = await row()
        await recordObservedChapters({ mangaId: ID, chapters: upTo(52) })
        expect((await checkFrom(upTo(end), before)).advanced).toBe(false)
        const { latestChapterNumber, latestResetAt } = await row()
        expect({ latestChapterNumber, latestResetAt }).toEqual({ latestChapterNumber: 52, latestResetAt: undefined })
        expect(await check(upTo(52))).toBe(false)
        expect(await check(upTo(53))).toBe(true)
    })

    it("a number typed meanwhile does not keep the check from telling", async () => {
        await seed()
        const before = await row()
        await type(60)
        expect((await checkFrom(upTo(51), before)).advanced).toBe(true)
    })

    it("a check with no list leaves the title", async () => {
        await seed()
        const before = await row()
        await recordObservedChapters({ mangaId: ID, chapters: upTo(52) })
        const none = { mangaId: ID, chapters: [], latest: undefined }
        await library.applyUpdateCheckResult({
            ...none,
            ...{ previousLatestChapterId: before.latestChapterId, previousLatestChapterNumber: 50 }
        })
        expect((await row()).latestChapterNumber).toBe(52)
    })
})

describe("a list read for the app of a title that waits for its first one", () => {
    it("is that first one: it tells nothing, and a check tells of the chapter after it", async () => {
        await seed(held(50, { listBaselinePending: true }))
        const onNew = vi.fn()
        const reading = { mangaId: ID, held: false, from: undefined }
        await chapters.putChapters(upTo(51), { counted: upTo(51), onNew, reading } as never)
        expect(onNew).not.toHaveBeenCalled()
        expect(await check(upTo(51), true)).toBe(false)
        expect(await check(upTo(52), true)).toBe(true)
    })
})

describe("a list in two languages", () => {
    it("after the reader changes to the shorter one, its next chapter is news", async () => {
        const [en, fr] = [upTo(50), (n: number) => upTo(n, "night-walker", "-fr")]
        await seed(held(), [...en, ...fr(30)])
        expect(await check([...en, ...fr(30)], false, fr(30).at(-1))).toBe(false)
        expect((await row()).latestChapterNumber).toBe(30)
        expect(await check([...en, ...fr(31)], false, fr(31).at(-1))).toBe(true)
    })
})

describe("a number that was no chapter here from the start", () => {
    // Another device typed it, or 0.35.3 took it from the account and kept no chapter with it.
    it.each([
        ["a title that just came from the account", { listBaselinePending: true }, []],
        ["one that 0.35.3 had listed", {}, upTo(50)]
    ])("%s: an added site's next chapter is told, once", async (_, more, stored) => {
        await seed(held(60, { latestChapterId: undefined, ...more }), stored)
        expect(await check(upTo(50), true)).toBe(false)
        expect(await check(upTo(50), true)).toBe(false)
        expect(await check(upTo(51), true)).toBe(true)
        expect(await check(upTo(51), true)).toBe(false)
        expect((await row()).latestChapterNumber).toBe(60)
        expect(await check(upTo(60), true)).toBe(true)
        expect(await row()).toMatchObject({ latestChapterNumber: 60, latestChapterId: at(60).id })
        expect(await check(upTo(61), true)).toBe(true)
    })

    it("a chapter that a visit raised it to is not one: the list is only short", async () => {
        await seed(held(50), upTo(50))
        expect(await check(upTo(47), true)).toBe(false)
        expect((await row()).latestWas).toBeUndefined()
        expect(await check(upTo(50), true)).toBe(false)
    })
})

describe("a number from the account while a check is under way", () => {
    it("is not taken for news told elsewhere: the check tells of the chapter it read", async () => {
        await seed()
        const { latestChapterId, latestChapterNumber } = await row()
        await pull(52)
        const { advanced } = await library.applyUpdateCheckResult({
            ...{ mangaId: ID, chapters: upTo(52), latest: at(52) },
            ...{ previousLatestChapterId: latestChapterId, previousLatestChapterNumber: latestChapterNumber }
        })
        expect(advanced).toBe(true)
    })
})

describe("a typed number and a page's own list", () => {
    it.each([60, 40, null])("typed %s over 50: chapter 51 on a page is told, the same list is not", async typed => {
        await seed()
        await type(typed)
        const times = async (n: number) => {
            const before = (await row()).latestChapterAt
            await recordObservedChapters({ mangaId: ID, chapters: upTo(n) })
            return (await row()).latestChapterAt !== before
        }
        expect(await times(50)).toBe(false)
        expect(await times(51)).toBe(true)
        expect(await check(upTo(51), true)).toBe(false)
        expect((await row()).latestChapterNumber).toBe(typed === 60 ? 60 : 51)
    })
})

describe("a list that comes back short and then whole", () => {
    it("tells of nothing within a week, and once more after it", async () => {
        const now = vi.spyOn(Date, "now")
        const day = (n: number) => now.mockReturnValue(Date.UTC(2026, 2, 1) + n * 24 * 3_600_000)
        try {
            for (const [back, told] of [
                [6, false],
                [8, true]
            ] as const) {
                await Promise.all(db.tables.map(table => table.clear()))
                await seed()
                day(0)
                expect(await check(upTo(47))).toBe(false)
                expect(await check(upTo(48))).toBe(false)
                day(back)
                expect(await check(upTo(50))).toBe(told)
                expect(await check(upTo(51))).toBe(true)
            }
        } finally {
            now.mockRestore()
        }
    })

    it("a clock that was ahead then does not keep a chapter quiet", async () => {
        await seed(held(47, { latestWas: { id: at(50).id, number: 50, low: 1, at: Date.now() + 3_600_000 } }))
        expect(await check(upTo(50))).toBe(true)
    })

    it("another chapter at the address or under the id of the old one is news", async () => {
        await seed()
        await check(upTo(49))
        expect(await check([...upTo(49), { ...at(50), url: `${HOST}/series/night-walker/chapter-50-redone` }])).toBe(
            true
        )
        await check(upTo(49))
        expect(await check([...upTo(49), at(50, "night-walker", "-redone")])).toBe(true)
    })
})

describe("the other ways a latest moves", () => {
    const opened = (n: number) =>
        chapters.trackExternalChapter({
            url: at(n).url,
            sourceId: "demo",
            mangaInfo: { sourceMangaId: "night-walker", mangaUrl: `${HOST}/series/night-walker` }
        })

    it.each([false, true])("a lower typed number and a chapter opened on the site (added site: %s)", async added => {
        await seed()
        await type(40)
        await opened(45)
        expect((await row()).latestChapterNumber).toBe(45)
        expect(await check(upTo(50), added)).toBe(false)
        expect(await check(upTo(51), added)).toBe(true)
    })

    it("a file that says the title was read further than its list", async () => {
        await seed()
        await library.mergeImportedManga([plain(ID, { lastReadChapterNumber: 60 })], {
            mergeMatches: true,
            raiseProgress: true
        })
        expect(await row()).toMatchObject({ latestChapterNumber: 60, lastReadChapterNumber: 60 })
        expect((await row()).latestChapterId).toBeUndefined()
        expect(await check(upTo(50))).toBe(false)
        expect((await row()).latestChapterNumber).toBe(60)
    })

    it("a visited chapter whose row is joined with the listed one", async () => {
        const visit = { ...at(50), id: `${ID}:ext:ch-50`, url: `${HOST}/series/night-walker/chapter-50/` }
        await seed(held(50, { latestChapterId: visit.id }), [...upTo(49), visit])
        await type(40)
        expect((await row()).latestWas).toMatchObject({ id: visit.id, number: 50, left: 40 })
        expect(await check(upTo(50), true)).toBe(false)
        expect(await row()).toMatchObject({ latestChapterNumber: 40, latestWas: { id: at(50).id } })
        expect(await check(upTo(51), true)).toBe(true)
    })

    it("a source linked by hand starts anew", async () => {
        await seed()
        await type(60)
        await chapters.linkMangaToUrl(ID, { latestChapterNumber: 9, latestChapterId: at(9).id }, link())
        expect((await row()).latestWas).toBeUndefined()
    })
})

describe("a chapter that its site gives another number under the same id", () => {
    const list = (last: number, more: ChapterRecord[] = []) => [...upTo(49), { ...at(50), sortKey: last }, ...more]
    const ways: Record<string, (list: ChapterRecord[]) => Promise<unknown>> = {
        "an update check": list => check(list),
        "the app reading the list": list => chapters.putChapters(list, { counted: list }),
        "opening it": list => {
            const { id, title, normalizedTitle, authors, status, addedAt } = held()
            const manga = { id, title, normalizedTitle, authors, status, addedAt, updatedAt: Date.now() }
            return chapters.saveResolvedChapter({ manga, chapter: list.at(-1)!, sourceLink: link() })
        }
    }
    it.each(Object.keys(ways).flatMap(way => [50.5, 49.5].map(last => [way, last] as const)))(
        "%s, now %s: the latest has it too, and only the next chapter is news",
        async (way, last) => {
            await seed(held(50, { latestChapterAt: 7 }))
            for (let i = 0; i < 2; i++) await ways[way]!(list(last))
            const { latestResetAt, ...title } = await row()
            expect(title).toMatchObject({ latestChapterNumber: last, latestChapterId: at(50).id, latestChapterAt: 7 })
            // The site corrected it, so a lower number is lowered on the other devices as well.
            expect(latestResetAt !== undefined).toBe(last < 50)
            expect(await check(list(last))).toBe(false)
            expect(await check(list(last, [at(51)]))).toBe(true)
            expect(await check(list(last, [at(51)]))).toBe(false)
            expect((await row()).latestChapterNumber).toBe(51)
        }
    )

    it("behind a typed number: the end of the list has it, and only the next chapter is news", async () => {
        await seed()
        await type(60)
        expect(await check(list(50.5))).toBe(false)
        expect(await row()).toMatchObject({ latestChapterNumber: 60, latestWas: { id: at(50).id, number: 50.5 } })
        expect(await check(list(50.5, [at(51)]))).toBe(true)
        expect(await check(list(50.5, [at(51)]))).toBe(false)
    })
})

// The first list says what came out before the title was added, wherever the chapter it was opened at stands in it.
describe("the first list of a title that was opened at an address without a number", () => {
    const opened = {
        ...at(20),
        ...{ id: "demo:chapter:night-walker:9475020", url: `${HOST}/series/night-walker/chapter/9475020` },
        sortKey: Number.POSITIVE_INFINITY
    }
    const list = (end: number) => upTo(end).map(row => (row.sortKey === 20 ? { ...row, url: opened.url } : row))
    const ways: Record<string, (list: ChapterRecord[]) => Promise<unknown>> = {
        "an update check": list => check(list, true),
        "the app reading the list": list => chapters.putChapters(list, { counted: list, foldVisits: true }),
        "a page": list => recordObservedChapters({ mangaId: ID, chapters: list })
    }
    it.each(
        Object.keys(ways).flatMap(way =>
            [undefined, 5, 60].flatMap(typed => [30, 15].map(end => [way, typed, end] as const))
        )
    )("%s, with %s typed, of %s chapters: only what comes out after it is news", async (way, typed, end) => {
        await seed(plain(ID, { latestChapterId: opened.id }), [opened])
        if (typed) await type(typed)
        for (let i = 0; i < 2; i++) await ways[way]!(list(end))
        expect((await row()).latestChapterAt).toBeUndefined()
        expect((await row()).latestChapterNumber).toBe(Math.max(end, typed === 60 ? 60 : 0))
        expect(await check(list(end), true)).toBe(false)
        expect(await check(list(end + 1), true)).toBe(true)
        expect(await check(list(end + 1), true)).toBe(false)
    })
})

// The site's own list, where the row of a chapter goes by its number.
describe("a chapter that its site gives another number at the same address", () => {
    const page = `${HOST}/series/night-walker/chapter/9475050`
    const last = (number: number, url = page) => ({ ...at(number), url })
    const list = (...end: ChapterRecord[]) => [...upTo(48), ...end]
    const read = { lastReadChapterNumber: 50, lastReadChapterId: at(50).id }
    const start = async (more: More = {}, url = page) => {
        await seed(held(50, { latestChapterAt: 7, ...read, ...more }), list(last(50, url)))
        await db.progress.put({
            ...{ chapterId: at(50).id, mangaId: ID, pageIndex: 1, pageCount: 1 },
            ...{ completed: true, updatedAt: 500 }
        })
    }
    const rowsAt = async (url = page) => (await db.chapters.toArray()).filter(row => row.url === url)
    const ways: [string, (list: ChapterRecord[]) => Promise<boolean>][] = [
        ["an update check", list => check(list, true)],
        [
            "the app reading the list",
            async list => {
                const onNew = vi.fn()
                await chapters.putChapters(list, { counted: list, foldVisits: true, onNew })
                return onNew.mock.calls.length > 0
            }
        ]
    ]

    describe.each(ways)("%s", (_, take) => {
        it.each([
            [50.5, 50.5],
            [51, 51],
            [60, 50],
            [49.5, 50],
            [49, 50]
        ])(
            "now %s: row, latest and reading go along, read to %s, and only the next is news",
            async (number, readTo) => {
                await start()
                for (let i = 0; i < 2; i++) expect(await take(list(last(number)))).toBe(false)
                const { id } = at(number)
                expect(await rowsAt()).toMatchObject([{ id, sortKey: number }])
                expect(await db.progress.toArray()).toMatchObject([{ chapterId: id, completed: true }])
                const { latestResetAt, ...title } = await row()
                expect(title).toMatchObject({ latestChapterNumber: number, latestChapterId: id, latestChapterAt: 7 })
                expect(title).toMatchObject({ lastReadChapterNumber: readTo, lastReadChapterId: id })
                expect(latestResetAt).toBeUndefined()
                const next = Math.floor(number) + 1
                expect(await take(list(last(number), at(next)))).toBe(true)
                expect(await take(list(last(number), at(next)))).toBe(false)
                expect((await row()).latestChapterNumber).toBe(next)
            }
        )

        it("back and forth: one row, and nothing is news", async () => {
            await start()
            for (const number of [50.5, 50, 50.5, 49.5, 50]) {
                expect(await take(list(last(number)))).toBe(false)
                expect(await rowsAt()).toMatchObject([{ sortKey: number }])
                expect((await row()).latestChapterNumber).toBe(number)
            }
        })

        it("behind a typed number: the end of the list goes along", async () => {
            await start()
            await type(60)
            expect(await take(list(last(50.5)))).toBe(false)
            expect(await row()).toMatchObject({
                latestChapterNumber: 60,
                latestWas: { id: at(50.5).id, number: 50.5, left: 60 }
            })
            expect(await check(list(last(50.5), at(51)), true)).toBe(true)
        })

        it("after the reader set the title back: it stays there", async () => {
            await start({ lastReadChapterNumber: 3, lastReadChapterId: at(3).id, progressResetAt: 900 })
            await take(list(last(50.5)))
            expect(await row()).toMatchObject({ lastReadChapterNumber: 3, lastReadChapterId: at(3).id })
        })

        it("while another chapter has the old number: that one came out, and it is news", async () => {
            await start()
            expect(await take(list(last(50, `${page}1`), last(50.5)))).toBe(true)
            expect(await rowsAt()).toMatchObject([{ sortKey: 50.5 }])
            expect(await rowsAt(`${page}1`)).toMatchObject([{ sortKey: 50 }])
        })

        it("whose address says the old number: the row keeps it", async () => {
            const { url } = at(50)
            await start({}, url)
            await take(list(last(51, url)))
            expect((await rowsAt(url)).map(row => row.sortKey)).toEqual([50, 51])
            expect(await row()).toMatchObject(read)
        })
    })
})

describe("a copy whose latest chapter stands under a wrong number", () => {
    const copyOf = async (number: number, url: string) => {
        const id = `detected:reader.example.invalid:manga:night-walker`
        const last = { ...at(number), id: `${id}:ext:ch-${number}`, mangaId: id, url }
        await db.manga.put(plain(id, { latestChapterNumber: number, latestChapterId: last.id }))
        await db.chapters.put(last)
        return id
    }

    it.each([
        ["down to the chapter the title has at its address", 50.2024, at(50).url, 50],
        ["not at all when it is a chapter the title does not have", 51, at(51).url, 51]
    ])("merged in, the latest goes %s", async (_, number, url, expected) => {
        await seed()
        await library.mergeMangaRecords(ID, [await copyOf(number, url)])
        const { latestChapterNumber, latestChapterId } = await row()
        expect(latestChapterNumber).toBe(expected)
        expect(await db.chapters.get(latestChapterId!)).toMatchObject({ mangaId: ID, sortKey: expected, url })
        expect(await check(upTo(expected))).toBe(false)
        expect(await check(upTo(expected + 1))).toBe(true)
    })

    it("and the series at a new address: number and row stay together", async () => {
        await seed(held(50.2024, { latestChapterId: at(50.2024).id }), [...upTo(49), at(50.2024)])
        const moved = { ...(await row()), id: `${ID}-2`, sourceMangaId: "night-walker-2" }
        await library.moveMangaToNewAddress(ID, moved, link(moved.id))
        const { latestChapterNumber, latestChapterId } = (await db.manga.get(moved.id))!
        expect(await db.chapters.get(latestChapterId!)).toMatchObject({
            mangaId: moved.id,
            sortKey: latestChapterNumber
        })
    })
})

describe("a record that makes no sense", () => {
    it.each([null, 7, "x", {}, { at: "x" }, { id: 1, number: "50", low: null, at: 0 }])(
        "%j in a file costs no title and no chapter",
        async latestWas => {
            await seed()
            const file = JSON.parse(JSON.stringify(await backups.exportDatabase()))
            const saved = file.manga ?? file.data.manga
            saved[0].latestWas = latestWas
            await Promise.all(db.tables.map(table => table.clear()))
            await backups.importDatabase(file)
            expect(await row()).toMatchObject({ latestChapterNumber: 50, latestChapterId: at(50).id })
            expect(await check(upTo(50))).toBe(false)
            expect(await check(upTo(51))).toBe(true)
        }
    )
})

describe("titles of 0.35.3", () => {
    it("a merge left the id on a lower chapter: the number it shows is not news", async () => {
        await seed(held(52, { latestChapterId: at(50).id }))
        expect(await check(upTo(52))).toBe(false)
    })

    it("completed by the total while the list ended lower: the same list is quiet and the number stays", async () => {
        await seed(held(100, { latestChapterId: at(50).id, lastReadChapterNumber: 100, status: "completed" }))
        expect(await check(upTo(50))).toBe(false)
        expect((await row()).latestChapterNumber).toBe(100)
    })
})

it("a built-in site whose list comes back in steps: a chapter below the last one, read long ago, is not told", async () => {
    // The site has no chapter 119.
    const whole = [...upTo(118), at(120)]
    const read = { lastReadChapterNumber: 120, lastReadChapterId: at(120).id, lastReadAt: 50 }
    await seed(held(120, read), whole)
    const mark = { mangaId: ID, pageIndex: 0, pageCount: 1, completed: true, updatedAt: 50 }
    await db.progress.bulkPut([118, 120].map(n => ({ ...mark, chapterId: at(n).id })))
    const told = []
    for (const list of [upTo(90), upTo(110), upTo(118), whole, [...whole, at(121)]]) told.push(await check(list))
    expect(told).toEqual([false, false, false, false, true])
})
