import { expect, test } from "@playwright/test"
import { chromium } from "playwright"
import { mkdirSync } from "node:fs"
import path from "node:path"
import { artifactsDirectory, chromiumExtension } from "../../src/paths.js"
import { putProtected } from "./protected-store.js"

// The Data page's safety band reads real state: snapshots, the weeb.ltd account, the gist and AniList.
// A fresh install warns that nothing is off this device; a linked account, a recent gist push and a recent
// AniList sync turn every place ok. Service settings open inline under the cards. Hosts are stubbed.

const SHOTS = process.env.JOURNEY_SHOTS ?? path.join(artifactsDirectory, "journey-shots")
mkdirSync(SHOTS, { recursive: true })

const HOUR = 60 * 60 * 1000
const row = (id, title) => ({
    id,
    title,
    normalizedTitle: title.toLowerCase(),
    authors: [],
    status: "ongoing",
    sourceId: "demo",
    sourceUrl: `https://demo-reader.test/series/${id}/chapter-1`,
    sourceMangaId: id,
    mangaUrl: `https://demo-reader.test/series/${id}`,
    addedAt: 1,
    updatedAt: 1
})

const seedDb = ({ manga, backups }) =>
    new Promise((resolve, reject) => {
        const open = indexedDB.open("all-mangas-reader")
        open.onerror = () => reject(open.error)
        open.onsuccess = () => {
            const db = open.result
            const tx = db.transaction(["manga", "backups"], "readwrite")
            for (const m of manga) tx.objectStore("manga").put(m)
            for (const b of backups) tx.objectStore("backups").add(b)
            tx.oncomplete = () => {
                db.close()
                resolve()
            }
            tx.onerror = () => reject(tx.error)
        }
    })

async function openData({ width, theme = "dark", connected = false, snapshots = 2 }) {
    const context = await chromium.launchPersistentContext("", {
        channel: "chromium",
        headless: true,
        viewport: { width, height: 1000 },
        args: [`--disable-extensions-except=${chromiumExtension}`, `--load-extension=${chromiumExtension}`]
    })
    await context.route(/^https?:\/\//, route =>
        route.fulfill({ status: 404, contentType: "application/json", body: "{}" })
    )
    let [worker] = context.serviceWorkers()
    worker ??= await context.waitForEvent("serviceworker")
    const page = await context.newPage()
    const errors = []
    page.on("pageerror", e => errors.push(`pageerror: ${e.message}`))
    await page.goto(`chrome-extension://${new URL(worker.url()).host}/app.html`, { waitUntil: "domcontentloaded" })
    await page.waitForTimeout(1200)
    const now = Date.now()
    await page.evaluate(seedDb, {
        manga: [row("d1", "Paper Lantern"), row("d2", "Quiet Orchard"), row("d3", "Salt Road")],
        backups: [
            { createdAt: now - 2 * HOUR, reason: "auto", envelope: {} },
            { createdAt: now - 26 * HOUR, reason: "import", envelope: {} }
        ].slice(0, snapshots)
    })
    if (connected) {
        await worker.evaluate(putProtected, {
            account: {
                token: "test_token",
                name: "Mirukai",
                itemCount: 3,
                lastPushAt: now - HOUR,
                lastSyncAt: now - HOUR,
                invalid: false,
                autoSync: true
            },
            syncConfig: {
                token: "test_gist",
                gistId: "a91f00000000000000007c2e",
                autoSync: false,
                lastPushedAt: now - 20 * HOUR
            },
            anilistConfig: {
                token: "test_anilist",
                autoSync: true,
                syncMembership: false,
                statusPush: true,
                lastSyncAt: now - 2 * HOUR
            }
        })
    }
    await page.evaluate(theme => chrome.runtime.sendMessage({ type: "settings:update", settings: { theme } }), theme)
    await page.reload({ waitUntil: "domcontentloaded" })
    await page
        .getByRole("navigation", { name: "Main navigation" })
        .getByRole("button", { name: "Data", exact: true })
        .click()
    await expect(page.getByRole("heading", { name: "Data", level: 1 })).toBeVisible()
    return { context, page, errors }
}

const place = (page, key) => page.locator(`.dc-place[data-place="${key}"]`)

test("a fresh library warns that nothing is off this device", async () => {
    const { context, page, errors } = await openData({ width: 1280 })
    try {
        await expect(place(page, "device")).toHaveAttribute("data-tone", "ok")
        await expect(place(page, "device").locator(".pv")).toHaveText("2 snapshots")
        await expect(place(page, "cloud")).toHaveAttribute("data-tone", "warn")
        await expect(place(page, "cloud").locator(".pv")).toHaveText("Not set up")
        await expect(place(page, "sync")).toHaveAttribute("data-tone", "idle")
        await expect(page.locator(".dc-verdict h2")).toHaveText("3 titles, backed up on this device only.")

        await expect(page.locator('[data-service="weeb"] .dc-pill')).toHaveText("Not linked")
        await page.locator('[data-service="weeb"]').getByRole("button", { name: "I have a code" }).click()
        await expect(page.getByRole("region", { name: "weeb.ltd account settings" })).toBeVisible()
        await expect(page.getByLabel("weeb.ltd link token")).toBeVisible()

        await page.locator('[data-service="anilist"]').getByRole("button", { name: "Connect" }).click()
        await expect(page.getByRole("region", { name: "weeb.ltd account settings" })).toHaveCount(0)
        await expect(page.getByRole("region", { name: "AniList settings" }).getByLabel("AniList token")).toBeVisible()

        await place(page, "device").getByRole("button", { name: "See all" }).click()
        await expect(page.locator("#data-snapshots").getByRole("button", { name: "Restore" })).toHaveCount(2)
        await expect(page.locator("#data-snapshots").getByRole("button", { name: "Hide" })).toBeInViewport()
        expect(new URL(page.url()).hash).toBe("")

        await expect(page.getByRole("button", { name: "Export log" })).toBeVisible()
        await expect(page.getByText("Repair auto-tracked entries")).toBeVisible()
        await expect(page.getByText("Import from another reader")).toBeVisible()

        await page.locator(".dc-pointer").getByRole("button", { name: "Open" }).click()
        await expect(page.locator('[data-sources-page="fix"]')).toBeVisible()
        expect(errors).toEqual([])
    } finally {
        await context.close()
    }
})

test("a linked account, a recent gist push and a recent AniList sync are all ok", async () => {
    const { context, page, errors } = await openData({ width: 1280, connected: true })
    try {
        await expect(place(page, "cloud")).toHaveAttribute("data-tone", "ok")
        // The push was an hour ago, which is yesterday in the first hour after midnight.
        const pushDay = new Date(Date.now() - HOUR).toDateString() === new Date().toDateString() ? "today" : "yesterday"
        await expect(place(page, "cloud").locator(".pv")).toHaveText(new RegExp(`^weeb\\.ltd, ${pushDay}, `))
        await expect(place(page, "sync")).toHaveAttribute("data-tone", "ok")
        await expect(page.locator(".dc-verdict h2")).toHaveText("3 titles, backed up here and in the cloud.")
        await expect(page.locator('[data-service="weeb"] .dc-pill')).toHaveText("Linked")
        await expect(page.locator('[data-service="gist"] .dc-facts')).toContainText("a91f...7c2e")
        await expect(page.locator('[data-service="gist"] .dc-pill')).toHaveText("Manual")

        const anilist = page.locator('[data-service="anilist"]')
        await anilist.getByRole("button", { name: "Settings" }).click()
        await expect(anilist.getByRole("button", { name: "Close settings" })).toHaveAttribute("aria-expanded", "true")
        const panel = page.getByRole("region", { name: "AniList settings" })
        await expect(panel.getByLabel("Auto-sync progress to AniList")).toBeChecked()
        await expect(panel.getByLabel("Push status to AniList")).toBeChecked()
        await expect(panel.getByLabel("Pull status from AniList")).not.toBeChecked()
        await expect(panel.getByRole("button", { name: "Import" })).toBeVisible()
        expect(errors).toEqual([])
    } finally {
        await context.close()
    }
})

const mainNav = page => page.getByRole("navigation", { name: "Main navigation" })

test("Data reads the services again on each visit, so a sync done in the background shows", async () => {
    const { context, page, errors } = await openData({ width: 1280 })
    try {
        await expect(place(page, "cloud").locator(".pv")).toHaveText("Not set up")
        await mainNav(page).getByRole("button", { name: "Library", exact: true }).click()
        const [worker] = context.serviceWorkers()
        await worker.evaluate(putProtected, {
            account: {
                token: "test_token",
                name: "Mirukai",
                itemCount: 3,
                lastPushAt: Date.now(),
                lastSyncAt: Date.now(),
                invalid: false,
                autoSync: true
            }
        })
        await mainNav(page).getByRole("button", { name: "Data", exact: true }).click()
        await expect(place(page, "cloud")).toHaveAttribute("data-tone", "ok")
        await expect(page.locator('[data-service="weeb"] .dc-pill')).toHaveText("Linked")
        expect(errors).toEqual([])
    } finally {
        await context.close()
    }
})

test("a restore that asks about conflicts counts its new snapshot right away", async () => {
    const { context, page, errors } = await openData({ width: 1280, snapshots: 0 })
    try {
        await expect(place(page, "device").locator(".pv")).toHaveText("No snapshot yet")
        const envelope = await page.evaluate(async () => {
            const res = await chrome.runtime.sendMessage({ type: "data:export" })
            return res.data
        })
        await page.locator(".dc-band-acts input[type=file]").setInputFiles({
            name: "backup.json",
            mimeType: "application/json",
            buffer: Buffer.from(JSON.stringify(envelope))
        })
        await page.locator(".conflict-actions").getByRole("button", { name: "Import", exact: true }).click()
        await expect(page.getByText(/^Imported \d+ manga/)).toBeVisible()
        await expect(place(page, "device").locator(".pv")).toHaveText("1 snapshot")
        expect(errors).toEqual([])
    } finally {
        await context.close()
    }
})

test("a linked account that has not synced for days is not shown as fine", async () => {
    const { context, page, errors } = await openData({ width: 1280 })
    try {
        const [worker] = context.serviceWorkers()
        const old = Date.now() - 3 * 24 * HOUR
        await worker.evaluate(putProtected, {
            account: {
                token: "test_token",
                lastPushAt: old,
                lastSyncAt: old,
                invalid: false,
                autoSync: true
            },
            syncConfig: { token: "test_gist", autoSync: true, lastPushedAt: Date.now() - 9 * 24 * HOUR }
        })
        await mainNav(page).getByRole("button", { name: "Library", exact: true }).click()
        await mainNav(page).getByRole("button", { name: "Data", exact: true }).click()
        await expect(place(page, "cloud")).toHaveAttribute("data-tone", "warn")
        await expect(page.locator('[data-service="weeb"] .dc-pill')).toHaveText("Needs a look")
        await expect(page.locator('[data-service="gist"] .dc-pill')).toHaveClass(/\bwarn\b/)
        expect(errors).toEqual([])
    } finally {
        await context.close()
    }
})

for (const [width, theme] of [
    [1280, "dark"],
    [1280, "light"],
    [390, "dark"],
    [390, "light"]
]) {
    test(`the Data page fits ${width} px in ${theme}`, async () => {
        const { context, page, errors } = await openData({ width, theme, connected: theme === "dark" })
        try {
            await page
                .locator('[data-service="anilist"]')
                .getByRole("button", { name: /Settings|Connect/ })
                .click()
            await page.waitForTimeout(300)
            const overflow = await page.evaluate(
                () => document.documentElement.scrollWidth - document.documentElement.clientWidth
            )
            expect(overflow).toBeLessThanOrEqual(0)
            await page.screenshot({ path: path.join(SHOTS, `data-page-${width}-${theme}.png`), fullPage: true })
            expect(errors).toEqual([])
        } finally {
            await context.close()
        }
    })
}
