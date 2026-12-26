import { beforeEach, describe, expect, it, vi } from "vitest"
import { addressesOf, read, readTo, seriesWeb, upTo, type WebSeries } from "../test-support/series-web"
import { rowsOf, startWorker, type SavedDevice } from "../test-support/whole-worker"

// As in a store build, which has no seeds of its own.
vi.mock("../features/sources/seed-profiles", async original => ({
    ...(await original<typeof import("../features/sources/seed-profiles")>()),
    seedIsBundled: () => false
}))

// On a site that is not added, series whose address is that of another one with a folder behind it.

const ENTRY = () => import("../../entrypoints/background")
const HOST = "nested.example"
const under = (page: string, title: string): WebSeries => ({
    title,
    page,
    chapter: n => `${page}/chapter-${n}`,
    out: upTo(60)
})
const LANTERN = under("/manga/lantern-keeper", "Lantern Keeper")
const HARBOR = under("/manga/iron-harbor", "Iron Harbor")

beforeEach(() => {
    vi.restoreAllMocks()
})

const start = (series: WebSeries[], device?: SavedDevice) =>
    startWorker(ENTRY, { page: seriesWeb(HOST, () => series) }, device)

describe.each(["season-2", "part-2", "side-story"])("%s of a series", folder => {
    const own = under(`${LANTERN.page}/${folder}`, `Lantern Keeper ${folder}`)
    const name = folder === "side-story" ? folder : `lantern-keeper-${folder}`

    it("is a title of its own, whichever of them is read first", async () => {
        const first = await start([LANTERN, own])
        await read(first, HOST, LANTERN, 7)
        await read(first, HOST, own, 7, 11)
        await read(first, HOST, LANTERN, 8)
        const second = await start([LANTERN, own])
        await read(second, HOST, own, 7, 11)
        await read(second, HOST, LANTERN, 7, 8)
        for (const worker of [first, second]) {
            const device = await worker.save()
            expect(readTo(device)).toEqual({ "lantern-keeper": 8, [name]: 11 })
            expect(addressesOf(device, "lantern-keeper")).toEqual([7, 8].map(n => `${LANTERN.chapter(n)}=${n}`))
        }
    })
})

// The library puts titles of one name together, and only the card of the one read last would show its place.
it.each([
    ["season-2", "Lantern Keeper Season 2"],
    ["part-2", "Lantern Keeper Part 2"]
])("%s keeps its number in its name when its pages show the name of the series alone", async (folder, name) => {
    const own = under(`${LANTERN.page}/${folder}`, "Lantern Keeper")
    const worker = await start([LANTERN, own])
    await read(worker, HOST, LANTERN, 7)
    await read(worker, HOST, own, 2)
    const titles = rowsOf<{ title: string }>(await worker.save(), "manga").map(({ title }) => title)
    expect(titles.sort()).toEqual(["Lantern Keeper", name])
})

it("a season two series have is a title for each", async () => {
    const seasons = [LANTERN, HARBOR].map(({ page, title }) => under(`${page}/season-2`, `${title} Season 2`))
    const worker = await start(seasons)
    await read(worker, HOST, seasons[0]!, 2, 3)
    await read(worker, HOST, seasons[1]!, 9)
    expect(readTo(await worker.save())).toEqual({ "iron-harbor-season-2": 9, "lantern-keeper-season-2": 3 })
})

it("a season that 0.35.3 has under its own number alone goes on there", async () => {
    const own = under(`${LANTERN.page}/season-2`, "Lantern Keeper Season 2")
    const fresh = await start([LANTERN, own])
    await read(fresh, HOST, own, 2)
    const device = await fresh.save()
    const renamed = JSON.parse(
        JSON.stringify(device)
            .replaceAll("manga:lantern-keeper-season-2", "manga:season-2")
            .replaceAll('"sourceMangaId":"lantern-keeper-season-2"', '"sourceMangaId":"season-2"')
    ) as SavedDevice
    const worker = await start([LANTERN, own], renamed)
    await read(worker, HOST, LANTERN, 50)
    await read(worker, HOST, own, 3)
    expect(readTo(await worker.save())).toEqual({ "lantern-keeper": 50, "season-2": 3 })
})

it("series in a folder that is the address of another series are titles of their own", async () => {
    const drama = under("/comics/drama", "Drama")
    const others = ["iron-harbor", "blue-orchid"].map(name => under(`/comics/drama/${name}`, name))
    const worker = await start([drama, ...others])
    await read(worker, HOST, drama, 2)
    await read(worker, HOST, others[0]!, 9)
    await read(worker, HOST, others[1]!, 4)
    expect(readTo(await worker.save())).toEqual({ "blue-orchid": 4, drama: 2, "iron-harbor": 9 })
})

it("volumes that count from 1 again are titles of their series alone", async () => {
    const volumes = [LANTERN, HARBOR].map(({ page, title }) =>
        [1, 2].map(n => ({
            ...under(`${page}/volume-${n}`, title),
            chapter: (k: number) => `${page}/volume-${n}/${k}`
        }))
    )
    const worker = await start(volumes.flat())
    for (const [first, second] of volumes) {
        await read(worker, HOST, first!, 1, 2)
        await read(worker, HOST, second!, 1)
    }
    const device = await worker.save()
    expect(readTo(device)).toEqual({
        "iron-harbor-volume-1": 2,
        "iron-harbor-volume-2": 1,
        "lantern-keeper-volume-1": 2,
        "lantern-keeper-volume-2": 1
    })
    expect(addressesOf(device, "lantern-keeper-volume-2")).toEqual(["/manga/lantern-keeper/volume-2/1=1"])
})

// 0.35.3 read page 2 of chapter 86 as chapter 2 of a series "86".
describe.each([2, 3])("a title 0.35.3 made of page %d of a chapter", page => {
    it("takes no chapter from its series", async () => {
        const bare = { ...LANTERN, chapter: (n: number) => `${LANTERN.page}/${n}`, out: upTo(90) }
        const old = await startWorker(ENTRY, {
            page: url => {
                const shown = seriesWeb(HOST, () => [bare])(url.replace(/(\/86)\/\d+$/, "$1"))
                return shown && (url.includes("/86/") ? { ...shown, title: `Chapter ${page}` } : shown)
            }
        })
        await old.visit(`https://${HOST}${bare.page}/86/${page}`)
        await read(old, HOST, bare, 84, 85)
        const device = await old.save()
        expect(readTo(device)).toEqual({ "86": page, "lantern-keeper": 85 })

        const worker = await start([bare], device)
        await read(worker, HOST, bare, 86)
        const after = await worker.save()
        expect(readTo(after)).toEqual({ "86": page, "lantern-keeper": 86 })
        expect(rowsOf<{ sortKey: number }>(after, "chapters").every(row => Number.isFinite(row.sortKey))).toBe(true)
    })
})
