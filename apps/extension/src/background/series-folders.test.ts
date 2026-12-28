import { readFileSync } from "node:fs"
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import {
    addFrom,
    chapterOf,
    folderWeb,
    HARBOR,
    idOf,
    LANTERN,
    nameOf,
    SHAPES,
    SITES,
    titlesOn,
    type Site
} from "../test-support/folder-sites"
import { accountAnswer, FakeAccount, type Row } from "../test-support/fake-account"
import { seriesWeb, upTo, type WebSeries } from "../test-support/series-web"
import {
    rowsOf,
    startWorker,
    type SavedDevice,
    type Web,
    type WebPage,
    type WholeWorker
} from "../test-support/whole-worker"

// As in a store build, which has no seeds of its own.
vi.mock("../features/sources/seed-profiles", async original => ({
    ...(await original<typeof import("../features/sources/seed-profiles")>()),
    seedIsBundled: () => false
}))

// Which folder names the series, tried with the real background on every shape of folder-sites.ts: on a fresh device,
// and on one that 0.35.3 left behind (fixtures/released-0.35.3/folders.json, written by its own code).

const ENTRY = () => import("../../entrypoints/background")
const released = JSON.parse(
    readFileSync(new URL("../../fixtures/released-0.35.3/folders.json", import.meta.url), "utf8")
) as SavedDevice & { account: Row[] }

let out = 5
let listed = false
const web = { page: folderWeb(() => out, { listed: () => listed }) }
// The first worker of a file loads the whole background, which takes many times as long as any test here.
beforeAll(async () => void (await startWorker(ENTRY, web)), 180_000)
beforeEach(() => {
    vi.restoreAllMocks()
    out = 5
    listed = false
})

const siteOf = (shape: string, use: Site["use"]) => SITES.find(site => site.shape === shape && site.use === use)!
const paths = (shape: string, series: typeof LANTERN, ...numbers: number[]) =>
    numbers.map(number => SHAPES[shape]!.chapter(series, number)).sort()
const read = async (worker: WholeWorker, site: Site, series: typeof LANTERN, ...numbers: number[]) => {
    for (const number of numbers) await worker.visit(chapterOf(site, series, number))
}
const rowsOn = (device: SavedDevice, { host }: Site) =>
    rowsOf<Record<string, any>>(device, "chapters").filter(({ url }) => new URL(url).host === host)
const FOLDED = ["language", "volume", "volume-in-word", "issue"]

describe.each(FOLDED)("a series with a %s behind its name", shape => {
    const seen = siteOf(shape, "seen")

    it.each([false, true])("is one title on a site that is not added (page with its list: %s)", async withList => {
        listed = withList
        const worker = await startWorker(ENTRY, web)
        await read(worker, seen, LANTERN, 2, 5)
        await read(worker, seen, HARBOR, 3)
        await read(worker, seen, LANTERN, 4)
        expect(titlesOn(await worker.save(), seen)).toMatchObject([
            { id: `detected:${seen.host}:manga:${idOf(shape, HARBOR)}`, read: 3, chapters: paths(shape, HARBOR, 3) },
            {
                id: `detected:${seen.host}:manga:${idOf(shape, LANTERN)}`,
                read: 5,
                chapters: paths(shape, LANTERN, 2, 4, 5)
            }
        ])
    })

    it("is followed with every other series once the site is added", async () => {
        const worker = await startWorker(ENTRY, web)
        const added = siteOf(shape, "added")
        await addFrom(worker, chapterOf(added, LANTERN, 2))
        await read(worker, added, HARBOR, 2, 3)
        out = 8
        const { status } = await worker.check()
        expect(status).toMatchObject({ failed: 0, emptyLists: {} })
        const names = titlesOn(await worker.save(), added).map(({ id, title, read, latest }) => [
            id,
            title,
            read,
            latest
        ])
        expect(names).toEqual([
            [`${added.host}:manga:${idOf(shape, HARBOR)}`, nameOf(shape, HARBOR), 3, 8],
            [`${added.host}:manga:${idOf(shape, LANTERN)}`, nameOf(shape, LANTERN), 2, 8]
        ])
    })

    // 0.35.3 has read chapters 2 and 3 of one series, and then chapter 2 of another, into one title.
    it.each([false, true])("goes on in the title 0.35.3 has for it (page with its list: %s)", async withList => {
        listed = withList
        const worker = await startWorker(ENTRY, web, released)
        const mixed = `detected:${seen.host}:manga:${SHAPES[shape]!.oldId}`
        await read(worker, seen, LANTERN, 4)
        expect(titlesOn(await worker.save(), seen)).toMatchObject([
            { id: mixed, read: 4, chapters: [...paths(shape, HARBOR, 2), ...paths(shape, LANTERN, 3, 4)].sort() }
        ])
        // The other series goes on in a title of its own.
        await read(worker, seen, HARBOR, 3)
        await read(worker, seen, LANTERN, 5)
        expect(titlesOn(await worker.save(), seen)).toMatchObject(
            [
                { id: mixed, read: 5 },
                { id: `detected:${seen.host}:manga:${idOf(shape, HARBOR)}`, read: 3, chapters: paths(shape, HARBOR, 3) }
            ].sort((a, b) => (a.id < b.id ? -1 : 1))
        )
    })
})

const BESIDE = ["id", "genre", "name-then-id"]

describe.each(BESIDE)("a site with folders of the series itself in front of its name or behind it (%s)", shape => {
    const added = siteOf(shape, "added")
    const both = (read: number[], latest: number, id: string) => {
        const title = (series: typeof LANTERN, read: number) => [
            `${id}:manga:${idOf(shape, series)}`,
            series.title,
            read,
            latest
        ]
        return [title(LANTERN, read[0]!), title(HARBOR, read[1]!)].sort((a, b) => (a[0]! < b[0]! ? -1 : 1))
    }
    const held = async (worker: WholeWorker, site: Site) =>
        titlesOn(await worker.save(), site).map(({ id, title, read, latest }) => [id, title, read, latest])

    it("is followed with every other series once it is added", async () => {
        const worker = await startWorker(ENTRY, web)
        await addFrom(worker, chapterOf(added, LANTERN, 2))
        await read(worker, added, HARBOR, 2, 3)
        out = 8
        const { status, announced } = await worker.check()
        expect(status).toMatchObject({ failed: 0, emptyLists: {} })
        expect(await held(worker, added)).toEqual(both([2, 3], 8, added.host))
        expect(announced.join()).toContain("Iron Harbor")
    })

    it("records the other series on a site that 0.35.3 added, and checks all of them", async () => {
        const worker = await startWorker(ENTRY, web, released)
        await read(worker, added, HARBOR, 3)
        out = 8
        const { status } = await worker.check()
        expect(status).toMatchObject({ failed: 0, emptyLists: {} })
        expect(await held(worker, added)).toEqual(both([3, 3], 8, added.host))
    })

    it("moves the series on again that were followed before the site was added in 0.35.3", async () => {
        const site = siteOf(shape, "then-added")
        const worker = await startWorker(ENTRY, web, released)
        await read(worker, site, HARBOR, 4)
        out = 8
        const { status } = await worker.check()
        expect(status).toMatchObject({ failed: 0, emptyLists: {} })
        expect(await held(worker, site)).toEqual(both([3, 4], 8, site.host))
    })
})

describe.each(FOLDED)("a site 0.35.3 added from a chapter with a %s behind the series", shape => {
    it.each(["added", "then-added"] as const)("follows the other series too, keeping its title (%s)", async use => {
        const added = siteOf(shape, use)
        const worker = await startWorker(ENTRY, web, released)
        const [first] = titlesOn(await worker.save(), added)
        await read(worker, added, HARBOR, 3)
        await read(worker, added, LANTERN, 4)
        out = 8
        const { status } = await worker.check()
        expect(status).toMatchObject({ failed: 0, emptyLists: {} })
        const device = await worker.save()
        const titles = titlesOn(device, added)
        expect(titles).toHaveLength(2)
        const addresses = rowsOn(device, added).map(({ url }) => url)
        expect(addresses).toHaveLength(new Set(addresses).size)
        expect(titles).toContainEqual(
            expect.objectContaining({
                id: `${added.host}:manga:${idOf(shape, HARBOR)}`,
                title: nameOf(shape, HARBOR),
                read: 3,
                latest: 8
            })
        )
        expect(titles).toContainEqual(expect.objectContaining({ id: first!.id, read: 4 }))
    })

    // The first title was all that told that the site has its series in front of that folder.
    it.each(["read since the update", "not read before"])(
        "goes on with a series %s once its first title is removed",
        async when => {
            const added = siteOf(shape, "added")
            const harbor = `${added.host}:manga:${idOf(shape, HARBOR)}`
            const before = await startWorker(ENTRY, web, released)
            if (when === "read since the update") await read(before, added, HARBOR, 3)
            const [first] = titlesOn(await before.save(), added).filter(({ id }) => id !== harbor)
            await before.ask({ type: "library:remove", mangaId: first!.id })
            let device = await before.save()
            for (const [last, number] of [
                [5, 4],
                [8, 5]
            ] as const) {
                out = last
                const worker = await startWorker(ENTRY, web, device)
                await read(worker, added, HARBOR, number)
                const { status, announced } = await worker.check()
                expect(status).toMatchObject({ failed: 0, emptyLists: {} })
                if (last === 8) expect(announced.join()).toContain("Iron Harbor")
                device = await worker.save()
                expect(titlesOn(device, added)).toMatchObject([
                    { id: harbor, title: nameOf(shape, HARBOR), read: number, latest: last }
                ])
            }
            const worker = await startWorker(ENTRY, web, device)
            await read(worker, added, LANTERN, 2, 5)
            expect(titlesOn(await worker.save(), added)).toMatchObject([
                { id: harbor },
                {
                    id: `${added.host}:manga:${idOf(shape, LANTERN)}`,
                    read: 5,
                    chapters: paths(shape, LANTERN, 2, 5)
                }
            ])
        }
    )
})

describe.each(Object.keys(SHAPES))("a site 0.35.3 added, removed after the update and added again (%s)", shape => {
    it.each([4, 5])("has each series once, with each chapter once (from chapter %d)", async number => {
        const added = siteOf(shape, "added")
        const old = await startWorker(ENTRY, web, released)
        await read(old, added, LANTERN, 4)
        await read(old, added, HARBOR, 3)
        await old.check()
        await old.ask({ type: "source:remove", id: added.host })
        await addFrom(old, chapterOf(added, LANTERN, number))
        out = 8
        await old.check()
        const worker = await startWorker(ENTRY, web, await old.save())
        await read(worker, added, HARBOR, 4)
        const { status } = await worker.check()
        expect(status).toMatchObject({ failed: 0, emptyLists: {} })
        const device = await worker.save()
        const titles = titlesOn(device, added)
        expect(titles.map(({ title, read, latest }) => [title, read, latest]).sort()).toEqual([
            [nameOf(shape, HARBOR), 4, 8],
            // The title the reader had goes on, with the name 0.35.3 read from the page of the volume.
            [shape.startsWith("volume") ? LANTERN.title : nameOf(shape, LANTERN), number, 8]
        ])
        const rows = rowsOn(device, added)
        expect(rows).toHaveLength(16)
        const ids = new Set(rows.map(row => row["id"]))
        for (const store of ["progress", "historyEvents"])
            for (const row of rowsOf<Record<string, any>>(device, store))
                if (titles.some(({ id }) => id === row["mangaId"])) expect(ids).toContain(row["chapterId"])
        for (const { id, read } of titles) {
            const listed = (await worker.ask({ type: "updates:new-chapters", mangaId: id })) as unknown as Row[]
            expect(listed.map(row => (row as { sortKey?: number })["sortKey"])).toEqual(
                Array.from({ length: 8 - read! }, (_, i) => read! + 1 + i)
            )
        }
    })
})

// The site changed its pages, and the update checks have found that the list of chapters is no longer read.
it.each(Object.keys(SHAPES))("a site 0.35.3 added is repaired by a visit when its pages changed (%s)", async shape => {
    const added = siteOf(shape, "added")
    const device = structuredClone(released)
    for (const row of rowsOf<Row & { profile: SavedDevice["storage"] }>(device, "archProfiles"))
        row.profile["list"] = JSON.parse(JSON.stringify(row.profile["list"]).replaceAll("href", "data-gone"))
    const degraded = { state: "degraded", badRuns: 3, lastRunAt: device.at - 1000, degradedSince: device.at - 1000 }
    device.storage["profileHealth"] = { [added.host]: degraded }
    const worker = await startWorker(ENTRY, web, device)
    await read(worker, added, LANTERN, 4)
    const { storage } = await worker.save()
    expect(storage["profileHealth"]).toMatchObject({ [added.host]: { state: "healthy", heal: { ok: true } } })
    out = 7
    await worker.check()
    const own = titlesOn(await worker.save(), added).filter(({ title }) => title === "Lantern Keeper")
    expect(own).toMatchObject([{ read: 4, latest: 7 }])
})

describe("on a site added from a series under its own genre", () => {
    const site = siteOf("genre", "added")
    const at = (path: string) => `https://${site.host}/comics/${path}`
    const pageAt = (links: string[], reader = true): WebPage => ({
        title: "Some Page",
        links: links.map(href => ({ href, text: "Some Page" })),
        reader
    })
    const others: Record<string, WebPage> = {
        [at("drama/red-group/chapter-3")]: pageAt(["/groups/red-group"]),
        [at("drama/part-2/chapter-3")]: pageAt(["/comics/drama/part-2"]),
        [at("drama/volume-2/chapter-3")]: pageAt(["/comics/drama/volume-2"]),
        [at("drama/season-2/chapter-3")]: pageAt(["/comics/drama/season-2"]),
        [at("iron-harbor/extras/chapter-3")]: pageAt(["/comics/iron-harbor"]),
        [at("iron-harbor/3/chapter-3")]: pageAt(["/comics/iron-harbor"]),
        [at("news/big-update/chapter-3")]: pageAt(["/comics/news/big-update"]),
        [at("alpha/reviews")]: pageAt(["/comics/alpha/reviews"]),
        [at("drama/reviews")]: pageAt(["/comics/drama/reviews"], false),
        [at("romance/iron-harbor/chapter-3")]: pageAt(["/comics/romance/iron-harbor"])
    }
    const served: Web = { page: address => others[address] ?? web.page(address) }

    it("a group, a part of a series, a page beside the chapters or a second series of one name is no title", async () => {
        const worker = await startWorker(ENTRY, served)
        await addFrom(worker, chapterOf(site, LANTERN, 2))
        await read(worker, site, HARBOR, 2)
        const before = titlesOn(await worker.save(), site)
        expect(before).toHaveLength(2)
        for (const address of Object.keys(others)) await worker.visit(address)
        expect(titlesOn(await worker.save(), site)).toEqual(before)
    })

    it("a volume of a series in another genre is one, though its page links to the page of the series", async () => {
        const host = "genre-volumes.example"
        const [own, other] = [LANTERN, HARBOR].map(({ genre, name }) => `/comics/${genre}/${name}`) as [string, string]
        const page = (address: string): WebPage | undefined => {
            const { hostname, pathname } = new URL(address)
            const series = [own, other].find(folder => pathname.startsWith(folder))
            if (hostname !== host || !series) return undefined
            const links = [1, 2, 3].map(n => ({ href: `${series}/volume-1/${n}`, text: `Chapter ${n}` }))
            const isList = pathname === series || pathname.endsWith("/volume-1")
            return isList ? { title: series, links } : pageAt([series])
        }
        const worker = await startWorker(ENTRY, { page })
        await addFrom(worker, `https://${host}${own}/volume-1/2`)
        await worker.visit(`https://${host}${other}/volume-1/3`)
        const ids = rowsOf<Row & { id: string }>(await worker.save(), "manga").map(({ id }) => id)
        expect(ids.sort()).toEqual([HARBOR, LANTERN].map(({ name }) => `${host}:manga:${name}-volume-1`))
    })
    it("a chapter the reader gives the address of is one, whatever its folder and page say", async () => {
        const worker = await startWorker(ENTRY, web)
        await addFrom(worker, chapterOf(site, LANTERN, 2))
        await worker.ask({ type: "chapter:track", url: chapterOf(site, HARBOR, 3) })
        expect(titlesOn(await worker.save(), site)).toContainEqual(
            expect.objectContaining({ id: `${site.host}:manga:iron-harbor`, title: "Iron Harbor", read: 3 })
        )
    })

    it.each(["It", "He", "My", "No"])("a series named %s is followed like any other", async title => {
        const named = { ...HARBOR, name: title.toLowerCase(), title }
        for (const shape of BESIDE) {
            const own = siteOf(shape, "added")
            const worker = await startWorker(ENTRY, { page: folderWeb(() => out, { series: [LANTERN, named] }) })
            await addFrom(worker, chapterOf(own, LANTERN, 2))
            await read(worker, own, named, 2, 3)
            const { status } = await worker.check()
            expect(status).toMatchObject({ failed: 0, emptyLists: {} })
            expect(titlesOn(await worker.save(), own)).toContainEqual(
                expect.objectContaining({ id: `${own.host}:manga:${idOf(shape, named)}`, title, read: 3, latest: 5 })
            )
        }
    })

    it.each(["It", "He", "My", "No", "It Returns"])(
        "a site added from a series named %s follows the others",
        async title => {
            const named = { ...LANTERN, name: title.toLowerCase().split(" ")[0]!, title }
            for (const shape of BESIDE) {
                const own = siteOf(shape, "added")
                const pages = { page: folderWeb(() => out, { series: [named, HARBOR] }) }
                const first = await startWorker(ENTRY, pages)
                await addFrom(first, chapterOf(own, named, 2))
                // The library is all the next start of the background has to tell the folders by.
                const worker = await startWorker(ENTRY, pages, await first.save())
                await read(worker, own, HARBOR, 3)
                const { status } = await worker.check()
                expect(status).toMatchObject({ failed: 0, emptyLists: {} })
                const ids = titlesOn(await worker.save(), own).map(({ id }) => id)
                expect(ids.sort()).toEqual(
                    [named, HARBOR].map(series => `${own.host}:manga:${idOf(shape, series)}`).sort()
                )
            }
        }
    )
})

// Where each site has its two series once both were read on after the update.
const titleIds = ({ shape, use, host }: Site) => {
    const site = `${use === "seen" ? "detected:" : ""}${host}:manga:`
    return { lantern: site + (SHAPES[shape]!.oldId ?? idOf(shape, LANTERN)), harbor: site + idOf(shape, HARBOR) }
}
const LINK = { type: "account:link", token: "made-up-token" }
const webWith = (account: FakeAccount): Web => ({
    ...web,
    api: (url, init) => accountAnswer(account, url, init)
})
const syncs = async (worker: WholeWorker) => {
    await worker.ask(LINK)
    await worker.ask({ type: "account:sync" })
}

// The reader of such a site looks for a series in front of every language and every "issue" it finds in an address.
describe.each(["webcomics", "ler"])("a site with its chapters straight in /%s", folder => {
    const host = "straight.example"
    const lantern: WebSeries = {
        title: LANTERN.title,
        page: `/${folder}/lantern-keeper`,
        chapter: n => `/${folder}/lantern-keeper-chapter-${n}`,
        out: upTo(2)
    }

    it.each(["/report/issue", "/report/issue/7", "/privacy/en", "/account/en/history"])(
        "has the new chapters of a list that holds a link to %s too",
        async other => {
            const worker = await startWorker(ENTRY, { page: seriesWeb(host, () => [lantern]) })
            const [first, url] = [1, 2].map(n => `https://${host}${lantern.chapter(n)}`) as [string, string]
            await addFrom(worker, first)
            await worker.visit(url)
            const items = [
                ...upTo(8).map(n => ({ url: `https://${host}${lantern.chapter(n)}`, text: `Chapter ${n}` })),
                { url: `https://${host}${other}`, text: "More" }
            ]
            const sender = { tab: { id: 7, url }, url }
            expect(await worker.ask({ type: "work:record-chapter-list", url, items }, sender)).toMatchObject({
                advanced: true
            })
            const titles = rowsOf<Record<string, unknown>>(await worker.save(), "manga")
            expect(titles).toMatchObject([{ id: `${host}:manga:lantern-keeper`, latestChapterNumber: 8 }])
        }
    )
})

const shuffled = <T>(items: readonly T[], seed: number): T[] => {
    let state = seed
    const next = () => (state = (state * 48271) % 2147483647) / 2147483647
    return items
        .map(item => [next(), item] as const)
        .sort((a, b) => a[0] - b[0])
        .map(([, item]) => item)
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

describe.each(FOLDED)("the title 0.35.3 gave the name of a folder on a site it added (%s)", shape => {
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
            out = 8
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
        out = 8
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

// 0.35.3 added the site on A from one series and on B from another, so the account holds both as one title.
describe.each(FOLDED)("two titles 0.35.3 gave the name of one folder on two devices (%s)", shape => {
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
    it.each(runs)("keep their own chapters when the site is added again on one (read: $read; $order)", async run => {
        out = 8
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
    })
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
    out = 8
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
