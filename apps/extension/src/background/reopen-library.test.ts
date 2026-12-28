import "fake-indexeddb/auto"
import Dexie from "dexie"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// "Try again" after the library failed to open, on the real database classes: what fails is the browser's own
// indexedDB.open, as on a disk that is full or a file another program holds.

const LIBRARY = "all-mangas-reader"
const PROTECTED = "storyhoard-protected"
const nativeOpen = indexedDB.open.bind(indexedDB)
let broken = false
let brokenOnly: string | undefined
const open = vi.spyOn(indexedDB, "open").mockImplementation((name, version) => {
    if (!broken && name !== brokenOnly) return nativeOpen(name, version)
    const error = new DOMException("Internal error opening backing store for indexedDB.open.", "UnknownError")
    const request = { onerror: (_event: unknown) => {}, error }
    const event = { target: request, preventDefault: () => {}, stopPropagation: () => {} }
    setTimeout(() => request.onerror(event), 0)
    return request as never
})
const drop = vi.spyOn(indexedDB, "deleteDatabase")
const opens = (name: string) => open.mock.calls.filter(([opened]) => opened === name).length

const row = (id: string) => ({
    id,
    title: id,
    normalizedTitle: id,
    authors: [],
    status: "ongoing",
    sourceId: "shelf.example",
    addedAt: 1,
    updatedAt: 1
})

async function fresh() {
    vi.resetModules()
    const { db } = await import("../core/db/database")
    const gate = await import("./user-sources-ready")
    const store = await import("../core/protected-store")
    const { reopenLibrary } = await import("./reopen-library")
    return { db, ...gate, ...store, reopenLibrary }
}

let worker: Awaited<ReturnType<typeof fresh>>
const titles = () => worker.db.manga.toCollection().primaryKeys()

beforeEach(async () => {
    broken = false
    brokenOnly = undefined
    vi.stubGlobal("browser", { storage: { local: { get: async () => ({}), remove: async () => undefined } } })
    vi.spyOn(console, "warn").mockImplementation(() => {})
    vi.spyOn(console, "error").mockImplementation(() => {})
    for (const name of [LIBRARY, PROTECTED]) await Dexie.delete(name)
    worker = await fresh()
    await worker.db.manga.bulkAdd([row("kept-1"), row("kept-2")] as never)
    await worker.setProtected("account", { token: "kept" })
    worker.db.close()
    worker = await fresh()
    vi.clearAllMocks()
})
afterEach(() => {
    expect(drop).not.toHaveBeenCalled()
    worker.db.close()
})

async function failFirstOpen() {
    broken = true
    await expect(titles()).rejects.toThrow("backing store")
    await expect(worker.getProtected("account")).rejects.toThrow("backing store")
    vi.clearAllMocks()
}

describe("trying again after the library failed to open", () => {
    it("opens the same library, with everything in it", async () => {
        await failFirstOpen()
        broken = false
        await expect(titles()).rejects.toThrow("backing store")
        expect(opens(LIBRARY)).toBe(0)

        await worker.reopenLibrary()

        expect(await titles()).toEqual(["kept-1", "kept-2"])
        expect(await worker.getProtected("account")).toEqual({ token: "kept" })
        expect([opens(LIBRARY), opens(PROTECTED)]).toEqual([1, 1])
    })

    it("tries once for each time it is asked, and never by itself", async () => {
        await failFirstOpen()

        await expect(worker.reopenLibrary()).rejects.toThrow("backing store")
        expect(opens(LIBRARY)).toBe(1)
        await expect(titles()).rejects.toThrow("backing store")
        await new Promise(resolve => setTimeout(resolve, 50))
        expect(opens(LIBRARY)).toBe(1)

        broken = false
        await worker.reopenLibrary()
        expect(opens(LIBRARY)).toBe(2)
        expect(await titles()).toHaveLength(2)
    })

    it("opens it once when two pages ask at the same time and a third reads meanwhile", async () => {
        await failFirstOpen()
        broken = false

        const [, , read] = await Promise.all([worker.reopenLibrary(), worker.reopenLibrary(), titles()])

        expect(read).toEqual(["kept-1", "kept-2"])
        expect(opens(LIBRARY)).toBe(1)
    })

    it("leaves a library alone that is open, not opened yet, or being opened", async () => {
        await worker.reopenLibrary()
        expect(opens(LIBRARY)).toBe(0)

        const reading = titles()
        await worker.reopenLibrary()
        await reading
        const connection = worker.db.backendDB()
        await worker.reopenLibrary()
        expect(worker.db.backendDB()).toBe(connection)
        expect(opens(LIBRARY)).toBe(1)
    })

    it("has the accounts back when only the library opened at the click, and asks the disk once for many reads", async () => {
        await failFirstOpen()
        brokenOnly = PROTECTED
        broken = false
        await worker.reopenLibrary()
        expect(await titles()).toHaveLength(2)
        await expect(worker.getProtected("account")).rejects.toThrow("backing store")

        brokenOnly = undefined
        vi.clearAllMocks()
        const reads = ["account", "syncConfig", "account"] as const
        expect(await Promise.all(reads.map(key => worker.getProtected(key)))).toEqual([
            { token: "kept" },
            undefined,
            { token: "kept" }
        ])
        expect([opens(LIBRARY), opens(PROTECTED)]).toEqual([0, 1])
    })

    it("registers the added sites again before anything else is answered", async () => {
        const register = vi.fn(async () => {
            await titles()
        })
        broken = true
        await worker.beginUserSourcesInit(register)
        expect(await worker.userSourcesRegistered()).toBe(false)

        broken = false
        await worker.reopenLibrary()
        await worker.userSourcesReady()

        expect(register).toHaveBeenCalledTimes(2)
        expect(await worker.userSourcesRegistered()).toBe(true)
    })
})

describe("trying again after an update of the library stopped half way", () => {
    const failHalfWay = async () => {
        await Dexie.delete(LIBRARY)
        const older = new Dexie(LIBRARY)
        older.version(10).stores({
            manga: "id, normalizedTitle, sourceId, addedAt, updatedAt",
            sourceLinks: "mangaId, sourceId, sourceMangaId, updatedAt",
            chapters: "id, mangaId, sourceId, sortKey, url",
            progress: "chapterId, mangaId, updatedAt, completed",
            historyEvents: "++id, mangaId, chapterId, type, occurredAt",
            downloads: "chapterId, mangaId, downloadedAt",
            covers: "mangaId",
            pageBookmarks: "id, mangaId, chapterId, addedAt",
            analyticsEvents: "++id, event, ts, sourceId",
            backups: "++id, createdAt, reason",
            logs: "++id, ts, level"
        })
        await older.table("manga").bulkAdd([row("kept-1"), { ...row("kept-2"), lastReadChapterNumber: Infinity }])
        older.close()
        const create = IDBDatabase.prototype.createObjectStore
        const failing = vi.spyOn(IDBDatabase.prototype, "createObjectStore").mockImplementation(function (
            this: IDBDatabase,
            ...args
        ) {
            if (args[0] === "workOverrides") throw new DOMException("Disk is full", "QuotaExceededError")
            return create.apply(this, args)
        })
        await expect(titles()).rejects.toThrow("Disk is full")
        failing.mockRestore()
        vi.clearAllMocks()
    }
    const expectWhole = async () => {
        expect(await titles()).toEqual(["kept-1", "kept-2"])
        expect(await worker.db.manga.get("kept-2")).not.toHaveProperty("lastReadChapterNumber")
        for (const table of worker.db.tables) await table.count()
        await worker.db.transaction("rw", worker.db.tables, async () => {
            await worker.db.syncShadow.put({ clientId: "kept-1" } as never)
            await worker.db.sourcePrefs.put({ sourceId: "shelf.example" } as never)
        })
        expect(await worker.db.syncShadow.count()).toBe(1)
    }

    it("finishes the update and loses nothing", async () => {
        await failHalfWay()
        await worker.reopenLibrary()
        await expectWhole()
    })

    it("works when a page finished the update in the meantime", async () => {
        await failHalfWay()
        const page = await fresh()
        await page.db.open()
        page.db.close()
        await worker.reopenLibrary()
        await expectWhole()
    })
})
