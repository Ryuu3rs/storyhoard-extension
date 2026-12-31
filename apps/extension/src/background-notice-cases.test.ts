import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { parseHTML } from "linkedom"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const dom = parseHTML("<!doctype html><html><head></head><body></body></html>")
for (const name of ["window", "document", "navigator", "Node", "Element", "HTMLElement", "Text", "Comment", "Event"])
    vi.stubGlobal(name, (dom as unknown as Record<string, unknown>)[name])
// Svelte reads firstChild and nextSibling through the getters on Node.prototype; linkedom answers them only on
// its subclasses, so the base getters are pointed there.
for (const key of ["firstChild", "nextSibling"]) {
    Object.defineProperty(dom.Node.prototype, key, {
        configurable: true,
        get(this: object) {
            for (let proto = Object.getPrototypeOf(this); proto && proto !== dom.Node.prototype; ) {
                const getter = Object.getOwnPropertyDescriptor(proto, key)?.get
                if (getter) return getter.call(this)
                proto = Object.getPrototypeOf(proto)
            }
            return null
        }
    })
}

const sendMessage = vi.fn()
vi.stubGlobal("browser", {
    runtime: {
        sendMessage,
        getManifest: () => ({ version: "0.0.0", host_permissions: [] }),
        getURL: (path: string) => `chrome-extension://storyhoard/${path.replace(/^\//, "")}`,
        getPlatformInfo: async () => ({ os: "win" })
    },
    permissions: {
        getAll: async () => ({ origins: [] }),
        contains: async () => false,
        request: async () => false,
        remove: async () => false
    },
    // The usage notice is answered already, so it does not read the settings itself. It is only there in a build with
    // the server settings.
    storage: {
        local: { get: async () => ({ usageNoticeDone: true }), set: async () => undefined },
        onChanged: { addListener: () => undefined, removeListener: () => undefined }
    },
    tabs: { query: async () => [], create: async () => undefined },
    action: { getBadgeText: async () => "" }
})

const NO_LISTENER = "Could not establish connection. Receiving end does not exist."
const PORT_CLOSED = "The message port closed before a response was received."
const CHANNEL_CLOSED =
    "A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received"
const DB_DOWN = "UnknownError Internal error opening backing store for indexedDB.open."
const EMPTY_LIBRARY = "Your library is empty."

type Request = { type: string }

// Compiled here once: the first test to open the popup would otherwise spend most of its time limit on it.
await import("../entrypoints/popup/App.svelte")

async function fresh() {
    vi.resetModules()
    const runtime = await import("./runtime")
    const store = await import("./ui/stores/background-status.svelte")
    return { ...runtime, ...store }
}

async function settle() {
    const { flushSync } = await import("svelte")
    for (let i = 0; i < 5; i++) await new Promise(resolve => setTimeout(resolve, 0))
    flushSync()
}

// The real gate around a page whose content is one form field, so a test can see whether the page was rebuilt.
async function mountGate() {
    const { mount, createRawSnippet } = await import("svelte")
    const runtime = await import("./runtime")
    const store = await import("./ui/stores/background-status.svelte")
    const { default: BackgroundGate } = await import("../entrypoints/app/BackgroundGate.svelte")
    const target = document.createElement("div")
    document.body.append(target)
    const children = createRawSnippet(() => ({ render: () => `<div class="page"><input name="draft" /></div>` }))
    mount(BackgroundGate, { target, props: { children } })
    return { target, ...runtime, ...store }
}

beforeEach(() => {
    sendMessage.mockReset()
    document.body.innerHTML = ""
})
afterEach(() => vi.useRealTimers())

describe("a page that already heard from the background and then misses one message", () => {
    it.each([
        ["no listener while the worker restarts", NO_LISTENER],
        ["the message port closed", PORT_CLOSED]
    ])("is up again at the next answer after %s", async (_name, message) => {
        const { sendRuntimeMessage, backgroundStatus } = await fresh()
        sendMessage
            .mockResolvedValueOnce({ ok: true, data: [{ id: "t1" }] })
            .mockRejectedValueOnce(new Error(message))
            .mockResolvedValue({ ok: true, data: [{ id: "t1" }] })

        await expect(sendRuntimeMessage({ type: "library:list" })).resolves.toEqual([{ id: "t1" }])
        await sendRuntimeMessage({ type: "library:list" }).catch(() => undefined)
        expect(backgroundStatus.down).toBe(true)
        await expect(sendRuntimeMessage({ type: "library:list" })).resolves.toEqual([{ id: "t1" }])

        expect(backgroundStatus.down).toBe(false)
    })

    it("is up again when the store asks the background again by itself", async () => {
        vi.useFakeTimers()
        const { sendRuntimeMessage, backgroundStatus } = await fresh()
        sendMessage.mockResolvedValueOnce({ ok: true, data: [] }).mockRejectedValueOnce(new Error(NO_LISTENER))
        await sendRuntimeMessage({ type: "library:list" })
        await sendRuntimeMessage({ type: "library:list" }).catch(() => undefined)
        expect(backgroundStatus.down).toBe(true)

        sendMessage.mockResolvedValue({ ok: true, data: true })
        await vi.advanceTimersByTimeAsync(60_000)

        expect(sendMessage).toHaveBeenCalledWith({ type: "health:ping" })
        expect(backgroundStatus.down).toBe(false)
    })

    it("keeps the page mounted under the notice, so an open form is not wiped", async () => {
        vi.resetModules()
        sendMessage.mockResolvedValueOnce({ ok: true, data: true }).mockRejectedValueOnce(new Error(NO_LISTENER))
        const { target, sendRuntimeMessage } = await mountGate()
        await settle()
        const field = target.querySelector("input[name=draft]")
        expect(field).not.toBeNull()

        await sendRuntimeMessage({ type: "library:list" }).catch(() => undefined)
        await settle()
        expect(target.querySelector("[data-background-down]")).not.toBeNull()
        expect(target.querySelector("input[name=draft]")).toBe(field)

        sendMessage.mockResolvedValue({ ok: true, data: [] })
        await sendRuntimeMessage({ type: "library:list" })
        await settle()
        expect(target.querySelector("[data-background-down]")).toBeNull()
        expect(target.querySelector("input[name=draft]")).toBe(field)
    })

    it("shows what a first message that found no background was sent for, once another is answered", async () => {
        const { sendRuntimeMessage, backgroundStatus } = await fresh()
        sendMessage.mockRejectedValueOnce(new Error(NO_LISTENER)).mockResolvedValue({ ok: true, data: [{ id: "t1" }] })
        const first = sendRuntimeMessage({ type: "library:list" })
        await sendRuntimeMessage({ type: "library:list" })
        await expect(first).resolves.toEqual([{ id: "t1" }])
        expect(backgroundStatus.down).toBe(false)
    })
})

describe("a background that answers but cannot open its database", () => {
    const dbDown = async (request: Request) => {
        if (request.type === "settings:get") return { ok: true, data: {} }
        return { ok: false, error: { code: "REQUEST_FAILED", message: DB_DOWN } }
    }

    it("is down after the startup probe, which reads the database, and says the library could not be opened", async () => {
        const { backgroundStatus, LIBRARY_UNREADABLE_NOTICE } = await fresh()
        sendMessage.mockImplementation(dbDown)

        await backgroundStatus.check(15_000)

        expect(sendMessage).toHaveBeenCalledWith({ type: "health:ping" })
        expect(backgroundStatus.down).toBe(true)
        expect(backgroundStatus.notice).toBe(LIBRARY_UNREADABLE_NOTICE)
        expect(LIBRARY_UNREADABLE_NOTICE).toContain("Your library is safe")
        expect(
            [...LIBRARY_UNREADABLE_NOTICE].some(
                char => char === String.fromCharCode(0x2013) || char === String.fromCharCode(0x2014)
            )
        ).toBe(false)
    })

    it("shows the notice instead of the page behind the gate", async () => {
        vi.resetModules()
        sendMessage.mockImplementation(dbDown)
        const { target, LIBRARY_UNREADABLE_NOTICE } = await mountGate()
        await settle()

        expect(target.querySelector("[data-background-down]")).not.toBeNull()
        expect(target.textContent).toContain(LIBRARY_UNREADABLE_NOTICE)
        expect(target.querySelector("input[name=draft]")).toBeNull()
    })

    it("is up when the database probe answers", async () => {
        const { backgroundStatus } = await fresh()
        sendMessage.mockResolvedValue({ ok: true, data: true })
        await backgroundStatus.check(15_000)
        expect(backgroundStatus.down).toBe(false)
    })
})

describe("a library that could not be opened once and then opens", () => {
    it("is readable again once the library itself was read", async () => {
        const { sendRuntimeMessage, backgroundStatus } = await fresh()
        sendMessage
            .mockResolvedValueOnce({ ok: false, error: { code: "REQUEST_FAILED", message: DB_DOWN } })
            .mockResolvedValue({ ok: true, data: [{ id: "t1" }] })

        await backgroundStatus.check(15_000)
        expect(backgroundStatus.blocking).toBe(true)

        await expect(sendRuntimeMessage({ type: "library:list" })).resolves.toEqual([{ id: "t1" }])
        expect(backgroundStatus.blocking).toBe(false)
        expect(backgroundStatus.down).toBe(false)
    })

    it("asks the background again by itself after a probe found it unreadable", async () => {
        vi.useFakeTimers()
        const { backgroundStatus } = await fresh()
        sendMessage
            .mockResolvedValueOnce({ ok: false, error: { code: "REQUEST_FAILED", message: DB_DOWN } })
            .mockResolvedValue({ ok: true, data: true })

        await backgroundStatus.check(15_000)
        expect(backgroundStatus.blocking).toBe(true)

        await vi.advanceTimersByTimeAsync(5 * 60_000)

        expect(sendMessage.mock.calls.filter(([r]) => (r as Request).type === "health:ping").length).toBe(2)
        expect(backgroundStatus.blocking).toBe(false)
    })

    it("keeps a page that had read the library mounted when a probe after a worker restart finds it unreadable", async () => {
        vi.useFakeTimers()
        const { sendRuntimeMessage, backgroundStatus } = await fresh()
        sendMessage
            .mockResolvedValueOnce({ ok: true, data: [] })
            .mockRejectedValueOnce(new Error(NO_LISTENER))
            .mockResolvedValueOnce({ ok: false, error: { code: "REQUEST_FAILED", message: DB_DOWN } })
            .mockResolvedValue({ ok: true, data: [] })

        await sendRuntimeMessage({ type: "library:list" })
        await sendRuntimeMessage({ type: "library:list" }).catch(() => undefined)
        expect(backgroundStatus.blocking).toBe(false)

        await vi.advanceTimersByTimeAsync(2_000)
        expect(backgroundStatus.down).toBe(true)
        expect(backgroundStatus.blocking).toBe(false)

        await sendRuntimeMessage({ type: "library:list" })
        expect(backgroundStatus.down).toBe(false)
    })
})

describe("a startup probe that waits while the background answers other messages", () => {
    it("is not down, since the background answered meanwhile", async () => {
        vi.useFakeTimers()
        const { sendRuntimeMessage, backgroundStatus } = await fresh()
        sendMessage.mockImplementation(async (request?: Request) => {
            if (request?.type === "health:ping")
                return new Promise(resolve => setTimeout(() => resolve({ ok: true, data: true }), 20_000))
            return { ok: true, data: { rows: [{ id: "t1" }], unreadCount: 0, sourceIds: [] } }
        })

        const checked = backgroundStatus.check(15_000)
        await sendRuntimeMessage({ type: "library:overview" })
        await vi.advanceTimersByTimeAsync(15_000)
        await checked

        expect(backgroundStatus.down).toBe(false)
    })
})

describe("the popup when its library read fails", () => {
    async function openPopup(answer: (request: Request) => Promise<unknown>) {
        vi.resetModules()
        sendMessage.mockImplementation(answer)
        const { mount } = await import("svelte")
        const { default: Popup } = await import("../entrypoints/popup/App.svelte")
        const target = document.createElement("div")
        document.body.append(target)
        mount(Popup, { target })
        await settle()
        return target
    }

    it("says the library could not be read, not that it is empty", async () => {
        const target = await openPopup(async request => {
            if (request.type === "library:overview")
                return { ok: false, error: { code: "REQUEST_FAILED", message: DB_DOWN } }
            if (request.type === "health:ping") return { ok: true, data: true }
            return { ok: true, data: {} }
        })

        expect(target.textContent).not.toContain(EMPTY_LIBRARY)
        expect(target.textContent).toContain("could not read your library")
    })

    it("says the library is empty when the read answers with no titles", async () => {
        const target = await openPopup(async request => {
            if (request.type === "library:overview")
                return { ok: true, data: { rows: [], unreadCount: 0, sourceIds: [] } }
            return { ok: true, data: {} }
        })

        expect(target.textContent).toContain(EMPTY_LIBRARY)
        expect(target.textContent).not.toContain("could not read your library")
    })

    it("reads the failed parts again once the library opens, and nothing while it does not", async () => {
        let opens = false
        const row = { id: "t1", title: "Lantern", sourceId: "reader.example", sourceUrl: "", updatedAt: 1 }
        const calls = (type: string) =>
            sendMessage.mock.calls.filter(([request]) => (request as Request).type === type).length
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
        const { flushSync, mount } = await import("svelte")
        vi.resetModules()
        sendMessage.mockImplementation(async (request: Request) => {
            if (request.type === "settings:get") return { ok: true, data: {} }
            if (!opens) return { ok: false, error: { code: "REQUEST_FAILED", message: DB_DOWN } }
            if (request.type === "library:overview")
                return { ok: true, data: { rows: [row], unreadCount: 0, sourceIds: ["reader.example"] } }
            return { ok: true, data: { supported: false } }
        })
        const { default: Popup } = await import("../entrypoints/popup/App.svelte")
        const target = document.createElement("div")
        document.body.append(target)
        mount(Popup, { target })
        await vi.advanceTimersByTimeAsync(10 * 60_000)
        expect(calls("library:overview")).toBe(1)

        opens = true
        await vi.advanceTimersByTimeAsync(2 * 60_000)
        flushSync()

        expect(target.textContent).toContain("Lantern")
        expect(target.textContent).not.toContain("could not read your library")
        expect(target.querySelector("[data-background-down]")).toBeNull()
        expect(calls("library:overview")).toBe(2)
        expect(calls("page:current")).toBe(2)
        expect(calls("settings:get")).toBe(1)
    })

    it.each([
        ["half a second", 500, false],
        ["forty seconds", 40_000, true]
    ])("shows the titles by itself when the background comes after %s", async (_name, late, noticed) => {
        const row = { id: "t1", title: "Lantern", sourceId: "reader.example", sourceUrl: "", updatedAt: 1 }
        const reload = vi.fn()
        vi.stubGlobal("location", { reload })
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
        const { flushSync, mount } = await import("svelte")
        vi.resetModules()
        let there = false
        sendMessage.mockImplementation(async (request: Request) => {
            if (!there) throw new Error(NO_LISTENER)
            if (request.type === "library:overview")
                return { ok: true, data: { rows: [row], unreadCount: 0, sourceIds: ["reader.example"] } }
            return { ok: true, data: { supported: false } }
        })
        const { default: Popup } = await import("../entrypoints/popup/App.svelte")
        const target = document.createElement("div")
        document.body.append(target)
        mount(Popup, { target })
        await vi.advanceTimersByTimeAsync(late)
        flushSync()
        expect(target.querySelector("[data-background-down]") !== null).toBe(noticed)
        expect(target.textContent).not.toContain(EMPTY_LIBRARY)
        expect(target.textContent).not.toContain("could not read your library")

        there = true
        await vi.advanceTimersByTimeAsync(60_000)
        flushSync()
        expect(target.textContent).toContain("Lantern")
        expect(target.querySelector("[data-background-down]")).toBeNull()
        expect(reload).not.toHaveBeenCalled()
    })

    it("reads the library again without waiting for a slow look at the open page", async () => {
        const row = { id: "t1", title: "Lantern", sourceId: "reader.example", sourceUrl: "", updatedAt: 1 }
        let overviews = 0
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
        const { flushSync, mount } = await import("svelte")
        vi.resetModules()
        sendMessage.mockImplementation(async (request: Request) => {
            if (request.type === "page:current")
                return new Promise(resolve =>
                    setTimeout(() => resolve({ ok: true, data: { supported: false } }), 40_000)
                )
            if (request.type !== "library:overview") return { ok: true, data: {} }
            overviews += 1
            if (overviews === 1) return { ok: false, error: { code: "REQUEST_FAILED", message: DB_DOWN } }
            return { ok: true, data: { rows: [row], unreadCount: 0, sourceIds: ["reader.example"] } }
        })
        const { default: Popup } = await import("../entrypoints/popup/App.svelte")
        const target = document.createElement("div")
        document.body.append(target)
        mount(Popup, { target })
        await vi.advanceTimersByTimeAsync(10_000)
        flushSync()

        expect(target.textContent).toContain("Lantern")
        expect(overviews).toBe(2)
    })
})

describe("the library shelf a page shows", () => {
    it("is never the empty library when the read failed", async () => {
        const { libraryShelf } = await import("./ui/library-shelf")
        expect(libraryShelf({ loaded: false, failed: false, count: 0 })).toBe("loading")
        expect(libraryShelf({ loaded: false, failed: true, count: 0 })).toBe("unread")
        expect(libraryShelf({ loaded: true, failed: true, count: 0 })).toBe("unread")
        expect(libraryShelf({ loaded: true, failed: false, count: 0 })).toBe("empty")
        expect(libraryShelf({ loaded: true, failed: true, count: 3 })).toBe("titles")
    })
})

// App.svelte and its Library section are not mounted under vitest, so these pin the failed-read wiring.
describe("the app when its library read fails", () => {
    const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8")
    const app = read("../entrypoints/app/App.svelte")
    const librarySection = read("../entrypoints/app/sections/LibrarySection.svelte")

    it("marks the library loaded only from a read that answered", () => {
        const start = app.indexOf("async function readPage(")
        const body = app.slice(start, app.indexOf("\n    }\n", start))
        expect(body).not.toContain("libraryStore.loaded = true")
        expect(body).toContain("libraryStore.set(")
        expect(app).toMatch(/async function load\(\): Promise<void> \{\s*await readPage\(\)\s*\}/)
    })

    it("words an empty list by the library shelf, so a failed read never reads as an empty library", () => {
        expect(librarySection).toContain("libraryShelf(")
        expect(librarySection).toContain("LIBRARY_READ_FAILED")
    })

    it("never offers to restore over a library it could not read", () => {
        expect(app).toMatch(
            /const showRestoreBanner = \$derived\([\s\S]*libraryStore\.loaded &&[\s\S]*!libraryStore\.failed/
        )
    })
})

describe("messages that are not a missing background", () => {
    it("an answer whose data Chromium dropped ({ok:true}) is reached", async () => {
        const { sendRuntimeMessage, backgroundStatus } = await fresh()
        sendMessage.mockResolvedValue({ ok: true })
        await expect(sendRuntimeMessage({ type: "settings:update", settings: {} })).resolves.toBeUndefined()
        expect(backgroundStatus.down).toBe(false)
    })

    it("a worker stopped mid-request (channel closed after an async listener) does not raise the notice", async () => {
        const { sendRuntimeMessage, BackgroundUnreachableError, backgroundStatus } = await fresh()
        sendMessage.mockRejectedValue(new Error(CHANNEL_CLOSED))
        const error = await sendRuntimeMessage({ type: "anilist:import" }).catch((e: unknown) => e)
        expect(error).not.toBeInstanceOf(BackgroundUnreachableError)
        expect(backgroundStatus.down).toBe(false)
    })
})
