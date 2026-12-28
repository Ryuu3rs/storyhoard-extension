import { readFileSync } from "node:fs"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import type { LibraryBackup, LibraryManga } from "../core/db/database"
import { sampleEntries } from "../lab/sample-library"
import { siteOf, webOf } from "../test-support/chapter-sites"
import { startFirefox } from "../test-support/fake-firefox"
import { rowsOf, type SavedDevice } from "../test-support/whole-worker"

// Firefox tells of an update only when it goes in while the browser is open. One that waited for the next browser start,
// as 0.35.3 lets every update wait, comes with the event of a plain browser start. A library 0.35.3 wrote is updated
// here in every way, on the real background: one safety copy, made before anything in the library changes.

const load = () => import("../../entrypoints/background")
const DAY = 24 * 60 * 60_000
const STORE = "addons.mozilla.org"
const INSTALLED = { reason: "update", previousVersion: "0.35.3" }

// The library of 0.35.3, with one of the samples 0.32.2 could load still in it. No title has genres.
const released = JSON.parse(
    readFileSync(new URL("../../fixtures/released-0.35.3/library.json", import.meta.url), "utf8")
) as SavedDevice
const sample = sampleEntries(released.at - 90 * DAY)[0]!.manga
rowsOf(released, "manga").push(sample)
const titles = (rows: LibraryManga[]) => rows.toSorted((a, b) => (a.id < b.id ? -1 : 1))
// The mark of a title that was added by itself stays out of every export.
const untouched = titles(rowsOf<LibraryManga>(released, "manga")).map(({ autoAddedAt: _, ...title }) => title)

let version = "0.35.4"
let apis: Record<string, unknown> = {}
const site = siteOf("plain", "update")
const pages = webOf([site], () => site.before)
let asked: string[] = []
const web = {
    page: (url: string) => {
        asked.push(new URL(url).hostname)
        return pages(url)
    },
    api: (url: URL) => {
        asked.push(url.hostname)
        return url.hostname === STORE ? { slug: "s", current_version: { version, reviewed: "2026-12-20" } } : undefined
    }
}
const askedStore = () => asked.filter(host => host === STORE).length
let loaded: () => Promise<unknown> = load
const browserStarts = (device: SavedDevice | undefined, day: number, ...events: [string, unknown?][]) =>
    startFirefox(
        loaded,
        web,
        {
            device,
            at: released.at + day * DAY,
            apis: { "runtime.getManifest": () => ({ version, host_permissions: [] }), ...apis }
        },
        ...events
    )
const copiesOf = (device: SavedDevice) =>
    rowsOf<LibraryBackup>(device, "backups").filter(({ reason }) => reason === "pre-update")
// Opening the database fills in where each title was read before it moved (see database.former-ids.test.ts).
const copied = (backup: LibraryBackup) => titles(backup.envelope.data.manga).map(({ formerIds: _, ...title }) => title)
const holdsSample = (device: SavedDevice) => rowsOf<LibraryManga>(device, "manga").some(({ id }) => id === sample.id)
const metadataLooked = (device: SavedDevice) =>
    rowsOf<LibraryManga>(device, "manga").filter(({ metadataUpdatedAt }) => metadataUpdatedAt !== undefined).length

beforeEach(() => {
    vi.stubEnv("BROWSER", "firefox")
    vi.spyOn(console, "error").mockImplementation(() => {})
    version = "0.35.4"
    apis = {}
    asked = []
    loaded = load
})
afterEach(() => vi.unstubAllEnvs())

describe("0.35.3 updated in Firefox", { timeout: 60_000 }, () => {
    const ways: [string, [string, unknown?][]][] = [
        ["at a browser start", [["runtime.onStartup"]]],
        ["while the browser is open", [["runtime.onInstalled", INSTALLED]]],
        ["and told of both", [["runtime.onStartup"], ["runtime.onInstalled", INSTALLED]]],
        ["with the browser itself", [["runtime.onStartup"], ["runtime.onInstalled", { reason: "browser_update" }]]],
        ["and told of nothing", []]
    ]
    it.each(ways)("%s: copies the untouched library once, then cleans up", async (_way, events) => {
        const updated = await (await browserStarts(released, 1, ...events)).save()
        expect(askedStore(), "the store is asked for the newest version").toBe(1)
        const copies = copiesOf(updated)
        expect(copies).toHaveLength(1)
        expect(copied(copies[0]!)).toEqual(untouched)
        expect(holdsSample(updated)).toBe(false)
        expect(rowsOf(updated, "manga")).toHaveLength(untouched.length - 1)
        expect(metadataLooked(updated)).toBeGreaterThan(0)

        let device = updated
        for (const day of [2, 3]) device = await (await browserStarts(device, day, ["runtime.onStartup"])).save()
        expect(copiesOf(device).map(({ id }) => id)).toEqual(copies.map(({ id }) => id))

        version = "0.35.5"
        device = await (await browserStarts(device, 4, ["runtime.onStartup"])).save()
        expect(copiesOf(device), "the next version").toHaveLength(2)
    })

    it("a first install and an emptied library are no update", async () => {
        const url = site.at(site.before[0]![0])
        const installed = await browserStarts(undefined, 0, ["runtime.onInstalled", { reason: "install" }])
        await installed.visit(url)
        await installed.add(url)
        let device = await installed.save()
        expect(rowsOf(device, "manga")).toHaveLength(1)
        device = await (await browserStarts(device, 1, ["runtime.onStartup"])).save()
        expect(copiesOf(device)).toEqual([])

        const emptied: SavedDevice = {
            ...released,
            storage: {},
            databases: released.databases.map(database => ({
                ...database,
                stores: database.stores.map(store => ({ ...store, rows: [] }))
            }))
        }
        device = await (await browserStarts(emptied, 1, ["runtime.onStartup"])).save()
        expect(copiesOf(device)).toEqual([])
        expect(device.storage["ranVersion"]).toEqual({ version, done: true })
    })
})

// Each step is stored under one key. A write that never comes back is a background that was stopped there.
describe("the background is stopped between two steps of the update", { timeout: 60_000 }, () => {
    const stopsAt = (step: number, written: boolean) => {
        const area = fakeBrowser.storage.local
        let steps = 0
        apis["storage.local"] = new Proxy(area, {
            get: (target, key) =>
                key === "set"
                    ? async (items: Record<string, unknown>) => {
                          if (!("ranVersion" in items) || ++steps < step) return target.set(items)
                          if (written) await target.set(items)
                          return new Promise<void>(() => {})
                      }
                    : Reflect.get(target, key)
        })
    }
    const stops: [string, number, boolean, number][] = [
        ["before it notes that the copy begins", 1, false, 1],
        ["before the copy", 1, true, 1],
        ["after the copy, before it is noted", 2, false, 2],
        ["after the copy", 2, true, 1],
        ["after the clean-up, before it is noted", 3, false, 1],
        ["after the clean-up", 3, true, 1]
    ]
    it.each(stops)("%s: the next starts finish it", async (_when, step, written, made) => {
        stopsAt(step, written)
        let device = await (await browserStarts(released, 1, ["runtime.onStartup"])).save()
        expect(holdsSample(device), "changed before the copy was noted").toBe(step < 3)
        apis = {}
        for (const day of [2, 3]) device = await (await browserStarts(device, day)).save()
        device = await (await browserStarts(device, 4, ["runtime.onStartup"])).save()
        const copies = copiesOf(device)
        expect(copies).toHaveLength(made)
        for (const copy of copies) expect(copied(copy)).toEqual(untouched)
        expect(holdsSample(device)).toBe(false)
        expect(metadataLooked(device)).toBeGreaterThan(0)
        expect(device.storage["ranVersion"]).toMatchObject({ version, done: true })
    })

    it("a copy that stops it each time is begun three times, then the rest goes on without one", async () => {
        let begun = 0
        loaded = async () => {
            const main = await load()
            const { db } = await import("../core/db/database")
            vi.spyOn(db.backups, "add").mockImplementation((() => {
                begun++
                return new Promise(() => {})
            }) as never)
            return main
        }
        let device: SavedDevice = released
        for (let day = 1; day <= 6; day++) {
            const events: [string, unknown?][] = day % 2 ? [["runtime.onStartup"]] : []
            device = await (await browserStarts(device, day, ...events)).save()
        }
        expect(begun).toBe(3)
        expect(device.storage["ranVersion"]).toMatchObject({ version, backedUp: false, done: true })
        expect(metadataLooked(device)).toBeGreaterThan(0)
        expect(holdsSample(device), "removed without a copy").toBe(true)

        loaded = load
        version = "0.35.5"
        device = await (await browserStarts(device, 7, ["runtime.onStartup"])).save()
        expect(copiesOf(device)).toHaveLength(1)
        expect(holdsSample(device), "the next version has its copy").toBe(false)
    })

    const refuses = (method: "get" | "set", error: string) =>
        new Proxy(fakeBrowser.storage.local, {
            get: (target, key) => (key === method ? () => Promise.reject(new Error(error)) : Reflect.get(target, key))
        })

    it("where nothing can be stored, no start copies, changes the library or asks anybody", async () => {
        apis["storage.local"] = refuses("set", "the disk is full")
        let device: SavedDevice = released
        for (const day of [1, 2, 3]) device = await (await browserStarts(device, day)).save()
        expect(copiesOf(device), "a copy would push out an older one").toEqual([])
        expect(titles(rowsOf<LibraryManga>(device, "manga"))).toEqual(titles(rowsOf(released, "manga")))
        expect(asked).toEqual([])
    })

    it("where the version that ran last cannot be read, the library stays as it is until the next start", async () => {
        apis["storage.local"] = refuses("get", "not readable")
        let device = await (await browserStarts(released, 1, ["runtime.onStartup"])).save()
        expect(copiesOf(device)).toEqual([])
        apis = {}
        device = await (await browserStarts(device, 2)).save()
        expect(copiesOf(device).map(copied)).toEqual([untouched])
        expect(holdsSample(device)).toBe(false)
    })
})

describe("in Chromium", { timeout: 60_000 }, () => {
    beforeEach(() => vi.stubEnv("BROWSER", "chrome"))
    const starts = async (...events: [string, unknown?][]) => (await browserStarts(released, 1, ...events)).save()

    it("only the browser says that there was an update, and no version is kept", async () => {
        expect(copiesOf(await starts(["runtime.onStartup"]))).toEqual([])
        const device = await starts(["runtime.onInstalled", INSTALLED])
        expect(copiesOf(device)).toHaveLength(1)
        expect(copied(copiesOf(device)[0]!)).toEqual(untouched)
        expect(device.storage).not.toHaveProperty("ranVersion")
    })
})
