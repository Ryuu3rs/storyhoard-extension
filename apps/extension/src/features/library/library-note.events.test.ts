import "fake-indexeddb/auto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { changeBus, forwardChangesToPages, type ChangeBatch, type ChangesMessage } from "../../core/events"
import { db, type LibraryManga } from "../../core/db/database"
import { setMangaNote } from "../../core/repositories/library"
import { libraryHandlers } from "./handlers"

// The pilot writer for core/events: library:note reports its own change, which reaches open pages as a
// forwarded batch naming the title.

const TITLE = "src-a:manga:t1"

const row: LibraryManga = {
    id: TITLE,
    title: "First Title",
    normalizedTitle: "first title",
    authors: [],
    status: "ongoing",
    addedAt: 1,
    updatedAt: 1,
    sourceId: "src-a",
    sourceUrl: "https://source-a.test/title/t1/1"
}

beforeEach(async () => {
    await db.manga.clear()
    await db.manga.put(row)
    changeBus.flush()
})

afterEach(() => {
    changeBus.flush()
    vi.useRealTimers()
})

function captureBatches() {
    const batches: ChangeBatch[] = []
    const stop = changeBus.subscribe(batch => batches.push(batch))
    return { batches, stop }
}

describe("library:note through change events", () => {
    it("writes the note, then reports one manga change after the commit", async () => {
        const { batches, stop } = captureBatches()

        await libraryHandlers["library:note"]!({ type: "library:note", mangaId: TITLE, note: "  keep reading  " }, {
            sender: {}
        } as never)

        expect((await db.manga.get(TITLE))?.notes).toBe("keep reading")

        changeBus.flush()
        stop()

        expect(batches).toEqual([[{ table: "manga", ids: [TITLE], fields: ["notes", "updatedAt"] }]])
    })

    it("reaches open pages as one forwarded batch naming the title", async () => {
        const send = vi.fn(async (_message: ChangesMessage) => undefined)
        const stop = forwardChangesToPages(changeBus, send)

        await libraryHandlers["library:note"]!({ type: "library:note", mangaId: TITLE, note: "hello" }, {
            sender: {}
        } as never)
        changeBus.flush()
        stop()

        expect(send).toHaveBeenCalledTimes(1)
        expect(send).toHaveBeenCalledWith({
            type: "core:changes",
            batch: [{ table: "manga", ids: [TITLE], fields: ["notes", "updatedAt"] }]
        })
    })

    it("clears a blank note and still reports the change", async () => {
        await setMangaNote(TITLE, "old")
        changeBus.flush()
        const { batches, stop } = captureBatches()

        await libraryHandlers["library:note"]!({ type: "library:note", mangaId: TITLE, note: "   " }, {
            sender: {}
        } as never)
        changeBus.flush()
        stop()

        const stored = await db.manga.get(TITLE)
        expect(stored && "notes" in stored).toBe(false)
        expect(batches.flat().map(event => event.ids)).toEqual([[TITLE]])
    })

    it("stamps updatedAt so the account-sync push selects the row", async () => {
        await setMangaNote(TITLE, "x")
        expect((await db.manga.get(TITLE))?.updatedAt).toBeGreaterThan(1)
    })

    it("reports nothing for a title that is gone", async () => {
        const { batches, stop } = captureBatches()

        await setMangaNote("src-a:manga:missing", "note")
        changeBus.flush()
        stop()

        expect(batches).toEqual([])
        expect(await db.manga.get("src-a:manga:missing")).toBeUndefined()
    })

    it("reports nothing when an outer transaction rolls the write back", async () => {
        const { batches, stop } = captureBatches()

        await expect(
            db.transaction("rw", db.manga, async () => {
                await setMangaNote(TITLE, "never kept")
                throw new Error("rolled back")
            })
        ).rejects.toThrow("rolled back")
        changeBus.flush()
        stop()

        expect(batches).toEqual([])
        expect((await db.manga.get(TITLE))?.notes).toBeUndefined()
    })

    it("coalesces two quick edits into one batch with both title ids kept", async () => {
        await db.manga.put({ ...row, id: "src-a:manga:t2" })
        // Only a frozen batch window makes "quick" certain: on a busy machine the two saves can outlast it.
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
        const { batches, stop } = captureBatches()

        await setMangaNote(TITLE, "a")
        await setMangaNote("src-a:manga:t2", "b")
        changeBus.flush()
        stop()

        expect(batches).toHaveLength(1)
        expect(batches[0]).toEqual([{ table: "manga", ids: [TITLE, "src-a:manga:t2"], fields: ["notes", "updatedAt"] }])
    })
})
