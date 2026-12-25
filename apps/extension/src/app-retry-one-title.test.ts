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

    it("says in words that its site was in trouble, and stays hidden when it was before", async () => {
        const inTrouble = (mangaId: string, status: number) => ({
            ...busySite(mangaId),
            message: `Request failed with status ${status}`,
            cause: `http-${status}`
        })
        await browser.storage.local.set({
            fixitHidden: { [`${B}|Request failed with status 502`]: true },
            updateStatus: {
                checked: 3,
                updated: 0,
                failed: 2,
                checkedAt: 2,
                errors: [inTrouble(A, 503), inTrouble(B, 502)]
            }
        })
        await page.goTo("Library")
        await page.goTo("Sources")
        await page.click("Fix updates")
        await wait(100)
        const rows = [...page.target.querySelectorAll("#fixit-retry .fixit-row")].map(row => row.textContent)
        expect(rows).toHaveLength(1)
        expect(rows[0]).toContain("Title a")
        expect(rows[0]).toContain("Site had a problem")
        expect(rows[0]).not.toMatch(/status|\d{3}/)
    })

    it("shows its page here when it has no address to open", async () => {
        await click("Open the page of Title c on its site")
        await wait(500)
        expect(opened).toEqual([])
        expect(page.target.querySelector('[role="dialog"]')?.textContent).toContain("Title c")
    })
})

// The site has a row about its chapter list, which names the title. Once the reader closed that row, the title is
// listed by itself.
describe("a title whose site has a row the reader closed", () => {
    const SITE = "reader.example"
    let page: OpenApp
    beforeEach(async () => {
        page = await openApp({ section: "Sources", rows: [titleRow("a"), titleRow("b")] })
        await browser.storage.local.set({
            fixitHidden: { [`short|${SITE}`]: true },
            updateStatus: {
                checked: 2,
                updated: 0,
                failed: 1,
                checkedAt: 1,
                errors: [busySite(A)],
                failedTitleIds: { [SITE]: [A] },
                shortLists: { [SITE]: 1 },
                listTitles: [{ mangaId: A, sourceId: SITE, kind: "short" }],
                pausedUntil: { [SITE]: 0 }
            }
        })
        await page.click("Fix updates")
        await wait(100)
    })
    const press1 = async (name: string) => {
        press(page.target.querySelector<HTMLElement>(`#fixit-retry button[aria-label="${name}"]`)!)
        await wait(200)
    }

    it("says why a retry did nothing", async () => {
        page.answers["updates:check"] = async () => ({ ok: true, data: { started: false, alreadyRunning: true } })
        await press1("Retry Title a")
        expect(page.text()).toContain("Another update check is running. Try again when it finishes.")
    })

    it("can be hidden like any other", async () => {
        await press1("Hide this problem")
        expect(page.target.querySelector("#fixit-retry")).toBeNull()
        expect((await browser.storage.local.get("fixitHidden"))["fixitHidden"]).toEqual({
            [`short|${SITE}`]: true,
            [`${A}|Too many requests`]: true
        })
    })
})
