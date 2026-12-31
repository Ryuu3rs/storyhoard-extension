import "fake-indexeddb/auto"
import { parseProfile } from "@amr/source-engine"
import { ADDRESS_DECIMAL } from "@amr/source-sdk"
import { sourceRegistry } from "@amr/sources"
import { parseHTML } from "linkedom"
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"
import type { HandlerContext } from "../../background/handler-types"
import { injectChapterPrompt } from "./inject-chapter-prompt"

vi.mock("../updates/notifications", () => ({ notifyNewChapters: vi.fn() }))
vi.mock("../../settings", async importOriginal => ({
    ...(await importOriginal<typeof import("../../settings")>()),
    getSettings: async () => ({ language: "en", autoAdd: true, markReadOnVisit: true })
}))
vi.mock("../sources/site-approvals", () => ({
    onSiteApprovalsChanged: () => () => {},
    holdsChosenAccess: async () => true
}))
const sendMessage = vi.fn()
vi.stubGlobal("browser", {
    action: { setBadgeBackgroundColor: vi.fn(async () => {}), setBadgeText: vi.fn(async () => {}) },
    runtime: { id: "x", getURL: (path: string) => `chrome-extension://x${path}`, sendMessage },
    storage: { local: { get: async () => ({}), set: async () => {}, remove: async () => {} } }
})

const { db } = await import("../../core/db/database")
const { readerHandlers } = await import("./handlers")
const { registerProfile } = await import("../sources/arch-sources")
const { backgroundWorkSettled } = await import("./capture")

const ORIGIN = "https://reader.example"
const at = (ending: string) => `/manga/demo-title/chapter-${ending}`
const PICTURE = `<img src="/cover.jpg">`
const link = (path: string, words: string) => `<a href="${path}">${words}</a>`

type Item = { url: string; text: string }
type Message = { type: string; items?: Item[] }
type Answer = (message: unknown, context: HandlerContext) => Promise<unknown>

let restore = () => {}
let sent: Item[][] = []
let panel: ShadowRoot | undefined
const answering = new Set<Promise<unknown>>()

// The real panel on a page of a site that is not added, with the real background behind its messages.
function openPage(
    path: string,
    list: string,
    title = "Demo Title Chapter 12",
    mode: "detected" | "followed" = "detected"
) {
    const { document, HTMLAnchorElement, HTMLOptionElement, Event } = parseHTML(
        `<!doctype html><html><head><title>${title}</title></head><body><div class="reading-content"></div>
        <div class="chapter-list">${list}</div></body></html>`
    )
    let proto = Object.getPrototypeOf(document.createElement("div"))
    while (!Object.hasOwn(proto, "attachShadow")) proto = Object.getPrototypeOf(proto)
    const { getBoundingClientRect, attachShadow } = proto
    proto.attachShadow = function (init: ShadowRootInit) {
        return (panel = attachShadow.call(this, init))
    }
    proto.getBoundingClientRect = () => ({ x: 0, y: 0, width: 80, height: 30, top: 0, left: 0 })
    restore = () => void Object.assign(proto, { getBoundingClientRect, attachShadow })
    Object.assign(document, { elementFromPoint: () => null })
    const { setTimeout, clearTimeout, setInterval, clearInterval } = globalThis
    const location = { href: ORIGIN + path, origin: ORIGIN }
    const listeners = { addEventListener: () => {}, removeEventListener: () => {} }
    vi.stubGlobal("window", {
        ...{ setTimeout, clearTimeout, setInterval, clearInterval, ...listeners, location },
        ...{ innerHeight: 800, innerWidth: 1200, scrollY: 0, open: () => null }
    })
    vi.stubGlobal("document", document)
    vi.stubGlobal("location", location)
    vi.stubGlobal("navigator", { userActivation: { isActive: false } })
    vi.stubGlobal("HTMLAnchorElement", HTMLAnchorElement)
    vi.stubGlobal("HTMLOptionElement", HTMLOptionElement)
    vi.stubGlobal("Event", Event)
    vi.stubGlobal("getComputedStyle", () => ({ backgroundColor: "rgb(20, 20, 20)", opacity: "1", position: "static" }))
    vi.stubGlobal("requestAnimationFrame", (draw: () => void) => setTimeout(draw, 0))
    const context = { sender: { tab: { url: location.href }, url: location.href } } as unknown as HandlerContext
    sendMessage.mockImplementation(async (message: Message) => {
        if (message.items) sent.push(structuredClone(message.items))
        const answer = readerHandlers[message.type as keyof typeof readerHandlers] as Answer | undefined
        if (!answer) return { ok: false }
        const work = answer(message, context)
        answering.add(work)
        return { ok: true, data: await work.finally(() => answering.delete(work)) }
    })
    const support = { sourceName: "", sourceUrl: null, amrUrl: "", amrLabel: "", addressDecimal: ADDRESS_DECIMAL }
    injectChapterPrompt(location.href, [], support, {}, mode)
    return document
}

const stored = async () =>
    (await db.chapters.toArray())
        .sort((a, b) => a.sortKey - b.sortKey)
        .map(({ sortKey, title }) => [sortKey, title] as const)

const answersDone = async () => {
    while (answering.size > 0) await Promise.allSettled([...answering])
    await backgroundWorkSettled()
}

// The panel looks at its page again after 1, 2 and 4 seconds. Its clock is moved on here instead of sat out, and stands
// still while the background works on an answer, so the limit is one of the panel's own time and not of the computer's.
const PANEL_LIMIT_MS = 4000
async function eventually(check: () => unknown) {
    for (let waited = 0; ; waited += 50) {
        try {
            return await check()
        } catch (error) {
            if (waited >= PANEL_LIMIT_MS) throw error
        }
        await vi.advanceTimersByTimeAsync(50)
        await new Promise<void>(resolve => setImmediate(resolve))
        await answersDone()
    }
}
const listed = (rows: unknown[][]) => eventually(async () => expect(await stored()).toEqual(rows))

beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] })
    await Promise.all(db.tables.map(table => table.clear()))
    sent = []
})
// What the panel asked last can still be written when its test is over, and would be a row too many in the next one.
afterEach(async () => {
    sendMessage.mockImplementation(async () => ({ ok: false }))
    await answersDone()
    restore()
    vi.useRealTimers()
})

const NAMES = {
    "12-the-calm": "Chapter 12 - The Calm",
    "13-1-the-gate": "Chapter 13.1 - The Gate",
    "14-the-sea": "Chapter 14 - The Sea"
}
const RIGHT = [
    [12, "Chapter 12 - The Calm"],
    [13.1, "Chapter 13.1 - The Gate"],
    [14, "Chapter 14 - The Sea"]
]
const rowsOf = () =>
    Object.entries(NAMES)
        .map(([ending, name]) => link(at(ending), name))
        .join("")
const HERE = at("12-the-calm")
const PART = at("13-1-the-gate")

describe("a chapter the page links to more than once, on a site that is not added", () => {
    it.each([
        PICTURE,
        "Latest",
        "Read",
        "Chapter 13",
        "Continue: Chapter 14",
        "First chapter 1",
        "3.1 hours ago",
        "Chapter 13 (2.5 MB)",
        "2026.12.24"
    ])("is known by its name when a link that says '%s' comes first", async words => {
        openPage(HERE, link(PART, words) + rowsOf())
        await listed(RIGHT)
    })

    it.each(["Ch.13.1", "Chapter 013,1 - The Gate", "第13.1話", "第１３．１話", "The Gate (13.1)"])(
        "is known by the name '%s' behind a picture",
        async name => {
            openPage(HERE, link(HERE, NAMES["12-the-calm"]) + link(PART, PICTURE) + link(PART, name))
            await listed([RIGHT[0]!, [13.1, name]])
        }
    )

    it.each([
        ["a slash at its end", `${PART}/`],
        ["a query", `${PART}?ref=latest`],
        ["an anchor", `${PART}#comments`]
    ])("is one chapter when 'Latest' links to it with %s", async (_, latest) => {
        openPage(HERE, link(latest, "Latest") + rowsOf())
        await eventually(async () => expect((await stored()).map(([number]) => number)).toEqual([12, 13.1, 14]))
    })

    it.each(["/1", "/1.html", "/viewer", "?back=/manga/demo-title", "/#comments"])(
        "is known by its name behind a picture where addresses end in %s",
        async end => {
            const [here, half] = [HERE + end, PART + end]
            openPage(here, link(here, NAMES["12-the-calm"]) + link(half, PICTURE) + link(half, "Chapter 13.1"))
            await listed([RIGHT[0]!, [13.1, "Chapter 13.1"]])
        }
    )
    it.each([
        ["12-2026-12-24", "Chapter 12", "2026.12.24"],
        ["12-2026-12-24", "Chapter 12", "12.24"],
        ["12-2026-12-24", "Chapter 12", "Read chapter 12 now"],
        ["14-2-years-later", "Chapter 14 - 2 Years Later", "14.2 MB"],
        ["14-2-years-later", "Chapter 14 - 2 Years Later", "14.2K views"],
        ["14-2-years-later", "Chapter 14 - 2 Years Later", "14.2.2026"]
    ])("chapter-%s keeps the name '%s' and its number when '%s' links to it too", async (ending, name, other) => {
        openPage(at(ending), link(at(ending), name) + link(at(ending), other))
        await listed([[parseInt(ending), name]])
    })

    it("gets no number from a date when its address holds only an id", async () => {
        const [here, next] = ["/title/demo.abc/chapter/9475194", "/title/demo.abc/chapter/9475195"]
        openPage(here, link(next, "The Gate") + link(next, "3 days ago") + link(here, "Chapter 12"))
        await listed([[12, "Chapter 12"]])
    })

    it("is listed right when a script fills the names in after the list was sent", async () => {
        const endings = Object.keys(NAMES)
        const document = openPage(HERE, endings.map(ending => link(at(ending), PICTURE)).join(""))
        await eventually(async () => expect(await stored()).toHaveLength(3))
        const links = document.querySelectorAll(".chapter-list a")
        Object.values(NAMES).forEach((name, i) => (links[i]!.textContent = name))
        await listed(RIGHT)
    })
})

describe("a series with a number like 2.5 in its name, on a site that is not added", () => {
    const NAME = "2.5 Dimensional Demo"
    const SLUG = "2-5-dimensional-demo"
    const NUMBERS = [12, 13, 14]
    const card = (path: string, n: number, first = `Chapter ${n} - Night`) => link(path, first) + link(path, NAME)
    const right = (numbers: number[]) => numbers.map(n => [n, `Chapter ${n} - Night`])

    it.each([
        ["an id", (n: number) => `/title/${SLUG}/chapter/${9475180 + n}`],
        ["an id and a slash", (n: number) => `/title/${SLUG}/chapter/${9475180 + n}/`],
        ["its number", (n: number) => `/manga/${SLUG}/chapter-${n}`],
        ["its number behind the series", (n: number) => `/${SLUG}-chapter-${n}`],
        ["its number and a page", (n: number) => `/manga/${SLUG}/chapter-${n}/1`]
    ])("keeps every chapter and its title where the address has %s, and finds a new one", async (_, path) => {
        for (const numbers of [NUMBERS, [...NUMBERS, 15]]) {
            openPage(path(12), numbers.map(n => card(path(n), n)).join(""), `${NAME} Chapter 12`)
            await listed(right(numbers))
            restore()
        }
    })

    it("has its half chapters", async () => {
        const [here, half, next] = ["12-night", "13-1-the-gate", "14-night"].map(end => `/manga/${SLUG}/chapter-${end}`)
        const cards = [card(here!, 12), card(half!, 13, PICTURE), link(half!, "Chapter 13.1"), card(next!, 14)]
        openPage(here!, cards.join(""), `${NAME} Chapter 12`)
        await listed([right([12])[0]!, [13.1, "Chapter 13.1"], right([14])[0]!])
    })
})
describe("a site that groups its chapters by volume, out of order", () => {
    const SOURCE = "volumes.example"
    const TITLE = `${SOURCE}:manga:demo-title`
    const inVolume = (volume: number, n: number) => `/manga/demo-title/volume-${volume}/chapter-${n}/`
    const VOLUMES: [number, number[]][] = [
        [3, [18, 17, 16, 15, 13, 14]],
        [2, [8, 9, 10, 7, 12, 11]]
    ]
    const HERE = inVolume(2, 11)
    const name = (n: number) => `Chapter ${n} - Night ${n}`
    // The value of an option is only the chapter's own part of its address.
    const menus = (withAddress = true, volumes = VOLUMES) =>
        volumes
            .map(([volume, numbers]) => {
                const options = numbers.map(n => {
                    const address = withAddress ? ` data-redirect="${ORIGIN}${inVolume(volume, n)}"` : ""
                    const picked = inVolume(volume, n) === HERE ? " selected" : ""
                    return `<option class="short" value="chapter-${n}"${address}${picked}>${name(n)}</option>`
                })
                return `<select class="selectpicker single-chapter-select">${options.join("")}</select>`
            })
            .join("")
    const allListed = (from = 7, to = 18): [number, string][] =>
        Array.from({ length: to - from + 1 }, (_, i) => [from + i, name(from + i)])

    function follow() {
        const parsed = parseProfile({
            profileFormat: 2,
            id: SOURCE,
            name: "Volumes",
            engine: "generic",
            numberingKind: "chapter",
            origin: ORIGIN,
            domains: ["reader.example"],
            languages: ["en"],
            capabilities: ["manga", "chapters"],
            requestRateLimit: { requests: 3, intervalMs: 1000 },
            origins: [`${ORIGIN}/*`],
            match: {
                manga: "^/(?:manga)/([^/]+)/?$",
                chapter:
                    "^/(?:manga)/([^/]+)/(?:vol(?:ume)?[-_][^/]+/)?chapter(?=[^/])(?:-(\\d+(?:[.-]\\d+)?))?[^/]*(?:/|$)"
            },
            series: { urlTemplate: "/manga/{slug}/", titlePattern: "<title>(?<title>[^<]+)</title>" }
        })
        if (!parsed.ok) throw new Error(parsed.error)
        expect(registerProfile(parsed.profile)).toBe(true)
        onTestFinished(() => void sourceRegistry.unregister(SOURCE))
    }
    const row = { id: `${SOURCE}:chapter:demo-title:11`, mangaId: TITLE, sourceId: SOURCE, language: "en" }
    async function readTo11(chapter = { title: "Ch.11", url: ORIGIN + HERE }) {
        follow()
        await db.manga.put({
            ...{ id: TITLE, title: "Demo Title", normalizedTitle: "demo title", authors: [], status: "ongoing" },
            ...{ addedAt: 1, updatedAt: 1, sourceId: SOURCE, sourceMangaId: "demo-title" },
            ...{ sourceUrl: ORIGIN + HERE, mangaUrl: `${ORIGIN}/manga/demo-title/` },
            ...{
                latestChapterId: row.id,
                latestChapterNumber: 11,
                lastReadChapterId: row.id,
                lastReadChapterNumber: 11
            }
        } as never)
        await db.chapters.put({ ...row, ...chapter, sortKey: 11 })
        await db.progress.put({ chapterId: row.id, mangaId: TITLE, completed: true, updatedAt: 1 } as never)
    }
    const panelOf = () =>
        [...panel!.querySelector<HTMLSelectElement>(".chapsel")!.options].map(option => ({
            text: option.textContent,
            isOpen: option.selected,
            url: option.value
        }))

    it.each([
        ["added", "followed"],
        ["not added", "detected"]
    ] as const)("lists every chapter under its own number and name, on a site that is %s", async (_, mode) => {
        if (mode === "followed") await readTo11()
        openPage(HERE, menus(), "Demo Title - Volume 2 - Chapter 11", mode)
        await listed(allListed())
        const rows = await db.chapters.orderBy("sortKey").toArray()
        expect(rows.map(({ url }) => url)).toEqual(allListed().map(([n]) => ORIGIN + inVolume(n > 12 ? 3 : 2, n)))
        await eventually(() => expect(panelOf().map(({ text }) => text)).toEqual(allListed().map(([, t]) => t)))
        expect(panelOf().filter(({ isOpen }) => isOpen)).toEqual([{ text: name(11), isOpen: true, url: ORIGIN + HERE }])
    })

    it("reads a menu that has no addresses in the folder of the open chapter", async () => {
        await readTo11()
        openPage(HERE, menus(false, VOLUMES.slice(1)), "Demo Title", "followed")
        await listed(allListed(7, 12))
        expect((await db.chapters.get(row.id))?.url).toBe(ORIGIN + HERE)
    })

    it("steps in the order of the numbers, across volumes", async () => {
        await readTo11()
        openPage(HERE, menus(), "Demo Title", "followed")
        await listed(allListed())
        const steps = async (volume: number, n: number) => {
            const url = ORIGIN + inVolume(volume, n)
            const context = { sender: { tab: { url }, url } } as unknown as HandlerContext
            const { prevUrl, nextUrl } = (await readerHandlers["chapter:siblings"]!(
                { type: "chapter:siblings", url } as never,
                context
            )) as Record<string, string | null>
            return [prevUrl, nextUrl]
        }
        expect(await steps(2, 11)).toEqual([ORIGIN + inVolume(2, 10), ORIGIN + inVolume(2, 12)])
        expect(await steps(2, 12)).toEqual([ORIGIN + inVolume(2, 11), ORIGIN + inVolume(3, 13)])
        expect(await steps(3, 13)).toEqual([ORIGIN + inVolume(2, 12), ORIGIN + inVolume(3, 14)])
        expect(await steps(2, 7)).toEqual([null, ORIGIN + inVolume(2, 8)])
    })

    it("puts the name and address right of a chapter an earlier version took for the first of the menu", async () => {
        await readTo11({ title: name(8), url: `${ORIGIN}${HERE}chapter-8` })
        openPage(HERE, menus(), "Demo Title", "followed")
        await listed(allListed())
        expect(await db.chapters.get(row.id)).toMatchObject({ title: name(11), url: ORIGIN + HERE })
        expect((await db.progress.toArray()).map(({ chapterId }) => chapterId)).toEqual([row.id])
        expect(await db.manga.get(TITLE)).toMatchObject({ lastReadChapterNumber: 11, latestChapterNumber: 18 })
    })

    it.each([
        ["its address", HERE],
        ["the address it is stored under", inVolume(2, 11).slice(0, -1)]
    ])("tells the panel which chapter of the list is open by %s", async (_, address) => {
        await readTo11()
        await db.chapters.bulkPut([
            { ...row, title: name(11), url: ORIGIN + address, sortKey: 11 },
            {
                ...row,
                id: `${SOURCE}:chapter:demo-title:12`,
                title: name(12),
                url: ORIGIN + inVolume(2, 12),
                sortKey: 12
            }
        ])
        const url = ORIGIN + HERE
        const context = { sender: { tab: { url }, url } } as unknown as HandlerContext
        const list = (await readerHandlers["work:chapter-list"]!(
            { type: "work:chapter-list", url } as never,
            context
        )) as {
            sortKey: number
            isOpen?: boolean
        }[]
        expect(list.filter(({ isOpen }) => isOpen).map(({ sortKey }) => sortKey)).toEqual([11])
        expect(list).toHaveLength(2)
    })

    it("does not call the first chapter of a list the open one when the list lacks that", async () => {
        openPage(HERE, "", "Demo Title", "followed")
        const url = ORIGIN + inVolume(2, 8)
        const answer = sendMessage.getMockImplementation()!
        sendMessage.mockImplementation(async (message: Message) =>
            message.type === "work:chapter-list"
                ? { ok: true, data: [{ url, title: name(8), sortKey: 8 }] }
                : answer(message)
        )
        await eventually(() => expect(panelOf()).toHaveLength(2))
        expect(panelOf()).toEqual([
            { text: "This chapter", isOpen: true, url: ORIGIN + HERE },
            { text: name(8), isOpen: false, url }
        ])
    })

    it("does not step back to an earlier chapter that the site links as the next one", async () => {
        const next = (n: number) => `<a class="next_page" href="${ORIGIN}${inVolume(2, n)}">Next</a>`
        const nextIsOff = () =>
            [...panel!.querySelectorAll<HTMLButtonElement>("button.ico")].find(button =>
                button.innerHTML.includes("9 18 15 12 9 6")
            )!.disabled
        await readTo11()
        openPage(HERE, next(12), "Demo Title", "followed")
        expect(nextIsOff()).toBe(false)
        restore()
        openPage(inVolume(2, 12), next(7), "Demo Title", "followed")
        expect(nextIsOff()).toBe(true)
    })
})

describe("a very long list", () => {
    const address = (i: number) => at(`${i}-1-the-gate`)
    const send = async (count: number) => {
        const rows = (words: (n: number) => string) =>
            Array.from({ length: count }, (_, i) => link(address(i + 1), words(i + 1))).join("")
        openPage(HERE, `<div>${rows(() => PICTURE)}</div><div class="chapters">${rows(n => `Chapter ${n}.1`)}</div>`)
        await eventually(() => expect(sent.length).toBeGreaterThan(0))
        return sent[0]!
    }

    it("is sent with the names of its half chapters behind all its links", async () => {
        const items = await send(900)
        expect(items).toHaveLength(1800)
        expect(items.slice(900).map(({ text }) => text)).toEqual(items.slice(900).map((_, i) => `Chapter ${i + 1}.1`))
    })

    it("loses no chapter of the first 2,000 to a name", async () => {
        const items = await send(2100)
        expect(items).toHaveLength(2000)
        expect(items.map(({ url }) => url)).toEqual(items.map((_, i) => ORIGIN + address(i + 1)))
    })
})

const stepIsOff = (direction: 1 | -1) =>
    [...panel!.querySelectorAll<HTMLButtonElement>("button.ico")].find(button =>
        button.innerHTML.includes(direction === 1 ? "9 18 15 12 9 6" : "15 18 9 12 15 6")
    )!.disabled
const openWith = (path: string, words: string, to: string) =>
    openPage(path, `<a href="${ORIGIN}${to}">${words}</a>`, "Demo Title", "followed")

describe("the page's own next and previous link", () => {
    it.each([
        ["a volume that counts from 1 again", "/manga/demo/vol-1-chapter-10", "/manga/demo/vol-2-chapter-1"],
        ["the same in folders", "/manga/demo/volume-1/chapter-10/", "/manga/demo/volume-2/chapter-1/"],
        ["a season", "/manga/demo/season-1-episode-12/", "/manga/demo/season-2-episode-1/"],
        ["a season in short", "/manga/demo/s1-ch-40", "/manga/demo/s2-ch-1"],
        ["a side story", "/manga/demo/chapter-50", "/manga/demo/side-story-chapter-1"],
        ["an extra", "/manga/demo/chapter-50", "/manga/demo/extra-ch-1"],
        ["ids", "/chapter/88213", "/chapter/4410"],
        ["short ids", "/chapter/5704", "/chapter/5612"],
        ["ids behind a word", "/manga/demo/chapter-88213", "/manga/demo/chapter-4410"],
        ["the next chapter", "/manga/demo/chapter-11/", "/manga/demo/chapter-12/"],
        ["part 10 after part 9", "/manga/demo/chapter-10-9", "/manga/demo/chapter-10-10"],
        ["part 10 after part 9 with a point", "/manga/demo/chapter-10.9", "/manga/demo/chapter-10.10"],
        ["chapter 10 of a volume after its chapter 9", "/manga/demo/1-9", "/manga/demo/1-10"],
        ["a season in the query", "/manga/demo/chapter-10?season=1", "/manga/demo/chapter-1?season=2"]
    ])("is taken: %s", (_, from, to) => {
        openWith(from, "Next", to)
        expect(stepIsOff(1)).toBe(false)
        restore()
        openWith(to, "Previous", from)
        expect(stepIsOff(-1)).toBe(false)
    })

    it.each([
        ["/manga/demo/volume-2/chapter-12/", "/manga/demo/volume-2/chapter-7/"],
        ["/manga/demo/chapter-12.html", "/manga/demo/chapter-7.html"],
        ["/manga/demo/chapter-12?style=list", "/manga/demo/chapter-7?style=list"],
        ["/manga/demo/vol-2-chapter-12", "/manga/demo/vol-2-chapter-7"]
    ])("is left when only the number differs and goes the other way: %s", (from, to) => {
        openWith(from, "Next", to)
        expect(stepIsOff(1)).toBe(true)
        restore()
        openWith(to, "Previous", from)
        expect(stepIsOff(-1)).toBe(true)
    })

    it("gives way to a stored list that has that chapter as the next one", async () => {
        const [from, to] = ["/manga/demo/chapter-12", "/manga/demo/chapter-7"]
        openWith(from, "Next", to)
        const answer = sendMessage.getMockImplementation()!
        sendMessage.mockImplementation(async (message: Message) =>
            message.type === "chapter:siblings"
                ? { ok: true, data: { prevUrl: null, nextUrl: ORIGIN + to, mangaId: null } }
                : answer(message)
        )
        expect(stepIsOff(1)).toBe(true)
        await eventually(() => expect(stepIsOff(1)).toBe(false))
    })
})

describe("the addresses in a menu of chapters", () => {
    const menu = (value: string, more = "", picked = "") =>
        `<select class="chapter-select">${picked && `<option value="${picked}" selected>Chapter 11</option>`}<option value="${value}" ${more}>Chapter 8</option></select>`
    const firstSent = async (path: string, list: string) => {
        openPage(path, list, "Demo Title", "followed")
        await eventually(() => expect(sent.length).toBeGreaterThan(0))
        return sent[0]!.find(({ text }) => text === "Chapter 8")!.url.replace(ORIGIN, "")
    }

    it.each([
        ["a name", "/manga/demo/chapter-11", menu("chapter-8"), "/manga/demo/chapter-8"],
        [
            "a name with a file ending",
            "/manga/demo/chapter-11.html",
            menu("chapter-8.html"),
            "/manga/demo/chapter-8.html"
        ],
        [
            "one folder up",
            "/manga/demo/chapter-11/",
            menu("../chapter-8/", "", "../chapter-11/"),
            "/manga/demo/chapter-8/"
        ],
        ["one folder up from a page", "/manga/demo/chapter-11/2", menu("../chapter-8/1"), "/manga/demo/chapter-8/1"],
        ["this folder", "/manga/demo/chapter-11", menu("./chapter-8"), "/manga/demo/chapter-8"],
        ["a query", "/read/?c=11", menu("?c=8", "", "?c=11"), "/read/?c=8"],
        ["a file with a query", "/read/?c=11", menu("index.php?c=8"), "/read/index.php?c=8"],
        [
            "a name with a query",
            "/manga/demo/chapter-11",
            menu("chapter-8?style=list"),
            "/manga/demo/chapter-8?style=list"
        ],
        [
            "a whole address",
            "/manga/demo/chapter-11/",
            menu(`${ORIGIN}/manga/demo/chapter-8/`),
            "/manga/demo/chapter-8/"
        ],
        [
            "a path",
            "/manga/demo/chapter-11",
            menu("/manga/demo/chapter-8", 'data-url="/ajax/8"'),
            "/manga/demo/chapter-8"
        ],
        [
            "a name beside data",
            "/manga/demo/chapter-11",
            menu("chapter-8", 'data-url="/ajax/images/8"'),
            "/manga/demo/chapter-8"
        ],
        [
            "a name beside data of that name",
            "/manga/demo/chapter-11",
            menu("chapter-8", 'data-url="/ajax/chapter-8"'),
            "/manga/demo/chapter-8"
        ],
        [
            "a name without the open chapter picked",
            "/manga/demo/chapter-11/",
            menu("chapter-8"),
            "/manga/demo/chapter-11/chapter-8"
        ],
        [
            "a name on a page of the chapter",
            "/manga/demo/chapter-11/p/2/",
            menu("chapter-8", "", "chapter-11"),
            "/manga/demo/chapter-11/p/2/chapter-8"
        ],
        ["a bare number", "/manga/demo/11/", menu("8", "", "11"), "/manga/demo/11/8"],
        ["a language", "/manga/demo/11/en/", menu("fr", "", "en"), "/manga/demo/11/en/fr"],
        [
            "a name beside the address of something else",
            "/manga/demo/chapter-11/",
            menu("chapter-8", 'data-redirect="/manga/demo/comments/"'),
            "/manga/demo/chapter-11/chapter-8"
        ]
    ])("are read as they are: %s", async (_, path, list, address) => {
        expect(await firstSent(path, list)).toBe(address)
    })

    it.each([
        ["the open chapter picked", "/manga/demo/chapter-11/", menu("chapter-8", "", "chapter-11")],
        [
            "the address beside it",
            "/manga/demo/chapter-11/",
            menu("chapter-8", 'data-redirect="/manga/demo/chapter-8/"')
        ]
    ])("stand beside the open chapter when the menu has names, with %s", async (_, path, list) => {
        expect(await firstSent(path, list)).toBe("/manga/demo/chapter-8/")
    })

    it.each([
        ["chapter 11", "/manga/demo/11/", ""],
        ["chapter 1, with its first page picked", "/manga/demo/1/", " selected"]
    ])("make no chapters of a menu of pages, on %s", async (_, path, picked) => {
        const pages = Array.from(
            { length: 20 },
            (_, i) => `<option value="${i + 1}"${i ? "" : picked}>${i + 1}</option>`
        )
        openPage(path, `<select>${pages.join("")}</select>`, "Demo Title")
        await eventually(() => expect(sent.length).toBeGreaterThan(0))
        await answersDone()
        expect(await stored()).toHaveLength(1)
    })
})

describe("the dropdown of the panel", () => {
    const openWithList = (data: unknown[]) => {
        openPage("/manga/demo/chapter-11", "", "Demo Title", "followed")
        const asked: string[] = []
        const answer = sendMessage.getMockImplementation()!
        sendMessage.mockImplementation(async (message: Message) => {
            asked.push(message.type)
            return message.type === "work:chapter-list" ? { ok: true, data } : answer(message)
        })
        return () => asked.filter(type => type === "work:chapter-list").length
    }
    const entry = (n: number, more = {}) => ({
        url: `${ORIGIN}/manga/demo/chapter-${n}`,
        title: `Chapter ${n}`,
        sortKey: n,
        ...more
    })
    const picked = () =>
        [...panel!.querySelector<HTMLSelectElement>(".chapsel")!.options]
            .filter(o => o.selected)
            .map(o => o.textContent)

    it("picks the chapter the background calls the open one when its address is another", async () => {
        openWithList([entry(8), entry(11, { url: `${ORIGIN}/manga/demo/chapter-11-night`, isOpen: true }), entry(12)])
        await eventually(() => expect(picked()).toEqual(["Chapter 11"]))
    })

    it("is asked for again while it has only one other chapter, and no more once it has a list", async () => {
        const short = openWithList([entry(8)])
        await vi.advanceTimersByTimeAsync(1500)
        const before = short()
        await vi.advanceTimersByTimeAsync(20_000)
        expect(short()).toBeGreaterThan(before)
        restore()
        const whole = openWithList([entry(8), entry(9)])
        await vi.advanceTimersByTimeAsync(1500)
        const asked = whole()
        await vi.advanceTimersByTimeAsync(20_000)
        expect(whole()).toBe(asked)
    })
})
