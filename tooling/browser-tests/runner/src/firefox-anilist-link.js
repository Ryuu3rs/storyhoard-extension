import assert from "node:assert/strict"
import { By, until } from "selenium-webdriver"
import firefox from "selenium-webdriver/firefox.js"
import { driverExtensionDb } from "./extension-db.js"
import { extensionId, extensionUuid, withFirefox } from "./firefox-session.js"
import { ID, OLD, RIGHT, TITLE, doubtfulLibrary, fakeAniList } from "./fixtures/anilist-link.js"

// The Firefox half of title-anilist-link.test.js. Every request is answered inside the browser; nothing leaves this
// machine.

const APP_URL = `moz-extension://${extensionUuid}/app.html`
const WAIT_MS = 20_000

async function inBrowser(driver, body, ...args) {
    await driver.setContext(firefox.Context.CHROME)
    try {
        return await driver.executeAsyncScript(
            `const done = arguments[arguments.length - 1]
            const args = [...arguments].slice(0, -1)
            ;(async () => { ${body} })().then(done, error => done({ error: String(error) }))`,
            ...args
        )
    } finally {
        await driver.setContext(firefox.Context.CONTENT)
    }
}

// AniList is `fakeAniList`, any other address is not found.
const answerRequests = driver =>
    inBrowser(
        driver,
        `const { NetUtil } = ChromeUtils.importESModule("resource://gre/modules/NetUtil.sys.mjs")
        const aniList = (${fakeAniList})(...args)
        window.aniListOfTheTest = aniList
        const answerOf = channel => {
            const stream = channel.QueryInterface(Ci.nsIUploadChannel).uploadStream
            if (!stream) return {}
            const text = NetUtil.readInputStreamToString(stream, stream.available(), { charset: "UTF-8" })
            return { data: aniList.answer(JSON.parse(text)) }
        }
        Services.obs.addObserver(
            {
                observe(subject) {
                    const channel = subject.QueryInterface(Ci.nsIHttpChannel)
                    const isAniList = channel.URI.host === "graphql.anilist.co"
                    const response = Cc["@mozilla.org/network/replaced-http-response;1"].createInstance(
                        Ci.nsIReplacedHttpResponse
                    )
                    response.responseStatus = isAniList ? 200 : 404
                    response.responseStatusText = isAniList ? "OK" : "No"
                    response.responseBody = JSON.stringify(isAniList ? answerOf(channel) : {})
                    for (const [name, value] of [
                        ["content-type", "application/json"],
                        ["access-control-allow-origin", "*"],
                        ["access-control-allow-headers", "authorization, content-type, accept"]
                    ])
                        response.setResponseHeader(name, value, false)
                    channel.QueryInterface(Ci.nsIHttpChannelInternal).setResponseOverride(response)
                }
            },
            "http-on-modify-request"
        )`,
        OLD,
        RIGHT
    )

const listThere = driver => inBrowser(driver, "return [...window.aniListOfTheTest.list]")

// The one that Firefox asks for when AniList is connected.
const allowSyncData = driver =>
    inBrowser(
        driver,
        `const { ExtensionPermissions } = ChromeUtils.importESModule("resource://gre/modules/ExtensionPermissions.sys.mjs")
        const { extension } = WebExtensionPolicy.getByID(args[0])
        const permissions = { permissions: [], origins: [], data_collection: ["browsingActivity"] }
        await ExtensionPermissions.add(args[0], permissions, extension)`,
        extensionId
    )

async function send(driver, message) {
    const reply = await driver.executeAsyncScript(
        `const [message, done] = arguments
        browser.runtime.sendMessage(message).then(done, error => done({ ok: false, error: String(error) }))`,
        message
    )
    assert.equal(reply.ok, true, JSON.stringify(reply))
}

const doubtOf = driver =>
    driver.executeAsyncScript(
        `const [id, done] = arguments
        browser.storage.local.get("linkDoubts").then(({ linkDoubts }) => done(linkDoubts?.titles[id] ?? null))`,
        ID
    )

const linked = async driver =>
    (await driverExtensionDb(driver, { read: ["manga"] })).manga.find(row => row.id === ID).anilistId

const find = async (driver, xpath) => {
    const element = await driver.wait(until.elementLocated(By.xpath(xpath)), WAIT_MS, xpath)
    return driver.wait(until.elementIsVisible(element), WAIT_MS, xpath)
}

await withFirefox({ systemAccess: true, failureShot: "firefox-anilist-link-failure.png" }, async driver => {
    assert.equal((await answerRequests(driver))?.error, undefined)
    assert.equal((await allowSyncData(driver))?.error, undefined)
    await driver.get(APP_URL)
    await send(driver, { type: "data:import", envelope: doubtfulLibrary() })
    await send(driver, { type: "anilist:config", config: { token: "made-up" } })
    await send(driver, { type: "library:covers:backfill", automatic: true })
    await driver.wait(async () => (await doubtOf(driver)) !== null, WAIT_MS, "the link was not doubted")
    const { from, to } = await doubtOf(driver)
    assert.deepEqual([from, to], [OLD, RIGHT])

    await driver.navigate().refresh()
    await (await find(driver, "//nav[@aria-label='Main navigation']//button[contains(., 'Library')]")).click()
    const card = `//article[contains(., '${TITLE}')]`
    await driver
        .actions()
        .move({ origin: await find(driver, card) })
        .perform()
    await (await find(driver, `${card}//button[@aria-label='Options']`)).click()
    const section = await find(driver, "//*[@id='detail-anilist']")
    const says = text =>
        driver.wait(
            async () => (await section.getText()).replace(/\s+/g, " ").includes(text),
            WAIT_MS,
            `the section does not say: ${text}`
        )
    const press = async name =>
        (await find(driver, `//*[@id='detail-anilist']//button[normalize-space()='${name}']`)).click()
    const hasFocus = () => driver.executeScript("return document.activeElement === arguments[0]", section)
    await says(`This title is linked to ${OLD.title} on AniList.`)
    console.log("PASS the title's page asks about a doubtful AniList link")

    await press("Change")
    await says(`Now linked to ${TITLE}.`)
    await driver.wait(hasFocus, WAIT_MS, "the section has no focus")
    assert.equal(await linked(driver), RIGHT.id)
    const [[oldId, old], [newId, entry]] = await listThere(driver)
    assert.deepEqual([oldId, old.progress, old.status, old.updatedAt], [OLD.id, 9, "CURRENT", 1])
    assert.deepEqual([newId, entry.progress, entry.status], [RIGHT.id, 9, "CURRENT"])
    console.log("PASS Change links the other series and leaves the first one's entry as it was")

    await press("Undo")
    await says(
        `Linked to ${OLD.title} again. If ${TITLE} is still on your AniList list, where Change put it, you can remove it there`
    )
    await says("Which one is it?")
    assert.equal(await linked(driver), OLD.id)
    assert.equal((await listThere(driver)).length, 2)
    console.log("PASS Undo takes that back and says what stays on the list")
})
