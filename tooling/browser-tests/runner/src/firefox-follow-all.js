import assert from "node:assert/strict"
import { mkdirSync, readFileSync } from "node:fs"
import { writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { By, until } from "selenium-webdriver"
import firefox from "selenium-webdriver/firefox.js"
import { artifactsDirectory } from "../../src/paths.js"
import { extensionUuid, grantOrigin, withFirefox } from "./firefox-session.js"

// The Firefox half of popup-follow-all.test.js. First the popup's "Turn on" with Firefox's optional-permission
// prompt switched off, so the request is answered at once from the click. Then the case the popup cannot see
// through: Firefox closes the popup while its prompt is open, and the grant arrives with no popup left. That
// grant goes through ExtensionPermissions, the same store the real prompt writes to. The site is a made-up
// host answered locally, so nothing live is hit.

const SHOTS = process.env.JOURNEY_SHOTS ?? path.join(artifactsDirectory, "journey-shots")
mkdirSync(SHOTS, { recursive: true })

const HOST = "follow-all.example"
const CHAPTER_URL = `https://${HOST}/manga/demo-series/chapter-3`
const PANEL = "#__amr-chapter-prompt__"
const APP_URL = `moz-extension://${extensionUuid}/app.html`
const POPUP_URL = `moz-extension://${extensionUuid}/popup.html`
const OFFER = "Track every reader site you visit?"
const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC"
const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures")
const CHAPTER_HTML = readFileSync(path.join(FIXTURES, "detected-chapter.html"), "utf8")

async function serveSite(driver) {
    await driver.setContext(firefox.Context.CHROME)
    await driver.executeScript(
        `const [host, chapterHtml, pngBase64] = arguments
        const { classes: Cc, interfaces: Ci } = Components
        Services.obs.addObserver(
            {
                observe(subject) {
                    const channel = subject.QueryInterface(Ci.nsIHttpChannel)
                    if (channel.URI.host !== host) return
                    const image = channel.URI.filePath.startsWith("/img/")
                    const response = Cc["@mozilla.org/network/replaced-http-response;1"].createInstance(
                        Ci.nsIReplacedHttpResponse
                    )
                    response.responseStatus = 200
                    response.responseStatusText = "OK"
                    response.responseBody = image ? atob(pngBase64) : chapterHtml
                    response.setResponseHeader("content-type", image ? "image/png" : "text/html; charset=utf-8", false)
                    channel.QueryInterface(Ci.nsIHttpChannelInternal).setResponseOverride(response)
                }
            },
            "http-on-modify-request"
        )`,
        HOST,
        CHAPTER_HTML,
        PNG_BASE64
    )
    await driver.setContext(firefox.Context.CONTENT)
}

// Runs in an extension page: the stored setting, the added sites, and whether the intent is spent.
function extensionState(driver) {
    return driver.executeAsyncScript(
        `const done = arguments[0]
        Promise.all([
            browser.runtime.sendMessage({ type: "settings:get" }),
            browser.runtime.sendMessage({ type: "source:list" }),
            browser.storage.local.get("followAllIntent"),
            browser.permissions.contains({ origins: ["https://*/*"] })
        ]).then(
            ([settings, sources, stored, allSites]) =>
                done({
                    autoFollow: settings?.data?.autoFollowDetected ?? null,
                    sources: (sources?.data ?? []).map(s => s.id),
                    intent: stored.followAllIntent ?? null,
                    allSites
                }),
            e => done({ error: String(e) })
        )`
    )
}

async function inExtensionTab(driver, url, run) {
    const reader = await driver.getWindowHandle()
    await driver.switchTo().newWindow("tab")
    await driver.get(url)
    try {
        return await run()
    } finally {
        await driver.close()
        await driver.switchTo().window(reader)
    }
}

const buttonNamed = text => By.xpath(`//button[normalize-space()="${text}"]`)
const offerShown = async driver => (await driver.findElements(By.xpath(`//p[normalize-space()="${OFFER}"]`))).length

// The popup acts on the active tab of its window, so it is opened in a tab, the reader tab is made the active
// one, and the popup is loaded again over it, as the toolbar shows it.
async function openPopupOverReader(driver) {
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
}

async function readerWithoutAccess(driver) {
    await serveSite(driver)
    await driver.get(CHAPTER_URL)
    await driver.sleep(3000)
    assert.equal((await driver.findElements(By.css(PANEL))).length, 0, "panel appeared without access")
}

await withFirefox(
    {
        systemAccess: true,
        preferences: { "extensions.webextOptionalPermissionPrompts": false },
        failureShot: "firefox-follow-all-popup-failure.png"
    },
    async driver => {
        await readerWithoutAccess(driver)
        const reader = await driver.getWindowHandle()
        await openPopupOverReader(driver)
        await driver.wait(until.elementLocated(buttonNamed("Turn on")), 15_000)
        assert.equal(await offerShown(driver), 1)
        console.log("PASS popup offers to track every reader site on a page with the add badge")
        await (await driver.findElement(buttonNamed("Turn on"))).click()
        await driver.wait(
            until.elementLocated(
                By.xpath('//p[contains(@class, "notice") and starts-with(normalize-space(), "Done.")]')
            ),
            30_000
        )
        assert.equal(await offerShown(driver), 0)
        await writeFile(path.join(SHOTS, "firefox-popup-follow-all-done.png"), await driver.takeScreenshot(), "base64")
        await driver.close()
        await driver.switchTo().window(reader)
        console.log("PASS one click in the popup granted all-sites access and said Done")

        await driver.wait(until.elementLocated(By.css(`${PANEL}[data-amr-mode="followed"]`)), 20_000)
        console.log("PASS the page already open was followed with no reload")
        const state = await inExtensionTab(driver, APP_URL, () => extensionState(driver))
        assert.deepEqual(state, { autoFollow: true, sources: [HOST], intent: null, allSites: true })
        console.log("PASS following is on and the intent is spent")
    }
)

await withFirefox({ systemAccess: true, failureShot: "firefox-follow-all-closed-failure.png" }, async driver => {
    await readerWithoutAccess(driver)
    // What the popup stores from the click before its prompt opens; the popup is gone by the time the user answers.
    await inExtensionTab(driver, APP_URL, () =>
        driver.executeAsyncScript(
            `const [url, done] = arguments
            browser.tabs
                .query({ url })
                .then(([tab]) => browser.storage.local.set({ followAllIntent: { tabId: tab.id, at: Date.now() } }))
                .then(() => done(), e => done(String(e)))`,
            CHAPTER_URL
        )
    )
    await grantOrigin(driver, "https://*")
    await driver.wait(until.elementLocated(By.css(`${PANEL}[data-amr-mode="followed"]`)), 20_000)
    console.log("PASS a grant that arrives after the popup closed still follows the page already open")
    const state = await inExtensionTab(driver, APP_URL, () => extensionState(driver))
    assert.deepEqual(state, { autoFollow: true, sources: [HOST], intent: null, allSites: true })
    console.log("PASS following is on and the intent is spent")
})
