import "fake-indexeddb/auto"
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest"
import { accountAnswer, FakeAccount } from "../test-support/fake-account"
import { quiet, rowsOf, startWorker, type SavedDevice, type Web, type WholeWorker } from "../test-support/whole-worker"

// A series in two languages, on a site another device added or this one added and took out again. A chapter goes to the
// title whose own page is the page of that chapter. With one title of the series, the other language is read in it too.
const ENTRY = () => import("../../entrypoints/background")
const NOW = Date.UTC(2026, 11, 1, 8)
const DAY = 86_400_000
const NUMBERS = [1, 2, 3, 4, 5, 6]
type Title = { id: string; mangaUrl: string; lastReadChapterNumber?: number }
type Device = "A" | "B" | "C"
type Language = "en" | "de"

// The first worker of a file loads the whole background, which takes many times as long as any test here.
beforeAll(async () => void (await startWorker(ENTRY, { page: () => undefined })), 180_000)
beforeEach(quiet)
afterEach(() => vi.restoreAllMocks())

const FORMS: Record<string, (language: string, n: number) => string> = {
    "beside the series": (language, n) => `/${language}/tower-chapter-${n}`,
    "under the series": (language, n) => `/${language}/tower/chapter-${n}`
}

function world(form: string) {
    const account = new FakeAccount()
    const chapter = FORMS[form]!
    const web: Web = {
        page: url => {
            const { origin, pathname } = new URL(url)
            for (const language of ["en", "de"]) {
                const page = `/${language}/tower`
                const links = NUMBERS.map(n => ({ href: origin + chapter(language, n), text: `Chapter ${n}` }))
                if (pathname === page) return { title: `Tower ${language}`, links }
                const n = NUMBERS.find(n => chapter(language, n) === pathname)
                if (n) {
                    const up = { href: page, text: `Tower ${language}` }
                    return { title: `Tower ${language} Chapter ${n}`, links: [up, ...links], reader: true }
                }
            }
            return undefined
        },
        api: (url, init) => accountAnswer(account, url, init)
    }
    const saved: Record<string, SavedDevice> = {}
    let time = NOW
    async function on(device: Device, act: (worker: WholeWorker) => Promise<unknown>) {
        time += DAY / 4
        const start = saved[device] ? { ...saved[device], at: time } : { at: time, databases: [], storage: {} }
        const worker = await startWorker(ENTRY, web, start)
        if (saved[device]) await worker.tell("runtime.onStartup")
        else {
            await worker.tell("runtime.onInstalled", { reason: "install" })
            await worker.ask({ type: "account:link", token: "made-up-token" })
        }
        await act(worker)
        saved[device] = await worker.save()
    }
    const at = (language: Language, n: number, host = "reader.example") => `https://${host}${chapter(language, n)}`
    const titles = (device: Device) =>
        rowsOf<Title>(saved[device]!, "manga")
            .map(({ mangaUrl, lastReadChapterNumber }) => [new URL(mangaUrl).pathname, lastReadChapterNumber])
            .sort()
    const chaptersOf = (device: Device, page: string) => {
        const title = rowsOf<Title>(saved[device]!, "manga").find(({ mangaUrl }) => mangaUrl.endsWith(page))
        return rowsOf<{ mangaId: string; url: string }>(saved[device]!, "chapters")
            .filter(({ mangaId }) => mangaId === title?.id)
            .map(({ url }) => new URL(url).pathname)
    }
    const sync = (worker: WholeWorker) => worker.ask({ type: "account:sync" })
    const add = async (worker: WholeWorker) => {
        await worker.visit(at("en", 2))
        await worker.add(at("en", 2))
        await worker.visit(at("en", 2))
    }
    return { on, at, titles, chaptersOf, sync, add, saved }
}

it.each(Object.keys(FORMS))("reads each language on in its own title once both are here, chapters %s", async form => {
    const { on, at, titles, chaptersOf, sync, add, saved } = world(form)
    await on("A", async worker => {
        await add(worker)
        await sync(worker)
    })
    await on("B", sync)
    // Version 0.35.3 made a second title of the other language there.
    const elsewhere = world(form)
    await elsewhere.on("C", worker => worker.visit(at("de", 5)))
    for (const store of ["manga", "chapters", "progress", "sourceLinks"])
        rowsOf(saved["B"]!, store).push(...rowsOf(elsewhere.saved["C"]!, store))
    await on("B", worker => worker.visit(at("en", 3)))
    expect(titles("B")).toEqual([
        ["/de/tower", 5],
        ["/en/tower", 3]
    ])
    expect(chaptersOf("B", "/de/tower").filter(path => path.startsWith("/en/"))).toEqual([])
    await on("B", worker => worker.visit(at("en", 4, "www.reader.example")))
    await on("B", worker => worker.visit(at("de", 6)))
    expect(titles("B")).toEqual([
        ["/de/tower", 6],
        ["/en/tower", 4]
    ])
})

it.each(Object.keys(FORMS))(
    "reads another language on in the one title of a synced series, chapters %s",
    async form => {
        const { on, at, titles, sync, add } = world(form)
        await on("A", async worker => {
            await add(worker)
            await sync(worker)
        })
        await on("B", sync)
        await on("B", worker => worker.visit(at("de", 5)))
        expect(titles("B")).toEqual([["/en/tower", 5]])
        await on("B", worker => worker.visit(at("en", 6)))
        expect(titles("B")).toEqual([["/en/tower", 6]])
    }
)

it.each(Object.keys(FORMS))("reads on in the title of a site that was taken out, chapters %s", async form => {
    const { on, at, titles, add } = world(form)
    await on("A", async worker => {
        await add(worker)
        await worker.ask({ type: "source:remove", id: "reader.example" })
        await worker.visit(at("de", 5))
        await worker.visit(at("en", 6))
    })
    expect(titles("A")).toEqual([["/en/tower", 6]])
})

// All 120 orders pass, every tenth one is kept here.
const STEPS = ["A reads en", "B reads de", "B reads en", "sync A", "sync B"]
const orders = (left: string[]): string[][] =>
    left.length === 0 ? [[]] : left.flatMap((step, i) => orders(left.toSpliced(i, 1)).map(rest => [step, ...rest]))
const CASES = orders(STEPS).map(order => order.join(", "))
it.each(CASES.filter((_, i) => i % 10 === 0))("ends the same on two devices: %s", async order => {
    const { on, at, titles, sync, add } = world("beside the series")
    await on("A", add)
    const step: Record<string, () => Promise<unknown>> = {
        "A reads en": () => on("A", worker => worker.visit(at("en", 3))),
        "B reads de": () => on("B", worker => worker.visit(at("de", 5))),
        "B reads en": () => on("B", worker => worker.visit(at("en", 4))),
        "sync A": () => on("A", sync),
        "sync B": () => on("B", sync)
    }
    for (const name of order.split(", ")) await step[name]!()
    for (const name of ["sync A", "sync B", "sync A", "sync B"]) await step[name]!()
    expect(titles("A").map(([, read]) => read)).toEqual([5])
    expect(titles("B")).toEqual(titles("A"))
})
