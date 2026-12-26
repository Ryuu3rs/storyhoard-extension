import { readFileSync } from "node:fs"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { accountAnswer, FakeAccount, type Row } from "../test-support/fake-account"
import { read, seriesWeb, upTo } from "../test-support/series-web"
import { AGAIN, countingAgain, goingOn, ON, volumeWeb } from "../test-support/volume-sites"
import { rowsOf, startWorker, type SavedDevice, type WholeWorker } from "../test-support/whole-worker"

// As in a store build, which has no seeds of its own.
vi.mock("../features/sources/seed-profiles", async original => ({
    ...(await original<typeof import("../features/sources/seed-profiles")>()),
    seedIsBundled: () => false
}))

// Sites with their series in volumes. Where the address of a chapter gives its number alone behind the volume, nothing in
// it tells whether the chapters count from 1 again. Each volume is a title of its own there, as in 0.35.3, or the reading
// of one would take the place of another's.

const ENTRY = () => import("../../entrypoints/background")
const released = JSON.parse(
    readFileSync(new URL("../../fixtures/released-0.35.3/volumes.json", import.meta.url), "utf8")
) as SavedDevice & { account: Row[] }

let again = countingAgain(3)
let on = goingOn(12)
const page = volumeWeb(
    () => again,
    () => on
)
beforeEach(() => {
    vi.restoreAllMocks()
    again = countingAgain(3)
    on = goingOn(12)
})

const add = async (worker: WholeWorker, host: string, path: string) => {
    await worker.visit(`https://${host}${path}`)
    expect(await worker.add(`https://${host}${path}`)).toMatchObject({ ok: true })
}
type Title = { id: string; title: string; lastReadChapterNumber?: number; latestChapterNumber?: number }
// Every title of a site as "name: read of latest, chapters it has".
const titlesOf = (device: SavedDevice, host: string) => {
    const chapters = rowsOf<{ mangaId: string }>(device, "chapters")
    return Object.fromEntries(
        rowsOf<Title>(device, "manga")
            .filter(({ id }) => id.replace("detected:", "").startsWith(`${host}:`))
            .map(({ id, lastReadChapterNumber: read, latestChapterNumber: latest }): [string, string] => {
                const own = chapters.filter(({ mangaId }) => mangaId === id).length
                return [id.split(":manga:")[1]!, `${read} of ${latest}, ${own}`]
            })
            .sort(([a], [b]) => (a < b ? -1 : 1))
    )
}

describe("volumes that count from 1 again", () => {
    const lantern = () => again[0]!

    it.each([
        ["0.35.3 has read, once their site is added", AGAIN.seen, "lantern-keeper-"],
        ["of a site 0.35.3 added", AGAIN.added, ""]
    ])("%s keep what was read of each and go on apart", async (_, host, series) => {
        let worker = await startWorker(ENTRY, { page }, released)
        if (host === AGAIN.seen) await add(worker, host, lantern().chapter(203))
        else await read(worker, host, lantern(), 203)
        await worker.check()
        expect(titlesOf(await worker.save(), host)).toEqual({
            [`${series}volume-1`]: "8 of 8, 8",
            [`${series}volume-2`]: "3 of 8, 8"
        })

        again = countingAgain(3, 4)
        worker = await startWorker(ENTRY, { page }, await worker.save())
        await read(worker, host, lantern(), 204, 301)
        await worker.check()
        again = countingAgain(3, 6)
        worker = await startWorker(ENTRY, { page }, await worker.save())
        const { status, announced } = await worker.check()
        expect(status).toMatchObject({ failed: 0, emptyLists: {} })
        expect(announced).toEqual(["Lantern Keeper Volume 3"])
        expect(titlesOf(await worker.save(), host)).toEqual({
            [`${series}volume-1`]: "8 of 8, 8",
            [`${series}volume-2`]: "4 of 8, 8",
            [`${series}volume-3`]: "1 of 6, 6"
        })
    })

    it("0.35.3 has on a site it added stay apart when that is removed and added again", async () => {
        const host = AGAIN.added
        const worker = await startWorker(ENTRY, { page }, released)
        await worker.ask({ type: "source:remove", id: host })
        await add(worker, host, lantern().chapter(203))
        const { status } = await worker.check()
        expect(status).toMatchObject({ failed: 0, emptyLists: {} })
        expect(titlesOf(await worker.save(), host)).toEqual({
            "lantern-keeper-volume-1": "8 of 8, 8",
            "lantern-keeper-volume-2": "3 of 8, 8"
        })
    })

    it("go on in their titles on a device that has just got them from the account", async () => {
        const host = AGAIN.seen
        const account = new FakeAccount()
        account.holds(structuredClone(released.account))
        const web = { page, api: (url: URL, init: RequestInit | undefined) => accountAnswer(account, url, init) }
        const first = await startWorker(ENTRY, web, released)
        await add(first, host, lantern().chapter(203))
        await sync(first)
        const worker = await startWorker(ENTRY, web)
        await add(worker, host, again[1]!.chapter(101))
        await sync(worker)
        await read(worker, host, lantern(), 204)
        expect(titlesOf(await worker.save(), host)).toMatchObject({
            "iron-harbor-volume-1": expect.stringMatching(/^1 of /),
            "lantern-keeper-volume-1": expect.stringMatching(/^8 of /),
            "lantern-keeper-volume-2": expect.stringMatching(/^4 of /)
        })
        expect(titlesOf(await worker.save(), host)).not.toHaveProperty("lantern-keeper")
    })

    it("read by this version stay apart when their site is added", async () => {
        const worker = await startWorker(ENTRY, { page })
        const host = AGAIN.seen
        await read(worker, host, lantern(), 101, 102, 103, 201)
        await read(worker, host, again[1]!, 101, 102)
        await add(worker, host, lantern().chapter(202))
        await worker.check()
        expect(titlesOf(await worker.save(), host)).toMatchObject({
            "iron-harbor-volume-1": "2 of 8, 8",
            "lantern-keeper-volume-1": "3 of 8, 8",
            "lantern-keeper-volume-2": "2 of 8, 8"
        })
    })
})

const LINK = { type: "account:link", token: "made-up-token" }
const sync = async (worker: WholeWorker) => {
    await worker.ask(LINK)
    await worker.ask({ type: "account:sync" })
}

// On devices that share an account but not their chapters: of a volume read on the other one only its last chapter is
// known.
describe("a volume opened on a device that has the ones in front from the account", () => {
    type Device = "A" | "B" | "C"
    type Run = (worker: WholeWorker) => Promise<unknown>
    const host = AGAIN.seen
    const lantern = countingAgain(3)[0]!
    const reads =
        (...chapters: number[]): Run =>
        worker =>
            read(worker, host, lantern, ...chapters)
    const devices = (saved: Partial<Record<Device, SavedDevice>> = {}) => {
        const account = new FakeAccount()
        const web = { page, api: (url: URL, init: RequestInit | undefined) => accountAnswer(account, url, init) }
        let at = Math.max(0, ...Object.values(saved).map(device => device.at))
        const readOn = (device: Device) =>
            Object.fromEntries(
                Object.entries(titlesOf(saved[device]!, host)).map(([name, text]) => [
                    name.replace(/^lantern-keeper-/, ""),
                    Number(text.split(" ")[0])
                ])
            )
        const on = async (device: Device, ...runs: Run[]) => {
            const last = saved[device] ?? (at ? { at, databases: [], storage: {} } : undefined)
            const worker = await startWorker(ENTRY, web, last && { ...last, at })
            for (const run of runs) await run(worker)
            saved[device] = await worker.save()
            at = saved[device]!.at
        }
        return { account, readOn, on }
    }

    it("is a title of its own", async () => {
        const { on, readOn } = devices()
        await on("A", reads(101, 102, 103), sync)
        await on("B", sync, reads(201), sync)
        await on("A", sync)
        for (const device of ["A", "B"] as const) expect(readOn(device)).toEqual({ "volume-1": 3, "volume-2": 1 })
        // Further than the other one was read, and a third volume.
        await on("B", reads(202, 203, 204, 205, 301), sync)
        await on("A", sync, reads(104, 206), sync)
        await on("B", sync)
        for (const device of ["A", "B"] as const)
            expect(readOn(device)).toEqual({ "volume-1": 4, "volume-2": 6, "volume-3": 1 })
    })

    it("is one beside those 0.35.3 has read", async () => {
        const { account, on, readOn } = devices()
        account.holds(structuredClone(released.account))
        await on("B", sync, reads(301), sync)
        expect(readOn("B")).toEqual({ "volume-1": 8, "volume-2": 2, "volume-3": 1 })
    })

    it("is one after the titles of both devices were joined, also when their site is added then", async () => {
        const { on, readOn } = devices({ A: released })
        await on("B", reads(101, 102, 201))
        await on("A", sync)
        await on("B", sync)
        expect(readOn("B")).toEqual({ "volume-1": 8, "volume-2": 2 })
        await on("B", reads(304), sync)
        await on("A", sync)
        for (const device of ["A", "B"] as const)
            expect(readOn(device)).toEqual({ "volume-1": 8, "volume-2": 2, "volume-3": 4 })
        await on("B", worker => add(worker, host, lantern.chapter(203)), sync)
        await on("A", sync)
        for (const device of ["A", "B"] as const)
            expect(readOn(device)).toEqual({ "volume-1": 8, "volume-2": 3, "volume-3": 4 })
    })

    it("keeps what was read offline when a backup has brought back the titles from before the site was added", async () => {
        const { on, readOn } = devices()
        let envelope: unknown
        await on("A", reads(301), sync)
        await on("C", sync, async worker => (envelope = await worker.ask({ type: "data:export" })))
        await on("A", worker => add(worker, host, lantern.chapter(302)), sync)
        await on("A", worker => worker.ask({ type: "data:import", envelope }))
        await on("B", reads(303))
        for (const device of ["A", "B", "A", "B"] as const) await on(device, sync)
        for (const device of ["A", "B"] as const) expect(readOn(device)).toEqual({ "volume-3": 3 })
    })

    const steps: [Device, Run][] = [
        ["A", sync],
        ["A", reads(101, 102)],
        ["A", sync],
        ["A", reads(103)],
        ["B", sync],
        ["B", reads(201, 202)],
        ["B", sync],
        ["B", reads(301, 203)]
    ]
    const shuffled = (seed: number) => {
        let state = seed
        const next = () => (state = (state * 48271) % 2147483647) / 2147483647
        return steps
            .map(step => [next(), step] as const)
            .sort((a, b) => a[0] - b[0])
            .map(([, step]) => step)
    }
    it.each([
        ["one after the other", steps],
        ["both offline until all is read", [1, 3, 5, 7, 0, 4].map(at => steps[at]!)],
        ...upTo(8).map((seed): [string, typeof steps] => [`shuffled (${seed})`, shuffled(seed)])
    ])("has its own place on both devices, %s", async (_, order) => {
        const { on, readOn } = devices()
        for (const [device, run] of order) await on(device, run)
        for (const device of ["A", "B", "A", "B"] as const) await on(device, sync)
        for (const device of ["A", "B"] as const)
            expect(readOn(device)).toEqual({ "volume-1": 3, "volume-2": 3, "volume-3": 1 })
    })

    // The place in a volume is the chapter opened last in it, whatever a device knows of the volumes in front.
    it.each([2, 3].flatMap(count => upTo(5).map(seed => [count, seed] as const)))(
        "has its place when three volumes are read in order on %d devices with a sync now and then (%d)",
        async (count, seed) => {
            const { on, readOn } = devices()
            const names = (["A", "B", "C"] as const).slice(0, count)
            let state = seed * 7919 + count
            const next = () => (state = (state * 48271) % 2147483647) / 2147483647
            const used = new Set<Device>()
            const place: Record<string, number> = {}
            for (const volume of [1, 2, 3]) {
                for (const n of upTo(volume + 2).reverse()) {
                    if (next() < 0.2) continue
                    const device = names[Math.floor(next() * count)]!
                    const [before, after] = [next() < 0.4 ? [sync] : [], next() < 0.4 ? [sync] : []]
                    await on(device, ...before, reads(volume * 100 + n), ...after)
                    used.add(device)
                    place[`volume-${volume}`] = n
                }
            }
            for (const device of [...used, ...used, ...used]) await on(device, sync)
            for (const device of used) expect(readOn(device), device).toEqual(place)
        }
    )
})

describe("volumes that go on", () => {
    const [lantern] = goingOn(13)

    it.each(["read it", "has it from the account only"])(
        "are followed each by itself once the site is added on a device that %s",
        async device => {
            const account = new FakeAccount()
            account.holds(structuredClone(released.account))
            const web = { page, api: (url: URL, init: RequestInit | undefined) => accountAnswer(account, url, init) }
            const worker = await startWorker(ENTRY, web, device === "read it" ? released : undefined)
            await sync(worker)
            await add(worker, ON, lantern!.chapter(7))
            await worker.check()
            await sync(worker)
            on = goingOn(13)
            await read(worker, ON, lantern!, 12)
            const { status, announced } = await worker.check()
            expect(status).toMatchObject({ failed: 0, emptyLists: {} })
            expect(announced.filter(name => name !== "Lantern Keeper")).toEqual([])
            expect(titlesOf(await worker.save(), ON)).toEqual({
                "lantern-keeper-volume-1": "2 of 4, 4",
                "lantern-keeper-volume-2": "7 of 8, 4",
                "lantern-keeper-volume-3": "12 of 12, 4"
            })
        }
    )
})

describe("two devices that 0.35.3 left behind, each adding the sites", () => {
    type Device = "A" | "B"
    type Step = { device: Device; run: (worker: WholeWorker) => Promise<unknown> }
    const steps = (["A", "B"] as const).flatMap((device): Step[] => {
        const [volumes, going] = [countingAgain(3)[0]!, goingOn(12)[0]!]
        const further = device === "A" ? 203 : 205
        return [
            { device, run: worker => add(worker, AGAIN.seen, volumes.chapter(further)) },
            { device, run: worker => add(worker, ON, going.chapter(device === "A" ? 8 : 10)) },
            { device, run: worker => read(worker, AGAIN.added, volumes, further) },
            { device, run: worker => worker.check() },
            { device, run: sync },
            { device, run: sync }
        ]
    })
    const shuffled = (seed: number) => {
        let state = seed
        const next = () => (state = (state * 48271) % 2147483647) / 2147483647
        return steps
            .map(step => [next(), step] as const)
            .sort((a, b) => a[0] - b[0])
            .map(([, step]) => step)
    }
    const offline = [...steps.filter(({ run }) => run !== sync), ...steps.filter(({ run }) => run === sync)]
    it.each([
        ["one after the other", steps],
        ["both offline until all is read", offline],
        ...upTo(6).map((seed): [string, Step[]] => [`shuffled (${seed})`, shuffled(seed)])
    ])("hold the same titles with their last chapter, %s", async (_, order) => {
        const account = new FakeAccount()
        account.holds(structuredClone(released.account))
        const web = { page, api: (url: URL, init: RequestInit | undefined) => accountAnswer(account, url, init) }
        const saved: Record<Device, SavedDevice> = { A: released, B: structuredClone(released) }
        const settle = (["A", "B", "A", "B"] as const).map((device): Step => ({ device, run: sync }))
        for (const { device, run } of [...order, ...settle]) {
            const at = Math.max(saved.A.at, saved.B.at)
            const worker = await startWorker(ENTRY, web, { ...saved[device], at })
            await run(worker)
            saved[device] = await worker.save()
        }
        const readOn = (device: Device, host: string) =>
            Object.fromEntries(
                Object.entries(titlesOf(saved[device], host)).map(([name, text]) => [name, Number(text.split(" ")[0])])
            )
        for (const device of ["A", "B"] as const) {
            expect(readOn(device, AGAIN.seen)).toEqual({ "lantern-keeper-volume-1": 8, "lantern-keeper-volume-2": 5 })
            expect(readOn(device, AGAIN.added)).toEqual({ "volume-1": 8, "volume-2": 5 })
            expect(readOn(device, ON)).toEqual({
                "lantern-keeper-volume-1": 2,
                "lantern-keeper-volume-2": 8,
                "lantern-keeper-volume-3": 10
            })
        }
    })
})

// Every form of address that gives the number of a chapter alone behind its volume, on a site that has a page for the
// series, one for each volume, or both.
const FORMS = {
    "a number behind a volume folder": (volume: number) => `/manga/lantern-keeper/volume-${volume}`,
    "the chapter word in a folder of its own": (volume: number) => `/manga/lantern-keeper/vol-${volume}`,
    "a volume without a word behind the language": (volume: number) => `/read/lantern-keeper/en/${volume}`,
    "the volume in front of the chapter word": (volume: number) => `/lantern-keeper/volume-${volume}`
}
const BEHIND: Partial<Record<keyof typeof FORMS, string>> = {
    "the chapter word in a folder of its own": "/chapter/",
    "the volume in front of the chapter word": "-chapter-"
}
const PAGES = ["the series", "each volume", "both"] as const

describe.each(Object.keys(FORMS) as (keyof typeof FORMS)[])("volumes that count again, written as %s", form => {
    const host = "volumes.example"
    const pageOf = FORMS[form]
    const at = (volume: number, n: number) => `${pageOf(volume)}${BEHIND[form] ?? "/"}${n}`
    let last = 8
    beforeEach(() => void (last = 8))
    const start = (pages: (typeof PAGES)[number], device?: SavedDevice) => {
        const volumes = [1, 2, 3].map(volume => ({
            title: "Lantern Keeper",
            page: pageOf(volume),
            chapter: (n: number) => at(volume, n),
            out: upTo(last)
        }))
        const series = {
            title: "Lantern Keeper",
            page: pageOf(1)
                .replace(/\/[^/]+$/, "")
                .replace(/\/en$/, ""),
            chapter: (n: number) => at(Math.floor(n / 100), n % 100),
            shown: (n: number) => n % 100,
            out: volumes.flatMap(({ out }, i) => out.map(n => (i + 1) * 100 + n))
        }
        const web = { "the series": [series], "each volume": volumes, both: [series, ...volumes] }[pages]
        return startWorker(ENTRY, { page: seriesWeb(host, () => web) }, device)
    }
    const open = async (worker: WholeWorker, volume: number, ...numbers: number[]) => {
        for (const n of numbers) await worker.visit(`https://${host}${at(volume, n)}`)
    }
    // By volume, the chapter the title is at and those marked as read.
    const placesOn = (device: SavedDevice) => {
        const done = new Set(rowsOf<{ chapterId: string }>(device, "progress").map(({ chapterId }) => chapterId))
        const chapters = rowsOf<{ id: string; mangaId: string; url: string }>(device, "chapters")
        return rowsOf<Title>(device, "manga")
            .map(({ id, lastReadChapterNumber }) => [
                lastReadChapterNumber,
                chapters
                    .filter(chapter => chapter.mangaId === id && done.has(chapter.id))
                    .map(({ url }) => new URL(url).pathname)
                    .sort()
            ])
            .sort((a, b) => (String(a[1]) < String(b[1]) ? -1 : 1))
    }
    const place = (volume: number, ...numbers: number[]) => [numbers.at(-1), numbers.map(n => at(volume, n))]
    // The library puts titles of one name together, and every page here says "Lantern Keeper" alone.
    const nameOf = (volume: number) => `Lantern Keeper ${pageOf(1).endsWith("vol-1") ? "Vol" : "Volume"} ${volume}`
    const namesOn = (device: SavedDevice) =>
        rowsOf<Title>(device, "manga")
            .map(({ title }) => title)
            .sort()

    it("keep the place in each while the site is not added", async () => {
        const worker = await start("both")
        await open(worker, 1, 2, 3)
        await open(worker, 2, 5)
        const device = await worker.save()
        expect(placesOn(device)).toEqual([place(1, 2, 3), place(2, 5)])
        expect(namesOn(device)).toEqual([nameOf(1), nameOf(2)])
    })

    it.each(PAGES)("are followed each by itself on an added site with a page for %s", async pages => {
        let worker = await start(pages)
        await open(worker, 1, 2)
        expect(await worker.add(`https://${host}${at(1, 2)}`)).toMatchObject({ ok: true })
        await open(worker, 1, 3, 4, 5, 6, 7, 8)
        await worker.check()
        await open(worker, 2, 1, 2, 3)
        const url = `https://${host}${at(2, 2)}`
        expect(await worker.ask({ type: "chapter:siblings", url }, { tab: { id: 7, url }, url })).toMatchObject({
            prevUrl: `https://${host}${at(2, 1)}`,
            nextUrl: `https://${host}${at(2, 3)}`
        })
        last = 9
        worker = await start(pages, await worker.save())
        const { status, announced } = await worker.check()
        expect(status).toMatchObject({ failed: 0, emptyLists: {} })
        expect(announced.sort()).toEqual([nameOf(1), nameOf(2)])
        const device = await worker.save()
        expect(placesOn(device)).toEqual([place(1, 2, 3, 4, 5, 6, 7, 8), place(2, 1, 2, 3)])
        expect(namesOn(device)).toEqual([nameOf(1), nameOf(2)])
        expect(rowsOf<Title>(device, "manga").map(({ latestChapterNumber }) => latestChapterNumber)).toEqual([9, 9])
        expect(rowsOf(device, "historyEvents")).toHaveLength(20)
    })
})

it("volumes whose chapters have the word in their own segment are one title, as they go on", async () => {
    const host = "volumes.example"
    for (const inFront of ["volume-1/chapter-3", "volume-2-chapter-7"]) {
        const chapter = (n: number) => `/manga/lantern-keeper/${inFront.replace(/\d+$/, String(n))}`
        const series = { title: "Lantern Keeper", page: "/manga/lantern-keeper", chapter, out: upTo(9) }
        const worker = await startWorker(ENTRY, { page: seriesWeb(host, () => [series]) })
        await read(worker, host, series, 3)
        expect(titlesOf(await worker.save(), host)).toEqual({ "lantern-keeper": "3 of undefined, 1" })
        await add(worker, host, chapter(4))
        await worker.check()
        expect(titlesOf(await worker.save(), host)).toEqual({ "lantern-keeper": "4 of 9, 9" })
    }
})
