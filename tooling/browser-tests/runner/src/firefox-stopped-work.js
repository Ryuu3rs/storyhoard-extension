import assert from "node:assert/strict"
import firefox from "selenium-webdriver/firefox.js"
import { driverExtensionDb } from "./extension-db.js"
import { extensionId, extensionUuid, grantOrigin, withFirefox } from "./firefox-session.js"

// Firefox can stop the background in the middle of a check on the schedule. Whatever wakes it next must put the rest
// back on: every title is read, and each new chapter is told once. The site is a made-up host answered inside the
// browser, which also stops the background, at the request for the fifth title.

const HOST = "stopped-demo.net"
const APP_URL = `moz-extension://${extensionUuid}/app.html`
const POPUP_URL = `moz-extension://${extensionUuid}/popup.html`
const CHECK = "check-manga-updates"
const CONTINUE = "check-manga-updates-continue"
const SLUGS = Array.from({ length: 8 }, (_, i) => `title-${i + 1}`)
const BEFORE_STOP = SLUGS.slice(0, 4)
const AFTER_STOP = SLUGS.slice(4)
const now = Date.now()

const profile = {
    profileFormat: 2,
    id: HOST,
    name: HOST,
    engine: "generic",
    origin: `https://${HOST}`,
    domains: [HOST],
    languages: ["en"],
    capabilities: ["chapters", "manga"],
    numberingKind: "chapter",
    requestRateLimit: { requests: 50, intervalMs: 1000 },
    origins: [`https://${HOST}/*`],
    match: { manga: "^/manga/([a-z0-9-]+)/?$", chapter: "^/manga/([a-z0-9-]+)/chapter-([0-9.]+)/?$" },
    series: { urlTemplate: "/manga/{slug}", titlePattern: '<meta property="og:title" content="(?<title>[^"]+)"' },
    list: {
        itemPattern:
            '<a href="(?<chapterUrl>/manga/[a-z0-9-]+/chapter-(?<chapterNumber>[0-9.]+))">(?<chapterTitle>[^<]*)</a>'
    }
}

const idOf = slug => `${HOST}:manga:${slug}`
const urlOf = slug => `https://${HOST}/manga/${slug}`
const rows = {
    archProfiles: [{ id: HOST, profile, importedAt: now, origin: "user" }],
    manga: SLUGS.map(slug => ({
        id: idOf(slug),
        title: `Demo ${slug}`,
        normalizedTitle: `demo ${slug}`,
        authors: [],
        status: "ongoing",
        sourceId: HOST,
        sourceMangaId: slug,
        sourceUrl: urlOf(slug),
        mangaUrl: urlOf(slug),
        coverUrl: `https://${HOST}/cover.png`,
        latestChapterNumber: 1,
        lastReadChapterNumber: 1,
        metadataUpdatedAt: now,
        addedAt: now - 1_000_000,
        updatedAt: now - 1_000_000
    })),
    sourceLinks: SLUGS.map(slug => ({
        mangaId: idOf(slug),
        sourceId: HOST,
        sourceMangaId: slug,
        url: urlOf(slug),
        addedAt: now,
        updatedAt: now
    })),
    chapters: SLUGS.map(slug => ({
        id: `${idOf(slug)}:chapter-1`,
        mangaId: idOf(slug),
        sourceId: HOST,
        title: "Chapter 1",
        url: `${urlOf(slug)}/chapter-1`,
        sortKey: 1,
        language: "en",
        publishedAt: now
    }))
}

async function inBrowser(driver, body, ...args) {
    await driver.setContext(firefox.Context.CHROME)
    try {
        const { value, error } = await driver.executeAsyncScript(
            `const done = arguments[arguments.length - 1]
            const args = [...arguments].slice(0, -1)
            const { extension } = WebExtensionPolicy.getByID("${extensionId}")
            ;(async () => { ${body} })().then(value => done({ value }), error => done({ error: String(error) }))`,
            ...args
        )
        if (error) throw new Error(error)
        return value
    } finally {
        await driver.setContext(firefox.Context.CONTENT)
    }
}

const serveSite = driver =>
    inBrowser(
        driver,
        `const [host, stopAt] = args
        let stopped = false
        Services.obs.addObserver(
            {
                observe(subject) {
                    const channel = subject.QueryInterface(Ci.nsIHttpChannel)
                    const slug = channel.URI.host === host && /^\\/manga\\/([a-z0-9-]+)\\/?$/.exec(channel.URI.filePath)?.[1]
                    if (slug === stopAt && !stopped) {
                        stopped = true
                        extension.terminateBackground({ disableResetIdleForTest: true })
                    }
                    const response = Cc["@mozilla.org/network/replaced-http-response;1"].createInstance(
                        Ci.nsIReplacedHttpResponse
                    )
                    response.responseStatus = slug ? 200 : 404
                    response.responseStatusText = slug ? "OK" : "No"
                    response.responseBody = slug
                        ? '<!doctype html><meta property="og:title" content="Demo ' + slug + '">' +
                          [1, 2].map(n => '<a href="/manga/' + slug + "/chapter-" + n + '">Chapter ' + n + "</a>").join("")
                        : "{}"
                    response.setResponseHeader("content-type", slug ? "text/html" : "application/json", false)
                    channel.QueryInterface(Ci.nsIHttpChannelInternal).setResponseOverride(response)
                }
            },
            "http-on-modify-request"
        )`,
        HOST,
        AFTER_STOP[0]
    )

const backgroundState = driver => inBrowser(driver, "return extension.backgroundState")

// Every notice is written down as it is sent: a system without a place to show them closes each one at once.
const writeDownNotices = driver =>
    inBrowser(
        driver,
        `const { ExtensionParent } = ChromeUtils.importESModule("resource://gre/modules/ExtensionParent.sys.mjs")
        const { notificationsMap } = await ExtensionParent.apiManager.asyncGetAPI("notifications", extension, "addon_parent")
        const sent = (extension.noticesSent = [])
        notificationsMap.set = function (id, notice) {
            sent.push(notice.options.title + " " + notice.options.message)
            return Map.prototype.set.call(this, id, notice)
        }`
    )
const noticesSent = driver => inBrowser(driver, "return extension.noticesSent")

async function inPage(driver, body, ...args) {
    const { value, error } = await driver.executeAsyncScript(
        `const done = arguments[arguments.length - 1]
        const args = [...arguments].slice(0, -1)
        ;(async () => { ${body} })().then(value => done({ value }), error => done({ error: String(error) }))`,
        ...args
    )
    if (error) throw new Error(error)
    return value
}

const ring = (driver, name) =>
    inPage(driver, "await browser.alarms.create(args[0], { when: Date.now() + 100, periodInMinutes: 60 })", name)
const latest = async driver =>
    (await driverExtensionDb(driver, { read: ["manga"] })).manga.map(title => title.latestChapterNumber)

const noticeOf = slugs => `4 titles updated ${slugs.map(slug => `Demo ${slug}`).join(", ")}`
async function sendsNotices(driver, ...wanted) {
    await driver.wait(async () => (await noticesSent(driver)).length >= wanted.length, 15_000).catch(() => {})
    assert.deepEqual(await noticesSent(driver), wanted)
}

await withFirefox({ systemAccess: true, failureShot: "firefox-stopped-work-failure.png" }, async driver => {
    await serveSite(driver)
    await grantOrigin(driver, `https://${HOST}`)
    // The app looks for missing covers once a day when it opens, on the pages of the titles. Its request for the fifth
    // would stop the background before the check gets there. The popup does no such thing.
    await driver.get(POPUP_URL)
    await inPage(driver, "await browser.storage.local.set({ lastCoverBackfillAt: Date.now() })")
    await driverExtensionDb(driver, { put: rows })
    // The new rows are read by a background that starts with them.
    await driver.wait(async () => {
        await inBrowser(driver, "await extension.terminateBackground({ disableResetIdleForTest: true })")
        return (await backgroundState(driver)) === "stopped"
    }, 15_000)
    await driver.get(APP_URL)
    await driver.wait(
        async () =>
            (await inPage(driver, `return await browser.runtime.sendMessage({ type: "source:list" })`)).data?.length,
        15_000
    )
    await inPage(driver, "await browser.alarms.clear(args[0])", CONTINUE)
    await writeDownNotices(driver)

    await ring(driver, CHECK)
    const read = async () => (await latest(driver)).filter(number => number === 2).length
    await driver.wait(async () => (await backgroundState(driver)) === "stopped", 30_000)
    assert.equal(await read(), BEFORE_STOP.length)
    await driver.navigate().refresh()
    await driver.wait(
        () => inPage(driver, "return (await browser.alarms.get(args[0])) !== undefined", CONTINUE),
        15_000,
        "the rest of the check was not put back on"
    )
    assert.equal(await read(), BEFORE_STOP.length)
    await sendsNotices(driver, noticeOf(BEFORE_STOP))
    console.log(
        "PASS a check on the schedule that Firefox stopped halfway is told of and put back on by the next start"
    )

    await ring(driver, CONTINUE)
    await driver.wait(async () => (await latest(driver)).every(number => number === 2), 30_000)
    await sendsNotices(driver, noticeOf(BEFORE_STOP), noticeOf(AFTER_STOP))
    console.log("PASS the rest is read and the new chapters of those titles alone are told")
})
