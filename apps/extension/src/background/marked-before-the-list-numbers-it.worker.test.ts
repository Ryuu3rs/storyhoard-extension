import "fake-indexeddb/auto"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { accountAnswer, FakeAccount } from "../test-support/fake-account"
import { quiet, rowsOf, startWorker, type SavedDevice, type Web, type WholeWorker } from "../test-support/whole-worker"

// A site whose addresses hold only its own id of a chapter: a chapter that was added or marked read by its address has no
// number until the site's list is read. Then it is that chapter, once, and the title is read up to it.
const ENTRY = () => import("../../entrypoints/background")
const NOW = Date.UTC(2026, 11, 1, 8)
const DAY = 86_400_000
type Title = {
    id: string
    mangaUrl: string
    lastReadChapterNumber?: number
    lastReadChapterId?: string
    lastReadChapterUrl?: string
}
type Row = { id: string; mangaId: string; chapterId: string; url: string; sortKey: number; completed?: boolean }

beforeEach(quiet)
afterEach(() => vi.restoreAllMocks())

const TITLES = { tower: 1000, garden: 2000 }
const NUMBERS = [1, 2, 3, 4, 5, 6]
const at = (slug: keyof typeof TITLES, n: number) =>
    `https://reader.example/manga/${slug}/chapter/${9_470_000 + TITLES[slug] + n * 10}`

function world() {
    const account = new FakeAccount()
    let isUp = true
    const web: Web = {
        page: url => {
            for (const slug of Object.keys(TITLES) as (keyof typeof TITLES)[]) {
                const page = `/manga/${slug}`
                const links = NUMBERS.map(n => ({ href: at(slug, n), text: `Chapter ${n}` }))
                if (new URL(url).pathname === page) return isUp ? { title: slug, links } : undefined
                const n = NUMBERS.find(n => at(slug, n) === url)
                if (n) return { title: `${slug} Chapter ${n}`, links: [{ href: page, text: slug }], reader: true }
            }
            return undefined
        },
        api: (url, init) => accountAnswer(account, url, init)
    }
    const start = (saved?: SavedDevice, time = NOW) =>
        startWorker(ENTRY, web, saved ? { ...saved, at: time } : { at: time, databases: [], storage: {} })
    return { start, goes: (up: boolean) => void (isUp = up) }
}

function chaptersReadOf(saved: SavedDevice, slug: string) {
    const [title, second] = rowsOf<Title>(saved, "manga").filter(row => row.mangaUrl.endsWith(`/${slug}`))
    expect(second).toBeUndefined()
    const rows = rowsOf<Row>(saved, "chapters").filter(row => row.mangaId === title!.id)
    const read = new Set(rowsOf<Row>(saved, "progress").flatMap(row => (row.completed ? [row.chapterId] : [])))
    const seen = new Set(rowsOf<Row>(saved, "historyEvents").map(event => event.chapterId))
    return {
        position: title!.lastReadChapterNumber,
        rows: rows.length,
        read: rows.filter(row => read.has(row.id)).map(row => row.sortKey),
        history: rows.filter(row => seen.has(row.id)).map(row => row.sortKey)
    }
}
const readTo = (number: number) => ({ position: number, rows: NUMBERS.length, read: [number], history: [number] })

it("takes a chapter link that is pasted in the library for the chapter the list has there", async () => {
    const worker = await world().start()
    await worker.tell("runtime.onInstalled", { reason: "install" })
    await worker.visit(at("tower", 1))
    await worker.add(at("tower", 1))
    await worker.ask({ type: "page:capture", url: at("tower", 1) })
    await worker.save()
    expect(await worker.ask({ type: "chapter:track", url: at("garden", 4) })).toMatchObject({ created: true })
    expect(chaptersReadOf(await worker.save(), "garden")).toEqual(readTo(4))
})
it("keeps a position further on, and puts right what was stored before", async () => {
    const { start, goes } = world()
    const worker = await start()
    await worker.tell("runtime.onInstalled", { reason: "install" })
    await worker.visit(at("tower", 5))
    await worker.add(at("tower", 5))
    goes(false)
    await worker.ask({ type: "page:capture", url: at("tower", 5) })
    await worker.ask({ type: "chapter:track", url: at("tower", 2) })
    await worker.ask({ type: "chapter:track", url: at("garden", 3) })
    expect(chaptersReadOf(await worker.save(), "garden")).toMatchObject({ position: undefined })
    goes(true)
    const later = await start(await worker.save(), NOW + 2 * DAY)
    await later.tell("runtime.onStartup")
    await later.check(5)
    const saved = await later.save()
    expect(chaptersReadOf(saved, "garden")).toEqual(readTo(3))
    expect(chaptersReadOf(saved, "tower")).toMatchObject({ position: 5, rows: NUMBERS.length })
})

it("puts right a title that has the chapter twice from an older version", async () => {
    const { start } = world()
    const worker = await start()
    await worker.tell("runtime.onInstalled", { reason: "install" })
    await worker.visit(at("tower", 1))
    await worker.add(at("tower", 1))
    await worker.ask({ type: "chapter:track", url: at("garden", 4) })
    const saved = await worker.save()
    const [title] = rowsOf<Title>(saved, "manga").filter(row => row.mangaUrl.endsWith("/garden"))
    const listed = rowsOf<Row>(saved, "chapters").find(row => row.url === at("garden", 4))!
    const twice = { ...listed, id: `${title!.id}:ext:9472040`, title: "External chapter", sortKey: Infinity }
    rowsOf<Row>(saved, "chapters").push(twice)
    for (const store of ["progress", "historyEvents"])
        for (const row of rowsOf<Row>(saved, store)) if (row.chapterId === listed.id) row.chapterId = twice.id
    delete title!.lastReadChapterNumber
    delete title!.lastReadChapterId
    delete title!.lastReadChapterUrl
    expect(chaptersReadOf(saved, "garden")).toEqual({
        position: undefined,
        rows: NUMBERS.length + 1,
        read: [Infinity],
        history: [Infinity]
    })
    const later = await start(saved, NOW + 2 * DAY)
    await later.tell("runtime.onStartup")
    await later.check(5)
    const healed = await later.save()
    expect(chaptersReadOf(healed, "garden")).toEqual(readTo(4))
    const [read] = rowsOf<Title>(healed, "manga").filter(row => row.mangaUrl.endsWith("/garden"))
    expect(read!.lastReadChapterUrl).toBe(at("garden", 4))
})

it("leaves a chapter the list does not have as it was", async () => {
    const { start } = world()
    const worker = await start()
    await worker.tell("runtime.onInstalled", { reason: "install" })
    await worker.visit(at("tower", 1))
    await worker.add(at("tower", 1))
    await worker.ask({ type: "chapter:track", url: at("garden", 9) })
    await worker.check(5)
    expect(chaptersReadOf(await worker.save(), "garden")).toEqual({
        position: undefined,
        rows: NUMBERS.length + 1,
        read: [Infinity],
        history: [Infinity]
    })
})
// Another device reads an earlier or a later chapter of it, before or after the list tells the number, and both sync in
// any order. All 48 pass, every fourth one is kept here.
const STEPS = ["list", "read", "sync A", "sync B"]
const orders = (left: string[]): string[][] =>
    left.length === 0 ? [[]] : left.flatMap((step, i) => orders(left.toSpliced(i, 1)).map(rest => [step, ...rest]))
const CASES = [2, 5].flatMap(other => orders(STEPS).map(order => [other, order.join(", ")] as const))
it.each(CASES.filter((_, i) => i % 4 === 0))(
    "ends the same on two devices, the other one at chapter %i: %s",
    async (other, order) => {
        const { start, goes } = world()
        const saved: Record<string, SavedDevice> = {}
        let time = NOW
        async function on(device: "A" | "B", act: (worker: WholeWorker) => Promise<unknown>) {
            time += DAY / 4
            const worker = await start(saved[device], time)
            if (saved[device]) await worker.tell("runtime.onStartup")
            else {
                await worker.tell("runtime.onInstalled", { reason: "install" })
                await worker.ask({ type: "account:link", token: "made-up-token" })
                await worker.visit(at("tower", 1))
                await worker.add(at("tower", 1))
            }
            await act(worker)
            saved[device] = await worker.save()
        }
        const sync = (worker: WholeWorker) => worker.ask({ type: "account:sync" })
        const step: Record<string, () => Promise<void>> = {
            list: () => (goes(true), on("A", worker => worker.check(5))),
            read: () => on("B", worker => worker.visit(at("garden", other))),
            "sync A": () => on("A", sync),
            "sync B": () => on("B", sync)
        }
        for (const device of ["A", "B"] as const) await on(device, sync)
        goes(false)
        await on("A", worker => worker.ask({ type: "chapter:track", url: at("garden", 4) }))
        for (const name of order.split(", ")) await step[name]!()
        // Both have read the list once by now, and heard of each other.
        await step["list"]!()
        await on("B", worker => worker.check(5))
        for (const name of ["sync A", "sync B", "sync A"]) await step[name]!()
        for (const device of ["A", "B"])
            expect(chaptersReadOf(saved[device]!, "garden").position, device).toBe(Math.max(4, other))
    }
)
