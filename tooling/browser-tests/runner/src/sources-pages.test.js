import { expect, test } from "@playwright/test"
import { chromium } from "./chromium.js"
import { mkdirSync } from "node:fs"
import path from "node:path"
import { artifactsDirectory, chromiumExtension } from "../../src/paths.js"
import { extensionDb } from "./extension-db.js"

// What the last update check could not do lives under Sources, on its own pages next to the site list:
// Fix updates and Relink. The Sources entry in the main menu carries a count while something needs a fix,
// and the notices elsewhere open Fix updates. The host is made up and every request is stubbed.

const SHOTS = process.env.JOURNEY_SHOTS ?? path.join(artifactsDirectory, "journey-shots")
mkdirSync(SHOTS, { recursive: true })

const row = (id, title, extra = {}) => ({
    id,
    title,
    normalizedTitle: title.toLowerCase(),
    authors: [],
    status: "ongoing",
    sourceId: "demo",
    sourceMangaId: id,
    sourceUrl: `https://reader.example/series/${id}`,
    mangaUrl: `https://reader.example/series/${id}`,
    addedAt: 1,
    updatedAt: 1,
    ...extra
})

const seed = async (page, { manga, status }) => {
    await page.evaluate(extensionDb, { put: { manga } })
    await page.evaluate(updateStatus => chrome.storage.local.set({ updateStatus }), status)
}

async function openApp() {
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
    await page.waitForTimeout(1500)
    return { context, page }
}

const mainNav = page => page.getByRole("navigation", { name: "Main navigation" })
const sourcesPages = page => page.getByRole("navigation", { name: "Sources pages" })
const badge = page => mainNav(page).locator("[data-sources-badge]")

// Titles on a site the app always has: problems of titles that are no longer checked are cleared, and a title on
// a site the app does not know would be rewritten as a site to turn back on.
const onKnownSite = { sourceId: "webtoons" }
const manga = [
    row("retry-1", "Busy Site Title", onKnownSite),
    row("retry-2", "Slow Site Title", onKnownSite),
    row("lost", "Lost Link Title", onKnownSite)
]
const problemStatus = () => ({
    checkedAt: Date.now(),
    checked: 3,
    updated: 0,
    failed: 2,
    errors: [
        { mangaId: "retry-1", title: "Busy Site Title", message: "Request failed", ...onKnownSite, cause: "network" },
        { mangaId: "retry-2", title: "Slow Site Title", message: "Timed out", ...onKnownSite, cause: "timeout" }
    ],
    needsRelink: { webtoons: 1 },
    relinkTitles: [{ mangaId: "lost", title: "Lost Link Title", ...onKnownSite, reason: "no-link" }]
})

test("Sources counts the titles that need a fix and opens Fix updates and Relink from its rail", async () => {
    const { context, page } = await openApp()
    try {
        await seed(page, { manga, status: problemStatus() })
        await page.reload({ waitUntil: "domcontentloaded" })

        await expect(badge(page)).toHaveText("3")
        await mainNav(page).getByRole("button", { name: "Sources" }).click()
        await expect(page.locator("[data-sources-page='sites']")).toBeVisible()
        await expect(sourcesPages(page).getByRole("button", { name: "Sites" })).toHaveAttribute("aria-current", "page")

        await sourcesPages(page).getByRole("button", { name: "Fix updates" }).click()
        const fix = page.locator("[data-sources-page='fix']")
        await expect(fix).toBeVisible()
        await expect(fix.locator("[data-fix-last-check]")).toContainText("Last checked")
        await expect(fix.locator("[data-fixit]")).toBeVisible()
        await expect(fix.getByText("Busy Site Title")).toBeVisible()
        await expect(fix.getByText("Lost Link Title")).toBeVisible()
        await expect(fix.getByRole("button", { name: "Copy for support" })).toBeVisible()
        await page.screenshot({ path: path.join(SHOTS, "sources-fix-updates.png"), fullPage: true })

        await fix
            .locator(".fixit-row", { hasText: "Busy Site Title" })
            .getByRole("button", { name: "Hide this problem" })
            .click()
        await expect(badge(page)).toHaveText("2")

        await sourcesPages(page).getByRole("button", { name: "Relink" }).click()
        const relink = page.locator("[data-sources-page='relink']")
        await expect(relink).toBeVisible()
        const list = relink.locator("[data-relink-list]")
        await expect(list.locator(".fixit-row")).toHaveCount(1)
        await expect(list).toContainText("No link saved")
        await page.screenshot({ path: path.join(SHOTS, "sources-relink.png"), fullPage: true })
        await list.getByRole("button", { name: "Relink Lost Link Title" }).click()
        await expect(page.getByRole("dialog", { name: "Lost Link Title" })).toBeVisible()
    } finally {
        await context.close()
    }
})

test("Sources shows no count when the last check left nothing to fix", async () => {
    const { context, page } = await openApp()
    try {
        await seed(page, {
            manga,
            status: { checkedAt: Date.now(), checked: 3, updated: 0, failed: 0, errors: [], relinkTitles: [] }
        })
        await page.reload({ waitUntil: "domcontentloaded" })
        await mainNav(page).getByRole("button", { name: "Sources" }).click()
        await expect(page.locator("[data-sources-page='sites']")).toBeVisible()
        await expect(badge(page)).toHaveCount(0)

        await sourcesPages(page).getByRole("button", { name: "Fix updates" }).click()
        await expect(
            page.locator("[data-sources-page='fix']").getByText("Nothing needs fixing.", { exact: false })
        ).toBeVisible()
        await sourcesPages(page).getByRole("button", { name: "Relink" }).click()
        await expect(page.locator("[data-sources-page='relink']")).toContainText("No titles need relinking.")
        await expect(badge(page)).toHaveCount(0)
    } finally {
        await context.close()
    }
})

test("the turn-your-sites-back-on notice opens Fix updates and the app stays there", async () => {
    const { context, page } = await openApp()
    try {
        await seed(page, {
            manga: [row("off-1", "Waiting One"), row("off-2", "Waiting Two")],
            status: {
                checkedAt: 0,
                checked: 0,
                updated: 0,
                failed: 0,
                errors: [],
                needsRelink: { demo: 2 },
                relinkTitles: [
                    { mangaId: "off-1", title: "Waiting One", sourceId: "demo", reason: "site-off" },
                    { mangaId: "off-2", title: "Waiting Two", sourceId: "demo", reason: "site-off" }
                ]
            }
        })
        await page.reload({ waitUntil: "domcontentloaded" })
        await mainNav(page).getByRole("button", { name: "Activity" }).click()
        const notice = page.locator("[data-reconnect-notice]")
        await expect(notice).toBeVisible()
        await expect(page.locator("[data-fixit]")).toHaveCount(0)

        await notice.getByRole("button", { name: "Show me" }).click()
        await expect(page.locator("[data-sources-page='fix']")).toBeVisible()
        await expect(mainNav(page).getByRole("button", { name: "Sources" })).toHaveAttribute("aria-current", "page")
        await expect(notice).toHaveCount(0)
        await expect(page.locator("[data-fixit]").getByText(/Reconnect your sites/)).toBeVisible()

        await page.evaluate(() =>
            chrome.storage.local
                .get("updateStatus")
                .then(({ updateStatus }) =>
                    chrome.storage.local.set({ updateStatus: { ...updateStatus, checkedAt: Date.now() } })
                )
        )
        await expect(page.locator("[data-fix-last-check]")).toContainText("Last checked")
        await expect(page.locator("[data-sources-page='fix']")).toBeVisible()
        await expect(mainNav(page).getByRole("button", { name: "Sources" })).toHaveAttribute("aria-current", "page")
    } finally {
        await context.close()
    }
})
