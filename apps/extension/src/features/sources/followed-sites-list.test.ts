import "fake-indexeddb/auto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import type { HandlerContext } from "../../background/handler-types"
import { beginUserSourcesInit } from "../../background/user-sources-ready"
import { db } from "../../core/db/database"
import { _resetProtectedStoreForTests, getProtected } from "../../core/protected-store"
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
const { approveSiteOrigins, forgetSiteOrigins, noteSiteAccess } = await import("./site-approvals")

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

const list = async (of?: "registered" | "followed" | "stored" | "allowed") =>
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

    it("answers in full after a start that did not register the added sites", async () => {
        permissions.allow(ALL)
        await approveSiteOrigins([ONE])
        await putArchProfile("one.example", profile("one.example"), "user")
        for (const of of [undefined, "followed", "stored"] as const) {
            await beginUserSourcesInit(async () => {
                throw new Error("Internal error opening backing store")
            })
            expect(await list(of)).toEqual([ONE])
            await db.archProfiles.clear()
            await resyncStoredArchProfiles()
            await putArchProfile("one.example", profile("one.example"), "user")
        }
    })

    it("answers in full after a start that took longer than the background waits", async () => {
        permissions.allow(ALL)
        await approveSiteOrigins([ONE])
        await putArchProfile("one.example", profile("one.example"), "user")
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
        const gate = beginUserSourcesInit(() => new Promise(() => undefined))
        await vi.advanceTimersByTimeAsync(5001)
        await gate
        vi.useRealTimers()
        expect(await list("followed")).toEqual([ONE])
    })

    it("refuses to answer while the stored sites cannot be read, and answers once they can", async () => {
        permissions.allow(ALL)
        await approveSiteOrigins([ONE])
        await putArchProfile("one.example", profile("one.example"), "user")
        const unreadable = vi
            .spyOn(db.archProfiles, "toArray")
            .mockRejectedValue(new Error("Internal error opening backing store"))
        await beginUserSourcesInit(resyncStoredArchProfiles)
        for (const of of [undefined, "followed", "stored"] as const) await expect(list(of)).rejects.toThrow()

        unreadable.mockRestore()
        expect(await list("followed")).toEqual([ONE])
    })

    // Each request checks a site's access twice: when it registers the sites, and when it picks the chosen ones.
    it.each([
        ["read already", resyncStoredArchProfiles, 2],
        ["not read yet since the background started", async () => undefined, 1]
    ])("refuses to answer while the access of a site cannot be checked: a site %s", async (_name, start, failing) => {
        permissions.allow(ALL)
        await approveSiteOrigins([ONE])
        await putArchProfile("one.example", profile("one.example"), "user")
        await beginUserSourcesInit(start)
        const contains = permissions.api.contains
        const answer = contains.getMockImplementation()!
        let checks = 0
        contains.mockImplementation(async asked => {
            if (++checks === failing) throw new Error("the browser is busy")
            return answer(asked)
        })
        await expect(list("followed")).rejects.toThrow("busy")
        expect(await list("followed")).toEqual([ONE])
    })

    it("hears every failed read when the browser's storage is not there", async () => {
        const unheard: unknown[] = []
        const hear = (error: unknown) => unheard.push(error)
        process.on("unhandledRejection", hear)
        const storage = vi.spyOn(fakeBrowser.storage.local, "get").mockImplementation(() => {
            throw new Error("no storage")
        })
        await _resetProtectedStoreForTests()
        await expect(noteSiteAccess()).rejects.toThrow("no storage")
        await new Promise(resolve => setTimeout(resolve, 0))
        storage.mockRestore()
        process.off("unhandledRejection", hear)
        expect(unheard).toEqual([])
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

    it("keeps nothing of a removed site, so one a backup brings back is not chosen", async () => {
        permissions.allow(ALL)
        await approveSiteOrigins([ONE, TWO])
        await putArchProfile("one.example", profile("one.example"), "user")
        await beginUserSourcesInit(resyncStoredArchProfiles)
        expect(await list("allowed")).toEqual([ONE, TWO])
        await addSourceHandlers["source:remove"]!({ type: "source:remove", id: "one.example" }, {} as HandlerContext)
        await putArchProfile("one.example", profile("one.example"), "user")
        await resyncStoredArchProfiles()
        expect(await list("followed")).toEqual([])
        expect(await list("allowed")).toEqual([TWO])
    })

    it("counts a site followed again after its access was taken back unnoticed", async () => {
        permissions.allow(ONE)
        await approveSiteOrigins([ONE])
        permissions.held.delete(ONE)
        permissions.allow(ALL)
        await approveSiteOrigins([ONE])
        await putArchProfile("one.example", profile("one.example"), "user")
        await beginUserSourcesInit(resyncStoredArchProfiles)
        expect(await list("followed")).toEqual([ONE])
        expect(await list("allowed")).toEqual([ONE])
    })

    it("keeps the record of choices whole when it cannot be read while another site is added", async () => {
        permissions.allow(ALL)
        await approveSiteOrigins([ONE])
        const get = IDBObjectStore.prototype.get
        const unreadable = vi.spyOn(IDBObjectStore.prototype, "get").mockImplementation(function (
            this: IDBObjectStore,
            key
        ) {
            if (this.name === "kv") throw new Error("Internal error opening backing store")
            return get.call(this, key as IDBValidKey)
        })
        await expect(approveSiteOrigins([TWO])).rejects.toThrow()
        unreadable.mockRestore()
        expect(await getProtected("approvedSiteOrigins")).toEqual([ONE])
    })
})
