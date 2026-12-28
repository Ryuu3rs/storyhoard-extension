import { expect, test } from "@playwright/test"
import { chromium } from "./chromium.js"
import { readFileSync } from "node:fs"
import { chromiumExtension } from "../../src/paths.js"

async function openData() {
    const context = await chromium.launchPersistentContext("", {
        channel: "chromium",
        headless: true,
        viewport: { width: 1280, height: 900 },
        args: [`--disable-extensions-except=${chromiumExtension}`, `--load-extension=${chromiumExtension}`]
    })
    await context.route(/^https?:\/\//, route => route.fulfill({ status: 404, body: "" }))
    let [worker] = context.serviceWorkers()
    worker ??= await context.waitForEvent("serviceworker")
    const page = await context.newPage()
    await page.goto(`chrome-extension://${new URL(worker.url()).host}/app.html`, { waitUntil: "domcontentloaded" })
    await page
        .getByRole("navigation", { name: "Main navigation" })
        .getByRole("button", { name: "Data", exact: true })
        .click()
    await expect(page.getByRole("heading", { name: "Data", level: 1 })).toBeVisible()
    return { context, page }
}

async function download(page, button) {
    const [file] = await Promise.all([page.waitForEvent("download"), button.click()])
    return file
}

test("backups and logs download under the StoryHoard name, and a backup with the old name still restores", async () => {
    const { context, page } = await openData()
    try {
        const exportBackup = page.getByRole("button", { name: "Export", exact: true })
        const backup = await download(page, exportBackup)
        expect(backup.suggestedFilename()).toMatch(/^st-backup-\d{4}-\d{2}-\d{2}\.json$/)
        const envelope = JSON.parse(readFileSync(await backup.path(), "utf8"))

        await page.getByPlaceholder("Optional passphrase to encrypt").fill("long test phrase")
        const locked = await download(page, exportBackup)
        expect(locked.suggestedFilename()).toMatch(/^st-backup-\d{4}-\d{2}-\d{2}\.encrypted\.json$/)

        const log = await download(page, page.getByRole("button", { name: "Export log" }))
        expect(log.suggestedFilename()).toMatch(/^st-diagnostic-log-\d{4}-\d{2}-\d{2}\.txt$/)

        envelope.data.manga = [
            {
                id: "demo:manga:paper-lantern",
                title: "Paper Lantern",
                normalizedTitle: "paper lantern",
                authors: [],
                status: "ongoing",
                sourceId: "demo",
                sourceUrl: "https://demo-reader.test/series/paper-lantern",
                addedAt: 1,
                updatedAt: 1
            }
        ]
        await page.getByLabel("Restore from a backup file").setInputFiles({
            name: "amr-backup-2026-01-01.json",
            mimeType: "application/json",
            buffer: Buffer.from(JSON.stringify(envelope))
        })
        await expect(page.getByText("Imported 1 manga")).toBeVisible()
    } finally {
        await context.close()
    }
})
