import { expect, test } from "@playwright/test"
import { extensionDb } from "./extension-db.js"
import { makeInstall, openBrowser, openPage, goTo } from "./message-pages.js"
import { putProtected } from "./protected-store.js"

// What the app says of a linked weeb.ltd account: its name in the sidebar, the count of its titles, and the
// values the account did not take, one of them with a name that has no place to break. Hosts are stubbed.

const UNBROKEN = "Longnamewithoutaspace".repeat(6)

async function openLinked(theme) {
    const install = makeInstall()
    const context = await openBrowser(install)
    const page = await openPage(context, "app", { width: 1280, height: 800 })
    await page.evaluate(extensionDb, {
        put: {
            manga: [
                {
                    id: "demo:1",
                    title: UNBROKEN,
                    normalizedTitle: UNBROKEN.toLowerCase(),
                    authors: [],
                    status: "ongoing",
                    sourceId: "demo",
                    sourceMangaId: "1",
                    sourceUrl: "https://demo-reader.example/series/1/chapter-1",
                    mangaUrl: "https://demo-reader.example/series/1",
                    addedAt: 1,
                    updatedAt: 1
                }
            ]
        }
    })
    await putProtected(context.serviceWorkers()[0], {
        account: {
            token: "test_token",
            name: "Mirukai",
            itemCount: 1,
            lastPushAt: Date.now() - 60_000,
            lastSyncAt: Date.now() - 60_000,
            invalid: false,
            autoSync: true,
            notTaken: [{ title: UNBROKEN, field: "notes" }]
        }
    })
    await page.evaluate(theme => chrome.runtime.sendMessage({ type: "settings:update", settings: { theme } }), theme)
    await page.reload()
    const close = async () => {
        await context.close()
        install.remove()
    }
    return { page, close }
}

// The contrast of an element's text with the first solid color behind it.
const contrast = element => {
    const paint = document.createElement("canvas").getContext("2d")
    const rgba = color => {
        paint.clearRect(0, 0, 1, 1)
        paint.fillStyle = color
        paint.fillRect(0, 0, 1, 1)
        return paint.getImageData(0, 0, 1, 1).data
    }
    const light = color => {
        const [r, g, b] = [...rgba(color)].slice(0, 3).map(part => {
            const value = part / 255
            return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
        })
        return 0.2126 * r + 0.7152 * g + 0.0722 * b
    }
    let behind = element
    while (behind && rgba(getComputedStyle(behind).backgroundColor)[3] < 255) behind = behind.parentElement
    const [high, low] = [light(getComputedStyle(element).color), light(getComputedStyle(behind).backgroundColor)].sort(
        (a, b) => b - a
    )
    return (high + 0.05) / (low + 0.05)
}

for (const theme of ["light", "dark"]) {
    test(`the account's name can be read in the sidebar in the ${theme} theme`, async () => {
        const { page, close } = await openLinked(theme)
        try {
            const name = page.locator(".signin-footer .rail-label")
            await expect(name).toHaveText("Mirukai")
            await expect(page.locator(":root")).toHaveAttribute("data-theme", theme)
            expect(await name.evaluate(contrast)).toBeGreaterThan(4.5)
            await page.locator(".signin-footer").hover()
            await page.waitForTimeout(300)
            expect(await name.evaluate(contrast)).toBeGreaterThan(4.5)
        } finally {
            await close()
        }
    })
}

test("a value the account did not take fits a 360 px window, and one title is counted as one", async () => {
    const { page, close } = await openLinked("dark")
    const sideways = () =>
        page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    try {
        await page.setViewportSize({ width: 360, height: 780 })
        await goTo(page, "Data")
        const service = page.locator('[data-service="weeb"]')
        await service.getByRole("button", { name: "Settings" }).click()
        await expect(page.getByText("Only on this device, because")).toBeVisible()
        expect.soft(await sideways(), "Data page").toBe(0)
        await expect.soft(service).toContainText("1 title")
        await expect.soft(service).not.toContainText("1 titles")
        await expect.soft(page.getByText(/^Last synced/)).toHaveText(/ 1 title on the account\.$/)

        await goTo(page, "Settings")
        const refused = page.locator("#settings-account").getByText("Only on this device, because")
        await refused.scrollIntoViewIfNeeded()
        expect.soft(await sideways(), "Settings page").toBe(0)
        await expect
            .soft(page.locator("#settings-account").getByText(/^Last synced/))
            .toHaveText(/ 1 title on the account\.$/)
    } finally {
        await close()
    }
})
