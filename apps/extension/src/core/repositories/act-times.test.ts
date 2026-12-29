import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../db/database"

vi.stubGlobal("browser", fakeBrowser)

const { db, healFutureUpdatedAt } = await import("../db/database")
const titles = await import("./titles")
const library = await import("./library")
const { linkMangaToUrl } = await import("./chapters")
const { saveProgress } = await import("./progress")
const { mergeSyncedManga, setTimesBack } = await import("./shadows")
const { createBackup, exportDatabase, importDatabase, restoreTitleFromBackup } = await import("./backups")
const { allPutBack, latestPlaced, standingPutBack, standingTimes } = await import("./act-times")

const HOST = "https://reader.example.invalid"
const T0 = 1_800_000_000_000

const title = (id: string, more: Partial<LibraryManga> = {}): LibraryManga => ({
    id,
    title: `Title ${id}`,
    normalizedTitle: `title ${id}`,
    authors: [],
    status: "ongoing",
    sourceId: "site-a",
    sourceMangaId: id,
    sourceUrl: `${HOST}/${id}/1`,
    mangaUrl: `${HOST}/${id}`,
    addedAt: 1000,
    updatedAt: 1000,
    ...more
})

const actsOf = async (id: string) => (await db.manga.get(id))?.actedAt
const link = (mangaId: string, at: number) => ({
    mangaId,
    sourceId: "site-b",
    sourceMangaId: "9",
    url: "https://other.example.invalid/9",
    addedAt: at,
    updatedAt: at
})
const moved = { sourceId: "site-b", sourceMangaId: "9", mangaUrl: "https://other.example.invalid/9" }
const switched = (mangaId: string, at: number) => ({
    mangaId,
    sourceId: "site-b",
    chapters: [],
    mangaPatch: { ...moved, updatedAt: at },
    numberingUnreliable: false,
    sourceLink: link(mangaId, at)
})

beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: T0 })
    fakeBrowser.reset()
    await Promise.all(db.tables.map(table => table.clear()))
    await db.manga.put(title("x"))
})

describe("when the reader gave a title its values", () => {
    it.each<[string, () => Promise<unknown>, Record<string, number>]>([
        ["a rating", () => titles.setRating("x", 4), { rating: T0 }],
        ["a rating taken off", () => titles.setRating("x", 0), { rating: T0 }],
        ["a note", () => library.setMangaNote("x", "mine"), { notes: T0 }],
        ["tags", () => titles.changeCategories("x", { add: ["a"] }), { categories: T0 }],
        ["on hold", () => titles.setOnHold("x", true), { onHold: T0 }],
        ["adult", () => titles.setNsfw("x", true), { nsfw: T0 }],
        ["tracked by hand", () => titles.setManualTracking("x", true), { manualTracking: T0 }],
        [
            "reading settings",
            () => titles.setReadingPrefs("x", { pageFit: "width", pageWidthPct: undefined }),
            { pageFit: T0, pageWidthPct: T0 }
        ],
        ["a picked site", () => library.switchMangaSource(switched("x", T0)), { source: T0, manualTracking: T0 }],
        [
            "a site by its address",
            () => linkMangaToUrl("x", { ...moved, updatedAt: T0 }, link("x", T0)),
            { source: T0, manualTracking: T0 }
        ]
    ])("notes the time of %s", async (_, act, times) => {
        await act()
        expect(await actsOf("x")).toEqual(times)
    })

    it("keeps the times of other values", async () => {
        await titles.setRating("x", 4)
        vi.setSystemTime(T0 + 5)
        await library.setMangaNote("x", "mine")
        expect(await actsOf("x")).toEqual({ rating: T0, notes: T0 + 5 })
    })

    it("notes the last time a chapter was read, an earlier one too", async () => {
        const read = (chapterId: string, updatedAt: number) =>
            saveProgress({ mangaId: "x", chapterId, pageIndex: 0, pageCount: 1, completed: true, updatedAt } as never)
        await read("c1", T0)
        await read("c0", T0 - 50)
        expect(await actsOf("x")).toEqual({ read: T0 })
    })

    it("has no time for a site that was found, nor for one of the values the account gave", async () => {
        await titles.setRating("x", 4)
        await library.switchMangaSource({ ...switched("x", T0), found: true })
        await mergeSyncedManga("x", { clientId: "x" } as never, () => ({ rating: 2 }))
        expect(await actsOf("x")).toEqual({})
    })

    it("stays with each value when a change of site is undone, which is one too", async () => {
        await titles.setRating("x", 4)
        await saveProgress({
            mangaId: "x",
            chapterId: "c1",
            pageIndex: 0,
            pageCount: 1,
            completed: true,
            updatedAt: T0
        } as never)
        const point = await createBackup("pre-source-change")
        vi.setSystemTime(T0 + 50)
        await library.switchMangaSource(switched("x", T0 + 50))
        vi.setSystemTime(T0 + 90)
        expect(await restoreTitleFromBackup(point, "x")).toBe(true)
        const times = { rating: T0, read: T0, source: T0 + 90, manualTracking: T0 + 90 }
        expect(await db.manga.get("x")).toMatchObject({ sourceId: "site-a", rating: 4, actedAt: times })
    })

    it("never leaves this device in a file, and stays when a file is merged into the library", async () => {
        await titles.setRating("x", 4)
        const file = await exportDatabase()
        expect(JSON.stringify(file)).not.toContain("actedAt")
        await importDatabase(file)
        expect(await actsOf("x")).toEqual({ rating: T0 })
    })

    it("goes with a value that a file adds to", async () => {
        const file = await exportDatabase()
        const inFile = title("x", { notes: "in the file", categories: ["file"] })
        await library.setMangaNote("x", "mine")
        await titles.setCategories("x", ["mine"])
        vi.setSystemTime(T0 + 50)
        await importDatabase({ ...file, data: { ...file.data, manga: [inFile] } })
        expect(await db.manga.get("x")).toMatchObject({
            notes: "mine\n\nin the file",
            actedAt: { notes: T0 + 1, categories: T0 + 1 }
        })
    })

    it("sets times back that have not come yet", async () => {
        await db.manga.put(title("x", { rating: 4, updatedAt: T0 + 9e6, actedAt: { rating: T0 + 9e6 } }))
        await setTimesBack(9e6, {}, 0)
        expect(await db.manga.get("x")).toMatchObject({ updatedAt: T0, actedAt: { rating: T0 } })
        await db.manga.put(title("x", { rating: 4, actedAt: { rating: T0 + 9e6 } }))
        await healFutureUpdatedAt()
        expect(await actsOf("x")).toEqual({ rating: T0 })
    })
})

describe("the times of a title made of two copies", () => {
    const [a, b] = [
        title("a", { rating: 4, notes: "a", actedAt: { rating: 10, notes: 10, read: 30 } }),
        title("b", { rating: 2, notes: "b", actedAt: { rating: 20, notes: 25, read: 20 } })
    ]

    it("are those of the values it has", () => {
        expect(standingTimes({ ...a, notes: "b" }, [a, b])).toMatchObject({ rating: 10, notes: 25, read: 30 })
    })

    it("are later for a value made of both", () => {
        expect(standingTimes({ ...a, notes: "a and b" }, [a, b])).toMatchObject({ notes: 26 })
        expect(standingTimes({ ...a, notes: "a and b" }, [a, b], 99)).toMatchObject({ notes: 99 })
    })

    it("say when the reader merged the two", async () => {
        await db.manga.bulkPut([a, b])
        await library.mergeMangaRecords("a", ["b"], { placedAt: T0 })
        expect(await actsOf("a")).toMatchObject({ rating: 10, notes: T0, joined: T0, read: 30 })
    })
})

describe("two copies of a title that become one", () => {
    it("remember the later time a value was taken off either", () => {
        const mine = title("a", { takenOff: { "tag:shelf": 100, rating: 300 } })
        const other = title("b", { takenOff: { "tag:shelf": 200, rating: 250, notes: 50 } })
        const offOf = (a: LibraryManga, b: LibraryManga) => titles.mergeTitleRows(a, b, { sameSource: true }).takenOff
        const both = { "tag:shelf": 200, rating: 300, notes: 50 }
        expect(offOf(mine, other)).toEqual(both)
        expect(offOf(other, mine)).toEqual(both)
        expect(offOf(title("a"), other)).toEqual(other.takenOff)
        expect(offOf(title("a"), title("b"))).toBeUndefined()
    })
})

it("a file or restore point gives the values it has a time for, by the latest the reader can have given them", () => {
    const row = title("t", { rating: 4, categories: ["shelf"], notes: "", onHold: true })
    expect(allPutBack(row, key => (key === "rating" ? 50 : 60))).toEqual({ rating: 50, categories: 60, onHold: 60 })
    expect(allPutBack(row, key => (key === "rating" ? 50 : undefined))).toEqual({ rating: 50 })
    expect(allPutBack(row, () => undefined)).toBeUndefined()
    expect(allPutBack(title("t"), () => 50)).toBeUndefined()
})

describe("how old a value of a title made of two copies is at the least", () => {
    const of = (row: Partial<LibraryManga>, ...copies: Partial<LibraryManga>[]) =>
        standingPutBack(
            title("t", row),
            copies.map(copy => title("t", copy))
        )
    const own = { rating: 4 }
    const old = { rating: 4, putBack: { rating: 7 } }
    const newer = { rating: 4, putBack: { rating: 9 } }
    it("goes with the value that stands, not with the one it stands over", () => {
        expect(of({ rating: 4 }, old, { rating: 3 })).toEqual({ rating: 7 })
        expect(of({ rating: 3 }, old, { rating: 3 })).toBeUndefined()
        expect(of({ rating: 4 }, {}, old)).toEqual({ rating: 7 })
    })
    it("is the later of two files, in either order", () => {
        expect(of(own, old, newer)).toEqual({ rating: 9 })
        expect(of(own, newer, old)).toEqual({ rating: 9 })
    })
    it("is not known when one copy does not say it", () => {
        expect(of(own, own, old)).toBeUndefined()
        expect(of(own, old, own)).toBeUndefined()
        const joined = { notes: "a and b" }
        expect(of(joined, { notes: "a" }, { notes: "b", putBack: { notes: 7 } })).toEqual({ notes: Infinity })
        expect(of(joined, { notes: "a", actedAt: { notes: 5 } }, { notes: "b" })).toEqual({ notes: Infinity })
        expect(of(joined, { notes: "a", actedAt: { notes: 5 } }, { notes: "b", putBack: { notes: 7 } })).toEqual({
            notes: 7
        })
        expect(of(joined, { notes: "a", putBack: { notes: 8 } }, { notes: "b", putBack: { notes: 7 } })).toEqual({
            notes: 8
        })
    })
    it("stays unknown for a joined value when that is merged again", () => {
        const both = { notes: "a and b", putBack: { notes: Infinity } }
        expect(of(both, both, { notes: "a" })).toEqual({ notes: Infinity })
        expect(of(both, { notes: "a and b" }, both)).toEqual({ notes: Infinity })
    })
    it("goes when the value of one title is another one now", () => {
        expect(of(old, old)).toEqual({ rating: 7 })
        expect(of({ ...old, rating: 5 }, old)).toBeUndefined()
        expect(of({ putBack: { rating: 7 } }, old)).toBeUndefined()
    })
})

it("a title was placed last at the later time the account was told, in whichever of the two ways", () => {
    expect(latestPlaced({ placed: 5 })).toBe(5)
    expect(latestPlaced({ at: { placed: 5 } })).toBe(5)
    expect(latestPlaced({ placed: 5, at: { placed: 7 } })).toBe(7)
    expect(latestPlaced({ placed: 7, at: {} })).toBe(7)
    expect(latestPlaced({})).toBe(-1)
    expect(latestPlaced(undefined)).toBe(-1)
})
