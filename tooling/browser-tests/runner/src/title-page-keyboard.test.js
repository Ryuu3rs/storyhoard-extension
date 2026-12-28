import { expect, test } from "@playwright/test"
import { chromium } from "./chromium.js"
import { chromiumExtension } from "../../src/paths.js"
import { extensionDb } from "./extension-db.js"

// The title's page with a keyboard: typing in its fields never closes it, a typed note is always kept, and focus
// stays in it until it closes. The host is made up.

const HOST = "keyboard-demo.net"
const title = (id, name, extra = {}) => ({
    id: `keyboarddemo:manga:${id}`,
    title: name,
    normalizedTitle: name.toLowerCase(),
    authors: [],
    status: "ongoing",
    sourceId: "keyboarddemo",
    sourceUrl: `https://${HOST}/series/${id}/chapter-3`,
    sourceMangaId: id,
    mangaUrl: `https://${HOST}/series/${id}`,
    manualTracking: true,
    lastReadChapterNumber: 3,
    latestChapterNumber: 10,
    addedAt: 1,
    updatedAt: 1,
    ...extra
})
const ALPHA = title("alpha", "Alpha Tale", { notes: "old note" })
const BETA = title("beta", "Beta Tale")

async function openLibrary() {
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
    await page.evaluate(extensionDb, { put: { manga: [ALPHA, BETA] } })
    await page.reload({ waitUntil: "domcontentloaded" })
    await page.getByRole("navigation", { name: "Main navigation" }).getByRole("button", { name: "Library" }).click()
    await page.getByRole("tab", { name: /^All\b/ }).click()
    const options = name => page.locator("article", { hasText: name }).getByRole("button", { name: "Options" })
    const dialog = name => page.getByRole("dialog", { name })
    const open = async name => {
        await options(name).click()
        await expect(dialog(name)).toBeVisible()
        return dialog(name)
    }
    const noteOf = async id =>
        (await page.evaluate(extensionDb, { read: ["manga"] })).manga.find(m => m.id === id)?.notes
    const send = message => page.evaluate(m => chrome.runtime.sendMessage(m), message)
    return { context, page, options, dialog, open, noteOf, send }
}

test("Enter in a field of the title's page does not close it, and a typed note is kept on every way out", async () => {
    const { context, page, dialog, open, noteOf } = await openLibrary()
    try {
        const beta = await open(BETA.title)
        const notes = beta.getByLabel("Notes")
        await notes.click()
        await page.keyboard.type("first line")
        await page.keyboard.press("Enter")
        await page.keyboard.type("second line")
        await expect(beta).toBeVisible()
        await expect(notes).toHaveValue("first line\nsecond line")
        await page.keyboard.press("Escape")
        await expect(dialog(BETA.title)).toHaveCount(0)
        expect(await noteOf(BETA.id)).toBe("first line\nsecond line")

        const again = await open(BETA.title)
        await expect(again.getByLabel("Notes")).toHaveValue("first line\nsecond line")
        await again.getByRole("button", { name: "Merge into…" }).click()
        await again.getByRole("searchbox").fill("Alp")
        await page.keyboard.press("Enter")
        await again.getByPlaceholder("Add tags").fill("gem")
        await page.keyboard.press("Enter")
        await expect(again.getByRole("button", { name: "gem", exact: true })).toBeVisible()

        await again.getByLabel("Notes").fill("kept on reload")
        await page.reload({ waitUntil: "domcontentloaded" })
        await expect.poll(() => noteOf(BETA.id)).toBe("kept on reload")
    } finally {
        await context.close()
    }
})

test("a note written elsewhere shows on the open title's page and is not put back to the old one", async () => {
    const { context, page, open, noteOf, send } = await openLibrary()
    try {
        const alpha = await open(ALPHA.title)
        const notes = alpha.getByLabel("Notes")
        await expect(notes).toHaveValue("old note")
        await send({ type: "library:note", mangaId: ALPHA.id, note: "note from the phone" })
        await expect(notes).toHaveValue("note from the phone")
        await notes.click()
        await alpha.getByText("Reader for this title").click()
        await page.waitForTimeout(400)
        expect(await noteOf(ALPHA.id)).toBe("note from the phone")

        await notes.fill("typed here")
        await send({ type: "library:note", mangaId: ALPHA.id, note: "phone again" })
        await page.waitForTimeout(800)
        await expect(notes).toHaveValue("typed here")
        await page.keyboard.press("Escape")
        await expect.poll(() => noteOf(ALPHA.id)).toBe("typed here")
    } finally {
        await context.close()
    }
})

test("focus moves into the title's page, stays inside, and goes back to the button that opened it", async () => {
    const { context, page, options, dialog, open } = await openLibrary()
    try {
        await open(ALPHA.title)
        await page.keyboard.press("Escape")
        await expect(dialog(ALPHA.title)).toHaveCount(0)
        await expect(options(ALPHA.title)).toBeFocused()

        const alpha = await open(ALPHA.title)
        const focusInside = () => alpha.evaluate(el => el.contains(document.activeElement))
        await page.keyboard.press("Shift+Tab")
        expect(await focusInside()).toBe(true)
        await page.keyboard.press("Tab")
        await expect(alpha.getByRole("button", { name: "Close", exact: true })).toBeFocused()
        for (let i = 0; i < 45; i++) {
            await page.keyboard.press("Tab")
            expect(await focusInside()).toBe(true)
        }

        await alpha
            .getByRole("button", { name: /^Change source/ })
            .first()
            .click()
        await expect(dialog(`Change source for ${ALPHA.title}`)).toBeVisible()
        await page.keyboard.press("Escape")
        await expect(dialog(`Change source for ${ALPHA.title}`)).toHaveCount(0)
        await expect(alpha).toBeVisible()
        await alpha.getByRole("button", { name: /Read up to latest/ }).click()
        await expect(alpha.getByRole("button", { name: /Read up to latest/ })).toHaveCount(0)
        await page.keyboard.press("Escape")
        await expect(alpha).toHaveCount(0)
    } finally {
        await context.close()
    }
})

test("a tag half typed on one title is not waiting on the next", async () => {
    const { context, page, open } = await openLibrary()
    try {
        await (await open(ALPHA.title)).getByPlaceholder("Add tags").fill("secret")
        await page.keyboard.press("Escape")
        await expect((await open(BETA.title)).getByPlaceholder("Add tags")).toHaveValue("")
    } finally {
        await context.close()
    }
})
