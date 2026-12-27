import { readFileSync } from "node:fs"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { accountAnswer, FakeAccount } from "../test-support/fake-account"
import { addFrom } from "../test-support/folder-sites"
import { folderOf, HOSTS, seasonWeb, seriesOn, type Host } from "../test-support/season-sites"
import { seriesWeb, upTo } from "../test-support/series-web"
import { rowsOf, startWorker, type SavedDevice, type Web, type WholeWorker } from "../test-support/whole-worker"

// As in a store build, which has no seeds of its own.
vi.mock("../features/sources/seed-profiles", async original => ({
    ...(await original<typeof import("../features/sources/seed-profiles")>()),
    seedIsBundled: () => false
}))

// A device that adds a site moves its detected titles there, and the account says of their old ids only that they are
// gone. The title of a season, part, language or volume can have three names: the one an added site gives it, the one it
// has where the site is not added, and the one 0.35.3 gave it there. Whatever they are, it is one title on each device.

const ENTRY = () => import("../../entrypoints/background")
const released = JSON.parse(
    readFileSync(new URL("../../fixtures/released-0.35.3/seasons.json", import.meta.url), "utf8")
) as SavedDevice
const SITES = HOSTS.filter(host => host !== "mixed.example")

type Device = "A" | "B" | "C"
type Fields = Record<string, any>
type Run = (worker: WholeWorker, titles: Fields[]) => Promise<unknown>

const addressOf = (host: Host, n: number, title?: string) => `https://${host}${seriesOn(host, title).chapter(n)}`
// The address an added site gives a series: without the word "issue", which only its chapters have behind them.
const pageOnSite = (host: Host, title?: string) => {
    const { page, also } = seriesOn(host, title)
    return `https://${host}${also?.[0] ?? page}`
}
const syncs: Run = async worker => {
    await worker.ask({ type: "account:link", token: "made-up-token" })
    await worker.ask({ type: "account:sync" })
}
const syncsAgain: Run = worker => worker.ask({ type: "account:sync" })
const reads =
    (n: number, title?: string): Run =>
    async worker => {
        for (const host of SITES) await worker.visit(addressOf(host, n, title))
    }
const addsSites: Run = async worker => {
    for (const host of SITES) await addFrom(worker, addressOf(host, 2))
}
// A series whose chapters stand straight behind it. A site added from it gives the others no language in their address.
const PLAIN = {
    title: "Paper Crown",
    page: "/manga/paper-crown",
    chapter: (n: number) => `/manga/paper-crown/chapter-${n}`,
    out: upTo(9)
}
const plainWeb = seriesWeb("language.example", () => [PLAIN])
const addsFromPlain: Run = worker => addFrom(worker, `https://language.example${PLAIN.chapter(2)}`)
const rates: Run = async (worker, titles) => {
    for (const { id } of titles) await worker.ask({ type: "library:rate", mangaId: id, rating: 4 })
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

function devices(saved: Partial<Record<Device, SavedDevice>>) {
    const account = new FakeAccount()
    const web: Web = {
        page: url => seasonWeb(url) ?? plainWeb(url),
        api: (url, init) => accountAnswer(account, url, init)
    }
    let now = released.at
    return {
        account,
        saved: saved as Record<Device, SavedDevice>,
        async on(device: Device, ...runs: Run[]) {
            for (const run of runs) {
                const { databases = [], storage = {} } = saved[device] ?? {}
                const worker = await startWorker(ENTRY, web, { databases, storage, at: now })
                await run(worker, databases.length > 0 ? titlesOf(saved[device]!) : [])
                saved[device] = await worker.save()
                now = saved[device]!.at
            }
        }
    }
}

const isOn = (host: Host, address?: string) => !!address && new URL(address).hostname === host
const titlesOf = (device: SavedDevice, host?: Host): Fields[] =>
    rowsOf<Fields>(device, "manga").filter(({ mangaUrl }) =>
        host ? isOn(host, mangaUrl) : !isOn("mixed.example", mangaUrl)
    )
// The chapters of a site a device has as read, and those its history names, under a title that is there.
function readOn(device: SavedDevice, host: Host) {
    const titles = new Set(titlesOf(device, host).map(({ id }) => id))
    const urls = new Map(rowsOf<Fields>(device, "chapters").map(row => [row["id"], row["url"]]))
    const under = (store: string) => {
        const rows = rowsOf<Fields>(device, store).filter(({ mangaId }) => titles.has(mangaId))
        return [...new Set(rows.map(({ chapterId }) => urls.get(chapterId)))].sort()
    }
    return { progress: under("progress"), history: under("historyEvents") }
}
const all = (host: Host, ...numbers: number[]) => {
    const read = numbers.map(n => addressOf(host, n)).sort()
    return { progress: read, history: read }
}

function shuffled<T>(steps: readonly T[], seed: number): T[] {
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

describe.each([
    ["0.35.3 left on both devices", { A: leftBy0353(), B: leftBy0353() }, [2, 3]],
    ["both devices read in this version", {}, []]
] as const)("the title of a season, part, language or volume that %s", (_, start, before) => {
    const steps: [Device, Run][] = [
        ["A", addsSites],
        ["A", syncs],
        ["A", reads(6)],
        ["B", syncs],
        ["B", reads(5)],
        ["B", rates],
        ["B", syncs]
    ]
    const ORDERS: [string, typeof steps][] = [
        ["after both knew it", steps],
        ...[1, 2, 3, 4].map((seed): [string, typeof steps] => [`shuffled (${seed})`, shuffled(steps, seed)])
    ]
    it.each(ORDERS)(
        "is one title on both, with all that was read there, once A adds the site: %s",
        async (_order, order) => {
            const { on, saved } = devices(structuredClone(start) as Partial<Record<Device, SavedDevice>>)
            await on("A", reads(2), syncs)
            await on("B", reads(3), syncs)
            for (const [device, run] of order) await on(device, run)
            for (const device of ["A", "B", "A", "B"] as const) await on(device, syncs)
            for (const host of SITES) {
                for (const device of ["A", "B"] as const) {
                    const titles = titlesOf(saved[device], host).map(title => ({
                        site: title["sourceId"],
                        last: title["lastReadChapterNumber"],
                        rating: title["rating"]
                    }))
                    expect(titles, `${device} ${host}`).toEqual([{ site: host, last: 6, rating: 4 }])
                }
                expect(readOn(saved.A, host), `A ${host}`).toEqual(all(host, ...new Set([...before, 2, 6])))
                expect(readOn(saved.B, host), `B ${host}`).toEqual(all(host, ...new Set([...before, 3, 5])))
            }
        },
        180_000
    )
})

describe.each([
    ["named by 0.35.3", { A: leftBy0353(), B: leftBy0353() }],
    ["named in this version", {}]
] as const)("a title of a season, part, language or volume %s that A moves under its site", (_, start) => {
    const bothKnowIt = async () => {
        const both = devices(structuredClone(start) as Partial<Record<Device, SavedDevice>>)
        await both.on("A", reads(2), syncs)
        await both.on("B", reads(3), syncs)
        return both
    }

    it("takes what B set before the move, which A only hears of after it", async () => {
        const { on, saved } = await bothKnowIt()
        await on("B", rates, syncs)
        await on("A", addsSites, syncs)
        for (const host of SITES) {
            const titles = titlesOf(saved.A, host).map(title => [title["sourceId"], title["rating"]])
            expect(titles, host).toEqual([[host, 4]])
        }
    }, 60_000)

    it("goes everywhere when it is removed on B from a page that still has its old id", async () => {
        const { on, saved } = await bothKnowIt()
        const old = titlesOf(saved.B)
        await on("A", addsSites, syncs)
        await on("B", syncs, async worker => {
            for (const { id } of old) await worker.ask({ type: "library:remove", mangaId: id })
        })
        for (const device of ["B", "A"] as const) await on(device, syncs)
        for (const device of ["A", "B"] as const)
            expect(
                titlesOf(saved[device]).map(({ id }) => id),
                device
            ).toEqual([])
    }, 60_000)
})

// B takes its own title for the older one of the series and tells the account that its own is gone. A has that one under
// the site by then, and no reader removed it.
it("what A read stays when it adds the sites while B joins its title into the one 0.35.3 has on C", async () => {
    const { on, saved } = devices({ C: leftBy0353() })
    await on("A", reads(2), syncs)
    await on("B", syncs)
    await on("A", syncsAgain, async worker => {
        for (const host of SITES) await addFrom(worker, addressOf(host, 2, "Iron Harbor"))
    })
    await on("C", syncs)
    for (const device of ["B", "A", "C", "B", "A"] as const) await on(device, syncsAgain)
    for (const host of SITES) {
        for (const device of ["A", "B", "C"] as const) {
            const titles = titlesOf(saved[device], host).filter(title => title["mangaUrl"] === pageOnSite(host))
            expect(
                titles.map(title => title["lastReadChapterNumber"]),
                `${device} ${host}`
            ).toEqual([3])
        }
        expect(readOn(saved.A, host).history, host).toContain(addressOf(host, 2))
        expect(readOn(saved.A, host).progress, host).toContain(addressOf(host, 2))
    }
}, 60_000)

it("what A read stays when C puts the title into the one of 0.35.3, in which another series is read since", async () => {
    const { account, on, saved } = devices({ C: leftBy0353() })
    await on("A", reads(2), syncs, syncsAgain, reads(6))
    await on("C", syncs)
    // Another device on 0.35.3 counts the season of the other series in that title.
    for (const host of SITES) {
        const row = account.rows.get(`detected:${host}:manga:${folderOf(host)}`)!
        const read = { lastReadChapterUrl: addressOf(host, 9, "Iron Harbor"), lastReadChapterNumber: 9 }
        const clientUpdatedAt = row.clientUpdatedAt + 86_400_000
        account.rows.set(row.clientId, { ...row, ...read, clientUpdatedAt, seq: ++account.seq })
    }
    for (const device of ["A", "C", "A"] as const) await on(device, syncsAgain)
    for (const host of SITES) {
        expect(readOn(saved.A, host).history, host).toEqual(expect.arrayContaining(all(host, 2, 6).history))
        expect(readOn(saved.A, host).progress, host).toEqual(expect.arrayContaining(all(host, 2, 6).progress))
    }
}, 60_000)

it("a title of 0.35.3 that counts another series on B stays when A moves the one of its own under the site", async () => {
    const { on, saved } = devices({ A: leftBy0353(), B: leftBy0353InHarbor() })
    await on("A", syncs, addsSites, syncs)
    await on("B", syncs)
    await on("A", syncs)
    await on("B", syncs, reads(4, "Iron Harbor"), syncs)
    await on("A", syncs)
    await on("B", syncs)
    for (const host of SITES) {
        for (const device of ["A", "B"] as const) {
            const read = titlesOf(saved[device], host).map(title => [title["mangaUrl"], title["lastReadChapterNumber"]])
            expect(read.sort(), `${device} ${host}`).toEqual([
                [pageOnSite(host, "Iron Harbor"), 4],
                [pageOnSite(host), 3]
            ])
        }
        const harbor = [2, 3, 4].map(n => addressOf(host, n, "Iron Harbor"))
        expect(readOn(saved.B, host), host).toEqual({ progress: harbor, history: harbor })
    }
}, 120_000)

it("a title of 0.35.3 in which each device counted a series of its own keeps both when A adds the site", async () => {
    const { account, on, saved } = devices({ A: leftBy0353(), B: leftBy0353InHarbor() })
    await on("A", syncs)
    await on("B", syncs, reads(9, "Iron Harbor"), syncs)
    await on("A", syncs, addsSites, syncs)
    for (const device of ["B", "A", "B", "A"] as const) await on(device, syncs)
    for (const host of SITES) {
        const pagesOn = (device: Device) => titlesOf(saved[device], host).map(title => title["mangaUrl"])
        expect(pagesOn("A").sort(), host).toEqual(pagesOn("B").sort())
        expect(readOn(saved.A, host), `A ${host}`).toEqual(all(host, 2, 3))
        const harbor = [2, 3, 9].map(n => addressOf(host, n, "Iron Harbor"))
        expect(readOn(saved.B, host), `B ${host}`).toEqual({ progress: harbor, history: harbor })
    }
    const { seq } = account
    for (const device of ["A", "B"] as const) await on(device, syncs)
    expect(account.seq).toBe(seq)
}, 120_000)

describe("a title 0.35.3 named after a language, on a site A adds from a series without one", () => {
    const HOST = "language.example"
    const pages = (device: SavedDevice) => titlesOf(device, HOST).map(title => new URL(title["mangaUrl"]).pathname)

    it("stays on B when it counts another series there", async () => {
        const { on, saved } = devices({ A: leftBy0353(), B: leftBy0353InHarbor() })
        await on("A", syncs, addsFromPlain, syncs)
        for (const device of ["B", "A", "B", "A"] as const) await on(device, syncs)
        for (const device of ["A", "B"] as const)
            expect(pages(saved[device]).sort(), device).toEqual([
                "/manga/iron-harbor",
                "/manga/lantern-keeper",
                PLAIN.page
            ])
        const harbor = [2, 3].map(n => addressOf(HOST, n, "Iron Harbor"))
        expect(readOn(saved.B, HOST)).toEqual({ progress: harbor, history: harbor })
    })

    it("goes everywhere when it is removed on B from a page that still has its old id", async () => {
        const { on, saved } = devices({ A: leftBy0353(), B: leftBy0353() })
        await on("A", syncs)
        await on("B", syncs)
        const [old] = titlesOf(saved.B, HOST)
        await on("A", addsFromPlain, syncs)
        await on("B", syncs, worker => worker.ask({ type: "library:remove", mangaId: old!.id }))
        for (const device of ["B", "A"] as const) await on(device, syncs)
        for (const device of ["A", "B"] as const) expect(pages(saved[device]), device).toEqual([PLAIN.page])
    })
})
