import { expect, test } from "@playwright/test"
import { chromium } from "./chromium.js"
import { mkdirSync } from "node:fs"
import path from "node:path"
import { artifactsDirectory, chromiumExtension } from "../../src/paths.js"
import { extensionDb } from "./extension-db.js"

// The Library toolbar: one calm bar (search, view, sort, Filter, Library tools), four status tabs plus More,
// one Filter sheet, removable filter tokens, and a contextual bar while titles are selected. Keyboard paths
// are driven here too. Hosts are made up; nothing reaches a live site.

const SHOTS = process.env.JOURNEY_SHOTS ?? path.join(artifactsDirectory, "journey-shots")
mkdirSync(SHOTS, { recursive: true })

const SITE = "https://shelf-demo.invalid"
const row = (id, title, extra = {}) => ({
    id: `shelf:manga:${id}`,
    title,
    normalizedTitle: title.toLowerCase(),
    authors: [],
    status: "ongoing",
    addedAt: 1,
    updatedAt: Date.now(),
    sourceId: "shelf",
    sourceUrl: `${SITE}/series/${id}/chapter-1`,
    sourceMangaId: id,
    mangaUrl: `${SITE}/series/${id}`,
    ...extra
})
const LIBRARY = [
    row("lantern", "Lanternfall", {
        latestChapterNumber: 89,
        lastReadChapterNumber: 87,
        categories: ["weekly"],
        genres: ["Fantasy"],
        rating: 5
    }),
    row("ledger", "The Ninth Ledger", {
        latestChapterNumber: 42,
        lastReadChapterNumber: 41,
        categories: ["weekly"],
        genres: ["Action"],
        rating: 3
    }),
    row("salt", "Salt and Signal", {
        latestChapterNumber: 113,
        lastReadChapterNumber: 112,
        genres: ["Fantasy"],
        rating: 4
    }),
    row("orchard", "Quiet Orchard", { latestChapterNumber: 10, lastReadChapterNumber: 10, genres: ["Romance"] }),
    row("crane", "Paper Crane Knight", { latestChapterNumber: 21, lastReadChapterNumber: 21 })
]

async function openLibrary({ width = 1280, height = 900, theme = "dark", library = LIBRARY } = {}) {
    const context = await chromium.launchPersistentContext("", {
        channel: "chromium",
        headless: true,
        viewport: { width, height },
        args: [`--disable-extensions-except=${chromiumExtension}`, `--load-extension=${chromiumExtension}`]
    })
    await context.route(/^https?:\/\//, route => route.fulfill({ status: 404, body: "" }))
    let [worker] = context.serviceWorkers()
    worker ??= await context.waitForEvent("serviceworker")
    const appUrl = `chrome-extension://${new URL(worker.url()).host}/app.html`
    const page = await context.newPage()
    const errors = []
    page.on("pageerror", e => errors.push(e.message))
    await page.goto(appUrl, { waitUntil: "domcontentloaded" })
    await page.waitForTimeout(1500)
    await page.evaluate(extensionDb, { put: { manga: library } })
    await page.goto(appUrl, { waitUntil: "domcontentloaded" })
    await page.evaluate(t => (document.documentElement.dataset.theme = t), theme)
    const nav = page.getByRole("navigation", { name: "Main navigation" })
    if (width <= 680) {
        const menu = page.getByRole("button", { name: /open menu/i })
        if (await menu.isVisible()) await menu.click()
    }
    await nav.getByRole("button", { name: "Library", exact: true }).click()
    await expect(page.getByRole("tab", { name: /^Updates/ })).toBeVisible()
    await page.evaluate(t => (document.documentElement.dataset.theme = t), theme)
    return { context, page, errors }
}

const sheetTab = (sheet, name) => sheet.getByRole("tab", { name: new RegExp(`^${name}`) })
const titles = page => page.locator(".poster-grid article .poster-title")

test("the calm bar holds search, view, sort, Filter and Library tools, and opens on Updates", async () => {
    const { context, page, errors } = await openLibrary()
    try {
        const bar = page.locator(".lib-bar")
        await expect(bar.getByRole("searchbox", { name: "Search library" })).toBeVisible()
        await expect(bar.getByText("looks it up in Discover")).toBeVisible()
        await expect(bar.getByRole("group", { name: "View" })).toBeVisible()
        await expect(bar.getByRole("combobox", { name: "Sort library" })).toBeVisible()
        await expect(bar.getByRole("button", { name: /^Filter/ })).toBeVisible()
        await expect(bar.getByRole("button", { name: "Library tools" })).toBeVisible()
        await expect(page.getByPlaceholder("Add chapter by URL...")).toHaveCount(0)
        await expect(page.getByRole("button", { name: /Tools ▾/ })).toHaveCount(0)

        await expect(page.getByRole("tab", { selected: true })).toHaveText(/Updates\s*3/)
        await expect(page.getByRole("tab", { name: /^All/ })).toHaveText(/All\s*5/)
        await expect(titles(page)).toHaveCount(3)
        await expect(page.locator(".lib-summary")).toHaveText("3 titles · updates first")
        expect(errors).toEqual([])
    } finally {
        await context.close()
    }
})

test("status tabs move with the arrow keys, and More holds the other statuses", async () => {
    const { context, page } = await openLibrary()
    try {
        await page.getByRole("tab", { name: /^Updates/ }).focus()
        await page.keyboard.press("ArrowRight")
        await expect(page.getByRole("tab", { name: /^Reading/ })).toHaveAttribute("aria-selected", "true")
        await expect(page.getByRole("tab", { name: /^Reading/ })).toBeFocused()
        await page.keyboard.press("End")
        await expect(page.getByRole("tab", { name: /^All/ })).toBeFocused()
        await expect(titles(page)).toHaveCount(5)
        await page.keyboard.press("ArrowRight")
        await expect(page.getByRole("tab", { name: /^Updates/ })).toBeFocused()

        const more = page.getByRole("button", { name: "More", exact: true })
        await more.focus()
        await page.keyboard.press("Enter")
        const menu = page.getByRole("menu", { name: "More statuses" })
        await expect(menu.getByRole("menuitemradio", { name: /^Never opened/ })).toBeFocused()
        await page.keyboard.press("ArrowDown")
        await expect(menu.getByRole("menuitemradio", { name: /^Completed/ })).toBeFocused()
        await page.keyboard.press("Escape")
        await expect(menu).toHaveCount(0)
        await expect(more).toBeFocused()

        await more.click()
        await menu.getByRole("menuitemradio", { name: /^Never opened/ }).click()
        await expect(page.getByRole("tab", { selected: true })).toHaveCount(0)
        await expect(page.getByRole("button", { name: /^Never opened/ })).toHaveClass(/\bon\b/)
    } finally {
        await context.close()
    }
})

test("the Filter sheet filters, shows counts, makes tokens, and works from the keyboard", async () => {
    const { context, page } = await openLibrary()
    try {
        await page.getByRole("tab", { name: /^All/ }).click()
        const filterBtn = page.getByRole("button", { name: /^Filter/ })
        await filterBtn.focus()
        await page.keyboard.press("Enter")
        const sheet = page.getByRole("dialog", { name: "Filter" })
        await expect(sheet).toBeVisible()
        await expect(sheet.getByRole("button", { name: "Close filters" })).toBeFocused()

        await expect(sheet.getByRole("tab")).toHaveText(["Status", "Tags", "Genre", "Rating", "Source", "Display"])
        await expect(sheet.getByRole("button", { name: /^Updates/ }).locator(".chip-count")).toHaveText("3")
        await sheetTab(sheet, "Genre").click()
        await expect(sheet.getByRole("button", { name: /^Fantasy/ }).locator(".chip-count")).toHaveText("2")
        await sheetTab(sheet, "Tags").click()
        const weekly = sheet.getByRole("button", { name: /^weekly/ })
        await expect(weekly.locator(".chip-count")).toHaveText("2")
        await weekly.click()
        await expect(weekly).toHaveAttribute("aria-pressed", "true")
        await sheetTab(sheet, "Rating").click()
        await sheet.getByRole("button", { name: "4+", exact: true }).click()
        await expect(sheet.getByRole("button", { name: "Show 1 title" })).toBeVisible()
        await expect(titles(page)).toHaveText(["Lanternfall"])
        await expect(filterBtn).toContainText("2")
        await page.screenshot({ path: path.join(SHOTS, "library-a-desktop-dark-sheet.png") })

        for (let i = 0; i < 60 && (await sheet.count()) > 0; i += 1) await page.keyboard.press("Tab")
        await expect(sheet).toHaveCount(0)
        await filterBtn.click()
        await expect(sheet).toBeVisible()
        await page.keyboard.press("Control+k")
        await expect(page.getByRole("dialog", { name: "Command palette" })).toBeVisible()
        await expect(sheet).toBeVisible()
        await page.keyboard.press("Escape")
        await expect(page.getByRole("dialog", { name: "Command palette" })).toHaveCount(0)
        await sheet.getByRole("button", { name: "Close filters" }).focus()
        await page.keyboard.press("Escape")
        await expect(sheet).toHaveCount(0)
        await expect(filterBtn).toBeFocused()

        const tokens = page.locator(".lib-token")
        await expect(tokens).toHaveText(["Tag: weekly", "Rating 4+"])
        await page.getByRole("button", { name: "Remove filter Rating 4+" }).click()
        await expect(tokens).toHaveText(["Tag: weekly"])
        await expect(titles(page)).toHaveCount(2)
        await page.locator(".lib-tokens").getByRole("button", { name: "Clear all" }).click()
        await expect(tokens).toHaveCount(0)
        await expect(titles(page)).toHaveCount(5)

        await filterBtn.click()
        await sheetTab(sheet, "Display").click()
        await sheet.getByLabel("Items per page").selectOption({ label: "10" })
        await sheet.getByRole("group", { name: "View" }).getByRole("button", { name: "List" }).click()
        await page.locator("main").click({ position: { x: 4, y: 4 } })
        await expect(sheet).toHaveCount(0)
        await expect(page.locator(".list-view")).toBeVisible()
    } finally {
        await context.close()
    }
})

test("the Filter sheet reopens on the tab it was left on, after closing and after a reload", async () => {
    const { context, page, errors } = await openLibrary()
    try {
        await page.getByRole("tab", { name: /^All/ }).click()
        const filterBtn = page.getByRole("button", { name: /^Filter/ })
        const sheet = page.getByRole("dialog", { name: "Filter" })
        await filterBtn.click()
        await expect(sheetTab(sheet, "Status")).toHaveAttribute("aria-selected", "true")
        await expect(sheet.getByRole("tabpanel")).toHaveCount(1)

        await sheetTab(sheet, "Status").focus()
        await page.keyboard.press("ArrowLeft")
        await expect(sheetTab(sheet, "Display")).toBeFocused()
        await page.keyboard.press("Home")
        await expect(sheetTab(sheet, "Status")).toBeFocused()
        await page.keyboard.press("End")
        await expect(sheetTab(sheet, "Display")).toBeFocused()
        await expect(sheet.getByRole("tabpanel", { name: "Display" })).toBeVisible()

        await sheetTab(sheet, "Genre").click()
        await sheet.getByRole("button", { name: /^Fantasy/ }).click()
        await expect(sheet.getByRole("tab", { name: "Genre 1 active" })).toBeVisible()
        await expect(sheet.getByRole("tab", { name: /active$/ })).toHaveCount(1)
        await expect(titles(page)).toHaveCount(2)

        await page.locator("main").click({ position: { x: 4, y: 4 } })
        await expect(sheet).toHaveCount(0)
        await filterBtn.click()
        await expect(sheetTab(sheet, "Genre")).toHaveAttribute("aria-selected", "true")
        await expect(sheet.getByRole("button", { name: /^Fantasy/ })).toHaveAttribute("aria-pressed", "true")

        await sheetTab(sheet, "Source").click()
        await sheet.getByRole("button", { name: "Clear all" }).click()
        await expect(sheet.getByRole("tab", { name: /active$/ })).toHaveCount(0)
        await expect(titles(page)).toHaveCount(5)

        await page.reload({ waitUntil: "domcontentloaded" })
        await page
            .getByRole("navigation", { name: "Main navigation" })
            .getByRole("button", { name: "Library", exact: true })
            .click()
        await filterBtn.click()
        await expect(sheetTab(sheet, "Source")).toHaveAttribute("aria-selected", "true")

        await sheetTab(sheet, "Tags").click()
        await sheet.getByRole("button", { name: "Manage" }).click()
        await expect(sheet).toHaveCount(0)
        await expect(page.locator(".tag-manage")).toBeVisible()
        expect(errors).toEqual([])
    } finally {
        await context.close()
    }
})

test("Library tools start selecting, and the contextual bar replaces the toolbar", async () => {
    const { context, page } = await openLibrary()
    try {
        const tools = page.getByRole("button", { name: "Library tools" })
        await page.getByRole("searchbox", { name: "Search library" }).fill("signal")
        await tools.focus()
        await page.keyboard.press("Enter")
        const menu = page.getByRole("menu", { name: "Library tools" })
        await expect(menu.getByRole("menuitem", { name: "Select titles" })).toBeFocused()
        await expect(menu.getByRole("menuitem", { name: "Add title by URL" })).toBeVisible()
        await expect(menu.getByRole("menuitem", { name: "Manage tags" })).toBeVisible()
        await expect(menu.getByRole("menuitem", { name: /Find better sources/ })).toBeVisible()
        await page.keyboard.press("End")
        await expect(menu.getByRole("menuitem", { name: /Surprise me/ })).toBeFocused()
        await page.keyboard.press("Home")
        await page.keyboard.press("Enter")

        const ctx = page.getByRole("group", { name: "Selected titles" })
        await expect(ctx).toContainText("0 selected")
        await expect(page.getByRole("searchbox", { name: "Search library" })).toHaveCount(0)
        const searchToken = page.getByRole("button", { name: "Clear search signal" })
        await expect(searchToken).toBeVisible()
        await searchToken.focus()
        await page.keyboard.press("Enter")
        await expect(searchToken).toHaveCount(0)
        await expect(ctx.getByRole("button", { name: "Done" })).toBeFocused()
        await page.locator("article", { hasText: "Lanternfall" }).locator(".poster").click()
        await page.locator("article", { hasText: "Salt and Signal" }).locator(".poster").click()
        await expect(ctx).toContainText("2 selected")
        await expect(ctx.getByRole("button", { name: "Mark caught up" })).toBeEnabled()
        await expect(ctx.getByRole("combobox", { name: "Set status for selected" })).toBeEnabled()
        await ctx.getByRole("button", { name: "Remove" }).click()
        const armed = ctx.getByRole("button", { name: "Confirm remove 2" })
        await expect(armed).toBeVisible()
        await page.mouse.move(0, 0)
        await expect(armed).toHaveCSS("background-color", "rgb(176, 54, 54)")
        await ctx.getByRole("button", { name: "Cancel" }).click()
        await ctx.getByRole("button", { name: "Done" }).click()
        await expect(ctx).toHaveCount(0)
        await expect(page.getByRole("searchbox", { name: "Search library" })).toBeVisible()

        await tools.click()
        await menu.getByRole("menuitem", { name: "Add title by URL" }).click()
        await expect(page.getByRole("textbox", { name: "Series or chapter URL" })).toBeFocused()
    } finally {
        await context.close()
    }
})

for (const theme of ["dark", "light"]) {
    test(`narrow ${theme}: bar, tabs and sheet fit 390 px, and selecting shows the contextual bar`, async () => {
        const { context, page, errors } = await openLibrary({ width: 390, height: 844, theme })
        try {
            await page.waitForTimeout(300)
            const overflow = await page.evaluate(
                () => document.documentElement.scrollWidth - document.documentElement.clientWidth
            )
            expect(overflow).toBe(0)
            await expect(page.getByRole("combobox", { name: "Sort library" })).toBeHidden()
            await page.screenshot({ path: path.join(SHOTS, `library-a-narrow-${theme}.png`) })

            await page.getByRole("button", { name: /^Filter/ }).click()
            const sheet = page.getByRole("dialog", { name: "Filter" })
            await expect(sheet).toBeVisible()
            await sheetTab(sheet, "Display").click()
            await expect(sheet.getByRole("combobox", { name: /^Sort/ })).toBeVisible()
            await expect(sheet).toHaveAttribute("aria-modal", "true")
            for (let i = 0; i < 40; i += 1) await page.keyboard.press("Tab")
            expect(await sheet.evaluate(el => el.contains(document.activeElement))).toBe(true)
            await sheetTab(sheet, "Tags").click()
            await sheet.getByRole("button", { name: /^weekly/ }).click()
            await page.screenshot({ path: path.join(SHOTS, `library-a-narrow-${theme}-sheet.png`) })
            await sheet.getByRole("button", { name: /^Show \d+ title/ }).click()
            await expect(sheet).toHaveCount(0)
            await expect(page.locator(".lib-token")).toHaveText(["Tag: weekly"])

            await page.getByRole("button", { name: "Library tools" }).click()
            await page.getByRole("menuitem", { name: "Select titles" }).click()
            await page.locator("article", { hasText: "Lanternfall" }).locator(".poster").click()
            await expect(page.getByRole("group", { name: "Selected titles" })).toContainText("1 selected")
            await page.screenshot({ path: path.join(SHOTS, `library-a-narrow-${theme}-selecting.png`) })
            expect(errors).toEqual([])
        } finally {
            await context.close()
        }
    })
}

test("desktop light: the Filter sheet docks under the bar", async () => {
    const { context, page } = await openLibrary({ theme: "light" })
    try {
        await page.getByRole("tab", { name: /^All/ }).click()
        await page.getByRole("button", { name: /^Filter/ }).click()
        const sheet = page.getByRole("dialog", { name: "Filter" })
        await sheetTab(sheet, "Tags").click()
        await sheet.getByRole("button", { name: /^weekly/ }).click()
        await page.screenshot({ path: path.join(SHOTS, "library-a-desktop-light-sheet.png") })
        await page.keyboard.press("Escape")
        await page.screenshot({ path: path.join(SHOTS, "library-a-desktop-light.png") })
    } finally {
        await context.close()
    }
})

for (const width of [1280, 375])
    test(`a search that also matches titles outside the open tab offers them in All (${width} px)`, async () => {
        const read = { latestChapterNumber: 5, lastReadChapterNumber: 5 }
        const { context, page } = await openLibrary({
            width,
            library: [
                ...LIBRARY,
                row("lantern-2", "Lantern Street", { ...read, genres: ["Drama"] }),
                row("lantern-3", "Paper Lantern", read),
                row("lantern-4", "Re:Lantern", read)
            ]
        })
        try {
            const box = page.getByRole("searchbox", { name: "Search library" })
            await box.fill("lantern")
            await page.screenshot({ path: path.join(SHOTS, `library-search-hidden-matches-${width}.png`) })
            await expect(titles(page)).toHaveText(["Lanternfall"])
            await expect(page.getByRole("tab", { selected: true })).toHaveText(/Updates/)
            await page.getByRole("button", { name: "3 more in All", exact: true }).click()
            await expect(page.getByRole("tab", { selected: true })).toHaveText(/All/)
            await expect(box).toHaveValue("lantern")
            await expect(titles(page)).toHaveCount(4)
            await expect(page.getByRole("button", { name: / in All/ })).toHaveCount(0)

            await page.getByRole("tab", { name: /^Updates/ }).click()
            await box.fill("re lantern")
            await expect(page.getByText("No titles match.")).toBeVisible()
            await page.getByRole("button", { name: "1 match in All", exact: true }).click()
            await expect(titles(page)).toHaveText(["Re:Lantern"])
        } finally {
            await context.close()
        }
    })

test("Enter in the Library search box looks the typed title up in Discover", async () => {
    const { context, page } = await openLibrary()
    try {
        const box = page.getByRole("searchbox", { name: "Search library" })
        await box.fill("Unknown Harbor")
        await expect(page.getByRole("button", { name: "Look up “Unknown Harbor” in Discover" })).toBeVisible()
        await box.press("Enter")
        await expect(page.locator(".home-search input")).toHaveValue("Unknown Harbor")
    } finally {
        await context.close()
    }
})
