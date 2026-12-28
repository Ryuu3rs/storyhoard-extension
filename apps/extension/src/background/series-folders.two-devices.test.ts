import { describe, expect, it, vi } from "vitest"
import { FakeAccount } from "../test-support/fake-account"
import {
    ENTRY,
    FOLDED,
    read,
    released,
    resetsFolderSites,
    shown,
    shuffled,
    siteOf,
    syncs,
    webWith
} from "../test-support/folder-background"
import {
    addFrom,
    chapterOf,
    HARBOR,
    idOf,
    LANTERN,
    SHAPES,
    SITES,
    titlesOn,
    type Site
} from "../test-support/folder-sites"
import { startWorker, type SavedDevice, type WholeWorker } from "../test-support/whole-worker"

// As in a store build, which has no seeds of its own.
vi.mock("../features/sources/seed-profiles", async original => ({
    ...(await original<typeof import("../features/sources/seed-profiles")>()),
    seedIsBundled: () => false
}))

// Which folder names the series, on devices that share an account.

resetsFolderSites()

// Where each site has its two series once both were read on after the update.
const titleIds = ({ shape, use, host }: Site) => {
    const site = `${use === "seen" ? "detected:" : ""}${host}:manga:`
    return { lantern: site + (SHAPES[shape]!.oldId ?? idOf(shape, LANTERN)), harbor: site + idOf(shape, HARBOR) }
}

describe("two devices that 0.35.3 left behind", () => {
    const READS = { A: [LANTERN, 4, HARBOR, 3], B: [HARBOR, 5, HARBOR, 4] } as const
    type Device = keyof typeof READS
    const steps = (["A", "B"] as const).flatMap(device => [
        ...SITES.flatMap(site => [0, 2].map(at => ({ device, site, at }))),
        { device },
        { device }
    ])
    const offline = [...steps.filter(step => "site" in step), ...steps.filter(step => !("site" in step))]
    const ORDERS: [string, typeof steps][] = [
        ["one device after the other", steps],
        ["both offline until all is read", offline],
        ...[11, 12, 13].map((seed): [string, typeof steps] => [`shuffled (${seed})`, shuffled(steps, seed)])
    ]

    it.each(ORDERS)(
        "hold one title for each series with its last chapter, %s",
        async (_, order) => {
            const account = new FakeAccount()
            account.holds(structuredClone(released.account))
            const saved: Record<Device, SavedDevice> = { A: released, B: structuredClone(released) }
            let current: { device: Device; worker: WholeWorker } | undefined
            const on = async (device: Device) => {
                if (current?.device === device) return current.worker
                if (current) saved[current.device] = await current.worker.save()
                const at = Math.max(saved.A.at, saved.B.at)
                current = { device, worker: await startWorker(ENTRY, webWith(account), { ...saved[device], at }) }
                return current.worker
            }
            for (const step of order) {
                const worker = await on(step.device)
                if (!("site" in step)) await syncs(worker)
                else {
                    const [series, number] = READS[step.device].slice(step.at) as [typeof LANTERN, number]
                    await worker.visit(chapterOf(step.site, series, number))
                }
            }
            for (const device of ["A", "B", "A"] as const) await syncs(await on(device))
            await on("B")
            for (const site of SITES) {
                const { lantern, harbor } = titleIds(site)
                const right = [
                    [lantern, 4],
                    [harbor, 5]
                ].sort()
                for (const device of ["A", "B"] as const)
                    expect(titlesOn(saved[device], site).map(({ id, read }) => [id, read])).toEqual(right)
            }
        },
        120_000
    )
})

it.each(FOLDED)("a site added again on one of two devices stays one title for each series (%s)", async shape => {
    const added = siteOf(shape, "added")
    const account = new FakeAccount()
    account.holds(structuredClone(released.account))
    const saved = { A: released as SavedDevice, B: structuredClone(released) as SavedDevice }
    const on = async (device: keyof typeof saved, run: (worker: WholeWorker) => Promise<unknown>) => {
        const at = Math.max(saved.A.at, saved.B.at)
        const worker = await startWorker(ENTRY, webWith(account), { ...saved[device], at })
        await run(worker)
        saved[device] = await worker.save()
    }
    await on("B", worker => read(worker, added, HARBOR, 3))
    await on("A", async worker => {
        await syncs(worker)
        await worker.ask({ type: "source:remove", id: added.host })
        await addFrom(worker, chapterOf(added, LANTERN, 4))
        await syncs(worker)
    })
    await on("B", syncs)
    await on("B", worker => read(worker, added, LANTERN, 5))
    for (const device of ["B", "A"] as const) await on(device, syncs)
    for (const device of ["A", "B"] as const)
        expect(titlesOn(saved[device], added).map(({ id, read }) => [id, read])).toEqual([
            [`${added.host}:manga:${idOf(shape, HARBOR)}`, 3],
            [`${added.host}:manga:${idOf(shape, LANTERN)}`, 5]
        ])
})

it("a new device follows every series of a site once it is turned on there", async () => {
    const account = new FakeAccount()
    account.holds(structuredClone(released.account))
    const worker = await startWorker(ENTRY, webWith(account))
    await syncs(worker)
    const sites = SITES.filter(site => site.use === "added")
    for (const site of sites) {
        const page = chapterOf(site, HARBOR, 3)
        await worker.ask({ type: "fixit:enable-site", sourceId: site.host })
        await worker.visit(page, { withPanel: false })
        expect(await worker.turnOn(page), page).toMatchObject({ ok: true })
        await worker.visit(page)
        await worker.visit(chapterOf(site, LANTERN, 4))
    }
    shown.out = 8
    const { status } = await worker.check()
    expect(status).toMatchObject({ failed: 0, emptyLists: {} })
    const device = await worker.save()
    for (const site of sites) {
        const { lantern, harbor } = titleIds(site)
        expect(titlesOn(device, site).map(({ id, read, latest }) => [id, read, latest])).toEqual(
            [
                [lantern, 4, 8],
                [harbor, 3, 8]
            ].sort()
        )
    }
}, 60_000)
