import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { openApp, opened, titleRow, wait, type OpenApp } from "./test-support/mounted-app"
import { press } from "./test-support/mounted-page"

// "Will retry on their own" on the Sources page: each title there can be tried again and opened by itself.

afterEach(() => void vi.useRealTimers())

const [A, B, C] = ["a", "b", "c"].map(name => titleRow(name).id) as [string, string, string]
const busySite = (mangaId: string) => ({
    mangaId,
    title: mangaId,
    message: "",
    sourceId: "reader.example",
    cause: "http-429"
})

describe("a title that is retried later", () => {
    let page: OpenApp
    beforeEach(async () => {
        page = await openApp({
            section: "Sources",
            rows: [
                titleRow("a", { mangaUrl: "https://reader.example/manga/a", latestChapterNumber: 90 }),
                titleRow("b"),
                titleRow("c", { sourceUrl: "amr:import", mangaUrl: "amr:import" })
            ]
        })
        await browser.storage.local.set({
            updateStatus: {
                checked: 3,
                updated: 0,
                failed: 3,
                checkedAt: 1,
                errors: [A, B, C].map(busySite),
                failedTitleIds: { "reader.example": [A, B, C] }
            }
        })
        await page.click("Fix updates")
    })
    const button = (name: string) =>
        page.target.querySelector<HTMLButtonElement>(`#fixit-retry button[aria-label="${name}"]`)!
    const click = async (name: string) => {
        press(button(name))
        await wait(0)
    }
    const checks = () => page.sent.filter(({ type }) => type === "updates:check")

    it("is checked alone, and only its own row changes", async () => {
        await click("Retry Title a")
        expect(checks()).toEqual([{ type: "updates:check", mangaIds: [A] }])
        await wait(1_000)
        // The site is not one the reader added, so what the check really finds is a link to repair.
        expect(button("Retry Title a")).toBeNull()
        expect(button("Retry Title b").disabled).toBe(false)
        expect(button("Retry Title c").disabled).toBe(false)
        const status = (await browser.storage.local.get("updateStatus"))["updateStatus"] as {
            errors: { mangaId: string }[]
            relinkTitles: { mangaId: string }[]
        }
        expect(status.errors.map(({ mangaId }) => mangaId)).toEqual([B, C])
        expect(status.relinkTitles.map(({ mangaId }) => mangaId)).toEqual([A])
    })
    it("opens its own page on the site, not its latest chapter", async () => {
        await click("Open the page of Title a on its site")
        expect(opened).toEqual(["https://reader.example/manga/a"])
    })

    it("shows its page here when it has no address to open", async () => {
        await click("Open the page of Title c on its site")
        await wait(500)
        expect(opened).toEqual([])
        expect(page.target.querySelector('[role="dialog"]')?.textContent).toContain("Title c")
    })
})
