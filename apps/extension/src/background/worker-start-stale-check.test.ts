import "fake-indexeddb/auto"
import { fakeBrowser } from "wxt/testing"
import { expect, it, vi } from "vitest"

vi.stubEnv("VITE_ANALYTICS_API_URL", "")

// Only storage is real. Every other browser API accepts any call and answers with nothing.
const inert: unknown = new Proxy(function () {}, {
    get: (_target, key) => (key === "then" ? undefined : inert),
    apply: () => Promise.resolve(undefined)
})
vi.stubGlobal(
    "browser",
    new Proxy(
        {},
        { get: (_target, key) => (key === "storage" ? { local: fakeBrowser.storage.local, onChanged: inert } : inert) }
    )
)
vi.stubGlobal("defineBackground", (main: () => void) => main)
vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }))

it("marks a check as ended when the background that ran it was stopped, on a plain restart too", async () => {
    vi.spyOn(console, "debug").mockImplementation(() => {})
    vi.spyOn(console, "warn").mockImplementation(() => {})
    vi.spyOn(console, "error").mockImplementation(() => {})
    const cutOff = { running: true, done: 3, total: 10, startedAt: Date.now() - 5000 }
    await fakeBrowser.storage.local.set({ updateProgress: cutOff })

    const { default: main } = (await import("../../entrypoints/background")) as unknown as { default: () => void }
    main()

    await vi.waitFor(async () =>
        expect((await fakeBrowser.storage.local.get("updateProgress"))["updateProgress"]).toEqual({
            ...cutOff,
            running: false
        })
    )
}, 60_000)
