import { readFileSync } from "node:fs"
import { afterEach, describe, expect, it, vi } from "vitest"
import { accountAnswer, FakeAccount } from "../test-support/fake-account"
import { keptOf, page as releasedPage, SITES } from "../test-support/released-library"
import { quiet, rowsOf, startWorker, type SavedDevice, type Web, type WholeWorker } from "../test-support/whole-worker"

// The real background on sites whose pages link only a part of a title's chapters. The rest is in the page's own data,
// at an address the page names, or only on the page once its scripts have run.

const ENTRY = () => import("../../entrypoints/background")
const SITE = "https://reader.example"
const HOUR = 60 * 60_000
const DAY = 24 * HOUR
const seriesUrl = (name: string) => `${SITE}/manga/${name}`
const chapterUrl = (name: string, n: number) => `${seriesUrl(name)}/chapter-${n}`

type Rest = "data" | "address" | "page" | "nowhere"
type Shown = { out: number; linked: number; rest?: Rest; answers?: number | "nothing" }
type Shelf = Record<string, Shown>

const linksTo = (name: string, to: number) =>
    Array.from({ length: to }, (_, i) => ({ href: chapterUrl(name, i + 1), text: `Chapter ${i + 1}` })).reverse()
const inData = (name: string, to: number) =>
    `<script>window.chapters=${JSON.stringify(linksTo(name, to).map(({ href }) => href)).replaceAll("/", "\\/")}</script>`

// Serves the titles of a shelf and writes down every address asked for.
function siteOf(shelf: Shelf) {
    const asked: string[] = []
    const listAt = (name: string) => `/manga/${name}/ajax/chapters`
    const web: Web = {
        page: url => {
            asked.push(url)
            const [, name = "", rest = ""] = /\/manga\/([a-z0-9-]+)\/?(.*)$/.exec(url) ?? []
            const shown = shelf[name]
            if (!shown) return undefined
            if (rest.startsWith("chapter-")) return { title: `${name} ${rest}`, links: [], reader: true }
            if (rest) {
                if (typeof shown.answers === "number") return { title: "", links: [], status: shown.answers }
                return shown.rest === "address" ? { title: "", links: linksTo(name, shown.out) } : undefined
            }
            const script =
                shown.rest === "data"
                    ? inData(name, shown.out)
                    : shown.rest === "address"
                      ? `<div data-list="${listAt(name)}"></div>`
                      : ""
            return { title: name, links: linksTo(name, shown.linked), script }
        },
        rendered: url => {
            const name = url.split("/").at(-1)!
            const shown = shelf[name]!
            return { title: name, links: linksTo(name, shown.rest === "page" ? shown.out : shown.linked) }
        },
        hangs: url => shelf[url.split("/")[4] ?? ""]?.answers === "nothing" && url.includes("/ajax/")
    }
    return { web, asked }
}

type Title = { id: string; sourceMangaId: string; latestChapterNumber?: number; listBaselinePending?: boolean }
const latestOf = (device: SavedDevice) =>
    Object.fromEntries(
        rowsOf<Title>(device, "manga").map(title => [title.sourceMangaId, title.latestChapterNumber] as const)
    )
const addedFrom = async (worker: WholeWorker, name: string, n: number) => {
    await worker.visit(chapterUrl(name, n))
    expect(await worker.add(chapterUrl(name, n))).toMatchObject({ ok: true })
}
const tierOf = (device: SavedDevice) =>
    rowsOf<{ profile: { listSource?: string } }>(device, "archProfiles")[0]?.profile.listSource ?? "fetch"

// The library with more titles like one it holds, as a reader has who follows many on the same site.
function withTitlesLike(device: SavedDevice, name: string, more: string[]): SavedDevice {
    const copy = structuredClone(device)
    for (const { stores } of copy.databases) {
        for (const store of stores) {
            const own = store.rows.filter(row => JSON.stringify(row).includes(name))
            if (store.name === "archProfiles") continue
            for (const next of more) store.rows.push(...JSON.parse(JSON.stringify(own).replaceAll(name, next)))
        }
    }
    return copy
}

afterEach(() => vi.restoreAllMocks())

describe("a title whose page links 63 of its 100 chapters", () => {
    it.each<Rest>(["data", "address", "page"])(
        "gets every new chapter without being opened once another title showed that the links end early: %s",
        async rest => {
            const shelf: Shelf = {
                alpha: { out: 100, linked: 63, rest },
                beta: { out: 100, linked: 63, rest }
            }
            const { web } = siteOf(shelf)
            const worker = await startWorker(ENTRY, web)
            await addedFrom(worker, "alpha", 70)
            await worker.visit(chapterUrl("beta", 63))
            await worker.check()
            await worker.check()
            expect(latestOf(await worker.save())).toEqual({ alpha: 100, beta: 100 })
            expect(worker.notices).toEqual([])

            for (const out of [101, 102]) {
                shelf["alpha"]!.out = shelf["beta"]!.out = out
                const { told } = await worker.check()
                expect([told, latestOf(await worker.save())]).toEqual([2, { alpha: out, beta: out }])
            }
            expect(worker.stillOpen()).toBe(0)
        },
        60_000
    )

    it("is not said to end early, and costs one request, while its links reach what the reader has", async () => {
        const shelf: Shelf = { alpha: { out: 63, linked: 63, rest: "address" } }
        const { web, asked } = siteOf(shelf)
        const worker = await startWorker(ENTRY, web)
        await addedFrom(worker, "alpha", 12)
        for (const out of [63, 64, 65]) {
            shelf["alpha"] = { out, linked: out, rest: "address" }
            asked.length = 0
            const { status, told } = await worker.check()
            expect([asked, told]).toEqual([[seriesUrl("alpha")], out > 63 ? 1 : 0])
            expect(status).toMatchObject({ listTitles: [], shortLists: {} })
        }
        expect(worker.openedPages).toEqual([])
    }, 60_000)
})

describe("what is told of chapters found past the links", () => {
    it("tells chapter 64 once when the site moves its list into a script", async () => {
        const shelf: Shelf = { alpha: { out: 63, linked: 63 } }
        const worker = await startWorker(ENTRY, siteOf(shelf).web)
        await addedFrom(worker, "alpha", 12)
        await worker.check()
        shelf["alpha"] = { out: 64, linked: 20, rest: "data" }
        expect((await worker.check()).told).toBe(1)
        expect((await worker.check()).told).toBe(0)
        expect(latestOf(await worker.save())).toEqual({ alpha: 64 })
    }, 60_000)

    it("tells nothing of the chapters that were there when the reader opened one past the links", async () => {
        const shelf: Shelf = { alpha: { out: 100, linked: 63, rest: "data" } }
        const worker = await startWorker(ENTRY, siteOf(shelf).web)
        await addedFrom(worker, "alpha", 12)
        await worker.check()
        expect(latestOf(await worker.save())).toEqual({ alpha: 63 })
        await worker.visit(chapterUrl("alpha", 70))
        expect((await worker.check()).told).toBe(0)
        expect(latestOf(await worker.save())).toEqual({ alpha: 100 })
        shelf["alpha"]!.out = 101
        expect((await worker.check()).told).toBe(1)
    }, 60_000)

    it("tells a reader who read everything of the next chapter", async () => {
        const shelf: Shelf = { alpha: { out: 65, linked: 63, rest: "data" } }
        const worker = await startWorker(ENTRY, siteOf(shelf).web)
        await addedFrom(worker, "alpha", 64)
        await worker.visit(chapterUrl("alpha", 65))
        await worker.check()
        await worker.visit(chapterUrl("alpha", 65))
        for (const out of [66, 67]) {
            shelf["alpha"]!.out = out
            expect((await worker.check()).told).toBe(1)
            await worker.visit(chapterUrl("alpha", out))
            expect((await worker.check()).told).toBe(0)
        }
    }, 60_000)
})

describe("an address for the rest of the list that does not answer", () => {
    it.each([
        ["403", 403],
        ["429", 429],
        ["404", 404]
    ])(
        "leaves the title the chapters its page links: %s",
        async (_, answers) => {
            const shelf: Shelf = { alpha: { out: 63, linked: 63 } }
            const { web, asked } = siteOf(shelf)
            const worker = await startWorker(ENTRY, web)
            await addedFrom(worker, "alpha", 12)
            await worker.check()
            const before = rowsOf(await worker.save(), "chapters").length
            shelf["alpha"] = { out: 100, linked: 20, rest: "address", answers }
            asked.length = 0
            const { status, told } = await worker.check()
            const device = await worker.save()
            expect(status).toMatchObject({ failed: 0 })
            expect([told, latestOf(device), rowsOf(device, "chapters").length]).toEqual([0, { alpha: 63 }, before])
            expect(asked.filter(url => url.includes("/ajax/")).length).toBeGreaterThan(0)
            // It waits a day before it is asked again.
            asked.length = 0
            await worker.check()
            expect(asked.filter(url => url.includes("/ajax/"))).toEqual([])
        },
        60_000
    )
})

describe("a site whose list only an opened page shows", () => {
    const names = (count: number) => Array.from({ length: count }, (_, i) => `title-${i}x`)

    // A library of `count` titles, each read to chapter 70 of 100 where the page links 63.
    async function many(count: number, rest: Rest = "page") {
        const all = names(count)
        const shelf: Shelf = Object.fromEntries(["alpha", ...all].map(name => [name, { out: 100, linked: 63, rest }]))
        const site = siteOf(shelf)
        shelf["alpha"]!.rest = "page"
        const worker = await startWorker(ENTRY, site.web)
        await addedFrom(worker, "alpha", 70)
        const device = await worker.save()
        expect(tierOf(device)).toBe("tab")
        return { shelf, ...site, device: withTitlesLike(device, "alpha", all) }
    }

    it("opens at most 24 pages a day for 100 titles, and one for each of them within five days", async () => {
        const { web, device } = await many(100)
        const worker = await startWorker(ENTRY, web, device)
        const started = Date.now()
        const opened: { url: string; at: number }[] = []
        for (let check = 0; check < 22; check++) {
            const before = worker.openedPages.length
            await worker.check()
            for (const url of worker.openedPages.slice(before)) opened.push({ url, at: Date.now() })
            const lastDay = opened.filter(({ at }) => at > Date.now() - DAY)
            expect(lastDay.length).toBeLessThanOrEqual(24)
        }
        const twoDays = opened.filter(({ at }) => at < started + 2 * DAY)
        expect(twoDays.length).toBeGreaterThan(24)
        expect(new Set(twoDays.map(({ url }) => url)).size).toBe(twoDays.length)
        expect(Object.values(latestOf(await worker.save())).filter(latest => latest === 100)).toHaveLength(101)
        expect(worker.notices).toEqual([])
    }, 240_000)

    it("reads a list of which the plain page has nothing at the first check after the site was added", async () => {
        const shelf: Shelf = { alpha: { out: 5, linked: 0, rest: "page" } }
        const worker = await startWorker(ENTRY, siteOf(shelf).web)
        await addedFrom(worker, "alpha", 3)
        expect(tierOf(await worker.save())).toBe("tab")
        const { status } = await worker.check()
        expect(status).toMatchObject({ checked: 1, failed: 0, emptyLists: {}, listTitles: [] })
        expect(rowsOf(await worker.save(), "chapters")).toHaveLength(5)
    }, 60_000)

    it("opens no page while the plain page has everything", async () => {
        const { shelf, web, device } = await many(5)
        for (const shown of Object.values(shelf)) shown.linked = 100
        const worker = await startWorker(ENTRY, web, device)
        await worker.check()
        await worker.check()
        expect(worker.openedPages).toEqual([])
        expect(new Set(Object.values(latestOf(await worker.save())))).toEqual(new Set([100]))
    }, 60_000)

    it("opens no page in the background on Android", async () => {
        const { web, device } = await many(5)
        const alarm = { name: "check-manga-updates" }
        const onDesktop = await startWorker(ENTRY, web, device)
        await onDesktop.tell("alarms.onAlarm", alarm)
        expect(onDesktop.openedPages.length).toBeGreaterThan(0)
        const worker = await startWorker(ENTRY, web, device, {
            "runtime.getPlatformInfo": async () => ({ os: "android" })
        })
        await worker.tell("alarms.onAlarm", alarm)
        expect(worker.openedPages).toEqual([])
        expect(rowsOf(await worker.save(), "chapters").length).toBeGreaterThan(6)
    }, 60_000)

    it("does not open the same page over and over when the browser stops the background meanwhile", async () => {
        const { web, device } = await many(0)
        let next = device
        const opened: number[] = []
        for (let start = 0; start < 3; start++) {
            const worker = await startWorker(ENTRY, { ...web, hangs: () => worker?.stillOpen() > 0 }, next)
            await worker.ask({ type: "updates:check" })
            await quiet()
            opened.push(worker.openedPages.length)
            next = await worker.copy()
        }
        expect(opened).toEqual([1, 0, 0])
    }, 60_000)

    it("keeps a repaired list while most of its titles wait for their turn", async () => {
        const all = names(40)
        const shelf: Shelf = Object.fromEntries(
            ["alpha", ...all].map(name => [name, { out: 100, linked: 63, rest: "page" as Rest }])
        )
        const { web } = siteOf(shelf)
        let worker = await startWorker(ENTRY, web)
        await addedFrom(worker, "alpha", 12)
        await worker.visit(chapterUrl("alpha", 70))
        const device = await worker.save()
        expect(tierOf(device)).toBe("fetch")
        worker = await startWorker(ENTRY, web, withTitlesLike(device, "alpha", all))
        await worker.check()
        await worker.check()
        const health = async () =>
            (await worker.save()).storage["profileHealth"] as Record<string, { state: string; heal?: object }>
        expect((await health())["reader.example"]).toMatchObject({ state: "degraded" })

        await worker.visit(chapterUrl("alpha", 71))
        expect(tierOf(await worker.save())).toBe("tab")
        // What was said of a title before stays until its turn has come.
        for (let check = 0; check < 3; check++) {
            const { listTitles } = (await worker.check()).status as { listTitles: unknown[] }
            expect(listTitles).toHaveLength(17)
            expect((await health())["reader.example"]).toMatchObject({ state: "healthy", heal: { ok: true } })
        }
        expect(tierOf(await worker.save())).toBe("tab")
        expect(worker.notices).toEqual([])
        for (let check = 0; check < 6; check++) await worker.check()
        expect((await worker.check()).status).toMatchObject({ listTitles: [], shortLists: {} })
        expect(new Set(Object.values(latestOf(await worker.save())))).toEqual(new Set([100]))
    }, 240_000)
})

describe("a library written by 0.35.3", () => {
    const released: SavedDevice = JSON.parse(
        readFileSync(new URL("../../fixtures/released-0.35.3/library.json", import.meta.url), "utf8")
    )

    // Its sites link the whole list, or only the oldest chapter with the rest in the page's own data.
    async function after(isWhole: boolean) {
        let isMoreOut = false
        const whole = releasedPage(site => (isMoreOut ? [...site.before, ...site.after] : site.before))
        const page: Web["page"] = url => {
            const shown = whole(url)
            if (!shown || shown.reader || isWhole) return shown
            const all = JSON.stringify(shown.links.map(({ href }) => href)).replaceAll("/", "\\/")
            return { ...shown, links: shown.links.slice(-1), script: `<script>self.list=${all}</script>` }
        }
        const worker = await startWorker(ENTRY, { page }, released)
        await worker.updated()
        const first = await worker.check()
        isMoreOut = true
        const { announced } = await worker.check()
        const device = await worker.save()
        const kept = Object.fromEntries(SITES.map(site => [site.name, keptOf(device, site)]))
        return { first: first.announced, rest: { announced: announced.toSorted(), kept } }
    }

    it("ends up with the same chapters, positions and news as on sites that link every chapter", async () => {
        const [part, whole] = [await after(false), await after(true)]
        expect(part.rest).toEqual(whole.rest)
        // Who had opened every chapter past the links is not told of the one the first check finds after them: it can
        // have been out for long, as for a reader whose page never listed more.
        expect(whole.first).toEqual(expect.arrayContaining(part.first))
        expect(part.first).not.toEqual([])
    }, 120_000)
})

describe("two devices of one reader", () => {
    type Step = "check" | "sync" | "read"
    it.each<[string, [0 | 1, Step][]]>([
        [
            "the one that checks first syncs last",
            [
                [0, "check"],
                [1, "check"],
                [1, "sync"],
                [0, "sync"],
                [1, "read"]
            ]
        ],
        [
            "one learns of the chapters from the other before it checks",
            [
                [1, "check"],
                [1, "sync"],
                [0, "sync"],
                [0, "read"],
                [0, "check"]
            ]
        ],
        [
            "one reads on before anything was checked",
            [
                [0, "read"],
                [0, "sync"],
                [1, "check"],
                [1, "sync"],
                [0, "check"]
            ]
        ]
    ])(
        "hold the same in the end and are told of a new chapter at most once: %s",
        async (_, steps) => {
            const account = new FakeAccount()
            const shelf: Shelf = { alpha: { out: 100, linked: 63, rest: "data" } }
            const web = {
                ...siteOf(shelf).web,
                api: (url: URL, init: RequestInit | undefined) => accountAnswer(account, url, init)
            }
            const worker = await startWorker(ENTRY, web)
            await addedFrom(worker, "alpha", 12)
            await worker.check()
            await worker.ask({ type: "account:link", token: "made-up-token" })
            await worker.ask({ type: "account:sync" })
            const start = await worker.save()
            const devices = [start, start]
            const told = [0, 0]
            const step = async (on: 0 | 1, what: Step) => {
                const other = await startWorker(ENTRY, web, devices[on])
                if (what === "read") await other.visit(chapterUrl("alpha", 71))
                else if (what === "sync") await other.ask({ type: "account:sync" })
                else await other.check()
                devices[on] = await other.save()
                told[on]! += other.notices.length
            }
            for (const [on, what] of steps) await step(on, what)
            for (const on of [0, 1, 0] as const) await step(on, "sync")
            for (const on of [0, 1] as const) await step(on, "check")
            expect(told).toEqual([0, 0])

            shelf["alpha"]!.out = 101
            for (const [on, what] of [
                [1, "check"],
                [1, "sync"],
                [0, "sync"],
                [0, "check"],
                [0, "sync"],
                [1, "check"]
            ] as const)
                await step(on, what)
            for (const device of devices) {
                const [title] = rowsOf<Title & Record<string, unknown>>(device, "manga")
                expect(title).toMatchObject({ latestChapterNumber: 101, lastReadChapterNumber: 71 })
                expect(title).not.toHaveProperty("latestResetAt")
                expect(rowsOf(device, "chapters")).toHaveLength(101)
            }
            expect(told[1]).toBe(1)
            expect(told[0]).toBeLessThanOrEqual(1)
        },
        120_000
    )
})
