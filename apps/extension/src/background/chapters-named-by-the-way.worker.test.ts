import { afterEach, describe, expect, it, vi } from "vitest"
import { latestOf, range, tierOf, withTitlesLike } from "../test-support/script-lists"
import { rowsOf, startWorker, type SavedDevice, type Web } from "../test-support/whole-worker"

// Series pages that name two or three chapters with others missing between them: a short series with a gap, or the
// buttons to the first and the newest chapter of a list that a script puts in when the page is open.

const ENTRY = () => import("../../entrypoints/background")
const at = (name: string, n: number) => `https://reader.example/manga/${name}/chapter-${n}/`
type Lists = { plain: number[]; full: number[] }

function siteWith(listsOf: (name: string) => Lists): Web {
    const pageOf = (url: string, kind: keyof Lists) => {
        const [, name = "", rest = ""] = /\/manga\/([a-z0-9-]+)\/?(.*)$/.exec(url) ?? []
        if (!name) return undefined
        if (rest) return { title: `${name} ${rest}`, links: [], reader: true }
        return { title: name, links: listsOf(name)[kind].map(n => ({ href: at(name, n), text: `Chapter ${n}` })) }
    }
    return { page: url => pageOf(url, "plain"), rendered: url => pageOf(url, "full") }
}

type Worker = Awaited<ReturnType<typeof startWorker>>
async function added(worker: Worker, name: string, n: number) {
    await worker.visit(at(name, n))
    return worker.add(at(name, n))
}
const numbersOf = (device: SavedDevice) =>
    rowsOf<{ sortKey: number }>(device, "chapters")
        .map(({ sortKey }) => sortKey)
        .sort((a, b) => a - b)
const pagesOf = ({ openedPages }: Worker, name: string) => openedPages.filter(url => url.includes(`/${name}`)).length

afterEach(() => vi.restoreAllMocks())

describe("a short series with a gap", () => {
    it("keeps the plain list of a site that has no more to show", async () => {
        const worker = await startWorker(
            ENTRY,
            siteWith(() => ({ plain: [1, 2, 5], full: [1, 2, 5] }))
        )
        await added(worker, "gap", 5)
        const opened = worker.openedPages.length
        for (let i = 0; i < 4; i++) await worker.check()
        const device = await worker.save()
        expect(tierOf(device)).toBe("fetch")
        expect(worker.openedPages).toHaveLength(opened)
        expect(numbersOf(device)).toEqual([1, 2, 5])
    })

    async function besideLongLists(gaps: number, bigs: number) {
        let out = 30
        const lists = { gap: [1, 2, 5] }
        const web = siteWith(name =>
            name.startsWith("gap") ? { plain: lists.gap, full: lists.gap } : { plain: [], full: range(1, out) }
        )
        const first = await startWorker(ENTRY, web)
        await added(first, "big", 30)
        await added(first, "gap", 5)
        const more = (name: string, count: number) => range(1, count - 1).map(i => `${name}-${i}`)
        const device = withTitlesLike(
            withTitlesLike(await first.save(), "gap", more("gap", gaps)),
            "big",
            more("big", bigs)
        )
        const worker = await startWorker(ENTRY, web, device)
        return { worker, lists, comesOut: () => (out += 1), out: () => out }
    }

    it("has its page opened twice, and again only when the page names other chapters or after a month", async () => {
        const { worker, lists } = await besideLongLists(1, 1)
        const openedIn = async (days: number) => {
            const before = pagesOf(worker, "gap")
            for (let i = 0; i < days; i++) await worker.check(1440)
            return pagesOf(worker, "gap") - before
        }
        await openedIn(5)
        expect(pagesOf(worker, "gap")).toBeLessThanOrEqual(2)
        expect(await openedIn(20)).toBe(0)
        const again = await openedIn(20)
        expect(again).toBeGreaterThan(0)
        expect(again).toBeLessThanOrEqual(2)
        lists.gap = [1, 2, 7]
        expect(await openedIn(5)).toBe(1)
        expect(latestOf(await worker.copy())).toMatchObject({ gap: 7 })
    })

    it.each([
        ["once", 0, 3],
        ["for a week", 7, 35]
    ])("is read whole later when its list did not load %s", async (_, daysDown, daysUp) => {
        let isDown = false
        const worker = await startWorker(
            ENTRY,
            siteWith(name =>
                name === "big"
                    ? { plain: [1, 30], full: range(1, 30) }
                    : { plain: [1, 18], full: isDown ? [1, 18] : range(1, 18) }
            )
        )
        await added(worker, "big", 30)
        await worker.check()
        isDown = true
        await added(worker, "done", 5)
        await worker.check()
        for (let i = 0; i < daysDown; i++) await worker.check(1440)
        isDown = false
        for (let i = 0; i < daysUp; i++) await worker.check(1440)
        const rows = rowsOf<{ sortKey: number; mangaId: string }>(await worker.save(), "chapters")
        expect(rows.filter(({ mangaId }) => mangaId.endsWith(":done"))).toHaveLength(18)
    })

    it("takes no pages from the titles that need them", async () => {
        const { worker, comesOut, out } = await besideLongLists(20, 40)
        let behind = 0
        for (let day = 0; day < 14; day++) {
            comesOut()
            for (let i = 0; i < 4; i++) await worker.check(360)
            for (const [name, latest] of Object.entries(latestOf(await worker.copy())))
                if (name.startsWith("big")) behind += out() - (latest ?? 30)
        }
        expect(pagesOf(worker, "gap")).toBeLessThanOrEqual(40)
        // 224 with nothing but the 40 titles on the site.
        expect(behind).toBeLessThan(300)
    }, 600_000)
})

describe("a stray number in a list behind buttons", () => {
    const STRAY = 90210
    it.each([
        ["a short list", [8, 18], range(7, 18)],
        ["a long list", [1, 118], range(1, 118)]
    ])(
        "is not the latest chapter when the buttons are right, and the next one is told once: %s",
        async (_, buttons, list) => {
            const lists = { plain: buttons, full: [...list, STRAY] }
            const worker = await startWorker(
                ENTRY,
                siteWith(() => lists)
            )
            const end = list.at(-1)!
            await added(worker, "vol", end)
            const checked = async () => {
                const before = worker.openedPages.length
                const { announced } = await worker.check()
                const latest = latestOf(await worker.copy())["vol"]
                return [latest, announced.length, worker.openedPages.length - before]
            }
            expect((await checked()).slice(0, 2)).toEqual([end, 0])
            for (let i = 0; i < 3; i++) expect(await checked()).toEqual([end, 0, 0])
            lists.plain = buttons.map(n => (n === end ? end + 2 : n))
            lists.full = [...list, end + 1, end + 2, STRAY]
            expect(await checked()).toEqual([end + 2, 1, 1])
            for (let i = 0; i < 5; i++) expect(await checked()).toEqual([end + 2, 0, 0])
            expect(numbersOf(await worker.save())).toEqual(expect.arrayContaining([...list, end + 1, end + 2]))
        }
    )

    it.each([
        ["on a button of a short list", [8, STRAY], range(7, 18)],
        ["on a button of a long list", [1, STRAY], range(1, 118)],
        ["beside the buttons of a long list", [1, 118, STRAY], range(1, 118)]
    ])("stays what the plain page says it is, tells nothing and soon costs no pages: %s", async (_, plain, list) => {
        const lists = { plain, full: [...list, STRAY] }
        const worker = await startWorker(
            ENTRY,
            siteWith(() => lists)
        )
        const end = list.at(-1)!
        await added(worker, "vol", end)
        for (let i = 0; i < 4; i++) await worker.check(1440)
        const opened = worker.openedPages.length
        for (let i = 0; i < 6; i++) {
            if (i === 3) lists.full = [...list, end + 1, end + 2, STRAY]
            expect((await worker.check()).announced).toEqual([])
            expect(latestOf(await worker.copy())["vol"]).toBe(STRAY)
        }
        expect(worker.openedPages).toHaveLength(opened)
    })
})
