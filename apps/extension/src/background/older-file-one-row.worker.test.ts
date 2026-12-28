import "fake-indexeddb/auto"
import { readFileSync } from "node:fs"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { FORMS, siteOf, webOf } from "../test-support/chapter-sites"
import { accountAnswer, FakeAccount } from "../test-support/fake-account"
import { keptOf, LIBRARY, page, SITES } from "../test-support/released-library"
import { quiet, rowsOf, startWorker, type SavedDevice, type WholeWorker } from "../test-support/whole-worker"

// A file or restore point can name a chapter by another row than the library: it was opened before its site was added, or
// 0.35.3 read another number in its address. It is one chapter as soon as the import is done, not only after a check.
const ENTRY = () => import("../../entrypoints/background")
const NOW = Date.UTC(2026, 11, 1, 8)
const DAY = 86_400_000
const NEW: SavedDevice = { at: NOW, databases: [], storage: {} }
const fixture = (name: string) =>
    JSON.parse(readFileSync(new URL(`../../fixtures/released-0.35.3/${name}`, import.meta.url), "utf8"))
type Row = { id: string; mangaId: string; chapterId: string; url: string }

beforeEach(quiet)
afterEach(() => vi.restoreAllMocks())

const importFile = (worker: WholeWorker, envelope: unknown) =>
    worker.ask({ type: "data:import", envelope: structuredClone(envelope) })

function readerOf(form: string) {
    const site = siteOf(form, "older")
    const account = new FakeAccount()
    const web = {
        page: webOf([site], ({ before }) => before),
        api: (url: URL, init?: RequestInit) => accountAnswer(account, url, init)
    }
    const at = (i: number) => site.at(site.before[i]![0])
    return {
        kept: async (worker: WholeWorker) => keptOf(await worker.save(), site),
        turnsOn: (worker: WholeWorker) => worker.turnOn(at(2)),
        opens: (saved: SavedDevice = NEW) => startWorker(ENTRY, web, saved),
        // Reads the first two chapters of a site that is not added.
        async reads(worker: WholeWorker) {
            await worker.tell("runtime.onInstalled", { reason: "install" })
            for (const i of [0, 1]) await worker.visit(at(i))
        },
        // Adds the site at the third one and has its list read.
        async adds(worker: WholeWorker) {
            await worker.visit(at(2))
            expect(await worker.add(at(2))).toMatchObject({ ok: true })
            await worker.visit(at(2))
            await worker.check()
        }
    }
}

describe.each(Object.keys(FORMS))("a chapter address of the form %s", form => {
    it("leaves the library as it was when a file from before the site was added is imported", async () => {
        const reader = readerOf(form)
        const worker = await reader.opens()
        await reader.reads(worker)
        const envelope = await worker.ask({ type: "data:export" })
        await reader.adds(worker)
        const before = await reader.kept(worker)
        await importFile(worker, envelope)
        expect(await reader.kept(worker)).toEqual(before)
        await worker.check()
        expect(await reader.kept(worker)).toEqual(before)
    })

    it("puts what was opened here on the list a file brings", async () => {
        const reader = readerOf(form)
        const other = await reader.opens()
        await reader.reads(other)
        await reader.adds(other)
        const whole = await reader.kept(other)
        const envelope = await other.ask({ type: "data:export" })
        const worker = await reader.opens()
        await reader.reads(worker)
        await importFile(worker, envelope)
        // The file's site has no access of its own on this device yet.
        await reader.turnsOn(worker)
        const { chapters, position, titles } = await reader.kept(worker)
        expect(chapters).toEqual(whole.chapters)
        expect([position, titles]).toEqual([whole.position, 1])
    })
})

const FIRST = {
    "a check": worker => worker.check(),
    "the last read chapters opened again": async worker => {
        for (const { site, at } of LIBRARY) await worker.visit(at(site.before[2]![0]))
    },
    "nothing yet": async () => {}
} satisfies Record<string, (worker: WholeWorker) => Promise<unknown>>

it.each(Object.entries(FIRST))("a file of 0.35.3 changes no chapter after the update and %s", async (_, first) => {
    const worker = await startWorker(ENTRY, { page: page(site => site.before) }, fixture("library.json"))
    await worker.updated()
    await first(worker)
    const before = await worker.save()
    await importFile(worker, fixture("backup.json"))
    const after = await worker.save()
    for (const site of SITES) {
        const [was, is] = [keptOf(before, site), keptOf(after, site)]
        expect([is.chapters, is.position, is.titles], site.name).toEqual([was.chapters, was.position, 1])
    }
})

// A point can be made while a chapter is there twice, as an import left it until the next check up to this version.
it("brings a chapter back twice from a restore point that has it twice, and once after a check", async () => {
    const reader = readerOf("plain")
    const worker = await reader.opens()
    await reader.reads(worker)
    await reader.adds(worker)
    const before = await reader.kept(worker)
    await importFile(worker, await worker.ask({ type: "data:export" }))
    const saved = await worker.save()
    const [point] = rowsOf<{ id: number; envelope: { data: Record<string, Row[]> } }>(saved, "backups").slice(-1)
    const { chapters, progress, historyEvents } = point!.envelope.data as Record<string, Row[]>
    const first = chapters!.find(row => progress!.some(mark => mark.chapterId === row.id))!
    const again = `${first.mangaId}:ext:ch-10`
    chapters!.push({ ...first, id: again })
    progress!.push({ ...progress!.find(mark => mark.chapterId === first.id)!, chapterId: again })
    historyEvents!.push(
        ...historyEvents!
            .filter(event => event.chapterId === first.id)
            .map(({ id: _id, ...event }) => ({ ...event, chapterId: again }) as Row)
    )
    const next = await reader.opens(saved)
    await next.ask({ type: "data:backup:restore", id: point!.id })
    const rows = rowsOf<Row>(await next.save(), "chapters").map(({ id }) => id)
    expect(rows.sort()).toEqual(chapters!.map(({ id }) => id).sort())
    await next.check()
    expect(await reader.kept(next)).toEqual(before)
})

it.each([
    ["the device with the file syncs first", [0, 1, 0]],
    ["the other device syncs first", [1, 0, 1]]
])("leaves two devices alike when one of them imports an older file: %s", async (_, order) => {
    const reader = readerOf("date")
    const devices: SavedDevice[] = []
    let time = NOW
    const on = async (at: number, act: (worker: WholeWorker) => Promise<unknown>) => {
        const worker = await reader.opens({ ...(devices[at] ?? NEW), at: (time += DAY) })
        await act(worker)
        devices[at] = await worker.save()
        return reader.kept(worker)
    }
    const sync = async (worker: WholeWorker) => {
        expect((await worker.ask({ type: "account:sync" }))["syncProblem"]).toBeUndefined()
    }
    const login = (worker: WholeWorker) => worker.ask({ type: "account:link", token: "made-up-token" })
    let envelope: unknown
    await on(0, async worker => {
        await reader.reads(worker)
        envelope = await worker.ask({ type: "data:export" })
        await reader.adds(worker)
        await login(worker)
        await sync(worker)
    })
    const other = await on(1, async worker => {
        await worker.tell("runtime.onInstalled", { reason: "install" })
        await login(worker)
        await sync(worker)
    })
    const own = await on(0, sync)
    await on(0, worker => importFile(worker, envelope))
    for (const at of order) await on(at, sync)
    const [first, second] = [await on(0, sync), await on(1, sync)]
    expect(first).toEqual(own)
    expect([second.position, second.chapters]).toEqual([other.position, other.chapters])
    expect(second.position).toBe(first.position)
})
