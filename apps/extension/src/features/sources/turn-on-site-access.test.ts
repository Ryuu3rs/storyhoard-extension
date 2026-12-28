import "fake-indexeddb/auto"
import { sourceRegistry } from "@amr/sources"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import type { HandlerContext } from "../../background/handler-types"
import { db } from "../../core/db/database"
import { _resetProtectedStoreForTests } from "../../core/protected-store"
import { putArchProfile } from "../../core/repositories/sources"
import { storageReturnsCopies } from "../../test-support/fake-storage"

// Only a site this build came with may read images from another host.
const cameWithBuild = vi.hoisted(() => new Set<string>())
vi.mock("./seed-profiles", async importOriginal => ({
    ...(await importOriginal<typeof import("./seed-profiles")>()),
    loadSeedProfiles: () => new Map(),
    isCommittedSeedProfile: (profile: { id: string }) => cameWithBuild.has(profile.id),
    seedIsBundled: () => cameWithBuild.size > 0
}))
vi.mock("../updates/chapter-cache", async importOriginal => ({
    ...(await importOriginal<typeof import("../updates/chapter-cache")>()),
    scheduleChapterListRefresh: vi.fn()
}))
vi.mock("../../settings", () => ({ getSettings: async () => ({ language: "en" }) }))
vi.mock("../on-page/panel-injection", () => ({ injectPanelForTab: vi.fn().mockResolvedValue(true) }))
const captureChapter = vi.fn(async () => undefined)
vi.mock("../on-page/capture", async importOriginal => ({
    ...(await importOriginal<typeof import("../on-page/capture")>()),
    captureChapter
}))

storageReturnsCopies()
const HOST = "reader.example"
const BARE = `https://${HOST}/*`
const WWW = `https://www.${HOST}/*`
const IMAGES = "https://images.example/*"
const CHAPTER = `https://${HOST}/manga/demo-title/chapter-3`
const WWW_CHAPTER = `https://www.${HOST}/manga/demo-title/chapter-3`

let held: Set<string>
const permissions = {
    contains: vi.fn(async ({ origins }: { origins: string[] }) => origins.every(origin => held.has(origin))),
    getAll: vi.fn(async () => ({ origins: [...held] })),
    request: vi.fn(async () => true),
    remove: vi.fn(async ({ origins }: { origins: string[] }) => {
        for (const origin of origins) held.delete(origin)
        return true
    })
}
vi.stubGlobal("browser", {
    permissions,
    tabs: { get: vi.fn(async () => undefined), query: vi.fn(async () => []) },
    storage: fakeBrowser.storage,
    runtime: {
        id: "amr-id",
        getURL: (p: string) => `chrome-extension://amr-id/${p}`,
        getManifest: () => ({ host_permissions: [] })
    },
    action: { setBadgeText: vi.fn(async () => undefined), setBadgeBackgroundColor: vi.fn(async () => undefined) }
})

const { addSourceHandlers, detectSource } = await import("./add-source-handlers")
const archSources = await import("./arch-sources")
const { fixItHandlers } = await import("./fix-it-handlers")
const { completeSiteGrant } = await import("./site-grant")
const { SITE_GRANT_INTENT_KEY } = await import("./site-grant-intent")
const { beginUserSourcesInit } = await import("../../background/user-sources-ready")

const fromPopup = { sender: { url: "chrome-extension://amr-id/popup.html" } } as unknown as HandlerContext

async function storeSite(host: string, origins: string[], imageOrigins: string[] = []): Promise<void> {
    const profile = {
        profileFormat: 2,
        id: host,
        name: "Added Site",
        engine: "generic",
        origin: `https://${host}`,
        domains: origins.map(origin => new URL(origin.replace("/*", "/")).hostname),
        languages: ["en"],
        capabilities: ["chapters", "manga"],
        requestRateLimit: { requests: 3, intervalMs: 1000 },
        origins,
        ...(imageOrigins.length > 0 ? { imageOrigins } : {}),
        match: { manga: "^/manga/([^/]+)/?$", chapter: "^/manga/([^/]+)/chapter-([0-9.]+)/?$" },
        series: { titlePattern: "<title>(?<title>[^<]+)</title>" },
        list: { itemPattern: 'href="(?<chapterUrl>/manga/{slug}/chapter-(?<chapterNumber>[0-9.]+))"' }
    }
    if (imageOrigins.length > 0) cameWithBuild.add(host)
    await putArchProfile(host, profile, imageOrigins.length > 0 ? "seed" : "user")
    for (const origin of [...origins, ...imageOrigins]) held.add(origin)
    await archSources.resyncStoredArchProfiles()
    expect(archSources.isProfileSource(host)).toBe(true)
}

// The popup's click: what the page in front needs, what of it was held, and the browser's grant.
async function clickTurnOn(url: string) {
    const detected = await detectSource({ url })
    if (detected.status !== "off") throw new Error(`expected a switched-off site, got ${detected.status}`)
    const origins = detected.permissionOrigins
    const granted = origins.filter(origin => !held.has(origin))
    for (const origin of origins) held.add(origin)
    return { origins, granted }
}

async function turnOn(url: string, grantedOrigins: string[]): Promise<{ ok: boolean; reason?: string }> {
    return (await addSourceHandlers["source:turn-on"]!({ type: "source:turn-on", url, grantedOrigins }, fromPopup)) as {
        ok: boolean
        reason?: string
    }
}

async function finishHandOff(url: string, origins: string[], granted: string[]): Promise<boolean> {
    await browser.storage.local.set({
        [SITE_GRANT_INTENT_KEY]: { kind: "turn-on", url, origins, granted, at: Date.now() }
    })
    return completeSiteGrant(granted)
}

beforeEach(async () => {
    vi.restoreAllMocks()
    vi.clearAllMocks()
    vi.spyOn(console, "warn").mockImplementation(() => undefined)
    held = new Set()
    cameWithBuild.clear()
    fakeBrowser.reset()
    await _resetProtectedStoreForTests()
    beginUserSourcesInit(async () => undefined)
    await Promise.all([db.archProfiles.clear(), db.manga.clear(), db.chapters.clear()])
    await archSources.resyncStoredArchProfiles()
    expect(sourceRegistry.get(HOST)).toBeUndefined()
})

// The next read of a stored site waits until `fail` ends it; `reached` settles once it has been asked for.
function holdNextSiteRead(): { reached: Promise<void>; fail: () => void } {
    let fail!: () => void
    let arrived!: () => void
    const reached = new Promise<void>(resolve => (arrived = resolve))
    const read = new Promise<never>((_, reject) => (fail = () => reject(new Error("storage is busy"))))
    vi.spyOn(db.archProfiles, "get").mockImplementationOnce(() => {
        arrived()
        return read as never
    })
    return { reached, fail }
}

describe("turning on a site that is still registered after its access was removed in the browser settings", () => {
    it.each([
        ["its own address", CHAPTER],
        ["its www twin", WWW_CHAPTER],
        ["a page of the www twin that is not a chapter", `https://www.${HOST}/latest`]
    ])("works from the popup on %s and keeps the access just given", async (_name, url) => {
        await storeSite(HOST, [BARE])
        held.clear()
        const { granted } = await clickTurnOn(url)

        expect(await turnOn(url, granted)).toMatchObject({ ok: true, id: HOST })
        expect([...held]).toEqual([BARE])
        expect(await archSources.lacksSiteAccess(HOST)).toBe(false)
    })

    it("works from the bare twin of a site added on its www address", async () => {
        await storeSite(HOST, [WWW])
        held.clear()
        const { granted } = await clickTurnOn(CHAPTER)

        expect(await turnOn(CHAPTER, granted)).toMatchObject({ ok: true, id: HOST })
        expect([...held]).toEqual([WWW])
    })

    it("works when only one of its addresses had been removed", async () => {
        await storeSite(HOST, [BARE, WWW])
        held.delete(WWW)
        const { granted } = await clickTurnOn(CHAPTER)
        expect(granted).toEqual([WWW])

        expect(await turnOn(CHAPTER, granted)).toMatchObject({ ok: true })
        expect([...held].sort()).toEqual([BARE, WWW].sort())
    })

    it("works from the Firefox desktop hand-off, and records the page", async () => {
        await storeSite(HOST, [BARE])
        held.clear()
        const { origins, granted } = await clickTurnOn(CHAPTER)

        expect(await finishHandOff(CHAPTER, origins, granted)).toBe(true)
        expect([...held]).toEqual([BARE])
        expect(captureChapter).toHaveBeenCalledWith(CHAPTER)
    })

    it("asks for the same access as before, never more", async () => {
        await storeSite(HOST, [BARE], [IMAGES])
        held.clear()
        expect(await detectSource({ url: WWW_CHAPTER })).toMatchObject({
            status: "off",
            permissionOrigins: [BARE, IMAGES]
        })
        expect(permissions.request).not.toHaveBeenCalled()
    })

    it("works on the first click when a second site of the same address is off too", async () => {
        const id = "z-reader"
        await storeSite(HOST, [BARE])
        const row = (await db.archProfiles.get(HOST))!
        await db.archProfiles.clear()
        const older = { ...(row.profile as object), id, domains: [HOST, `www.${HOST}`], origins: [BARE, WWW] }
        await putArchProfile(id, older, "seed")
        held.add(WWW)
        await archSources.resyncStoredArchProfiles()
        await storeSite(HOST, [BARE])
        held.clear()
        const { granted } = await clickTurnOn(CHAPTER)
        expect(granted).toEqual([BARE])

        expect(await turnOn(CHAPTER, granted)).toMatchObject({ ok: true, id: HOST })
        expect([...held]).toEqual([BARE])
    })

    it("stays off and changes no access when the prompt was refused", async () => {
        await storeSite(HOST, [BARE, WWW])
        held.delete(WWW)

        expect(await turnOn(CHAPTER, [])).toMatchObject({ ok: false, reason: "permission" })
        expect([...held]).toEqual([BARE])
        expect(await detectSource({ url: CHAPTER })).toMatchObject({ status: "off" })
    })
})

describe("a turn-on that fails after access was given", () => {
    const ways = [
        ["from the popup", async (_origins: string[], granted: string[]) => (await turnOn(CHAPTER, granted)).ok],
        ["from the Firefox desktop hand-off", (o: string[], granted: string[]) => finishHandOff(CHAPTER, o, granted)]
    ] as const

    // The access is complete when the turn-on starts, and registering the site then fails.
    function registeringFails(): void {
        vi.spyOn(db.archProfiles, "get").mockRejectedValue(new Error("storage is full"))
    }
    async function storeSwitchedOffSite(origins: string[]): Promise<void> {
        await storeSite(HOST, origins)
        held.clear()
        await archSources.resyncStoredArchProfiles()
        expect(archSources.isProfileSource(HOST)).toBe(false)
    }

    it.each(ways)("gives back all of it when none was held before, %s", async (_name, run) => {
        await storeSwitchedOffSite([BARE, WWW])
        const { origins, granted } = await clickTurnOn(CHAPTER)
        registeringFails()

        expect(await run(origins, granted).catch(() => false)).toBe(false)
        expect([...held]).toEqual([])
    })

    it.each(ways)("keeps the address whose access was held before the click, %s", async (_name, run) => {
        await storeSwitchedOffSite([BARE, WWW])
        held.add(BARE)
        const { origins, granted } = await clickTurnOn(CHAPTER)
        registeringFails()

        expect(await run(origins, granted).catch(() => false)).toBe(false)
        expect([...held]).toEqual([BARE])
    })

    it.each(ways)("keeps an image host another site reads from, %s", async (_name, run) => {
        await storeSite("other.example", ["https://other.example/*"], [IMAGES])
        await storeSite(HOST, [BARE, WWW], [IMAGES])
        held = new Set(["https://other.example/*"])
        const { origins, granted } = await clickTurnOn(CHAPTER)
        expect(granted).toEqual([BARE, WWW, IMAGES])
        vi.spyOn(db.archProfiles, "toArray").mockRejectedValueOnce(new Error("storage is busy"))

        expect(await run(origins, granted).catch(() => false)).toBe(false)
        expect([...held].sort()).toEqual([IMAGES, "https://other.example/*"].sort())
    })

    it("gives back the rest when part of the access was removed again before the turn-on ran", async () => {
        await storeSite(HOST, [BARE, WWW], [IMAGES])
        held = new Set([WWW])
        const { granted } = await clickTurnOn(CHAPTER)
        held.delete(BARE)

        expect(await turnOn(CHAPTER, granted)).toMatchObject({ ok: false, reason: "permission" })
        expect([...held]).toEqual([WWW])
    })

    it("gives the access back when the site was removed from the library meanwhile", async () => {
        await storeSwitchedOffSite([BARE, WWW])
        const { granted } = await clickTurnOn(CHAPTER)
        await db.archProfiles.clear()

        expect(await turnOn(CHAPTER, granted)).toMatchObject({ ok: false, reason: "not-off" })
        expect([...held]).toEqual([])
    })

    it("does not take the access from a second turn-on of the site that works", async () => {
        await storeSwitchedOffSite([BARE])
        const { granted } = await clickTurnOn(CHAPTER)
        vi.spyOn(db.archProfiles, "get").mockRejectedValueOnce(new Error("storage is busy"))

        const results = await Promise.allSettled([turnOn(CHAPTER, granted), turnOn(CHAPTER, [])])

        expect(results.map(r => r.status === "fulfilled" && r.value.ok).sort()).toEqual([false, true])
        expect([...held]).toEqual([BARE])
        expect(await archSources.lacksSiteAccess(HOST)).toBe(false)
    })

    it.each([
        ["starts before the one that works", true],
        ["starts after it, from a popup opened before it", false]
    ])("leaves the site its access when it fails late and %s", async (_name, startsFirst) => {
        await storeSwitchedOffSite([BARE])
        const { granted } = await clickTurnOn(CHAPTER)
        if (!startsFirst) expect(await turnOn(CHAPTER, granted)).toMatchObject({ ok: true })
        const { reached, fail } = holdNextSiteRead()
        const failing = turnOn(CHAPTER, granted).catch(() => ({ ok: false }))
        await reached
        if (startsFirst) expect(await turnOn(CHAPTER, [])).toMatchObject({ ok: true })
        fail()

        expect((await failing).ok).toBe(false)
        expect([...held]).toEqual([BARE])
        expect(await archSources.lacksSiteAccess(HOST)).toBe(false)
    })

    it("leaves the site its access when it was turned on from the library meanwhile", async () => {
        await storeSwitchedOffSite([BARE])
        const { granted } = await clickTurnOn(CHAPTER)
        const { reached, fail } = holdNextSiteRead()
        const failing = turnOn(CHAPTER, granted).catch(() => ({ ok: false }))
        await reached
        const fromLibrary = await fixItHandlers["fixit:enable-site"]!(
            { type: "fixit:enable-site", sourceId: HOST },
            fromPopup
        )
        expect(fromLibrary).toEqual({ enabled: true })
        fail()

        expect((await failing).ok).toBe(false)
        expect([...held]).toEqual([BARE])
        expect(await archSources.lacksSiteAccess(HOST)).toBe(false)
    })

    // The library turns the site on just before, or just after, one of the reads the failing popup makes until its access
    // goes back.
    it.each(["before", "after"] as const)(
        "leaves the site its access when the library turns it on %s any read of the popup that fails",
        async when => {
            const read = {
                sites: db.archProfiles.toArray.bind(db.archProfiles),
                access: permissions.contains.getMockImplementation()!
            }
            let steps = 0
            for (let at = 1; at === steps + 1; at++) {
                await storeSwitchedOffSite([BARE])
                const { granted } = await clickTurnOn(CHAPTER)
                const { reached, fail } = holdNextSiteRead()
                const failing = turnOn(CHAPTER, granted).catch(() => ({ ok: false }))
                await reached

                let calls = 0
                let fromLibrary: unknown
                const step = async <T>(answer: () => Promise<T>): Promise<T> => {
                    // What the library's own turn-on reads is not a step.
                    if (fromLibrary !== undefined || ++calls !== at) return answer()
                    steps = at
                    fromLibrary = "running"
                    const early = when === "after" ? await answer() : undefined
                    fromLibrary = await fixItHandlers["fixit:enable-site"]!(
                        { type: "fixit:enable-site", sourceId: HOST },
                        fromPopup
                    )
                    return early ?? answer()
                }
                const sites = vi
                    .spyOn(db.archProfiles, "toArray")
                    .mockImplementation((() => step(read.sites)) as unknown as typeof db.archProfiles.toArray)
                permissions.contains.mockImplementation(asked => step(() => read.access(asked)))
                fail()
                expect((await failing).ok).toBe(false)
                sites.mockRestore()
                permissions.contains.mockImplementation(read.access)

                if (steps < at) break
                const { enabled } = fromLibrary as { enabled: boolean }
                expect({ at, enabled, held: [...held] }).toEqual({ at, enabled: true, held: [BARE] })
                expect(await archSources.lacksSiteAccess(HOST)).toBe(false)
            }
            expect(steps).toBeGreaterThan(1)
        }
    )

    it("leaves the site its access when it fails at any moment of the library's own turn-on", async () => {
        const read = {
            sites: db.archProfiles.toArray.bind(db.archProfiles),
            site: db.archProfiles.get.bind(db.archProfiles),
            access: permissions.contains.getMockImplementation()!
        }
        const turnedOn: boolean[] = []
        for (let at = 1; at === turnedOn.length + 1; at++) {
            await storeSwitchedOffSite([BARE])
            const { granted } = await clickTurnOn(CHAPTER)
            const { reached, fail } = holdNextSiteRead()
            const failing = turnOn(CHAPTER, granted).catch(() => ({ ok: false }))
            await reached

            let calls = 0
            let failed = false
            const step = async <T>(answer: () => Promise<T>): Promise<T> => {
                if (!failed && ++calls === at) {
                    failed = true
                    fail()
                    // It ends here, unless it has to wait for the library.
                    for (let i = 0; i < 50; i++) await new Promise(resolve => setImmediate(resolve))
                }
                return answer()
            }
            const spies = [
                vi.spyOn(db.archProfiles, "toArray").mockImplementation((() => step(read.sites)) as never),
                vi
                    .spyOn(db.archProfiles, "get")
                    .mockImplementation(((id: string) => step(async () => read.site(id))) as never)
            ]
            permissions.contains.mockImplementation(asked => step(() => read.access(asked)))
            const { enabled } = (await fixItHandlers["fixit:enable-site"]!(
                { type: "fixit:enable-site", sourceId: HOST },
                fromPopup
            )) as { enabled: boolean }
            fail()
            expect((await failing).ok).toBe(false)
            for (const spy of spies) spy.mockRestore()
            permissions.contains.mockImplementation(read.access)

            expect({ at, enabled, held: [...held] }).toEqual({ at, enabled, held: enabled ? [BARE] : [] })
            expect(archSources.isProfileSource(HOST)).toBe(enabled)
            if (failed) turnedOn.push(enabled)
        }
        // Until the library has asked whether the access is there, it is the popup's to give back.
        expect(turnedOn.indexOf(true)).toBeGreaterThan(-1)
        expect(turnedOn.slice(turnedOn.indexOf(true))).not.toContain(false)
        expect(turnedOn.length).toBeGreaterThan(5)
    })

    it("gives the access back when the library's own turn-on failed too", async () => {
        await storeSwitchedOffSite([BARE])
        const { granted } = await clickTurnOn(CHAPTER)
        const { reached, fail } = holdNextSiteRead()
        const failing = turnOn(CHAPTER, granted).catch(() => ({ ok: false }))
        await reached
        vi.spyOn(db.archProfiles, "toArray").mockRejectedValueOnce(new Error("storage is busy"))
        const fromLibrary = fixItHandlers["fixit:enable-site"]!(
            { type: "fixit:enable-site", sourceId: HOST },
            fromPopup
        )
        await expect(fromLibrary).rejects.toThrow("busy")
        fail()

        expect((await failing).ok).toBe(false)
        expect([...held]).toEqual([])
    })

    it("gives the access back again when the site was turned off since it last worked", async () => {
        await storeSwitchedOffSite([BARE])
        const first = await clickTurnOn(CHAPTER)
        expect(await turnOn(CHAPTER, first.granted)).toMatchObject({ ok: true })
        held.clear()
        const second = await clickTurnOn(CHAPTER)
        registeringFails()

        expect(await turnOn(CHAPTER, second.granted).catch(() => ({ ok: false }))).toMatchObject({ ok: false })
        expect([...held]).toEqual([])
    })

    it("gives nothing back for a leftover hand-off that a grant made elsewhere completed", async () => {
        await storeSwitchedOffSite([BARE, WWW])
        const { origins, granted } = await clickTurnOn(CHAPTER)
        held.add("https://other.example/*")
        registeringFails()
        await browser.storage.local.set({
            [SITE_GRANT_INTENT_KEY]: { kind: "turn-on", url: CHAPTER, origins, granted, at: Date.now() }
        })

        await completeSiteGrant([...origins, "https://other.example/*"]).catch(() => false)
        expect([...held].sort()).toEqual([BARE, WWW, "https://other.example/*"].sort())
    })
})
