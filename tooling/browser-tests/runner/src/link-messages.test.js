import { expect, test } from "@playwright/test"
import {
    goTo,
    libraryOf,
    makeInstall,
    openBrowser,
    openPage,
    openPopupOver,
    pressInPopup,
    readerAnswers,
    readerDenies,
    send,
    shoot
} from "./message-pages.js"

// What a reader is told when a link token, a pasted chapter link or the page in front cannot be linked, opened or
// added, and when it can: the sentence on the page, and that the next try works. The added site and the account
// site are answered here; the host grants are written into a temp copy of the manifest.

const HOST = "links-demo.net"
const ORIGIN = `https://${HOST}`
const CHAPTER = `${ORIGIN}/manga/demo-series/chapter-3`

const PROFILE = {
    profileFormat: 2,
    id: HOST,
    name: "Links Demo",
    engine: "generic",
    origin: ORIGIN,
    domains: [HOST],
    languages: ["en"],
    capabilities: ["chapters", "manga"],
    numberingKind: "chapter",
    requestRateLimit: { requests: 50, intervalMs: 1000 },
    origins: [`${ORIGIN}/*`],
    match: { manga: "^/manga/([a-z0-9-]+)/?$", chapter: "^/manga/([a-z0-9-]+)/chapter-([0-9.]+)/?$" },
    series: { urlTemplate: "/manga/{slug}", titlePattern: "<h1>(?<title>[^<]+)</h1>" },
    list: { itemPattern: '<a href="(?<chapterUrl>/manga/[a-z0-9-]+/chapter-(?<chapterNumber>[0-9.]+))">' }
}
const SITE_PAGE = `<!doctype html><title>Demo Series</title><h1>Demo Series</h1>
<a href="/manga/demo-series/chapter-3">Chapter 3</a><a href="/manga/demo-series/chapter-4">Chapter 4</a>`

const html = body => ({ status: 200, contentType: "text/html", body })
const json = (status, body) => ({ status, contentType: "application/json", body: JSON.stringify(body) })

let install
let context
let app
let accountAnswer

test.beforeAll(async () => {
    install = makeInstall()
    install.editManifest(manifest => manifest.host_permissions.push(`${ORIGIN}/*`, `https://www.${HOST}/*`))
    context = await openBrowser(install, async (url, route) => {
        if (url.hostname.endsWith(HOST)) return html(SITE_PAGE)
        if (route.request().headers()["authorization"] === undefined) return undefined
        if (accountAnswer !== "offline") return accountAnswer
        await route.abort("internetdisconnected")
        return "handled"
    })
    app = await openPage(context, "app")
    const envelope = {
        format: "all-mangas-reader",
        version: 1,
        data: { archProfiles: [{ id: HOST, profile: PROFILE, importedAt: Date.now(), origin: "user" }] }
    }
    expect(await send(app, { type: "data:import", envelope })).toMatchObject({ ok: true })
    await send(app, { type: "settings:update", settings: { autoAdd: false } })
})

test.afterAll(async () => {
    await context?.close()
    install?.remove()
})

test("each way linking an account can fail has its own sentence, and the token stays for another try", async () => {
    await goTo(app, "Settings")
    const account = app.locator("#settings-account")
    const token = account.getByRole("textbox")
    const message = account.locator("p.notice")
    const FULL = "demo-link-token-0123456789"
    for (const [name, typed, answer, sentence] of [
        [
            "cut-short",
            "abc123",
            undefined,
            "That doesn't look like a full link token. Copy it again from weeb.ltd/account."
        ],
        ["refused", FULL, json(401, {}), "This link token is no longer valid."],
        [
            "suspended",
            FULL,
            json(403, { code: "account_suspended" }),
            "Your weeb.ltd account is suspended, so sync is paused."
        ],
        ["offline", FULL, "offline", "Could not reach weeb.ltd. Check your connection and try again."],
        ["site-error", FULL, json(500, {}), "Could not link this device. Try again in a moment."]
    ]) {
        accountAnswer = answer
        await token.fill(typed)
        await account.getByRole("button", { name: "Link", exact: true }).click()
        await expect(message).toHaveText(sentence)
        await expect(token).toHaveValue(typed)
        await expect(account.getByRole("button", { name: "Link", exact: true })).toBeEnabled()
        await shoot(app, `link-token-${name}`, message)
    }
})

test("Add title by URL says what is wrong with a link, and a good link after it is added", async () => {
    await goTo(app, "Library")
    await app.getByRole("button", { name: "Library tools" }).click()
    await app.getByRole("menuitem", { name: "Add title by URL" }).click()
    const field = app.getByRole("textbox", { name: "Series or chapter URL" })
    const message = app.locator(".lib-panel p.notice")
    const add = async (name, link, sentence) => {
        await field.fill(link)
        await app.getByRole("button", { name: "Add", exact: true }).click()
        await expect(message).toHaveText(sentence)
        await shoot(app, `add-by-link-${name}`, message)
    }

    await add(
        "not-web",
        "ftp://links-demo.net/chapter-3",
        "That is not a web link. Paste the address of a series page or a chapter."
    )
    await add(
        "unknown-site",
        "https://unknown-demo.org/manga/other/chapter-1",
        "StoryHoard does not know this site yet. Open the chapter in this browser, then use the StoryHoard button in the toolbar to add the site."
    )
    await add(
        "not-a-chapter",
        `${ORIGIN}/about/us`,
        "StoryHoard doesn't recognise this link as a series page or a chapter on this site. Open a chapter in this browser, then use the StoryHoard button in the toolbar to add it."
    )
    expect(await libraryOf(app)).toEqual([])

    await readerDenies(app, `${ORIGIN}/*`)
    await add("access-denied", CHAPTER, "Site access is required to add this title.")
    await expect(field).toHaveValue(CHAPTER)
    expect(await libraryOf(app)).toEqual([])
    await readerAnswers(app)

    await add("added", CHAPTER, "Added to your library. This chapter is marked read.")
    await expect(field).toHaveValue("")
    await add("already", CHAPTER, "Already in your library. This chapter is marked read.")
    expect(await libraryOf(app)).toMatchObject([{ sourceId: HOST, lastReadChapterNumber: 3 }])

    const series = `${ORIGIN}/manga/demo-series`
    await add("series-already", series, "Already in your library as “Demo Series”. Nothing was changed.")
    expect(await libraryOf(app)).toMatchObject([{ sourceId: HOST, lastReadChapterNumber: 3 }])
    await send(app, { type: "library:clear" })
    await add("series-added", series, "Added “Demo Series” to your library. No chapter is marked read.")
    await expect(field).toHaveValue("")
    const [title] = await libraryOf(app)
    expect(title).toMatchObject({ sourceId: HOST, title: "Demo Series", latestChapterNumber: 4 })
    expect(title.lastReadChapterNumber).toBeUndefined()
})

test("on the www address of an added site the popup adds the title once, under the added site", async () => {
    await send(app, { type: "library:clear" })
    const page = await context.newPage()
    await page.goto(CHAPTER.replace("https://", "https://www."), { waitUntil: "load" })
    const popup = await openPopupOver(page)
    const add = popup.getByRole("button", { name: "Add to library" })
    await expect(add).toBeVisible()
    await shoot(popup, "popup-www-address-offer")
    const message = popup.locator("p.notice")
    await pressInPopup(popup, "Add to library")
    await expect(message).toHaveText("Added to your library. This chapter is marked read.")
    await shoot(popup, "popup-www-address-added")
    await expect(add).toHaveCount(0)
    await pressInPopup(popup, "Mark this chapter read")
    await expect(message).toHaveText("Already in your library. This chapter is marked read.")
    expect(await libraryOf(popup)).toMatchObject([{ sourceId: HOST, lastReadChapterNumber: 3 }])
    await popup.close()
    await page.close()
})
