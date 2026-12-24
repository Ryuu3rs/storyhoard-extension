import { IDBFactory } from "fake-indexeddb"
import { beforeAll, describe, expect, it, vi } from "vitest"
import { FORMS, siteOf, webOf } from "../test-support/chapter-sites"
import { startWorker, type SavedDevice } from "../test-support/whole-worker"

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

describe("a background that started while its databases would not open", () => {
    it("has the library and the added site back after Try again, without a restart", async () => {
        const nativeOpen = IDBFactory.prototype.open
        const disk = vi.spyOn(IDBFactory.prototype, "open")
        vi.spyOn(console, "error").mockImplementation(() => {})
        const worker = await startWorker(
            () => {
                disk.mockImplementation(() => {
                    throw new DOMException("Internal error opening backing store", "UnknownError")
                })
                return ENTRY()
            },
            { page },
            device
        )
        const siteState = async () => (await worker.ask({ type: "source:detect", url: chapter, tabId: TAB }))["status"]
        await expect(worker.ask({ type: "library:list" })).rejects.toThrow("backing store")
        await expect(worker.ask({ type: "health:ping", reopen: true })).rejects.toThrow("backing store")

        disk.mockImplementation(function (this: IDBFactory, ...args) {
            return nativeOpen.apply(this, args)
        })
        await expect(worker.ask({ type: "health:ping" })).rejects.toThrow("backing store")
        await worker.ask({ type: "health:ping", reopen: true })

        expect(await siteState()).toBe("known")
        expect(await worker.ask({ type: "library:list" })).toEqual(library)
    }, 60_000)
})
