import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../../database"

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
        const { LIBRARY_TABLES, PAGE_DEBOUNCE_MS } = await import("../../page-refresh")
        const reload = vi.fn()
        libraryStore.listen(reload)
        expect(subscribeChangesWhenVisible).toHaveBeenCalledWith(LIBRARY_TABLES, expect.any(Function), {
            debounceMs: PAGE_DEBOUNCE_MS,
            everyShow: true
        })
        const listener = subscribeChangesWhenVisible.mock.calls[0]![1] as (batch: unknown) => void

        listener([{ table: "manga", ids: ["a"], fields: ["listBaselinePending"] }])
        expect(reload).not.toHaveBeenCalled()
        listener([{ table: "manga", ids: ["a"], fields: ["title"] }])
        expect(reload).toHaveBeenCalledTimes(1)
        listener(undefined)
        expect(reload).toHaveBeenCalledTimes(2)
    })
})
