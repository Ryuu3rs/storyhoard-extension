import "fake-indexeddb/auto"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { bridgeChangesToLive } from "../background/live-bridge"
import { changeBus, type ChangeBatch } from "../core/events"
import { db, setMangaNote, type LibraryManga } from "../database"
import { publishLive } from "../live"
import { libraryHandlers } from "./library"

// The pilot writer for core/events: library:note reports its own change, and the live bridge turns
// it into the publish the dispatcher used to send from MUTATION_SCOPES (["library"] plus the mangaId).

vi.mock("../live", async importOriginal => {
    const actual = await importOriginal<typeof import("../live")>()
    return { ...actual, publishLive: vi.fn(actual.publishLive) }
})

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

const sessionSet = vi.fn(async () => {})

beforeAll(() => {
    // Kept for the whole file: the live bus may still flush a coalesced write after a test ends.
    // @ts-expect-error -- test-only global shim for the WXT `browser` global
    globalThis.browser = { storage: { session: { set: sessionSet }, local: { set: vi.fn() } } }
    bridgeChangesToLive()
})

beforeEach(async () => {
    await db.manga.clear()
    await db.manga.put(row)
    vi.mocked(publishLive).mockClear()
    sessionSet.mockClear()
})

afterEach(() => {
    changeBus.flush()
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
        expect(publishLive).not.toHaveBeenCalled()

        changeBus.flush()
        stop()

        expect(batches).toEqual([[{ table: "manga", ids: [TITLE], fields: ["notes", "updatedAt"] }]])
    })

    it("reaches the live bus with the scopes and id the dispatcher used to publish", async () => {
        await libraryHandlers["library:note"]!({ type: "library:note", mangaId: TITLE, note: "hello" }, {
            sender: {}
        } as never)
        changeBus.flush()

        expect(publishLive).toHaveBeenCalledTimes(1)
        expect(publishLive).toHaveBeenCalledWith(["library"], [TITLE])
        await vi.waitFor(() => expect(sessionSet).toHaveBeenCalled())
        const written = (
            sessionSet.mock.calls[0] as unknown as [Record<string, { scopes: string[]; mangaIds: string[] }>]
        )[0]
        expect(written["liveEvent"]).toMatchObject({ scopes: ["library"], mangaIds: [TITLE] })
    })

    it("clears a blank note and still reports the change", async () => {
        await setMangaNote(TITLE, "old")
        changeBus.flush()
        vi.mocked(publishLive).mockClear()

        await libraryHandlers["library:note"]!({ type: "library:note", mangaId: TITLE, note: "   " }, {
            sender: {}
        } as never)
        changeBus.flush()

        const stored = await db.manga.get(TITLE)
        expect(stored && "notes" in stored).toBe(false)
        expect(publishLive).toHaveBeenCalledWith(["library"], [TITLE])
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
        expect(publishLive).not.toHaveBeenCalled()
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
        expect(publishLive).not.toHaveBeenCalled()
        expect((await db.manga.get(TITLE))?.notes).toBeUndefined()
    })

    it("coalesces two quick edits into one publish with the title id kept", async () => {
        await db.manga.put({ ...row, id: "src-a:manga:t2" })

        await setMangaNote(TITLE, "a")
        await setMangaNote("src-a:manga:t2", "b")
        changeBus.flush()

        expect(publishLive).toHaveBeenCalledTimes(1)
        expect(publishLive).toHaveBeenCalledWith(["library"], [TITLE, "src-a:manga:t2"])
    })
})
