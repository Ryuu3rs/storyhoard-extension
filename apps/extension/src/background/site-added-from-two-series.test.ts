import { readFileSync } from "node:fs"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { addFrom } from "../test-support/folder-sites"
import { HOSTS } from "../test-support/season-sites"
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

// Two devices add the same site, each from a chapter of another series, before either has heard of it from the other.
// Every series there has a season, part, language or volume of the same name.

const SITES = HOSTS.filter(host => host !== "mixed.example")
const nameOf = (title: Title) => title.toLowerCase().replace(" ", "-")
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
