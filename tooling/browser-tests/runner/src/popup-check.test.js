import { expect, test } from "@playwright/test"
import { mkdirSync } from "node:fs"
import path from "node:path"
import { extensionDb } from "./extension-db.js"
import { HOST, openLibrary, pasteChapter } from "./fixtures/synced-site.js"

const SHOTS = process.env.POPUP_SHOTS

// Of a site this device does not have.
const NOT_CONNECTED = {
    id: "gone-demo:manga:far-series",
    title: "Far Series",
    normalizedTitle: "far series",
    authors: [],
    status: "ongoing",
    sourceId: "gone-demo",
    sourceUrl: "https://gone-demo.net/series/far-series/chapter-1",
    sourceMangaId: "far-series",
    mangaUrl: "https://gone-demo.net/series/far-series",
    addedAt: 1,
    updatedAt: 1
}

test("the popup checks for new chapters and says what came of it", async () => {
    test.setTimeout(120_000)
    const { context, app, close } = await openLibrary()
    try {
        await pasteChapter(app, `https://${HOST}/chapter/demo-series_142/chapter-5`)
        const popup = await context.newPage()
        await popup.setViewportSize({ width: 400, height: 460 })
        await popup.goto(new URL("/popup.html", app.url()).href, { waitUntil: "domcontentloaded" })
        const shoot = async name => {
            if (!SHOTS) return
            mkdirSync(SHOTS, { recursive: true })
            await popup.screenshot({ path: path.join(SHOTS, `popup-${name}.png`) })
        }
        const button = popup.locator(".check button.icon")
        await expect(button).toHaveText("Check for new chapters")
        await shoot("before")

        // A check of one title is over too soon to be seen, so its progress is written as the background writes it.
        const write = progress =>
            popup.evaluate(updateProgress => chrome.storage.local.set({ updateProgress }), progress)
        const run = { done: 12, total: 40, startedAt: Date.now(), at: Date.now() }
        await write({ ...run, running: true })
        await expect(button).toHaveText("Checking 12 of 40…")
        await expect(button).toBeDisabled()
        await shoot("checking")
        await write({ ...run, running: false })
        await expect(button).toBeEnabled()

        const result = popup.locator(".check [role=status]")
        await button.click()

        await expect(result).toHaveText("1 title updates when you open its site.", { timeout: 40_000 })
        await expect(popup.getByRole("button", { name: "See details" })).toHaveCount(0)
        await expect(button).toBeEnabled()
        await shoot("on-visit")

        await app.evaluate(extensionDb, { put: { manga: [NOT_CONNECTED] } })
        await button.click()

        await expect(result).toHaveText(
            "None of your titles could be checked. 1 title updates when you open its site.",
            { timeout: 40_000 }
        )
        await expect(button).toBeEnabled()
        await expect(button).toHaveText("Check for new chapters")
        await shoot("after")

        const [fixes] = await Promise.all([
            context.waitForEvent("page"),
            popup.getByRole("button", { name: "See details" }).click()
        ])
        await expect(fixes.locator('nav [aria-current="page"]').first()).toHaveText(/Sources/)
        await expect(fixes.getByRole("button", { name: /^Fix updates/ })).toHaveAttribute("aria-current", "page")
    } finally {
        await close()
    }
})
