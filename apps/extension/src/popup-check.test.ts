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
const ended = (total: number, checked?: number) => ({
    running: false,
    done: total,
    total,
    startedAt: Date.now(),
    ...(checked === undefined ? {} : { checked })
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

describe("the popup's check for new chapters", { timeout: 30_000 }, () => {
    it("checks every title, shows how far it is, then what it found with the list read again", async () => {
        const popup = await openPopup()
        await popup.click()
        expect(sendMessage).toHaveBeenCalledWith({ type: "updates:check" })
        expect(popup.button()!.disabled).toBe(true)
        expect(popup.button()!.textContent).toBe("Checking…")

        await popup.write({ updateProgress: running(3, 12) })
        expect(popup.button()!.textContent).toBe("Checking 3 of 12…")

        const read = count("library:overview")
        await popup.write({ updateProgress: ended(12, 12), updateStatus: { updated: 2 } })
        expect(popup.result()).toBe("New chapters in 2 titles.")
        expect(count("library:overview")).toBe(read + 1)
        expect(popup.button()!.disabled).toBe(false)
        expect(popup.target.textContent).not.toContain("See which")
    })

    it.each([
        [ended(4, 4), { updated: 1 }, "New chapters in 1 title."],
        [ended(4, 4), { updated: 0 }, "No new chapters."],
        [ended(0, 0), { updated: 0 }, "None of your titles is on a site that can be checked."],
        [ended(4), undefined, "The check stopped before it was done. Press the button to try again."]
    ])("says what came of it: %j %j", async (progress, updateStatus, text) => {
        const popup = await openPopup()
        await popup.click()
        await popup.write({ updateProgress: progress, ...(updateStatus ? { updateStatus } : {}) })
        expect(popup.result()).toBe(text)
    })

    it("says when some titles could not be checked, and leads to where they are named", async () => {
        const popup = await openPopup()
        await popup.click()
        await popup.write({ updateProgress: ended(4, 3), updateStatus: { updated: 0 } })
        expect(popup.result()).toBe("No new chapters. Some titles could not be checked.")
        press([...popup.target.querySelectorAll("button")].find(b => b.textContent === "See which")!)
        expect(created).toEqual(["chrome-extension://storyhoard/app.html?section=sources"])
    })

    it("shows a check that runs already, and leaves its counts to the page that started it", async () => {
        stored = { updateProgress: running(5, 9) }
        const popup = await openPopup()
        expect(popup.button()!.textContent).toBe("Checking 5 of 9…")
        expect(popup.button()!.disabled).toBe(true)
        const read = count("library:overview")
        await popup.write({ updateProgress: ended(9, 9), updateStatus: { updated: 7 } })
        expect(popup.result()).toBe("")
        expect(count("library:overview")).toBe(read + 1)
    })

    it("can be pressed when the last check died without saying so", async () => {
        stored = { updateProgress: { ...running(5, 9), startedAt: 1, at: 1 } }
        expect((await openPopup()).button()!.disabled).toBe(false)
    })

    it("does not wait for a check that another page is just ending", async () => {
        answer = async () => ({ ok: true, data: { started: false, alreadyRunning: true } })
        const popup = await openPopup()
        await popup.click()
        expect(popup.button()!.disabled).toBe(false)
    })

    it("says so when the check could not be started", async () => {
        answer = async () => ({ ok: false, error: "no" })
        const popup = await openPopup()
        await popup.click()
        expect(popup.result()).toBe("The check could not be started. Try again.")
        expect(popup.button()!.disabled).toBe(false)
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
