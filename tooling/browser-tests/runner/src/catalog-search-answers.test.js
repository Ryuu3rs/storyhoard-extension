import { expect, test } from "@playwright/test"
import { chromium } from "./chromium.js"
import { mkdirSync } from "node:fs"
import path from "node:path"
import { artifactsDirectory, chromiumExtension } from "../../src/paths.js"

const SHOTS = process.env.JOURNEY_SHOTS ?? path.join(artifactsDirectory, "journey-shots")
mkdirSync(SHOTS, { recursive: true })

// A hostile (or simply buggy) weeb.ltd title-search answer, stubbed through route
// interception. weeb.ltd is first party, but the app must not break or store spoofed text because one JSON
// answer repeats a key or carries direction overrides.

const result = (extra = {}) => ({
    workId: "work-a",
    anilistId: 7001,
    title: "Plain Title",
    altTitles: [],
    cover: null,
    mediaType: "manga",
    status: "releasing",
    year: 2020,
    genres: ["Action"],
    isAdult: false,
    readers: 3,
    ...extra
})

async function openApp(searchResults, { android = false } = {}) {
    const context = await chromium.launchPersistentContext("", {
        channel: "chromium",
        headless: true,
        args: [`--disable-extensions-except=${chromiumExtension}`, `--load-extension=${chromiumExtension}`]
    })
    // Firefox for Android has no search API, and the app knows it from the platform the browser reports.
    if (android) {
        await context.addInitScript(() => {
            if (globalThis.chrome?.runtime?.getPlatformInfo) {
                chrome.runtime.getPlatformInfo = () => Promise.resolve({ os: "android", arch: "arm", nacl_arch: "arm" })
            }
        })
    }
    await context.route("https://weeb.ltd/**", route => {
        const url = new URL(route.request().url())
        if (url.pathname === "/api/public/search") {
            return route.fulfill({
                status: 200,
                contentType: "application/json",
                body: JSON.stringify({ results: searchResults })
            })
        }
        return route.fulfill({ status: 404, contentType: "application/json", body: "{}" })
    })
    await context.route("https://graphql.anilist.co/**", route =>
        route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ data: null }) })
    )
    let [worker] = context.serviceWorkers()
    worker ??= await context.waitForEvent("serviceworker")
    const page = await context.newPage()
    // Below the limit of a whole test, so that a step that hangs is named instead of only the test it hangs in.
    page.setDefaultTimeout(15_000)
    const errors = []
    page.on("pageerror", error => errors.push(String(error.message ?? error)))
    await page.goto(`chrome-extension://${new URL(worker.url()).host}/app.html`, { waitUntil: "domcontentloaded" })
    return { context, page, errors }
}

async function search(page, term) {
    const field = page.getByPlaceholder("Search for a title…")
    await field.fill(term)
    await field.press("Enter")
}

test("two search results that share a work id still render, and the app keeps working", async () => {
    const { context, page, errors } = await openApp([result({ title: "Copy One" }), result({ title: "Copy Two" })])
    try {
        await search(page, "copy")
        await page.waitForTimeout(1500)
        expect(errors.filter(e => /each_key_duplicate|Keyed each block/i.test(e))).toEqual([])
        await expect(page.locator("button.title-card", { hasText: "Copy One" })).toBeVisible()
    } finally {
        await context.close()
    }
})

test("a search result that repeats a genre still opens its title page", async () => {
    const { context, page, errors } = await openApp([result({ title: "Genre Repeat", genres: ["Action", "Action"] })])
    try {
        await search(page, "genre repeat")
        await page.locator("button.title-card", { hasText: "Genre Repeat" }).click()
        await page.waitForTimeout(1000)
        expect(errors.filter(e => /each_key_duplicate|Keyed each block/i.test(e))).toEqual([])
        await expect(page.locator(".title-hero-name")).toHaveText("Genre Repeat")
    } finally {
        await context.close()
    }
})

test("Add to library from a search result does not store a direction override or zero-width text", async () => {
    const spoofed = "Real Name ‮gnp.exe‬ ​Hidden"
    const { context, page } = await openApp([result({ workId: "work-spoof", anilistId: 7002, title: spoofed })])
    try {
        await search(page, "real name")
        await page.locator("button.title-card").first().click()
        await page.getByRole("button", { name: "Add to library" }).click()
        await expect(page.getByRole("button", { name: "✓ In your library" })).toBeDisabled()
        const listed = await page.evaluate(async () => chrome.runtime.sendMessage({ type: "library:list" }))
        const row = listed.data.find(m => m.anilistId === 7002)
        expect(row).toBeTruthy()
        expect(/[‪-‮⁦-⁩​-‏]/u.test(row.title)).toBe(false)
    } finally {
        await context.close()
    }
})

test("a search with no titles still hands the name to the browser's own search", async () => {
    const { context, page } = await openApp([])
    try {
        await search(page, "Unlisted Series")
        await expect(page.getByText("No titles found for “Unlisted Series”.")).toBeVisible()
        await expect(page.getByRole("button", { name: /Search the web/ })).toBeVisible()
        await expect(page.locator(".where-web-hint")).toContainText("Unlisted Series")
        await page.screenshot({ path: path.join(SHOTS, "search-no-titles-web.png") })
    } finally {
        await context.close()
    }
})

test("where the browser has no search API, the title page offers the name to copy instead", async () => {
    const { context, page } = await openApp([result({ title: "Phone Title", mediaType: "manhwa" })], {
        android: true
    })
    try {
        await search(page, "phone title")
        await page.locator("button.title-card", { hasText: "Phone Title" }).click()
        await expect(page.locator(".title-hero-name")).toHaveText("Phone Title")
        await expect(page.getByRole("button", { name: /Search the web/ })).toHaveCount(0)
        await expect(page.locator(".where-web-hint")).toContainText("Phone Title manhwa")
        await context.grantPermissions(["clipboard-read", "clipboard-write"])
        await page.getByRole("button", { name: "Copy name" }).click()
        await expect(page.getByRole("button", { name: "Copied ✓" })).toBeVisible()
        expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("Phone Title manhwa")
        await page.screenshot({ path: path.join(SHOTS, "title-copy-name-android.png") })
    } finally {
        await context.close()
    }
})
