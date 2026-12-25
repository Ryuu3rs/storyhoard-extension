// "Detect on all sites" is turned off by a page in several steps, and anything can happen between two of them. Whether
// a site keeps its access is decided after the last one: from what is stored then, and what the browser holds then.
import "fake-indexeddb/auto"
import { AsyncLocalStorage } from "node:async_hooks"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { fakePermissions, type PermissionBrowser } from "../test-support/fake-permissions"
import { siteBackground } from "../test-support/site-background"

const ALL = "https://*/*"
const REQUIRED = "https://account.example/*"
const ONE = "https://one.example/*"
const TWO = "https://two.example/*"
const FIVE = "https://five.example/*"
const NOTICE = "siteAccessNotice"

let kind: PermissionBrowser
let permissions: ReturnType<typeof fakePermissions>
let background: Awaited<ReturnType<typeof siteBackground>>
let stored: Record<string, unknown>
let backgroundCannotStore: (() => never) | undefined

// What a page asks of the browser, one step after another. `beforeStep` runs before each, and a page it closes gets no
// further: nothing it asks for from then on happens, not even from a timer it had set.
type Page = { closed: boolean; asking: number }
const openPage = (): Page => ({ closed: false, asking: 0 })
const inPage = new AsyncLocalStorage<Page | undefined>()
let steps: string[]
let beforeStep: ((at: number, what: string, page: Page) => Promise<"closed" | void> | void) | undefined

function step<T>(what: string, act: () => Promise<T>): Promise<T> {
    const page = inPage.getStore()
    if (!page) return act()
    const never = () => new Promise<never>(() => undefined)
    if (page.closed) return never()
    return inPage.run(undefined, async () => {
        page.asking++
        try {
            steps.push(what)
            if ((await beforeStep?.(steps.length, what, page)) === "closed") page.closed = true
            return page.closed ? never() : await act()
        } finally {
            page.asking--
        }
    })
}

// The page goes on for a while after the switch is off.
async function rests(page: Page): Promise<void> {
    do await new Promise(resolve => setImmediate(resolve))
    while (page.asking > 0)
}

const event = { addListener: () => undefined, removeListener: () => undefined }
const area = {
    get: (keys: unknown) =>
        step("get", async () => {
            const names = typeof keys === "string" ? [keys] : Array.isArray(keys) ? keys : Object.keys(stored)
            return structuredClone(Object.fromEntries(names.filter(n => n in stored).map(n => [n, stored[n]])))
        }),
    set: (values: Record<string, unknown>) => {
        if (!inPage.getStore()) backgroundCannotStore?.()
        return step("set", async () => void Object.assign(stored, structuredClone(values)))
    },
    remove: async (keys: string | string[]) => {
        for (const key of [keys].flat()) delete stored[key]
    }
}
type Asked = { origins?: string[] }
vi.stubGlobal("browser", {
    runtime: {
        id: "storyhoard",
        sendMessage: (request: { type: string; of?: string }) =>
            step(request.of ?? request.type, () => background.answer(request)),
        onMessage: event,
        getManifest: () => ({ version: "0.0.0", host_permissions: [REQUIRED] }),
        getURL: (path: string) => `chrome-extension://storyhoard/${path}`
    },
    permissions: {
        getAll: () => step("getAll", () => permissions.api.getAll()),
        contains: (asked: Asked) => step("contains", () => permissions.api.contains(asked)),
        request: (asked: Asked) => step("request", () => permissions.api.request(asked)),
        remove: (asked: Asked) => step("remove", () => permissions.api.remove(asked)),
        get onAdded() {
            return permissions.api.onAdded
        },
        get onRemoved() {
            return permissions.api.onRemoved
        }
    },
    storage: { local: area, session: area, onChanged: event },
    tabs: { query: async () => [], get: async () => undefined },
    action: { setBadgeText: async () => undefined, setBadgeBackgroundColor: async () => undefined }
})
vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }))

const page = () => import("../features/sources/detect-all-sites")
const has = (origin: string) => permissions.held.has(origin)
const asksBackground = (what: string) => ["followed", "stored", "allowed"].includes(what)
const look = () => background.worker.approvals.noteSiteAccess()
const settle = async () => {
    for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve))
    await look()
}

async function clicked<T>(act: () => Promise<T>): Promise<T> {
    permissions.state.clicked = true
    const running = act()
    if (kind === "firefox") permissions.state.clicked = false
    const result = await running
    await settle()
    permissions.state.clicked = false
    return result
}

const turnOn = () => clicked(() => permissions.api.request({ origins: [ALL] }))

async function turnOff(): Promise<string> {
    const { turnOffAllSites } = await page()
    steps = []
    const open = openPage()
    return clicked(async () => {
        const result = await inPage.run(open, turnOffAllSites)
        await rests(open)
        return result
    })
}

// The page goes no further than the first step it is closed at.
async function turnOffAndClose(closes: (at: number, what: string) => boolean): Promise<void> {
    const { turnOffAllSites } = await page()
    steps = []
    let closed!: () => void
    const gone = new Promise<string>(resolve => (closed = () => resolve("closed")))
    beforeStep = async (at, what) => {
        if (!closes(at, what)) return
        closed()
        return "closed"
    }
    await clicked(() => Promise.race([inPage.run(openPage(), turnOffAllSites), gone]))
    beforeStep = undefined
}

// The sites the notice asks for.
const asked = async () => (await (await page()).lostAccess()).followed

// The reader takes access back in the browser's own settings. Chromium's take all sites and the site at once.
async function takeBack(...origins: string[]): Promise<void> {
    if (kind === "chromium") permissions.change(now => origins.forEach(origin => now.delete(origin)))
    else for (const origin of origins) permissions.change(now => now.delete(origin))
    await settle()
}

// The reader's click on a site gives it access of its own, which Firefox does not store while all sites are allowed.
function allowSite(origin: string): void {
    if (kind === "chromium" || !has(ALL)) permissions.allow(origin)
}

// The reader follows a site read through all sites and one with access of its own, and all sites are allowed.
async function start(): Promise<void> {
    beforeStep = undefined
    backgroundCannotStore = undefined
    stored = {}
    const { worker } = background
    permissions.held.clear()
    permissions.prompts.length = 0
    Object.assign(permissions.state, { answer: true, removeFails: false, clicked: false, clickIsStale: false })
    await Promise.all([worker.db.archProfiles.clear(), worker.protectedStore.setProtected("seenSiteAccess", undefined)])
    await worker.protectedStore.setProtected("approvedSiteOrigins", [])
    permissions.allow(REQUIRED, ALL, TWO)
    await background.follow("one.example")
    await background.follow("two.example")
}

describe.each<[PermissionBrowser]>([["chromium"], ["firefox"]])(
    "all sites turned off in %s",
    { timeout: 60_000 },
    on => {
        beforeAll(async () => {
            kind = on
            vi.stubEnv("BROWSER", kind === "firefox" ? "firefox" : "chrome")
            permissions = fakePermissions(kind, [REQUIRED])
            stored = {}
            background = await siteBackground()
        }, 120_000)
        beforeEach(async () => {
            for (const level of ["warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => undefined)
            await start()
        })
        afterEach(() => vi.useRealTimers())

        // Runs `change` before the first step of the switch-off, then before the second, and so on.
        async function atEachStep(change: () => Promise<unknown>, check: (at: string) => Promise<void>): Promise<void> {
            for (let at = 1; ; at++) {
                await start()
                let done = false
                beforeStep = async now => {
                    if (now !== at) return
                    await change()
                    done = true
                }
                expect(await turnOff()).toBe("off")
                if (done) await check(`before step ${at}: ${steps.join(", ")}`)
                else if (steps.length < at) break
            }
            expect(steps.length).toBeGreaterThan(5)
        }
        const safe = async (origin: string) => has(origin) || (await asked()).includes(origin)

        it("keeps or lists a site followed at any moment of it", async () => {
            await atEachStep(
                async () => {
                    allowSite("https://three.example/*")
                    await background.follow("three.example")
                },
                async at => {
                    for (const site of ["one", "two", "three"]) {
                        const origin = `https://${site}.example/*`
                        // Chromium gives every one back without a prompt.
                        if (kind === "chromium") expect(has(origin), `${origin} ${at}`).toBe(true)
                        else expect(await safe(origin), `${origin} ${at}`).toBe(true)
                    }
                    expect(permissions.prompts.flat().filter(origin => origin !== REQUIRED)).toEqual([])
                }
            )
        })

        it("lists a site whose access it took before the site was recorded as followed", async () => {
            await atEachStep(
                async () => allowSite("https://three.example/*"),
                async at => {
                    // The switch was off already when the reader allowed the site.
                    if (has("https://three.example/*")) return
                    await background.follow("three.example")
                    expect(await asked(), at).toContain("https://three.example/*")
                }
            )
        })

        it("neither keeps nor lists a site removed from the library meanwhile", async () => {
            await atEachStep(
                () => background.answer({ type: "source:remove", id: "two.example" } as never),
                async at => {
                    expect(has(TWO), at).toBe(false)
                    expect(await asked(), at).not.toContain(TWO)
                    expect(await safe(ONE), at).toBe(true)
                }
            )
        })

        // An older backup does not take back the reader's choice of a site it leaves out.
        it.each(["at once", "before the page goes on"])(
            "neither keeps nor lists a site that a restored backup took out of the library, when the background looks %s",
            async when => {
                await background.answer({ type: "source:remove", id: "two.example" } as never)
                const { createBackup } = await import("../core/repositories/backups")
                const id = await createBackup("auto")
                await background.follow("two.example")
                const { dataSyncSettingsHandlers } = await import("../features/data-sync/data-sync-settings-handlers")
                await dataSyncSettingsHandlers["data:backup:restore"]!({ type: "data:backup:restore", id }, {} as never)
                expect(await background.worker.db.archProfiles.toCollection().primaryKeys()).toEqual(["one.example"])

                if (when !== "at once") beforeStep = look
                permissions.api.request.mockClear()
                expect(await turnOff()).toBe("off")
                expect(permissions.api.request.mock.calls.flatMap(([asked]) => asked?.origins ?? [])).not.toContain(TWO)
                expect(has(TWO)).toBe(false)
                expect(await asked()).not.toContain(TWO)
                expect(await safe(ONE)).toBe(true)
            }
        )

        it("does not list a site that was off all along, because only one of its addresses was chosen", async () => {
            const { protectedStore } = background.worker
            await background.follow("five.example", { www: true, chosen: false })
            // As a version before the record of the access seen left it.
            await protectedStore.setProtected("approvedSiteOrigins", [ONE, TWO, FIVE])
            await protectedStore.setProtected("seenSiteAccess", undefined)
            await background.restart()
            await turnOff()
            expect(has(FIVE)).toBe(false)
            expect(await asked()).not.toContain(FIVE)
            expect(await safe(ONE)).toBe(true)
        })

        it("keeps or lists every site when two pages turn it off at once, whichever is slower", async () => {
            const { turnOffAllSites } = await page()
            let waited = 0
            for (let at = 1; ; at++) {
                await start()
                const slow = openPage()
                let slowSteps = 0
                let goOn!: () => void
                const otherIsDone = new Promise<void>(resolve => (goOn = resolve))
                let waits!: () => void
                const waiting = new Promise<boolean>(resolve => (waits = () => resolve(true)))
                beforeStep = async (_at, _what, page) => {
                    if (page !== slow || ++slowSteps !== at) return
                    waits()
                    await otherIsDone
                }
                permissions.state.clicked = kind === "chromium"
                const slowIsOff = inPage.run(slow, turnOffAllSites)
                if (!(await Promise.race([waiting, slowIsOff.then(() => false)]))) break
                waited = at
                const other = openPage()
                expect(await inPage.run(other, turnOffAllSites)).toBe("off")
                await rests(other)
                await settle()
                goOn()
                expect(await slowIsOff).toBe("off")
                await rests(slow)
                await settle()
                permissions.state.clicked = false
                for (const origin of [ONE, TWO]) expect(await safe(origin), `${origin} step ${at}`).toBe(true)
            }
            expect(waited).toBeGreaterThan(5)
        })

        // Chromium's settings only offer to take back all of it.
        it.runIf(on === "firefox")(
            "does not list a site whose own access the reader takes back meanwhile",
            async () => {
                await atEachStep(
                    () => takeBack(TWO),
                    async at => {
                        expect(has(TWO), at).toBe(false)
                        expect(await asked(), at).toEqual([ONE])
                    }
                )
            }
        )

        it("never lists what a switch-off that took nothing was about to take, nor loses what one took", async () => {
            let untouched = 0
            for (let at = 1; ; at++) {
                await start()
                await turnOffAndClose(now => now === at)
                if (steps.length < at) break
                const where = `closed at step ${at}: ${steps.join(", ")}`
                if (!has(ALL)) {
                    for (const origin of [ONE, TWO]) expect(await safe(origin), `${origin} ${where}`).toBe(true)
                    continue
                }
                untouched++
                vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 120_000 })
                await look()
                await takeBack(ALL, ONE, TWO)
                expect(await asked(), where).toEqual([])
                await turnOn()
                await turnOff()
                expect(has(TWO), where).toBe(false)
                expect(await asked(), where).not.toContain(TWO)
                vi.useRealTimers()
            }
            expect(untouched).toBeGreaterThan(3)
            expect(steps.length).toBeGreaterThan(untouched)
        })

        // Chromium counts a click for five seconds, and only two answers of the background come before the removal.
        it.runIf(on === "chromium")("gives the sites back within the click when the background is slow", async () => {
            let ms = 0
            beforeStep = (_at, what) => {
                if (asksBackground(what)) ms += 2400
                permissions.state.clickIsStale = ms > 5000
            }
            expect(await turnOff()).toBe("off")
            expect(ms).toBeGreaterThan(5000)
            expect([has(ONE), has(TWO)]).toEqual([true, true])
            expect(await asked()).toEqual([])
        })

        it.runIf(on === "chromium")("gives the sites back when the background stops answering", async () => {
            beforeStep = (_at, what) =>
                steps.includes("remove") && asksBackground(what) ? new Promise(() => undefined) : undefined
            const { turnOffAllSites } = await page()
            steps = []
            expect(await clicked(() => inPage.run(openPage(), turnOffAllSites))).toBe("off")
            expect([has(ONE), has(TWO)]).toEqual([true, true])
        })

        it.runIf(on === "chromium")(
            "has given the sites back when the page is closed before the next answer",
            async () => {
                await turnOffAndClose((_at, what) => steps.includes("remove") && asksBackground(what))
                expect([has(ALL), has(ONE), has(TWO)]).toEqual([false, true, true])
                expect(await asked()).toEqual([])
            }
        )

        it("puts an earlier notice back when the page was closed before it took anything", async () => {
            const earlier = { followed: ["https://three.example/*"], requiredHidden: true }
            await background.follow("three.example", { chosen: false })
            stored[NOTICE] = earlier
            await turnOffAndClose((_at, what) => what === "remove")
            expect(has(ALL)).toBe(true)

            // One that may still be running is left alone.
            await look()
            expect(stored[NOTICE]).not.toEqual(earlier)
            vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 120_000 })
            await look()
            expect(stored[NOTICE]).toEqual(earlier)
        })

        it("keeps or lists a site when nobody looked before all sites were allowed again", async () => {
            permissions.api.remove.mockImplementationOnce(async () => {
                // The browser tells nobody, and the page is closed.
                for (const origin of kind === "chromium" ? [...permissions.held] : [ALL])
                    permissions.held.delete(origin)
                return new Promise<never>(() => undefined)
            })
            const { turnOffAllSites } = await page()
            await clickedAndLeft(turnOffAllSites)
            expect(has(ALL)).toBe(false)
            await turnOn()
            await turnOff()
            for (const origin of [ONE, TWO]) expect(await safe(origin), origin).toBe(true)
            if (kind === "chromium") expect(has(TWO)).toBe(true)
        })
        async function clickedAndLeft(act: () => Promise<unknown>): Promise<void> {
            permissions.state.clicked = true
            void act()
            if (kind === "firefox") permissions.state.clicked = false
            await vi.waitFor(() => expect(has(ALL)).toBe(false))
            permissions.state.clicked = false
        }

        it.each(["the list", "what it saw"])(
            "loses no site when the background cannot store %s at first",
            async what => {
                const fails = (): never => {
                    throw new Error("busy")
                }
                beforeStep = (_at, now) => {
                    if (now !== "remove") return
                    // The click no longer counts either, so nothing is given back.
                    permissions.state.clickIsStale = true
                    if (what === "the list") backgroundCannotStore = fails
                    else vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(fails)
                }
                const { turnOffAllSites } = await page()
                permissions.state.clicked = true
                const off = inPage.run(openPage(), turnOffAllSites)
                if (kind === "firefox") permissions.state.clicked = false
                expect(await off).toBe("off")
                await expect(look()).rejects.toThrow("busy")

                backgroundCannotStore = undefined
                vi.mocked(IDBObjectStore.prototype.put).mockRestore?.()
                await look()
                for (const origin of [ONE, TWO]) expect(await safe(origin), origin).toBe(true)
                await background.restart()
                await look()
                for (const origin of [ONE, TWO]) expect(await safe(origin), origin).toBe(true)
            }
        )

        it("no longer lists a site that has its access again, also when no page was open to see it", async () => {
            await turnOff()
            permissions.allow(ONE, TWO)
            await look()
            await turnOn()
            await takeBack(ALL, ONE, TWO)
            expect(await asked()).toEqual([])
            await turnOn()
            await turnOff()
            expect([has(ONE), has(TWO)]).toEqual([false, false])
            expect(await asked()).toEqual([])
        })

        it("tells a site's own access the reader took back from what goes with all sites, when the browser kept it", async () => {
            permissions.state.removeFails = true
            expect(await turnOff()).toBe("refused")
            await takeBack(ALL, ONE, TWO)
            // Chromium takes the site's own access along with all sites, Firefox does not.
            expect((await asked()).includes(TWO)).toBe(kind === "chromium")
            expect(await asked()).toContain(ONE)
        })
    }
)
