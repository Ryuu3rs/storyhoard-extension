import "fake-indexeddb/auto"
import { readFileSync } from "node:fs"
import { fakeBrowser } from "wxt/testing"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { chapterRecordSchema, sourceLinkRecordSchema } from "@amr/contracts"
import { db, type LibraryManga } from "../../core/db/database"
import { TITLE_FIELD_KIND } from "../../core/repositories/title-fields"
import { importChapterSchema, libraryMangaSchema } from "../../core/validate"
import { cpuMs } from "../../test-support/cpu-time"
import { leftOutText } from "./left-out"

vi.stubGlobal("browser", fakeBrowser)
const { dataSyncSettingsHandlers } = await import("./data-sync-settings-handlers")

const ctx = { sender: {} as never }
const ID = "s:manga:1"
const REQUIRED = ["id", "title", "normalizedTitle", "sourceId", "sourceUrl", "addedAt", "updatedAt"]
// Kept on this device only, so a file has no say in them.
const LOCAL_ONLY = [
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

type Row = Record<string, unknown>
type Tables = Record<string, Row[]>
type Answer = { manga: number; chapters: number; leftOut?: number; skipped: { table: string }[] }

const file = (change: (tables: Tables) => void = () => {}) => {
    const data: Tables = {
        manga: [
            {
                id: ID,
                title: "Paper Kite Almanac",
                normalizedTitle: "paper kite almanac",
                authors: [],
                status: "ongoing",
                sourceId: "s",
                sourceUrl: "https://reader.example/series/1",
                addedAt: 1,
                updatedAt: 2
            }
        ],
        sourceLinks: [{ mangaId: ID, sourceId: "s", url: "https://reader.example/series/1", addedAt: 1, updatedAt: 1 }],
        chapters: [
            { id: "c5", mangaId: ID, sourceId: "s", title: "5", url: "https://reader.example/series/1/5", sortKey: 5 }
        ],
        progress: [{ mangaId: ID, chapterId: "c5", pageIndex: 0, pageCount: 1, completed: true, updatedAt: 3 }],
        historyEvents: [{ mangaId: ID, chapterId: "c5", type: "completed", occurredAt: 3 }],
        pageBookmarks: [
            {
                id: "c5:0",
                mangaId: ID,
                chapterId: "c5",
                pageIndex: 0,
                mangaTitle: "Paper Kite Almanac",
                chapterTitle: "5",
                chapterUrl: "https://reader.example/series/1/5",
                addedAt: 3
            }
        ],
        versions: [],
        workOverrides: [],
        sourcePrefs: []
    }
    change(data)
    return { format: "all-mangas-reader", version: 1, exportedAt: 4, data }
}
const imported = async (envelope: unknown) => ({
    leftOut: 0,
    ...((await dataSyncSettingsHandlers["data:import"]!({ type: "data:import", envelope } as never, ctx)) as Answer)
})
const kept = async () =>
    Promise.all(
        [db.manga, db.sourceLinks, db.chapters, db.progress, db.historyEvents, db.pageBookmarks].map(t => t.count())
    )

beforeEach(async () => {
    fakeBrowser.reset()
    await Promise.all(db.tables.map(table => table.clear()))
})

describe("a value of a title that cannot be read", () => {
    const optional = Object.keys(TITLE_FIELD_KIND).filter(field => !REQUIRED.includes(field))

    it("is checked for every field a title can hold", () => {
        expect(Object.keys(TITLE_FIELD_KIND).filter(field => !(field in libraryMangaSchema.shape))).toEqual([])
    })

    it.each(optional)("%s is left out and everything about the title stays", async field => {
        const odd = await imported(file(({ manga }) => (manga![0]![field] = { from: "another program" })))
        expect(await kept()).toEqual([1, 1, 1, 1, 1, 1])
        expect(odd).toMatchObject({ manga: 1, skipped: [], leftOut: LOCAL_ONLY.includes(field) ? 0 : 1 })
        expect((await db.manga.get(ID))?.[field as keyof LibraryManga]).not.toEqual({ from: "another program" })
    })

    it.each(optional)("an empty %s is no value and is not counted", async field => {
        const result = await imported(file(({ manga }) => (manga![0]![field] = null)))
        expect(await kept()).toEqual([1, 1, 1, 1, 1, 1])
        expect(result).toMatchObject({ skipped: [], leftOut: 0 })
    })

    it("does not take the good tags along", async () => {
        const result = await imported(
            file(({ manga }) =>
                Object.assign(manga![0]!, {
                    categories: ["Weekly", 5, "  ", "Favourites"],
                    authors: [null, "Someone"],
                    altTitles: ["Kite Almanac", { name: "x" }]
                })
            )
        )
        expect(await db.manga.get(ID)).toMatchObject({
            categories: ["Weekly", "Favourites"],
            authors: ["Someone"],
            altTitles: ["Kite Almanac"]
        })
        expect(result.leftOut).toBe(2)
    })

    it.each(REQUIRED)("still refuses a title without its %s", async field => {
        const result = await imported(file(({ manga }) => delete manga![0]![field]))
        expect(await db.manga.count()).toBe(0)
        expect(result.skipped.some(skip => skip.table === "manga")).toBe(true)
    })
})

describe("a value of anything else in the file that cannot be read", () => {
    const optionalOf = (shape: Record<string, { safeParse: (value: unknown) => { success: boolean } }>) =>
        Object.keys(shape).filter(field => shape[field]!.safeParse(undefined).success)
    const cases = [
        ...optionalOf(sourceLinkRecordSchema.shape).map(field => ["sourceLinks", field] as const),
        ...optionalOf(importChapterSchema.shape).map(field => ["chapters", field] as const),
        ...(["sourceLinks", "chapters", "progress"] as const).map(table => [table, "fieldOfALaterVersion"] as const)
    ]

    it.each(cases)("%s: %s is left out and the record stays", async (table, field) => {
        const result = await imported(file(tables => (tables[table]![0]![field] = { odd: true })))
        expect(await kept()).toEqual([1, 1, 1, 1, 1, 1])
        expect(result).toMatchObject({ skipped: [], leftOut: 1 })
    })

    it("covers the chapter fields the contract makes optional", () => {
        expect(cases.map(([, field]) => field)).toEqual(expect.arrayContaining(optionalOf(chapterRecordSchema.shape)))
    })

    it("keeps the chosen site of a title and the order of the sites", async () => {
        const result = await imported(
            file(tables => {
                tables["workOverrides"] = [
                    {
                        id: "prefer:title:paper kite almanac",
                        type: "merge",
                        members: ["title:paper kite almanac", 7],
                        preferredSourceId: "s",
                        updatedAt: 5,
                        note: "x"
                    }
                ]
                tables["sourcePrefs"] = [{ sourceId: "s", position: 3, name: { odd: true }, updatedAt: 5 }]
            })
        )
        expect(await db.workOverrides.toArray()).toEqual([
            expect.objectContaining({ members: ["title:paper kite almanac"], preferredSourceId: "s" })
        ])
        expect(await db.sourcePrefs.get("s")).toMatchObject({ position: 3 })
        expect(result.leftOut).toBe(3)
    })

    it("a date of the file that cannot be read does not refuse the file", async () => {
        const result = await imported({ ...file(), exportedAt: "2026-12-01" })
        expect(result).toMatchObject({ manga: 1, leftOut: 1 })
    })
})

describe("a field with the name of something every object has", () => {
    const names = ["constructor", "toString", "valueOf", "hasOwnProperty"]
    const tables = ["manga", "sourceLinks", "chapters", "workOverrides"] as const
    const cases = tables.flatMap(table => names.map(name => [table, name] as const))

    it.each(cases)("%s: %s does not stop the import", async (table, name) => {
        const result = await imported(
            file(data => {
                data["workOverrides"] = [
                    { id: "p", type: "merge", members: ["x"], preferredSourceId: "s", updatedAt: 1 }
                ]
                data[table]![0]![name] = { odd: true }
            })
        )
        expect(await kept()).toEqual([1, 1, 1, 1, 1, 1])
        expect(await db.workOverrides.count()).toBe(1)
        // Unknown fields of a title itself were never counted.
        expect(result).toMatchObject({ manga: 1, skipped: [], leftOut: table === "manga" ? 0 : 1 })
    })
})

describe("a record that lost a value, over a whole one of the library", () => {
    const pin = { id: "p", type: "merge" as const, members: ["x", ID], preferredSourceId: "beta", updatedAt: 5 }
    const version = { id: "s:1", workKey: "title:x", sourceId: "s", sourceMangaId: "1", title: "Kept" }
    const cases: [string, "sourcePrefs" | "workOverrides" | "versions" | "chapters", Row, Row][] = [
        [
            "the name and rank of a site",
            "sourcePrefs",
            { sourceId: "s", position: 0, name: "My site", ranked: true, updatedAt: 5 },
            { sourceId: "s", position: 3, name: { odd: true }, ranked: "yes", updatedAt: 9 }
        ],
        ["the preferred site", "workOverrides", pin, { ...pin, preferredSourceId: 7, updatedAt: 9 }],
        ["the titles of a preferred site", "workOverrides", pin, { ...pin, members: [7], updatedAt: 9 }],
        [
            "a linked site",
            "versions",
            { ...version, url: "https://reader.example/series/1", observedVia: "mirror", lastSeenAt: 5 },
            { ...version, title: 7, url: "https://reader.example/x", observedVia: "mirror", lastSeenAt: 9 }
        ],
        [
            "the number and date of a chapter",
            "chapters",
            { ...file().data["chapters"]![0]!, chapterNumber: 5, publishedAt: 1000 },
            { ...file().data["chapters"]![0]!, chapterNumber: "5", publishedAt: "monday" }
        ]
    ]

    it.each(cases)("does not take %s", async (_, table, here, damaged) => {
        await db.table(table).put(here)
        await imported(file(data => (data[table] = [damaged])))
        expect(await db.table(table).toArray()).toEqual([here])
    })
})

// The date of a value says when it was set. Alone it would say the value was taken away then.
describe("a value that cannot be read beside its date", () => {
    it.each([
        ["readingStatus", "dropped", { readingStatus: "rereading", readingStatusUpdatedAt: 200 }],
        ["lastReadChapterNumber", 50, { lastReadChapterNumber: "12", lastReadAt: 300, progressResetAt: 200 }]
    ])("does not clear the %s set here", async (field, here, inFile) => {
        const row = file().data["manga"]![0]!
        await db.manga.put({ ...row, [field]: here, readingStatusUpdatedAt: 100, lastReadAt: 100 } as never)
        await imported(file(({ manga }) => Object.assign(manga![0]!, inFile)))
        expect(await db.manga.get(ID)).toMatchObject({ [field]: here })
    })
})

describe("what the reader is told", () => {
    it("does not count the values of a title that did not come in", async () => {
        const result = await imported(
            file(({ manga, chapters }) => {
                manga![0]!["addedAt"] = "yesterday"
                chapters![0]!["publishedAt"] = "monday"
            })
        )
        expect(await db.manga.count()).toBe(0)
        expect(result.leftOut).toBe(0)
    })

    it("does not count the values of a title the reader left as it is", async () => {
        const envelope = file(({ manga }) => (manga![0]!["rating"] = 99))
        await db.manga.put(file().data["manga"]![0] as never)
        const request = { type: "data:import", envelope, resolutions: { [ID]: "skip" } }
        const result = (await dataSyncSettingsHandlers["data:import"]!(request as never, ctx)) as Answer
        expect(result.leftOut ?? 0).toBe(0)
    })

    it("counts the values of a restore point too", async () => {
        const id = await db.backups.add({
            createdAt: 5,
            reason: "auto",
            envelope: file(({ manga }) => Object.assign(manga![0]!, { rating: 9, mediaType: "scroll" })) as never
        })
        const result = (await dataSyncSettingsHandlers["data:backup:restore"]!(
            { type: "data:backup:restore", id: id! },
            ctx
        )) as Answer
        expect(await kept()).toEqual([1, 1, 1, 1, 1, 1])
        expect(result).toMatchObject({ manga: 1, skipped: [], leftOut: 2 })
    })

    it("says it in a sentence, and nothing when every value was read", () => {
        expect(leftOutText(undefined)).toBe("")
        expect(leftOutText(0)).toBe("")
        expect(leftOutText(1)).toBe(" 1 value could not be read and was left out; its title was kept.")
        expect(leftOutText(12)).toBe(" 12 values could not be read and were left out; their titles were kept.")
    })
})

it("reads a file of version 0.35.3 whole", async () => {
    const released = JSON.parse(
        readFileSync(new URL("../../../fixtures/released-0.35.3/backup.json", import.meta.url), "utf8")
    ) as { data: Tables }
    const result = await imported(released)
    const held = (table: string) => released.data[table]?.length ?? 0
    expect(held("manga")).toBeGreaterThan(40)
    expect(result).toMatchObject({ manga: held("manga"), chapters: held("chapters"), skipped: [], leftOut: 0 })
    expect(await kept()).toEqual(
        ["manga", "sourceLinks", "chapters", "progress", "historyEvents", "pageBookmarks"].map(held)
    )
})

it("reads a file of 40000 unreadable tags in linear time", async () => {
    const time = async (count: number) => {
        const envelope = file(
            ({ manga }) => (manga![0]!["categories"] = Array.from({ length: count }, (_, i) => (i % 2 ? `t${i}` : i)))
        )
        const start = cpuMs()
        await imported(envelope)
        return cpuMs() - start
    }
    await time(2_000)
    const [small, large] = [await time(10_000), await time(40_000)]
    expect(large).toBeLessThan(small * 16 + 500)
})
