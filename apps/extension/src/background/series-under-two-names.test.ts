import { readFileSync } from "node:fs"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { accountAnswer, FakeAccount, type Row } from "../test-support/fake-account"
import { FIRST_VOLUME, folderOf, HOSTS, seasonWeb, seriesOn, type Host } from "../test-support/season-sites"
import { read } from "../test-support/series-web"
import { rowsOf, startWorker, type SavedDevice, type Web, type WholeWorker } from "../test-support/whole-worker"

// As in a store build, which has no seeds of its own.
vi.mock("../features/sources/seed-profiles", async original => ({
    ...(await original<typeof import("../features/sources/seed-profiles")>()),
    seedIsBundled: () => false
}))

// A season that 0.35.3 has under "season-2" is "lantern-keeper-season-2" on a device that read it first in this version.
// On sites that are not added, one device of each kind on one account has to end with one title for it.
// fixtures/released-0.35.3/seasons.json is what a device with 0.35.3 held and had sent, written by its own code.

const ENTRY = () => import("../../entrypoints/background")
const released = JSON.parse(
    readFileSync(new URL("../../fixtures/released-0.35.3/seasons.json", import.meta.url), "utf8")
) as SavedDevice & { account: Row[] }

type Device = "A" | "B"
type Run = (worker: WholeWorker) => Promise<unknown>
const CLEAN = HOSTS.filter(host => host !== "mixed.example")

const webWith = (account: FakeAccount): Web => ({
    page: seasonWeb,
    api: (url, init) => accountAnswer(account, url, init)
})
const syncs: Run = async worker => {
    await worker.ask({ type: "account:link", token: "made-up-token" })
    await worker.ask({ type: "account:sync" })
}
const reads =
    (n: number): Run =>
    async worker => {
        for (const host of HOSTS) await read(worker, host, seriesOn(host), n)
    }
const readsHarbor =
    (...numbers: number[]): Run =>
    async worker => {
        for (const host of CLEAN) await read(worker, host, seriesOn(host, "Iron Harbor"), ...numbers)
    }
// What the device on this version read before it knew of the other one.
const readsFirst: Run = async worker => {
    await read(worker, "again.example", FIRST_VOLUME, 1, 2)
    await reads(1)(worker)
}

// What 0.35.3 left on a device that has not told the account of it.
function leftBy0353(): SavedDevice {
    const { databases, at } = structuredClone(released)
    for (const store of databases.flatMap(({ stores }) => stores)) if (store.name === "syncShadow") store.rows = []
    return { at, databases, storage: {} }
}
// The same of a reader who read another series: 0.35.3 gave the title of its season the same id.
const leftBy0353InHarbor = (): SavedDevice =>
    JSON.parse(
        JSON.stringify(leftBy0353())
            .replaceAll("lantern-keeper", "iron-harbor")
            .replaceAll("Lantern Keeper", "Iron Harbor")
            .replaceAll("lantern keeper", "iron harbor")
    )

// Device A has the library of 0.35.3. Device B is new, unless it has one too.
function devices(b?: SavedDevice) {
    const account = new FakeAccount()
    const saved: Partial<Record<Device, SavedDevice>> = { A: leftBy0353(), ...(b ? { B: b } : {}) }
    let now = saved.A!.at
    return {
        account,
        saved: saved as Record<Device, SavedDevice>,
        async on(device: Device, ...runs: Run[]) {
            const { databases = [], storage = {} } = saved[device] ?? {}
            const worker = await startWorker(ENTRY, webWith(account), { databases, storage, at: now })
            for (const run of runs) await run(worker)
            saved[device] = await worker.save()
            now = saved[device].at
        },
        // The other device sends its library while it is still on 0.35.3.
        sendsFrom0353: () => void account.apply(released.account.map(row => account.item(row)) as never)
    }
}

type Fields = Record<string, any>
const titlesOn = (device: SavedDevice, host: Host): Record<string, number> =>
    Object.fromEntries(
        rowsOf<Fields>(device, "manga")
            .filter(({ sourceId }) => sourceId === `detected:${host}`)
            .map(({ id, lastReadChapterNumber }): [string, number] => [id.split(":manga:")[1], lastReadChapterNumber])
            .sort(([a], [b]) => (a < b ? -1 : 1))
    )
// The chapters of a site that a device has as read, and those its history names, each under the title that is there.
function readOn(device: SavedDevice, host: Host) {
    const titles = new Set(rowsOf<Fields>(device, "manga").map(({ id }) => id))
    const chapters = new Map(rowsOf<Fields>(device, "chapters").map(row => [row["id"], row]))
    const under = (store: string) => {
        const rows = rowsOf<Fields>(device, store).filter(({ mangaId }) => titles.has(mangaId))
        const urls = rows.map(({ chapterId }) => new URL(chapters.get(chapterId)!["url"]))
        return [...new Set(urls.filter(url => url.hostname === host).map(url => url.pathname))].sort()
    }
    return { progress: under("progress"), history: under("historyEvents") }
}
const oneTitle = (host: Host, last: number) => ({
    ...(host === "again.example" ? { "lantern-keeper-volume-1": 2 } : {}),
    [folderOf(host)]: last
})
const chapters = (host: Host, ...numbers: number[]) => numbers.map(seriesOn(host).chapter)

function shuffled<T>(steps: T[], seed: number): T[] {
    let state = seed
    const next = () => (state = (state * 48271) % 2147483647) / 2147483647
    return steps
        .map(step => [next(), step] as const)
        .sort((a, b) => a[0] - b[0])
        .map(([, step]) => step)
}

beforeEach(() => {
    vi.restoreAllMocks()
})

describe("a season, part, language or volume read on two devices, one of which had it in 0.35.3", () => {
    const steps: [Device | "0.35.3", Run?][] = [
        ["A", syncs],
        ["A", reads(5)],
        ["A", syncs],
        ["A", reads(7)],
        ["B", syncs],
        ["B", reads(6)],
        ["B", syncs],
        ["0.35.3"]
    ]
    const picked = (...order: number[]) => order.map(at => steps[at]!)
    const ORDERS: [string, typeof steps][] = [
        ["the other one after the account has it", picked(4, 7, 4, 5, 6, 0, 1, 2, 3)],
        ["0.35.3's after the account has the other", picked(4, 5, 0, 1, 2, 3)],
        ["both offline until all is read", picked(1, 3, 5, 6, 0, 2, 4)],
        ...[1, 2, 3, 4, 5, 6, 7, 8].map((seed): [string, typeof steps] => [`shuffled (${seed})`, shuffled(steps, seed)])
    ]

    it.each(ORDERS)(
        "is one title on both, with all that was read there: %s",
        async (_, order) => {
            const { on, saved, sendsFrom0353 } = devices()
            await on("B", readsFirst)
            for (const [device, run] of order) {
                if (device === "0.35.3") sendsFrom0353()
                else await on(device, run!)
            }
            for (const device of ["A", "B", "A", "B"] as const) await on(device, syncs)
            for (const host of CLEAN) {
                for (const device of ["A", "B"] as const)
                    expect(titlesOn(saved[device], host), `${device} ${host}`).toEqual(oneTitle(host, 7))
                const [a, b] = [readOn(saved.A, host), readOn(saved.B, host)]
                const first = host === "again.example" ? [1, 2].map(FIRST_VOLUME.chapter) : []
                expect(a.progress, `A ${host}`).toEqual(expect.arrayContaining(chapters(host, 2, 3, 5, 7)))
                expect(a.history, `A ${host}`).toEqual(expect.arrayContaining(chapters(host, 2, 3, 5, 7)))
                expect(b.progress, `B ${host}`).toEqual(expect.arrayContaining([...first, ...chapters(host, 1, 6)]))
                expect(b.history, `B ${host}`).toEqual(expect.arrayContaining([...first, ...chapters(host, 1, 6)]))
            }
        },
        120_000
    )

    it("stays apart from a title that counts another series, and goes on by itself", async () => {
        const { on, saved, sendsFrom0353 } = devices()
        await on("B", readsFirst, syncs)
        sendsFrom0353()
        await on("B", syncs, reads(4), syncs)
        await on("A", syncs, reads(5), syncs)
        await on("B", syncs)
        for (const device of ["A", "B"] as const)
            expect(titlesOn(saved[device], "mixed.example")).toEqual({ en: 9, "lantern-keeper": 5 })
    })

    it("leaves both devices when the reader removes it on one, and starts over when it is read again", async () => {
        const { on, saved } = devices()
        await on("B", readsFirst, syncs)
        await on("A", syncs)
        const mangaId = `detected:season.example:manga:${folderOf("season.example")}`
        await on("A", worker => worker.ask({ type: "library:remove", mangaId }), syncs)
        await on("B", syncs)
        await on("A", syncs)
        for (const device of ["A", "B"] as const) expect(titlesOn(saved[device], "season.example")).toEqual({})
        await on("B", reads(8), syncs)
        await on("A", syncs)
        for (const device of ["A", "B"] as const)
            expect(titlesOn(saved[device], "season.example")).toEqual({ "lantern-keeper-season-2": 8 })
    })
})

describe("a season of which 0.35.3 left a title on both devices, on one of them made for another series", () => {
    // From here both have the title of A's season, but on B it still has the address of Iron Harbor.
    const start = async () => {
        const both = devices(leftBy0353InHarbor())
        await both.on("A", reads(4), syncs)
        await both.on("B", syncs)
        return both
    }
    const expectRead = (device: SavedDevice, host: Host, lantern: number[], harbor: number[]) => {
        const read = [...chapters(host, ...lantern), ...harbor.map(seriesOn(host, "Iron Harbor").chapter)].sort()
        expect(readOn(device, host), host).toEqual({ progress: read, history: read })
    }
    const steps: [Device, Run][] = [
        ["B", syncs],
        ["A", syncs],
        ["B", syncs],
        ["B", reads(6)],
        ["A", syncs],
        ["B", reads(7)],
        ["B", syncs]
    ]
    const ORDERS: [string, typeof steps][] = [
        ["a sync after every chapter", steps],
        ["some chapters since the last sync", [0, 1, 3, 5, 2, 4, 6].map(at => steps[at]!)],
        ...[1, 2, 3, 4, 5, 6].map((seed): [string, typeof steps] => [`shuffled (${seed})`, shuffled(steps, seed)])
    ]
    it.each(ORDERS)(
        "keeps all that was read on both when one of them joins its titles: %s",
        async (_, order) => {
            const { account, on, saved } = await start()
            // Chapter 3 of the other series has the same number.
            await on("B", reads(3), reads(5))
            for (const [device, run] of order) await on(device, run)
            for (const device of ["A", "B", "A", "B"] as const) await on(device, syncs)
            for (const host of CLEAN) {
                for (const device of ["A", "B"] as const)
                    expect(titlesOn(saved[device], host), `${device} ${host}`).toEqual({ [folderOf(host)]: 7 })
                expectRead(saved.A, host, [2, 3, 4], [])
                expectRead(saved.B, host, [3, 5, 6, 7], [2, 3])
            }
            await on("B", reads(8), syncs)
            await on("A", syncs)
            for (const host of CLEAN) expect(titlesOn(saved.A, host), host).toEqual({ [folderOf(host)]: 8 })
            const { seq } = account
            for (const device of ["A", "B"] as const) await on(device, syncs)
            expect(account.seq).toBe(seq)
        },
        120_000
    )

    it("keeps what was read when the removal reaches the account just before it", async () => {
        const { account, on, saved } = await start()
        await on("B", reads(5), syncs)
        await on("B", reads(6))
        const joined = [...account.live().keys()].filter(id => id.includes(":manga:lantern-keeper"))
        const apply = account.apply.bind(account)
        vi.spyOn(account, "apply").mockImplementationOnce(items => {
            apply(joined.map(clientId => ({ clientId, deleted: true, clientUpdatedAt: Date.now() })))
            return apply(items)
        })
        for (const device of ["B", "A", "B"] as const) await on(device, syncs)
        for (const host of CLEAN) {
            for (const device of ["A", "B"] as const)
                expect(titlesOn(saved[device], host), `${device} ${host}`).toEqual({ [folderOf(host)]: 6 })
            expectRead(saved.B, host, [5, 6], [2, 3])
        }
    })

    it("keeps both series when the other one is further by then in the title made for it", async () => {
        const { account, on, saved } = await start()
        await on("B", reads(5), syncs)
        await on("A", syncs)
        await on("B", readsHarbor(8, 9), reads(6), syncs)
        for (const device of ["A", "B", "A", "B"] as const) await on(device, syncs)
        for (const host of CLEAN) {
            for (const device of ["A", "B"] as const)
                expect(Object.values(titlesOn(saved[device], host)).sort(), `${device} ${host}`).toEqual([6, 9])
            expectRead(saved.B, host, [5, 6], [2, 3, 8, 9])
        }
        const { seq } = account
        for (const device of ["A", "B"] as const) await on(device, syncs)
        expect(account.seq).toBe(seq)
    })
})

it("a season removed on one of two devices that never had 0.35.3 is removed on the other", async () => {
    const { on, saved } = devices()
    saved.A = { ...saved.A, databases: [] }
    await on("B", readsFirst, syncs)
    await on("A", syncs)
    const mangaId = "detected:season.example:manga:lantern-keeper-season-2"
    await on("A", worker => worker.ask({ type: "library:remove", mangaId }), syncs)
    await on("B", syncs)
    expect(titlesOn(saved.B, "season.example")).toEqual({})
    expect(titlesOn(saved.B, "part.example")).toEqual({ "lantern-keeper-part-2": 1 })
})

it("a library of 0.35.3 that is imported joins the titles read since", async () => {
    const { on, saved } = devices()
    let file: unknown
    await on("A", async worker => (file = await worker.ask({ type: "data:export" })))
    await on("B", readsFirst, worker => worker.ask({ type: "data:import", envelope: file }))
    for (const host of CLEAN) {
        expect(titlesOn(saved.B, host), host).toEqual(oneTitle(host, 3))
        expect(readOn(saved.B, host).history, host).toEqual(expect.arrayContaining(chapters(host, 1, 2, 3)))
    }
})
