import { fakeBrowser } from "wxt/testing"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

async function freshStore() {
    vi.resetModules()
    return (await import("./library-page.svelte")).libraryPage
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe("remembered Filter tab", () => {
    beforeEach(async () => {
        vi.useRealTimers()
        vi.stubGlobal("browser", fakeBrowser)
        await fakeBrowser.storage.local.clear()
    })
    afterEach(() => vi.unstubAllGlobals())

    it("starts on Status, and keeps the picked tab across a reload", async () => {
        const page = await freshStore()
        await page.loadFilterTab()
        expect(page.filterTab).toBe("status")
        page.pickFilterTab("genre")
        expect(page.filterTab).toBe("genre")
        const reloaded = await freshStore()
        await reloaded.loadFilterTab()
        expect(reloaded.filterTab).toBe("genre")
    })

    it("ignores a stored value that is not a tab", async () => {
        await fakeBrowser.storage.local.set({ libraryFilterTab: "freshness" })
        const page = await freshStore()
        await page.loadFilterTab()
        expect(page.filterTab).toBe("status")
    })

    it("keeps a tab picked before the stored one has loaded", async () => {
        await fakeBrowser.storage.local.set({ libraryFilterTab: "source" })
        const page = await freshStore()
        const loading = page.loadFilterTab()
        page.pickFilterTab("rating")
        await loading
        expect(page.filterTab).toBe("rating")
    })

    it("still switches tabs when storage fails", async () => {
        const fail = () => Promise.reject(new Error("no storage"))
        vi.stubGlobal("browser", { storage: { local: { get: fail, set: fail } } })
        const page = await freshStore()
        await page.loadFilterTab()
        page.pickFilterTab("tags")
        expect(page.filterTab).toBe("tags")
    })
})

describe("library page store", () => {
    it("lands on one tag or one source, once", async () => {
        const page = await freshStore()
        expect(page.takeLanding()).toBe(false)
        page.showOnly({ source: "site-a" })
        page.showOnly({ tag: "weekly" })
        expect([page.categoryFilter, page.sourceFilter]).toEqual(["weekly", ""])
        expect(page.takeLanding()).toBe(true)
        expect(page.takeLanding()).toBe(false)
        expect(page.categoryFilter).toBe("weekly")
    })

    it("toggles a title in and out of the selection with a new set each time", async () => {
        const page = await freshStore()
        const before = page.selectedIds
        page.toggleSelect("a")
        expect([...page.selectedIds]).toEqual(["a"])
        expect(page.selectedIds).not.toBe(before)
        page.toggleSelect("a")
        expect(page.selectedIds.size).toBe(0)
    })

    it("clears the selection, select mode and the bulk message together", async () => {
        const page = await freshStore()
        page.selectMode = true
        page.toggleSelect("a")
        page.bulkMessage = "Removed 1 of 2."
        page.clearSelection()
        expect(page.selectMode).toBe(false)
        expect(page.selectedIds.size).toBe(0)
        expect(page.bulkMessage).toBe("")
    })

    it("arms remove only for the exact id set, and lapses after five seconds", async () => {
        const page = await freshStore()
        page.armBulkRemove("a\nb")
        expect(page.bulkRemoveArmed).toBe(true)
        expect(page.isArmedFor("a\nb")).toBe(true)
        expect(page.isArmedFor("a")).toBe(false)
        vi.advanceTimersByTime(4999)
        expect(page.isArmedFor("a\nb")).toBe(true)
        vi.advanceTimersByTime(1)
        expect(page.bulkRemoveArmed).toBe(false)
        expect(page.isArmedFor("a\nb")).toBe(false)
    })

    it("disarms remove whenever the selection changes or is cleared", async () => {
        const page = await freshStore()
        page.armBulkRemove("a")
        page.toggleSelect("b")
        expect(page.isArmedFor("a")).toBe(false)
        page.armBulkRemove("a")
        page.clearSelection()
        expect(page.bulkRemoveArmed).toBe(false)
    })

    it("works when its actions are passed around as plain callbacks", async () => {
        const page = await freshStore()
        const { toggleSelect, clearSelection, disarmBulkRemove } = page
        toggleSelect("a")
        expect(page.selectedIds.has("a")).toBe(true)
        page.armBulkRemove("a")
        disarmBulkRemove()
        expect(page.bulkRemoveArmed).toBe(false)
        clearSelection()
        expect(page.selectedIds.size).toBe(0)
    })
})
