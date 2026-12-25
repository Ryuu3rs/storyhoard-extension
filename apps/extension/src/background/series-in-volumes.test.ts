import { readFileSync } from "node:fs"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { accountAnswer, FakeAccount, type Row } from "../test-support/fake-account"
import { read, upTo } from "../test-support/series-web"
import { AGAIN, countingAgain, goingOn, ON, volumeWeb } from "../test-support/volume-sites"
import { rowsOf, startWorker, type SavedDevice, type WholeWorker } from "../test-support/whole-worker"

// As in a store build, which has no seeds of its own.
vi.mock("../features/sources/seed-profiles", async original => ({
    ...(await original<typeof import("../features/sources/seed-profiles")>()),
    seedIsBundled: () => false
}))

// Sites with their series in volumes. Where the chapters go on from volume to volume a series is one title. Where they
// count from 1 again a volume is a title of its own, or the reading of one would take the place of another's.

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
        expect(announced).toEqual(["Lantern Keeper"])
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
            "iron-harbor": expect.stringMatching(/^1 of /),
            "lantern-keeper-volume-1": expect.stringMatching(/^8 of /),
            "lantern-keeper-volume-2": expect.stringMatching(/^4 of /)
        })
        expect(titlesOf(await worker.save(), host)).not.toHaveProperty("lantern-keeper")
    })

    it("read by this version stay apart when their site is added, beside a series read in one volume", async () => {
        const worker = await startWorker(ENTRY, { page })
        const host = AGAIN.seen
        await read(worker, host, lantern(), 101, 102, 103, 201)
        await read(worker, host, again[1]!, 101, 102)
        expect(titlesOf(await worker.save(), host)).toMatchObject({ "lantern-keeper-volume-2": expect.any(String) })
        await add(worker, host, lantern().chapter(202))
        await worker.check()
        expect(titlesOf(await worker.save(), host)).toMatchObject({
            "iron-harbor": expect.stringMatching(/^2 of /),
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
    type Device = "A" | "B"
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
        for (const device of ["A", "B"] as const) expect(readOn(device)).toEqual({ "lantern-keeper": 3, "volume-2": 1 })
        // Further than the other one was read, and a third volume.
        await on("B", reads(202, 203, 204, 205, 301), sync)
        await on("A", sync, reads(104, 206), sync)
        await on("B", sync)
        for (const device of ["A", "B"] as const)
            expect(readOn(device)).toEqual({ "lantern-keeper": 4, "volume-2": 6, "volume-3": 1 })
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
        for (const device of ["A", "B"] as const) {
            const { "volume-1": first, "lantern-keeper": last = first, ...later } = readOn(device)
            expect({ last, ...later }).toEqual({ last: 3, "volume-2": 3, "volume-3": 1 })
        }
    })
})

describe("volumes that go on", () => {
    const [lantern] = goingOn(13)

    it.each(["read it", "has it from the account only"])(
        "are one title once the site is added on a device that %s",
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
            expect(new Set(announced.filter(name => name !== "Lantern Keeper"))).toEqual(new Set())
            expect(titlesOf(await worker.save(), ON)).toEqual({ "lantern-keeper": "12 of 13, 13" })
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
            expect(readOn(device, ON)).toEqual({ "lantern-keeper": 10 })
        }
    })
})
