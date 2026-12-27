import { beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import { rowsOf, startWorker, type SavedDevice, type WebPage, type WholeWorker } from "../test-support/whole-worker"

// As in a store build, which has no seeds of its own.
vi.mock("../features/sources/seed-profiles", async original => ({
    ...(await original<typeof import("../features/sources/seed-profiles")>()),
    seedIsBundled: () => false
}))

// A chapter opened at one of its later pages, on made-up sites that each write their pages in another way.

const ENTRY = () => import("../../entrypoints/background")
type Row = Record<string, any>
type Form = {
    // The address of a chapter as the site links it, and that of one of its later pages.
    chapter: (n: number) => string
    page: (n: number, page: number) => string
    // The volume or season all of them are in, which is a title of its own.
    piece?: string
}
const FORMS: Record<string, Form> = {
    "a number behind the chapter": { chapter: n => `chapter-${n}`, page: (n, page) => `chapter-${n}/${page}` },
    "a page word behind the chapter": { chapter: n => `chapter-${n}`, page: (n, page) => `chapter-${n}/page-${page}` },
    "a page folder": { chapter: n => `chapter-${n}`, page: (n, page) => `chapter-${n}/page/${page}` },
    "two bare numbers": { chapter: n => `${n}`, page: (n, page) => `${n}/${page}` },
    "two bare numbers, the first page too": { chapter: n => `${n}/1`, page: (n, page) => `${n}/${page}` },
    "two bare numbers behind a language": { chapter: n => `en/${n}`, page: (n, page) => `en/${n}/${page}` },
    "two bare numbers behind another one": { chapter: n => `fr/${n}`, page: (n, page) => `fr/${n}/${page}` },
    "a number behind a chapter in a volume": {
        piece: "volume-2",
        chapter: n => `volume-2/${n}`,
        page: (n, page) => `volume-2/${n}/${page}`
    },
    "a page word behind a chapter in a volume": {
        piece: "volume-2",
        chapter: n => `volume-2/${n}`,
        page: (n, page) => `volume-2/${n}/page-${page}`
    },
    "a number behind a chapter in a season": {
        piece: "season-2",
        chapter: n => `season-2/${n}`,
        page: (n, page) => `season-2/${n}/${page}`
    }
}
const BARE = Object.keys(FORMS).filter(form => form.startsWith("two bare"))
const SERIES: Record<string, string> = { "lantern-keeper": "Lantern Keeper", "iron-harbor": "Iron Harbor" }
const HOST = "pages.example"
const OUT = [81, 82, 83, 84, 85, 86, 87, 88]
const PAGES = 40

let form: Form
const idOf = (series: string) => (form.piece ? `${series}-${form.piece}` : series)
// What a season is called is not told here.
const nameOf = (series: string) => {
    if (form.piece?.startsWith("season")) return expect.any(String)
    return form.piece ? `${series} Volume 2` : series
}
let out = 88
// What a chapter page says of itself: its own label, only its links to other chapters, or nothing.
let says: "label" | "links" | "nothing"
const address = (series: string, tail: string) => `https://${HOST}/manga/${series}/${tail}`
const at = (n: number, page = 1, series = "lantern-keeper") =>
    address(series, page === 1 ? form.chapter(n) : form.page(n, page))
const web = {
    page: (url: string): WebPage | undefined => {
        const [, , series = "", ...rest] = new URL(url).pathname.split("/")
        const title = SERIES[series]
        if (!title) return undefined
        const all = OUT.filter(n => n <= out).map(n => ({ href: at(n, 1, series), text: `Chapter ${n}` }))
        const tail = rest.join("/")
        if (tail === "" || tail === form.piece) return { title, links: all.toReversed() }
        const shown = OUT.find(
            n =>
                n <= out &&
                (tail === form.chapter(n) ||
                    Array.from({ length: PAGES }, (_, i) => form.page(n, i + 1)).includes(tail))
        )
        if (shown === undefined) return undefined
        return {
            title: says === "label" ? `${title} Chapter ${shown}` : title,
            links: says === "links" ? all.filter(({ text }) => text !== `Chapter ${shown}`) : [],
            reader: true
        }
    }
}

const titlesOf = (device: SavedDevice) =>
    rowsOf<Row>(device, "manga")
        .map(row => [row["id"], row["title"], row["lastReadChapterNumber"]])
        .sort((a, b) => (a[0] < b[0] ? -1 : 1))
const readRowsOf = (device: SavedDevice) => {
    const done = new Set(rowsOf<Row>(device, "progress").flatMap(row => (row["completed"] ? [row["chapterId"]] : [])))
    return rowsOf<Row>(device, "chapters")
        .filter(row => done.has(row["id"]))
        .map(row => `${new URL(row["url"]).pathname}=${row["sortKey"]}`)
        .sort()
}
const added = async (worker: WholeWorker, url: string) => {
    await worker.visit(url)
    expect(await worker.add(url)).toMatchObject({ ok: true })
}
const pathOf = (n: number, series = "lantern-keeper") => `${new URL(at(n, 1, series)).pathname}=${n}`

beforeEach(() => {
    vi.restoreAllMocks()
    out = 88
    says = "label"
})

describe.each(Object.entries(FORMS))("a site that writes its pages with %s", (_, write) => {
    beforeEach(() => {
        form = write
    })

    it("records a chapter opened at a later page, on an added site", async () => {
        const worker = await startWorker(ENTRY, web)
        await added(worker, at(84))
        await worker.visit(at(86, 3))
        await worker.visit(at(86, 4))
        await worker.visit(at(83, 30, "iron-harbor"))
        const device = await worker.save()
        expect(titlesOf(device)).toEqual([
            [`${HOST}:manga:${idOf("iron-harbor")}`, nameOf("Iron Harbor"), 83],
            [`${HOST}:manga:${idOf("lantern-keeper")}`, nameOf("Lantern Keeper"), 86]
        ])
        expect(readRowsOf(device)).toEqual([pathOf(83, "iron-harbor"), pathOf(84), pathOf(86)])
        const readings = rowsOf<Row>(device, "historyEvents").filter(({ type }) => type === "completed")
        expect(readings.map(({ chapterId }) => chapterId)).toEqual([
            `${HOST}:chapter:${idOf("lantern-keeper")}:84`,
            `${HOST}:chapter:${idOf("lantern-keeper")}:86`,
            `${HOST}:chapter:${idOf("iron-harbor")}:83`
        ])
    })

    it("is added from a later page as from the first one", async () => {
        const worker = await startWorker(ENTRY, web)
        await added(worker, at(84))
        const [profile] = rowsOf<Row>(await worker.save(), "archProfiles")
        const late = await startWorker(ENTRY, web)
        await added(late, at(84, 3))
        const [same] = rowsOf<Row>(await late.save(), "archProfiles")
        expect([same!["match"], same!["list"], same!["series"]]).toEqual([
            profile!["match"],
            profile!["list"],
            profile!["series"]
        ])
    })

    it("goes on with every series after it was added from a later page", async () => {
        const worker = await startWorker(ENTRY, web)
        out = 86
        await added(worker, at(84, 3))
        await worker.visit(at(85))
        await worker.visit(at(83, 2, "iron-harbor"))
        out = 88
        const { status, announced } = await worker.check()
        expect(status).toMatchObject({ failed: 0, emptyLists: {} })
        expect(announced).toContainEqual(nameOf("Iron Harbor"))
        const device = await worker.save()
        expect(titlesOf(device)).toEqual([
            [`${HOST}:manga:${idOf("iron-harbor")}`, nameOf("Iron Harbor"), 83],
            [`${HOST}:manga:${idOf("lantern-keeper")}`, nameOf("Lantern Keeper"), 85]
        ])
        const numbers = rowsOf<Row>(device, "chapters").map(row => row["sortKey"])
        expect([...new Set(numbers)].sort()).toEqual(OUT)
        expect(numbers).toHaveLength(2 * OUT.length)
    })

    it("shows the neighbours of its chapter on a later page, and that page in the list", async () => {
        const worker = await startWorker(ENTRY, web)
        await added(worker, at(84))
        await worker.check()
        const url = at(86, 3)
        await worker.visit(url)
        const sender = { tab: { id: 7, url }, url }
        const siblings = await worker.ask({ type: "chapter:siblings", url }, sender)
        expect(siblings).toMatchObject({ prevUrl: at(85), nextUrl: at(87) })
        const list = await worker.ask<{ url: string }[]>({ type: "work:chapter-list", url }, sender)
        expect(list.map(chapter => chapter.url).toSorted()).toEqual(OUT.map(n => (n === 86 ? url : at(n))).toSorted())
    })

    it("tracks the pages of a chapter as that chapter while it is not added", async () => {
        const worker = await startWorker(ENTRY, web)
        for (const page of [3, 4, 30]) await worker.visit(at(86, page))
        await worker.visit(at(87, 2))
        const device = await worker.save()
        expect(titlesOf(device)).toEqual([[`detected:${HOST}:manga:${idOf("lantern-keeper")}`, expect.any(String), 87]])
        expect(readRowsOf(device).map(row => row.split("=")[1])).toEqual(["86", "87"])
    })
})

describe.each(BARE)("a page of a site that writes %s", name => {
    beforeEach(() => {
        form = FORMS[name]!
    })

    it("is known by the links to its other chapters when it does not name its own", async () => {
        says = "links"
        const worker = await startWorker(ENTRY, web)
        await added(worker, at(84, 3))
        await worker.visit(at(86, 3))
        expect(titlesOf(await worker.save())).toEqual([[`${HOST}:manga:lantern-keeper`, "Lantern Keeper", 86]])
    })

    it("records and adds nothing when nothing says what it is", async () => {
        says = "nothing"
        const worker = await startWorker(ENTRY, web)
        await worker.visit(at(86, 3))
        expect(await worker.add(at(86, 3))).toMatchObject({ ok: false, reason: "not-reader" })
        const device = await worker.save()
        expect([rowsOf(device, "manga"), rowsOf(device, "archProfiles")]).toEqual([[], []])
    })

    it.each([
        ["84", () => at(84)],
        ["the first page of 84", () => address("lantern-keeper", form.page(84, 1))]
    ])("belongs to the series the library has with chapter %s, whatever it says", async (_, first) => {
        const worker = await startWorker(ENTRY, web)
        await worker.visit(first())
        says = "nothing"
        await worker.visit(at(86, 3))
        await added(worker, at(87, 5))
        expect(titlesOf(await worker.save())).toEqual([[`${HOST}:manga:lantern-keeper`, "Lantern Keeper", 87]])
    })
})

// Turning a page is no new visit to the chapter: a title the reader took out stays out until another chapter is opened.
describe.each(Object.entries(FORMS))("a removed title whose chapter is open, on a site with %s", (_, write) => {
    const site = (on: string) => (on === "added" ? HOST : `detected:${HOST}`)
    const removed = async (on: string, page: number) => {
        const worker = await startWorker(ENTRY, web)
        if (on === "added") await added(worker, at(84, 1, "iron-harbor"))
        await worker.visit(at(86, page))
        expect(await keepersOf(worker)).toEqual([[`${site(on)}:manga:${idOf("lantern-keeper")}`, 86]])
        await worker.ask({ type: "library:remove", mangaId: `${site(on)}:manga:${idOf("lantern-keeper")}` })
        return worker
    }
    const keepersOf = async (worker: WholeWorker) =>
        titlesOf(await worker.save()).flatMap(([id, , read]) =>
            id.includes(":manga:lantern-keeper") ? [[id, read]] : []
        )
    beforeEach(() => {
        form = write
    })

    it.each([
        ["added", [1, 2, 3, 4]],
        ["added", [3, 4, 5, 6]],
        ["added", [2, 1, 2, 1]],
        ["not added", [1, 2, 3, 4]],
        ["not added", [3, 4, 5, 6]],
        ["not added", [2, 1, 2, 1]]
    ] as const)("stays out while pages are turned, %s, pages %j", async (on, [first, ...turns]) => {
        const worker = await removed(on, first)
        for (const page of turns) {
            await worker.visit(at(86, page))
            expect(await keepersOf(worker), `page ${page}`).toEqual([])
        }
        await worker.visit(at(87, 2))
        expect(await keepersOf(worker)).toEqual([[`${site(on)}:manga:${idOf("lantern-keeper")}`, 87]])
    })

    it.each(["added", "not added"])("stays out when the page turn wakes the background, %s", async on => {
        const before = await removed(on, 3)
        const held: Record<string, unknown> = await fakeBrowser.storage.session.get()
        const worker = await startWorker(ENTRY, web, await before.save(), {
            "storage.session": {
                get: async (key: string) => ({ [key]: structuredClone(held[key]) }),
                set: async (values: Record<string, unknown>) => void Object.assign(held, structuredClone(values)),
                remove: async (key: string) => void delete held[key]
            }
        })
        await worker.visit(at(86, 4))
        expect(await keepersOf(worker)).toEqual([])
        await worker.visit(at(87))
        expect(await keepersOf(worker)).toEqual([[`${site(on)}:manga:${idOf("lantern-keeper")}`, 87]])
    })
})

// The address says nothing of the number, which is known from the page's label and from the list.
describe("a chapter with an id for its number", () => {
    const chapter = (n: number, page = "") => address("lantern-keeper", `chapter/${11100000 + n}${page}`)
    const web = {
        page: (url: string): WebPage | undefined => {
            const id = /\/chapter\/(\d+)/.exec(url)?.[1]
            if (id) return { title: `Lantern Keeper Chapter ${Number(id) - 11100000}`, links: [], reader: true }
            const links = [4, 3, 2, 1].map(n => ({ href: chapter(n), text: `Chapter ${n}` }))
            return { title: "Lantern Keeper", links }
        }
    }

    it("stays one row when its pages are turned", async () => {
        const worker = await startWorker(ENTRY, web)
        await added(worker, chapter(2))
        await worker.visit(chapter(3))
        await worker.visit(chapter(3, "/2"))
        await worker.check()
        const device = await worker.save()
        const rows = rowsOf<Row>(device, "chapters").filter(({ url }) => url === chapter(3))
        expect(rows.map(row => row["sortKey"])).toEqual([3])
        expect(titlesOf(device)).toEqual([[`${HOST}:manga:lantern-keeper`, "Lantern Keeper", 3]])
    })
})

// The same two numbers behind a language can be a volume and its chapter.
describe("a volume without a word behind a language", () => {
    const chapters = [
        [0, 1],
        [0, 2],
        [1, 3],
        [1, 4],
        [2, 5]
    ]
    const at = (n: number, series = "lantern-keeper", page = "") =>
        `https://${HOST}/read/${series}/en/${chapters.find(([, chapter]) => chapter === n)!.join("/")}${page}`
    const web = {
        page: (url: string): WebPage | undefined => {
            const [, , series = "", , volume, chapter] = new URL(url).pathname.split("/")
            const title = SERIES[series]
            const links = chapters.map(([, n]) => ({ href: at(n!, series), text: `Chapter ${n}` }))
            if (!title) return undefined
            if (volume === undefined) return { title, links }
            return {
                title: says === "nothing" ? title : `${title} Vol. ${volume} Chapter ${chapter}`,
                links: [],
                reader: true
            }
        }
    }

    it("is a title of its series while the site is not added, and when it is", async () => {
        const worker = await startWorker(ENTRY, web)
        for (const n of [2, 3]) await worker.visit(at(n))
        await worker.visit(at(2, "iron-harbor"))
        expect(titlesOf(await worker.save())).toEqual([
            [`detected:${HOST}:manga:iron-harbor-volume-0`, expect.any(String), 2],
            [`detected:${HOST}:manga:lantern-keeper-volume-0`, expect.any(String), 2],
            [`detected:${HOST}:manga:lantern-keeper-volume-1`, expect.any(String), 3]
        ])
        says = "nothing"
        await added(worker, at(4))
        await worker.visit(at(4, "lantern-keeper", "/7"))
        await worker.visit(at(3, "iron-harbor"))
        expect(titlesOf(await worker.save())).toEqual([
            [`${HOST}:manga:iron-harbor-volume-0`, "Iron Harbor Volume 0", 2],
            [`${HOST}:manga:iron-harbor-volume-1`, "Iron Harbor Volume 1", 3],
            [`${HOST}:manga:lantern-keeper-volume-0`, "Lantern Keeper Volume 0", 2],
            [`${HOST}:manga:lantern-keeper-volume-1`, "Lantern Keeper Volume 1", 4]
        ])
        const { status } = await worker.check()
        expect(status).toMatchObject({ failed: 0, emptyLists: {} })
    })
})

// 0.35.3 read page 3 of chapter 86 as chapter 3 of a series "86".
describe("a title 0.35.3 has for the pages of one chapter", () => {
    const wrong = `detected:${HOST}:manga:86`
    const library = async () => {
        form = FORMS["two bare numbers"]!
        const worker = await startWorker(ENTRY, {
            page: url => ({ ...web.page(url)!, title: "Lantern Keeper Chapter 3" })
        })
        await worker.visit(at(86, 3))
        const device = await worker.save()
        expect(titlesOf(device)).toEqual([[wrong, expect.any(String), 3]])
        return device
    }

    it("stays as it is, and the series goes on in a title of its own", async () => {
        const worker = await startWorker(ENTRY, web, await library())
        await worker.visit(at(86, 4))
        await worker.visit(at(87, 2))
        expect(titlesOf(await worker.save())).toEqual([
            [wrong, expect.any(String), 3],
            [`detected:${HOST}:manga:lantern-keeper`, expect.any(String), 87]
        ])
    })
})

describe("a series with a number as its name, in a folder of its site", () => {
    let genre = "drama"
    beforeEach(() => {
        genre = "drama"
    })
    const eighty = (n: number) => `https://${HOST}/manga/${genre}/86/${n}`
    const page = (title: (n: number) => string) => (url: string) => {
        const [, , folder, series, chapter] = new URL(url).pathname.split("/")
        if (folder !== genre || series !== "86") return undefined
        const links = [3, 2, 1].map(n => ({ href: eighty(n), text: `Chapter ${n}` }))
        if (!chapter) return { title: "Eighty-Six", links }
        const up = { href: `/manga/${genre}/86`, text: "Eighty-Six" }
        return { title: title(Number(chapter)), links: [up], reader: true }
    }

    it("is one title, whose chapters are not pages", async () => {
        const worker = await startWorker(ENTRY, { page: page(n => `Eighty-Six Chapter ${n}`) })
        await worker.visit(eighty(2))
        await worker.visit(eighty(3))
        const device = await worker.save()
        expect(titlesOf(device)).toEqual([[`detected:${HOST}:manga:86`, expect.any(String), 3]])
        expect(readRowsOf(device)).toEqual(["/manga/drama/86/2=2", "/manga/drama/86/3=3"])
    })

    it("goes on when its next chapter does not name itself", async () => {
        const worker = await startWorker(ENTRY, { page: page(n => (n < 3 ? `Eighty-Six Chapter ${n}` : "Eighty-Six")) })
        await worker.visit(eighty(2))
        await worker.visit(eighty(3))
        expect(titlesOf(await worker.save())).toEqual([[`detected:${HOST}:manga:86`, expect.any(String), 3]])
    })

    // No list knows this folder, so the address alone does not tell its chapters from the pages of one.
    it.each(["added", "not added"])("comes back with the chapter after the one it was removed on, %s", async on => {
        genre = "machines"
        const worker = await startWorker(ENTRY, { page: page(n => `Eighty-Six Chapter ${n}`) })
        if (on === "added") await added(worker, eighty(1))
        const id = `${on === "added" ? "" : "detected:"}${HOST}:manga:86`
        await worker.visit(eighty(2))
        await worker.ask({ type: "library:remove", mangaId: id })
        await worker.visit(`${eighty(2)}#p2`)
        expect(titlesOf(await worker.save())).toEqual([])
        await worker.visit(eighty(3))
        expect(titlesOf(await worker.save())).toEqual([[id, expect.any(String), 3]])
    })
})

// A site added from a series under its own genre reads the first of two bare numbers as the chapter in every genre.
describe("a series under another genre, with two bare numbers behind its name", () => {
    const TITLES: Record<string, string> = {
        "action/lantern-keeper": "Lantern Keeper",
        "tower-climb/blue-orchid": "Blue Orchid"
    }
    const other = "tower-climb/blue-orchid"
    const chapter = (n: number, series = other) => `https://${HOST}/comics/${series}/${n}/1`
    const webOf = (label: (n: number) => string, isLinked = true) => ({
        page: (url: string): WebPage | undefined => {
            const [, , genre, name, n] = new URL(url).pathname.split("/")
            const series = `${genre}/${name}`
            const title = TITLES[series]
            if (!title) return undefined
            const links = [23, 22, 21].map(n => ({ href: chapter(n, series), text: `Chapter ${n}` }))
            if (!n) return { title, links }
            return {
                title: series === other ? label(Number(n)) : `${title} Chapter ${n}`,
                links: isLinked || series !== other ? [{ href: `/comics/${series}`, text: title }] : [],
                reader: true
            }
        }
    })
    const own = [`${HOST}:manga:lantern-keeper`, "Lantern Keeper", 21]

    it.each([
        ["says nothing of its number", () => "Blue Orchid"],
        ["names its chapter", (n: number) => `Blue Orchid Chapter ${n}`]
    ])("is recorded, and again after it was removed, when its page links to it and %s", async (_what, label) => {
        const worker = await startWorker(ENTRY, webOf(label))
        await added(worker, chapter(21, "action/lantern-keeper"))
        const id = `${HOST}:manga:blue-orchid`
        for (const n of [21, 22]) {
            await worker.visit(chapter(n))
            expect(titlesOf(await worker.copy())).toEqual([[id, "Blue Orchid", n], own])
            await worker.ask({ type: "library:remove", mangaId: id })
        }
    })

    it.each([
        ["names the second number as its chapter", webOf(() => "Blue Orchid Chapter 1")],
        ["links to no series", webOf(() => "Blue Orchid", false)]
    ])("is not when its page %s", async (_what, web) => {
        const worker = await startWorker(ENTRY, web)
        await added(worker, chapter(21, "action/lantern-keeper"))
        await worker.visit(chapter(21))
        expect(titlesOf(await worker.copy())).toEqual([own])
    })
})
