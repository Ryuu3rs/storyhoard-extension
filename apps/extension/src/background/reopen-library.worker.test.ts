import { IDBFactory } from "fake-indexeddb"
import { beforeAll, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import { FORMS, siteOf, webOf } from "../test-support/chapter-sites"
import { quiet, startWorker, type SavedDevice } from "../test-support/whole-worker"

// The real background, started while the browser cannot open its databases, and asked to try again by the notice.

const site = siteOf(Object.keys(FORMS)[0]!, "chapter")
const chapter = site.at(site.before[2]![0])
const page = webOf(
    [site],
    () => site.before,
    () => true
)
const ENTRY = () => import("../../entrypoints/background")
const TAB = 7

let device: SavedDevice
let library: unknown

beforeAll(async () => {
    const worker = await startWorker(ENTRY, { page })
    await worker.visit(chapter)
    expect(await worker.add(chapter)).toMatchObject({ ok: true })
    await worker.visit(chapter)
    library = await worker.ask({ type: "library:list" })
    expect(library).toHaveLength(1)
    device = await worker.save()
}, 60_000)

async function startOnClosedDisk(held: SavedDevice) {
    let disk: { mockRestore: () => void } | undefined
    vi.spyOn(console, "error").mockImplementation(() => {})
    const worker = await startWorker(
        () => {
            disk = vi.spyOn(IDBFactory.prototype, "open").mockImplementation(() => {
                throw new DOMException("Internal error opening backing store", "UnknownError")
            })
            return ENTRY()
        },
        { page },
        held
    )
    return { worker, openDisk: () => disk!.mockRestore() }
}

describe("a background that started while its databases would not open", () => {
    it("syncs the account on time again after Try again, when an update had found the disk closed", async () => {
        const withAccount = structuredClone(device)
        withAccount.databases
            .find(({ name }) => name === "storyhoard-protected")!
            .stores[0]!.rows.push({ key: "account", value: { token: "kept", autoSync: true, name: "Kai" } })
        const { worker, openDisk } = await startOnClosedDisk(withAccount)
        await worker.updated()
        const alarm = async () => (await fakeBrowser.alarms.get("account-sync"))?.periodInMinutes
        expect(await alarm()).toBeUndefined()

        openDisk()
        await worker.ask({ type: "health:ping", reopen: true })
        await quiet()
        expect(await alarm()).toBe(30)
        expect(await worker.ask({ type: "account:status" })).toMatchObject({ autoSync: true })
    }, 60_000)

    it("has the library and the added site back after Try again, without a restart", async () => {
        const { worker, openDisk } = await startOnClosedDisk(device)
        const siteState = async () => (await worker.ask({ type: "source:detect", url: chapter, tabId: TAB }))["status"]
        await expect(worker.ask({ type: "library:list" })).rejects.toThrow("backing store")
        await expect(worker.ask({ type: "health:ping", reopen: true })).rejects.toThrow("backing store")

        openDisk()
        await expect(worker.ask({ type: "health:ping" })).rejects.toThrow("backing store")
        await worker.ask({ type: "health:ping", reopen: true })

        expect(await siteState()).toBe("known")
        expect(await worker.ask({ type: "library:list" })).toEqual(library)
    }, 60_000)
})
