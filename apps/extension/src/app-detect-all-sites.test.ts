import "fake-indexeddb/auto"
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { defaultSettings } from "./settings"
import { fakePermissions, type PermissionBrowser } from "./test-support/fake-permissions"
import { press, stubDocument } from "./test-support/mounted-page"
import { siteBackground } from "./test-support/site-background"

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
const THREE = "https://three.example/*"

let permissions: ReturnType<typeof fakePermissions>
let background: Awaited<ReturnType<typeof siteBackground>>
let stored: Record<string, unknown>
type StorageListener = (changes: Record<string, unknown>, area: string) => void
const storageListeners = new Set<StorageListener>()

type Request = { type: string }
const sendMessage = vi.fn(async (request: Request): Promise<unknown> => {
    if (request.type === "settings:get") return { ok: true, data: defaultSettings }
    if (request.type === "source:permission:check") return { ok: true, data: false }
    return (await background.answer(request)) ?? { ok: true, data: [] }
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
                for (const listener of [...storageListeners]) listener(changes, "local")
            },
            remove: async (keys: string | string[]) => {
                for (const key of [keys].flat()) delete stored[key]
            }
        },
        onChanged: {
            addListener: (listener: StorageListener) => storageListeners.add(listener),
            removeListener: (listener: StorageListener) => storageListeners.delete(listener)
        }
    },
    tabs: { query: async () => [], create: async () => undefined, get: async () => undefined }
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
    if (section === "Library") await import("../entrypoints/app/sections/LibrarySection.svelte")
    const { default: App } = await import("../entrypoints/app/App.svelte")
    const target = document.createElement("div")
    document.body.append(target)
    mount(App, { target })
    const settle = async () => {
        for (let round = 0; round < 4; round++) {
            for (let i = 0; i < 100; i++) await new Promise(resolve => setImmediate(resolve))
            await new Promise(resolve => setTimeout(resolve, 0))
            flushSync()
        }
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
        go: async (to: Section) => {
            nav.section = to
            flushSync()
            await settle()
        },
        removeSite: async (id: string) => {
            await background.answer({ type: "source:remove", id } as never)
            sources.added = []
            flushSync()
            await settle()
        },
        text: () => (target.textContent ?? "").replace(/\s+/g, " ")
    }
}

async function use(kind: PermissionBrowser) {
    vi.stubEnv("BROWSER", kind === "firefox" ? "firefox" : "chrome")
    permissions = fakePermissions(kind, [REQUIRED])
    permissions.allow(ALL)
    const { db } = await import("./core/db/database")
    await Promise.all([db.archProfiles.clear(), db.manga.clear()])
    background = await siteBackground()
}

async function useWithTwoSites(kind: PermissionBrowser) {
    await use(kind)
    await background.follow("one.example", { www: true })
    await background.follow("two.example")
}

function sitesCannotBeRead() {
    return vi
        .spyOn(background.worker.db.archProfiles, "toArray")
        .mockRejectedValue(new Error("Internal error opening backing store"))
}

const held = () => [...permissions.held].sort()
const SITES = [ONE, TWO, WWW_ONE]
const SITES_BY_ID = [ONE, WWW_ONE, TWO]
const LOST_REQUIRED = "so account sync, AniList and the official sources do not work"

// Compiling the background and the whole page takes a busy PC longer than one test may take.
beforeAll(async () => {
    permissions = fakePermissions("chromium", [REQUIRED])
    stored = {}
    await siteBackground()
    await import("../entrypoints/app/App.svelte")
}, 180_000)

beforeEach(() => {
    vi.restoreAllMocks()
    vi.clearAllMocks()
    vi.spyOn(console, "warn").mockImplementation(() => undefined)
    stored = {}
})

describe("turning Detect on all sites off in Chromium", { timeout: 30_000 }, () => {
    beforeEach(() => useWithTwoSites("chromium"))

    it("keeps the followed sites and asks once for the access the extension always needs", async () => {
        const page = await openPage()
        expect(page.text()).toContain("When you turn this off, your browser asks once more")
        await page.turn(false)

        expect(held()).toEqual([REQUIRED, ...SITES].sort())
        expect(permissions.prompts).toEqual([[REQUIRED]])
        expect(page.isOn()).toBe(false)
        expect(page.text()).not.toContain("lost access")
    })

    it("never says meanwhile that a site lost its access, however long the browser takes", async () => {
        const page = await openPage()
        const turns = async (count: number) => {
            for (let i = 0; i < count; i++) await new Promise(resolve => setImmediate(resolve))
        }
        for (const name of ["contains", "getAll", "remove"] as const) {
            const act = permissions.api[name].getMockImplementation() as (asked?: unknown) => Promise<unknown>
            permissions.api[name].mockImplementation((async (asked?: unknown) => {
                await turns(5)
                return act(asked)
            }) as never)
        }
        const said = new Set<string>()
        let turning = true
        const listening = (async () => {
            for (; turning; await turns(1)) said.add(/\d+ sites? you follow lost access/.exec(page.text())?.[0] ?? "")
        })()
        await page.turn(false)
        await page.settle()
        turning = false
        await listening

        expect(page.isOn()).toBe(false)
        expect(held()).toEqual([REQUIRED, ...SITES].sort())
        expect([...said]).toEqual([""])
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

    it("asks for no site the reader takes back after the click ran out, and keeps an earlier notice", async () => {
        await background.follow("three.example", { chosen: false })
        permissions.allow(...SITES)
        await background.worker.approvals.noteSiteAccess()
        const earlier = { followed: [THREE], requiredHidden: true }
        stored["siteAccessNotice"] = earlier
        const page = await openPage()
        permissions.state.clickIsStale = true
        await page.turn(false)
        expect(page.isOn()).toBe(true)
        expect(stored["siteAccessNotice"]).toEqual(earlier)

        permissions.state.clickIsStale = false
        permissions.change(now => [ALL, ...SITES].forEach(origin => now.delete(origin)))
        await page.settle()
        expect(page.text()).toContain("1 site you follow lost access: three.example.")
        await page.turn(true)
        await page.turn(false)
        expect(held()).toEqual([REQUIRED])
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

describe("sites a Chromium page lost when it was closed halfway", { timeout: 30_000 }, () => {
    it.each([
        ["chosen while all sites were allowed", true],
        ["with only an access of its own, from before choices were recorded", false]
    ])("come back when the switch is turned on and off again: a site %s", async (_name, chosen) => {
        await use("chromium")
        permissions.allow(TWO)
        await background.follow("two.example", { chosen })
        stored["siteAccessNotice"] = { followed: [TWO], requiredHidden: false }
        permissions.held.clear()
        await background.restart()
        const page = await openPage()
        expect(page.text()).toContain("1 site you follow lost access: two.example.")

        await page.turn(true)
        await page.turn(false)
        expect(held()).toEqual([REQUIRED, TWO])
        expect(page.text()).not.toContain("lost access")
    })
})

describe("turning Detect on all sites on", { timeout: 30_000 }, () => {
    const DENIED = "Access wasn't given, so nothing changed."

    it.each(["chromium", "firefox"] as const)(
        "says so when the prompt is refused, until it is allowed: %s",
        async kind => {
            await use(kind)
            permissions = fakePermissions(kind, [REQUIRED])
            const page = await openPage()
            expect(page.text()).not.toContain(DENIED)

            permissions.state.answer = false
            await page.turn(true)
            expect(page.isOn()).toBe(false)
            expect(held()).toEqual([REQUIRED])
            expect(page.text()).toContain(DENIED)

            permissions.state.answer = true
            await page.turn(true)
            expect(page.isOn()).toBe(true)
            expect(page.text()).not.toContain(DENIED)

            await page.turn(false)
            expect(page.isOn()).toBe(false)
            expect(page.text()).not.toContain(DENIED)
        }
    )
})

describe("turning Detect on all sites off in Firefox", { timeout: 30_000 }, () => {
    beforeEach(() => useWithTwoSites("firefox"))

    it("says beforehand how many sites lose access, and lists and counts them at once", async () => {
        permissions.allow(ONE, WWW_ONE)
        await background.follow("three.example")
        const page = await openPage()
        expect(page.text()).toContain("When you turn this off, 2 sites you follow lose access until you allow them")
        await page.turn(false)

        expect(held()).toEqual([REQUIRED, ONE, WWW_ONE].sort())
        expect(permissions.prompts).toEqual([])
        expect(page.isOn()).toBe(false)
        expect(page.text()).toContain("2 sites you follow lost access: three.example, two.example.")
        expect(page.text()).not.toContain("When you turn this off")

        await page.click("Allow them again")
        expect(permissions.prompts).toEqual([[THREE, TWO]])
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
        await page.removeSite("two.example")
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

    it("still lists a lost site when the switch is turned on and off again after the background restarted", async () => {
        await (await openPage()).turn(false)
        await background.restart()
        const page = await openPage()
        await page.turn(true)
        expect(page.text()).toContain("When you turn this off, 2 sites you follow lose access")
        await page.turn(false)

        expect(held()).toEqual([REQUIRED])
        expect(page.text()).toContain("2 sites you follow lost access: one.example, two.example.")
    })

    it("keeps the list when a second page turns the switch off too", async () => {
        const { turnOffAllSites, lostAccess } = await import("./features/sources/detect-all-sites")
        await Promise.all([turnOffAllSites(), turnOffAllSites()])
        expect(await turnOffAllSites()).toBe("off")
        expect((await lostAccess()).followed).toEqual(SITES_BY_ID)
    })

    it.each(["Library", "Settings"] as const)(
        "clears the Library's own notice once the site is allowed again in %s after a restart",
        async section => {
            await background.worker.db.manga.put({
                id: "two.example:demo",
                title: "Demo",
                normalizedTitle: "demo",
                sourceId: "two.example",
                sourceMangaId: "demo",
                sourceUrl: "https://two.example/manga/demo",
                mangaUrl: "https://two.example/manga/demo",
                dateAdded: 1,
                lastReadAt: 1
            } as never)
            await (await openPage()).turn(false)
            await background.restart()
            const page = await openPage("Library")
            expect(page.text()).toContain("1 site in your library needs access")
            if (section === "Settings") await page.go(section)
            await page.click("Allow them again")
            await page.go("Library")

            expect(held()).toContain(TWO)
            expect(page.text()).not.toContain("lost access")
            expect(page.text()).not.toContain("needs access")
        }
    )

    it("asks once when the button is pressed again while the prompt is open", async () => {
        const page = await openPage()
        await page.turn(false)
        permissions.state.answer = "never"
        await page.click("Allow them again")
        await page.click("Allow them again")
        expect(permissions.prompts).toHaveLength(1)
    })

    it("stays closed when it was closed while being worked out again", async () => {
        await (await openPage()).turn(false)
        permissions.allow(TWO)
        const { lostAccess, dismissLostAccess } = await import("./features/sources/detect-all-sites")
        const answer = sendMessage.getMockImplementation()!
        let reply!: () => void
        sendMessage.mockImplementationOnce(async request => {
            await new Promise<void>(resolve => (reply = resolve))
            return answer(request)
        })
        const working = lostAccess()
        await vi.waitFor(() => expect(reply).toBeDefined())
        await dismissLostAccess("followed")
        reply()

        expect((await working).followed).toEqual([])
        expect((await lostAccess()).followed).toEqual([])
    })

    it("does not call access the user took back in the browser settings lost", async () => {
        permissions.held.clear()
        expect((await openPage()).text()).not.toContain("lost access")
    })
})

describe.each<[PermissionBrowser]>([["chromium"], ["firefox"]])(
    "access the reader took back in the browser settings: %s",
    { timeout: 30_000 },
    kind => {
        const settled = () => background.worker.approvals.noteSiteAccess()

        beforeEach(async () => {
            await use(kind)
            await background.follow("two.example")
        })

        it.each([
            ["seen as it happened", false],
            ["seen at the next start", true]
        ])("stays away and is not asked for when the switch goes on and off: %s", async (_name, asleep) => {
            permissions.allow(TWO)
            permissions.change(now => now.delete(ALL))
            await settled()
            if (asleep) permissions.held.delete(TWO)
            else permissions.change(now => now.delete(TWO))
            await background.restart()
            const page = await openPage()
            expect(page.text()).not.toContain("lost access")
            await page.turn(true)
            await page.turn(false)

            expect(held()).toEqual([REQUIRED])
            expect(page.text()).not.toContain("lost access")
            expect(permissions.prompts.flat()).not.toContain(TWO)
        })

        it("stays away when it was taken back together with all sites, in one change or two", async () => {
            await background.follow("one.example")
            permissions.allow(ONE, TWO)
            await settled()
            permissions.change(now => now.delete(ALL))
            await settled()
            permissions.change(now => now.delete(TWO))
            permissions.change(now => now.delete(ONE))
            await settled()
            const page = await openPage()
            await page.turn(true)
            await page.turn(false)
            expect(held()).toEqual([REQUIRED])
            expect(page.text()).not.toContain("lost access")
        })

        it("is dropped from the notice of an earlier switch-off", async () => {
            permissions.allow(TWO)
            await settled()
            stored["siteAccessNotice"] = { followed: [ONE, TWO], requiredHidden: true }
            permissions.held.delete(ALL)
            await settled()
            permissions.change(now => now.delete(TWO))
            await settled()
            expect(stored["siteAccessNotice"]).toEqual({ followed: [ONE], requiredHidden: true })
        })

        it("is not taken back when the reader allowed the site's subdomains instead", async () => {
            permissions.allow(TWO)
            permissions.held.delete(ALL)
            await settled()
            permissions.change(now => {
                now.add("https://*.two.example/*")
                now.delete(TWO)
            })
            await settled()
            await background.restart()
            expect(background.worker.arch.isProfileSource("two.example")).toBe(true)
            expect(await background.answer({ type: "source:host-origins", of: "followed" } as never)).toEqual({
                ok: true,
                data: [TWO]
            })
        })

        it("is on again once the reader turns the site on", async () => {
            permissions.allow(TWO)
            permissions.held.delete(ALL)
            await settled()
            permissions.change(now => now.delete(TWO))
            await settled()
            permissions.change(now => now.add(TWO))
            expect(
                await background.answer({ type: "fixit:enable-site", sourceId: "two.example" } as never)
            ).toMatchObject({ data: { enabled: true } })
            permissions.allow(ALL)
            await settled()
            expect(await background.answer({ type: "source:host-origins", of: "followed" } as never)).toEqual({
                ok: true,
                data: [TWO]
            })
        })

        it("stays away from a lost site that was removed and came back from a backup while the switch is on", async () => {
            stored["siteAccessNotice"] = { followed: [TWO], requiredHidden: true }
            permissions.change(now => now.delete(ALL))
            await settled()
            const page = await openPage()
            expect(page.text()).toContain("1 site you follow lost access: two.example.")
            await page.turn(true)
            await page.removeSite("two.example")
            await background.follow("two.example", { chosen: false })
            for (let round = 0; round < 2; round++) {
                await page.turn(false)
                expect(page.isOn()).toBe(false)
                expect(held()).toEqual([REQUIRED])
                expect(page.text()).not.toContain("lost access")
                await page.turn(true)
            }
            expect(permissions.prompts.flat()).not.toContain(TWO)
        })

        // What an older version leaves behind for a site it lost, and for one the reader took back.
        it("is only listed, never given back unasked, when it went before this version kept a record", async () => {
            const { setProtected } = background.worker.protectedStore
            permissions.held.delete(ALL)
            await setProtected("seenSiteAccess", undefined)
            await background.restart()
            const page = await openPage()
            for (let round = 0; round < 2; round++) {
                await page.turn(true)
                await background.restart()
                await page.turn(false)
                expect(held()).toEqual([REQUIRED])
                expect(page.text()).toContain("1 site you follow lost access: two.example.")
            }
            await page.click("Allow them again")
            expect(held()).toEqual([REQUIRED, TWO])
            expect(page.text()).not.toContain("lost access")
        })
    }
)

describe.each<[PermissionBrowser]>([["chromium"], ["firefox"]])(
    "a site whose turn-on from the popup fails after it was recorded as chosen: %s",
    { timeout: 30_000 },
    kind => {
        const chosen = () => background.worker.protectedStore.getProtected("approvedSiteOrigins")

        // The popup was just given the access, and the turn-on stops where the stored site is read again.
        async function failingTurnOn() {
            await use(kind)
            await background.follow("two.example", { chosen: false })
            permissions.held.delete(ALL)
            await background.restart()
            permissions.change(now => now.add(TWO))
            let fail!: () => void
            const late = new Promise<never>((_, reject) => (fail = () => reject(new Error("busy"))))
            const read = vi.spyOn(background.worker.db.archProfiles, "get").mockReturnValueOnce(late as never)
            const answer = background.answer({
                type: "source:turn-on",
                url: "https://two.example/manga/demo/chapter-1",
                grantedOrigins: [TWO]
            } as never)
            await vi.waitFor(() => expect(read).toHaveBeenCalled())
            expect(await chosen()).toEqual([TWO])
            return async () => {
                fail()
                expect(await answer).toMatchObject({ ok: false })
                await background.worker.approvals.noteSiteAccess()
            }
        }

        it("is not chosen any more, and stays away when the switch goes on and off", async () => {
            await (
                await failingTurnOn()
            )()
            expect(held()).toEqual([REQUIRED])
            expect(await chosen()).toEqual([])

            const page = await openPage()
            await page.turn(true)
            await page.turn(false)
            expect(held()).toEqual([REQUIRED])
            expect(page.text()).not.toContain("lost access")
            expect(permissions.prompts.flat()).not.toContain(TWO)
        })

        it("stays chosen and keeps its access when it was turned on from the library meanwhile", async () => {
            const fail = await failingTurnOn()
            expect(
                await background.answer({ type: "fixit:enable-site", sourceId: "two.example" } as never)
            ).toMatchObject({ data: { enabled: true } })
            await fail()
            expect(held()).toEqual([REQUIRED, TWO])
            expect(await chosen()).toEqual([TWO])

            const page = await openPage()
            await page.turn(true)
            await page.turn(false)
            expect(held()).toEqual([REQUIRED, TWO])
            expect(page.text()).not.toContain("lost access")
        })
    }
)

describe.each<[PermissionBrowser]>([["chromium"], ["firefox"]])(
    "turning Detect on all sites off in either browser: %s",
    { timeout: 30_000 },
    kind => {
        beforeEach(() => use(kind))

        it("changes nothing and says so when the followed sites cannot be read, and works once they can", async () => {
            const unreadable = sitesCannotBeRead()
            const page = await openPage()
            await page.turn(false)
            expect(permissions.api.remove).not.toHaveBeenCalled()
            expect(held()).toEqual([ALL, REQUIRED].sort())
            expect(page.isOn()).toBe(true)
            expect(page.text()).toContain("left on because the sites you follow could not be checked")

            unreadable.mockRestore()
            await page.turn(false)
            expect(page.isOn()).toBe(false)
            expect(page.text()).not.toContain("left on")
        })

        it("changes nothing and says so when the record of the reader's choices cannot be read", async () => {
            await background.follow("two.example")
            const page = await openPage()
            const get = IDBObjectStore.prototype.get
            vi.spyOn(IDBObjectStore.prototype, "get").mockImplementation(function (this: IDBObjectStore, key) {
                if (this.name === "kv") throw new Error("Internal error opening backing store")
                return get.call(this, key as IDBValidKey)
            })
            await page.turn(false)
            expect(permissions.api.remove).not.toHaveBeenCalled()
            expect(page.isOn()).toBe(true)
            expect(page.text()).toContain("left on because the sites you follow could not be checked")
        })

        it("can be used again, and says why it was left on, when the stored sites never answer", async () => {
            const page = await openPage()
            vi.spyOn(background.worker.db.archProfiles, "toArray").mockReturnValue(
                new Promise(() => undefined) as never
            )
            const control = () => document.querySelector<HTMLInputElement>('input[aria-label="Detect on all sites"]')!
            await page.turn(false)
            expect(control().disabled).toBe(true)
            await new Promise(resolve => setTimeout(resolve, 5100))
            await page.settle()
            expect(control().disabled).toBe(false)
            expect(page.isOn()).toBe(true)
            expect(permissions.api.remove).not.toHaveBeenCalled()
            expect(page.text()).toContain("left on because the sites you follow could not be checked")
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

        it("lists the followed sites once the reader removes the access the browser kept", async () => {
            await background.follow("two.example")
            permissions.state.removeFails = true
            const page = await openPage()
            await page.turn(false)
            permissions.change(now => [ALL, TWO].forEach(origin => now.delete(origin)))
            await page.settle()
            expect(page.isOn()).toBe(false)
            expect(page.text()).toContain("1 site you follow lost access: two.example.")
        })

        it("can be turned off with a damaged record of the access held, as if there was none", async () => {
            await background.follow("two.example")
            await background.worker.protectedStore.setProtected("seenSiteAccess", { allSites: true })
            await background.restart()
            const page = await openPage()
            await page.turn(false)
            expect(held()).toEqual([REQUIRED])
            expect(page.isOn()).toBe(false)
            expect(page.text()).toContain("1 site you follow lost access: two.example.")
        })

        it("counts a site followed since the page was opened", async () => {
            await background.follow("one.example")
            const page = await openPage()
            await background.follow("two.example")
            await page.turn(false)
            if (kind === "chromium") expect(held()).toEqual([REQUIRED, ONE, TWO].sort())
            else expect(page.text()).toContain("2 sites you follow lost access: one.example, two.example.")
        })

        it("says nothing about followed sites when none is followed", async () => {
            const page = await openPage()
            await page.turn(false)
            expect(held()).toEqual([REQUIRED])
            expect(page.isOn()).toBe(false)
            expect(page.text()).not.toContain("lost access")
        })

        it("has removed nothing when the page is closed before the followed sites were read", async () => {
            const page = await openPage()
            const answer = sendMessage.getMockImplementation()!
            sendMessage.mockImplementation(request =>
                request.type === "source:host-origins" ? new Promise(() => undefined) : answer(request)
            )
            await page.turn(false)
            expect(permissions.api.remove).not.toHaveBeenCalled()
            expect(held()).toEqual([ALL, REQUIRED].sort())
            sendMessage.mockImplementation(answer)
        })

        it("shows the switch off once all-sites access is taken back in the browser settings", async () => {
            sitesCannotBeRead()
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
