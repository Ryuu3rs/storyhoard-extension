import "fake-indexeddb/auto"
import type { ChapterRecord } from "@amr/contracts"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { db } from "../db/database"
import { trackExternalChapter } from "./chapters"

// What a visit to a whole chapter does with the rows a title has under that number when one of them is a half.

const SOURCE = "reader.example"
const TITLE = `${SOURCE}:manga:demo`
const at = (ending: string) => `https://${SOURCE}/manga/demo/chapter-${ending}`
let clock = Date.UTC(2026, 11, 1)
const visit = (ending: string) => {
    vi.setSystemTime((clock += 60_000))
    return trackExternalChapter({ url: at(ending), sourceId: SOURCE })
}
const listed = (id: string, url: string): ChapterRecord => ({
    id: `${SOURCE}:chapter:${id}`,
    mangaId: TITLE,
    sourceId: SOURCE,
    title: "Ch.11",
    url,
    sortKey: 11
})
const readingsByNumber = async () => {
    const events = (await db.historyEvents.toArray()).filter(event => event.type === "completed")
    const marks = new Set((await db.progress.toArray()).flatMap(row => (row.completed ? [row.chapterId] : [])))
    return (await db.chapters.toArray())
        .filter(row => row.url.startsWith(at("")))
        .toSorted((a, b) => a.sortKey - b.sortKey)
        .map(({ id, url, sortKey }) => [
            url.slice(at("").length),
            sortKey,
            marks.has(id),
            events.filter(event => event.chapterId === id).length
        ])
}

describe("a half chapter filed as the whole one", () => {
    beforeEach(async () => {
        vi.useFakeTimers({ toFake: ["Date"] })
        await Promise.all(db.tables.map(table => table.clear()))
        await visit("11-5-vf")
    })
    afterEach(() => void vi.useRealTimers())

    it("moves with every row it has", async () => {
        const row = listed("demo:11", at("11-5-vf"))
        await db.chapters.put(row)
        await db.progress.put({
            mangaId: TITLE,
            chapterId: row.id,
            pageIndex: 0,
            pageCount: 1,
            completed: true,
            updatedAt: 5
        })
        await db.historyEvents.add({ mangaId: TITLE, chapterId: row.id, type: "completed", occurredAt: 5 })
        await visit("11-vf")
        expect(await readingsByNumber()).toEqual([
            ["11-vf", 11, true, 1],
            ["11-5-vf", 11.5, true, 1]
        ])
        expect((await db.manga.get(TITLE))?.lastReadChapterNumber).toBe(11.5)
    })

    it("moves beside rows whose address does not parse", async () => {
        const broken = ["chapter-11-5.html", "", "http://", "/chapter-11-5-vf"]
        await db.chapters.bulkPut(broken.map((url, at) => listed(`${at}:11`, url)))
        await expect(visit("11-vf")).resolves.toMatchObject({ tracked: true, chapterNumber: 11 })
        expect(await readingsByNumber()).toEqual([
            ["11-vf", 11, true, 1],
            ["11-5-vf", 11.5, true, 1]
        ])
    })
})
