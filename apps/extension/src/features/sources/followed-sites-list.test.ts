import "fake-indexeddb/auto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import type { HandlerContext } from "../../background/handler-types"
import { beginUserSourcesInit } from "../../background/user-sources-ready"
import { db } from "../../core/db/database"
import { _resetProtectedStoreForTests } from "../../core/protected-store"
import { putArchProfile } from "../../core/repositories/sources"
import { fakePermissions } from "../../test-support/fake-permissions"

const ALL = "https://*/*"
const ONE = "https://one.example/*"
const TWO = "https://two.example/*"

let permissions: ReturnType<typeof fakePermissions>
vi.stubGlobal("browser", {
    get permissions() {
        return permissions.api
    },
    storage: fakeBrowser.storage,
    runtime: { getURL: (p: string) => `chrome-extension://ext/${p}`, getManifest: () => ({ host_permissions: [] }) }
})

const { addSourceHandlers } = await import("./add-source-handlers")
const { isProfileSource, resyncStoredArchProfiles } = await import("./arch-sources")
const { approveSiteOrigins, forgetSiteOrigins } = await import("./site-approvals")

const profile = (host: string) => ({
    profileFormat: 2,
    id: host,
    name: "Added Site",
    engine: "generic",
    origin: `https://${host}`,
    domains: [host],
    languages: ["en"],
    capabilities: ["chapters", "manga"],
    requestRateLimit: { requests: 3, intervalMs: 1000 },
    origins: [`https://${host}/*`],
    match: { manga: "^/manga/([^/]+)/?$", chapter: "^/manga/([^/]+)/chapter-([0-9.]+)/?$" },
    series: { titlePattern: "<title>(?<title>[^<]+)</title>" },
    list: { itemPattern: 'href="(?<chapterUrl>/manga/{slug}/chapter-(?<chapterNumber>[0-9.]+))"' }
})

const list = async (of?: "registered" | "followed" | "stored") =>
    addSourceHandlers["source:host-origins"]!(
        { type: "source:host-origins", ...(of ? { of } : {}) },
        {} as HandlerContext
    )

beforeEach(async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined)
    vi.spyOn(console, "error").mockImplementation(() => undefined)
    permissions = fakePermissions("firefox")
    fakeBrowser.reset()
    await _resetProtectedStoreForTests()
    await db.archProfiles.clear()
    await resyncStoredArchProfiles()
})

describe("the sites turning Detect on all sites off has to keep", () => {
    it("names a site followed through all-sites access", async () => {
        permissions.allow(ALL)
        await approveSiteOrigins([ONE])
        await putArchProfile("one.example", profile("one.example"), "user")
        await beginUserSourcesInit(resyncStoredArchProfiles)
        expect(await list("followed")).toEqual([ONE])
    })

    it("leaves out a registered site the user never turned on", async () => {
        permissions.allow(ALL)
        for (const host of ["one.example", "two.example"]) {
            await approveSiteOrigins([`https://${host}/*`])
            await putArchProfile(host, profile(host), "user")
        }
        await beginUserSourcesInit(resyncStoredArchProfiles)
        await forgetSiteOrigins([TWO])

        expect(await list()).toEqual([ONE, TWO])
        expect(await list("followed")).toEqual([ONE])
    })

    it("refuses to answer when this start did not register the added sites", async () => {
        permissions.allow(ALL)
        await approveSiteOrigins([ONE])
        await putArchProfile("one.example", profile("one.example"), "user")
        await beginUserSourcesInit(async () => {
            throw new Error("Internal error opening backing store")
        })
        for (const of of [undefined, "followed", "stored"] as const) await expect(list(of)).rejects.toThrow()
    })

    it("still names a kept site that lost its access, and reads it again once the access is back", async () => {
        await putArchProfile("one.example", profile("one.example"), "user")
        await beginUserSourcesInit(resyncStoredArchProfiles)
        expect(isProfileSource("one.example")).toBe(false)
        expect(await list("stored")).toEqual([ONE])
        expect(await list("followed")).toEqual([])

        permissions.allow(ONE)
        await list("stored")
        expect(isProfileSource("one.example")).toBe(true)
        expect(await list("followed")).toEqual([ONE])
    })
})
