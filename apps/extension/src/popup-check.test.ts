import { beforeEach, describe, expect, it, vi } from "vitest"
import { press, stubDocument } from "./test-support/mounted-page"

stubDocument()

type Changes = Record<string, { oldValue?: unknown; newValue?: unknown }>
type Listener = (changes: Changes, area: string) => void

let listeners: Set<Listener>
let stored: Record<string, unknown>
let answer: () => Promise<unknown>
const created: string[] = []
const sendMessage = vi.fn()
const ROW = {
    id: "reader:manga:demo",
    sourceId: "reader",
    title: "Demo Title",
    sourceUrl: "https://reader.example/manga/demo",
    status: "ongoing",
    addedAt: 1,
    updatedAt: 1
}
let rows: unknown[]

vi.stubGlobal("browser", {
    runtime: {
        sendMessage,
        getManifest: () => ({ version: "0.0.0", host_permissions: [] }),
        getURL: (path: string) => `chrome-extension://storyhoard/${path.replace(/^\//, "")}`,
        getPlatformInfo: async () => ({ os: "win" })
    },
    permissions: { getAll: async () => ({ origins: [] }), contains: async () => false },
    storage: {
        local: { get: async () => ({ ...stored }), set: async () => undefined },
        onChanged: {
            addListener: (listener: Listener) => listeners.add(listener),
            removeListener: (listener: Listener) => listeners.delete(listener)
        }
    },
    tabs: { query: async () => [], create: async ({ url }: { url: string }) => void created.push(url) },
    action: { getBadgeText: async () => "" }
})

async function openPopup() {
    const { flushSync, mount } = await import("svelte")
    const { default: Popup } = await import("../entrypoints/popup/App.svelte")
    const target = document.createElement("div")
    document.body.append(target)
    mount(Popup, { target })
    const settle = async () => {
        for (let i = 0; i < 10; i++) await new Promise(resolve => setTimeout(resolve, 0))
        flushSync()
    }
    await settle()
    const button = () => target.querySelector<HTMLButtonElement>(".check button.icon")
    return {
        target,
        button,
        result: () => target.querySelector(".check [role=status]")?.textContent?.trim(),
        click: async () => {
            press(button()!)
            await settle()
        },
        write: async (values: Record<string, unknown>, area = "local") => {
            const changes = Object.fromEntries(Object.entries(values).map(([key, newValue]) => [key, { newValue }]))
            for (const listener of listeners) listener(changes, area)
            await settle()
        }
    }
}

const running = (done: number, total: number) => ({ running: true, done, total, startedAt: Date.now(), at: Date.now() })
const ended = (total: number, checked?: number, counts: { onVisit?: number; cut?: number } = {}) => ({
    running: false,
    done: total,
    total,
    startedAt: Date.now(),
    ...(checked === undefined ? {} : { checked, onVisit: 0, cut: 0, ...counts })
})
const count = (type: string) => sendMessage.mock.calls.filter(([request]) => request.type === type).length

beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    document.body.innerHTML = ""
    listeners = new Set()
    stored = {}
    created.length = 0
    rows = [ROW]
    answer = async () => ({ ok: true, data: { started: true } })
    sendMessage.mockImplementation(async (request: { type: string }) => {
        if (request.type === "updates:check") return await answer()
        if (request.type === "library:overview") return { ok: true, data: { rows, unreadCount: 0, sourceIds: [] } }
        if (request.type === "page:current") return { ok: true, data: { supported: false } }
        if (request.type === "source:detect") return { ok: true, data: { status: "none" } }
        return { ok: true, data: {} }
    })
})

describe("a title opened from the popup", { timeout: 30_000 }, () => {
    const READ = "https://reader.example/chapter/demo/chapter-18.2"
    const NEXT = "https://reader.example/chapter/demo/chapter-19"
    it.each([
        [
            "the chapter the background found",
            { ...ROW, lastReadChapterUrl: READ },
            { ok: true, data: { url: NEXT } },
            NEXT
        ],
        ["the read chapter when it found none", { ...ROW, lastReadChapterUrl: READ }, { ok: false }, READ],
        ["the series when nothing else is known", ROW, { ok: false }, ROW.sourceUrl]
    ])("goes to %s", async (_, row, found, url) => {
        rows = [row]
        const others = sendMessage.getMockImplementation()!
        sendMessage.mockImplementation(async (request: { type: string }) =>
            request.type === "chapter:resume" ? found : others(request)
        )
        const popup = await openPopup()
        press(popup.target.querySelector<HTMLButtonElement>(".titles button.row")!)
        await vi.waitFor(() => expect(created).toEqual([url]))
    })
})

describe("the popup's check for new chapters", { timeout: 30_000 }, () => {
    it("checks every title, shows how far it is, then what it found with the list read again", async () => {
        const popup = await openPopup()
        await popup.click()
        expect(sendMessage).toHaveBeenCalledWith({ type: "updates:check" })
        expect(popup.button()!.getAttribute("aria-disabled")).toBe("true")
        expect(popup.button()!.textContent).toBe("Checking…")

        await popup.write({ updateProgress: running(3, 12) })
        expect(popup.button()!.textContent).toBe("Checking 3 of 12…")

        const read = count("library:overview")
        await popup.write({ updateProgress: ended(12, 12), updateStatus: { updated: 2 } })
        expect(popup.result()).toBe("New chapters in 2 titles.")
        expect(count("library:overview")).toBe(read + 1)
        expect(popup.button()!.getAttribute("aria-disabled")).toBe("false")
        expect(popup.target.textContent).not.toContain("See details")
    })

    it.each([
        [ended(4, 4), { updated: 1 }, "New chapters in 1 title."],
        [ended(4, 4), { updated: 0 }, "No new chapters."],
        [ended(0, 0), { updated: 0 }, "None of your titles can be checked for new chapters."],
        [ended(4, 0), { updated: 0 }, "None of your titles could be checked."],
        [ended(5, 2, { onVisit: 3 }), { updated: 0 }, "No new chapters. 3 titles update when you open their site."],
        [ended(1, 0, { onVisit: 1 }), { updated: 0 }, "1 title updates when you open its site."],
        [
            ended(5, 3, { onVisit: 1 }),
            { updated: 1 },
            "New chapters in 1 title. Some titles could not be checked. 1 title updates when you open its site."
        ],
        [ended(1, 1, { cut: 1 }), { updated: 0 }, "The chapter list of 1 title was empty or too short."],
        [
            ended(5, 5, { cut: 2 }),
            { updated: 0 },
            "No new chapters in 3 titles. The chapter list of 2 titles was empty or too short."
        ],
        // What the status keeps of a check before this one.
        [
            ended(8, 7),
            { updated: 0, emptyLists: { a: 2 }, shortLists: { b: 1 }, trackingOnly: { c: 1 } },
            "No new chapters. Some titles could not be checked."
        ],
        [ended(4), undefined, "The check stopped before it was done. Press the button to try again."]
    ])("says what came of it: %j %j", async (progress, updateStatus, text) => {
        const popup = await openPopup()
        await popup.click()
        await popup.write({ updateProgress: progress, ...(updateStatus ? { updateStatus } : {}) })
        expect(popup.result()).toBe(text)
    })

    it("offers no details when the rest of the titles only update on a visit", async () => {
        const popup = await openPopup()
        await popup.click()
        await popup.write({ updateProgress: ended(4, 3, { onVisit: 1 }), updateStatus: { updated: 0 } })
        expect(popup.target.textContent).not.toContain("See details")
    })

    it("says when some titles could not be checked, and leads to where they are named", async () => {
        const popup = await openPopup()
        await popup.click()
        await popup.write({ updateProgress: ended(4, 3), updateStatus: { updated: 0 } })
        expect(popup.result()).toBe("No new chapters. Some titles could not be checked.")
        press([...popup.target.querySelectorAll("button")].find(b => b.textContent === "See details")!)
        expect(created).toEqual(["chrome-extension://storyhoard/app.html?section=fix"])
    })

    it("shows a check that runs already, and leaves its counts to the page that started it", async () => {
        stored = { updateProgress: running(5, 9) }
        const popup = await openPopup()
        expect(popup.button()!.textContent).toBe("Checking 5 of 9…")
        expect(popup.button()!.getAttribute("aria-disabled")).toBe("true")
        const read = count("library:overview")
        await popup.write({ updateProgress: ended(9, 9), updateStatus: { updated: 7 } })
        expect(popup.result()).toBe("")
        expect(count("library:overview")).toBe(read + 1)
    })

    it("can be pressed when the last check died without saying so", async () => {
        stored = { updateProgress: { ...running(5, 9), startedAt: 1, at: 1 } }
        expect((await openPopup()).button()!.getAttribute("aria-disabled")).toBe("false")
    })

    it("does not wait for a check that another page is just ending", async () => {
        answer = async () => ({ ok: true, data: { started: false, alreadyRunning: true } })
        const popup = await openPopup()
        await popup.click()
        expect(popup.button()!.getAttribute("aria-disabled")).toBe("false")
        expect(popup.result()).toBe("Another check is running.")
    })

    it("takes away an old result when a check starts elsewhere", async () => {
        const popup = await openPopup()
        await popup.click()
        await popup.write({ updateProgress: ended(4, 3), updateStatus: { updated: 0 } })
        await popup.write({ updateProgress: running(1, 4) })
        await popup.write({ updateProgress: ended(4, 4), updateStatus: { updated: 2 } })
        expect(popup.result()).toBe("")
        expect(popup.target.textContent).not.toContain("See details")
    })

    it("does not take the end of a check that died before for its own", async () => {
        const dead = { ...running(5, 9), startedAt: 1, at: 1 }
        stored = { updateProgress: dead }
        const popup = await openPopup()
        await popup.click()
        await popup.write({ updateProgress: { ...dead, running: false } })
        expect(popup.button()!.textContent).toBe("Checking…")
        await popup.write({ updateProgress: running(1, 9) })
        await popup.write({ updateProgress: ended(9, 9), updateStatus: { updated: 3 } })
        expect(popup.result()).toBe("New chapters in 3 titles.")
    })

    it("sends one check however often it is pressed", async () => {
        const popup = await openPopup()
        await popup.click()
        await popup.click()
        expect(count("updates:check")).toBe(1)
    })

    it("wakes a background that went silent, and lets go of a check that is dead", async () => {
        const every = vi.spyOn(globalThis, "setInterval")
        stored = { updateProgress: running(5, 9) }
        const popup = await openPopup()
        const probe = every.mock.calls.find(([, wait]) => wait === 30_000)![0] as () => Promise<void>
        stored = { updateProgress: { ...running(5, 9), startedAt: 1, at: 1 } }
        const pings = count("health:ping")
        await probe()
        await popup.write({}, "local")
        expect(count("health:ping")).toBe(pings + 1)
        expect(popup.button()!.getAttribute("aria-disabled")).toBe("false")
        every.mockRestore()
    })

    it("says so when the check could not be started", async () => {
        answer = async () => ({ ok: false, error: "no" })
        const popup = await openPopup()
        await popup.click()
        expect(popup.result()).toBe("The check could not be started. Try again.")
        expect(popup.button()!.getAttribute("aria-disabled")).toBe("false")
    })

    it("ignores what other storage areas change", async () => {
        const popup = await openPopup()
        await popup.click()
        await popup.write({ updateProgress: ended(4, 4), updateStatus: { updated: 1 } }, "sync")
        expect(popup.result()).toBe("")
    })

    it("is not there for an empty library", async () => {
        rows = []
        expect((await openPopup()).button()).toBeNull()
    })
})
