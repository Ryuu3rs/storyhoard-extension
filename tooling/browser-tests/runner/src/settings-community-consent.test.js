import { expect, test } from "@playwright/test"
import { chromium } from "./chromium.js"
import { chromiumExtension } from "../../src/paths.js"
import { getProtected } from "./protected-store.js"

// Community features are opt-in through the consent card only. Switching them on in Settings opens that
// card and turns nothing on; only its Turn on does. Switching them off stays immediate.

async function launch() {
    const context = await chromium.launchPersistentContext("", {
        channel: "chromium",
        headless: true,
        viewport: { width: 1280, height: 800 },
        args: [`--disable-extensions-except=${chromiumExtension}`, `--load-extension=${chromiumExtension}`]
    })
    await context.route("https://weeb.ltd/**", route =>
        route.fulfill({ status: 404, contentType: "application/json", body: "{}" })
    )
    await context.route("https://graphql.anilist.co/**", route =>
        route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ data: null }) })
    )
    let [worker] = context.serviceWorkers()
    worker ??= await context.waitForEvent("serviceworker")
    return { context, worker }
}

async function openSettings({ context, worker }) {
    const page = await context.newPage()
    await page.goto(`chrome-extension://${new URL(worker.url()).host}/app.html`, { waitUntil: "domcontentloaded" })
    await page.getByRole("navigation", { name: "Main navigation" }).getByRole("button", { name: "Settings" }).click()
    const row = page.locator("#settings-community .settings-row", { hasText: "Community features" }).first()
    return { page, row, card: page.getByRole("region", { name: "Community features" }) }
}

const profile = async worker => (await getProtected(worker, "community")) ?? {}

test("the Settings community switch opens the consent card, and only Turn on turns community on", async () => {
    const { context, worker } = await launch()
    try {
        const { page, row, card } = await openSettings({ context, worker })
        const checkbox = row.locator("input[type=checkbox]")
        await expect(checkbox).not.toBeChecked()
        await expect(card).toHaveCount(0)

        await row.locator("label.toggle").click()
        await expect(card).toBeVisible()
        await expect(card.getByRole("button", { name: "Turn on" })).toBeFocused()
        await expect(checkbox).not.toBeChecked()
        expect((await profile(worker)).enabled).not.toBe(true)

        await card.getByRole("button", { name: "No thanks" }).click()
        await expect(card).toHaveCount(0)
        await expect(checkbox).not.toBeChecked()
        expect((await profile(worker)).enabled).not.toBe(true)

        await row.locator("label.toggle").click()
        await expect(card).toBeVisible()
        await card.getByRole("button", { name: "Turn on" }).click()
        await expect(card).toHaveCount(0)
        await expect.poll(async () => (await profile(worker)).enabled).toBe(true)
        await expect(checkbox).toBeChecked()
        await expect(page.locator(".sug-toast")).toContainText("Community features are on.")

        await row.locator("label.toggle").click()
        await expect(card).toHaveCount(0)
        await expect.poll(async () => (await profile(worker)).enabled).toBe(false)
        await expect(checkbox).not.toBeChecked()
    } finally {
        await context.close()
    }
})

async function holdProfile(context) {
    await context.addInitScript(() => {
        const send = chrome.runtime.sendMessage.bind(chrome.runtime)
        const released = new Promise(resolve => (globalThis.releaseProfile = resolve))
        chrome.runtime.sendMessage = async (message, ...rest) => {
            if (message?.type === "community:status") await released
            return send(message, ...rest)
        }
    })
}

test("the consent card takes the focus when the profile is still loading as the switch is flipped", async () => {
    const browser = await launch()
    try {
        await holdProfile(browser.context)
        const { page, row, card } = await openSettings(browser)
        await row.locator("label.toggle").click()
        await expect(card).toHaveCount(0)
        await page.evaluate(() => globalThis.releaseProfile())
        await expect(card.getByRole("button", { name: "Turn on" })).toBeFocused()

        await row.locator("label.toggle").click()
        await expect(card.getByRole("button", { name: "Turn on" })).toBeFocused()
    } finally {
        await browser.context.close()
    }
})

test("a consent card that comes late leaves the focus with a reader who has moved on", async () => {
    const browser = await launch()
    try {
        await holdProfile(browser.context)
        const { page, row, card } = await openSettings(browser)
        await row.locator("label.toggle").click()
        const elsewhere = page
            .getByRole("navigation", { name: "Main navigation" })
            .getByRole("button", { name: "Stats" })
        await elsewhere.focus()
        await page.evaluate(() => globalThis.releaseProfile())
        await expect(card).toBeVisible()
        await expect(elsewhere).toBeFocused()

        await elsewhere.click()
        await expect(card).toBeVisible()
        await expect(card.getByRole("button", { name: "Turn on" })).not.toBeFocused()
    } finally {
        await browser.context.close()
    }
})
