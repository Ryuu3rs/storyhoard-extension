import { afterEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "./core/db/database"
import { openApp, titleRow, wait } from "./test-support/mounted-app"
import { press } from "./test-support/mounted-page"

// What is done to all selected titles reaches only titles on the screen: not the ones the "Not interested" list stands
// in for, and not one that left the list after it was selected.
afterEach(() => void vi.useRealTimers())

const id = (name: string) => `reader.example:manga:${name}`
const row = (name: string) =>
    titleRow(name, {
        latestChapterNumber: 9,
        latestChapterId: `${name}:9`,
        lastReadChapterNumber: 3,
        lastReadAt: 5,
        categories: ["keep"]
    })

async function open() {
    const page = await openApp({ rows: [row("a"), row("b"), row("c")] })
    await browser.storage.local.set({ hiddenSuggestions: [{ anilistId: 900, title: "Sent Away" }] })
    const { libraryPage } = await import("./ui/stores/library-page.svelte")
    const tools = () => press(page.target.querySelector<HTMLElement>('[aria-label="Library tools"]')!)
    const { sendRuntimeMessage } = await import("./runtime")
    return {
        ...page,
        libraryPage,
        // What another window asks the background for.
        ask: sendRuntimeMessage,
        bar: () => page.target.querySelector(".lib-ctxbar"),
        sentAway: () => page.target.querySelector("[data-not-interested]"),
        async select() {
            tools()
            await wait(0)
            await page.click("Select titles")
        },
        async selectAll() {
            await page.click("Select all")
        },
        async openSentAway() {
            await page.click("More", ".lib-more")
            await page.click("Not interested", ".lib-more")
            await wait(100)
        },
        stored: () => page.db.manga.orderBy("id").toArray() as Promise<LibraryManga[]>
    }
}
type Page = Awaited<ReturnType<typeof open>>

const setStatus = (page: Page) =>
    press(page.target.querySelector<HTMLElement>('[aria-label="Set status for selected"]')!, "change", {
        currentTarget: { value: "dropped" }
    })
const acts: Record<string, { act: (page: Page) => Promise<void>; done: (row: LibraryManga | undefined) => boolean }> = {
    remove: {
        act: async page => {
            await page.click("Remove", ".lib-ctxbar")
            await page.click("Confirm remove", ".lib-ctxbar")
        },
        done: manga => manga === undefined
    },
    tags: {
        act: async page => {
            await page.type(".lib-ctx-tags", "sea")
            await page.click("Add tags")
        },
        done: manga => manga?.categories?.includes("sea") ?? false
    },
    status: { act: async page => setStatus(page), done: manga => manga?.readingStatus === "dropped" },
    "caught up": { act: page => page.click("Mark caught up"), done: manga => manga?.lastReadChapterNumber === 9 },
    manual: { act: page => page.click("Mark manual"), done: manga => manga?.manualTracking === true }
}

describe("the Not interested list and the selected titles", () => {
    it("ends the selection and leaves no bar", async () => {
        const page = await open()
        await page.select()
        await page.selectAll()
        expect(page.libraryPage.selectedIds.size).toBe(3)
        await page.openSentAway()
        expect(page.sentAway()?.textContent).toContain("Sent Away")
        expect(page.bar()).toBeNull()
        expect(page.libraryPage.selectMode).toBe(false)
        expect(page.libraryPage.selectedIds.size).toBe(0)
    })

    it("gives way to the titles when the reader starts to select", async () => {
        const page = await open()
        await page.openSentAway()
        await page.select()
        await wait(100)
        expect(page.sentAway()).toBeNull()
        expect(page.bar()).not.toBeNull()
        expect(page.text()).toContain("Title a")
    })

    it("lets nothing be selected behind it, however the selection comes about", async () => {
        const page = await open()
        await page.openSentAway()
        page.libraryPage.selectMode = true
        page.libraryPage.selectedIds = new Set([id("a")])
        await wait(100)
        expect(page.bar()).toBeNull()
        expect(page.libraryPage.selectedIds.size).toBe(0)
    })
})

describe.each(Object.entries(acts))("%s for all selected titles", (_name, { act, done }) => {
    const reached = async (page: Page) => {
        await wait(2_000)
        const rows = await page.stored()
        return ["a", "b", "c"].filter(name => done(rows.find(manga => manga.id === id(name))))
    }

    it("reaches the titles on the screen", async () => {
        const page = await open()
        await page.select()
        await page.selectAll()
        await act(page)
        expect(await reached(page)).toEqual(["a", "b", "c"])
    })

    it("reaches nothing while the Not interested list is open", async () => {
        const page = await open()
        await page.select()
        await page.selectAll()
        await page.openSentAway()
        await act(page).catch(() => undefined)
        expect(await reached(page)).toEqual([])
    })

    it("leaves out a title that a filter took off the screen", async () => {
        const page = await open()
        await page.select()
        await page.selectAll()
        page.libraryPage.sourceFilter = "nowhere.example"
        await wait(100)
        page.libraryPage.sourceFilter = ""
        await wait(100)
        expect(page.libraryPage.selectedIds.size).toBe(0)
        page.libraryPage.selectedIds = new Set([id("b")])
        await wait(0)
        await act(page)
        expect(await reached(page)).toEqual(["b"])
    })

    it("leaves out a title that another window moved out of the list", async () => {
        const page = await open()
        page.libraryPage.categoryFilter = "keep"
        await wait(100)
        await page.select()
        await page.selectAll()
        expect(page.libraryPage.selectedIds.size).toBe(3)
        await page.ask({ type: "library:categories", mangaId: id("c"), remove: ["keep"] })
        await wait(500)
        await act(page)
        expect(await reached(page)).toEqual(["a", "b"])
    })
})

it("asks again when the list changes between Remove and Confirm", async () => {
    const page = await open()
    await page.select()
    await page.selectAll()
    await page.click("Remove", ".lib-ctxbar")
    await page.ask({ type: "library:remove", mangaId: id("c") })
    await wait(500)
    expect(page.bar()?.textContent).not.toContain("Confirm remove")
    await page.click("Remove", ".lib-ctxbar")
    await wait(1_000)
    expect((await page.stored()).map(manga => manga.id)).toEqual([id("a"), id("b")])
})
