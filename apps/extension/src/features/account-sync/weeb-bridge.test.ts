import { beforeEach, expect, it, vi } from "vitest"

// The weeb.ltd content script with a page, a user who just clicked, and a background that answers as told.
const START = 1_000_000
let sendMessage: ReturnType<typeof vi.fn>
let open: (detail: unknown) => void
const opens = () => sendMessage.mock.calls.filter(([message]) => message.type === "site:open").length

beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: START })
    const page = new EventTarget()
    sendMessage = vi.fn(async () => ({ ok: true, data: {} }))
    vi.stubGlobal("window", page)
    vi.stubGlobal("document", { documentElement: { dataset: {} } })
    vi.stubGlobal("navigator", { userActivation: { isActive: true } })
    vi.stubGlobal("browser", { runtime: { getManifest: () => ({ version: "1" }), sendMessage } })
    vi.stubGlobal("defineContentScript", (script: unknown) => script)
    vi.resetModules()
    const { default: bridge } = await import("../../../entrypoints/weeb-bridge.content")
    await (bridge as unknown as { main(): Promise<void> }).main()
    open = detail => page.dispatchEvent(new CustomEvent("storyhoard:open", { detail }))
    return () => {
        vi.useRealTimers()
        vi.unstubAllGlobals()
    }
})

it.each([
    ["said the open failed", async () => ({ ok: false, error: { code: "REQUEST_FAILED", message: "no window" } })],
    ["stopped before it answered", () => Promise.reject(new Error("message channel closed"))]
])("lets the same title be clicked again after the background %s", async (_how, answer) => {
    sendMessage.mockImplementation(answer)
    open({ anilistId: 5, title: "One" })
    await new Promise(resolve => setTimeout(resolve))
    vi.setSystemTime(START + 1000)
    open({ anilistId: 5, title: "One" })
    expect(opens()).toBe(1)
    vi.setSystemTime(START + 10_000)
    open({ anilistId: 5, title: "One" })
    expect(opens()).toBe(2)
})

it("drops the same title again after an open that worked, floods, odd ids and events without a click", async () => {
    for (let i = 1; i <= 50; i++) open({ anilistId: i, title: `T${i}` })
    expect(opens()).toBe(1)
    await new Promise(resolve => setTimeout(resolve))
    vi.setSystemTime(START + 10_000)
    open({ anilistId: 1, title: "T1" })
    expect(opens()).toBe(1)
    for (const anilistId of [0, -5, 1.5, NaN, "x", null, undefined, {}]) open({ anilistId, title: "T" })
    open(undefined)
    vi.stubGlobal("navigator", { userActivation: { isActive: false } })
    open({ anilistId: 9, title: "T" })
    expect(opens()).toBe(1)
})

it("leaves no unhandled rejection when the background stops before it answers", async () => {
    const seen: unknown[] = []
    const others = process.listeners("unhandledRejection")
    process.removeAllListeners("unhandledRejection")
    process.on("unhandledRejection", reason => void seen.push(reason))
    try {
        // A plain function: a mock would itself handle the rejection.
        vi.stubGlobal("browser", { runtime: { sendMessage: () => Promise.reject(new Error("channel closed")) } })
        open({ anilistId: 5, title: "One" })
        await new Promise(resolve => setTimeout(resolve, 20))
    } finally {
        process.removeAllListeners("unhandledRejection")
        for (const listener of others) process.on("unhandledRejection", listener)
    }
    expect(seen).toEqual([])
})
