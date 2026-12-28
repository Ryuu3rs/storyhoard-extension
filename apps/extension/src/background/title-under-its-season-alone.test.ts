import { beforeEach, describe, expect, it, vi } from "vitest"
import { addFrom } from "../test-support/folder-sites"
import type { Host } from "../test-support/season-sites"
import {
    addressOf,
    devices,
    idsOn,
    SERIES,
    shuffled,
    syncs,
    titlesOn,
    type Device,
    type Row,
    type Run,
    type Title
} from "../test-support/two-series-added"
import { rowsOf, type SavedDevice } from "../test-support/whole-worker"

// As in a store build, which has no seeds of its own.
vi.mock("../features/sources/seed-profiles", async original => ({
    ...(await original<typeof import("../features/sources/seed-profiles")>()),
    seedIsBundled: () => false
}))

beforeEach(() => {
    vi.restoreAllMocks()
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
