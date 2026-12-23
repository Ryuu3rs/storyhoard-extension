import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { skipPauses } from "../test-support/skip-pauses"

// The six seconds a test gives the worker, which outlast the 5 s it waits for the added sources to register.
skipPauses(6000)

vi.stubEnv("VITE_ANALYTICS_API_URL", "")
vi.stubGlobal("defineBackground", (main: () => void) => main)
vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }))

type Listener = (...args: unknown[]) => unknown

const BASE = "chrome-extension://test/"

function installBrowser(): Map<string, Listener[]> {
    const listeners = new Map<string, Listener[]>()
    const node = (path: string): unknown => {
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

let mocked: string[] = []
const unhandled: unknown[] = []
const onUnhandled = (reason: unknown) => unhandled.push(reason)

beforeEach(() => {
    vi.resetModules()
    vi.restoreAllMocks()
    vi.spyOn(console, "debug").mockImplementation(() => {})
    vi.spyOn(console, "warn").mockImplementation(() => {})
    vi.spyOn(console, "error").mockImplementation(() => {})
    fakeBrowser.reset()
    unhandled.length = 0
    process.on("unhandledRejection", onUnhandled)
})

afterEach(() => {
    process.off("unhandledRejection", onUnhandled)
    for (const path of mocked) vi.doUnmock(path)
    mocked = []
})

describe("streamed search when the settings read fails", { timeout: 30_000 }, () => {
    it("control: the same failing settings read with no search leaves no unhandled rejection", async () => {
        mocked.push("../settings")
        vi.doMock("../settings", async (importOriginal: () => Promise<Record<string, unknown>>) => ({
            ...(await importOriginal()),
            getSettings: () => Promise.reject(new Error("storage read failed"))
        }))
        installBrowser()
        const { default: main } = (await import("../../entrypoints/background")) as unknown as { default: () => void }
        main()
        await new Promise(resolve => setTimeout(resolve, 6000))
        expect(unhandled).toEqual([])
    })

    async function searchWithFailingSettings(postMessage: (message: unknown) => void) {
        mocked.push("../settings")
        vi.doMock("../settings", async (importOriginal: () => Promise<Record<string, unknown>>) => ({
            ...(await importOriginal()),
            getSettings: () => Promise.reject(new Error("storage read failed"))
        }))
        const listeners = installBrowser()
        const { default: main } = (await import("../../entrypoints/background")) as unknown as { default: () => void }
        main()

        let onPortMessage: Listener | undefined
        const port = {
            name: "search-stream",
            sender: { url: `${BASE}app.html` },
            onMessage: { addListener: (listener: Listener) => (onPortMessage = listener) },
            onDisconnect: { addListener: () => undefined },
            postMessage: vi.fn(postMessage),
            disconnect: vi.fn()
        }
        listeners.get("runtime.onConnect")![0]!(port)
        onPortMessage!({ type: "manga:search", query: "some title" })
        await new Promise(resolve => setTimeout(resolve, 6000))
        return port
    }

    it("tells the search page the search is over instead of leaving it waiting forever", async () => {
        const port = await searchWithFailingSettings(() => undefined)

        expect(port.postMessage, "the search page got no start, done or error message").toHaveBeenCalledWith({
            type: "done"
        })
        expect(unhandled, "the failed read surfaced as an unhandled rejection in the worker").toEqual([])
    })

    it("a search page that closed before the answer leaves no unhandled rejection", async () => {
        const port = await searchWithFailingSettings(() => {
            throw new Error("Attempting to use a disconnected port object")
        })

        expect(port.postMessage).toHaveBeenCalled()
        expect(unhandled).toEqual([])
    })
})
