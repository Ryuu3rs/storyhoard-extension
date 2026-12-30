import { expect, test } from "@playwright/test"
import { HOST, openLibrary, pasteChapter } from "./fixtures/synced-site.js"

// A site turned on from titles that came by sync knows its series pages but not what its chapter links look like.
// The first chapter of a title that is not in the library yet can be pasted in the Library, or just opened.

const PASTED = `https://${HOST}/chapter/other-tale/chapter-18.2`
const CHAPTER_URL = `https://${HOST}/chapter/demo-series_142/chapter-3`
const FOLLOWED = '#__amr-chapter-prompt__[data-amr-mode="followed"]'

const titlesOf = async app =>
    (await app.evaluate(() => chrome.runtime.sendMessage({ type: "library:list" }))).data.map(row => row.mangaUrl)

test("a pasted chapter link adds a new title on a site whose chapter links are not known yet", async () => {
    const { app, close } = await openLibrary()
    try {
        await pasteChapter(app, PASTED)
        expect(await titlesOf(app)).toEqual([`https://${HOST}/manga/other-tale/`])
    } finally {
        await close()
    }
})

test("the open chapter of a new title gets the site's panel and is added", async () => {
    const { context, app, close } = await openLibrary()
    try {
        const page = await context.newPage()
        await page.goto(CHAPTER_URL, { waitUntil: "load" })
        await expect(page.locator(FOLLOWED)).toBeAttached({ timeout: 20_000 })
        await expect.poll(() => titlesOf(app), { timeout: 20_000 }).toEqual([`https://${HOST}/manga/demo-series_142/`])
    } finally {
        await close()
    }
})
