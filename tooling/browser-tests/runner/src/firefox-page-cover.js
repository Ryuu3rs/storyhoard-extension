import assert from "node:assert/strict"
import { By, until } from "selenium-webdriver"
import { driverExtensionDb } from "./extension-db.js"
import { extensionUuid, grantOrigin, withFirefox } from "./firefox-session.js"
import { ORIGIN } from "./fixtures/gated-site.js"
import {
    BANNERS,
    CHAPTERS,
    COVER_URL,
    NAMED,
    PAGE_LOOK_MS,
    SCRIPTED,
    SCRIPTED_SHARE,
    SIDE_STORY,
    SIDE_STORY_SHARE,
    WIDE_SHARE,
    chapterUrl,
    firstPageOf,
    loadsOf,
    refusedFor,
    seriesUrl,
    startWalledSite,
    titleId,
    walledLibrary
} from "./fixtures/walled-covers.js"

// The Firefox half of page-cover.test.js: the site refuses the background, and the page in the reader's tab gives its
// title the cover. The browser reaches that one host through a proxy that refuses every other.

const APP_URL = `moz-extension://${extensionUuid}/app.html`
const WAIT_MS = 20_000

const send = (driver, message) =>
    driver.executeAsyncScript(
        `const [m, done] = arguments
        browser.runtime.sendMessage(m).then(done, error => done({ ok: false, error: String(error) }))`,
        message
    )

async function coverOf(driver, series) {
    const { manga } = await driverExtensionDb(driver, { read: ["manga"] })
    return manga.find(row => row.id === titleId(series)).coverUrl ?? null
}

const sharedPictures = driver =>
    driver.executeAsyncScript(
        `const done = arguments[0]
        browser.storage.local.get("coverLookups").then(({ coverLookups }) =>
            done(Object.values(coverLookups?.answers ?? {}).flatMap(({ share }) => share ?? [])))`
    )

const site = await startWalledSite()
try {
    await withFirefox(
        {
            systemAccess: true,
            insecureCerts: true,
            preferences: {
                "network.proxy.type": 1,
                "network.proxy.ssl": "127.0.0.1",
                "network.proxy.ssl_port": site.proxyPort
            },
            failureShot: "firefox-page-cover-failure.png"
        },
        async driver => {
            await grantOrigin(driver, ORIGIN)
            await driver.get(APP_URL)
            const app = await driver.getWindowHandle()
            const imported = await send(driver, { type: "data:import", envelope: walledLibrary() })
            assert.equal(imported.ok, true, JSON.stringify(imported))
            for (const series of [NAMED, BANNERS, CHAPTERS, SIDE_STORY, SCRIPTED]) {
                await send(driver, { type: "library:covers:backfill", mangaId: titleId(series) })
                assert.ok(refusedFor(site, series).length > 0, "the background never asked the site")
                assert.equal(await coverOf(driver, series), null)
            }
            console.log("PASS a site that refuses the background leaves its titles without a cover")

            await driver.switchTo().newWindow("tab")
            const tab = await driver.getWindowHandle()
            const open = async url => {
                await driver.switchTo().window(tab)
                await driver.get(url)
                await driver.switchTo().window(app)
            }

            await open(seriesUrl(NAMED))
            await driver.wait(async () => (await coverOf(driver, NAMED)) === COVER_URL, WAIT_MS, "no cover was taken")
            await driver.navigate().refresh()
            const library = By.xpath("//nav[@aria-label='Main navigation']//button[contains(., 'Library')]")
            await (await driver.wait(until.elementLocated(library), WAIT_MS)).click()
            const image = await driver.wait(until.elementLocated(By.css(`img[src="${COVER_URL}"]`)), WAIT_MS)
            await driver.wait(until.elementIsVisible(image), WAIT_MS)
            await driver.wait(async () => (await image.getProperty("naturalWidth")) === 400, WAIT_MS)
            console.log("PASS a title gets the cover its series page shows, and the library shows it")

            await open(seriesUrl(BANNERS))
            await driver.wait(
                () => loadsOf(site, WIDE_SHARE).length > 0,
                WAIT_MS,
                "the shared picture was not looked at"
            )
            await driver.sleep(1000)
            assert.equal(await coverOf(driver, BANNERS), null)
            console.log("PASS a logo and wide pictures with the series' name are not taken")

            for (const chapter of [1, 2]) {
                await open(chapterUrl(CHAPTERS, chapter))
                const share = JSON.stringify([ORIGIN + firstPageOf(chapter), chapter])
                await driver.wait(
                    async () => (await sharedPictures(driver)).some(s => JSON.stringify([s.url, s.chapter]) === share),
                    WAIT_MS,
                    "the chapter's shared picture was not noted"
                )
                await driver.sleep(1000)
                assert.equal(await coverOf(driver, CHAPTERS), null)
                assert.deepEqual(loadsOf(site, firstPageOf(chapter)), [])
            }
            console.log("PASS a chapter's first page is not taken for the cover its page shares")

            const getsShare = (series, share) =>
                driver.wait(
                    async () => (await coverOf(driver, series)) === ORIGIN + share,
                    WAIT_MS,
                    "no share was taken"
                )
            await open(seriesUrl(SIDE_STORY))
            await getsShare(SIDE_STORY, SIDE_STORY_SHARE)
            await driver.switchTo().window(tab)
            await driver.executeScript(
                `history.pushState({}, "", arguments[0])
                document.title = arguments[1]`,
                seriesUrl(SCRIPTED),
                SCRIPTED.title
            )
            await driver.switchTo().window(app)
            await driver.sleep(PAGE_LOOK_MS)
            assert.equal(await coverOf(driver, SCRIPTED), null)
            await open(seriesUrl(SCRIPTED))
            await getsShare(SCRIPTED, SCRIPTED_SHARE)
            assert.equal(await coverOf(driver, SIDE_STORY), ORIGIN + SIDE_STORY_SHARE)
            console.log("PASS a page opened by the site's own script does not get the picture of the page before it")
        }
    )
} finally {
    await site.close()
}
