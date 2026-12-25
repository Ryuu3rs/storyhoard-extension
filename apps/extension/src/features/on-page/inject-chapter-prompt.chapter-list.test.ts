import "fake-indexeddb/auto"
import { ADDRESS_DECIMAL } from "@amr/source-sdk"
import { parseHTML } from "linkedom"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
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

const ORIGIN = "https://reader.example"
const at = (ending: string) => `/manga/demo-title/chapter-${ending}`
const PICTURE = `<img src="/cover.jpg">`
const link = (path: string, words: string) => `<a href="${path}">${words}</a>`

type Item = { url: string; text: string }
type Message = { type: string; items?: Item[] }
type Answer = (message: unknown, context: HandlerContext) => Promise<unknown>

let restore = () => {}
let sent: Item[][] = []

// The real panel on a page of a site that is not added, with the real background behind its messages.
function openPage(path: string, list: string, title = "Demo Title Chapter 12") {
    const { document, HTMLAnchorElement, HTMLOptionElement, Event } = parseHTML(
        `<!doctype html><html><head><title>${title}</title></head><body><div class="reading-content"></div>
        <div class="chapter-list">${list}</div></body></html>`
    )
    let proto = Object.getPrototypeOf(document.createElement("div"))
    while (!Object.hasOwn(proto, "attachShadow")) proto = Object.getPrototypeOf(proto)
    const { getBoundingClientRect } = proto
    proto.getBoundingClientRect = () => ({ x: 0, y: 0, width: 80, height: 30, top: 0, left: 0 })
    restore = () => void (proto.getBoundingClientRect = getBoundingClientRect)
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
        return answer ? { ok: true, data: await answer(message, context) } : { ok: false }
    })
    const support = { sourceName: "", sourceUrl: null, amrUrl: "", amrLabel: "", addressDecimal: ADDRESS_DECIMAL }
    injectChapterPrompt(location.href, [], support, {}, "detected")
    return document
}

const stored = async () =>
    (await db.chapters.toArray())
        .sort((a, b) => a.sortKey - b.sortKey)
        .map(({ sortKey, title }) => [sortKey, title] as const)
const listed = (rows: unknown[][]) => vi.waitFor(async () => expect(await stored()).toEqual(rows), { timeout: 4000 })

beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] })
    await Promise.all(db.tables.map(table => table.clear()))
    sent = []
})
afterEach(() => {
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
        await vi.waitFor(async () => expect((await stored()).map(([number]) => number)).toEqual([12, 13.1, 14]), {
            timeout: 4000
        })
    })

    it("keeps its first name when the later one is no better", async () => {
        const dated = at("12-2026-12-24")
        openPage(dated, link(dated, "Chapter 12") + link(dated, "2026.12.24") + link(dated, "Read chapter 12 now"))
        await listed([[12, "Chapter 12"]])
    })

    it("gets no number from a date when its address holds only an id", async () => {
        const [here, next] = ["/title/demo.abc/chapter/9475194", "/title/demo.abc/chapter/9475195"]
        openPage(here, link(next, "The Gate") + link(next, "3 days ago") + link(here, "Chapter 12"))
        await listed([[12, "Chapter 12"]])
    })

    it("is listed right when a script fills the names in after the list was sent", async () => {
        const endings = Object.keys(NAMES)
        const document = openPage(HERE, endings.map(ending => link(at(ending), PICTURE)).join(""))
        await vi.waitFor(async () => expect(await stored()).toHaveLength(3), { timeout: 4000 })
        const links = document.querySelectorAll(".chapter-list a")
        Object.values(NAMES).forEach((name, i) => (links[i]!.textContent = name))
        await listed(RIGHT)
    })
})

describe("a very long list", () => {
    it("is sent with one name for each of the first 2,000 chapters", async () => {
        const address = (i: number) => at(`${i}-1-the-gate`)
        const list = Array.from({ length: 2100 }, (_, i) => link(address(i + 1), "3 days ago"))
        const names = list.map((_, i) => link(address(i + 1), `Chapter ${i + 1}.1 - The Gate`))
        openPage(HERE, `<div>${list.join("")}</div><div class="chapters">${names.join("")}</div>`)
        await vi.waitFor(() => expect(sent.length).toBeGreaterThan(0), { timeout: 4000 })
        expect(sent[0]).toHaveLength(2000)
        expect(sent[0]!.map(({ text }) => text)).toEqual(names.slice(0, 2000).map(name => name.replace(/<[^>]*>/g, "")))
    })
})
