import "fake-indexeddb/auto"
import { readFileSync } from "node:fs"
import { fakeBrowser } from "wxt/testing"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { db } from "../../core/db/database"
import { setMangaNote } from "../../core/repositories/library"
import { changeCategories, setCategories, setOnHold, setRating, setReadingStatus } from "../../core/repositories/titles"
import { cpuMs } from "../../test-support/cpu-time"
import { strayText } from "./left-out"

vi.stubGlobal("browser", fakeBrowser)
vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("not found", { status: 404 }))
)
const { dataSyncSettingsHandlers } = await import("./data-sync-settings-handlers")

type Row = Record<string, unknown>
type File = { format: string; version: number; exportedAt: number; data: Record<string, Row[]> }
type Answer = { manga: number; skipped: unknown[]; leftOut?: number; strays?: number }

const HOST = "https://reader-one.example"
const TABLES = [
    "manga",
    "sourceLinks",
    "chapters",
    "progress",
    "historyEvents",
    "pageBookmarks",
    "versions",
    "workOverrides",
    "sourcePrefs"
] as const
// Kept on this device only: when and how a value came here.
const DEVICE_ONLY = [
    "autoAddedAt",
    "placedAt",
    "restoredAt",
    "actedAt",
    "imported",
    "fileNote",
    "putBack",
    "pageName",
    "takenOff"
]

const send = (message: Row) =>
    dataSyncSettingsHandlers[message["type"] as "data:import"]!(message as never, { sender: {} as never })
const exported = async (): Promise<File> => JSON.parse(JSON.stringify(await send({ type: "data:export" }))) as File
const bring = async (envelope: unknown, resolution?: string) => {
    const ids = ((envelope as File).data["manga"] ?? []).map(row => row["id"] as string)
    const resolutions = resolution ? Object.fromEntries(ids.map(id => [id, resolution])) : {}
    return (await send({ type: "data:import", envelope: structuredClone(envelope), resolutions })) as Answer
}
const wipe = () => Promise.all(db.tables.map(table => table.clear()))
const lastPoint = async () => (await db.backups.toCollection().primaryKeys()).at(-1)!

// Everything a library holds, in one order, without row numbers.
const contents = async () => {
    const { data } = await exported()
    const rows = TABLES.map(table => [
        table,
        (data[table] ?? [])
            .map(({ id, ...row }) => {
                for (const field of DEVICE_ONLY) delete row[field]
                const whole: Row = table === "historyEvents" ? row : { id, ...row }
                return JSON.stringify(Object.fromEntries(Object.entries(whole).sort(([a], [b]) => (a < b ? -1 : 1))))
            })
            .sort()
    ])
    return Object.fromEntries(rows) as Record<(typeof TABLES)[number], string[]>
}

const title = (name: string, extra: Row = {}): Row => ({
    id: `reader-one:manga:${name}`,
    title: `Paper ${name}`,
    normalizedTitle: `paper ${name}`,
    authors: ["Someone"],
    status: "ongoing",
    sourceId: "reader-one",
    sourceMangaId: name,
    sourceUrl: `${HOST}/series/${name}`,
    mangaUrl: `${HOST}/series/${name}`,
    addedAt: 1000,
    updatedAt: 2000,
    ...extra
})
const chaptersOf = (name: string, count: number): Row[] =>
    Array.from({ length: count }, (_, i) => ({
        id: `reader-one:chapter:${name}:${i + 1}`,
        mangaId: `reader-one:manga:${name}`,
        sourceId: "reader-one",
        title: `Chapter ${i + 1}`,
        url: `${HOST}/series/${name}/chapter-${i + 1}`,
        sortKey: i + 1,
        chapterNumber: i + 1
    }))
const readingsOf = (name: string, numbers: readonly number[]) => ({
    progress: numbers.map(n => ({
        mangaId: `reader-one:manga:${name}`,
        chapterId: `reader-one:chapter:${name}:${n}`,
        pageIndex: 3,
        pageCount: 9,
        completed: n % 2 === 0,
        updatedAt: 1500 + n
    })) as Row[],
    historyEvents: numbers.flatMap(n =>
        ["started", "completed"].map(type => ({
            mangaId: `reader-one:manga:${name}`,
            chapterId: `reader-one:chapter:${name}:${n}`,
            type,
            occurredAt: 1500 + n
        }))
    ) as Row[]
})
const fileOf = (manga: Row[], rest: Record<string, Row[]> = {}): File => ({
    format: "all-mangas-reader",
    version: 1,
    exportedAt: 5000,
    data: {
        manga,
        sourceLinks: manga.map(row => ({
            mangaId: row["id"],
            sourceId: row["sourceId"],
            url: row["mangaUrl"],
            sourceMangaId: row["sourceMangaId"],
            addedAt: 1000,
            updatedAt: 1000
        })),
        chapters: [],
        progress: [],
        historyEvents: [],
        pageBookmarks: [],
        archProfiles: [],
        versions: [],
        workOverrides: [],
        sourcePrefs: [],
        ...rest
    }
})

const LONG_NOTE = "A line of the note.\n\n".repeat(1500)
const MANY_TAGS = Array.from({ length: 150 }, (_, i) => `tag ${i} ${"x".repeat(i)}`)
const rich = () => {
    const first = readingsOf("one", [1, 2, 3])
    const second = readingsOf("two", [1, 5])
    return fileOf(
        [
            title("one", {
                rating: 4,
                notes: "First line.\n\nFirst line.\n\nLast line.",
                categories: ["Weekly", "Kite"],
                readingStatus: "paused",
                readingStatusUpdatedAt: 1900,
                lastReadChapterNumber: 3,
                lastReadChapterId: "reader-one:chapter:one:3",
                lastReadAt: 1503,
                latestChapterNumber: 6,
                latestChapterId: "reader-one:chapter:one:6"
            }),
            title("two", { notes: LONG_NOTE, categories: MANY_TAGS, readingStatusUpdatedAt: 1950 }),
            title("three", { onHold: true, nsfw: true, altTitles: ["Drei"], genres: ["Drama"] })
        ],
        {
            chapters: [...chaptersOf("one", 6), ...chaptersOf("two", 6)],
            progress: [...first.progress, ...second.progress],
            historyEvents: [...first.historyEvents, ...second.historyEvents],
            pageBookmarks: [
                {
                    id: "reader-one:chapter:one:2:4",
                    mangaId: "reader-one:manga:one",
                    chapterId: "reader-one:chapter:one:2",
                    pageIndex: 4,
                    mangaTitle: "Paper one",
                    chapterTitle: "Chapter 2",
                    chapterUrl: `${HOST}/series/one/chapter-2`,
                    addedAt: 1600
                }
            ],
            workOverrides: [
                {
                    id: "prefer:title:paper one",
                    type: "merge",
                    members: ["title:paper one"],
                    preferredSourceId: "reader-one",
                    updatedAt: 5
                }
            ],
            sourcePrefs: [{ sourceId: "reader-one", position: 2, name: "Mine", updatedAt: 5 }]
        }
    )
}
const released = () =>
    JSON.parse(readFileSync(new URL("../../../fixtures/released-0.35.3/backup.json", import.meta.url), "utf8")) as File

const FILES = { "a file with something of everything": rich, "a file of 0.35.3": released }
const WAYS = ["merge", "overwrite"] as const

beforeEach(async () => {
    fakeBrowser.reset()
    await wipe()
})

describe.each(Object.entries(FILES))("%s", (_, make) => {
    it("comes back whole on an empty device", async () => {
        const result = await bring(make())
        expect(result.skipped).toEqual([])
        expect(result.leftOut).toBeUndefined()
        const first = await contents()
        for (const table of TABLES) expect(first[table].length, table).toBe(make().data[table]?.length ?? 0)
        const copy = await exported()
        await wipe()
        await bring(copy)
        expect(await contents()).toEqual(first)
    })

    it.each(WAYS)("changes nothing when it is taken again and again (%s)", async way => {
        await bring(make())
        const first = await contents()
        for (let again = 0; again < 2; again += 1) {
            await bring(make(), way)
            expect(await contents()).toEqual(first)
        }
    })

    it.each(WAYS)("leaves the library as it was after Undo (%s)", async way => {
        await bring(make())
        for (const row of await db.manga.toArray()) {
            await setRating(row.id, undefined)
            await setMangaNote(row.id, "Another note")
            await setCategories(row.id, ["Other"])
            await setReadingStatus(row.id, undefined)
        }
        await db.progress.limit(1).delete()
        await db.historyEvents.limit(3).delete()
        const before = await contents()
        await bring(make(), way)
        expect(await contents()).not.toEqual(before)
        await send({ type: "data:backup:restore", id: await lastPoint() })
        expect(await contents()).toEqual(before)
    })

    it("brings removed titles back with all they had", async () => {
        await bring(make())
        const first = await contents()
        const ids = (await db.manga.toCollection().primaryKeys()).slice(0, 2)
        const { libraryHandlers } = await import("../library/handlers")
        for (const mangaId of ids) {
            await libraryHandlers["library:remove"]!({ type: "library:remove", mangaId } as never, {
                sender: {} as never
            })
        }
        expect(await db.manga.count()).toBe(first.manga.length - 2)
        await bring(make())
        expect(await contents()).toEqual(first)
    })
})

describe("what the reader cleared", () => {
    const ID = "reader-one:manga:one"
    const NOW = 1_800_000_000_000
    const first = () => rich().data["manga"]![0]!
    const cleared = { rating: undefined, notes: undefined, categories: ["Kite"], onHold: undefined }
    const whole = () => ({ rating: 4, notes: first()["notes"], onHold: true })
    const file = (exportedAt?: number) => {
        const { exportedAt: _date, ...made } = rich()
        made.data["manga"]![0]!["onHold"] = true
        return { ...made, ...(exportedAt === undefined ? {} : { exportedAt }) }
    }
    const shown = async () => {
        const row = (await db.manga.get(ID))!
        return { rating: row.rating, notes: row.notes, categories: row.categories, onHold: row.onHold }
    }

    beforeEach(async () => {
        vi.useFakeTimers({ toFake: ["Date"], now: NOW })
        await bring(file(NOW - 5000))
        await setRating(ID, undefined)
        await setMangaNote(ID, undefined)
        await setOnHold(ID, false)
        await changeCategories(ID, { remove: ["Weekly"] })
        await setReadingStatus(ID, undefined)
        vi.setSystemTime(NOW + 1000)
    })
    afterEach(() => {
        vi.useRealTimers()
    })

    it.each<[string, number | undefined]>([
        ["from before", NOW - 5000],
        ["made at that moment", NOW],
        ["without a date", undefined],
        ["dated ahead of the clock", NOW + 9e9]
    ])("stays cleared with a file %s", async (_, exportedAt) => {
        await bring(file(exportedAt))
        await bring(file(exportedAt))
        expect(await shown()).toEqual(cleared)
        expect((await db.manga.get(ID))!.readingStatus).toBeUndefined()
    })

    it("comes back with a file made after it, and is cleared again by a later clearing", async () => {
        await bring(file(NOW + 500))
        const { categories, ...values } = await shown()
        expect(values).toEqual(whole())
        expect(categories?.toSorted()).toEqual(["Kite", "Weekly"])
        await setRating(ID, undefined)
        await changeCategories(ID, { remove: ["Weekly"] })
        await bring(file(NOW + 500))
        expect(await shown()).toMatchObject({ rating: undefined, categories: ["Kite"] })
    })

    it("comes back with an older file when the reader chose the copy of the file", async () => {
        await bring(file(NOW - 5000), "overwrite")
        expect(await shown()).toEqual({ ...whole(), categories: first()["categories"] })
    })

    it("does not keep out what this title never had", async () => {
        const older = file(NOW - 5000)
        Object.assign(older.data["manga"]![0]!, { categories: ["Weekly", "From elsewhere"], nsfw: true })
        await bring(older)
        expect((await db.manga.get(ID))!).toMatchObject({ categories: ["Kite", "From elsewhere"], nsfw: true })
    })

    it("stays cleared after a newer file brought it back and that import was undone", async () => {
        await bring(file(NOW + 500))
        await send({ type: "data:backup:restore", id: await lastPoint() })
        expect(await shown()).toEqual(cleared)
        await bring(file(NOW - 5000))
        expect(await shown()).toEqual(cleared)
    })

    it("tells no file which tags were taken off", async () => {
        expect(JSON.stringify(await exported())).not.toContain("takenOff")
    })
})

describe("what a file holds of titles that are nowhere", () => {
    const stray = () => {
        const { progress, historyEvents } = readingsOf("gone", [1, 2])
        const made = rich()
        made.data["progress"]!.push(...progress)
        made.data["historyEvents"]!.push(...historyEvents)
        made.data["chapters"]!.push(...chaptersOf("gone", 2))
        return made
    }

    it("is left out and told", async () => {
        const result = await bring(stray())
        expect(await db.progress.where("mangaId").equals("reader-one:manga:gone").count()).toBe(0)
        expect(result).toMatchObject({ manga: 3, skipped: [], strays: 6 })
        expect(strayText(result.strays)).toBe(" 6 readings or bookmarks were left out: they belong to no title.")
        expect(strayText(1)).toBe(" 1 reading or bookmark was left out: it belongs to no title.")
        expect(strayText(undefined)).toBe("")
    })

    it("is no part of what is told of a whole file, nor of a title that was skipped", async () => {
        expect(await bring(released())).not.toHaveProperty("strays")
        await bring(rich())
        expect(await bring(rich(), "skip")).not.toHaveProperty("strays")
    })
})

describe("two titles on one page of a site", () => {
    const shared = () => {
        const mine = readingsOf("one", [1, 2])
        const other = readingsOf("one", [3, 4])
        const under = (rows: Row[]) => rows.map(row => ({ ...row, mangaId: "kept:manga:other" }))
        return fileOf(
            [
                title("one", { rating: 2, lastReadChapterNumber: 2, lastReadAt: 1502 }),
                title("one", {
                    id: "kept:manga:other",
                    title: "Glass Harbor",
                    normalizedTitle: "glass harbor",
                    notes: "The other one",
                    lastReadChapterNumber: 4,
                    lastReadAt: 1504
                })
            ],
            {
                chapters: chaptersOf("one", 5),
                progress: [...mine.progress, ...under(other.progress)],
                historyEvents: [...mine.historyEvents, ...under(other.historyEvents)]
            }
        )
    }

    it.each(WAYS)("keep their own marks and history, also when the file comes again (%s)", async way => {
        await bring(shared())
        const first = await contents()
        expect(first.manga.length).toBe(2)
        expect(first.progress.length).toBe(4)
        expect(first.historyEvents.length).toBe(8)
        await bring(shared(), way)
        const second = await contents()
        expect(second.manga).toEqual(first.manga)
        expect(second.progress).toEqual(first.progress)
        expect(second.historyEvents).toEqual(first.historyEvents)
    })
})

describe("a file with values of the wrong type", () => {
    const ODD: unknown[] = [null, 7, -1, 1e400, "", "x", true, [], {}, [null], [[1]], { a: { b: 1 } }, "javascript:1"]

    it("never stops, and never harms a title it is not in", async () => {
        const whole = rich()
        await bring(whole)
        const spared = (await contents()).manga.find(row => row.includes("manga:two"))
        for (const table of TABLES) {
            const row = whole.data[table]?.[0]
            for (const field of row ? Object.keys(row) : []) {
                for (const value of ODD) {
                    const file = rich()
                    file.data[table]![0]![field] = value
                    await wipe()
                    const result = await bring(file)
                    const held = await contents()
                    expect(
                        held.manga.find(text => text.includes("manga:two")),
                        `${table}.${field}`
                    ).toBe(spared)
                    if (table !== "manga") expect(result.manga, `${table}.${field}`).toBe(3)
                    await exported()
                }
            }
        }
    }, 120_000)

    it("takes the rest when a whole table or record is something else", async () => {
        for (const table of [...TABLES, "archProfiles"].filter(name => name !== "manga")) {
            for (const value of ODD) {
                await wipe()
                await bring({ ...rich(), data: { ...rich().data, [table]: value } })
                expect(await db.manga.count(), table).toBe(3)
                await wipe()
                await bring({ ...rich(), data: { ...rich().data, [table]: [value, ...(rich().data[table] ?? [])] } })
                expect(await db.manga.count(), table).toBe(3)
            }
        }
    }, 120_000)
})

describe("a file that is not whole", () => {
    it("changes nothing when its end is missing", async () => {
        await bring(rich())
        const before = await contents()
        const text = JSON.stringify(rich())
        for (let at = 1; at < text.length; at += 997) expect(() => JSON.parse(text.slice(0, at))).toThrow()
        for (const part of [{}, [], null, "text", { format: "all-mangas-reader", version: 1 }]) {
            await expect(send({ type: "data:import", envelope: part })).rejects.toThrow()
            expect(await contents()).toEqual(before)
        }
    })
})

it("takes a file of 3000 titles in linear time, on an empty device and again", async () => {
    const big = (count: number) => {
        const names = Array.from({ length: count }, (_, i) => `series-${i}`)
        const readings = names.map(name => readingsOf(name, [1, 2, 3]))
        return fileOf(
            names.map(name => title(name, { notes: `About ${name}`, categories: ["Weekly"], rating: 3 })),
            {
                chapters: names.flatMap(name => chaptersOf(name, 5)),
                progress: readings.flatMap(({ progress }) => progress),
                historyEvents: readings.flatMap(({ historyEvents }) => historyEvents)
            }
        )
    }
    const time = async (count: number) => {
        await wipe()
        const file = big(count)
        const start = cpuMs()
        await bring(file)
        const once = cpuMs() - start
        await bring(file)
        expect(await db.manga.count()).toBe(count)
        expect(await db.historyEvents.count()).toBe(count * 6)
        return [once, cpuMs() - start - once] as const
    }
    await time(100)
    const small = await time(600)
    const large = await time(3000)
    expect(large[0]).toBeLessThan(small[0] * 12 + 1500)
    expect(large[1]).toBeLessThan(small[1] * 12 + 1500)
}, 240_000)
