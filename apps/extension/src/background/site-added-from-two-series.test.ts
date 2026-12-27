import { readFileSync } from "node:fs"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { accountAnswer, FakeAccount } from "../test-support/fake-account"
import { addFrom } from "../test-support/folder-sites"
import { HOSTS, seasonWeb, seriesOn, type Host } from "../test-support/season-sites"
import { rowsOf, startWorker, type SavedDevice, type Web, type WholeWorker } from "../test-support/whole-worker"

// As in a store build, which has no seeds of its own.
vi.mock("../features/sources/seed-profiles", async original => ({
    ...(await original<typeof import("../features/sources/seed-profiles")>()),
    seedIsBundled: () => false
}))

// Two devices add the same site, each from a chapter of another series, before either has heard of it from the other.
// Every series there has a season, part, language or volume of the same name.

const ENTRY = () => import("../../entrypoints/background")
const SITES = HOSTS.filter(host => host !== "mixed.example")
const SERIES = ["Lantern Keeper", "Iron Harbor"] as const
type Title = (typeof SERIES)[number]
type Device = "A" | "B"
type Run = (worker: WholeWorker) => Promise<unknown>
type Row = Record<string, any>

const nameOf = (title: Title) => title.toLowerCase().replace(" ", "-")
const addressOf = (host: Host, title: Title, n: number) => `https://${host}${seriesOn(host, title).chapter(n)}`

function devices(saved: Partial<Record<Device, SavedDevice>> = {}) {
    const account = new FakeAccount()
    const web: Web = { page: seasonWeb, api: (url, init) => accountAnswer(account, url, init) }
    let now = Math.max(Date.UTC(2026, 11, 20, 8), ...Object.values(saved).map(({ at }) => at))
    return {
        saved: saved as Record<Device, SavedDevice>,
        async on(device: Device, ...runs: Run[]) {
            for (const run of runs) {
                const { databases = [], storage = {} } = saved[device] ?? {}
                const worker = await startWorker(ENTRY, web, { databases, storage, at: now })
                await run(worker)
                saved[device] = await worker.save()
                now = saved[device]!.at
            }
        }
    }
}
const syncs: Run = async worker => {
    await worker.ask({ type: "account:link", token: "made-up-token" })
    await worker.ask({ type: "account:sync" })
}
const reads =
    (title: Title, n: number): Run =>
    async worker => {
        for (const host of SITES) await worker.visit(addressOf(host, title, n))
    }
const adds =
    (title: Title, n: number): Run =>
    async worker => {
        for (const host of SITES) await addFrom(worker, addressOf(host, title, n))
    }

const pathOf = (address: string) => new URL(address).pathname
// Of each title of a site: the series its page is of, the one its last chapter is of, and the number of that.
const titlesOn = (device: SavedDevice, host: Host) =>
    rowsOf<Row>(device, "manga")
        .filter(({ mangaUrl }) => new URL(mangaUrl).hostname === host)
        .map(row => [
            pathOf(row["mangaUrl"]).split("/")[2],
            pathOf(row["lastReadChapterUrl"]).split("/")[2],
            row["lastReadChapterNumber"]
        ])
        .sort((a, b) => (String(a) < String(b) ? -1 : 1))
const idsOn = (device: SavedDevice, host: Host) =>
    rowsOf<Row>(device, "manga").flatMap(({ id }) => (id.startsWith(`${host}:`) ? [id.split(":manga:")[1]] : []))

function shuffled<T>(steps: readonly T[], seed: number): T[] {
    let state = seed * 6007
    const next = () => (state = (state * 48271) % 2147483647) / 2147483647
    return steps
        .map(step => [next(), step] as const)
        .sort((a, b) => a[0] - b[0])
        .map(([, step]) => step)
}

beforeEach(() => {
    vi.restoreAllMocks()
})

describe("a site two devices add from different series", () => {
    const steps: [Device, Run][] = [
        ["B", syncs],
        ["A", adds("Lantern Keeper", 4)],
        ["B", adds("Iron Harbor", 2)],
        ["A", syncs],
        ["B", syncs],
        ["A", reads("Iron Harbor", 5)],
        ["B", reads("Lantern Keeper", 6)]
    ]
    const ORDERS: [string, typeof steps][] = [
        ["one after the other", steps],
        ["both offline until all is read", [1, 2, 5, 6, 3, 4].map(at => steps[at]!)],
        ...[1, 2, 3, 4].map((seed): [string, typeof steps] => [`shuffled (${seed})`, shuffled(steps, seed)])
    ]
    it.each(ORDERS)(
        "has a title for each series on both, with its own page and place: %s",
        async (_, order) => {
            const { on, saved } = devices()
            await on("A", reads("Lantern Keeper", 2))
            await on("B", reads("Lantern Keeper", 3))
            for (const [device, run] of order) await on(device, run)
            for (const device of ["A", "B", "A", "B"] as const) await on(device, syncs)
            for (const host of SITES)
                for (const device of ["A", "B"] as const)
                    expect(titlesOn(saved[device], host), `${device} ${host}`).toEqual([
                        ["iron-harbor", "iron-harbor", 5],
                        ["lantern-keeper", "lantern-keeper", 6]
                    ])
            for (const device of ["A", "B"] as const) {
                const seasons = SERIES.map(title => `${nameOf(title)}-season-2`).sort()
                expect(idsOn(saved[device], "season.example").sort(), device).toEqual(seasons)
            }
        },
        120_000
    )

    it("finds the new chapters of both", async () => {
        const { on, saved } = devices()
        await on("A", adds("Lantern Keeper", 2), syncs)
        await on("B", adds("Iron Harbor", 2), syncs)
        await on("A", syncs)
        for (const device of ["A", "B"] as const)
            await on(device, async worker => {
                const { status } = await worker.check()
                expect(status, device).toMatchObject({ failed: 0, emptyLists: {} })
            })
        for (const device of ["A", "B"] as const) {
            const latest = rowsOf<Row>(saved[device], "manga").map(row => row["latestChapterNumber"])
            expect(latest, device).toEqual(Array.from({ length: 2 * SITES.length }, () => 40))
        }
    }, 60_000)
})

// Releases up to 0.35.3 and earlier builds of this one named such a title after its folder alone.
describe.each(["season", "part"] as const)("a title of a site under the name of its %s alone", kind => {
    const host = `${kind}.example` as Host
    const folder = `${kind}-2`
    const older = async () => {
        const { on, saved } = devices()
        await on("A", worker => addFrom(worker, addressOf(host, "Lantern Keeper", 2)))
        return JSON.parse(
            JSON.stringify(saved.A)
                .replaceAll(`"lantern-keeper-${folder}"`, `"${folder}"`)
                .replaceAll(new RegExp(`(:(?:manga|chapter):)lantern-keeper-${folder}`, "g"), `$1${folder}`)
        ) as SavedDevice
    }

    it("keeps its id, its chapters and its list, beside those of the other series", async () => {
        const { on, saved } = devices({ A: await older() })
        expect(idsOn(saved.A, host)).toEqual([folder])
        await on(
            "A",
            worker => worker.visit(addressOf(host, "Lantern Keeper", 3)),
            worker => worker.visit(addressOf(host, "Iron Harbor", 7)),
            async worker => {
                const { status } = await worker.check()
                expect(status).toMatchObject({ failed: 0, emptyLists: {} })
            }
        )
        expect(idsOn(saved.A, host).sort()).toEqual([`iron-harbor-${folder}`, folder].sort())
        expect(titlesOn(saved.A, host)).toEqual([
            ["iron-harbor", "iron-harbor", 7],
            ["lantern-keeper", "lantern-keeper", 3]
        ])
        const urls = rowsOf<Row>(saved.A, "chapters").map(({ url }) => url)
        expect(urls).toHaveLength(80)
        expect(new Set(urls).size).toBe(80)
    })

    const visits =
        (title: Title, n: number): Run =>
        worker =>
            worker.visit(addressOf(host, title, n))
    describe.each(SERIES)("on another device that adds the site now, from %s", from => {
        const steps: [Device, Run][] = [
            ["A", syncs],
            ["A", visits("Lantern Keeper", 3)],
            ["A", syncs],
            ["B", syncs],
            ["B", visits("Lantern Keeper", 5)],
            ["B", worker => addFrom(worker, addressOf(host, from, 4))],
            ["B", syncs],
            ["B", visits("Iron Harbor", 7)],
            ["B", visits("Lantern Keeper", 6)]
        ]
        const ORDERS: [string, typeof steps][] = [
            ["one after the other", steps],
            ["both offline until all is read", [1, 4, 5, 7, 8, 0, 3].map(at => steps[at]!)],
            ...[1, 2, 3, 4, 5, 6].map((seed): [string, typeof steps] => [`shuffled (${seed})`, shuffled(steps, seed)])
        ]
        it.each(ORDERS)("is one title on both, with all that was read of it: %s", async (_, order) => {
            const { on, saved } = devices({ A: await older() })
            for (const [device, run] of order) await on(device, run)
            for (const device of ["A", "B", "A", "B"] as const) await on(device, syncs)
            for (const device of ["A", "B"] as const) {
                expect(titlesOn(saved[device], host), device).toEqual([
                    ["iron-harbor", "iron-harbor", 7],
                    ["lantern-keeper", "lantern-keeper", 6]
                ])
                expect(idsOn(saved[device], host).sort(), device).toEqual([`iron-harbor-${folder}`, folder].sort())
            }
            expect(readOn(saved.A)).toEqual([2, 3])
            expect(readOn(saved.B)).toEqual(expect.arrayContaining([5, 6]))
        })
    })
    // The chapters of Lantern Keeper with a read mark under its title.
    const readOn = (device: SavedDevice) => {
        const mangaId = `${host}:manga:${folder}`
        const done = new Set(rowsOf<Row>(device, "progress").map(({ chapterId }) => chapterId))
        const rows = rowsOf<Row>(device, "chapters").filter(row => row["mangaId"] === mangaId && done.has(row["id"]))
        return rows.map(({ sortKey }) => sortKey).sort()
    }

    it("goes on both when it is removed on one, under either name", async () => {
        const { on, saved } = devices({ A: await older() })
        await on("B", worker => addFrom(worker, addressOf(host, "Lantern Keeper", 5)))
        const [added] = rowsOf<Row>(saved.B, "manga")
        for (const device of ["A", "B", "A"] as const) await on(device, syncs)
        await on("B", worker => worker.ask({ type: "library:remove", mangaId: added!["id"] }), syncs)
        for (const device of ["A", "B"] as const) await on(device, syncs)
        for (const device of ["A", "B"] as const) expect(titlesOn(saved[device], host), device).toEqual([])
    })
})

it("0.35.3 left on both devices: each series has its own title once each has added the site from another one", async () => {
    const released = JSON.parse(
        readFileSync(new URL("../../fixtures/released-0.35.3/seasons.json", import.meta.url), "utf8")
    ) as SavedDevice
    const { on, saved } = devices({ A: { ...released, storage: {} }, B: { ...structuredClone(released), storage: {} } })
    const host = "season.example"
    await on("A", worker => addFrom(worker, addressOf(host, "Lantern Keeper", 4)))
    await on("B", worker => addFrom(worker, addressOf(host, "Iron Harbor", 2)))
    for (const device of ["A", "B", "A", "B"] as const) await on(device, syncs)
    for (const device of ["A", "B"] as const)
        expect(titlesOn(saved[device], host), device).toEqual([
            ["iron-harbor", "iron-harbor", 2],
            ["lantern-keeper", "lantern-keeper", 4]
        ])
}, 60_000)
