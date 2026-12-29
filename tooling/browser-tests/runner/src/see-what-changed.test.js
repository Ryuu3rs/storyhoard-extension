import { mkdirSync } from "node:fs"
import path from "node:path"
import { expect, test } from "@playwright/test"
import { chromium } from "./chromium.js"
import { artifactsDirectory, chromiumExtension } from "../../src/paths.js"

const RELEASES = "https://github.com/Ryuu3rs/storyhoard-extension/releases/tag/v"
const SHOTS = process.env.JOURNEY_SHOTS ?? path.join(artifactsDirectory, "journey-shots")
mkdirSync(SHOTS, { recursive: true })

test("the version leads to its changes, and the switch to see them after an update is kept", async () => {
    const context = await chromium.launchPersistentContext("", {
        channel: "chromium",
        headless: true,
        viewport: { width: 1280, height: 800 },
        args: [`--disable-extensions-except=${chromiumExtension}`, `--load-extension=${chromiumExtension}`]
    })
    try {
        await context.route("https://github.com/**", route => route.fulfill({ body: "changes" }))
        let [worker] = context.serviceWorkers()
        worker ??= await context.waitForEvent("serviceworker")
        const page = await context.newPage()
        await page.goto(`chrome-extension://${new URL(worker.url()).host}/app.html`, { waitUntil: "domcontentloaded" })
        const version = await page.evaluate(() => chrome.runtime.getManifest().version)

        const [changes] = await Promise.all([context.waitForEvent("page"), page.locator("a.sidebar-version").click()])
        await changes.waitForURL(RELEASES + version)
        await changes.close()

        await page
            .getByRole("navigation", { name: "Main navigation" })
            .getByRole("button", { name: "Settings", exact: true })
            .click()
        const row = page.locator(".settings-row", { hasText: "See what changed after an update" })
        await expect(row.getByRole("link", { name: `v${version}` })).toHaveAttribute("href", RELEASES + version)
        const option = row.getByRole("checkbox")
        await expect(option).not.toBeChecked()
        await row.locator(".track").click()
        await expect
            .poll(() =>
                worker.evaluate(
                    async () => (await chrome.storage.local.get("settings")).settings?.showChangesAfterUpdate
                )
            )
            .toBe(true)
        await page.reload({ waitUntil: "domcontentloaded" })
        await page
            .getByRole("navigation", { name: "Main navigation" })
            .getByRole("button", { name: "Settings", exact: true })
            .click()
        await expect(option).toBeChecked()
        await row.scrollIntoViewIfNeeded()
        await page.screenshot({ path: path.join(SHOTS, "see-what-changed.png") })
    } finally {
        await context.close()
    }
})
