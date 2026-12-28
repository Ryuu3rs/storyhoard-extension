import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { skipPauses } from "../test-support/skip-pauses"

// The 5 s the worker waits for the added sources to register.
skipPauses(5000)

vi.stubEnv("VITE_ANALYTICS_API_URL", "")
vi.stubGlobal("defineBackground", (main: () => void) => main)
vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }))

type Listener = (...args: unknown[]) => unknown

const BASE = "chrome-extension://test/"
const PAGE = { url: `${BASE}app.html` }

// Storage is real. Every other browser API accepts any call and answers with nothing, and every listener a
// startup step adds is kept by event name ("runtime.onMessage"). An override replaces one path: undefined
// for an API this browser lacks, or a function that throws for one it rejects.
function installBrowser(overrides: Record<string, unknown> = {}): Map<string, Listener[]> {
    const listeners = new Map<string, Listener[]>()
    const node = (path: string): unknown => {
        if (path in overrides) return overrides[path]
        if (path === "storage.local") return fakeBrowser.storage.local
        return new Proxy(function () {}, {
            get: (_target, key) =>
                key === "then" || typeof key === "symbol" ? undefined : node(path ? `${path}.${key}` : key),
            apply: (_target, _this, args: unknown[]) => {
                if (path.endsWith(".addListener")) {
                    const event = path.slice(0, -".addListener".length)
                    listeners.set(event, [...(listeners.get(event) ?? []), args[0] as Listener])
                    return undefined
                }
                if (path === "runtime.getURL") return BASE + String(args[0] ?? "").replace(/^\//, "")
                return Promise.resolve(undefined)
            }
        })
    }
    vi.stubGlobal("browser", node(""))
    return listeners
}

const broke = () => {
    throw new Error("step broke")
}

// Runs the real entry point with fresh modules, as a browser does each time it starts the worker.
async function startWorker(overrides: Record<string, unknown> = {}) {
    const listeners = installBrowser(overrides)
    const { default: main } = (await import("../../entrypoints/background")) as unknown as { default: () => void }
    main()
    return listeners
}

async function ask(listeners: Map<string, Listener[]>, message: unknown) {
    const answer = listeners.get("runtime.onMessage")?.[0]
    expect(answer, "runtime.onMessage listener").toBeTypeOf("function")
    return (await answer!(message, PAGE)) as { ok: boolean; data?: unknown; error?: string }
}

function loggedFailure(step: string): boolean {
    return vi
        .mocked(console.error)
        .mock.calls.some(([line]) => typeof line === "string" && line.includes(`[StoryHoard:startup] ${step} failed`))
}

let mocked: string[] = []
function breakExport(path: string, name: string, replacement: unknown = broke) {
    mocked.push(path)
    vi.doMock(path, async (importOriginal: () => Promise<Record<string, unknown>>) => ({
        ...(await importOriginal()),
        [name]: replacement
    }))
}

// The first load compiles the whole background, which is no part of what a test measures.
beforeAll(async () => {
    installBrowser()
    await import("../../entrypoints/background")
}, 180_000)

beforeEach(() => {
    vi.resetModules()
    vi.restoreAllMocks()
    vi.spyOn(console, "debug").mockImplementation(() => {})
    vi.spyOn(console, "warn").mockImplementation(() => {})
    vi.spyOn(console, "error").mockImplementation(() => {})
    fakeBrowser.reset()
})

afterEach(() => {
    for (const path of mocked) vi.doUnmock(path)
    mocked = []
})

// [step name as logged, module the step comes from, export that throws]
const MODULE_STEPS: [string, string, string][] = [
    ["change notices to pages", "../core/events", "forwardChangesToPages"],
    ["settled-title watch", "../features/updates/handlers", "watchSettledTitles"],
    ["storage lock", "./storage-access", "lockStorageToExtension"],
    ["protected store", "../core/protected-store", "protectedStoreReady"],
    ["source registration gate", "./user-sources-ready", "beginUserSourcesInit"],
    ["added sources", "../features/sources/arch-sources", "initUserSources"],
    ["client identity rule", "./client-identity", "applyClientIdentityRule"],
    ["image referer rule", "./image-referer", "applyImageRefererRule"],
    ["cover cookie rules", "./cover-cookies", "applyCoverCookieRules"],
    ["site sessions", "../features/sources/site-session", "loadSiteSessions"],
    ["leftover fetch tabs", "../features/sources/tab-fetch", "closeLeftoverInternalTabs"],
    ["analytics prune", "../features/stats/analytics-flush", "pruneAnalyticsIfOverdue"],
    ["site-wide placeholder repair", "../features/on-page/capture", "repairSiteWideStubs"],
    ["tab update listener", "../features/on-page/tab-updated", "listenForTabUpdates"],
    ["open chapter pages", "../features/on-page/unrecorded-visits", "startVisits"]
]

// [step name as logged, browser API whose addListener throws, event that step registers]
const LISTENER_STEPS: [string, string][] = [
    ["update-available listener", "runtime.onUpdateAvailable"],
    ["install listener", "runtime.onInstalled"],
    ["data permission listener", "permissions.onAdded"],
    ["site access removed listener", "permissions.onRemoved"],
    ["browser startup listener", "runtime.onStartup"],
    ["alarm listener", "alarms.onAlarm"],
    ["notification click listener", "notifications.onClicked"],
    ["tab update listener", "tabs.onUpdated"],
    ["tab close listener", "tabs.onRemoved"],
    ["tab replace listener", "tabs.onReplaced"]
]

// Events added by steps late in startup: still registered after an earlier step failed.
const LATE_EVENTS = ["alarms.onAlarm", "tabs.onRemoved", "tabs.onReplaced", "runtime.onStartup"]

describe("worker startup survives a failing step", { timeout: 60_000 }, () => {
    it.each(MODULE_STEPS)("%s throwing still answers pages", async (step, path, name) => {
        breakExport(path, name)

        const listeners = await startWorker()

        expect(listeners.get("runtime.onConnect")).toHaveLength(1)
        expect(await ask(listeners, { type: "settings:get" })).toMatchObject({ ok: true })
        for (const event of LATE_EVENTS) expect(listeners.get(event), event).toBeDefined()
        await vi.waitFor(() => expect(loggedFailure(step)).toBe(true))
    })

    it.each(LISTENER_STEPS)("%s rejected by the browser still answers pages", async (step, event) => {
        const listeners = await startWorker({ [`${event}.addListener`]: broke })

        expect(await ask(listeners, { type: "settings:get" })).toMatchObject({ ok: true })
        for (const late of LATE_EVENTS.filter(late => late !== event)) expect(listeners.get(late), late).toBeDefined()
        expect(loggedFailure(step)).toBe(true)
    })

    it("starts on a browser without context menus, commands, notifications, session rules or update events", async () => {
        const listeners = await startWorker({
            contextMenus: undefined,
            commands: undefined,
            notifications: undefined,
            declarativeNetRequest: undefined,
            "runtime.onUpdateAvailable": undefined,
            "tabs.onUpdated.addListener": broke
        })

        expect(await ask(listeners, { type: "settings:get" })).toMatchObject({ ok: true })
        for (const event of LATE_EVENTS) expect(listeners.get(event), event).toBeDefined()
        expect(loggedFailure("notification click listener")).toBe(true)
        expect(loggedFailure("update-available listener")).toBe(true)
        expect(loggedFailure("tab update listener")).toBe(true)
    })

    it("a Firefox that refuses the suspend listener still answers pages", async () => {
        vi.stubEnv("BROWSER", "firefox")
        const listeners = await startWorker({ "runtime.onSuspend.addListener": broke })
        vi.unstubAllEnvs()

        expect(await ask(listeners, { type: "settings:get" })).toMatchObject({ ok: true })
        for (const event of LATE_EVENTS) expect(listeners.get(event), event).toBeDefined()
        expect(loggedFailure("suspend listener")).toBe(true)
    })

    it("answers when source registration rejects", async () => {
        breakExport("../features/sources/arch-sources", "initUserSources", () => Promise.reject(new Error("no db")))

        const listeners = await startWorker()

        expect(await ask(listeners, { type: "settings:get" })).toMatchObject({ ok: true })
        expect(loggedFailure("added sources")).toBe(true)
    })

    it("answers when source registration never settles, once the gate times out", async () => {
        breakExport("../features/sources/arch-sources", "initUserSources", () => new Promise(() => {}))

        const listeners = await startWorker()

        expect(await ask(listeners, { type: "settings:get" })).toMatchObject({ ok: true })
    })

    it("answers an unknown request with an error result instead of hanging", async () => {
        const listeners = await startWorker()

        expect(await ask(listeners, { type: "no-such-request" })).toMatchObject({ ok: false })
    })

    it("one alarm that cannot be armed on browser start does not stop the others", async () => {
        const configureSyncAlarm = vi.fn(async () => {})
        mocked.push("./alarms")
        vi.doMock("./alarms", async (importOriginal: () => Promise<Record<string, unknown>>) => ({
            ...(await importOriginal()),
            configureUpdateAlarm: broke,
            configureSyncAlarm
        }))

        const listeners = await startWorker()
        const onStartup = listeners.get("runtime.onStartup")?.[0]
        onStartup!()

        expect(configureSyncAlarm).toHaveBeenCalledTimes(1)
        expect(loggedFailure("update alarm")).toBe(true)
    })
})

describe("a click on the new-chapters notification", { timeout: 60_000 }, () => {
    const APP = `${BASE}app.html`

    async function click(open: { id: number; windowId?: number }[], windows: Record<string, unknown>) {
        const update = vi.fn(async () => ({}))
        const create = vi.fn(async () => ({}))
        const clear = vi.fn(async () => true)
        const listeners = await startWorker({
            "tabs.query": async () => open,
            "tabs.update": update,
            "tabs.create": create,
            "notifications.clear": clear,
            ...windows
        })
        listeners.get("notifications.onClicked")![0]!("amr-new-chapters")
        await vi.waitFor(() => expect(clear).toHaveBeenCalled())
        return { update, create }
    }

    it("focuses the open tab, and only that, on Firefox for Android, which has no windows API", async () => {
        const { update, create } = await click([{ id: 4, windowId: 1 }], { windows: undefined })
        expect(update).toHaveBeenCalledExactlyOnceWith(4, { active: true })
        expect(create).not.toHaveBeenCalled()
    })

    it("opens one tab on Android when none is open", async () => {
        const { create } = await click([], { windows: undefined })
        expect(create).toHaveBeenCalledExactlyOnceWith({ url: APP })
    })

    it("focuses the open tab and its window on desktop", async () => {
        const focus = vi.fn(async () => ({}))
        const { update, create } = await click([{ id: 4, windowId: 1 }], { "windows.update": focus })
        expect(update).toHaveBeenCalledExactlyOnceWith(4, { active: true })
        expect(focus).toHaveBeenCalledExactlyOnceWith(1, { focused: true })
        expect(create).not.toHaveBeenCalled()
    })

    it("still opens a tab on desktop when the window cannot be focused", async () => {
        const { create } = await click([{ id: 4, windowId: 1 }], { "windows.update": broke })
        expect(create).toHaveBeenCalledExactlyOnceWith({ url: APP })
    })
})
