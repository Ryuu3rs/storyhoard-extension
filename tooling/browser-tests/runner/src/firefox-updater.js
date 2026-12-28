import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { By, until } from "selenium-webdriver"
import firefox from "selenium-webdriver/firefox.js"
import { Pointer } from "selenium-webdriver/lib/input.js"
import { driverExtensionDb } from "./extension-db.js"
import { scriptedSeriesPage, seriesPage } from "./fixtures/detected-list.js"
import { extensionId, extensionUuid, withFirefox } from "./firefox-session.js"

// The Firefox half of detected-updater.test.js: add a site with no adapter from the real toolbar popup,
// then the real update check reads the title's chapters from its own page. The site is a made-up host with
// no DNS record, so nothing live can be hit.

const HOST = "read-demo.net"
const CHAPTER_URL = `https://${HOST}/manga/demo-series/chapter-3`
const SOURCE_ID = HOST
const MANGA_ID = `${SOURCE_ID}:manga:demo-series`
const DETECTED_ID = `detected:${HOST}:manga:demo-series`
const PANEL = "#__amr-chapter-prompt__"
const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC"
const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures")
const CHAPTER_HTML = readFileSync(path.join(FIXTURES, "detected-chapter.html"), "utf8")
const APP_URL = `moz-extension://${extensionUuid}/app.html`
const POPUP_URL = `moz-extension://${extensionUuid}/popup.html`

const TITLE_PAGE_PREF = "amr.test.titlePage"
const TITLE_PAGE_REQUESTS_PREF = "amr.test.titlePageRequests"

// BiDi only sees requests from tabs, and the update check fetches from the extension's background, so the
// site is served one level down, where every channel passes and which is what BiDi's own provideResponse uses.
async function serveSite(driver) {
    await driver.setContext(firefox.Context.CHROME)
    await driver.executeScript(
        `const [host, chapterHtml, pngBase64, titlePref, countPref] = arguments
        const { classes: Cc, interfaces: Ci } = Components
        Services.prefs.setIntPref(countPref, 0)
        Services.obs.addObserver(
            {
                observe(subject) {
                    const channel = subject.QueryInterface(Ci.nsIHttpChannel)
                    if (channel.URI.host !== host) return
                    const pathname = channel.URI.filePath
                    const image = pathname.startsWith("/img/")
                    const titlePage = pathname === "/manga/demo-series" || pathname === "/manga/demo-series/"
                    if (titlePage) Services.prefs.setIntPref(countPref, Services.prefs.getIntPref(countPref) + 1)
                    const response = Cc["@mozilla.org/network/replaced-http-response;1"].createInstance(
                        Ci.nsIReplacedHttpResponse
                    )
                    response.responseStatus = 200
                    response.responseStatusText = "OK"
                    response.responseBody = image
                        ? atob(pngBase64)
                        : titlePage
                          ? Services.prefs.getStringPref(titlePref)
                          : chapterHtml
                    response.setResponseHeader("content-type", image ? "image/png" : "text/html; charset=utf-8", false)
                    channel.QueryInterface(Ci.nsIHttpChannelInternal).setResponseOverride(response)
                }
            },
            "http-on-modify-request"
        )`,
        HOST,
        CHAPTER_HTML,
        PNG_BASE64,
        TITLE_PAGE_PREF,
        TITLE_PAGE_REQUESTS_PREF
    )
    await driver.setContext(firefox.Context.CONTENT)
}

async function setTitlePage(driver, html) {
    await driver.setContext(firefox.Context.CHROME)
    await driver.executeScript(`Services.prefs.setStringPref(arguments[0], arguments[1])`, TITLE_PAGE_PREF, html)
    await driver.setContext(firefox.Context.CONTENT)
}

async function titlePageRequests(driver) {
    await driver.setContext(firefox.Context.CHROME)
    const count = await driver.executeScript(`return Services.prefs.getIntPref(arguments[0])`, TITLE_PAGE_REQUESTS_PREF)
    await driver.setContext(firefox.Context.CONTENT)
    return count
}

async function grantOrigin(driver) {
    await driver.setContext(firefox.Context.CHROME)
    await driver.executeAsyncScript(
        `const [id, origins, done] = arguments
        const { ExtensionPermissions } = ChromeUtils.importESModule("resource://gre/modules/ExtensionPermissions.sys.mjs")
        const { extension } = WebExtensionPolicy.getByID(id)
        ExtensionPermissions.add(id, { permissions: [], origins }, extension).then(() => done())`,
        extensionId,
        // The popup asks for the site and its www twin; both are granted up front so no prompt appears.
        [`https://${HOST}/*`, `https://www.${HOST}/*`]
    )
    await driver.setContext(firefox.Context.CONTENT)
}

// A real check, from a background that has just been woken: added sites must have re-registered from
// storage, and the short-lived response cache is gone, which would otherwise answer a second check inside a
// minute with the page the first one saw.
async function restartBackground(driver) {
    await driver.setContext(firefox.Context.CHROME)
    // Firefox takes a stop back when an open page asks for something in that moment.
    const stopped = await driver.executeAsyncScript(
        `const [id, done] = arguments
        const { extension } = WebExtensionPolicy.getByID(id)
        const stop = async () => {
            for (const end = Date.now() + 15000; Date.now() < end; ) {
                await extension.terminateBackground()
                if (extension.backgroundState === "stopped") return true
                await new Promise(resolve => setTimeout(resolve, 50))
            }
            return false
        }
        stop().then(done, error => done(String(error)))`,
        extensionId
    )
    await driver.setContext(firefox.Context.CONTENT)
    assert.equal(stopped, true)
}

async function readLibrary(driver) {
    const { manga, chapters, progress, archProfiles } = await driverExtensionDb(driver, {
        read: ["manga", "chapters", "progress", "archProfiles"]
    })
    return {
        manga: manga.map(m => ({
            id: m.id,
            latest: m.latestChapterNumber ?? null,
            lastRead: m.lastReadChapterNumber ?? null,
            lastReadChapterId: m.lastReadChapterId ?? null
        })),
        chapters: chapters.map(c => ({
            id: c.id,
            mangaId: c.mangaId,
            sortKey: Number.isFinite(c.sortKey) ? c.sortKey : -1
        })),
        progress: progress.map(p => p.mangaId),
        profiles: archProfiles.map(p => p.id),
        listSources: archProfiles.map(p => p.profile?.listSource ?? null)
    }
}

async function waitFor(check, what) {
    for (let attempt = 0; attempt < 40; attempt += 1) {
        const value = await check()
        if (value) return value
        await new Promise(resolve => setTimeout(resolve, 500))
    }
    throw new Error(`Timed out waiting for ${what}`)
}

async function runUpdateCheck(driver) {
    await restartBackground(driver)
    await driver.get(APP_URL)
    const lastStatus = () =>
        driver.executeAsyncScript(
            `const done = arguments[0]
            browser.storage.local.get("updateStatus").then(s => done(s.updateStatus ?? null))`
        )
    const before = (await lastStatus())?.checkedAt
    await waitFor(
        () =>
            driver.executeAsyncScript(
                `const done = arguments[0]
                browser.runtime.sendMessage({ type: "updates:check" }).then(
                    reply => done(reply?.data?.started === true),
                    () => done(false)
                )`
            ),
        "the update check to start"
    )
    return waitFor(async () => {
        const status = await lastStatus()
        return status && status.checkedAt !== before ? status : undefined
    }, "the update check to finish")
}

const buttonNamed = text => By.xpath(`//button[normalize-space()="${text}"]`)

// Following is done from the toolbar popup only (a page can draw over its own panel). The popup acts on the
// active tab of its window, so it is opened in a tab, the reader tab is made the active one, and the popup is
// loaded again over it, as the toolbar shows it.
async function addFromPopup(driver) {
    const reader = await driver.getWindowHandle()
    await driver.switchTo().newWindow("tab")
    await driver.get(POPUP_URL)
    await driver.executeAsyncScript(
        `const [url, done] = arguments
        browser.tabs
            .query({ url })
            .then(([tab]) => browser.tabs.update(tab.id, { active: true }))
            .then(() => done(), () => done())`,
        CHAPTER_URL
    )
    await driver.navigate().refresh()
    await (await driver.wait(until.elementLocated(buttonNamed("Add this site")), 15_000)).click()
    await (await driver.wait(until.elementLocated(buttonNamed("Add site")), 5_000)).click()
    await driver.wait(
        until.elementLocated(
            By.xpath('//p[contains(@class, "notice") and starts-with(normalize-space(), "Site added.")]')
        ),
        20_000
    )
    await driver.close()
    await driver.switchTo().window(reader)
}

async function pressSmallButton(driver, panel) {
    const shadow = await panel.getShadowRoot()
    const [handle, opened, minimize] = await Promise.all(
        [".handle", ".panel", ".mini"].map(part => shadow.findElement(By.css(part)))
    )
    for (const kind of ["mouse", "touch"]) {
        const pointer = new Pointer(`small-button-${kind}`, kind)
        const press = async moves => {
            await driver
                .actions({ async: true })
                .insert(
                    pointer,
                    pointer.move({ origin: handle, x: 0, y: 0, duration: 0 }),
                    pointer.press(),
                    ...moves,
                    pointer.release()
                )
                .perform()
        }
        await press([pointer.move({ origin: handle, x: -40, y: -40, duration: 100 })])
        assert.equal(await opened.isDisplayed(), false, `${kind}: moving the small button does not open the panel`)
        await press([])
        await driver.wait(until.elementIsVisible(opened), 5_000, `${kind}: the small button opens the panel`)
        assert.equal(await handle.isDisplayed(), false, `${kind}: the small button makes room for the panel`)
        await minimize.click()
        await driver.wait(until.elementIsVisible(handle), 5_000)
    }
    console.log("PASS the small button opens the panel by mouse and by touch, and moving it does not")
}

async function trackFromPopup(driver) {
    await driver.get(CHAPTER_URL)
    const panel = await driver.wait(until.elementLocated(By.css(`${PANEL}[data-amr-mode="detected"]`)), 15_000)
    console.log("PASS detected panel on the granted page")
    await pressSmallButton(driver, panel)
    await driver.switchTo().newWindow("tab")
    await driver.get(APP_URL)
    await waitFor(async () => (await readLibrary(driver)).manga.some(m => m.id === DETECTED_ID), "the detected row")
    await driver.close()
    await driver.switchTo().window((await driver.getAllWindowHandles())[0])
    console.log("PASS detected row recorded")

    const shadow = await panel.getShadowRoot()
    for (const button of await shadow.findElements(By.css("button"))) {
        assert.notEqual(await button.getText(), "Track this site", "the panel has no button that follows the site")
    }
    await addFromPopup(driver)
    await driver.wait(until.elementLocated(By.css(`${PANEL}[data-amr-mode="followed"]`)), 20_000)
    console.log("PASS adding the site from the popup moved the panel to followed")
}

await withFirefox({ systemAccess: true, failureShot: "firefox-updater-failure.png" }, async driver => {
    await serveSite(driver)
    await setTitlePage(driver, seriesPage(HOST, 5))
    await grantOrigin(driver)
    await trackFromPopup(driver)

    // No visit may overlap the checks: the panel's own background refresh of a list would absorb the new
    // chapter this test is about to add.
    await driver.get(APP_URL)
    const followed = await readLibrary(driver)
    assert.deepEqual(
        followed.manga.map(m => m.id),
        [MANGA_ID]
    )
    assert.deepEqual(followed.profiles, [SOURCE_ID])
    assert.deepEqual(followed.progress, [MANGA_ID])
    assert.equal(followed.manga[0].lastRead, 3)
    console.log("PASS one library row after the add, progress carried over")

    const baseline = await runUpdateCheck(driver)
    assert.equal(baseline.checked, 1)
    assert.equal(baseline.failed, 0)
    assert.equal(baseline.updated, 0)
    assert.deepEqual(baseline.emptyLists, {})
    assert.ok((await titlePageRequests(driver)) > 0, "the list page was requested")
    const listed = await readLibrary(driver)
    assert.deepEqual(
        listed.chapters.map(c => c.sortKey).sort((a, b) => a - b),
        [1, 2, 3, 4, 5]
    )
    assert.ok(listed.chapters.every(c => c.mangaId === MANGA_ID))
    assert.equal(listed.manga[0].latest, 5)
    assert.equal(listed.manga[0].lastRead, 3)
    assert.equal(listed.chapters.find(c => c.id === listed.manga[0].lastReadChapterId)?.sortKey, 3)
    console.log("PASS the first check took the title's chapters from its page, none of them announced as new")

    await setTitlePage(driver, seriesPage(HOST, 6))
    const oneNew = await runUpdateCheck(driver)
    assert.equal(oneNew.updated, 1)
    assert.equal(oneNew.failed, 0)
    const after = await readLibrary(driver)
    assert.equal(after.manga[0].latest, 6)
    assert.equal(after.chapters.length, 6)
    console.log("PASS one more chapter on the page is exactly 1 new")

    const none = await runUpdateCheck(driver)
    assert.equal(none.updated, 0)
    assert.equal(none.failed, 0)
    console.log("PASS the next check finds 0 new")

    await setTitlePage(
        driver,
        "<!doctype html><html><head><title>Maintenance</title></head><body>Back soon</body></html>"
    )
    const empty = await runUpdateCheck(driver)
    assert.equal(empty.updated, 0)
    assert.deepEqual(empty.emptyLists, { [SOURCE_ID]: 1 })
    assert.equal((await readLibrary(driver)).manga[0].latest, 6)
    console.log("PASS a page that stops listing chapters is reported, not read as nothing new")
})

// A new Firefox tab is on about:blank and already says "complete", so reading it then fails every tab read.
await withFirefox({ systemAccess: true, failureShot: "firefox-updater-tab-failure.png" }, async driver => {
    await serveSite(driver)
    await setTitlePage(driver, scriptedSeriesPage(5))
    await grantOrigin(driver)
    await trackFromPopup(driver)

    await driver.get(APP_URL)
    assert.deepEqual((await readLibrary(driver)).listSources, ["tab"])
    const chapterNumbers = async () =>
        (await readLibrary(driver)).chapters
            .map(c => c.sortKey)
            .sort((a, b) => a - b)
            .join()
    await waitFor(async () => (await chapterNumbers()) === "1,2,3,4,5", "the title's first list")
    console.log("PASS a list only a rendered page shows is read through a background tab")

    // The next page of a title is opened hours later. Without the record of the first one it is its turn now.
    await driver.executeAsyncScript(
        `const done = arguments[0]
        browser.storage.local.remove("tabListRenderedAt").then(() => done())`
    )
    await setTitlePage(driver, scriptedSeriesPage(6))
    const status = await runUpdateCheck(driver)
    assert.equal(status.checked, 1)
    assert.equal(status.updated, 1)
    assert.equal(status.failed, 0)
    assert.deepEqual(status.needsVerify ?? [], [])
    assert.equal(await chapterNumbers(), "1,2,3,4,5,6")
    console.log("PASS the update check finds a new chapter through a background tab")
})
