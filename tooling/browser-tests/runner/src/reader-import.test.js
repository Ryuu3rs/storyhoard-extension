import { expect, test } from "@playwright/test"
import path from "node:path"
import { chromium } from "playwright"
import { chromiumExtension } from "../../src/paths.js"

// Import from another reader, in the built extension: the preview groups what the file will change
// against the library, the import does what the preview said, and Undo puts the library back.
// Titles are made up and every url is on an .example host.

const SHOTS = process.env.AMR_SHOTS

const seed = manga =>
    new Promise((resolve, reject) => {
        const open = indexedDB.open("all-mangas-reader")
        open.onerror = () => reject(open.error)
        open.onsuccess = () => {
            const db = open.result
            const tx = db.transaction(["manga"], "readwrite")
            for (const m of manga) tx.objectStore("manga").put(m)
            tx.oncomplete = () => {
                db.close()
                resolve()
            }
            tx.onerror = () => reject(tx.error)
        }
    })

const readRow = id =>
    new Promise((resolve, reject) => {
        const open = indexedDB.open("all-mangas-reader")
        open.onerror = () => reject(open.error)
        open.onsuccess = () => {
            const db = open.result
            const req = db.transaction(["manga"]).objectStore("manga").get(id)
            req.onsuccess = () => {
                db.close()
                resolve(req.result ?? null)
            }
            req.onerror = () => reject(req.error)
        }
    })

const backupFile = JSON.stringify({
    version: 2,
    mangas: [
        { manga: ["/series/glass-harbor", "Glass Harbor Chronicle", 1, 0, 0], track: [{ s: 2, r: 0, l: 44 }] },
        { manga: ["/series/paper-kite", "Paper Kite Almanac", 1, 0, 0], categories: ["Weekly"] }
    ]
})

test("reader import previews the changes, applies them, and can be undone", async () => {
    const context = await chromium.launchPersistentContext("", {
        channel: "chromium",
        headless: true,
        viewport: { width: 1280, height: 1000 },
        args: [`--disable-extensions-except=${chromiumExtension}`, `--load-extension=${chromiumExtension}`]
    })
    try {
        await context.route(/^https?:\/\//, route => route.fulfill({ status: 404, body: "" }))
        let [worker] = context.serviceWorkers()
        worker ??= await context.waitForEvent("serviceworker")
        const page = await context.newPage()
        const errors = []
        page.on("pageerror", e => errors.push(String(e)))
        await page.goto(`chrome-extension://${new URL(worker.url()).host}/app.html`, { waitUntil: "domcontentloaded" })
        await page.waitForTimeout(1500)
        await page.evaluate(seed, [
            {
                id: "glass",
                title: "Glass Harbor Chronicle",
                normalizedTitle: "glass harbor chronicle",
                authors: [],
                status: "ongoing",
                sourceId: "demo",
                sourceMangaId: "glass",
                sourceUrl: "https://reader.example/series/glass",
                mangaUrl: "https://reader.example/series/glass",
                addedAt: 1,
                updatedAt: 1,
                lastReadChapterNumber: 20,
                latestChapterNumber: 30
            }
        ])
        await page.reload({ waitUntil: "domcontentloaded" })
        await page
            .getByRole("navigation", { name: "Main navigation" })
            .getByRole("button", { name: "Data", exact: true })
            .click()

        await page.getByLabel("Backup format").selectOption("tachiyomi-json")
        await page.locator('input[type="file"][accept=".json"]').setInputFiles({
            name: "tachiyomi_2021-01-01.json",
            mimeType: "application/json",
            buffer: Buffer.from(backupFile)
        })

        const preview = page.locator(".reader-import-group")
        await expect(preview.filter({ hasText: "New to your library" })).toContainText("1 ·")
        const moving = preview.filter({ hasText: "progress moves up" })
        await expect(moving).toContainText("1 ·")
        await moving.locator("summary").click()
        await expect(moving).toContainText("Glass Harbor Chronicle: chapter 20 to 44")
        if (SHOTS) await page.screenshot({ path: path.join(SHOTS, "reader-import-preview.png"), fullPage: false })
        expect((await page.evaluate(readRow, "glass")).lastReadChapterNumber).toBe(20)

        await page.locator(".reader-import-preview").getByRole("button", { name: "Import", exact: true }).click()
        await expect(page.getByText(/Added 1 titles, moved progress up on 1/)).toBeVisible()
        expect((await page.evaluate(readRow, "glass")).lastReadChapterNumber).toBe(44)
        if (SHOTS) await page.screenshot({ path: path.join(SHOTS, "reader-import-done.png"), fullPage: false })

        await page.getByRole("button", { name: "Undo this import" }).click()
        await expect(page.getByText("Import undone.")).toBeVisible()
        expect((await page.evaluate(readRow, "glass")).lastReadChapterNumber).toBe(20)
        expect(await page.evaluate(readRow, "import:manga:paper kite almanac")).toBeNull()
        expect(errors).toEqual([])
    } finally {
        await context.close()
    }
})
