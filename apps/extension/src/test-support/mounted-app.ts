import "fake-indexeddb/auto"
import Dexie from "dexie"
import type { Component } from "svelte"
import { IDBFactory } from "fake-indexeddb"
import { vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import type { LibraryManga } from "../core/db/database"
import type { HandlerContext } from "../background/handler-types"
import type { RuntimeResponse } from "../runtime"
import type { Section } from "../ui/stores/nav.svelte"
import { press, stubDocument } from "./mounted-page"

// StoryHoard's own page with the background behind it: each request the mounted page sends goes through the request
// check to the real handlers over a fake database, and each stored change is told back to the page. Only the browser,
// the network and the clock are faked. Import it before anything that loads Svelte or the database.

stubDocument()
// linkedom's select has no value setter.
Object.defineProperty(Object.getPrototypeOf(document.createElement("select")), "value", {
    configurable: true,
    get: () => "",
    set: () => undefined
})

type Request = { type: string } & Record<string, unknown>
type Answer = (request: Request, real: () => Promise<RuntimeResponse>) => Promise<unknown>

const PAGE = { url: "chrome-extension://storyhoard/app.html" }
const event = { addListener: () => undefined, removeListener: () => undefined }
const hears = new Set<(message: unknown, sender: unknown) => void>()
const realTurn = globalThis.setImmediate
const STEP_MS = 50
const TURNS = 30

let send: (message: Request) => Promise<unknown> = async () => undefined
export const opened: string[] = []
// Site access: what the extension holds, and what the reader answers when the browser asks for more.
export const access = { held: new Set<string>(), allow: false }
const holds = ({ origins = [] }: { origins?: string[] }) =>
    origins.length > 0 && origins.every(origin => access.held.has(origin))
// The tab the toolbar popup is opened over.
const TAB = { id: 7, url: "https://reader.example/manga/a/chapter-3" }

vi.stubGlobal("browser", {
    runtime: {
        id: "storyhoard",
        sendMessage: (message: Request) => send(message),
        onMessage: {
            addListener: (listener: (message: unknown, sender: unknown) => void) => hears.add(listener),
            removeListener: (listener: (message: unknown, sender: unknown) => void) => hears.delete(listener)
        },
        getManifest: () => ({ version: "0.0.0", host_permissions: [] }),
        getURL: (path: string) => `chrome-extension://storyhoard/${path.replace(/^\//, "")}`,
        getPlatformInfo: async () => ({ os: "win" })
    },
    permissions: {
        getAll: async () => ({ origins: [...access.held] }),
        contains: async (wanted: { origins?: string[] }) => holds(wanted),
        request: async (wanted: { origins?: string[] }) => {
            if (access.allow) for (const origin of wanted.origins ?? []) access.held.add(origin)
            return access.allow
        },
        remove: async () => false,
        onAdded: event,
        onRemoved: event
    },
    alarms: { create: async () => undefined, clear: async () => true, get: async () => undefined },
    storage: fakeBrowser.storage,
    tabs: {
        query: async (wanted: { active?: boolean }) => (wanted.active ? [TAB] : []),
        create: async ({ url }: { url: string }) => void opened.push(url)
    },
    action: { getBadgeText: async () => "" }
})
vi.stubGlobal("HTMLMediaElement", class {})
HTMLElement.prototype.scrollIntoView = () => undefined
vi.stubGlobal("__BUILD_ID__", "test")
vi.stubGlobal("confirm", () => true)
vi.stubGlobal("requestIdleCallback", () => 0)
vi.stubGlobal("requestAnimationFrame", (run: () => void) => setTimeout(run, 16))
vi.stubGlobal("cancelAnimationFrame", (timer: number) => clearTimeout(timer))
vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }))
for (const observer of ["MutationObserver", "IntersectionObserver"])
    vi.stubGlobal(
        observer,
        class {
            observe() {}
            disconnect() {}
            takeRecords() {}
        }
    )
Object.defineProperty(document, "visibilityState", { value: "visible" })
Object.assign(window, { location: { search: "", pathname: "/app.html", href: PAGE.url } })

const turns = async () => {
    for (let turn = 0; turn < TURNS; turn++) await new Promise<void>(resolve => realTurn(resolve))
}

// Lets this much time pass, with the database work of each moment finished before the next.
export async function wait(ms: number): Promise<void> {
    const { flushSync } = await import("svelte")
    for (let left = ms; ; left -= STEP_MS) {
        await turns()
        flushSync()
        if (left <= 0) return
        await vi.advanceTimersByTimeAsync(Math.min(STEP_MS, left))
    }
}

export const titleRow = (name: string, more: Partial<LibraryManga> = {}): LibraryManga => ({
    id: `reader.example:manga:${name}`,
    title: `Title ${name}`,
    normalizedTitle: `title ${name}`,
    sourceId: "reader.example",
    sourceUrl: `https://reader.example/manga/${name}/1`,
    authors: [],
    status: "unknown",
    addedAt: 1,
    updatedAt: 1,
    ...more
})

type Setup = {
    rows?: LibraryManga[]
    settings?: Record<string, unknown>
    // Requests this test answers itself or lets through later. `real` asks the background.
    answers?: Record<string, Answer>
}

async function startBackground({ rows = [], settings = {}, answers = {} }: Setup) {
    vi.resetModules()
    vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
        now: Date.UTC(2026, 11, 1, 8)
    })
    vi.spyOn(console, "info").mockImplementation(() => {})
    vi.spyOn(console, "warn").mockImplementation(() => {})
    Dexie.dependencies.indexedDB = new IDBFactory()
    fakeBrowser.reset()
    hears.clear()
    opened.length = 0
    access.held.clear()
    access.allow = false
    document.body.innerHTML = ""

    const { handlers } = await import("../background/dispatch")
    const { failure } = await import("../background/handler-types")
    const { parseRuntimeRequest } = await import("../runtime")
    const { changeBus, forwardChangesToPages } = await import("../core/events")
    const { db, trackAllTitles } = await import("../core/db/database")
    const { beginUserSourcesInit } = await import("../background/user-sources-ready")
    const { updateSettings } = await import("../settings")
    await beginUserSourcesInit(async () => undefined)
    if (Object.keys(settings).length > 0) await updateSettings(settings)
    await trackAllTitles(() => db.manga.bulkPut(rows))

    const sent: Request[] = []
    const background = async (request: Request): Promise<RuntimeResponse> => {
        try {
            const parsed = parseRuntimeRequest(request)
            const handler = handlers[parsed.type] as (r: unknown, c: HandlerContext) => Promise<unknown>
            // A real message is a copy.
            const data = await handler(parsed, { sender: PAGE } as unknown as HandlerContext)
            return { ok: true, data: structuredClone(data) } as RuntimeResponse
        } catch (error) {
            return failure(error)
        }
    }
    send = async message => {
        sent.push(message)
        const real = () => background(message)
        return answers[message.type]?.(message, real) ?? real()
    }
    forwardChangesToPages(changeBus, async message => {
        for (const hear of [...hears]) hear(message, { url: "chrome-extension://storyhoard/background.js" })
    })

    return { db, sent, answers }
}

const mounts = (page: Component) => async (target: HTMLElement) => {
    const { mount } = await import("svelte")
    mount(page, { target })
}

async function show(start: (target: HTMLElement) => Promise<unknown>) {
    const target = document.createElement("div")
    target.id = "app"
    document.body.append(target)
    await start(target)
    await wait(1_000)
    await vi.dynamicImportSettled()
    await wait(0)

    const button = (text: string, inside = "") => {
        const found = [...target.querySelectorAll<HTMLElement>(`${inside} button`)].find(b =>
            b.textContent?.trim().startsWith(text)
        )
        if (!found) throw new Error(`no button "${text}"`)
        return found
    }
    return {
        target,
        button,
        text: () => target.textContent?.replace(/\s+/g, " ") ?? "",
        async click(text: string, inside?: string): Promise<void> {
            press(button(text, inside))
            await wait(0)
        },
        async type(selector: string, value: string, does: "input" | "change" = "input"): Promise<void> {
            const field = target.querySelector<HTMLInputElement>(selector)
            if (!field) throw new Error(`no field ${selector}`)
            field.value = value
            if (does === "input") field.dispatchEvent(new Event("input"))
            else press(field, "change")
            await wait(0)
        }
    }
}

// `address` opens the page as the browser does with one, on the section that address and the settings ask for.
export async function openApp({
    section = "Library",
    address,
    ...setup
}: Setup & { section?: Section; address?: URL } = {}) {
    const { db, sent, answers } = await startBackground(setup)
    const { nav } = await import("../ui/stores/nav.svelte")
    // Loaded up front, so a page's own lazy import does not outlive the fake clock.
    await import("../../entrypoints/app/sections/LibrarySection.svelte")
    await import("../../entrypoints/app/sections/TitleDrawer.svelte")
    if (!address) nav.section = section
    window.location.search = address?.search ?? ""
    const { default: App } = await import("../../entrypoints/app/App.svelte")
    return {
        ...(await show(address ? () => import("../../entrypoints/app/main") : mounts(App))),
        db,
        nav,
        // Every request the page sent so far, oldest first.
        sent,
        answers,
        async openTitle(id: string): Promise<void> {
            nav.openTitle(id)
            await wait(500)
            await vi.dynamicImportSettled()
            await wait(0)
        },
        async goTo(section: Section): Promise<void> {
            nav.section = section
            await wait(500)
            await vi.dynamicImportSettled()
            await wait(500)
        },
        stored: (id: string) => db.manga.get(id)
    }
}
export type OpenApp = Awaited<ReturnType<typeof openApp>>

// The toolbar popup, opened over a reader page.
export async function openPopup(setup: Setup = {}) {
    const { db, sent, answers } = await startBackground(setup)
    const { default: Popup } = await import("../../entrypoints/popup/App.svelte")
    return { ...(await show(mounts(Popup))), db, sent, answers }
}
