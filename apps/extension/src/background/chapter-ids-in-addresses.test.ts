import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import type { ListChaptersInput } from "@amr/source-sdk"
import { accountAnswer, FakeAccount } from "../test-support/fake-account"
import {
    rowsOf,
    startWorker,
    type SavedDevice,
    type Web,
    type WebPage,
    type WholeWorker
} from "../test-support/whole-worker"

// The real background on a site whose addresses hold only its own ids for its chapters ("/chapter/56989" is chapter
// 111). Below a hundred thousand such an id was taken for a chapter number: 57004 for the 116 chapters of a title.

const ENTRY = () => import("../../entrypoints/background")
const LINK = { type: "account:link", token: "made-up-token" }
const SYNC = { type: "account:sync" }
const NAME = "quiet-garden"
const idOf = (base: number, n: number) => base + n * 3
// Another series of the site: one that is old enough for ids no longer than a chapter number, or a new one.
const OLD_SERIES = 1000
const NEW_SERIES = 9475000
// Ids of five digits (57004 for 116) and of four (5704), which can be real chapter numbers too.
const SIZES = { five: 56656, four: 5356 }
let IDS = SIZES.five
const at = (n: number, series = NAME, base = IDS) => `https://ids.example/manga/${series}/chapter/${idOf(base, n)}`

type Shown = {
    listed: number
    first: number
    onChapters?: boolean
    beside?: boolean
    isReadable?: boolean
    without?: number
    linked?: number
}
const webOf = (shown: Shown, account?: FakeAccount): Web => ({
    page: (url): WebPage | undefined => {
        const [, series, id] = /\/manga\/([a-z-]+)(?:\/chapter\/(\d+))?\/?$/.exec(url) ?? []
        if (series !== NAME && series !== "first") return undefined
        const [base, to] = series === NAME ? [IDS, shown.listed] : [shown.first, 9]
        const links = Array.from({ length: to }, (_, i) => i + 1)
            .filter(n => series !== NAME || n !== shown.without)
            .map(n => ({ href: at(n, series, base), text: `Chapter ${n}` }))
            .reverse()
        if (id === undefined) {
            if (shown.isReadable === false && series === NAME) return undefined
            // The page links the first chapters alone and holds the addresses of all in a script.
            const script = `<script>var list = ${JSON.stringify(links.map(({ href }) => href))}</script>`
            return shown.linked === undefined || series !== NAME
                ? { title: series, links }
                : { title: series, links: links.slice(-shown.linked), script }
        }
        const opened = (Number(id) - base) / 3
        const near = [opened - 1, opened, opened + 1, 110].map(n => at(n, series, base))
        const onPage = shown.beside ? links.filter(({ href }) => near.includes(href)) : links
        const isListed = series !== NAME || shown.onChapters
        return { title: `${series} Chapter ${opened}`, links: isListed ? onPage : [], reader: true }
    },
    ...(account ? { api: (url: URL, init: RequestInit | undefined) => accountAnswer(account, url, init) } : {})
})

type Title = {
    id: string
    sourceMangaId?: string
    latestChapterNumber?: number | undefined
    latestChapterId?: string | undefined
    latestResetAt?: number | undefined
    latestWas?: unknown
    lastReadChapterNumber?: number | undefined
    lastReadChapterId?: string | undefined
    lastReadChapterUrl?: string | undefined
    progressResetAt?: number | undefined
}
type Chapter = { id: string; mangaId: string; title: string; url: string; sortKey: number }
type Mark = { chapterId: string; mangaId: string; completed?: boolean }

const titleIn = (device: SavedDevice) => rowsOf<Title>(device, "manga").find(title => title.sourceMangaId === NAME)!
const stateOf = async (worker: WholeWorker) => {
    const device = await worker.save()
    const { id, latestChapterNumber: latest, lastReadChapterNumber: read } = titleIn(device)
    const rows = rowsOf<Chapter>(device, "chapters").filter(row => row.mangaId === id)
    const numberOf = new Map(rows.map(row => [row.id, row.sortKey]))
    const marked = rowsOf<Mark>(device, "progress").flatMap(mark =>
        mark.mangaId === id && mark.completed ? [numberOf.get(mark.chapterId)] : []
    )
    return { latest, read, marked: marked.toSorted((a, b) => a! - b!), highest: Math.max(...numberOf.values()) }
}
// The same site read by an adapter that came with the extension, which numbers the chapters by the words of the links.
const withAdapter = async () => {
    const { createAdapterFromProfile, PROFILE_FORMAT_2 } = await import("@amr/source-engine")
    const { sourceRegistry } = await import("@amr/sources")
    const listChapters = async ({ manga: { sourceMangaId: slug, manga } }: ListChaptersInput) => {
        const html = await (await fetch(`https://ids.example/manga/${slug}`)).text()
        return [...html.matchAll(/"([^"]+\/chapter\/\d+)"[^>]*>Chapter (\d+)/g)].map(([, url, n]) => ({
            ...{ id: `demo:chapter:${slug}:${n}`, mangaId: manga.id, sourceId: "demo", language: "en" },
            ...{ sourceChapterId: `${slug}:${n}`, title: `Chapter ${n}`, url: url!, sortKey: Number(n) }
        }))
    }
    const demo = createAdapterFromProfile({
        ...{ profileFormat: PROFILE_FORMAT_2, id: "demo", name: "Site demo", engine: "generic" },
        ...{ numberingKind: "chapter", languages: ["en"], capabilities: ["manga", "chapters"] },
        ...{ origin: "https://ids.example", domains: ["ids.example"], origins: ["https://ids.example/*"] },
        requestRateLimit: { requests: 50, intervalMs: 1000 },
        match: { manga: "^/manga/([a-z0-9-]+)/?$", chapter: "^/manga/([a-z0-9-]+)/chapter/([0-9]+)/?$" },
        series: { urlTemplate: "/manga/{slug}", titlePattern: "<title>(?<title>[^<]+)</title>" }
    })
    sourceRegistry.register({ ...demo, listChapters })
    return ENTRY()
}
// How the site of the title is read: by what its page showed when a series of it was added, or by an adapter.
const ADAPTER = 0
const entryFor = (first: number) => (first === ADAPTER ? withAdapter : ENTRY)
const followed = async (shown: Shown, account?: FakeAccount) => {
    if (shown.first === ADAPTER) return startWorker(withAdapter, webOf(shown, account))
    const worker = await startWorker(ENTRY, webOf(shown, account))
    await worker.visit(at(5, "first", shown.first))
    expect(await worker.add(at(5, "first", shown.first))).toMatchObject({ ok: true })
    return worker
}

// The library as 0.35.3 left it: every chapter of the title under its id, or only the ones that were opened.
const asLeft = (device: SavedDevice, how: "all" | "opened" | "numbers"): SavedDevice => {
    const left = structuredClone(device)
    const title = titleIn(left)
    const marks = [...rowsOf<Mark>(left, "progress"), ...rowsOf<Mark>(left, "historyEvents")]
    const read = new Set(marks.map(mark => mark.chapterId))
    const names = new Map<string, string>()
    const rows = rowsOf<Chapter>(left, "chapters")
    for (const row of rows.filter(row => row.mangaId === title.id && (how === "all" || read.has(row.id)))) {
        const id = Number(/\d+$/.exec(row.url)![0])
        const name = how === "all" ? row.id.replace(/[^:]+$/, String(id)) : `${title.id}:ext:ch-${id}`
        names.set(row.id, name)
        Object.assign(row, { id: name, title: `Chapter ${id}`, sortKey: id })
    }
    for (const mark of marks) mark.chapterId = names.get(mark.chapterId) ?? mark.chapterId
    const readTo = idOf(IDS, title.lastReadChapterNumber!)
    title.lastReadChapterId = names.get(title.lastReadChapterId!)
    title.lastReadChapterNumber = readTo
    title.latestChapterNumber = how === "opened" ? readTo : idOf(IDS, title.latestChapterNumber!)
    title.latestChapterId = how === "opened" ? title.lastReadChapterId : names.get(title.latestChapterId!)
    delete title.latestWas
    delete title.latestResetAt
    delete title.progressResetAt
    if (how !== "numbers") return left
    // As a device has it that only heard of the title by sync.
    title.lastReadChapterId = title.latestChapterId = undefined
    for (const store of ["chapters", "progress", "historyEvents"]) {
        const kept = rowsOf<{ mangaId: string }>(left, store)
        kept.splice(0, kept.length, ...kept.filter(row => row.mangaId !== title.id))
    }
    return left
}

afterEach(() => vi.restoreAllMocks())

describe.each(Object.keys(SIZES) as (keyof typeof SIZES)[])("on a site whose addresses hold ids of %s digits", size => {
    beforeAll(() => void (IDS = SIZES[size]))

    describe("a title", () => {
        it.each([
            ["is added from it", undefined],
            ["was added from an old series, whose ids are short", OLD_SERIES],
            ["was added from a series with longer ids", NEW_SERIES]
        ])(
            "whose site %s: it has the chapters the site names",
            async (_, first) => {
                const shown: Shown = { listed: 116, first: first ?? NEW_SERIES }
                const worker = first ? await followed(shown) : await startWorker(ENTRY, webOf(shown))
                await worker.visit(at(110))
                if (!first) {
                    expect(await worker.add(at(110))).toMatchObject({ ok: true })
                    await worker.visit(at(110))
                }
                await worker.check()
                expect(await stateOf(worker)).toEqual({ latest: 116, read: 110, marked: [110], highest: 116 })
                shown.listed = 117
                await worker.check()
                expect(await stateOf(worker)).toMatchObject({ latest: 117, read: 110 })
                expect(worker.notices).toHaveLength(1)
            },
            60_000
        )

        it("whose page links a part of the list and names the rest in a script: no id there is a chapter", async () => {
            const worker = await followed({ listed: 116, first: OLD_SERIES, linked: 60 })
            await worker.visit(at(50))
            await worker.check()
            expect(await stateOf(worker)).toEqual({ latest: 60, read: 50, marked: [50], highest: 60 })
        }, 60_000)

        it("is marked read before its list could be read: the chapter gets its number from the list", async () => {
            const shown: Shown = { listed: 116, first: NEW_SERIES, isReadable: false }
            const worker = await followed(shown)
            await worker.visit(at(110))
            await worker.ask({ type: "chapter:track", url: at(110) }, { tab: { id: 7, url: at(110) }, url: at(110) })
            shown.isReadable = true
            await worker.check()
            expect(await stateOf(worker)).toEqual({ latest: 116, read: 110, marked: [110], highest: 116 })
            expect(worker.notices).toEqual([])
        }, 60_000)
    })

    describe("a title 0.35.3 counted by those ids", () => {
        let good: Record<number, SavedDevice>
        beforeAll(async () => {
            good = {}
            for (const first of [OLD_SERIES, NEW_SERIES, ADAPTER]) {
                const worker = await followed({ listed: 116, first })
                for (const n of [108, 109, 110]) await worker.visit(at(n))
                await worker.check()
                good[first] = await worker.save()
                expect(await stateOf(worker)).toMatchObject({ latest: 116, read: 110, marked: [108, 109, 110] })
            }
        }, 120_000)

        it.each(
            (["all", "opened", "numbers"] as const).flatMap(how =>
                [OLD_SERIES, NEW_SERIES, ADAPTER].flatMap(first =>
                    (["a check", "a chapter page"] as const).map(finder => [how, first, finder] as const)
                )
            )
        )(
            "%s chapters, its site added from ids like %s (0: read by an adapter): %s puts it right and tells nothing",
            async (how, first, finder) => {
                const shown: Shown = { listed: 116, first, onChapters: finder === "a chapter page" }
                const worker = await startWorker(entryFor(first), webOf(shown), asLeft(good[first]!, how))
                expect(await stateOf(worker)).toMatchObject({ read: idOf(IDS, 110) })
                if (finder === "a check") await worker.check()
                else await worker.visit(at(108))
                // A device that holds only the number cannot tell a short id from what the reader typed. The one that has
                // its chapters puts both right (see the test with two devices).
                if (size === "four" && how === "numbers") {
                    expect(await stateOf(worker)).toMatchObject({ read: idOf(IDS, 110) })
                    return
                }
                const marked = how !== "numbers" ? [108, 109, 110] : finder === "a check" ? [] : [108]
                expect(await stateOf(worker)).toEqual({ latest: 116, read: 110, marked, highest: 116 })
                await worker.check()
                expect(worker.notices).toEqual([])
                shown.listed = 117
                await worker.check()
                expect(worker.notices).toHaveLength(1)
                expect(await stateOf(worker)).toMatchObject({ latest: 117, read: 110 })
            },
            60_000
        )

        it.each([
            ["an added site", NEW_SERIES],
            ["a site with an adapter", ADAPTER]
        ])(
            "whose latest chapter %s has put at another address since: the latest is what it lists",
            async (_, first) => {
                const left = asLeft(good[first]!, "all")
                const worker = await startWorker(entryFor(first), webOf({ listed: 116, first, without: 116 }), left)
                await worker.check()
                expect(await stateOf(worker)).toMatchObject({ latest: 115, read: 110, marked: [108, 109, 110] })
                expect(worker.notices).toEqual([])
            },
            60_000
        )

        it("whose page links a part of the list and names the rest in a script: the latest is no id any more", async () => {
            const left = asLeft(good[OLD_SERIES]!, "all")
            const worker = await startWorker(ENTRY, webOf({ listed: 116, first: OLD_SERIES, linked: 60 }), left)
            await worker.check()
            await worker.check()
            // Which chapters the others are, no list says: they stay as they are.
            const { latest, marked } = await stateOf(worker)
            expect({ latest, marked: marked.length, notices: worker.notices }).toEqual({
                latest: 60,
                marked: 3,
                notices: []
            })
        }, 60_000)

        it("whose page shows only the chapters next to it: neither those nor the full list after it is news", async () => {
            const shown: Shown = { listed: 116, first: NEW_SERIES, onChapters: true, beside: true }
            const worker = await startWorker(ENTRY, webOf(shown), asLeft(good[NEW_SERIES]!, "opened"))
            await worker.visit(at(108))
            await worker.check()
            expect(await stateOf(worker)).toMatchObject({ latest: 116, read: 110, marked: [108, 109, 110] })
            expect(worker.notices).toEqual([])
        }, 60_000)

        it.each([
            ["an added site", NEW_SERIES],
            ["a site with an adapter", ADAPTER]
        ])(
            "on two devices with %s, in any order: both and the account end right, no reading goes back",
            async (_, first) => {
                type Step = "check" | "sync" | "read"
                const steps: [device: number, step: Step][] = [
                    [0, "check"],
                    [0, "sync"],
                    [1, "check"],
                    [1, "sync"],
                    [1, "read"]
                ]
                let state = 7
                const random = () => (state = (state * 1103515245 + 12345) & 0x7fffffff) / 0x80000000
                for (let round = 0; round < 6; round++) {
                    const order = steps.toSorted(() => random() - 0.5)
                    const account = new FakeAccount()
                    const web = webOf({ listed: 116, first, onChapters: round % 2 === 1 }, account)
                    const kinds = [asLeft(good[first]!, "all"), asLeft(good[first]!, round < 3 ? "numbers" : "opened")]
                    const devices: SavedDevice[] = []
                    let now = 0
                    const on = async (device: number, work: (worker: WholeWorker) => Promise<unknown>) => {
                        const from = devices[device] ?? kinds[device]!
                        const worker = await startWorker(entryFor(first), web, { ...from, at: Math.max(now, from.at) })
                        await work(worker)
                        devices[device] = await worker.save()
                        now = devices[device].at
                        return stateOf(worker)
                    }
                    for (const device of [0, 1])
                        await on(device, worker => worker.ask(LINK).then(() => worker.ask(SYNC)))
                    for (const [device, step] of order) {
                        await on(device, worker =>
                            step === "check"
                                ? worker.check()
                                : step === "sync"
                                  ? worker.ask(SYNC)
                                  : worker.visit(at(112))
                        )
                    }
                    for (const device of [0, 1, 0, 1, 0, 1])
                        await on(device, worker => worker.check().then(() => worker.ask(SYNC)))
                    const ends = [await on(0, async () => {}), await on(1, async () => {})]
                    const [row] = [...account.live().values()].filter(row => row["sourceMangaId"] === NAME)
                    const right = { latest: 116, read: 112 }
                    expect({ order, ends, row }).toMatchObject({
                        ...{ order, ends: [right, right] },
                        row: { latestChapterNumber: 116, lastReadChapterNumber: 112 }
                    })
                }
            },
            240_000
        )

        it.each([
            ["an added site", NEW_SERIES],
            ["a site with an adapter", ADAPTER]
        ])(
            "with %s: a chapter read before this device has the list stays read when the other one put the title right",
            async (_, first) => {
                const account = new FakeAccount()
                const shown: Shown = { listed: 116, first }
                const web = webOf(shown, account)
                const devices = [asLeft(good[first]!, "all"), asLeft(good[first]!, "opened")]
                const on = async (device: number, work: (worker: WholeWorker) => Promise<unknown>) => {
                    const at = Math.max(...devices.map(saved => saved.at))
                    const worker = await startWorker(entryFor(first), web, { ...devices[device]!, at })
                    await work(worker)
                    devices[device] = await worker.save()
                    return stateOf(worker)
                }
                for (const device of [0, 1]) await on(device, worker => worker.ask(LINK).then(() => worker.ask(SYNC)))
                shown.isReadable = false
                await on(1, worker => worker.visit(at(112)))
                shown.isReadable = true
                await on(0, worker => worker.check().then(() => worker.ask(SYNC)))
                await on(1, worker => worker.ask(SYNC))
                for (const device of [1, 0, 1, 0])
                    await on(device, worker => worker.check().then(() => worker.ask(SYNC)))
                const right = { latest: 116, read: 112 }
                expect([await on(0, async () => {}), await on(1, async () => {})]).toMatchObject([right, right])
            },
            60_000
        )
    })
})

describe("a number that high that is right", () => {
    beforeAll(() => void (IDS = SIZES.five))

    const long = (n: number) => `https://reader.example/manga/long-road/chapter-${n}`
    const web = (label: (n: number) => string): Web => ({
        page: url => {
            const links = [11998, 11999, 12000].map(n => ({ href: long(n), text: label(n) }))
            if (url.replace(/\/$/, "").endsWith("/long-road")) return { title: "long-road", links }
            return /\/chapter-\d+$/.test(url) ? { title: "long-road", links, reader: true } : undefined
        }
    })
    it.each([
        ["listed by the site", (n: number) => `Chapter ${n}`],
        ["listed without a word", () => ""]
    ])(
        "%s stays",
        async (_, label) => {
            const worker = await startWorker(ENTRY, web(label))
            await worker.visit(long(11999))
            expect(await worker.add(long(11999))).toMatchObject({ ok: true })
            await worker.visit(long(11999))
            await worker.check()
            const [title] = rowsOf<Title>(await worker.save(), "manga")
            expect(title).toMatchObject({ latestChapterNumber: 12000, lastReadChapterNumber: 11999 })
        },
        60_000
    )

    it.each([
        ["an added site", NEW_SERIES],
        ["a site with an adapter", ADAPTER]
    ])(
        "typed by the reader on %s stays, and so does what the reader typed as read",
        async (_, first) => {
            const worker = await followed({ listed: 116, first })
            await worker.visit(at(110))
            const { id } = titleIn(await worker.save())
            const typed = { latestChapterNumber: 57001 + 1, lastReadChapterNumber: 57001 + 1 }
            await worker.ask({ type: "library:numbers", mangaId: id, ...typed })
            await worker.check()
            expect(titleIn(await worker.save())).toMatchObject(typed)
        },
        60_000
    )
})

// Above 999 there are real chapters too, so only what the site says of its own chapters makes such a number an id.
describe("a number of four digits in an address", () => {
    const road = (n: number) => `https://reader.example/manga/long-road/chapter-${n}`
    type Site = { listed: number[]; label: (n: number) => string; bare?: number[] }
    const web = (site: Site): Web => ({
        page: url => {
            const links = site.listed.map(n => ({ href: road(n), text: site.label(n) })).reverse()
            if (url.replace(/\/$/, "").endsWith("/long-road")) return { title: "Long Road", links }
            const n = Number(/\/chapter-(\d+)$/.exec(url)?.[1])
            if (site.bare?.includes(n)) return { title: "Long Road", links: [], reader: true }
            return site.listed.includes(n) ? { title: "Long Road", links: [], reader: true } : undefined
        }
    })
    const span = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i)
    const plain = (n: number) => `Chapter ${n}`
    const readAt = async (site: Site, first: number, then?: number) => {
        const worker = await startWorker(ENTRY, web(site))
        await worker.visit(road(first))
        expect(await worker.add(road(first))).toMatchObject({ ok: true })
        await worker.visit(road(first))
        await worker.check()
        if (then !== undefined) await worker.visit(road(then))
        await worker.check()
        await worker.check()
        const [title] = rowsOf<Title>(await worker.save(), "manga")
        return [title!.latestChapterNumber, title!.lastReadChapterNumber]
    }

    it.each<[string, Site, number, number | undefined, [number, number]]>([
        [
            "a series that counts past a thousand",
            { listed: span(1, 1005), label: plain },
            1003,
            undefined,
            [1005, 1003]
        ],
        ["a list that shows its newest alone", { listed: span(990, 1005), label: plain }, 992, 1001, [1005, 1001]],
        [
            "a series that jumps to a thousand",
            { listed: [...span(1, 116), 1000, 1001], label: plain },
            115,
            1000,
            [1001, 1000]
        ],
        ["a list that is behind", { listed: span(1, 1005), label: plain, bare: [1006] }, 1003, 1006, [1006, 1006]],
        ["a short list", { listed: span(1, 116), label: plain, bare: [5704] }, 115, 5704, [5704, 5704]],
        ["links without a number", { listed: span(1001, 1009), label: () => "Read" }, 1003, 1005, [1009, 1005]],
        [
            "a comma in the number",
            { listed: span(1001, 1009), label: n => `Chapter 1,00${n % 10}` },
            1003,
            1005,
            [1009, 1005]
        ],
        [
            "chapters counted by season beside it",
            { listed: span(1005, 1012), label: n => `Season 3 Chapter ${n - 1004}` },
            1007,
            1010,
            [1012, 1010]
        ],
        [
            "a part whose names start at 1 again",
            { listed: span(1005, 1012), label: n => `Chapter ${n - 1004}` },
            1007,
            1010,
            [1012, 1010]
        ],
        [
            "a list that names the whole number beside its own",
            { listed: span(1005, 1012).map(n => n * 2), label: n => `Chapter ${n / 2 - 1004} (No. ${n})` },
            2014,
            2020,
            [2024, 2020]
        ],
        [
            "two chapters named otherwise",
            { listed: [1204, 1205], label: n => `Chapter ${n - 1200}` },
            1204,
            1205,
            [1205, 1205]
        ]
    ])(
        "%s: it stays",
        async (_, site, first, then, numbers) => {
            expect(await readAt(site, first, then)).toEqual(numbers)
        },
        60_000
    )

    it("typed by the reader stays, though a chapter has it for its id", async () => {
        IDS = SIZES.four
        const worker = await followed({ listed: 116, first: NEW_SERIES })
        await worker.visit(at(110))
        const { id } = titleIn(await worker.save())
        const typed = { latestChapterNumber: idOf(IDS, 116), lastReadChapterNumber: idOf(IDS, 112) }
        await worker.ask({ type: "library:numbers", mangaId: id, ...typed })
        await worker.check()
        expect(titleIn(await worker.save())).toMatchObject(typed)
    }, 60_000)

    it("is an id for a new chapter that no list has yet, where the others are ids: the next list numbers it", async () => {
        IDS = SIZES.four
        const shown: Shown = { listed: 116, first: NEW_SERIES }
        const worker = await followed(shown)
        await worker.visit(at(110))
        await worker.check()
        await worker.visit(at(117))
        await worker.check()
        expect(titleIn(await worker.save())).toMatchObject({ latestChapterNumber: 116, lastReadChapterNumber: 110 })
        shown.listed = 117
        await worker.check()
        expect(await stateOf(worker)).toEqual({ latest: 117, read: 117, marked: [110, 117], highest: 117 })
    }, 60_000)
})
