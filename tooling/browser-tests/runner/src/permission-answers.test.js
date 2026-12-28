import { expect, test } from "@playwright/test"
import {
    browserWillAllow,
    goTo,
    holdsAccess,
    libraryOf,
    makeInstall,
    openBrowser,
    openPage,
    openPopupOver,
    pressInPopup,
    putRows,
    readerAnswers,
    readerDenies,
    send,
    shoot
} from "./message-pages.js"

// What a reader sees after Deny and after Allow in the browser's permission window. Chromium's window itself
// cannot be pressed from a test (see message-pages.js); firefox-messages.js presses Firefox's own.

const HOST = "answers-demo.net"
const ORIGIN = `https://${HOST}`
const SERIES = `${ORIGIN}/manga/demo-title`
const SYNCED_HOST = "synced-demo.net"
const SYNCED_SERIES = `https://${SYNCED_HOST}/manga/demo-title`
const FOLLOWED = '#__amr-chapter-prompt__[data-amr-mode="followed"]'
const siteAccess = host => [`https://${host}/*`, `https://www.${host}/*`]
const ALL_SITES = "https://*/*"
const DENIED = "Access wasn't given, so nothing changed."
const LOST_REQUIRED =
    "StoryHoard lost access to its own services, so account sync, AniList and the official sources do not work. Restarting your browser usually brings them back too."

const chapterPage = pathname => `<!doctype html><title>Demo Title ${pathname}</title><h1>Demo Title</h1>
<a href="/manga/demo-title">Demo Title</a><div id="reader">${'<img src="/img/1.png" width="800" height="1200">'.repeat(3)}</div>`

// A title as account sync brings it: its site has no stored source here, and its chapters end in their first page.
const TITLE = {
    id: "synced-demo:manga:demo-title",
    title: "Demo Title",
    normalizedTitle: "demo title",
    authors: [],
    status: "ongoing",
    sourceId: "synced-demo",
    sourceMangaId: "demo-title",
    sourceUrl: SYNCED_SERIES,
    mangaUrl: SYNCED_SERIES,
    lastReadChapterNumber: 3,
    lastReadChapterUrl: `${SYNCED_SERIES}/chapter-3/1`,
    addedAt: 1,
    updatedAt: 1
}

// One browser for all: the last test goes on from the site the one before it added.
test.describe.configure({ mode: "serial" })

let install
let context
let app

test.beforeAll(async () => {
    install = makeInstall()
    context = await openBrowser(install, url =>
        [HOST, SYNCED_HOST].includes(url.hostname) && !url.pathname.startsWith("/img/")
            ? { status: 200, contentType: "text/html", body: chapterPage(url.pathname) }
            : undefined
    )
    app = await openPage(context, "app")
    await send(app, { type: "library:list" })
})

test.afterAll(async () => {
    await context?.close()
    install?.remove()
})

// On a narrow screen the notice's buttons sit under its text, which has the whole width; on a wide one beside it.
async function expectButtonsUnderTextWhenNarrow(notice, buttonName) {
    const size = app.viewportSize()
    const boxes = async width => {
        await app.setViewportSize({ width, height: 740 })
        const [box, text, button] = await Promise.all(
            [notice, notice.locator("span").first(), notice.getByRole("button", { name: buttonName })].map(part =>
                part.boundingBox()
            )
        )
        return { box, text, button }
    }
    const narrow = await boxes(360)
    expect(narrow.button.y).toBeGreaterThanOrEqual(narrow.text.y + narrow.text.height)
    expect(narrow.text.width).toBeGreaterThan(narrow.box.width - 40)
    const wide = await boxes(1280)
    expect(wide.button.x).toBeGreaterThanOrEqual(wide.text.x + wide.text.width)
    expect(wide.button.y).toBeLessThan(wide.text.y + wide.text.height)
    await app.setViewportSize(size)
}

const readUpTo = async () => (await libraryOf(app))[0]?.lastReadChapterNumber

test("a synced title's site: Deny changes nothing, Allow records its next chapter", async () => {
    await putRows(app, { manga: [TITLE] })
    await app.reload({ waitUntil: "domcontentloaded" })
    await goTo(app, "Library")
    const banner = app.locator("[data-library-site-access]")
    const allow = banner.getByRole("button", { name: "Allow access" })
    await expect(allow).toBeVisible()
    await readerDenies(app, `https://${SYNCED_HOST}/*`)
    await allow.click()
    await expect(banner).toContainText(DENIED)
    await shoot(app, "library-access-denied", banner)
    await expectButtonsUnderTextWhenNarrow(banner, "Allow access")
    await readerAnswers(app)

    await browserWillAllow(context, siteAccess(SYNCED_HOST))
    await allow.click()
    await expect(banner).toHaveCount(0)
    expect(await holdsAccess(app, `https://${SYNCED_HOST}/*`)).toBe(true)
    const page = await context.newPage()
    await page.goto(`${SYNCED_SERIES}/chapter-4/1`, { waitUntil: "load" })
    await expect.poll(readUpTo).toBe(4)
    expect(await libraryOf(app)).toHaveLength(1)
    await page.close()
    await send(app, { type: "library:clear" })
})

test("adding a site: Deny says what is missing and changes nothing, Allow records the next chapters", async () => {
    const page = await context.newPage()
    await page.goto(`${SERIES}/chapter-4/1`, { waitUntil: "load" })
    let popup = await openPopupOver(page)
    const askForAccess = async () => {
        await pressInPopup(popup, "Add this site")
        await pressInPopup(popup, "Add site")
    }
    await readerDenies(popup, `${ORIGIN}/*`)
    await askForAccess()
    await expect(popup.locator("p.notice")).toHaveText("Permission is needed to read this site.")
    await expect(popup.getByRole("button", { name: "Add site", exact: true })).toBeEnabled()
    await shoot(popup, "add-site-denied")
    expect(await holdsAccess(popup, `${ORIGIN}/*`)).toBe(false)
    expect(await libraryOf(app)).toEqual([])
    await popup.close()

    await browserWillAllow(context, siteAccess(HOST))
    popup = await openPopupOver(page)
    await askForAccess()
    await expect(popup.locator("p.notice")).toHaveText(/^Site added\./)
    // The add has put the title on screen in the library, which the popup read before.
    await expect(popup.getByRole("listitem")).toHaveText(/Demo Title/)
    await expect(popup.getByText("Your library is empty.")).toHaveCount(0)
    await expect(popup.getByRole("button", { name: "Mark this chapter read" })).toBeVisible()
    await expect(popup.getByRole("button", { name: "Add to library" })).toHaveCount(0)
    await shoot(popup, "add-site-allowed")
    expect(await holdsAccess(popup, `${ORIGIN}/*`)).toBe(true)
    await expect(page.locator(FOLLOWED)).toBeAttached()
    await expect.poll(readUpTo).toBe(4)

    await page.goto(`${SERIES}/chapter-5/1`, { waitUntil: "load" })
    await expect.poll(readUpTo).toBe(5)
    expect(await libraryOf(app)).toHaveLength(1)
    await popup.close()
    await page.close()
})

test("Detect on all sites: Deny leaves it off, and turning it off keeps followed sites and says what else was lost", async () => {
    await goTo(app, "Settings")
    const toggle = app.getByRole("checkbox", { name: "Detect on all sites" })
    const row = app.locator(".settings-row", { has: toggle })
    const flip = () => row.locator("label.toggle").click()

    await readerDenies(app, ALL_SITES)
    await flip()
    await expect(toggle).toBeEnabled()
    await expect(toggle).not.toBeChecked()
    await expect(row.locator("p.notice")).toHaveText(DENIED)
    await shoot(app, "all-sites-denied", row)
    await readerAnswers(app)

    await browserWillAllow(context, [ALL_SITES])
    await flip()
    await expect(toggle).toBeChecked()
    await expect(row.locator("p.notice")).toHaveCount(0)
    await expect(row).toContainText(
        "your browser asks once more so that account sync, AniList and the official sources"
    )
    await shoot(app, "all-sites-on", row)

    // Turning it off takes the access to the extension's own services too; the reader denies giving it back.
    const own = "https://weeb.ltd/*"
    await readerDenies(app, own)
    await flip()
    await expect(toggle).not.toBeChecked()
    const lost = row.getByRole("status")
    await expect(lost).toContainText(LOST_REQUIRED)
    await expect(lost).toHaveCount(1)
    await shoot(app, "all-sites-off-services-denied", row)
    expect(await holdsAccess(app, own)).toBe(false)
    expect(await holdsAccess(app, `${ORIGIN}/*`)).toBe(true)

    await lost.getByRole("button", { name: "Allow access" }).click()
    await expect(lost).toContainText(LOST_REQUIRED)
    await expect(lost.getByRole("button", { name: "Allow access" })).toBeEnabled()
    await goTo(app, "Library")
    const onLibrary = app.getByRole("status").filter({ hasText: LOST_REQUIRED })
    await expect(onLibrary).toBeVisible()
    await shoot(app, "services-lost-on-library")
    await expectButtonsUnderTextWhenNarrow(onLibrary, "Allow access")

    // Given back on the browser's own page for the extension, the notice goes without a click here.
    await browserWillAllow(context, await app.evaluate(() => chrome.runtime.getManifest().host_permissions))
    await expect(app.getByText(LOST_REQUIRED)).toHaveCount(0)
    expect(await holdsAccess(app, own)).toBe(true)
})
