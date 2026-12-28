import "fake-indexeddb/auto"
import Dexie from "dexie"
import { fakeBrowser } from "wxt/testing"
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { siteOf, webOf } from "../test-support/chapter-sites"
import { whileStorageFails } from "../test-support/failing-storage"
import { accountAnswer, FakeAccount } from "../test-support/fake-account"
import { quiet, startWorker, TAB, type SavedDevice, type Web, type WholeWorker } from "../test-support/whole-worker"

// Every write of what the reader does fails once, one after another, and then all of them from one on. What the reader
// has must be as it was, and doing it again when storage works must give what it gives when nothing fails.
type Row = Record<string, any>
const one = siteOf("plain", "one")
const two = siteOf("plain", "two")
const READER_TABLES = ["manga", "sourceLinks", "chapters", "progress", "historyEvents", "pageBookmarks"]

let account = new FakeAccount()
let worker: WholeWorker
let start: SavedDevice
let file: Row
let [idOne, idTwo] = ["", ""]

const rowsIn = (device: SavedDevice, table: string) =>
    device.databases.flatMap(({ stores }) => stores).find(({ name }) => name === table)!.rows as Row[]

// Times differ from run to run, and so do the numbers of history rows and restore points.
const withoutTimes = (value: unknown): unknown => {
    if (typeof value === "number") return value > 1.5e12 ? "time" : value
    if (Array.isArray(value)) return value.map(withoutTimes)
    if (!value || typeof value !== "object") return value
    const entries = Object.entries(value).filter(([key, held]) => held !== undefined && key !== "point")
    return Object.fromEntries(entries.sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, v]) => [key, withoutTimes(v)]))
}
async function library(): Promise<Record<string, string[]>> {
    const device = await worker.save()
    const plain = (table: string) => (row: Row) =>
        JSON.stringify(withoutTimes(table === "historyEvents" ? { ...row, id: 0 } : row))
    return Object.fromEntries(READER_TABLES.map(table => [table, rowsIn(device, table).map(plain(table)).sort()]))
}

async function backToStart(): Promise<void> {
    account = new FakeAccount()
    const { db } = await import("../core/db/database")
    await db.transaction("rw", db.tables, async () => {
        for (const table of db.tables) {
            await table.clear()
            await table.bulkPut(structuredClone(rowsIn(start, table.name)) as never[])
        }
    })
    const kept = await new Dexie("storyhoard-protected").open()
    await kept.table("kv").clear()
    await kept.table("kv").bulkPut(structuredClone(rowsIn(start, "kv")))
    kept.close()
    await fakeBrowser.storage.local.clear()
    await fakeBrowser.storage.local.set(structuredClone(start.storage))
}

const changeSource = () =>
    worker.ask<{ backupId: number }>({
        type: "title:source-change",
        mangaId: idOne,
        sourceId: idTwo.split(":manga:")[0]!,
        sourceMangaId: "plain-two",
        mangaUrl: two.seriesUrl
    })
const WEB: Web = {
    page: webOf(
        [one, two, siteOf("plain", "three")],
        site => site.before,
        () => true
    ),
    api: (url, init) => accountAnswer(account, url, init)
}
const link = () => worker.ask({ type: "account:link", token: "made-up-token" })

beforeAll(async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    vi.spyOn(console, "warn").mockImplementation(() => {})
    worker = await startWorker(() => import("../../entrypoints/background"), WEB)
    for (const site of [one, two]) {
        const at = site.at(site.before[0]![0])
        await worker.visit(at)
        await worker.add(at)
    }
    const titles = rowsIn(await worker.save(), "manga")
    idOne = titles.find(({ title }) => title.includes("One"))!["id"]
    idTwo = titles.find(({ title }) => title.includes("Two"))!["id"]
    file = structuredClone(await worker.ask<Row>({ type: "data:export" }))
    for (const row of file["data"].manga)
        Object.assign(row, { notes: "from the file", categories: ["Kite"], rating: 3 })
    await worker.ask({ type: "library:rate", mangaId: idOne, rating: 5 })
    await worker.ask({ type: "library:note", mangaId: idTwo, note: "mine" })
    start = await worker.save()
}, 60_000)

// A visit, with nothing stored but the count of visits, whose failure nobody waits for.
const visitUnstored = (at: string) =>
    whileStorageFails({ at: 1, always: true, counts: (_where, what) => !what.includes("analyticsEvents") }, () =>
        worker.visit(at)
    )

beforeEach(backToStart)

describe("when storage fails", { timeout: 60_000 }, () => {
    it.each<[string, () => Promise<unknown>]>([
        ["a rating", () => worker.ask({ type: "library:rate", mangaId: idOne, rating: 2 })],
        ["a removal", () => worker.ask({ type: "library:remove", mangaId: idOne })],
        ["a merge", () => worker.ask({ type: "library:merge", primaryId: idOne, loserIds: [idTwo] })],
        ["an emptied library", () => worker.ask({ type: "library:clear" })],
        ["an import", () => worker.ask({ type: "data:import", envelope: structuredClone(file) })],
        ["another source", changeSource]
    ])("%s is done or not done, and works the next time", async (_what, act) => {
        const was = await library()
        const { error, writes } = await whileStorageFails({ at: Infinity }, act)
        expect(error).toBeUndefined()
        expect(writes.length).toBeGreaterThan(0)
        const done = await library()
        expect(done).not.toEqual(was)

        for (const always of [false, true])
            for (let at = 1; at <= writes.length; at++) {
                await backToStart()
                const failed = await whileStorageFails({ at, always }, async () => {
                    await act().finally(quiet)
                })
                const where = `${always ? "all from" : "only"} write ${at} (${writes[at - 1]})`
                expect(await library(), `${where}, ${String(failed.error)}`).toEqual(failed.error ? was : done)
                if (failed.error) await act()
                expect(await library(), `${where}, done again`).toEqual(done)
            }
    })

    it("keeps a chapter opened again once storage works, after a visit that could not be stored", async () => {
        const at = one.at("11")
        const was = await library()
        await visitUnstored(at)
        expect(await library()).toEqual(was)

        await worker.visit(at)
        const [title] = rowsIn(await worker.save(), "manga").filter(({ id }) => id === idOne)
        expect(title).toMatchObject({ lastReadChapterNumber: 11 })
    })

    // A notice for a visit that could not be stored, from a reader whose last visit was stored.
    const toldBy = async (act: () => Promise<unknown>) => {
        const before = worker.notices.length
        await act()
        return worker.notices.slice(before)
    }
    const NOT_SAVED = [
        "StoryHoard could not save the chapter you opened: your storage is full, or the browser cannot write to it. Free some space, then open the chapter again."
    ]

    it("tells the reader once that a chapter opened could not be stored, until one is stored again", async () => {
        await worker.visit(one.at("11"))
        expect(await toldBy(() => visitUnstored(one.at("12")))).toEqual(NOT_SAVED)
        expect(await toldBy(() => visitUnstored(two.at("11")))).toEqual([])
        expect(await toldBy(() => worker.visit(one.at("12")))).toEqual([])
        expect(await toldBy(() => visitUnstored(two.at("11")))).toEqual(NOT_SAVED)
    })

    it("tells it when chapters are not added by themselves, and of a site that was only detected", async () => {
        await worker.visit(one.at("11"))
        const detected = siteOf("plain", "three")
        expect(await toldBy(() => visitUnstored(detected.at("11")))).toEqual(NOT_SAVED)

        await worker.ask({ type: "settings:update", settings: { autoAdd: false } })
        await worker.visit(one.at("12"))
        expect(await toldBy(() => visitUnstored(two.at("11")))).toEqual(NOT_SAVED)
    })

    it("says nothing of a page that is no chapter", async () => {
        await worker.visit(one.at("11"))
        expect(await toldBy(() => visitUnstored(one.seriesUrl))).toEqual([])
        expect(await toldBy(() => visitUnstored(new URL("/about", one.seriesUrl).href))).toEqual([])
    })

    it("stores the chapter when its page is loaded again once storage works", async () => {
        await visitUnstored(one.at("11"))
        const tab = { id: TAB, url: one.at("11") }
        await worker.tell("tabs.onUpdated", TAB, { status: "loading" }, { ...tab, status: "loading" })
        await worker.tell("tabs.onUpdated", TAB, { status: "complete" }, { ...tab, status: "complete" })
        const [title] = rowsIn(await worker.save(), "manga").filter(({ id }) => id === idOne)
        expect(title).toMatchObject({ lastReadChapterNumber: 11 })
    })

    it("does not tell it again after the background was stopped", async () => {
        await worker.visit(one.at("11"))
        expect(await toldBy(() => visitUnstored(one.at("12")))).toEqual(NOT_SAVED)
        const session = await fakeBrowser.storage.session.get()
        worker = await startWorker(
            async () => {
                await fakeBrowser.storage.session.set(session)
                return import("../../entrypoints/background")
            },
            WEB,
            await worker.save()
        )
        expect(await toldBy(() => visitUnstored(two.at("11")))).toEqual([])
        await worker.visit(one.at("12"))
        expect(await toldBy(() => visitUnstored(two.at("11")))).toEqual(NOT_SAVED)
    })

    it("keeps a title and its copy on the account when its removal fails", async () => {
        await link()
        const was = await library()
        const held = [...account.live().keys()].sort()
        expect(held).toHaveLength(2)
        const { error } = await whileStorageFails(
            { at: 1, always: true, counts: (_where, what) => what.includes("manga") || what.includes("kv") },
            () => worker.ask({ type: "library:remove", mangaId: idOne })
        )
        expect(error).toBeDefined()

        await worker.ask({ type: "account:sync" })

        expect(await library()).toEqual(was)
        expect([...account.live().keys()].sort()).toEqual(held)
    })
})
