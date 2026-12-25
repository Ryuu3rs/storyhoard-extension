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
const web = { page: webOf([site], () => site.before) }
const browserStarts = (device: SavedDevice | undefined, day: number, ...events: [string, unknown?][]) =>
    startFirefox(
        load,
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
const copied = (backup: LibraryBackup) => titles(backup.envelope.data.manga)
const holdsSample = (device: SavedDevice) => rowsOf<LibraryManga>(device, "manga").some(({ id }) => id === sample.id)
const metadataLooked = (device: SavedDevice) =>
    rowsOf<LibraryManga>(device, "manga").filter(({ metadataUpdatedAt }) => metadataUpdatedAt !== undefined).length

beforeEach(() => {
    vi.stubEnv("BROWSER", "firefox")
    vi.spyOn(console, "error").mockImplementation(() => {})
    version = "0.35.4"
    apis = {}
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

    it("a copy that stopped it three times is given up, and the rest goes on", async () => {
        const failing = { ...released, storage: { ...released.storage, ranVersion: { version, tries: 3 } } }
        const device = await (await browserStarts(failing, 1)).save()
        expect(device.storage["ranVersion"]).toMatchObject({ backedUp: false, done: true })
        expect(metadataLooked(device)).toBeGreaterThan(0)
    })

    it("where nothing can be stored, no start makes a copy that would push out an older one", async () => {
        apis["storage.local"] = new Proxy(fakeBrowser.storage.local, {
            get: (target, key) =>
                key === "set" ? () => Promise.reject(new Error("the disk is full")) : Reflect.get(target, key)
        })
        const device = await (await browserStarts(released, 1, ["runtime.onStartup"])).save()
        expect(copiesOf(device)).toEqual([])
        expect(holdsSample(device)).toBe(true)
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
