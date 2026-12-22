import { beforeEach, describe, expect, it, vi } from "vitest"
import { defaultSettings } from "./settings"
import { press, stubDocument } from "./test-support/mounted-page"

stubDocument()

vi.mock("./core/views/covers", async importOriginal => ({
    ...(await importOriginal<typeof import("./core/views/covers")>()),
    savedCoversFor: async () => new Map()
}))

const ALL = "https://*/*"
const ONE = "https://one.example/*"
const WWW_ONE = "https://www.one.example/*"
const TWO = "https://two.example/*"

// What the browser holds. A pattern the all-sites access covers is granted without a prompt; any other shows one,
// answered by `promptAnswer`. `clickOnly`, as in Firefox: a request made after the click's first wait is refused.
let held: Set<string>
let clickOnly: boolean
let inClick: boolean
let promptAnswer: boolean
let keepsCovered: boolean
let prompts: string[][]
const changed: Array<() => void> = []
const holds = (origin: string) => held.has(origin) || (held.has(ALL) && origin.startsWith("https://"))
const permissions = {
    getAll: async () => ({ origins: [...held] }),
    contains: vi.fn(async ({ origins }: { origins: string[] }) => origins.every(holds)),
    request: vi.fn(async ({ origins }: { origins: string[] }) => {
        if (clickOnly && !inClick) throw new Error("may only be called from a user input handler")
        if (!origins.every(holds)) {
            prompts.push(origins)
            if (!promptAnswer) return false
        } else if (!keepsCovered) return true
        for (const origin of origins) held.add(origin)
        for (const listener of changed) listener()
        return true
    }),
    remove: vi.fn(async ({ origins }: { origins: string[] }) => {
        for (const origin of origins) held.delete(origin)
        for (const listener of changed) listener()
        return true
    }),
    onAdded: { addListener: (listener: () => void) => changed.push(listener), removeListener: () => undefined },
    onRemoved: { addListener: () => undefined, removeListener: () => undefined }
}

type Request = { type: string }
let followed: string[] | undefined
const sendMessage = vi.fn(async (request: Request): Promise<unknown> => {
    if (request.type === "source:host-origins")
        return followed
            ? { ok: true, data: followed }
            : { ok: false, error: { code: "REQUEST_FAILED", message: "Internal error opening backing store" } }
    if (request.type === "settings:get") return { ok: true, data: defaultSettings }
    if (request.type === "source:permission:check") return { ok: true, data: false }
    return { ok: true, data: [] }
})

const event = { addListener: () => undefined, removeListener: () => undefined }
vi.stubGlobal("browser", {
    runtime: {
        id: "storyhoard",
        sendMessage,
        onMessage: event,
        getManifest: () => ({ version: "0.0.0", host_permissions: [] }),
        getURL: (path: string) => `chrome-extension://storyhoard/${path.replace(/^\//, "")}`,
        getPlatformInfo: async () => ({ os: "win" })
    },
    permissions,
    storage: { local: { get: async () => ({}), set: async () => undefined }, onChanged: event },
    tabs: { query: async () => [], create: async () => undefined }
})
vi.stubGlobal("HTMLMediaElement", class {})
vi.stubGlobal("__BUILD_ID__", "test")
for (const observer of ["MutationObserver", "IntersectionObserver"])
    vi.stubGlobal(
        observer,
        class {
            observe() {}
            disconnect() {}
            takeRecords() {}
        }
    )
vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }))
vi.stubGlobal("requestIdleCallback", () => 0)
// linkedom's select has no value setter; what the other settings show does not matter here.
Object.defineProperty(Object.getPrototypeOf(document.createElement("select")), "value", {
    configurable: true,
    get: () => "",
    set: () => undefined
})
Object.defineProperty(document, "visibilityState", { value: "visible" })
Object.assign(window, {
    location: { search: "", pathname: "/app.html", href: "chrome-extension://storyhoard/app.html" }
})

const LEFT_ON = "This was left on because the sites you follow could not be checked"

async function openSettings() {
    const { flushSync, mount } = await import("svelte")
    const { nav } = await import("./ui/stores/nav.svelte")
    nav.section = "Settings"
    await import("../entrypoints/app/sections/SettingsSection.svelte")
    const { default: App } = await import("../entrypoints/app/App.svelte")
    const target = document.createElement("div")
    document.body.append(target)
    mount(App, { target })
    const settle = async () => {
        for (let i = 0; i < 20; i++) await new Promise(resolve => setTimeout(resolve, 0))
        flushSync()
    }
    await settle()
    await vi.dynamicImportSettled()
    await settle()
    const input = target.querySelector<HTMLInputElement>('input[aria-label="Detect on all sites"]')!
    expect(input).not.toBeNull()
    prompts = []
    const during = async (act: () => void) => {
        inClick = true
        act()
        inClick = false
        await settle()
    }
    return {
        input,
        turn: (on: boolean) =>
            during(() => {
                input.checked = on
                press(input, "change")
            }),
        allowAgain: () =>
            during(() =>
                press([...target.querySelectorAll("button")].find(b => b.textContent === "Allow them again")!)
            ),
        browserChanges: (change: () => void) => {
            change()
            for (const listener of changed) listener()
            return settle()
        },
        text: () => (target.textContent ?? "").replace(/\s+/g, " ")
    }
}

beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    document.body.innerHTML = ""
    changed.length = 0
    held = new Set([ALL])
    followed = [ONE, WWW_ONE, TWO]
    promptAnswer = true
    keepsCovered = true
    inClick = false
})

describe.each([
    ["Firefox, which takes a request only straight from the click", true],
    ["Chromium", false]
])("turning Detect on all sites off in %s", { timeout: 30_000 }, (_browser, onlyFromClick) => {
    beforeEach(() => {
        clickOnly = onlyFromClick
    })

    it("keeps each followed site's own access, without a prompt", async () => {
        const settings = await openSettings()
        await settings.turn(false)

        expect([...held].sort()).toEqual([ONE, TWO, WWW_ONE].sort())
        expect(settings.input.checked).toBe(false)
        expect(prompts).toEqual([])
        expect(settings.text()).not.toContain("lost access")
        expect(settings.text()).not.toContain(LEFT_ON)
    })

    it("changes nothing and says so when the followed sites cannot be read, and works once they can", async () => {
        followed = undefined
        const settings = await openSettings()
        await settings.turn(false)

        expect(permissions.remove).not.toHaveBeenCalled()
        expect([...held]).toEqual([ALL])
        expect(settings.input.checked).toBe(true)
        expect(settings.text()).toContain(LEFT_ON)

        followed = [ONE]
        await settings.turn(false)
        if (settings.input.checked) await settings.turn(false)
        expect([...held]).toEqual([ONE])
        expect(settings.input.checked).toBe(false)
        expect(settings.text()).not.toContain(LEFT_ON)
    })

    it("changes nothing when the followed sites could be read before but not at the click", async () => {
        const settings = await openSettings()
        followed = undefined
        await settings.turn(false)

        expect(permissions.remove).not.toHaveBeenCalled()
        expect(held.has(ALL)).toBe(true)
        expect(settings.text()).toContain(LEFT_ON)
    })

    it("does not cut off a site followed since the page was opened", async () => {
        followed = [ONE]
        const settings = await openSettings()
        followed = [ONE, TWO]
        await settings.turn(false)
        if (settings.input.checked) await settings.turn(false)

        expect([...held].sort()).toEqual([ONE, TWO])
        expect(settings.input.checked).toBe(false)
    })

    it("turns off straight away when no site is followed", async () => {
        followed = []
        const settings = await openSettings()
        await settings.turn(false)

        expect([...held]).toEqual([])
        expect(settings.input.checked).toBe(false)
        expect(permissions.request).not.toHaveBeenCalled()
    })

    it("counts the sites that lost access, and stops saying so once they are allowed again", async () => {
        keepsCovered = false
        const settings = await openSettings()
        await settings.turn(false)
        expect(settings.text()).toContain("2 sites you follow lost access.")

        promptAnswer = false
        await settings.allowAgain()
        expect(settings.text()).toContain("2 sites you follow lost access.")

        promptAnswer = true
        await settings.allowAgain()
        expect(prompts.at(-1)).toEqual([ONE, WWW_ONE, TWO])
        expect(settings.text()).not.toContain("lost access")
    })

    it("counts only the sites without access when others held access of their own", async () => {
        keepsCovered = false
        held = new Set([ALL, ONE, WWW_ONE])
        const settings = await openSettings()
        await settings.turn(false)

        expect(settings.text()).toContain("1 site you follow lost access.")
        await settings.allowAgain()
        expect(prompts).toEqual([[TWO]])
    })

    it("stops saying a site lost access when it was allowed from somewhere else", async () => {
        keepsCovered = false
        followed = [TWO]
        const settings = await openSettings()
        await settings.turn(false)
        expect(settings.text()).toContain("1 site you follow lost access.")

        await settings.browserChanges(() => held.add(TWO))
        expect(settings.text()).not.toContain("lost access")
    })

    it("has removed nothing when the page is closed before the followed sites were read", async () => {
        const settings = await openSettings()
        const answer = sendMessage.getMockImplementation()!
        sendMessage.mockImplementation(request =>
            request.type === "source:host-origins" ? new Promise(() => undefined) : answer(request)
        )
        await settings.turn(false)
        sendMessage.mockImplementation(answer)

        expect(held.has(ALL)).toBe(true)
        expect(permissions.remove).not.toHaveBeenCalled()
    })

    it("shows the switch off, with nothing to say, once the access is removed in the browser settings", async () => {
        followed = undefined
        const settings = await openSettings()
        await settings.turn(false)
        expect(settings.text()).toContain(LEFT_ON)

        await settings.browserChanges(() => held.delete(ALL))
        expect(settings.input.checked).toBe(false)
        expect(settings.text()).not.toContain(LEFT_ON)
    })

    it("asks for nothing beyond the followed sites when turned off, and all sites only when turned on", async () => {
        const settings = await openSettings()
        await settings.turn(false)
        expect(permissions.request.mock.calls.flatMap(([asked]) => asked.origins)).toEqual([ONE, WWW_ONE, TWO])

        promptAnswer = false
        await settings.turn(true)
        expect(prompts).toEqual([[ALL]])
        expect(settings.input.checked).toBe(false)
        expect([...held].sort()).toEqual([ONE, TWO, WWW_ONE].sort())
    })
})
