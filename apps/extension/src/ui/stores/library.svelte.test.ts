import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../../core/db/database"

const sendRuntimeMessage = vi.hoisted(() => vi.fn())
const subscribeChangesWhenVisible = vi.hoisted(() => vi.fn((..._args: unknown[]) => () => {}))
vi.mock("../../runtime", () => ({ sendRuntimeMessage }))
vi.mock("../../core/events/pages", () => ({ subscribeChangesWhenVisible }))

async function freshStore() {
    vi.resetModules()
    return await import("./library.svelte")
}

const row = (id: string) => ({ id, title: id }) as LibraryManga

beforeEach(() => {
    sendRuntimeMessage.mockReset()
    subscribeChangesWhenVisible.mockClear()
})

describe("library store", () => {
    it("starts empty and not loaded, and a set marks it loaded", async () => {
        const { libraryStore } = await freshStore()
        expect(libraryStore.rows).toEqual([])
        expect(libraryStore.loaded).toBe(false)
        libraryStore.set([row("a")])
        expect(libraryStore.rows.map(m => m.id)).toEqual(["a"])
        expect(libraryStore.loaded).toBe(true)
    })

    it("is not loaded but failed after a full read that failed, and keeps the rows it had", async () => {
        const { libraryStore } = await freshStore()
        sendRuntimeMessage.mockRejectedValueOnce(new Error("Internal error opening backing store"))
        await expect(libraryStore.reload()).rejects.toThrow("backing store")
        expect(libraryStore.loaded).toBe(false)
        expect(libraryStore.failed).toBe(true)
        expect(libraryStore.rows).toEqual([])
    })

    it("is no longer failed once a read answers", async () => {
        const { libraryStore } = await freshStore()
        sendRuntimeMessage.mockRejectedValueOnce(new Error("nope")).mockResolvedValue([row("a")])
        await libraryStore.reload().catch(() => undefined)
        await libraryStore.reload()
        expect(libraryStore.failed).toBe(false)
        expect(libraryStore.loaded).toBe(true)
    })

    it("stays a known empty library when an older full read fails after a newer one answered", async () => {
        const { libraryStore } = await freshStore()
        let failOld: (error: unknown) => void = () => {}
        sendRuntimeMessage.mockReturnValueOnce(new Promise((_, reject) => (failOld = reject))).mockResolvedValueOnce([])

        const older = libraryStore.reload().catch(() => undefined)
        await libraryStore.reload()
        failOld(new Error("Promised response from onMessage listener went out of scope"))
        await older

        const { libraryShelf } = await import("../library-shelf")
        expect(libraryStore.failed).toBe(false)
        expect(
            libraryShelf({ loaded: libraryStore.loaded, failed: libraryStore.failed, count: libraryStore.rows.length })
        ).toBe("empty")
    })

    it("reloads every row from the background", async () => {
        const { libraryStore } = await freshStore()
        sendRuntimeMessage.mockResolvedValue([row("a"), row("b")])
        await libraryStore.reload()
        expect(sendRuntimeMessage).toHaveBeenCalledWith({ type: "library:list" })
        expect(libraryStore.rows.map(m => m.id)).toEqual(["a", "b"])
    })

    it("never lets a slower older reload land over a newer one", async () => {
        const { libraryStore } = await freshStore()
        let answerOld!: (rows: LibraryManga[]) => void
        sendRuntimeMessage
            .mockImplementationOnce(() => new Promise(resolve => (answerOld = resolve)))
            .mockResolvedValueOnce([row("new")])
        const older = libraryStore.reload()
        await libraryStore.reload()
        answerOld([row("old")])
        await older
        expect(libraryStore.rows.map(m => m.id)).toEqual(["new"])
    })

    it("hands out tickets that go stale when a newer one is taken", async () => {
        const { libraryStore } = await freshStore()
        const first = libraryStore.ticket()
        expect(libraryStore.isCurrent(first)).toBe(true)
        const second = libraryStore.ticket()
        expect(libraryStore.isCurrent(first)).toBe(false)
        expect(libraryStore.isCurrent(second)).toBe(true)
    })

    it("listens for row changes only while the tab is visible, and on every return to it", async () => {
        const { libraryStore } = await freshStore()
        const { LIBRARY_TABLES, PAGE_DEBOUNCE_MS } = await import("../page-refresh")
        const onChange = vi.fn()
        libraryStore.listen(onChange)
        expect(subscribeChangesWhenVisible).toHaveBeenCalledWith(LIBRARY_TABLES, expect.any(Function), {
            debounceMs: PAGE_DEBOUNCE_MS,
            everyShow: true
        })
        const listener = subscribeChangesWhenVisible.mock.calls[0]![1] as (batch: unknown) => void

        listener([{ table: "manga", ids: ["a"], fields: ["listBaselinePending"] }])
        expect(onChange).not.toHaveBeenCalled()
        const batch = [{ table: "manga", ids: ["a"], fields: ["title"] }]
        listener(batch)
        expect(onChange).toHaveBeenLastCalledWith(batch)
        listener(undefined)
        expect(onChange).toHaveBeenCalledTimes(2)
        expect(onChange).toHaveBeenLastCalledWith()
    })
})

describe("library store updates from change batches", () => {
    const at = (id: string, updatedAt: number, title = id) => ({ id, title, updatedAt }) as LibraryManga
    const ids = (rows: readonly LibraryManga[]) => rows.map(row => row.id)

    it("patches only the rows a title event names, in list order, without a full read", async () => {
        const { libraryStore } = await freshStore()
        libraryStore.set([at("c", 30), at("b", 20), at("a", 10)])
        sendRuntimeMessage.mockResolvedValueOnce([at("a", 40, "A again")])

        expect(await libraryStore.update([{ table: "manga", ids: ["a"], fields: ["title", "updatedAt"] }])).toBe(true)

        expect(sendRuntimeMessage).toHaveBeenCalledTimes(1)
        expect(sendRuntimeMessage).toHaveBeenCalledWith({ type: "library:rows", ids: ["a"] })
        expect(ids(libraryStore.rows)).toEqual(["a", "c", "b"])
        expect(libraryStore.rows[0]!.title).toBe("A again")
    })

    it("adds a new title and drops a removed one", async () => {
        const { libraryStore } = await freshStore()
        libraryStore.set([at("b", 20), at("a", 10)])
        sendRuntimeMessage.mockResolvedValueOnce([at("n", 15)])

        await libraryStore.update([{ table: "manga", ids: ["n", "a"] }])

        expect(ids(libraryStore.rows)).toEqual(["b", "n"])
    })

    it("orders a tie as the list does, the larger id first", async () => {
        const { libraryStore } = await freshStore()
        libraryStore.set([at("b", 20), at("a", 10)])
        sendRuntimeMessage.mockResolvedValueOnce([at("a", 20)])

        await libraryStore.update([{ table: "manga", ids: ["a"] }])

        expect(ids(libraryStore.rows)).toEqual(["b", "a"])
    })

    it("asks for nothing when the batch changed no title row", async () => {
        const { libraryStore } = await freshStore()
        libraryStore.set([at("a", 10)])
        const before = libraryStore.rows

        expect(await libraryStore.update([{ table: "progress", ids: ["p"], titleIds: ["a"] }])).toBe(true)

        expect(sendRuntimeMessage).not.toHaveBeenCalled()
        expect(libraryStore.rows).toBe(before)
    })

    it("reads every row for a broad change or no batch", async () => {
        const { libraryStore } = await freshStore()
        sendRuntimeMessage.mockResolvedValue([at("x", 1)])

        await libraryStore.update([{ table: "manga" }])
        await libraryStore.update()

        expect(sendRuntimeMessage.mock.calls).toEqual([[{ type: "library:list" }], [{ type: "library:list" }]])
        expect(ids(libraryStore.rows)).toEqual(["x"])
    })

    it("reads every row when a full read is already on its way", async () => {
        const { libraryStore } = await freshStore()
        let answerFirst!: (rows: LibraryManga[]) => void
        sendRuntimeMessage
            .mockImplementationOnce(() => new Promise(resolve => (answerFirst = resolve)))
            .mockResolvedValueOnce([at("a", 2)])
        const first = libraryStore.update()

        expect(await libraryStore.update([{ table: "manga", ids: ["a"] }])).toBe(true)
        answerFirst([at("a", 1)])

        expect(await first).toBe(false)
        expect(sendRuntimeMessage.mock.calls.map(call => (call[0] as { type: string }).type)).toEqual([
            "library:list",
            "library:list"
        ])
        expect(libraryStore.rows[0]!.updatedAt).toBe(2)
    })

    it("drops a patch a later full read already covers", async () => {
        const { libraryStore } = await freshStore()
        libraryStore.set([at("a", 1)])
        let answerPatch!: (rows: LibraryManga[]) => void
        sendRuntimeMessage
            .mockImplementationOnce(() => new Promise(resolve => (answerPatch = resolve)))
            .mockResolvedValueOnce([at("a", 3)])
        const patch = libraryStore.update([{ table: "manga", ids: ["a"] }])

        await libraryStore.update()
        answerPatch([at("a", 2)])
        await patch

        expect(libraryStore.rows[0]!.updatedAt).toBe(3)
    })

    it("keeps the newest answer for a title when two patches cross", async () => {
        const { libraryStore } = await freshStore()
        libraryStore.set([at("a", 1)])
        let answerOld!: (rows: LibraryManga[]) => void
        sendRuntimeMessage
            .mockImplementationOnce(() => new Promise(resolve => (answerOld = resolve)))
            .mockResolvedValueOnce([at("a", 3)])
        const older = libraryStore.update([{ table: "manga", ids: ["a"] }])

        await libraryStore.update([{ table: "manga", ids: ["a"] }])
        answerOld([at("a", 2)])
        await older

        expect(libraryStore.rows[0]!.updatedAt).toBe(3)
    })
    it("drops the old row and shows the new one when a batch names both ids of a rekeyed title", async () => {
        const { libraryStore } = await freshStore()
        libraryStore.set([at("old", 5), at("other", 1)])
        sendRuntimeMessage.mockImplementation(async (request: { type: string; ids?: string[] }) => {
            if (request.type !== "library:rows") throw new Error(`unexpected ${request.type}`)
            return request.ids!.includes("new") ? [at("new", 6)] : []
        })

        await libraryStore.update([{ table: "manga", ids: ["old", "new"] }])

        expect(libraryStore.rows.map(row => row.id)).toEqual(["new", "other"])
    })

    it("reads the whole list for more than 200 titles", async () => {
        const { libraryStore } = await freshStore()
        sendRuntimeMessage.mockResolvedValue([at("a", 1)])

        await libraryStore.update([{ table: "manga", ids: Array.from({ length: 201 }, (_, i) => `t${i}`) }])

        expect(sendRuntimeMessage).toHaveBeenCalledWith({ type: "library:list" })
        expect(sendRuntimeMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "library:rows" }))
    })

    it("never lands a patch over a full read that started after it", async () => {
        const { libraryStore } = await freshStore()
        libraryStore.set([at("a", 2, "a0")])
        let answerRows!: (rows: LibraryManga[]) => void
        sendRuntimeMessage.mockImplementation((request: { type: string }) => {
            if (request.type === "library:rows") return new Promise(resolve => (answerRows = resolve))
            return Promise.resolve([at("a", 3, "a2")])
        })
        const patch = libraryStore.update([{ table: "manga", ids: ["a"] }])
        await libraryStore.reload()
        answerRows([at("a", 2, "a1")])
        await patch
        expect(libraryStore.rows.map(row => row.title)).toEqual(["a2"])
    })
})

describe("library store when a read failed or has not answered yet", () => {
    const at = (id: string, updatedAt: number, title = id) => ({ id, title, updatedAt }) as LibraryManga
    const ids = (rows: readonly LibraryManga[]) => rows.map(row => row.id)
    const DOWN = new Error("Internal error opening backing store")
    const all = [at("c", 3), at("b", 2), at("a", 1)]
    const types = () => sendRuntimeMessage.mock.calls.map(([request]) => (request as { type: string }).type)
    const answerAll = async (request: { type: string; ids?: string[] }) =>
        request.type === "library:list" ? all : all.filter(row => request.ids!.includes(row.id))

    it("reads every title at the next change after the first read failed, not just the one that changed", async () => {
        const { libraryStore } = await freshStore()
        sendRuntimeMessage.mockRejectedValueOnce(DOWN).mockImplementation(answerAll)
        await libraryStore.reload().catch(() => undefined)

        await libraryStore.update([{ table: "manga", ids: ["b"] }])

        expect(ids(libraryStore.rows)).toEqual(["c", "b", "a"])
        expect(libraryStore.failed).toBe(false)
    })

    it("reads every title for a change that comes before any read was asked for", async () => {
        const { libraryStore } = await freshStore()
        sendRuntimeMessage.mockImplementation(answerAll)

        await libraryStore.update([{ table: "manga", ids: ["b"] }])

        expect(ids(libraryStore.rows)).toEqual(["c", "b", "a"])
    })

    it("reads every title at the next change after a changed title could not be read", async () => {
        const { libraryStore } = await freshStore()
        libraryStore.set([at("a", 1, "old")])
        sendRuntimeMessage.mockRejectedValueOnce(DOWN).mockImplementation(answerAll)
        await expect(libraryStore.update([{ table: "manga", ids: ["a"] }])).rejects.toThrow("backing store")
        expect(libraryStore.failed).toBe(true)

        await libraryStore.update([{ table: "manga", ids: ["c"] }])

        expect(types()).toEqual(["library:rows", "library:list"])
        expect(libraryStore.rows).toEqual(all)
        expect(libraryStore.failed).toBe(false)
    })

    it("shows a slow first read while a newer one is still on its way, then the newer one", async () => {
        const { libraryStore } = await freshStore()
        const answers: Array<(rows: LibraryManga[]) => void> = []
        sendRuntimeMessage.mockImplementation(() => new Promise(resolve => answers.push(resolve)))
        const first = libraryStore.reload()
        const newer = libraryStore.update([{ table: "manga", ids: ["a"] }])

        answers[0]!([at("a", 1)])
        await first
        expect(ids(libraryStore.rows)).toEqual(["a"])
        answers[1]!([at("a", 2), at("b", 1)])
        await newer
        expect(ids(libraryStore.rows)).toEqual(["a", "b"])
    })

    it("still counts as failed when a slow first read lands after a newer one failed", async () => {
        const { libraryStore } = await freshStore()
        let answerFirst!: (rows: LibraryManga[]) => void
        sendRuntimeMessage
            .mockImplementationOnce(() => new Promise(resolve => (answerFirst = resolve)))
            .mockRejectedValueOnce(DOWN)
        const first = libraryStore.reload()
        await libraryStore.update([{ table: "manga", ids: ["a"] }]).catch(() => undefined)

        answerFirst([at("a", 1)])
        await first

        expect(ids(libraryStore.rows)).toEqual(["a"])
        expect(libraryStore.failed).toBe(true)
    })

    it("shows the rows a page action asked for while a newer read is on its way, until that one landed", async () => {
        const { libraryStore } = await freshStore()
        libraryStore.set([at("a", 1)])
        const answers: Array<(rows: LibraryManga[]) => void> = []
        sendRuntimeMessage.mockImplementation(() => new Promise(resolve => answers.push(resolve)))
        const action = libraryStore.ticket()
        const newer = libraryStore.update()

        expect(libraryStore.set([at("b", 2)], action)).toBe(true)
        expect(ids(libraryStore.rows)).toEqual(["b"])
        answers[0]!([at("c", 3)])
        expect(await newer).toBe(true)
        expect(libraryStore.set([at("b", 2)], action)).toBe(false)
        expect(ids(libraryStore.rows)).toEqual(["c"])
    })

    it("drops a background read's answer once a newer read has started", async () => {
        const { libraryStore } = await freshStore()
        libraryStore.set([at("a", 1)])
        const answers: Array<(rows: LibraryManga[]) => void> = []
        sendRuntimeMessage.mockImplementation(() => new Promise(resolve => answers.push(resolve)))
        const reads = [libraryStore.update(), libraryStore.update()]

        answers[0]!([at("b", 2)])
        expect(await reads[0]).toBe(false)
        expect(ids(libraryStore.rows)).toEqual(["a"])
        answers[1]!([at("c", 3)])
        expect(await reads[1]).toBe(true)
        expect(ids(libraryStore.rows)).toEqual(["c"])
    })

    it("lays an edit over every answer asked for before it, field by field, and over none asked for after", async () => {
        const { libraryStore } = await freshStore()
        libraryStore.set([{ ...at("a", 1), rating: 2, notes: "old" }, at("b", 1)])
        const asked = libraryStore.ticket()
        const edit = (change: Partial<LibraryManga>) =>
            (libraryStore.rows = libraryStore.rows.map(m => (m.id === "a" ? { ...m, ...change } : m)))
        edit({ rating: 5 })
        edit({ categories: ["kept"] })
        libraryStore.rows = libraryStore.rows.filter(m => m.id !== "b")

        libraryStore.set([{ ...at("a", 2), rating: 2, notes: "new" }, at("b", 1)], asked)
        expect(libraryStore.rows).toEqual([{ ...at("a", 2), rating: 5, notes: "new", categories: ["kept"] }])

        const later = libraryStore.ticket()
        libraryStore.set([{ ...at("a", 3), rating: 1 }, at("b", 3)], later)
        expect(libraryStore.rows).toEqual([{ ...at("a", 3), rating: 1 }, at("b", 3)])
    })

    it("lays an edit over the answer of a single title asked for before it", async () => {
        const { libraryStore } = await freshStore()
        libraryStore.set([at("a", 1)])
        let answer!: (rows: LibraryManga[]) => void
        sendRuntimeMessage.mockImplementation(() => new Promise(resolve => (answer = resolve)))
        const patch = libraryStore.update([{ table: "manga", ids: ["a"] }])
        libraryStore.rows = libraryStore.rows.map(m => ({ ...m, notes: "mine" }))
        answer([{ ...at("a", 2), notes: "before" }])
        await patch
        expect(libraryStore.rows).toEqual([{ ...at("a", 2), notes: "mine" }])
    })
})
