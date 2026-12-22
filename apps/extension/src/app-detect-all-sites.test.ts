import { beforeEach, describe, expect, it, vi } from "vitest"
import { defaultSettings } from "./settings"
import { fakePermissions, type PermissionBrowser } from "./test-support/fake-permissions"
import { press, stubDocument } from "./test-support/mounted-page"

stubDocument()

vi.mock("./core/views/covers", async importOriginal => ({
    ...(await importOriginal<typeof import("./core/views/covers")>()),
    savedCoversFor: async () => new Map()
}))

const ALL = "https://*/*"
const REQUIRED = "https://account.example/*"
const ONE = "https://one.example/*"
const WWW_ONE = "https://www.one.example/*"
const TWO = "https://two.example/*"

let permissions: ReturnType<typeof fakePermissions>
// Undefined while the background cannot say which sites are followed.
let followed: string[] | undefined
let stored: Record<string, unknown>
const storageListeners = new Set<(changes: Record<string, unknown>) => void>()

type Request = { type: string }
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
const extension = {
    runtime: {
        id: "storyhoard",
        sendMessage,
        onMessage: event,
        getManifest: () => ({ version: "0.0.0", host_permissions: [REQUIRED] }),
        getURL: (path: string) => `chrome-extension://storyhoard/${path.replace(/^\//, "")}`,
        getPlatformInfo: async () => ({ os: "win" })
    },
    get permissions() {
        return permissions.api
    },
    storage: {
        local: {
            get: async (keys: unknown) => {
                const names = typeof keys === "string" ? [keys] : Array.isArray(keys) ? keys : Object.keys(stored)
                return structuredClone(Object.fromEntries(names.filter(n => n in stored).map(n => [n, stored[n]])))
            },
            set: async (values: Record<string, unknown>) => {
                Object.assign(stored, structuredClone(values))
                const changes = Object.fromEntries(Object.keys(values).map(key => [key, {}]))
                for (const listener of [...storageListeners]) listener(changes)
            }
        },
        onChanged: {
            addListener: (listener: (changes: Record<string, unknown>) => void) => storageListeners.add(listener),
            removeListener: (listener: (changes: Record<string, unknown>) => void) => storageListeners.delete(listener)
        }
    },
    tabs: { query: async () => [], create: async () => undefined }
}
vi.stubGlobal("browser", extension)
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

type Section = "Settings" | "Library"

async function openPage(section: Section = "Settings") {
    vi.resetModules()
    storageListeners.clear()
    document.body.innerHTML = ""
    const { flushSync, mount } = await import("svelte")
    const { nav } = await import("./ui/stores/nav.svelte")
    const { sources } = await import("./ui/stores/sources.svelte")
    nav.section = section
    await import("../entrypoints/app/SiteAccessNotice.svelte")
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
    const button = (label: string) =>
        [...target.querySelectorAll("button")].find(
            b => b.textContent === label || b.getAttribute("aria-label") === label
        )
    const input = () => target.querySelector<HTMLInputElement>('input[aria-label="Detect on all sites"]')!
    return {
        isOn: () => input().checked,
        turn: (on: boolean) =>
            permissions.click(() => {
                input().checked = on
                press(input(), "change")
            }, settle),
        click: (label: string) => permissions.click(() => press(button(label)!), settle),
        has: (label: string) => button(label) !== undefined,
        settle,
        removeSite: async () => {
            sources.added = []
            flushSync()
            await settle()
        },
        text: () => (target.textContent ?? "").replace(/\s+/g, " ")
    }
}

function use(kind: PermissionBrowser) {
    vi.stubEnv("BROWSER", kind === "firefox" ? "firefox" : "chrome")
    permissions = fakePermissions(kind, [REQUIRED])
    permissions.allow(ALL)
}

const held = () => [...permissions.held].sort()
const SITES = [ONE, TWO, WWW_ONE]
const LOST_REQUIRED = "so account sync, AniList and the official sources do not work"

beforeEach(() => {
    vi.clearAllMocks()
    stored = {}
    followed = [ONE, WWW_ONE, TWO]
})

describe("turning Detect on all sites off in Chromium", { timeout: 30_000 }, () => {
    beforeEach(() => use("chromium"))

    it("keeps the followed sites and asks once for the access the extension always needs", async () => {
        const page = await openPage()
        expect(page.text()).toContain("When you turn this off, your browser asks once more")
        await page.turn(false)

        expect(held()).toEqual([REQUIRED, ...SITES].sort())
        expect(permissions.prompts).toEqual([[REQUIRED]])
        expect(page.isOn()).toBe(false)
        expect(page.text()).not.toContain("lost access")
    })

    it("has the followed sites back before the prompt is answered", async () => {
        const page = await openPage()
        permissions.state.answer = "never"
        await page.turn(false)

        expect(held()).toEqual(SITES)
        expect(page.isOn()).toBe(false)
    })

    it("says what stops working when the prompt is refused, and asks again from the button", async () => {
        const page = await openPage()
        permissions.state.answer = false
        await page.turn(false)

        expect(held()).toEqual(SITES)
        expect(page.text()).toContain(LOST_REQUIRED)
        expect(page.text()).toContain("Restarting your browser")
        expect(page.has("Allow them again")).toBe(false)

        await page.click("Allow access")
        expect(page.text()).toContain(LOST_REQUIRED)

        permissions.state.answer = true
        await page.click("Allow access")
        expect(held()).toEqual([REQUIRED, ...SITES].sort())
        expect(page.text()).not.toContain(LOST_REQUIRED)
    })

    it("removes nothing, and says so, when the browser no longer counts the click", async () => {
        const page = await openPage()
        permissions.state.clickIsStale = true
        await page.turn(false)

        expect(permissions.api.remove).not.toHaveBeenCalled()
        expect(page.isOn()).toBe(true)
        expect(page.text()).toContain("your browser did not let the sites you follow keep their access")
    })

    it("tells a reader who lost the needed access earlier, on any page, until it is back", async () => {
        permissions.held.clear()
        const page = await openPage("Library")
        expect(page.text()).toContain(LOST_REQUIRED)

        await page.click("Allow access")
        expect(held()).toEqual([REQUIRED])
        expect(page.text()).not.toContain(LOST_REQUIRED)
    })

    it("keeps that notice closed once closed, until the switch is turned off again", async () => {
        permissions.held.clear()
        await (await openPage()).click("Close this notice")
        const page = await openPage()
        expect(page.text()).not.toContain(LOST_REQUIRED)

        permissions.allow(ALL)
        permissions.change(() => undefined)
        await page.settle()
        permissions.state.answer = false
        await page.turn(false)
        expect(page.text()).toContain(LOST_REQUIRED)
    })
})

describe("turning Detect on all sites off in Firefox", { timeout: 30_000 }, () => {
    beforeEach(() => use("firefox"))

    it("says beforehand how many sites lose access, and lists and counts them at once", async () => {
        permissions.allow(ONE, WWW_ONE)
        followed = [ONE, WWW_ONE, TWO, "https://three.example/*"]
        const page = await openPage()
        expect(page.text()).toContain("When you turn this off, 2 sites you follow lose access until you allow them")
        await page.turn(false)

        expect(held()).toEqual([REQUIRED, ONE, WWW_ONE].sort())
        expect(permissions.prompts).toEqual([])
        expect(page.isOn()).toBe(false)
        expect(page.text()).toContain("2 sites you follow lost access: two.example, three.example.")
        expect(page.text()).not.toContain("When you turn this off")

        await page.click("Allow them again")
        expect(permissions.prompts).toEqual([[TWO, "https://three.example/*"]])
        expect(page.text()).not.toContain("lost access")
    })

    it("warns of nothing, and lists nothing, when each followed site has access of its own", async () => {
        permissions.allow(ONE, WWW_ONE, TWO)
        const page = await openPage()
        expect(page.text()).not.toContain("When you turn this off")
        await page.turn(false)
        expect(page.text()).not.toContain("lost access")
        expect(held()).toEqual([REQUIRED, ...SITES].sort())
    })

    it("keeps the notice when the prompt is refused, and after the page is opened again", async () => {
        await (await openPage()).turn(false)
        const page = await openPage("Library")
        expect(page.text()).toContain("2 sites you follow lost access: one.example, two.example.")

        permissions.state.answer = false
        await page.click("Allow them again")
        expect(page.text()).toContain("2 sites you follow lost access")
    })

    it("does not show a closed notice again", async () => {
        const page = await openPage()
        await page.turn(false)
        await page.click("Close this notice")
        expect(page.text()).not.toContain("lost access")
        expect((await openPage()).text()).not.toContain("lost access")
    })

    it("no longer counts or asks for a site removed from the library", async () => {
        const page = await openPage()
        await page.turn(false)
        followed = [ONE, WWW_ONE]
        await page.removeSite()
        expect(page.text()).toContain("1 site you follow lost access: one.example.")

        await page.click("Allow them again")
        expect(permissions.prompts).toEqual([[ONE, WWW_ONE]])
    })

    it("drops a site allowed from somewhere else, and does not bring it back later", async () => {
        const page = await openPage()
        await page.turn(false)
        permissions.change(now => now.add(TWO))
        await page.settle()
        expect(page.text()).toContain("1 site you follow lost access: one.example.")

        permissions.change(now => now.delete(TWO))
        await page.settle()
        expect(page.text()).toContain("1 site you follow lost access: one.example.")
    })

    it("does not call access the user took back in the browser settings lost", async () => {
        permissions.held.clear()
        expect((await openPage()).text()).not.toContain("lost access")
    })
})

describe.each<[PermissionBrowser]>([["chromium"], ["firefox"]])(
    "turning Detect on all sites off in either browser: %s",
    { timeout: 30_000 },
    kind => {
        beforeEach(() => use(kind))

        it("changes nothing and says so when the followed sites cannot be read, and works once they can", async () => {
            followed = undefined
            const page = await openPage()
            await page.turn(false)
            expect(permissions.api.remove).not.toHaveBeenCalled()
            expect(held()).toEqual([ALL, REQUIRED].sort())
            expect(page.isOn()).toBe(true)
            expect(page.text()).toContain("left on because the sites you follow could not be checked")

            followed = []
            await page.turn(false)
            expect(page.isOn()).toBe(false)
            expect(page.text()).not.toContain("left on")
        })

        it("changes nothing when what would be lost cannot be written down", async () => {
            const page = await openPage()
            vi.spyOn(extension.storage.local, "set").mockRejectedValueOnce(new Error("QuotaExceededError"))
            await page.turn(false)
            expect(permissions.api.remove).not.toHaveBeenCalled()
            expect(page.isOn()).toBe(true)
            expect(page.text()).toContain("left on because the sites you follow could not be checked")
        })

        it("says so when the browser does not take the access back", async () => {
            permissions.state.removeFails = true
            const page = await openPage()
            await page.turn(false)
            expect(page.isOn()).toBe(true)
            expect(page.text()).toContain("could not be turned off because your browser kept the access")
            expect(page.text()).not.toContain("lost access")
        })

        it("counts a site followed since the page was opened", async () => {
            followed = [ONE]
            const page = await openPage()
            followed = [ONE, TWO]
            await page.turn(false)
            if (kind === "chromium") expect(held()).toEqual([REQUIRED, ONE, TWO].sort())
            else expect(page.text()).toContain("2 sites you follow lost access: one.example, two.example.")
        })

        it("says nothing about followed sites when none is followed", async () => {
            followed = []
            const page = await openPage()
            await page.turn(false)
            expect(held()).toEqual([REQUIRED])
            expect(page.isOn()).toBe(false)
            expect(page.text()).not.toContain("lost access")
        })

        it("has removed nothing when the page is closed before the followed sites were read", async () => {
            const page = await openPage()
            sendMessage.mockImplementationOnce(() => new Promise(() => undefined))
            await page.turn(false)
            expect(permissions.api.remove).not.toHaveBeenCalled()
            expect(held()).toEqual([ALL, REQUIRED].sort())
        })

        it("shows the switch off once all-sites access is taken back in the browser settings", async () => {
            followed = undefined
            const page = await openPage()
            await page.turn(false)
            permissions.change(now => now.delete(ALL))
            await page.settle()
            expect(page.isOn()).toBe(false)
            expect(page.text()).not.toContain("left on")
        })

        it("asks for all sites only when turned on, and stays off when that is refused", async () => {
            permissions = fakePermissions(kind, [REQUIRED])
            permissions.state.answer = false
            const page = await openPage()
            await page.turn(true)
            expect(permissions.prompts).toEqual([[ALL]])
            expect(page.isOn()).toBe(false)

            permissions.state.answer = true
            await page.turn(true)
            expect(page.isOn()).toBe(true)
        })
    }
)
