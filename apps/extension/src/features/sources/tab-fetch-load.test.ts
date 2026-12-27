import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const PAGE = "https://reader.example/manga/title"

type Listener = (tabId: number, info: { status?: string }, tab?: { url?: string }) => void

function stubBrowser(initialTab: { status: string; url: string }) {
    const listeners = new Set<Listener>()
    const tab = { id: 7, ...initialTab }
    const executeScript = vi.fn(async () => [{ result: "<html>page</html>" }])
    vi.stubGlobal("browser", {
        tabs: {
            create: vi.fn(async () => ({ id: 7 })),
            get: vi.fn(async () => ({ ...tab })),
            remove: vi.fn(async () => {}),
            onUpdated: {
                addListener: (listener: Listener) => listeners.add(listener),
                removeListener: (listener: Listener) => listeners.delete(listener)
            }
        },
        scripting: { executeScript }
    })
    return {
        executeScript,
        navigate(status: string, url: string) {
            tab.status = status
            tab.url = url
            for (const listener of [...listeners]) listener(7, { status }, { url })
        }
    }
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0))
const OWN = ["https://reader.example/*"]
const BOT_CHECK = "<title>Just a moment...</title>"

const { fetchChapterHtmlViaTab } = await import("./tab-fetch")

describe("looking at a page again", () => {
    beforeEach(() => vi.useFakeTimers())
    afterEach(() => {
        vi.useRealTimers()
        vi.unstubAllGlobals()
    })

    // What each look finds. The last one stays. An error is one of a page that was just being replaced.
    async function reading(looks: (string | Error)[], isRead?: (html: string) => Promise<boolean>) {
        const fake = stubBrowser({ status: "complete", url: PAGE })
        let at = 0
        fake.executeScript.mockImplementation(async () => {
            const look = looks[Math.min(at++, looks.length - 1)]!
            if (look instanceof Error) throw look
            return [{ result: look }]
        })
        const read = fetchChapterHtmlViaTab(PAGE, OWN, isRead).catch((error: Error) => error.message)
        await vi.runAllTimersAsync()
        return [await read, at]
    }
    const gone = new Error("Frame with ID 0 was removed.")
    const listsChapters = async (html: string) => html.includes("chapter")

    it("reads the real page after a bot check that was replaced in the middle of a look", async () => {
        expect(await reading([BOT_CHECK, gone, "<html>page</html>"])).toEqual(["<html>page</html>", 3])
        expect(await reading(["", "<html>page</html>"])).toEqual(["<html>page</html>", 2])
    })

    it("waits for what a script adds later, but looks four times at most", async () => {
        expect(await reading(["bare", "bare", "a chapter"], listsChapters)).toEqual(["a chapter", 3])
        expect(await reading(["bare"], listsChapters)).toEqual(["bare", 4])
        expect(await reading(["bare"])).toEqual(["bare", 1])
    })

    it("gives up after six looks at a bot check or at a page that is never there", async () => {
        expect(await reading([BOT_CHECK], listsChapters)).toEqual([BOT_CHECK, 6])
        expect(await reading([gone], listsChapters)).toEqual([gone.message, 6])
    })

    it.each(["Frame with ID 0 is showing error page", "Missing host permission for the tab"])(
        "does not look again at the browser's own page for a site that cannot be reached: %s",
        async message => {
            expect(await reading([new Error(message)], listsChapters)).toEqual([message, 1])
        }
    )

    it("closes the tab of a page that hangs while it is read, and does not look again", async () => {
        const fake = stubBrowser({ status: "complete", url: PAGE })
        fake.executeScript.mockImplementation(() => new Promise(() => {}))
        const ended = vi.fn()
        void fetchChapterHtmlViaTab(PAGE, OWN, listsChapters).catch((error: Error) => ended(error.message))
        await vi.advanceTimersByTimeAsync(20_000)
        expect(ended).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(40_000)
        expect(ended).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("timed out"))
        expect(fake.executeScript).toHaveBeenCalledTimes(1)
        expect(browser.tabs.remove).toHaveBeenCalledExactlyOnceWith(7)
        expect(vi.getTimerCount()).toBe(0)
    })

    it("stops when the tab is closed or moves to another site between two looks", async () => {
        for (const isClosed of [true, false]) {
            const fake = stubBrowser({ status: "complete", url: PAGE })
            fake.executeScript.mockImplementation(async () => {
                if (isClosed) browser.tabs.get = vi.fn(async () => Promise.reject(new Error("No tab with id: 7")))
                else fake.navigate("complete", "https://other.example/")
                throw gone
            })
            const read = fetchChapterHtmlViaTab(PAGE, OWN, listsChapters).catch((error: Error) => error.message)
            await vi.runAllTimersAsync()
            expect(await read).toMatch(isClosed ? /No tab/ : /redirected away/)
            expect(fake.executeScript).toHaveBeenCalledTimes(1)
        }
    })
})

describe("waiting for a background tab to load", () => {
    beforeEach(() => vi.clearAllMocks())
    afterEach(() => vi.unstubAllGlobals())

    it("does not read a new tab still on about:blank that already says complete", async () => {
        const fake = stubBrowser({ status: "complete", url: "about:blank" })
        const read = fetchChapterHtmlViaTab(PAGE, ["https://reader.example/*"])
        await flush()
        await flush()
        expect(fake.executeScript).not.toHaveBeenCalled()

        fake.navigate("complete", "about:blank")
        await flush()
        expect(fake.executeScript).not.toHaveBeenCalled()

        fake.navigate("loading", PAGE)
        fake.navigate("complete", PAGE)
        await expect(read).resolves.toBe("<html>page</html>")
        expect(fake.executeScript).toHaveBeenCalledTimes(1)
    })

    it("reads straight away when the page finished before the listener attached", async () => {
        const fake = stubBrowser({ status: "complete", url: PAGE })
        await expect(fetchChapterHtmlViaTab(PAGE, ["https://reader.example/*"])).resolves.toBe("<html>page</html>")
        expect(fake.executeScript).toHaveBeenCalledTimes(1)
    })

    it("still refuses a page that really moved to another site", async () => {
        const fake = stubBrowser({ status: "loading", url: PAGE })
        const read = fetchChapterHtmlViaTab(PAGE, ["https://reader.example/*"])
        await flush()
        fake.navigate("complete", "https://other.example/")
        await expect(read).rejects.toThrow(/redirected away/)
        expect(fake.executeScript).not.toHaveBeenCalled()
    })
})
