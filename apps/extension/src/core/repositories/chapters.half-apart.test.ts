import "fake-indexeddb/auto"
import type { ChapterRecord } from "@amr/contracts"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cpuMs } from "../../test-support/cpu-time"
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

    it("joins the row its number has already, at another address", async () => {
        await db.chapters.put({ ...listed("demo:11.5", at("11.5")), title: "Ch.11.5", sortKey: 11.5 })
        await visit("11-vf")
        expect(await readingsByNumber()).toEqual([
            ["11-vf", 11, true, 1],
            ["11.5", 11.5, true, 1]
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

// Part 10 of a chapter and part 1 are one number and two chapters.
describe("part 10 of a chapter", () => {
    const chapters = ["11-10", "11-1", "11"].map(ending => `${ending}.html`)
    const read = [
        ["11.html", 11, true, 1],
        ["11-1.html", 11.1, true, 1],
        ["11-10.html", 11.1, true, 1]
    ]
    const readings = async () => (await readingsByNumber()).toSorted(([a], [b]) => String(b).length - String(a).length)
    const store = async (id: string, sortKey: number) => {
        const row = { ...listed("", at("11-10.html")), id: `${TITLE}:ext:${id}`, title: `Chapter ${sortKey}`, sortKey }
        await visit("10.html")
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
    }
    const opened = (order: string[]) => async () => {
        for (const ending of [...order, ...order]) await visit(ending)
        await db.chapters.where("url").equals(at("10.html")).delete()
        expect((await readings()).toReversed()).toEqual(expect.arrayContaining(read))
        expect(await db.chapters.count()).toBe(3)
    }

    beforeEach(async () => {
        vi.useFakeTimers({ toFake: ["Date"] })
        await Promise.all(db.tables.map(table => table.clear()))
    })
    afterEach(() => void vi.useRealTimers())

    it("is a chapter beside part 1, whichever is opened first", opened(chapters))
    it("is one too in the other order", opened(chapters.toReversed()))
    it.each([
        ["the whole chapter", "ch-11", 11],
        ["part 1", "ch-11.1", 11.1]
    ])("moves out of the row of %s, where an earlier version filed it", async (_, id, sortKey) => {
        await store(id, sortKey)
        await opened(["11.html", "11-1.html", "11-10.html"])()
    })
})

describe("a title of a thousand chapters", () => {
    it("has a hundred halves set apart without holding up the background", async () => {
        const rows = Array.from({ length: 1000 }, (_, i) => i + 1).map((number): ChapterRecord => {
            const isHalf = number % 10 === 0
            const id = isHalf ? `${TITLE}:ext:ch-${number}` : `${SOURCE}:chapter:demo:${number}`
            const url = at(isHalf ? `${number}-5-vf` : `${number}`)
            return { ...listed("", url), id, title: `Chapter ${number}`, sortKey: number }
        })
        await visit("1")
        await db.chapters.clear()
        await db.chapters.bulkPut(rows)
        await db.progress.bulkPut(
            rows.map(({ id }) => ({
                mangaId: TITLE,
                chapterId: id,
                pageIndex: 0,
                pageCount: 1,
                completed: true,
                updatedAt: 1
            }))
        )
        await visit("1001-vf")
        const started = cpuMs()
        await visit("1002-vf")
        expect(cpuMs() - started).toBeLessThan(3000)
        const halves = (await db.chapters.toArray()).filter(row => !Number.isInteger(row.sortKey))
        expect(halves.map(row => row.id).sort()).toEqual(
            rows
                .filter(row => row.url.endsWith("-5-vf"))
                .map(row => `${row.id}.5`)
                .sort()
        )
        const marks = await db.progress.bulkGet(halves.map(row => row.id))
        expect(marks.every(mark => mark?.completed)).toBe(true)
    }, 60_000)
})
