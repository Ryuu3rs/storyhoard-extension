import { expect, test } from "@playwright/test"
import { chromium } from "playwright"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { artifactsDirectory, chromiumExtension } from "../../src/paths.js"

// The toolbar popup's one-click setup on a reader page: "Track every reader site you visit?". A headless
// browser cannot answer the all-sites prompt, so the build holds the grant (as if the user accepted) and the
// popup is made to see it as not yet held until its request runs. The rest is real: the background turns
// following on and looks at the already loaded page again, which follows its site with no reload.

const SHOTS = process.env.JOURNEY_SHOTS ?? path.join(artifactsDirectory, "journey-shots")
mkdirSync(SHOTS, { recursive: true })

const HOST = "follow-all.example"
const CHAPTER_URL = `https://${HOST}/manga/demo-series/chapter-3`
const DETECTED = '#__amr-chapter-prompt__[data-amr-mode="detected"]'
const FOLLOWED = '#__amr-chapter-prompt__[data-amr-mode="followed"]'
const OFFER = "Track every reader site you visit?"
const PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
    "base64"
)
const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures")
const CHAPTER_HTML = readFileSync(path.join(FIXTURES, "detected-chapter.html"), "utf8")

function buildWithAllSites() {
    const directory = mkdtempSync(path.join(tmpdir(), "amr-follow-all-"))
    cpSync(chromiumExtension, directory, { recursive: true })
    const manifestPath = path.join(directory, "manifest.json")
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
    manifest.host_permissions = [...(manifest.host_permissions ?? []), "https://*/*"]
    writeFileSync(manifestPath, JSON.stringify(manifest))
    return directory
}

// Until the popup asks, it is told all-sites access is not held; the ask itself answers yes.
function promptNotYetAnswered() {
    const api = chrome.permissions
    const contains = api.contains.bind(api)
    let asked = false
    const allSites = request => (request?.origins ?? []).includes("https://*/*")
    api.contains = request => (allSites(request) && !asked ? Promise.resolve(false) : contains(request))
    api.request = request => {
        if (allSites(request)) asked = true
        return Promise.resolve(true)
    }
}

async function openPopupOver(context, extensionId, page, { stub }) {
    const popup = await context.newPage()
    if (stub) await popup.addInitScript(promptNotYetAnswered)
    await popup.setViewportSize({ width: 400, height: 600 })
    await popup.goto(`chrome-extension://${extensionId}/popup.html`, { waitUntil: "domcontentloaded" })
    await page.bringToFront()
    await popup.reload({ waitUntil: "domcontentloaded" })
    return popup
}

test("popup offers to track every reader site, and one click follows the page already open", async () => {
    test.setTimeout(120_000)
    const extension = buildWithAllSites()
    const context = await chromium.launchPersistentContext("", {
        channel: "chromium",
        headless: true,
        args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`]
    })
    const errors = []
    try {
        let [worker] = context.serviceWorkers()
        worker ??= await context.waitForEvent("serviceworker")
        const extensionId = new URL(worker.url()).host
        await context.route(`https://${HOST}/**`, route =>
            new URL(route.request().url()).pathname.startsWith("/img/")
                ? route.fulfill({ status: 200, contentType: "image/png", body: PNG })
                : route.fulfill({ status: 200, contentType: "text/html", body: CHAPTER_HTML })
        )
        await context.route(/^https:\/\/(?!follow-all\.example)/, route => route.fulfill({ status: 404, body: "" }))
        const control = await context.newPage()
        await control.goto(`chrome-extension://${extensionId}/app.html`, { waitUntil: "domcontentloaded" })
        const settings = () =>
            control.evaluate(async () => (await chrome.runtime.sendMessage({ type: "settings:get" }))?.data)
        const sources = () =>
            control.evaluate(async () =>
                ((await chrome.runtime.sendMessage({ type: "source:list" }))?.data ?? []).map(s => s.id)
            )
        expect((await settings()).autoFollowDetected).toBe(false)

        const page = await context.newPage()
        page.on("pageerror", e => errors.push(`site pageerror: ${e.message}`))
        await page.goto(CHAPTER_URL, { waitUntil: "load" })
        await expect(page.locator(DETECTED)).toBeAttached({ timeout: 15_000 })

        const held = await openPopupOver(context, extensionId, page, { stub: false })
        await expect(held.getByRole("button", { name: "Add this site" })).toBeVisible({ timeout: 15_000 })
        await expect(held.getByText(OFFER)).toHaveCount(0)
        await held.close()

        let popup = await openPopupOver(context, extensionId, page, { stub: true })
        popup.on("pageerror", e => errors.push(`popup pageerror: ${e.message}`))
        popup.on("console", m => m.type() === "error" && errors.push(`popup console.error: ${m.text()}`))
        await expect(popup.getByText(OFFER)).toBeVisible({ timeout: 15_000 })
        await popup.screenshot({ path: path.join(SHOTS, "popup-follow-all-offer.png") })
        await popup.getByRole("button", { name: "Not now" }).click()
        await expect(popup.getByText(OFFER)).toHaveCount(0)
        await popup.close()

        popup = await openPopupOver(context, extensionId, page, { stub: true })
        await expect(popup.getByRole("button", { name: "Add this site" })).toBeVisible({ timeout: 15_000 })
        await expect(popup.getByText(OFFER)).toHaveCount(0)
        await popup.evaluate(() => chrome.storage.local.remove("followAllOfferDismissed"))
        await popup.close()

        popup = await openPopupOver(context, extensionId, page, { stub: true })
        popup.on("pageerror", e => errors.push(`popup pageerror: ${e.message}`))
        await popup.getByRole("button", { name: "Turn on" }).click({ timeout: 15_000 })
        await expect(popup.getByText(/^Done\./)).toBeVisible({ timeout: 30_000 })
        await expect(popup.getByText(OFFER)).toHaveCount(0)
        await popup.screenshot({ path: path.join(SHOTS, "popup-follow-all-done.png") })
        await popup.close()

        expect((await settings()).autoFollowDetected).toBe(true)
        await expect.poll(sources, { timeout: 20_000 }).toContain(HOST)
        await expect(page.locator(FOLLOWED)).toBeAttached({ timeout: 20_000 })
        expect(
            await control.evaluate(async () => (await chrome.storage.local.get("followAllIntent")).followAllIntent)
        ).toBeUndefined()
        expect(errors).toEqual([])
    } finally {
        await context.close()
        rmSync(extension, { recursive: true, force: true })
    }
})
