import { afterEach, expect, it, vi } from "vitest"
import { openApp, openPopup, opened, titleRow } from "./test-support/mounted-app"

afterEach(() => void vi.useRealTimers())

it("the popup's Library button opens the library itself, not the start page", async () => {
    const popup = await openPopup({ rows: [titleRow("a")], settings: { startPage: "discover" } })
    await popup.click("Library")
    expect(opened).toEqual(["chrome-extension://storyhoard/app.html?section=library"])
    const address = new URL(opened[0]!)

    const page = await openApp({ rows: [titleRow("a")], settings: { startPage: "discover" }, address })
    expect(page.nav.section).toBe("Library")
    expect(page.text()).toContain("Title a")

    const start = await openApp({ settings: { startPage: "discover" }, address: new URL("/app.html", address) })
    expect(start.nav.section).toBe("Discover")
})

it("an empty popup's Open library button does the same, and the empty library says how to start", async () => {
    const popup = await openPopup()
    await popup.click("Open library")
    expect(opened).toEqual(["chrome-extension://storyhoard/app.html?section=library"])

    const page = await openApp({ address: new URL(opened[0]!) })
    expect(page.text()).toContain("Your library is empty. Open a chapter on a site you read, or look for a title in")
    await page.click("Open Discover")
    expect(page.nav.section).toBe("Discover")
})

it("a library with titles, or one that could not be read, is not told how to start", async () => {
    const rows = [titleRow("a")]
    const full = await openApp({ rows })
    expect(full.text()).not.toContain("Open a chapter on a site you read")
    const unread = await openApp({
        rows,
        answers: { "library:list": async () => ({ ok: false, error: { code: "X", message: "no" } }) }
    })
    expect(unread.text()).not.toContain("Open a chapter on a site you read")
})
