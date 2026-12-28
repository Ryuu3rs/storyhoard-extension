import assert from "node:assert/strict"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { By, until } from "selenium-webdriver"
import firefox from "selenium-webdriver/firefox.js"
import { firefoxExtension } from "../../src/paths.js"
import { driverExtensionDb } from "./extension-db.js"
import { extensionId, extensionUuid, withFirefox } from "./firefox-session.js"

// The Firefox half of background-down, link-messages and permission-answers. Firefox lets a test reach its own
// windows, so here the real toolbar popup is opened over the reader page, and Deny and Allow are pressed in
// Firefox's real permission window. Every request is answered inside the browser; nothing leaves this machine.

// Pictures are taken only when this names a folder.
const SHOTS = process.env.JOURNEY_SHOTS
if (SHOTS) mkdirSync(SHOTS, { recursive: true })
const HOST = "answers-demo.net"
const ORIGIN = `https://${HOST}`
const SERIES = `${ORIGIN}/manga/demo-title`
const APP_URL = `moz-extension://${extensionUuid}/app.html`
const FOLLOWED = '#__amr-chapter-prompt__[data-amr-mode="followed"]'
const DOWN =
    "StoryHoard did not start properly. Your library is safe - do not remove the extension. Close and reopen the browser. If this keeps happening, report it."
const PAGE = `<!doctype html><title>Demo Title</title><h1>Demo Title</h1><a href="/manga/demo-title">Demo Title</a>
<div id="reader">${'<img src="/img/1.png" width="800" height="1200">'.repeat(3)}</div>`
const TOKEN = "demo-link-token-0123456789"

// Runs in the browser's own window, with the extension and the toolbar popup at hand.
async function inBrowser(driver, body, ...args) {
    await driver.setContext(firefox.Context.CHROME)
    try {
        const { value, error } = await driver.executeAsyncScript(
            `const done = arguments[arguments.length - 1]
            const args = [...arguments].slice(0, -1)
            const until = async (what, look) => {
                for (const end = Date.now() + 15000; Date.now() < end; ) {
                    const found = await look()
                    if (found) return found
                    await new Promise(resolve => setTimeout(resolve, 50))
                }
                throw new Error("Never came: " + what)
            }
            const { extension } = WebExtensionPolicy.getByID("${extensionId}")
            const popupBrowser = () =>
                [...document.querySelectorAll(".webextension-popup-browser")].find(b => b.messageManager)
            // A script sent before the popup's own page is there is dropped, so a look at it ends after a second.
            const inPopup = code =>
                new Promise(resolve => {
                    setTimeout(resolve, 1000, null)
                    const { messageManager } = popupBrowser()
                    const name = "test:" + Math.random()
                    messageManager.addMessageListener(name, function heard({ data }) {
                        messageManager.removeMessageListener(name, heard)
                        resolve(data)
                    })
                    const script = "sendAsyncMessage(" + JSON.stringify(name) + ", (() => {" + code + "})())"
                    messageManager.loadFrameScript("data:application/javascript," + encodeURIComponent(script), false)
                })
            ;(async () => { ${body} })().then(value => done({ value }), error => done({ error: String(error) }))`,
            ...args
        )
        if (error) throw new Error(error)
        return value
    } finally {
        await driver.setContext(firefox.Context.CONTENT)
    }
}

const answerRequests = driver =>
    inBrowser(
        driver,
        `const [host, page] = args
        Services.obs.addObserver(
            {
                observe(subject) {
                    const channel = subject.QueryInterface(Ci.nsIHttpChannel)
                    const site = channel.URI.host === host && !channel.URI.filePath.startsWith("/img/")
                    let account = false
                    try {
                        account = channel.getRequestHeader("authorization") !== ""
                    } catch {}
                    const response = Cc["@mozilla.org/network/replaced-http-response;1"].createInstance(
                        Ci.nsIReplacedHttpResponse
                    )
                    response.responseStatus = site ? 200 : account ? 401 : 404
                    response.responseStatusText = site ? "OK" : "No"
                    response.responseBody = site ? page : "{}"
                    response.setResponseHeader("content-type", site ? "text/html" : "application/json", false)
                    channel.QueryInterface(Ci.nsIHttpChannelInternal).setResponseOverride(response)
                }
            },
            "http-on-modify-request"
        )`,
        HOST,
        PAGE
    )

// Presses "Allow" or "Deny" in Firefox's permission window. It ignores a press in its first half second.
const pressInPrompt = (driver, label) =>
    inBrowser(
        driver,
        `const prompt = await until("the permission window", () => {
            const shown = document.getElementById("addon-webext-permissions-notification")
            return PopupNotifications.panel.state === "open" && shown
        })
        await new Promise(resolve => setTimeout(resolve, Services.prefs.getIntPref("security.notification_enable_delay") + 50))
        const button = [prompt.button, prompt.secondaryButton].find(b => b.label === args[0])
        button.click()
        await until("the permission window to close", () => PopupNotifications.panel.state === "closed")`,
        label
    )

const popupText = driver => inBrowser(driver, `return inPopup("return content.document.body.innerText")`)

async function openToolbarPopup(driver, awaited) {
    await inBrowser(
        driver,
        `const { ExtensionParent } = ChromeUtils.importESModule("resource://gre/modules/ExtensionParent.sys.mjs")
        await ExtensionParent.apiManager.global.browserActionFor(extension).openPopup(window, true)
        await until("the toolbar popup with " + args[0], async () =>
            popupBrowser() && (await inPopup("return content.document.body?.innerText ?? ''"))?.includes(args[0]))`,
        awaited
    )
}

const clickInPopup = (driver, label) =>
    inBrowser(
        driver,
        `const click =
            "const button = [...content.document.querySelectorAll('button')].find(b => b.textContent.trim() === " +
            JSON.stringify(args[0]) + ");" +
            "const gesture = content.windowUtils.setHandlingUserInput(true);" +
            "try { button.click() } finally { gesture.destruct() } return true"
        if (!(await inPopup(click))) throw new Error("Not pressed in the popup: " + args[0])`,
        label
    )

const popupClosed = driver => inBrowser(driver, `await until("the popup to close", () => !popupBrowser())`)

async function shootPopup(driver, name) {
    if (!SHOTS) return
    const image = await inBrowser(
        driver,
        `const bitmap = await popupBrowser().browsingContext.currentWindowGlobal.drawSnapshot(null, 1, "white")
        const canvas = document.createElementNS("http://www.w3.org/1999/xhtml", "canvas")
        canvas.width = bitmap.width
        canvas.height = bitmap.height
        canvas.getContext("2d").drawImage(bitmap, 0, 0)
        return canvas.toDataURL("image/png").split(",")[1]`
    )
    writeFileSync(path.join(SHOTS, `firefox-${name}-popup.png`), image, "base64")
}

// Firefox keeps its window at least 450 px wide, so for the narrow picture only the page inside it is made 360 px.
const pageWidth = (driver, width) =>
    inBrowser(
        driver,
        `gBrowser.selectedBrowser.style.maxWidth = args[0]
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`,
        width
    )

async function shoot(driver, name, message) {
    if (!SHOTS) return
    for (const width of [1280, 360]) {
        await pageWidth(driver, width === 360 ? "360px" : "")
        await driver.wait(async () => (await driver.executeScript("return innerWidth")) <= width, 5_000)
        if (message) await driver.executeScript("arguments[0].scrollIntoView({ block: 'center' })", message)
        // A switch that has gone back is still sliding for a moment.
        await driver.wait(
            () => driver.executeScript("return !document.getAnimations().some(a => a instanceof CSSTransition)"),
            5_000
        )
        writeFileSync(path.join(SHOTS, `firefox-${name}-${width}.png`), await driver.takeScreenshot(), "base64")
    }
    await pageWidth(driver, "")
}

const byText = (tag, text) => By.xpath(`//${tag}[normalize-space()=${JSON.stringify(text)}]`)
const find = (driver, locator) => driver.wait(until.elementLocated(locator), 15_000)
const visible = async (driver, locator) => driver.wait(until.elementIsVisible(await find(driver, locator)), 15_000)
const goTo = async (driver, section) =>
    (await find(driver, By.xpath(`//nav[@aria-label="Main navigation"]//button[.//span[.="${section}"]]`))).click()

async function send(driver, message) {
    const reply = await driver.executeAsyncScript(
        `const [message, done] = arguments
        browser.runtime.sendMessage(message).then(done, error => done({ ok: false, error: String(error) }))`,
        message
    )
    assert.equal(reply.ok, true, JSON.stringify(reply))
    return reply.data
}

const holds = (driver, origin) =>
    driver.executeAsyncScript(
        "const [o, done] = arguments; browser.permissions.contains({ origins: [o] }).then(done)",
        origin
    )

const readUpTo = async driver => (await send(driver, { type: "library:list" }))[0]?.lastReadChapterNumber

async function inApp(driver, run) {
    const reader = await driver.getWindowHandle()
    await driver.switchTo().newWindow("tab")
    await driver.get(APP_URL)
    try {
        return await run()
    } finally {
        await driver.close()
        await driver.switchTo().window(reader)
    }
}

async function addingASite(driver) {
    await driver.get(`${SERIES}/chapter-4/1`)
    const ask = async () => {
        await openToolbarPopup(driver, "Add this site")
        await clickInPopup(driver, "Add this site")
        await clickInPopup(driver, "Add site")
        await popupClosed(driver)
    }
    await ask()
    await pressInPrompt(driver, "Deny")
    await openToolbarPopup(driver, "Permission is needed to read this site.")
    assert.ok((await popupText(driver)).includes("Add this site"))
    await shootPopup(driver, "add-site-after-deny")
    await inBrowser(driver, "popupBrowser().closest('panel').hidePopup()")
    await popupClosed(driver)
    assert.equal((await driver.findElements(By.css(FOLLOWED))).length, 0)
    await inApp(driver, async () => {
        assert.equal(await holds(driver, `${ORIGIN}/*`), false)
        assert.deepEqual(await send(driver, { type: "library:list" }), [])
    })
    console.log("PASS Deny in Firefox's own window adds nothing; the toolbar popup says so and offers the site again")

    await ask()
    await pressInPrompt(driver, "Allow")
    await find(driver, By.css(FOLLOWED))
    await openToolbarPopup(driver, "Demo Title")
    await shootPopup(driver, "add-site-after-allow")
    await inBrowser(driver, "popupBrowser().closest('panel').hidePopup()")
    await driver.get(`${SERIES}/chapter-5/1`)
    await inApp(driver, () => driver.wait(async () => (await readUpTo(driver)) === 5, 15_000))
    console.log("PASS Allow adds the site from an address ending in its first page, and the next chapter is recorded")
}

async function linkMessages(driver) {
    await driver.get(APP_URL)
    await goTo(driver, "Settings")
    const token = await visible(driver, By.css("#settings-account input"))
    const link = async (typed, sentence) => {
        await token.clear()
        await token.sendKeys(typed)
        await driver.findElement(By.xpath('//*[@id="settings-account"]//button[normalize-space()="Link"]')).click()
        if (typed === TOKEN) await pressInPrompt(driver, "Allow")
        const message = await visible(
            driver,
            By.xpath(`//*[@id="settings-account"]//p[normalize-space()=${JSON.stringify(sentence)}]`)
        )
        assert.equal(await token.getAttribute("value"), typed)
        return message
    }
    const short = "That doesn't look like a full link token. Copy it again from weeb.ltd/account."
    await shoot(driver, "link-token-cut-short", await link("abc123", short))
    await shoot(driver, "link-token-refused", await link(TOKEN, "This link token is no longer valid."))
    console.log("PASS a cut-short and a refused link token are each named, and the token stays in the field")

    await goTo(driver, "Library")
    await (await visible(driver, By.css("button[aria-label='Library tools']"))).click()
    await (await visible(driver, byText("button", "Add title by URL"))).click()
    const field = await visible(driver, By.css("input[aria-label='Series or chapter URL']"))
    for (const [name, address, sentence] of [
        [
            "unknown-site",
            "https://unknown-demo.org/manga/other/chapter-1",
            "StoryHoard does not know this site yet. Open the chapter in this browser, then use the StoryHoard button in the toolbar to add the site."
        ],
        ["series-page", SERIES, "Already in your library as “Demo Title”. Nothing was changed."],
        [
            "not-a-chapter",
            `${ORIGIN}/about/us`,
            "StoryHoard doesn't recognise this link as a series page or a chapter on this site. Open a chapter in this browser, then use the StoryHoard button in the toolbar to add it."
        ],
        ["already", `${SERIES}/chapter-6/1`, "Already in your library. This chapter is marked read."]
    ]) {
        await field.clear()
        await field.sendKeys(address)
        await driver.findElement(byText("button", "Add")).click()
        await shoot(driver, `add-by-link-${name}`, await visible(driver, byText("p", sentence)))
    }
    console.log("PASS Add title by URL says what is wrong with a link, and takes a good one after it")
}

async function detectOnAllSites(driver) {
    await driver.get(APP_URL)
    await goTo(driver, "Settings")
    const toggle = await find(driver, By.css("input[aria-label='Detect on all sites']"))
    const flip = async () =>
        (await driver.executeScript("return arguments[0].closest('label') ?? arguments[0]", toggle)).click()
    const settled = on =>
        driver.wait(async () => (await toggle.isEnabled()) && (await toggle.isSelected()) === on, 15_000)
    await settled(false)
    await flip()
    await pressInPrompt(driver, "Deny")
    await settled(false)
    await visible(driver, By.xpath(`//p[normalize-space()="Access wasn't given, so nothing changed."]`))
    await shoot(driver, "all-sites-denied", toggle)
    await flip()
    await pressInPrompt(driver, "Allow")
    await settled(true)
    await flip()
    await settled(false)
    assert.equal(await holds(driver, "https://*/*"), false)
    assert.equal(await holds(driver, `${ORIGIN}/*`), true)
    console.log(
        "PASS Detect on all sites says so and stays off after Deny, and turning it off keeps a site allowed by itself"
    )
}

// Access taken away in about:addons goes through the same store.
async function accessTakenAway(driver) {
    const needsAccess = "1 site in your library needs access to show the reading panel and check for new chapters."
    const tag = byText("span", "Needs access")
    await driver.get(APP_URL)
    await goTo(driver, "Sources")
    await visible(driver, byText("span", "Added"))
    assert.equal((await driver.findElements(tag)).length, 0)
    await inBrowser(
        driver,
        `const { ExtensionPermissions } = ChromeUtils.importESModule("resource://gre/modules/ExtensionPermissions.sys.mjs")
        await ExtensionPermissions.remove(extension.id, { permissions: [], origins: args[0] }, extension)`,
        [`${ORIGIN}/*`, `https://www.${HOST}/*`]
    )
    await visible(driver, tag)
    await shoot(driver, "access-taken-away")

    await driver.get(`${SERIES}/chapter-6/1`)
    await openToolbarPopup(driver, "Turn this site on")
    assert.ok(!(await popupText(driver)).includes("Add to library"))
    await shootPopup(driver, "access-taken-away")
    await inBrowser(driver, "popupBrowser().closest('panel').hidePopup()")
    await popupClosed(driver)

    await driver.get(APP_URL)
    await goTo(driver, "Library")
    const banner = byText("*", needsAccess)
    await visible(driver, banner)
    await driver.findElement(byText("button", "Allow access")).click()
    await pressInPrompt(driver, "Allow")
    await driver.wait(async () => (await driver.findElements(banner)).length === 0, 15_000)
    await goTo(driver, "Sources")
    await driver.wait(async () => (await driver.findElements(tag)).length === 0, 15_000)
    assert.equal(await holds(driver, `${ORIGIN}/*`), true)
    console.log(
        "PASS a site whose access was taken away says so on Sources, Library and in the popup; one click repairs it"
    )
}

const row = {
    id: "shelf-demo.example:manga:1",
    title: "Lanternfall",
    normalizedTitle: "lanternfall",
    authors: [],
    status: "ongoing",
    sourceId: "shelf-demo.example",
    sourceUrl: "https://shelf-demo.example/manga/1",
    addedAt: 1,
    updatedAt: 1
}

async function backgroundDown(driver) {
    await driver.get(APP_URL)
    await driverExtensionDb(driver, { put: { manga: [row] } })
    await goTo(driver, "Library")
    // Firefox takes a stop back when the page asks for something in that moment, as one that just opened does.
    await inBrowser(
        driver,
        `await until("a stopped background", async () => {
            await extension.terminateBackground({ disableResetIdleForTest: true })
            return extension.backgroundState === "stopped"
        })`
    )
    await driver.navigate().refresh()
    await goTo(driver, "Library")
    await visible(driver, By.xpath("//*[contains(text(), 'Lanternfall')]"))
    assert.equal((await driver.findElements(By.css("[data-background-down]"))).length, 0)
    console.log("PASS a stopped background starts again for the next page")

    const broken = mkdtempSync(path.join(tmpdir(), "amr-broken-firefox-"))
    try {
        cpSync(firefoxExtension, broken, { recursive: true, filter: () => true })
        const background = path.join(broken, "background.js")
        writeFileSync(background, `throw new Error("broken background")\n${readFileSync(background, "utf8")}`)
        // Its pages close with the extension that is replaced.
        await driver.get("about:blank")
        await driver.installAddon(broken, true)
        await driver.get(APP_URL)
        const notice = await visible(driver, By.css("[data-background-down]"))
        assert.equal(await notice.findElement(By.css("p")).getText(), DOWN)
        assert.ok(!(await driver.findElement(By.css("body")).getText()).includes("library is empty"))
        await shoot(driver, "background-did-not-start")
        await driver.get("about:blank")
        await openToolbarPopup(driver, DOWN)
        assert.ok(!(await popupText(driver)).includes("library is empty"))
        await shootPopup(driver, "background-did-not-start")
        await inBrowser(driver, "popupBrowser().closest('panel').hidePopup()")
        console.log("PASS a background that fails to start is named in the app and in the toolbar popup")

        await driver.installAddon(firefoxExtension, true)
        await driver.get(APP_URL)
        await goTo(driver, "Library")
        await visible(driver, By.xpath("//*[contains(text(), 'Lanternfall')]"))
        assert.equal((await driver.findElements(By.css("[data-background-down]"))).length, 0)
        console.log("PASS a working background brings the same library back")
    } finally {
        rmSync(broken, { recursive: true, force: true })
    }
}

await withFirefox({ systemAccess: true, failureShot: "firefox-messages-failure.png" }, async driver => {
    await driver.manage().window().setRect({ width: 1280, height: 900 })
    await answerRequests(driver)
    await addingASite(driver)
    await linkMessages(driver)
    await detectOnAllSites(driver)
    await accessTakenAway(driver)
    await backgroundDown(driver)
})
