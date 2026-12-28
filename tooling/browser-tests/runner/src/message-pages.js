import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { expect } from "@playwright/test"
import { chromium } from "./chromium.js"
import { copyChromiumBuild } from "./copy-build.js"
import { extensionDb } from "./extension-db.js"

// What the tests of the extension's messages share: a build and a browser profile on disk that outlive one
// browser run, so a test can break them, close the browser and open it again as a reader would.

const SHOTS = process.env.JOURNEY_SHOTS

// The id the manifest's key gives the build in every profile.
export const EXTENSION_ID = "bbhdbmpjedbbgkokfdfffcadbgafjgai"
export const pageUrl = name => `chrome-extension://${EXTENSION_ID}/${name}.html`

export const POPUP_SIZE = { width: 400, height: 600 }
const DESKTOP = { width: 1280, height: 900 }

// Only when JOURNEY_SHOTS names a folder: one picture at the page's own width and one at 360 px, the width of a
// small phone, with `message` in view.
export async function shoot(page, name, message) {
    if (!SHOTS) return
    mkdirSync(SHOTS, { recursive: true })
    const size = page.viewportSize()
    for (const next of [size, { width: 360, height: 740 }]) {
        await page.setViewportSize(next)
        await message?.evaluate(element => element.scrollIntoView({ block: "center", behavior: "instant" }))
        await page.screenshot({ path: path.join(SHOTS, `chromium-${name}-${next.width}.png`), animations: "disabled" })
    }
    await page.setViewportSize(size)
}

export function makeInstall() {
    const directory = mkdtempSync(path.join(tmpdir(), "amr-messages-"))
    const extension = path.join(directory, "extension")
    const profile = path.join(directory, "profile")
    copyChromiumBuild(extension)
    return {
        extension,
        profile,
        editManifest(change) {
            const file = path.join(extension, "manifest.json")
            const manifest = JSON.parse(readFileSync(file, "utf8"))
            change(manifest)
            writeFileSync(file, JSON.stringify(manifest))
        },
        remove: () => rmSync(directory, { recursive: true, force: true })
    }
}

// Every request is answered by `answer`, or as not found. No name resolves, so nothing leaves this machine.
export async function openBrowser(install, answer = () => undefined) {
    const context = await chromium.launchPersistentContext(install.profile, {
        channel: "chromium",
        headless: true,
        viewport: DESKTOP,
        args: [
            `--disable-extensions-except=${install.extension}`,
            `--load-extension=${install.extension}`,
            "--host-resolver-rules=MAP * ~NOTFOUND"
        ]
    })
    await context.route(/^https?:\/\//, async route => {
        const reply = await answer(new URL(route.request().url()), route)
        if (reply === "handled") return
        await route.fulfill({ status: 404, body: "", ...reply }).catch(() => undefined)
    })
    return context
}

export async function openPage(context, name, size) {
    const page = await context.newPage()
    if (size) await page.setViewportSize(size)
    await page.goto(pageUrl(name), { waitUntil: "domcontentloaded" })
    return page
}

// How long a page waits for the background's first answer. A test ends that wait instead of sitting it out:
// noteLongWaits goes on the page before it loads, endLongWaits runs what the page set to happen at its end.
const FIRST_ANSWER_MS = 15_000
export const noteLongWaits = context =>
    context.addInitScript(length => {
        const later = globalThis.setTimeout
        const waits = (globalThis.__longWaits = [])
        globalThis.setTimeout = (run, ms, ...rest) => {
            if (ms === length) waits.push(run)
            return later(run, ms, ...rest)
        }
    }, FIRST_ANSWER_MS)
export const endLongWaits = page => page.evaluate(() => globalThis.__longWaits.splice(0).forEach(run => run()))

export const send = (page, message) => page.evaluate(m => chrome.runtime.sendMessage(m), message)

export const libraryOf = async page => (await send(page, { type: "library:list" })).data

export const putRows = (page, put) => page.evaluate(extensionDb, { put })

export const goTo = (app, section) =>
    app.getByRole("navigation", { name: "Main navigation" }).getByRole("button", { name: section, exact: true }).click()

// The popup acts on the active tab of its window, so it sits in a tab of its own and is loaded again while the
// reader page is the active tab, which is what the toolbar shows it over.
export async function openPopupOver(page) {
    const popup = await openPage(page.context(), "popup", POPUP_SIZE)
    await page.bringToFront()
    await popup.reload({ waitUntil: "domcontentloaded" })
    return popup
}

// That popup's tab is behind the reader page and paints seldom. An ordinary click waits seconds there for the
// button to hold still over two frames.
export async function pressInPopup(popup, name) {
    const button = popup.getByRole("button", { name, exact: true })
    await expect(button).toBeEnabled()
    await button.click({ force: true })
}

export async function stopBackground(page) {
    const session = await page.context().newCDPSession(page)
    await session.send("ServiceWorker.enable")
    await session.send("ServiceWorker.stopAllWorkers")
    await session.detach()
}

// Chromium's own permission window belongs to no page, so a test cannot press its buttons. The two answers:
// Allow: access given on the browser's extensions page is remembered, and a later request for it is granted for
// real without a window.
export async function browserWillAllow(context, origins) {
    const page = await context.newPage()
    await page.goto("chrome://extensions/")
    await page.evaluate(
        async ([id, hosts]) => {
            for (const host of hosts) await chrome.developerPrivate.addHostPermission(id, host)
        },
        [EXTENSION_ID, origins]
    )
    await page.close()
}

// Deny: the page is told what the browser says after Deny, for requests naming `origin`, until readerAnswers.
export const readerDenies = (page, origin) =>
    page.evaluate(denied => {
        const ask = (globalThis.__realRequest ??= chrome.permissions.request)
        chrome.permissions.request = request =>
            request.origins?.includes(denied) ? Promise.resolve(false) : ask.call(chrome.permissions, request)
    }, origin)

export const readerAnswers = page =>
    page.evaluate(() => {
        chrome.permissions.request = globalThis.__realRequest
    })

export const holdsAccess = (page, origin) => page.evaluate(o => chrome.permissions.contains({ origins: [o] }), origin)

export const BACKGROUND_DOWN =
    "StoryHoard did not start properly. Your library is safe - do not remove the extension. Close and reopen the browser. If this keeps happening, report it."
export const LIBRARY_UNREADABLE =
    "StoryHoard could not open your library. Your library is safe - do not remove the extension. Close and reopen the browser. If this keeps happening, report it."

export async function expectNoFalseEmptyLibrary(page) {
    await expect(page.getByText("Your library is empty")).toHaveCount(0)
}
