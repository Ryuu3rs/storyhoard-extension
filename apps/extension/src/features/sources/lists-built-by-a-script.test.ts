import {
    createAdapterFromProfile,
    draftProfileFromChapterPage,
    parseProfile,
    type SiteProfile
} from "@amr/source-engine"
import { createBoundedRequestClient, type FurtherLists, type FurtherRead } from "@amr/source-sdk"
import { describe, expect, it } from "vitest"
import { FORMS, type Chapter } from "../../test-support/chapter-sites"

// Series pages that hold only some of their chapters in links, in every form a chapter address takes, and what a check
// reads from them. All hosts are made up and every request is answered here.

const ORIGIN = "https://reader.example"
const SLUG = "quiet-lantern"
const inFolder = (series: string, ending: string) => `/manga/${series}/chapter-${ending}`

type Listed = { path: string; number: number }
type Site = { all: Listed[]; profile: SiteProfile; seriesUrl: string; slug: string }

function siteOf(
    form: Pick<(typeof FORMS)[string], "path"> & { before: Chapter[]; after: Chapter[] }
): Site | undefined {
    const { path = inFolder, before, after } = form
    const all = [...before, ...after].map(([ending, number]) => ({ path: path(SLUG, ending), number }))
    const draft = draftProfileFromChapterPage({
        url: ORIGIN + all[0]!.path,
        ogTitle: "Quiet Lantern",
        links: [],
        images: [],
        largeImages: 5
    } as never)
    const parsed = draft && parseProfile(draft.profile)
    if (!draft || !parsed?.ok) return undefined
    const slug = createAdapterFromProfile(parsed.profile).parseMangaUrl!(new URL(draft.seriesUrl))!.sourceMangaId
    return { all, profile: parsed.profile, seriesUrl: draft.seriesUrl, slug }
}

const numbered = (...numbers: number[]) => numbers.map((n): Chapter => [String(n), n])
const at = (path: (series: string, ending: string) => string) => ({
    path,
    before: numbered(1, 2, 3, 4),
    after: numbered(5, 6)
})
// A list whose addresses carry a search behind them is not read from links either.
const { query: _query, ...READ_FORMS } = FORMS
const EVERY_FORM: typeof FORMS = {
    ...READ_FORMS,
    "language folder": at((series, ending) => `/read/${series}/en/chapter-${ending}`),
    "volume folder": at((series, ending) => `/manga/${series}/volume-2/chapter-${ending}`),
    "id in front": at((series, ending) => `/series/111/${series}/chapter-${ending}`),
    "slash behind": at((series, ending) => `/manga/${series}/chapter-${ending}/`),
    "capital folder": at((series, ending) => `/Manga/${series}/Chapter-${ending}`),
    "from chapter 0": { before: numbered(0, 1, 2, 3), after: numbered(4, 5) },
    "over a thousand": { before: numbered(1097, 1098, 1099, 1100), after: numbered(1101, 1102) }
}

// A number is a refusal with that status, null an address that never answers.
type Answers = Record<string, string | number | null>
type Kind = (few: Listed[], all: Listed[], series: string) => { html: string; more?: Answers; requests?: number }

const link = ({ path, number }: Listed) => `<li><a href="${path}">Chapter ${number}</a></li>`
const linksTo = (list: Listed[]) => list.map(link).join("")
const page = (body: string) => `<html><head><title>Quiet Lantern</title></head><body>${body}</body></html>`
const json = (list: Listed[], origin = "") =>
    JSON.stringify({ chapters: list.map(({ path, number }) => ({ n: number, url: origin + path })) })
const inData =
    (write: (all: Listed[]) => string): Kind =>
    (few, all) => ({ html: page(linksTo(few) + write(all)), requests: 1 })
const named =
    (address: (series: string) => string, name: (address: string) => string, answer = linksTo): Kind =>
    (few, all, series) => ({
        html: page(linksTo(few) + name(address(series))),
        more: { [address(series)]: answer(all) },
        requests: 2
    })

const KINDS: Record<string, Kind> = {
    "data with addresses": inData(all => `<script type="application/json">${json(all)}</script>`),
    "data with whole addresses": inData(all => `<script>window.__D=${json(all, ORIGIN)}</script>`),
    "data with escaped slashes": inData(all => `<script>window.__D=${json(all).replaceAll("/", "\\/")}</script>`),
    "data with slashes as code points": inData(
        all => `<script>window.__D=${json(all).replaceAll("/", "\\u002F")}</script>`
    ),
    "data in a string": inData(all => `<script>self.f.push([1,${JSON.stringify(json(all))}])</script>`),
    "data in a string twice": inData(
        all => `<script>self.f.push(${JSON.stringify(JSON.stringify(json(all).replaceAll("/", "\\/")))})</script>`
    ),
    "data in an attribute": inData(all => `<div data-props="${json(all).replaceAll('"', "&quot;")}"></div>`),
    "choices of a menu": inData(all =>
        all.map(({ path, number }) => `<option value="${path}">Chapter ${number}</option>`).join("")
    ),
    "rows with an address": inData(all => all.map(({ path }) => `<tr data-href='${path}'></tr>`).join("")),
    "a button in the series' folder": named(
        series => `${series}/full-chapter-list`,
        address => `<button hx-get="${address}">Show all</button>`
    ),
    "a link to all chapters": named(
        series => `${series}/all-chapters`,
        address => `<a href="${address}">All</a>`
    ),
    "an address with the site's id": named(
        () => "/ajax/chapters/48213",
        address => `<div data-url="${address}"></div>`
    ),
    "an address in the data": named(
        () => "/api/chapters?manga_id=77",
        address => `<script>{"load":"${address.replaceAll("/", "\\/")}"}</script>`,
        json
    ),
    "an address in a click": named(
        series => `${series}/chapters/list`,
        address => `<a onclick="load('${address}')">More</a>`
    ),
    "a second page": (few, all, series) => ({
        html: page(linksTo(few) + `<a href="?page=2">2</a>`),
        more: { [`${series}?page=2`]: page(linksTo(all.slice(few.length))) },
        requests: 2
    }),
    "a second page in the path": (few, all, series) => ({
        html: page(linksTo(few) + `<a href="${series}/page/2">2</a>`),
        more: { [`${series}/page/2`]: page(linksTo(all.slice(few.length))) },
        requests: 2
    })
}

async function list(
    site: Site,
    html: string,
    { known, more = {}, further }: { known?: number; more?: Answers; further?: FurtherLists } = {}
) {
    const asked: string[] = []
    let read: FurtherRead | undefined
    const series = new URL(site.seriesUrl)
    const chapters = await createAdapterFromProfile(site.profile).listChapters(
        {
            manga: {
                manga: { id: "reader.example:manga:quiet-lantern", title: "Quiet Lantern" },
                sourceId: site.profile.id,
                sourceMangaId: site.slug,
                url: site.seriesUrl
            } as never,
            ...(known === undefined ? {} : { knownLatestSortKey: known }),
            further: { ...further, onRead: value => (read = value) }
        },
        {
            request: createBoundedRequestClient({
                fetch: async (address, init) => {
                    const { pathname, search } = new URL(address)
                    asked.push(pathname + search)
                    const answer = pathname + search === series.pathname ? html : more[pathname + search]
                    if (answer === null)
                        return new Promise((_, reject) =>
                            init.signal.addEventListener("abort", () => reject(init.signal.reason))
                        )
                    const body = typeof answer === "string" ? answer : undefined
                    return {
                        ok: body !== undefined,
                        status: body !== undefined ? 200 : typeof answer === "number" ? answer : 404,
                        text: async () => body ?? ""
                    }
                },
                allowedOrigins: [ORIGIN],
                maxRequests: 20,
                maxResponseBytes: 4_000_000,
                timeoutMs: 1000,
                maxRetries: 0
            }),
            now: () => 0,
            logger: { debug() {}, warn() {} }
        }
    )
    return { chapters, numbers: numbersOf(chapters), asked, read: read! }
}

const numbersOf = (chapters: { sortKey: number }[]) => chapters.map(c => c.sortKey).sort((a, b) => a - b)
const plain = siteOf(EVERY_FORM.plain!)!
const chapter = (n: number | string, series = SLUG): Listed => ({
    path: inFolder(series, String(n)),
    number: Number(n)
})
const chapters = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, index) => chapter(from + index))

describe.each(Object.keys(EVERY_FORM))("chapter addresses written like %s", name => {
    const site = siteOf(EVERY_FORM[name]!)!
    const numbers = site.all.map(c => c.number)
    const series = new URL(site.seriesUrl).pathname

    it("asks for nothing but the page when its links are all there is", async () => {
        const html = page(
            linksTo(site.all) + `<script>${json([chapter(400)])}</script><a href="${series}/all-chapters">`
        )
        for (const known of [undefined, numbers.at(-2), numbers.at(-1)]) {
            const got = await list(site, html, known === undefined ? {} : { known })
            expect([got.numbers, got.asked]).toEqual([numbers, [series]])
        }
    })

    it.each(Object.keys(KINDS))("reads the whole list from %s", async kind => {
        const wrong: unknown[] = []
        for (const few of [[], site.all.slice(0, 2)]) {
            const { html, more = {}, requests } = KINDS[kind]!(few, site.all, series)
            const known = few.length > 0 ? { known: numbers.at(-2)! } : {}
            const got = await list(site, html, { ...known, more })
            if (`${got.numbers}` !== `${numbers}` || got.asked.length !== requests)
                wrong.push({ few: few.length, numbers: got.numbers, asked: got.asked })
        }
        expect(wrong).toEqual([])
    })
})

describe("a series page that links only a part of its chapters", () => {
    const some = page(linksTo(chapters(1, 3)))

    it("is the list while nothing is known to be missing", async () => {
        const html = some + `<script>${json(chapters(1, 9))}</script>`
        expect((await list(plain, html)).numbers).toEqual([1, 2, 3])
        expect((await list(plain, html, { known: 3 })).numbers).toEqual([1, 2, 3])
        expect((await list(plain, html, { known: 3, further: { isShort: true } })).numbers.at(-1)).toBe(9)
    })

    it("keeps looking past a list that is itself a part, and keeps the best when none reaches", async () => {
        const all = `/manga/${SLUG}/all-chapters`
        const html = some + `<script>${json(chapters(1, 20))}</script><a href="${all}">All</a>`
        const got = await list(plain, html, { known: 64, more: { [all]: page(linksTo(chapters(1, 65))) } })
        expect([got.numbers.at(-1), got.read]).toEqual([
            65,
            { links: 3, cheaper: 20, step: "address", address: "more" }
        ])
        const best = await list(plain, some + `<script>${json(chapters(1, 80))}</script>`, { known: 100 })
        expect([best.numbers.at(-1), best.read]).toEqual([80, { links: 3, cheaper: 3, step: "data" }])
    })

    it("asks for no address when told not to", async () => {
        const all = `/manga/${SLUG}/all-chapters`
        const got = await list(plain, some + `<a href="${all}">All</a>`, { known: 9, further: { mayAsk: false } })
        expect([got.numbers, got.asked.length, got.read]).toEqual([
            [1, 2, 3],
            1,
            { links: 3, cheaper: 3, address: "unasked" }
        ])
        // Nor says so where the page names none.
        expect((await list(plain, some, { known: 9, further: { mayAsk: false } })).read).toEqual({
            links: 3,
            cheaper: 3
        })
    })

    it("takes no id, no chapter of another series and none of another site for its own", async () => {
        const data = [
            ...chapters(1, 13),
            chapter(48213),
            chapter(14, "another-lantern"),
            chapter(15, `${SLUG}-2`),
            chapter(16, `the-${SLUG}`)
        ]
        const html = `${some}<script>${json(data)}["https://elsewhere.example${chapter(17).path}","chapter-18"]</script>`
        expect((await list(plain, html, { known: 12 })).numbers.at(-1)).toBe(13)
        const linkless = page(`<script>${json(data)}</script>`)
        expect((await list(plain, linkless)).numbers.at(-1)).toBe(13)
    })

    it("keeps the half chapter a link names when the data has only its address", async () => {
        const half = `${inFolder(SLUG, "12-5-the-extra")}`
        const adapter = createAdapterFromProfile(plain.profile, (label, _address, read) =>
            label.includes("12.5") && read === 12 ? 12.5 : undefined
        )
        const html = page(
            `<a href="${inFolder(SLUG, "12")}">Chapter 12</a><a href="${half}">Chapter 12.5</a>` +
                `<script>${JSON.stringify([half, inFolder(SLUG, "12"), inFolder(SLUG, "13")])}</script>`
        )
        const got = await adapter.listChapters(
            {
                manga: {
                    manga: { id: "x", title: "Quiet Lantern" },
                    sourceMangaId: plain.slug,
                    url: plain.seriesUrl
                } as never,
                knownLatestSortKey: 13
            },
            {
                request: { getText: async () => html } as never,
                now: () => 0,
                logger: { debug() {}, warn() {} }
            }
        )
        expect(numbersOf(got)).toEqual([12, 12.5, 13])
    })

    it.each([
        ["refused", 403, "failed"],
        ["slowed down", 429, "failed"],
        ["never answered", null, "failed"],
        ["not there", 404, "gone"],
        ["without a chapter", page(""), "nothing"]
    ])("keeps what it read when the address it names is %s", async (_, answer, address) => {
        const all = `/manga/${SLUG}/all-chapters`
        const html = some + `<script>${json(chapters(1, 5))}</script><a href="${all}">All</a>`
        const got = await list(plain, html, { known: 9, more: { [all]: answer } })
        expect([got.numbers, got.read]).toEqual([[1, 2, 3, 4, 5], { links: 3, cheaper: 3, step: "data", address }])
    })

    it.each([
        ["the first page of three", 1, [2, 3], false],
        ["the next page, as full as itself", 1, [2], true],
        ["the next page, which names one after it", 2, [2], true]
    ])("says whether its list goes on after the page it names: %s", async (_, size, named, goesOn) => {
        const at = (n: number) => `/manga/${SLUG}?page=${n}`
        const last = named.at(-1)!
        const next = size === 2 ? `<a href="${at(last + 1)}">Next</a>` : ""
        const html = some + named.map(n => `<a href="${at(n)}">${n}</a>`).join("")
        const more = { [at(last)]: page(linksTo(chapters(10, size === 2 ? 11 : 12)) + next) }
        const { read } = await list(plain, html, { known: 9, more })
        expect(read?.goesOn ?? false).toBe(goesOn)
    })

    it("goes to the address although the data reaches, on a site whose data ends early too", async () => {
        const all = `/manga/${SLUG}/all-chapters`
        const html = some + `<script>${json(chapters(1, 20))}</script><a href="${all}">All</a>`
        const more = { [all]: page(linksTo(chapters(1, 65))) }
        const further = { isShort: true }
        expect((await list(plain, html, { known: 12, more, further })).numbers.at(-1)).toBe(20)
        const got = await list(plain, html, { known: 12, more, further: { ...further, isPastData: true } })
        expect(got.numbers.at(-1)).toBe(65)
    })

    it("does not end at a few chapters named by the way when it links none", async () => {
        const all = `/manga/${SLUG}/all-chapters`
        const more = { [all]: page(linksTo(chapters(1, 65))) }
        for (const few of [chapters(1, 1), [chapter(1), chapter(65)], chapters(63, 65)]) {
            const html = page(`<script>${json(few)}</script><a href="${all}">All</a>`)
            expect((await list(plain, html, { known: 1, more })).numbers).toHaveLength(65)
        }
    })
})

describe("the address a page names for its list", () => {
    const series = `/manga/${SLUG}`
    const some = linksTo(chapters(1, 3))

    it.each([
        `${series}/chapters/mark-all-read`,
        `${series}/chapters/delete`,
        `${series}/download-all-chapters`,
        `${series}/chapter-subscribe`,
        `${series}/chapters?action=remove`,
        `${series}/chapters?read=1`,
        `${series}/report-chapter`,
        `${series}/random-chapter`,
        `${series}/chapters.rss`,
        `${series}/chapters/import`,
        `${series}/chapter-3`,
        `https://elsewhere.example${series}/chapters`,
        `//elsewhere.example${series}/chapters`,
        "/logout?chapters=1",
        "/api/bookmark/chapters/12",
        "/manga/other/all-chapters",
        "/news/chapter-list-update"
    ])("is never %s", async address => {
        for (const name of [
            `<a href="${address}">`,
            `<script>{"url":"${address}"}</script>`,
            `<i data-url="${address}">`
        ])
            expect((await list(plain, page(some + name), { known: 9 })).asked).toEqual([series])
    })

    it("is the one in the series' own folder, and one elsewhere only when there is one", async () => {
        const own = `${series}/chapters/list`
        const widget = `<aside data-url="/ajax/chapters/999"></aside>`
        const both = await list(plain, page(some + widget + `<div data-url="${own}"></div>`), { known: 9 })
        expect(both.asked).toEqual([series, own])
        const two = page(some + widget + `<div data-url="/ajax/chapters/77"></div>`)
        expect((await list(plain, two, { known: 9 })).asked).toEqual([series])
    })
})

describe("the cost of a page written by a stranger", () => {
    const FILLERS = {
        "chapters of others": '"/manga/other/chapter-1"',
        "own chapters": `"${inFolder(SLUG, "3")}"`,
        "list words": '"/manga/other/list/chapter"',
        quotes: '"',
        backslashes: "\\",
        ampersands: "&",
        "open quotes": '"/a',
        brackets: "('/",
        pages: '"?page=2"'
    }
    const cost = async (filler: string, size: number) => {
        const html = page(linksTo(chapters(1, 3)) + filler.repeat(Math.ceil(size / filler.length)))
        const from = process.cpuUsage()
        await list(plain, html, { known: 500 })
        return process.cpuUsage(from).user / 1000
    }

    it.each(Object.entries(FILLERS))("grows no faster than a page full of %s", async (_, filler) => {
        await cost(filler, 200_000)
        const small = await cost(filler, 400_000)
        const large = await cost(filler, 1_600_000)
        expect(large).toBeLessThan(Math.max(small, 40) * 10)
    })
})
