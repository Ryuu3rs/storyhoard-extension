// "Detect on all sites" and the sites a reader follows, in shuffled orders with fixed seeds, checked after every step:
//  - a followed site never loses its access through the switch without being listed in the notice;
//  - access the reader took back, or a site they removed, never returns and is never asked for without their click;
//  - no access is held that the reader did not give;
//  - the switch stays on when the stored sites or the reader's choices cannot be read.
// The background's own handlers run, the backup restore included, over a fake database and fake permissions.
import "fake-indexeddb/auto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fakePermissions, type PermissionBrowser } from "../test-support/fake-permissions"
import { siteBackground } from "../test-support/site-background"

const ALL = "https://*/*"
const REQUIRED = "https://account.example/*"
const SITES = {
    "one.example": ["https://one.example/*"],
    "two.example": ["https://two.example/*", "https://www.two.example/*"]
} as const
type Site = keyof typeof SITES
const NAMES = Object.keys(SITES) as Site[]

let permissions: ReturnType<typeof fakePermissions>
let background: Awaited<ReturnType<typeof siteBackground>>
let stored: Record<string, unknown>
let storageFails = false
// A page that is gone never gets the answer to what it asked for.
let pageGone = false

const event = { addListener: () => undefined, removeListener: () => undefined }
const area = {
    get: async (keys: unknown) => {
        if (storageFails) throw new Error("storage is busy")
        const names = typeof keys === "string" ? [keys] : Array.isArray(keys) ? keys : Object.keys(stored)
        return structuredClone(Object.fromEntries(names.filter(n => n in stored).map(n => [n, stored[n]])))
    },
    set: async (values: Record<string, unknown>) => void Object.assign(stored, structuredClone(values)),
    remove: async (keys: string | string[]) => {
        for (const key of [keys].flat()) delete stored[key]
    }
}
vi.stubGlobal("browser", {
    runtime: {
        id: "storyhoard",
        sendMessage: (request: { type: string }) => background.answer(request),
        onMessage: event,
        getManifest: () => ({ version: "0.0.0", host_permissions: [REQUIRED] }),
        getURL: (path: string) => `chrome-extension://storyhoard/${path}`
    },
    get permissions() {
        return permissions.api
    },
    storage: { local: area, session: area, onChanged: event },
    tabs: { query: async () => [], get: async () => undefined },
    action: { setBadgeText: async () => undefined, setBadgeBackgroundColor: async () => undefined }
})
vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }))

const page = () => import("../features/sources/detect-all-sites")
const has = (origin: string) => permissions.held.has(origin)

async function settle(): Promise<void> {
    for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve))
    await background.worker.approvals.noteSiteAccess().catch(() => undefined)
}

async function clicked<T>(act: () => Promise<T>): Promise<T> {
    let result!: Promise<T>
    let done!: Promise<unknown>
    await permissions.click(
        () => {
            result = act()
            done = pageGone ? Promise.resolve() : result.then(settle, settle)
        },
        async () => void (await done)
    )
    return pageGone ? (undefined as T) : result
}

async function start(kind: PermissionBrowser): Promise<void> {
    vi.stubEnv("BROWSER", kind === "firefox" ? "firefox" : "chrome")
    stored = {}
    storageFails = pageGone = false
    permissions = fakePermissions(kind, [REQUIRED])
    const request = permissions.api.request.getMockImplementation()!
    permissions.api.request.mockImplementation(what => (pageGone ? new Promise(() => undefined) : request(what)))
    const { db } = await import("../core/db/database")
    await Promise.all(db.tables.map(table => table.clear()))
    background = await siteBackground()
    await background.worker.protectedStore.setProtected("seenSiteAccess", undefined)
}

const ask = (origins: readonly string[]) => permissions.api.request({ origins: [...origins] })
const turnOn = () => clicked(() => ask([ALL]))

// The switch in Settings, with the notice that stands beside it.
async function turnOff(): Promise<string | undefined> {
    const { turnOffAllSites, lostAccess } = await page()
    const result = await clicked(turnOffAllSites)
    if (!pageGone && !storageFails) await lostAccess()
    return result
}

async function follow(site: Site): Promise<void> {
    await clicked(() => ask(SITES[site]))
    await background.follow(site, { www: site === "two.example" })
    await settle()
}

const removeSite = async (site: Site) => {
    expect(await background.answer({ type: "source:remove", id: site } as never)).toMatchObject({ ok: true })
    await settle()
}

async function backUp(): Promise<number> {
    const { createBackup } = await import("../core/repositories/backups")
    return createBackup("auto")
}

async function restore(id: number): Promise<void> {
    const { dataSyncSettingsHandlers } = await import("../features/data-sync/data-sync-settings-handlers")
    await dataSyncSettingsHandlers["data:backup:restore"]!({ type: "data:backup:restore", id }, {} as never)
    await settle()
}

const storedSites = async () => (await background.worker.db.archProfiles.toCollection().primaryKeys()) as Site[]

// What the notice asks for, read without opening a page: opening one tidies the list.
async function listed(): Promise<string[]> {
    if (has(ALL)) return []
    const kept: string[] = (await storedSites()).flatMap(site => [...SITES[site]])
    const notice = stored["siteAccessNotice"] as { followed?: string[] } | undefined
    return (notice?.followed ?? []).filter(origin => kept.includes(origin) && !has(origin))
}

beforeEach(() => {
    vi.restoreAllMocks()
    for (const level of ["warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => undefined)
})

describe.each<[PermissionBrowser]>([["chromium"], ["firefox"]])("site access in %s", { timeout: 60_000 }, kind => {
    it("a lost site that was removed and comes back with a real backup stays without access", async () => {
        await start(kind)
        await turnOn()
        await follow("one.example")
        await follow("two.example")
        const backup = await backUp()
        const remove = permissions.api.remove.getMockImplementation()!
        permissions.api.remove.mockImplementationOnce(async what => {
            permissions.state.clickIsStale = true
            return remove(what)
        })
        await turnOff()
        permissions.state.clickIsStale = false
        expect(await listed()).toEqual([...SITES["one.example"], ...SITES["two.example"]])

        await turnOn()
        await removeSite("two.example")
        await restore(backup)
        expect(await storedSites()).toEqual(NAMES)
        const { lostAccess } = await page()
        for (let round = 0; round < 2; round++) {
            await turnOff()
            expect(has(ALL)).toBe(false)
            for (const origin of SITES["two.example"]) expect(has(origin)).toBe(false)
            expect((await lostAccess()).followed).toEqual(kind === "firefox" ? SITES["one.example"] : [])
            expect(has("https://one.example/*")).toBe(kind === "chromium")
            await background.restart()
            await turnOn()
        }
        expect(permissions.prompts.flat().filter(origin => origin.includes("two.example"))).toEqual([])
    })

    it("a lost site allowed again from its own page is not called lost once the reader takes it back", async () => {
        await start(kind)
        await turnOn()
        await follow("one.example")
        const remove = permissions.api.remove.getMockImplementation()!
        permissions.api.remove.mockImplementationOnce(async what => {
            permissions.state.clickIsStale = true
            return remove(what)
        })
        await turnOff()
        permissions.state.clickIsStale = false
        expect(await listed()).toEqual(SITES["one.example"])

        await follow("one.example")
        await turnOn()
        permissions.change(now => now.delete(ALL))
        // Firefox's settings have a switch for each, Chromium's take both at once.
        if (kind === "firefox") await settle()
        permissions.change(now => now.delete("https://one.example/*"))
        await settle()
        expect(await listed()).toEqual([])
        await turnOn()
        await turnOff()
        expect(has("https://one.example/*")).toBe(false)
    })

    it("a site removed while its repaired list is taken back stays removed", async () => {
        await start(kind)
        const rollBack = async (meanwhile: () => Promise<unknown>) => {
            await follow("one.example")
            const { arch, db } = background.worker
            const row = (await db.archProfiles.get("one.example"))!
            await db.archProfiles.put({ ...row, previousProfile: row.profile })
            const contains = permissions.api.contains.getMockImplementation()!
            permissions.api.contains.mockImplementationOnce(async what => {
                const answer = await contains(what)
                await meanwhile()
                return answer
            })
            const isBack = await arch.rollBackHealedRecipe("one.example")
            await settle()
            return [isBack, arch.isProfileSource("one.example"), has("https://one.example/*")]
        }
        expect(await rollBack(async () => {})).toEqual([true, true, true])
        expect(await rollBack(() => removeSite("one.example"))).toEqual([false, false, false])
        expect(await storedSites()).toEqual([])
    })
    it.each([1, 2, 3, 4, 5, 6])("keeps every promise in a shuffled order, seed %i", async seed => {
        await start(kind)
        let state = seed * 7919
        const pick = (below: number) => {
            state = (Math.imul(state, 1664525) + 1013904223) >>> 0
            return Math.floor((state / 2 ** 32) * below)
        }
        // yes: followed. no: removed, or its access taken back. unsure: a restore dropped it, which says neither.
        const wants: Record<Site, "yes" | "no" | "unsure"> = { "one.example": "yes", "two.example": "yes" }
        // Without access for another reason than the switch, or in a notice the reader closed.
        const excused = new Set<Site>()
        const steps: string[] = []

        await follow("one.example")
        const backups = [await backUp()]
        await follow("two.example")
        backups.push(await backUp())

        const takeBack = async (sites: readonly Site[], all: boolean) => {
            const own = sites.filter(site => SITES[site].some(has))
            const seen = pick(3) > 0
            for (const site of NAMES) if (all && !SITES[site].some(has)) excused.add(site)
            for (const site of own) wants[site] = "no"
            const gone = [...(all ? [[ALL]] : []), ...own.map(site => SITES[site])]
            for (const origins of gone) {
                if (seen) permissions.change(now => origins.forEach(origin => now.delete(origin)))
                else for (const origin of origins) permissions.held.delete(origin)
                if (seen && pick(2) === 0) await settle()
            }
            // Not seen: the browser was closed, or the extension off, meanwhile.
            if (!seen) await background.restart()
            await settle()
        }

        const actions: Record<string, () => Promise<unknown> | undefined> = {
            on: () => (has(ALL) ? undefined : turnOn().then(() => excused.clear())),
            off: () => (has(ALL) ? turnOff() : undefined),
            "off, the click runs out halfway": () => {
                if (!has(ALL)) return undefined
                const remove = permissions.api.remove.getMockImplementation()!
                permissions.api.remove.mockImplementationOnce(async what => {
                    permissions.state.clickIsStale = true
                    return remove(what)
                })
                return turnOff().finally(() => (permissions.state.clickIsStale = false))
            },
            "off, the page closes halfway": () => {
                if (!has(ALL)) return undefined
                const remove = permissions.api.remove.getMockImplementation()!
                permissions.api.remove.mockImplementationOnce(async what => {
                    pageGone = true
                    return remove(what)
                })
                return page().then(async ({ turnOffAllSites }) => {
                    await permissions.click(
                        () => void turnOffAllSites(),
                        () => vi.waitFor(() => expect(has(ALL)).toBe(false))
                    )
                    await settle()
                    pageGone = false
                })
            },
            "off, storage cannot be read": () => {
                if (!has(ALL)) return undefined
                const before = [...permissions.held]
                const which = pick(3)
                if (which === 0) storageFails = true
                const broken =
                    which === 1
                        ? vi.spyOn(background.worker.db.archProfiles, "toArray").mockRejectedValue(new Error("busy"))
                        : vi.spyOn(IDBObjectStore.prototype, "get").mockImplementation(() => {
                              throw new Error("busy")
                          })
                if (which === 0) broken.mockRestore()
                return turnOff().then(result => {
                    broken.mockRestore()
                    storageFails = false
                    expect(result).toBe("unread")
                    expect([...permissions.held]).toEqual(before)
                })
            },
            follow: () => {
                const site = NAMES[pick(2)]!
                excused.delete(site)
                wants[site] = "yes"
                return follow(site)
            },
            remove: async () => {
                const site = NAMES[pick(2)]!
                if (!(await storedSites()).includes(site)) return
                await removeSite(site)
                wants[site] = "no"
            },
            restore: async () => {
                await restore(backups[pick(backups.length)]!)
                const now = await storedSites()
                for (const site of NAMES) if (!now.includes(site) && wants[site] === "yes") wants[site] = "unsure"
            },
            // While all sites are allowed, Chromium's settings only offer to take back everything.
            "take one back": () => {
                const site = NAMES[pick(2)]!
                if (!SITES[site].some(has)) return undefined
                return kind === "chromium" && has(ALL) ? takeBack(NAMES, true) : takeBack([site], false)
            },
            "take all back": () => (has(ALL) ? takeBack(kind === "chromium" ? NAMES : [], true) : undefined),
            "open the app": () => page().then(({ lostAccess }) => lostAccess()),
            "allow them again": async () => {
                const { lostAccess } = await page()
                const { followed } = await lostAccess()
                if (followed.length === 0) return
                await clicked(() => ask(followed))
                await lostAccess()
            },
            "close the notice": async () => {
                const asked = await listed()
                for (const site of NAMES) if (SITES[site].some(origin => asked.includes(origin))) excused.add(site)
                await (await page()).dismissLostAccess("followed")
            },
            "stop the worker": () => background.restart(),
            "close the browser": () => {
                permissions.held.add(REQUIRED)
                return background.restart()
            }
        }
        const names = Object.keys(actions)

        for (let i = 0; i < 40; i++) {
            const name = names[pick(names.length)]!
            const prompted = permissions.prompts.length
            const running = actions[name]!()
            if (!running) continue
            await running
            await settle()
            steps.push(name)
            const at = `${kind}, seed ${seed}: ${steps.join(" > ")}`
            const asked = await listed()
            const kept = await storedSites()
            for (const site of NAMES) {
                for (const origin of SITES[site]) {
                    if (wants[site] === "no") {
                        expect(has(origin), `${origin} came back: ${at}`).toBe(false)
                        expect(asked, `${origin} is asked for: ${at}`).not.toContain(origin)
                    } else if (wants[site] === "yes" && kept.includes(site) && !excused.has(site)) {
                        const safe = has(ALL) || has(origin) || asked.includes(origin)
                        expect(safe, `${origin} was lost without a word: ${at}`).toBe(true)
                    }
                }
            }
            for (const origin of permissions.held)
                expect([ALL, REQUIRED, ...NAMES.flatMap(site => SITES[site])], at).toContain(origin)
            if (name.startsWith("off")) {
                for (const origins of permissions.prompts.slice(prompted)) expect(origins, at).toEqual([REQUIRED])
                if (name !== "off, storage cannot be read") expect(has(ALL), at).toBe(false)
            }
        }
        expect(steps.length).toBeGreaterThan(15)
    })
})
