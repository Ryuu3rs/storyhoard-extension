import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { openApp, titleRow, wait } from "./test-support/mounted-app"

// The two places that copy a text for support: the page of the problems, and the menu of a title.

const copied: string[] = []
let isRefused = false

beforeEach(() => {
    copied.length = 0
    isRefused = false
    vi.stubGlobal("navigator", {
        userAgent: "Mozilla/5.0 Chrome/140.0.0.0 Safari/537.36",
        clipboard: {
            writeText: async (text: string) => {
                if (isRefused) throw new Error("not allowed")
                copied.push(text)
            }
        }
    })
})
afterEach(() => void vi.useRealTimers())

const settled = async () => {
    await wait(100)
    await vi.dynamicImportSettled()
    await wait(200)
}
const odd = (name: string) => titleRow(name, { latestChapterNumber: 57004, latestWas: { number: 116, left: 57004 } })

describe("Copy for support on the page Fix updates", { timeout: 120_000 }, () => {
    const openFix = async (rows: ReturnType<typeof titleRow>[]) => {
        const page = await openApp({ section: "Sources", rows })
        await page.click("Fix updates")
        await settled()
        return page
    }

    it("says beside it that titles are in the text, and copies the log", async () => {
        const page = await openFix([odd("a")])
        expect(page.text()).toContain("Your titles are included, site names and account details are not.")
        await page.click("Copy for support")
        await settled()
        expect(page.button("Copied")).toBeTruthy()
        expect(copied).toHaveLength(1)
        expect(copied[0]).toContain("StoryHoard support log (format 2)")
        expect(copied[0]).toContain("browser: Chrome 140.0.0.0")
        expect(copied[0]).toContain('"Title a" (Source 1)')
        expect(copied[0]).toContain("latest: 57004 (from: typed, ")
        expect(copied[0]).not.toContain("reader.example")
        expect(page.text()).not.toContain("Too long")
        expect(page.button("Save as file")).toBeTruthy()
        await wait(2_000)
        expect(page.button("Copy for support")).toBeTruthy()
    })

    it("says when the text does not fit one message, and offers it as a file", async () => {
        const names = ["a", "b", "c", "d", "e", "f"].map(name => `${name}-with-a-name-as-long-as-many-of-them-are`)
        const read = { lastReadChapterNumber: 57004, lastReadChapterUrl: "https://reader.example/manga/a/57004" }
        const page = await openFix(names.map(name => ({ ...odd(name), ...read })))
        await page.click("Copy for support")
        await settled()
        expect(copied[0]!.length).toBeGreaterThan(1900)
        expect(page.text()).toContain("Too long for one Discord message, so send it as a file.")
    })

    it("says that the copy failed, and still offers the file", async () => {
        const page = await openFix([odd("a")])
        isRefused = true
        await page.click("Copy for support")
        await settled()
        expect(page.button("Copy failed")).toBeTruthy()
        expect(page.button("Save as file")).toBeTruthy()
    })
})

describe("Copy support info in a title's menu", () => {
    it("copies that title only, and does not carry its text over to the next title", async () => {
        const page = await openApp({ rows: [odd("a"), odd("b")] })
        await page.openTitle("reader.example:manga:a")
        await page.click("Copy support info")
        await settled()
        expect(copied).toHaveLength(1)
        expect(copied[0]).toContain("StoryHoard title info (format 2)")
        expect(copied[0]).toContain('"Title a"')
        expect(copied[0]).not.toContain("Title b")
        expect(page.text()).toContain("This title's name is included, site names and account details are not.")

        await page.openTitle("reader.example:manga:b")
        await settled()
        expect(page.text()).not.toContain("This title's name is included")
    })
})
