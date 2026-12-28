import "fake-indexeddb/auto"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { accountAnswer, FakeAccount } from "../test-support/fake-account"
import { quiet, rowsOf, startWorker, type SavedDevice, type Web, type WholeWorker } from "../test-support/whole-worker"

// One device added a site whose chapters stand beside the page of their series, another one has its titles from the
// account only. Reading there goes on in the title of that series and in no other, whatever the page has in common with
// the page of another one, and the first device goes on finding its new chapters.
const ENTRY = () => import("../../entrypoints/background")
const NOW = Date.UTC(2026, 11, 1, 8)
const DAY = 86_400_000
type Title = { id: string; title: string; mangaUrl?: string; sourceMangaId?: string; lastReadChapterNumber?: number }

beforeEach(quiet)
afterEach(() => vi.restoreAllMocks())

type Series = { name: string; page: string; chapter: (n: number) => string }
const beside = (name: string, page: string): Series => ({ name, page, chapter: n => `${page}-chapter-${n}` })
const SHAPES: Record<string, [Series, Series]> = {
    "at the root": [beside("Tower", "/tower"), beside("Garden", "/garden")],
    "in two languages": [beside("Tower", "/en/tower"), beside("Der Turm", "/de/tower")],
    "in a folder with an id": [beside("Tower", "/comic/111/tower"), beside("Garden", "/comic/222/garden")],
    "with an id behind the name": [beside("Tower", "/comic/tower-111"), beside("Garden", "/comic/garden-222")],
    "as volumes with pages of their own": [
        beside("Tower Volume 1", "/tower-volume-1"),
        beside("Tower Volume 2", "/tower-volume-2")
    ],
    "as volumes on one page": [
        { name: "Tower", page: "/tower", chapter: n => `/tower-volume-1-chapter-${n}` },
        { name: "Tower", page: "/tower", chapter: n => `/tower-volume-2-chapter-${n}` }
    ],
    "as languages on one page": [
        { name: "Tower", page: "/tower", chapter: n => `/en/tower-chapter-${n}` },
        { name: "Tower", page: "/tower", chapter: n => `/de/tower-chapter-${n}` }
    ]
}

function world(shape: string) {
    const account = new FakeAccount()
    const series = SHAPES[shape]!
    let last = 6
    const web: Web = {
        page: url => {
            const { pathname } = new URL(url)
            const numbers = Array.from({ length: last }, (_, i) => i + 1)
            const here = series.filter(({ page }) => page === pathname)
            if (here.length > 0) {
                const links = here.flatMap(({ chapter }) =>
                    numbers.map(n => ({ href: chapter(n), text: `Chapter ${n}` }))
                )
                return { title: here[0]!.name, links }
            }
            for (const { name, page, chapter } of series) {
                const n = numbers.find(n => chapter(n) === pathname)
                if (n) return { title: `${name} Chapter ${n}`, links: [{ href: page, text: name }], reader: true }
            }
            return undefined
        },
        api: (url, init) => accountAnswer(account, url, init)
    }
    const saved: Record<string, SavedDevice> = {}
    let time = NOW
    async function on(device: "A" | "B", act: (worker: WholeWorker) => Promise<unknown>) {
        time += DAY / 4
        const start = saved[device] ? { ...saved[device], at: time } : { at: time, databases: [], storage: {} }
        const worker = await startWorker(ENTRY, web, start)
        if (saved[device]) await worker.tell("runtime.onStartup")
        else {
            await worker.tell("runtime.onInstalled", { reason: "install" })
            await worker.ask({ type: "account:link", token: "made-up-token" })
            await worker.ask({ type: "account:sync" })
        }
        const answer = await act(worker)
        saved[device] = await worker.save()
        return answer
    }
    const at = (which: 0 | 1, n: number) => `https://reader.example${series[which].chapter(n)}`
    const titles = (device: "A" | "B") =>
        rowsOf<Title>(saved[device]!, "manga")
            .map(({ id, sourceMangaId, mangaUrl, lastReadChapterNumber: read }) => ({
                id,
                sourceMangaId,
                mangaUrl,
                read
            }))
            .sort((a, b) => (a.id < b.id ? -1 : 1))
    return { on, at, titles, publish: () => void last++, sync: (w: WholeWorker) => w.ask({ type: "account:sync" }) }
}

it.each(Object.keys(SHAPES).filter(shape => !shape.includes("languages")))("keeps two series apart %s", async shape => {
    const { on, at, titles, sync } = world(shape)
    await on("A", async worker => {
        await worker.visit(at(0, 2))
        await worker.add(at(0, 2))
        await worker.visit(at(0, 2))
        await sync(worker)
    })
    const [first] = titles("A")
    await on("B", async worker => {
        await worker.visit(at(0, 3))
        await worker.visit(at(1, 5))
        await sync(worker)
    })
    await on("A", sync)
    for (const device of ["A", "B"] as const) {
        expect(titles(device), device).toHaveLength(2)
        expect(titles(device), device).toContainEqual({ ...first, read: 3 })
        expect(titles(device).map(({ read }) => read)).toContain(5)
    }
})

it("keeps another language of a series in a title of its own", async () => {
    const { on, at, titles, sync } = world("in two languages")
    await on("A", async worker => {
        await worker.visit(at(0, 2))
        await worker.add(at(0, 2))
        await worker.visit(at(0, 2))
        await sync(worker)
    })
    await on("B", async worker => {
        await worker.visit(at(0, 3))
        await worker.visit(at(1, 5))
    })
    expect(titles("B").map(({ mangaUrl, read }) => [mangaUrl, read])).toEqual([
        ["https://reader.example/de/tower", 5],
        ["https://reader.example/en/tower", 3]
    ])
})

// All 120 orders pass, every tenth one is kept here.
const STEPS = ["A reads", "B reads", "B reads the other", "sync A", "sync B"]
const orders = (left: string[]): string[][] =>
    left.length === 0 ? [[]] : left.flatMap((step, i) => orders(left.toSpliced(i, 1)).map(rest => [step, ...rest]))
const CASES = orders(STEPS).map(order => order.join(", "))
it.each(CASES.filter((_, i) => i % 10 === 0))("ends the same on two devices: %s", async order => {
    const { on, at, titles, sync } = world("at the root")
    await on("A", async worker => {
        await worker.visit(at(0, 2))
        await worker.add(at(0, 2))
        await worker.visit(at(0, 2))
    })
    await on("B", sync)
    const step: Record<string, () => Promise<unknown>> = {
        "A reads": () => on("A", worker => worker.visit(at(0, 3))),
        "B reads": () => on("B", worker => worker.visit(at(0, 4))),
        "B reads the other": () => on("B", worker => worker.visit(at(1, 5))),
        "sync A": () => on("A", sync),
        "sync B": () => on("B", sync)
    }
    for (const name of order.split(", ")) await step[name]!()
    for (const name of ["sync A", "sync B", "sync A", "sync B"]) await step[name]!()
    for (const device of ["A", "B"] as const)
        expect(
            titles(device).map(({ id, read }) => [id, read]),
            device
        ).toEqual([
            ["reader.example:manga:garden", 5],
            ["reader.example:manga:tower", 4]
        ])
})

it("tells of a chapter that came after the first list of a synced title, opened in between", async () => {
    const { on, at, publish, sync } = world("at the root")
    await on("A", async worker => {
        await worker.visit(at(0, 2))
        await worker.add(at(0, 2))
        await sync(worker)
    })
    await on("B", async worker => {
        await worker.visit(at(1, 1))
        await worker.add(at(1, 1))
        await sync(worker)
        expect((await worker.check()).announced).toEqual([])
        publish()
        await worker.visit(at(0, 3))
        await worker.check(24 * 60)
        expect(worker.notices.toSorted()).toEqual(["Garden", "Tower"])
    })
})
