import { describe, expect, it } from "vitest"
import { FakeAccount } from "./fake-account"
import { ENTRY, paths, read, released, rowsOn, shown, shuffled, siteOf, syncs, webWith } from "./folder-background"
import { addFrom, chapterOf, HARBOR, idOf, LANTERN, titlesOn } from "./folder-sites"
import { rowsOf, startWorker, type SavedDevice, type WholeWorker } from "./whole-worker"

// The tests of what two devices make of a title that 0.35.3 named after a folder. They take long, so each of the
// series-folders.*.test.ts files runs them for the shapes of folder-sites.ts it names.

export function testsOldTitle(shapes: string[]): void {
    describe.each(shapes)("the title 0.35.3 gave the name of a folder on a site it added (%s)", shape => {
        const site = siteOf(shape, "added")
        type Device = "A" | "B"
        type Run = (worker: WholeWorker, title: string) => Promise<unknown>
        const reads =
            (number: number, series = LANTERN): Run =>
            worker =>
                read(worker, site, series, number)
        const rates: Run = (worker, mangaId) => worker.ask({ type: "library:rate", mangaId, rating: 4 })
        const adds =
            (number: number): Run =>
            async worker => {
                await worker.ask({ type: "source:remove", id: site.host })
                await addFrom(worker, chapterOf(site, LANTERN, number))
            }

        function devices(start: Partial<Record<Device, SavedDevice>>) {
            const account = new FakeAccount()
            account.holds(structuredClone(released.account))
            const saved = structuredClone(start) as Record<Device, SavedDevice>
            let at = released.at
            const on = async (device: Device, ...runs: Run[]) => {
                for (const run of runs) {
                    const { databases = [], storage = {} } = saved[device] ?? {}
                    const worker = await startWorker(ENTRY, webWith(account), { databases, storage, at })
                    await run(worker, saved[device] ? (titlesOn(saved[device], site)[0]?.id ?? "") : "")
                    saved[device] = await worker.save()
                    at = saved[device].at
                }
            }
            return { account, on, saved }
        }
        // What a device has of the first series: the chapters marked as read, and those its history names.
        const heldOn = (device: SavedDevice) => {
            const urls = new Map(rowsOn(device, site).map(row => [row["id"], new URL(row["url"]).pathname]))
            const [title] = titlesOn(device, site)
            const history = rowsOf<Record<string, any>>(device, "historyEvents")
                .filter(({ mangaId }) => mangaId === title!.id)
                .map(({ chapterId }) => urls.get(chapterId)!)
            return { progress: title!.chapters, history: [...new Set(history)].sort() }
        }
        const all = (...numbers: number[]) => ({
            progress: paths(shape, LANTERN, ...numbers),
            history: paths(shape, LANTERN, ...numbers)
        })

        const again: [Device, Run][] = [
            ["A", adds(4)],
            ["A", syncs],
            ["B", reads(5)],
            ["B", rates],
            ["B", syncs],
            ["A", reads(6)]
        ]
        const onBoth: [Device, Run][] = again.map(step => (step[1] === again[2]![1] ? ["B", adds(5)] : step))
        describe.each([
            ["added again on one of them", { A: released, B: released }, [2, 3], again],
            ["added again on both", { A: released, B: released }, [2, 3], onBoth],
            ["added on one that knows it from the account", { B: released }, [], again]
        ] as const)("is one title on two devices when the site is %s", (_, start, before, steps) => {
            const ORDERS: [string, typeof steps][] = [
                ["one after the other", steps],
                ...[1, 2, 3, 4].map((seed): [string, typeof steps] => [`shuffled (${seed})`, shuffled(steps, seed)])
            ]
            it.each(ORDERS)("with all that was read and set there: %s", async (_order, order) => {
                shown.out = 8
                const { on, saved } = devices(start)
                await on("A", syncs)
                for (const [device, run] of order) await on(device, run)
                for (const device of ["B", "A", "B", "A"] as const) await on(device, syncs)
                for (const device of ["A", "B"] as const) {
                    const titles = rowsOf<Record<string, any>>(saved[device], "manga")
                        .filter(({ sourceId }) => sourceId.endsWith(site.host))
                        .map(row => [row["id"], row["lastReadChapterNumber"], row["rating"]])
                    expect(titles, device).toEqual([[`${site.host}:manga:${idOf(shape, LANTERN)}`, 6, 4]])
                }
                expect(heldOn(saved.A), "A").toEqual(all(...before, 4, 6))
                expect(heldOn(saved.B), "B").toEqual(all(2, 3, 5))
            })
        })

        it("stays one title, with each chapter once, when the site is added again while the other device sends", async () => {
            shown.out = 8
            const { account, on, saved } = devices({ A: released, B: released })
            await on("A", syncs, adds(4))
            await on("B", syncs, reads(5))
            const before = { rows: new Map(account.rows), seq: account.seq }
            await on("A", syncs)
            const after = { rows: account.rows, seq: account.seq }
            Object.assign(account, before)
            const apply = account.apply.bind(account)
            account.apply = items => {
                Object.assign(account, after, { apply })
                return apply(items)
            }
            await on("B", syncs)
            for (const device of ["A", "B", "A"] as const) await on(device, syncs)
            await on("B", worker => worker.check())
            const right = [[`${site.host}:manga:${idOf(shape, LANTERN)}`, 5, 8]]
            for (const device of ["A", "B"] as const)
                expect(titlesOn(saved[device], site).map(({ id, read, latest }) => [id, read, latest])).toEqual(right)
            expect(heldOn(saved.B)).toEqual(all(2, 3, 5))
            expect(rowsOn(saved.B, site)).toHaveLength(8)
        })

        it("goes everywhere when it is removed on another device from a page that still has its old id", async () => {
            const { on, saved } = devices({ A: released, B: released })
            await on("B", syncs)
            const [old] = titlesOn(saved.B, site)
            await on("A", syncs, adds(4), syncs)
            await on("B", syncs, worker => worker.ask({ type: "library:remove", mangaId: old!.id }))
            for (const device of ["B", "A"] as const) await on(device, syncs)
            for (const device of ["A", "B"] as const) expect(titlesOn(saved[device], site), device).toEqual([])
        })

        it("goes everywhere when it is removed under that name, and leaves the other series", async () => {
            const { on, saved } = devices({ A: released, B: released })
            await on("B", syncs, reads(3, HARBOR), syncs)
            const [old] = titlesOn(released, site)
            await on("A", syncs, worker => worker.ask({ type: "library:remove", mangaId: old!.id }), syncs)
            for (const device of ["B", "A"] as const) await on(device, syncs)
            for (const device of ["A", "B"] as const)
                expect(titlesOn(saved[device], site).map(({ id, read }) => [id, read])).toEqual([
                    [`${site.host}:manga:${idOf(shape, HARBOR)}`, 3]
                ])
        })
    })
}

// 0.35.3 added the site on A from one series and on B from another, so the account holds both as one title.
export function testsTwoOldTitles(shapes: string[]): void {
    describe.each(shapes)("two titles 0.35.3 gave the name of one folder on two devices (%s)", shape => {
        const site = siteOf(shape, "added")
        type Device = "A" | "B"
        const swapped = (text: string) =>
            (["name", "title", "id", "genre"] as const)
                .flatMap(key => {
                    const [one, other] = [LANTERN[key], HARBOR[key]]
                    const isNumber = key === "id" || key === "genre"
                    const pair = isNumber ? [`/${one}/`, `/${other}/`] : [one, other]
                    return key === "title" ? [pair, pair.map(name => name.toLowerCase())] : [pair]
                })
                .reduce((all, [one, other]) => {
                    return all.replaceAll(one!, "@@").replaceAll(other!, one!).replaceAll("@@", other!)
                }, text)
        const ofHarbor = (): SavedDevice => {
            const device = JSON.parse(swapped(JSON.stringify(released))) as SavedDevice
            for (const store of device.databases.flatMap(({ stores }) => stores))
                if (store.name === "syncShadow") store.rows = []
            return { ...device, storage: {} }
        }
        const holdsOf = (device: SavedDevice, series: typeof LANTERN) =>
            titlesOn(device, site).flatMap(({ id, chapters }) =>
                chapters.some(path => path.includes(series.name)) ? [[id, chapters] as const] : []
            )

        type Read = [Device, typeof LANTERN, number]
        // From a page that counts nothing as read, which would leave a change of its own in the title.
        const onlyAdds = async (worker: WholeWorker, address: string) => {
            await worker.visit(address, { withPanel: false })
            expect(await worker.add(address)).toMatchObject({ ok: true })
        }
        const cases: [string, { before?: Read[]; adds?: typeof addFrom; after?: Read[] }][] = [
            ["as they were", {}],
            ["A further", { before: [["A", LANTERN, 5]] }],
            ["B further", { before: [["B", HARBOR, 5]] }],
            ["B further, then A past it", { before: [["B", HARBOR, 5]], after: [["A", LANTERN, 6]] }],
            ["B further, and nothing on A since", { before: [["B", HARBOR, 5]], adds: onlyAdds }],
            ["B further in the series of A, and nothing on A since", { before: [["B", LANTERN, 7]], adds: onlyAdds }]
        ]
        const orders: [string, (Device | "A, cut off")[]][] = [
            ["B first", ["A", "B", "A", "B", "A"]],
            ["A twice", ["A", "A", "B", "A", "B"]],
            ["B between the title and the removal", ["A, cut off", "B", "A", "B", "A"]]
        ]
        const runs = cases.flatMap(([read, reads]) => orders.map(([order, last]) => ({ read, ...reads, order, last })))
        it.each(runs)(
            "keep their own chapters when the site is added again on one (read: $read; $order)",
            async run => {
                shown.out = 8
                const account = new FakeAccount()
                account.holds(structuredClone(released.account))
                const saved: Record<Device, SavedDevice> = { A: structuredClone(released), B: ofHarbor() }
                const on = async (device: Device, act: (worker: WholeWorker) => Promise<unknown>) => {
                    const at = Math.max(saved.A.at, saved.B.at)
                    const worker = await startWorker(ENTRY, webWith(account), { ...saved[device], at })
                    await act(worker)
                    saved[device] = await worker.save()
                }
                for (const [device, series, number] of run.before ?? [])
                    await on(device, worker => read(worker, site, series, number))
                const [had] = holdsOf(saved.B, HARBOR)
                for (const device of ["A", "B", "A"] as const) await on(device, syncs)
                await on("A", async worker => {
                    await worker.ask({ type: "source:remove", id: site.host })
                    await (run.adds ?? addFrom)(worker, chapterOf(site, LANTERN, 4))
                })
                for (const [device, series, number] of run.after ?? [])
                    await on(device, worker => read(worker, site, series, number))
                for (const step of run.last) {
                    if (step !== "A, cut off") {
                        await on(step, syncs)
                        continue
                    }
                    const apply = account.apply.bind(account)
                    account.apply = items => {
                        if (items.some(item => item["deleted"] === true)) throw new Error("cut off")
                        return apply(items)
                    }
                    await on("A", worker => syncs(worker).catch(() => undefined))
                    account.apply = apply
                }
                expect(holdsOf(saved.B, HARBOR)).toEqual([had])
                const lantern = `${site.host}:manga:${idOf(shape, LANTERN)}`
                expect(titlesOn(saved.A, site).map(({ id }) => id)).toContain(lantern)
                expect(holdsOf(saved.A, LANTERN).map(([id]) => id)).toEqual([lantern])
            }
        )
    })
}
