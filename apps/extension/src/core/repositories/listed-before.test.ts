import "fake-indexeddb/auto"
import type { ChapterRecord } from "@amr/contracts"
import { afterEach, expect, it } from "vitest"
import { db } from "../db/database"
import { listedBefore } from "./chapters"

const row = (sortKey: number, more: Partial<ChapterRecord> = {}) =>
    ({
        id: `reader:chapter:${more.language ?? "en"}:${sortKey}`,
        mangaId: "m",
        sourceId: "reader",
        sourceChapterId: String(sortKey),
        title: `Chapter ${sortKey}`,
        url: `https://reader.example/m/${sortKey}`,
        sortKey,
        language: "en",
        ...more
    }) as ChapterRecord

const ORDINARY = Array.from({ length: 150 }, (_, i) => row(i + 1))

afterEach(() => db.chapters.clear())

it("gives what the site of the list had in its language, and no row of a visit", async () => {
    await db.chapters.bulkPut([
        row(2500),
        row(2499, { language: "fr" }),
        row(2498, { id: "other:chapter:2498", sourceId: "other" }),
        row(2497, { id: "reader:ext:2497" })
    ])
    const before = await listedBefore("m", [...ORDINARY, row(2501)], 40)
    expect(before.map(({ sortKey }) => sortKey)).toEqual([2500])
})

it("asks for nothing when the list has no number far above the others", async () => {
    await db.chapters.put(row(149))
    expect(await listedBefore("m", ORDINARY, 40)).toEqual([])
})
