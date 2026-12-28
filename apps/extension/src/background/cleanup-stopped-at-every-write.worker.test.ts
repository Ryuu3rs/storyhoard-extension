import { beforeAll, describe, expect, it, vi } from "vitest"
import { siteOf, webOf } from "../test-support/chapter-sites"
import { whileStorageFails } from "../test-support/failing-storage"
import { accountAnswer, FakeAccount } from "../test-support/fake-account"
import { startWorker, type SavedDevice, type Web, type WholeWorker } from "../test-support/whole-worker"

// The clean-up joins the titles one series was stored as while its site could not be read. The browser may stop the
// background at any of its writes. What the reader has is then all as before or all joined, a second clean-up gives what
// one that was not stopped gives, and the account ends with the same titles.

type Row = Record<string, any>
type Group = Row & { records: { mangaId: string; matchedBy: string }[] }

const one = siteOf("plain", "one")
const two = siteOf("plain", "two")
let account = new FakeAccount()
const WEB: Web = {
    page: webOf(
        [one, two],
        site => site.before,
        () => true
    ),
    api: (url, init) => accountAnswer(account, url, init)
}
const load = () => import("../../entrypoints/background")
const start = (device: SavedDevice) => startWorker(load, WEB, structuredClone(device))

const rowsIn = (device: SavedDevice, table: string) =>
    device.databases.flatMap(({ stores }) => stores).find(({ name }) => name === table)!.rows as Row[]

let device: SavedDevice
let ID = ""
let parts: string[] = []
let atAccount: Parameters<FakeAccount["holds"]>[0]

beforeAll(async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    vi.spyOn(console, "warn").mockImplementation(() => {})
    const worker = await startWorker(load, WEB)
    for (const site of [one, two]) {
        const at = site.at(site.before[0]![0])
        await worker.visit(at)
        await worker.add(at)
    }
    const saved = await worker.save()
    const titles = rowsIn(saved, "manga")
    const title = titles.find(row => row["title"].includes("One"))!
    ID = title["id"]
    // Read before the site could be read: a title for each of two chapters, with what the reader did to each.
    const { sourceId } = title as { sourceId: string }
    parts = ["10", "12"].map(ending => `${sourceId}:manga:plain-one-chapter-${ending}`)
    const more: Row[] = [
        { notes: "from ten", categories: ["Kite"] },
        { rating: 4, categories: ["Moon"] }
    ]
    for (const table of ["manga", "sourceLinks", "chapters", "progress", "historyEvents", "covers"]) {
        const rows = rowsIn(saved, table)
        const kept = rows.filter(row => (table === "manga" ? row["id"] : row["mangaId"]) !== ID)
        rows.splice(0, rows.length, ...kept)
    }
    for (const [at, id] of parts.entries()) {
        const number = [10, 12][at]!
        const url = one.at(String(number))
        const chapterId = `${id}:ext:ch-${number}`
        const when = saved.at - (3 - at) * 60_000
        const { sourceMangaId: _series, mangaUrl: _home, ...fallback } = title
        rowsIn(saved, "manga").push({
            ...fallback,
            ...{ id, title: `Plain One ${number}`, normalizedTitle: `plain one ${number}`, sourceUrl: url },
            ...{ latestChapterId: chapterId, latestChapterNumber: number, lastReadChapterId: chapterId },
            ...{ lastReadChapterNumber: number, lastReadChapterUrl: url, lastReadAt: when, updatedAt: when },
            ...more[at]
        })
        rowsIn(saved, "chapters").push({
            id: chapterId,
            mangaId: id,
            sourceId,
            title: "External",
            url,
            sortKey: number
        })
        rowsIn(saved, "progress").push({
            ...{ id: 900 + at, mangaId: id, chapterId, completed: true, pageIndex: 0, updatedAt: when }
        })
        rowsIn(saved, "historyEvents").push({
            ...{ id: 900 + at, mangaId: id, chapterId, type: "completed", occurredAt: when }
        })
    }
    const next = await start(saved)
    await next.ask({ type: "account:link", token: "made-up-token" })
    await next.ask({ type: "account:sync" })
    device = await next.save()
    atAccount = structuredClone([...account.rows.values()])
}, 60_000)

const scan = (worker: WholeWorker) => worker.ask<{ groups: Group[] }>({ type: "library:cleanup:scan" })
const cleanUp = async (worker: WholeWorker, groups: Group[]) =>
    worker.ask<Row>({
        type: "library:cleanup:apply",
        groups: groups.map(({ canonicalId, sourceId, sourceMangaId, mangaUrl, representativeChapterUrl, records }) => ({
            ...{ canonicalId, sourceId, sourceMangaId, mangaUrl, representativeChapterUrl },
            losers: records.map(({ mangaId, matchedBy }) => ({ mangaId, matchedBy }))
        }))
    })

// What the reader sees of the library.
const FIELDS = ["id", "title", "sourceMangaId", "notes", "rating", "lastReadChapterNumber", "latestChapterNumber"]
function library(saved: SavedDevice): Row {
    const chapters = new Map(rowsIn(saved, "chapters").map(row => [row["id"], row["sortKey"]]))
    const read = (table: string) =>
        rowsIn(saved, table)
            .filter(row => row["completed"] ?? row["type"] === "completed")
            .map(row => `${row["mangaId"]} ${chapters.get(row["chapterId"]) ?? "of no chapter"}`)
            .sort()
    return {
        titles: rowsIn(saved, "manga")
            .map(row => [...FIELDS.map(field => row[field]), [...(row["categories"] ?? [])].sort()])
            .sort(),
        chapters: rowsIn(saved, "chapters")
            .map(row => `${row["mangaId"]} ${row["sortKey"]}`)
            .sort(),
        progress: read("progress"),
        history: read("historyEvents")
    }
}

const titlesAtAccount = () => [...account.live().keys()].sort()
const newAccount = () => {
    account = new FakeAccount()
    account.holds(structuredClone(atAccount))
}

describe("a clean-up that is stopped at one of its writes", { timeout: 180_000 }, () => {
    it("is done or not done, and done the next time, here and on the account", async () => {
        newAccount()
        let worker = await start(device)
        const was = library(await worker.save())
        const other = titlesAtAccount().filter(id => !parts.includes(id))
        expect(titlesAtAccount()).toEqual([...parts, ...other].sort())
        const { groups } = await scan(worker)
        const { writes, error } = await whileStorageFails({ at: Infinity }, () => cleanUp(worker, groups))
        expect(error).toBeUndefined()
        const done = library(await worker.save())
        expect(done["titles"][0]).toEqual([ID, "Plain One", "plain-one", "from ten", 4, 12, 12, ["Kite", "Moon"]])
        expect(done["history"]).toHaveLength(was["history"].length)
        expect(done["progress"]).toHaveLength(was["progress"].length)
        await worker.ask({ type: "account:sync" })
        const joined = [ID, ...other].sort()
        expect(titlesAtAccount()).toEqual(joined)

        const seen = new Set<string>()
        for (let at = 1; at <= writes.length; at++) {
            const where = `stopped at write ${at} (${writes[at - 1]})`
            newAccount()
            worker = await start(device)
            await whileStorageFails({ at, always: true }, () => cleanUp(worker, groups))
            worker = await start(await worker.save())
            const left = library(await worker.save())
            const isDone = JSON.stringify(left) === JSON.stringify(done)
            seen.add(isDone ? "done" : "not done")
            expect(left, where).toEqual(isDone ? done : was)

            await worker.ask({ type: "account:sync" })
            expect(library(await worker.save()), `${where}, then synced`).toEqual(left)
            expect(titlesAtAccount(), `${where}, then synced`).toEqual(isDone ? joined : [...parts, ...other].sort())

            const { groups: again } = await scan(worker)
            // The page offers nothing to join once all is joined.
            expect(again).toHaveLength(isDone ? 0 : 1)
            if (!isDone) await cleanUp(worker, again)
            expect(library(await worker.save()), `${where}, done again`).toEqual(done)
            await worker.ask({ type: "account:sync" })
            expect(titlesAtAccount(), `${where}, done again and synced`).toEqual(joined)
            expect(library(await worker.save()), `${where}, done again and synced`).toEqual(done)
        }
        expect([...seen].sort()).toEqual(["done", "not done"])
    })
})
