import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { press, stubDocument } from "../test-support/mounted-page"

// The reader page's "Dash" button goes back to the dashboard tab that is already open, on a browser with and
// without the windows API.

stubDocument()

const APP = "chrome-extension://storyhoard/app.html"
const event = { addListener: () => undefined, removeListener: () => undefined }
const tabs = {
    getCurrent: vi.fn(async () => ({ id: 9, windowId: 1 })),
    query: vi.fn(async () => [{ id: 4, windowId: 2 }]),
    update: vi.fn(async () => undefined),
    remove: vi.fn(async () => undefined),
    create: vi.fn(async () => undefined)
}
const browserStub: Record<string, unknown> = {
    runtime: {
        id: "storyhoard",
        sendMessage: async () => ({ ok: true, data: [] }),
        onMessage: event,
        getURL: () => APP,
        getManifest: () => ({ version: "0.0.0" })
    },
    storage: { local: { get: async () => ({}), set: async () => undefined }, onChanged: event },
    tabs
}
vi.stubGlobal("browser", browserStub)
// Without a chapter address the page shows only its frame, which holds the button.
vi.stubGlobal("location", { href: "chrome-extension://storyhoard/reader.html" })

let close: () => unknown
beforeEach(async () => {
    vi.clearAllMocks()
    const { flushSync, mount, unmount } = await import("svelte")
    const { default: Reader } = await import("../../entrypoints/reader/App.svelte")
    const page = mount(Reader, { target: document.body })
    flushSync()
    close = () => unmount(page)
})
afterEach(() => close())

const goBack = () => press(document.querySelector<HTMLElement>(".btn-back")!)

it("focuses the open dashboard tab and closes the reader on Firefox for Android, which has no windows API", async () => {
    delete browserStub["windows"]
    goBack()
    await vi.waitFor(() => expect(tabs.remove).toHaveBeenCalledWith(9))
    expect(tabs.update.mock.calls).toEqual([[4, { active: true }]])
    expect(tabs.create).not.toHaveBeenCalled()
})

it("focuses the dashboard's window too on desktop", async () => {
    const update = vi.fn(async () => undefined)
    browserStub["windows"] = { update }
    goBack()
    await vi.waitFor(() => expect(tabs.remove).toHaveBeenCalledWith(9))
    expect(tabs.update.mock.calls).toEqual([[4, { active: true }]])
    expect(update.mock.calls).toEqual([[2, { focused: true }]])
})
