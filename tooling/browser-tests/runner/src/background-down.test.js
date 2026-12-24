import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { expect, test } from "@playwright/test"
import {
    BACKGROUND_DOWN,
    EXTENSION_ID,
    LIBRARY_UNREADABLE,
    POPUP_SIZE,
    endLongWaits,
    expectNoFalseEmptyLibrary,
    goTo,
    makeInstall,
    noteLongWaits,
    openBrowser,
    openPage,
    putRows,
    send,
    shoot,
    stopBackground
} from "./message-pages.js"

// What a reader sees when the background is broken, brought about for real: a background file that throws at its
// first line, a library database the browser cannot open, a worker killed while it answers, and a startup step
// that throws. The library was there all along, so no page may call it empty, and it must come back.

const TITLES = ["Lanternfall", "Harbor of Glass", "Quiet Orchard"]
const LIBRARY = TITLES.map((title, i) => ({
    id: `shelf-demo.example:manga:${i}`,
    title,
    normalizedTitle: title.toLowerCase(),
    authors: [],
    status: "ongoing",
    sourceId: "shelf-demo.example",
    sourceUrl: `https://shelf-demo.example/manga/${i}`,
    addedAt: 1,
    updatedAt: i + 1
}))
const NOTICE = "[data-background-down]"
const CUT_OFF =
    "StoryHoard was interrupted before it could answer, so this may or may not have gone through. Check before you try again."

const databaseOf = install =>
    path.join(install.profile, "Default", "IndexedDB", `chrome-extension_${EXTENSION_ID}_0.indexeddb.leveldb`)

// Every browser start costs a second or two, so the tests go one after the other over one install. Each leaves
// the build and the library whole for the next.
test.describe.configure({ mode: "serial" })

let install
let context

async function open(answer) {
    await context?.close()
    context = await openBrowser(install, answer)
}

test.beforeAll(async () => {
    install = makeInstall()
    await open()
    const app = await openPage(context, "app")
    await send(app, { type: "library:list" })
    await putRows(app, { manga: LIBRARY })
})

test.afterAll(async () => {
    await context?.close()
    install?.remove()
})

async function expectWholeLibrary(app, popup) {
    await goTo(app, "Library")
    for (const title of TITLES) {
        await expect(app.getByText(title).first()).toBeVisible()
        await expect(popup.getByText(title)).toBeVisible()
    }
    for (const page of [app, popup]) await expect(page.locator(NOTICE)).toHaveCount(0)
}

test("a background that fails to start is named on every page, and a working one brings the titles back", async () => {
    await context.close()
    const background = path.join(install.extension, "background.js")
    const working = readFileSync(background)
    // The browser keeps a worker's script from the last run, so it is made to read the file again.
    const swapBackground = script => {
        writeFileSync(background, script)
        rmSync(path.join(install.profile, "Default", "Service Worker"), { recursive: true, force: true })
    }

    swapBackground(`throw new Error("broken background")\n${working}`)
    await open()
    await noteLongWaits(context)
    let app = await openPage(context, "app")
    let popup = await openPage(context, "popup", POPUP_SIZE)
    // The browser either says at once that nobody answers, or leaves the message unanswered; then the page
    // gives up on the background after 15 s of its own. The test ends that wait early.
    const expectNotice = page =>
        expect(async () => {
            await expectNoFalseEmptyLibrary(page)
            await endLongWaits(page)
            await expect(page.locator(`${NOTICE} p`)).toHaveText(BACKGROUND_DOWN, { timeout: 250 })
        }).toPass({ timeout: 15_000 })
    for (const [page, name] of [
        [app, "app"],
        [popup, "popup"]
    ]) {
        await expectNotice(page)
        await expectNoFalseEmptyLibrary(page)
        await shoot(page, `background-did-not-start-${name}`)
        await page.getByRole("button", { name: "Try again" }).click()
        await page.waitForLoadState("domcontentloaded")
        await expectNotice(page)
    }
    await context.close()

    swapBackground(working)
    await open()
    app = await openPage(context, "app")
    // With its record of the worker gone, the browser registers it anew. A message sent before that is done is
    // refused, or lost without any answer, so each one gets a second and then the next is sent.
    await expect(async () => {
        const answer = send(app, { type: "health:ping" }).catch(() => undefined)
        const late = new Promise(resolve => setTimeout(resolve, 1_000))
        expect(await Promise.race([answer, late])).toBeTruthy()
    }).toPass({ timeout: 15_000 })
    await app.reload({ waitUntil: "domcontentloaded" })
    popup = await openPage(context, "popup", POPUP_SIZE)
    await expectWholeLibrary(app, popup)
})

test.describe("pages opened before the background is there", () => {
    let app
    let popup
    let worker
    let working
    const background = () => path.join(install.extension, "background.js")
    const swapBackground = script => {
        writeFileSync(background(), script)
        rmSync(path.join(install.profile, "Default", "Service Worker"), { recursive: true, force: true })
    }

    // A worker that keeps its listeners back until __arrive stands for one that is still being registered. Until
    // then the browser refuses each message, or, with `losing`, the message is taken and never answered.
    async function openBeforeBackground(losing) {
        await context.close()
        working = readFileSync(background())
        swapBackground(`const on = chrome.runtime.onMessage
const add = on.addListener.bind(on)
const late = []
globalThis.__lost = []
const lose = message => {
    globalThis.__lost.push(message.type)
    return true
}
if (${losing}) add(lose)
on.addListener = listener => late.push(listener)
globalThis.__arrive = () => {
    on.removeListener(lose)
    late.splice(0).forEach(listener => add(listener))
}
${working}`)
        await open()
        worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"))
        await expect.poll(() => worker.evaluate(() => typeof globalThis.__arrive)).toBe("function")
        app = await openPage(context, "app")
        popup = await openPage(context, "popup", POPUP_SIZE)
        for (const page of [app, popup]) await page.evaluate(() => (globalThis.__sameDocument = true))
    }

    async function expectTitlesOnceItArrives() {
        await worker.evaluate(() => globalThis.__arrive())
        for (const page of [app, popup]) await expect(page.locator(NOTICE)).toHaveCount(0, { timeout: 20_000 })
        await expectWholeLibrary(app, popup)
        for (const page of [app, popup]) expect(await page.evaluate(() => globalThis.__sameDocument)).toBe(true)
    }

    test.afterEach(async () => {
        await context.close()
        swapBackground(working)
        await open()
        await expect.poll(() => context.serviceWorkers().length).toBeGreaterThan(0)
    })

    test("show the titles by themselves after messages that were refused", async () => {
        await openBeforeBackground(false)
        for (const page of [app, popup]) {
            await expect(page.locator(`${NOTICE} p`)).toHaveText(BACKGROUND_DOWN)
            await expectNoFalseEmptyLibrary(page)
        }
        await expectTitlesOnceItArrives()
    })

    test("show the titles by themselves, without a notice, after messages that were lost", async () => {
        await openBeforeBackground(true)
        const lost = () => worker.evaluate(() => globalThis.__lost)
        await expect.poll(lost).toEqual(expect.arrayContaining(["library:list", "library:overview", "settings:get"]))
        for (const page of [app, popup]) {
            await page.evaluate(selector => {
                new MutationObserver(() => {
                    if (document.querySelector(selector)) globalThis.__noticed = true
                }).observe(document.body, { childList: true, subtree: true })
            }, NOTICE)
            await expect(page.locator(NOTICE)).toHaveCount(0)
            await expectNoFalseEmptyLibrary(page)
        }
        await expectTitlesOnceItArrives()
        for (const page of [app, popup]) expect(await page.evaluate(() => globalThis.__noticed)).toBeUndefined()
    })
})

test("a startup step that throws costs only itself: the pages still answer", async () => {
    await context.close()
    // Without the permission there is no notifications API, so the step that listens to it throws.
    const setPermissions = change =>
        install.editManifest(manifest => (manifest.permissions = change(manifest.permissions)))
    setPermissions(names => names.filter(name => name !== "notifications"))
    await open()
    const app = await openPage(context, "app")
    const popup = await openPage(context, "popup", POPUP_SIZE)
    expect(await app.evaluate(() => chrome.notifications === undefined)).toBe(true)
    await expectWholeLibrary(app, popup)
    setPermissions(names => [...names, "notifications"])
})

test.describe("a library that will not open", () => {
    let app
    let popup

    async function openWithBrokenLibrary() {
        await context.close()
        const database = databaseOf(install)
        renameSync(database, `${database}.aside`)
        writeFileSync(database, "in the way")
        await open()
        app = await openPage(context, "app")
        popup = await openPage(context, "popup", POPUP_SIZE)
        for (const page of [app, popup]) await expectUnreadable(page)
    }
    function mendLibrary() {
        const database = databaseOf(install)
        rmSync(database)
        renameSync(`${database}.aside`, database)
    }
    async function expectUnreadable(page) {
        await expect(page.locator(`${NOTICE} p`)).toHaveText(LIBRARY_UNREADABLE, { timeout: 15_000 })
        await expectNoFalseEmptyLibrary(page)
    }
    const tryAgain = page =>
        Promise.all([
            page.waitForEvent("domcontentloaded"),
            page.locator(NOTICE).getByRole("button", { name: "Try again" }).click()
        ])

    test("is not called empty on any page, nor after Try again while it still will not open", async () => {
        await openWithBrokenLibrary()
        await shoot(app, "library-will-not-open-app")
        await shoot(popup, "library-will-not-open-popup")
        for (const page of [app, popup]) {
            await tryAgain(page)
            await expectUnreadable(page)
        }
        mendLibrary()
    })

    test("shows whole by itself once the browser has started the background again", async () => {
        // The browser stops a worker that has been idle for 30 s; the pages ask the next one by themselves.
        await stopBackground(app)
        for (const page of [app, popup]) await expect(page.locator(NOTICE)).toHaveCount(0, { timeout: 20_000 })
        await expectWholeLibrary(app, popup)
    })

    for (const from of ["app", "popup"])
        test(`shows whole after Try again in the ${from} once it can be opened, on the same background`, async () => {
            await openWithBrokenLibrary()
            const [worker] = context.serviceWorkers()
            await worker.evaluate(() => (globalThis.__sameBackground = true))
            mendLibrary()

            await tryAgain(from === "app" ? app : popup)
            for (const page of [app, popup]) await expect(page.locator(NOTICE)).toHaveCount(0, { timeout: 20_000 })
            await expectWholeLibrary(app, popup)
            expect(await worker.evaluate(() => globalThis.__sameBackground)).toBe(true)
        })
})

test.describe("a background killed while it waits for the account site", () => {
    const TOKEN = "demo-link-token-0123456789"
    let app
    let account
    let message
    let answers = false

    test("the page says the link may have gone through, not the browser's own error text", async () => {
        let asked
        const waiting = new Promise(resolve => (asked = resolve))
        await open(async (url, route) => {
            if (route.request().headers()["authorization"] === undefined) return undefined
            if (answers) return { status: 401, body: "{}" }
            asked()
            return "handled"
        })
        app = await openPage(context, "app")
        await goTo(app, "Settings")
        account = app.locator("#settings-account")
        message = account.locator("p.notice")
        await account.getByRole("textbox").fill(TOKEN)
        await account.getByRole("button", { name: "Link", exact: true }).click()
        await waiting
        await stopBackground(app)
        await expect(message).toHaveText(CUT_OFF)
        await shoot(app, "background-killed-while-linking", message)
    })

    test("the page stays as it was, and the next click works", async () => {
        await expect(account.getByRole("textbox")).toHaveValue(TOKEN)
        answers = true
        await account.getByRole("button", { name: "Link", exact: true }).click()
        await expect(message).toHaveText("This link token is no longer valid.")
        await expect(app.locator(NOTICE)).toHaveCount(0)
    })
})
