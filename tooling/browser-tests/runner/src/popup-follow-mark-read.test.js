import { expect, test } from "@playwright/test"
import { chromium } from "./chromium.js"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { copyChromiumBuild } from "./copy-build.js"
import { artifactsDirectory } from "../../src/paths.js"
import { clickPanel, panelElements, panelText } from "./panel-dom.js"

// On a local fixture reader page the user adds the site from the toolbar popup, the panel turns to followed
// mode, and Mark read in the panel records the chapter, with auto-add on and off. The site is made up and
// served through route interception; the grant is in a temp copy of the manifest.

const SHOTS = process.env.JOURNEY_SHOTS ?? path.join(artifactsDirectory, "journey-shots")
mkdirSync(SHOTS, { recursive: true })

const HOST = "read-demo.net"
const CHAPTER_URL = `https://${HOST}/manga/demo-series/chapter-3`
const NEXT_URL = `https://${HOST}/manga/demo-series/chapter-4`
const DETECTED = '#__amr-chapter-prompt__[data-amr-mode="detected"]'
const FOLLOWED = '#__amr-chapter-prompt__[data-amr-mode="followed"]'
const PNG = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
    "base64"
)
const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures")
const CHAPTER_HTML = readFileSync(path.join(FIXTURES, "detected-chapter.html"), "utf8")

function buildWithGrant() {
    const directory = mkdtempSync(path.join(tmpdir(), "amr-popup-follow-"))
    copyChromiumBuild(directory)
    const manifestPath = path.join(directory, "manifest.json")
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
    manifest.host_permissions = [...(manifest.host_permissions ?? []), `https://${HOST}/*`, `https://www.${HOST}/*`]
    writeFileSync(manifestPath, JSON.stringify(manifest))
    return directory
}

const library = page =>
    page.evaluate(async () => {
        const reply = await chrome.runtime.sendMessage({ type: "library:list" })
        return (reply?.data ?? []).map(m => ({
            id: m.id,
            title: m.title,
            lastReadChapterNumber: m.lastReadChapterNumber,
            readingStatus: m.readingStatus
        }))
    })

async function onFollowedPage(autoAdd, shot, run) {
    const extension = buildWithGrant()
    const context = await chromium.launchPersistentContext("", {
        channel: "chromium",
        headless: true,
        args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`]
    })
    const errors = []
    try {
        let [worker] = context.serviceWorkers()
        worker ??= await context.waitForEvent("serviceworker")
        const extensionId = new URL(worker.url()).host
        await context.route(`https://${HOST}/**`, route =>
            new URL(route.request().url()).pathname.startsWith("/img/")
                ? route.fulfill({ status: 200, contentType: "image/png", body: PNG })
                : route.fulfill({ status: 200, contentType: "text/html", body: CHAPTER_HTML })
        )
        await context.route(/^https:\/\/(?!read-demo\.net)/, route => route.fulfill({ status: 404, body: "" }))
        const control = await context.newPage()
        await control.goto(`chrome-extension://${extensionId}/app.html`, { waitUntil: "domcontentloaded" })
        control.on("pageerror", e => errors.push(`app pageerror: ${e.message}`))
        await control.evaluate(
            value => chrome.runtime.sendMessage({ type: "settings:update", settings: { autoAdd: value } }),
            autoAdd
        )

        const page = await context.newPage()
        page.on("pageerror", e => errors.push(`site pageerror: ${e.message}`))
        await page.goto(CHAPTER_URL, { waitUntil: "load" })
        await expect(page.locator(DETECTED)).toBeAttached({ timeout: 15_000 })

        const popup = await context.newPage()
        popup.on("pageerror", e => errors.push(`popup pageerror: ${e.message}`))
        popup.on("console", m => m.type() === "error" && errors.push(`popup console.error: ${m.text()}`))
        await popup.setViewportSize({ width: 380, height: 600 })
        await popup.goto(`chrome-extension://${extensionId}/popup.html`, { waitUntil: "domcontentloaded" })
        await page.bringToFront()
        await popup.reload({ waitUntil: "domcontentloaded" })
        await popup.getByRole("button", { name: "Add this site" }).click({ timeout: 15_000 })
        await popup.screenshot({ path: path.join(SHOTS, `${shot}-popup-confirm.png`) })
        await popup.getByRole("button", { name: "Add site", exact: true }).click()
        await expect(popup.getByText(/^Site added\./)).toBeVisible({ timeout: 20_000 })
        await popup.screenshot({ path: path.join(SHOTS, `${shot}-popup-added.png`) })
        await popup.close()

        await expect(page.locator(FOLLOWED)).toBeAttached({ timeout: 20_000 })
        const [handle] = await panelElements(page, ".handle", { mode: "followed" })
        if (handle?.visible) await clickPanel(page, ".handle", { mode: "followed" })
        await expect.poll(() => panelText(page, { mode: "followed" }), { timeout: 5000 }).toContain("Mark read")
        return { ...(await run(page, control)), errors }
    } finally {
        await context.close()
        rmSync(extension, { recursive: true, force: true })
    }
}

// The button says "Marking..." until the answer is in, so a label other than the first one is not the result yet.
async function labelsOnceMarked(page, selector) {
    let labels = []
    await expect
        .poll(
            async () => {
                labels = (await panelElements(page, selector, { mode: "followed" })).map(b => b.text)
                const waiting = labels.some(label => ["Mark read", "Mark & next", "Marking..."].includes(label))
                return labels.length > 0 && !waiting
            },
            { timeout: 10_000 }
        )
        .toBe(true)
    return labels
}

const journey = (autoAdd, shot) =>
    onFollowedPage(autoAdd, shot, async (page, control) => {
        await clickPanel(page, "button.btn.pri", { mode: "followed", text: "Mark read" })
        const buttons = await labelsOnceMarked(page, "button.btn.pri")
        await page.screenshot({ path: path.join(SHOTS, `${shot}-panel-after-mark.png`) })
        const after = await library(control)
        let heading = ""
        await expect
            .poll(async () => (heading = (await panelText(page, { mode: "followed" })) ?? ""), { timeout: 15_000 })
            .not.toContain("Detecting chapter...")
            .catch(() => undefined)
        let chapter
        await expect
            .poll(
                async () =>
                    (chapter = (await panelElements(page, "select.chapsel", { mode: "followed" }))[0]?.selected),
                { timeout: 15_000 }
            )
            .not.toBe("This chapter")
            .catch(() => undefined)
        return { buttons, after, heading, chapter }
    })

const markAndNext = (autoAdd, shot) =>
    onFollowedPage(autoAdd, shot, async (page, control) => {
        await clickPanel(page, "button.btn.sec", { mode: "followed", text: "Mark & next" })
        if (autoAdd) {
            await page.waitForURL(NEXT_URL, { timeout: 15_000 })
            await expect(page.locator(FOLLOWED)).toBeAttached({ timeout: 15_000 })
            await page.screenshot({ path: path.join(SHOTS, `${shot}-next-chapter.png`) })
            return { url: page.url(), buttons: [], after: await library(control) }
        }
        const buttons = await labelsOnceMarked(page, "button.btn.sec")
        await page.screenshot({ path: path.join(SHOTS, `${shot}-panel-after-mark-next.png`) })
        return { url: page.url(), buttons, after: await library(control) }
    })

test("followed site, auto-add on: Mark read keeps the title with chapter 3 read", async () => {
    test.setTimeout(90_000)
    const { buttons, after, errors } = await journey(true, "follow-auto-add-on")
    expect(buttons).toContain("Marked ✓")
    expect(after).toHaveLength(1)
    expect(after[0].lastReadChapterNumber).toBe(3)
    expect(errors).toEqual([])
})

test("followed site, auto-add off: Mark read says Not in library and adds nothing", async () => {
    test.setTimeout(90_000)
    const { buttons, after, errors, heading, chapter } = await journey(false, "follow-auto-add-off")
    expect(buttons).toContain("Not in library")
    expect(after).toHaveLength(0)
    expect(errors).toEqual([])
    // With no kept title the panel used to stay on "Detecting chapter..." and "This chapter" for good, while
    // its footer already said "tracking this page".
    expect(heading).not.toContain("Detecting chapter...")
    expect(heading).toContain("Demo Series")
    expect(chapter).toBe("Chapter 3")
})

test("followed site, auto-add off: the panel points at the toolbar, whose Add to library keeps the title", async () => {
    test.setTimeout(90_000)
    const { help, message, after, errors } = await onFollowedPage(
        false,
        "follow-add-from-popup",
        async (page, control) => {
            await clickPanel(page, "button.btn.pri", { mode: "followed", text: "Mark read" })
            let help = ""
            await expect
                .poll(async () => (help = (await panelText(page, { mode: "followed" })) ?? ""), { timeout: 10_000 })
                .toContain("StoryHoard button in the browser toolbar")
            const extensionId = new URL(control.url()).host
            const popup = await control.context().newPage()
            await popup.setViewportSize({ width: 380, height: 600 })
            await popup.goto(`chrome-extension://${extensionId}/popup.html`, { waitUntil: "domcontentloaded" })
            await page.bringToFront()
            await popup.reload({ waitUntil: "domcontentloaded" })
            await popup.getByRole("button", { name: "Add to library" }).click({ timeout: 15_000 })
            const notice = popup.locator("p.notice")
            await expect(notice).toBeVisible({ timeout: 15_000 })
            await popup.screenshot({ path: path.join(SHOTS, "follow-add-from-popup.png") })
            return { help, message: await notice.textContent(), after: await library(control) }
        }
    )
    expect(help).toContain("Not in library")
    expect(message).toBe("Added to your library. This chapter is marked read.")
    expect(after).toHaveLength(1)
    expect(after[0].lastReadChapterNumber).toBe(3)
    expect(errors).toEqual([])
})

async function addByLink(control, url) {
    await control.reload({ waitUntil: "domcontentloaded" })
    await control
        .getByRole("navigation", { name: "Main navigation" })
        .getByRole("button", { name: "Library", exact: true })
        .click()
    await control.getByRole("button", { name: "Library tools" }).click()
    await control
        .getByRole("menu", { name: "Library tools" })
        .getByRole("menuitem", { name: "Add title by URL" })
        .click()
    await control.getByRole("textbox", { name: "Series or chapter URL" }).fill(url)
    await control.getByRole("button", { name: "Add", exact: true }).click()
    const notice = control.locator(".lib-panel p.notice")
    await expect(notice).toBeVisible({ timeout: 15_000 })
    return (await notice.textContent()) ?? ""
}

test("auto-add off: a pasted chapter link adds the title on an added site and points elsewhere to the toolbar", async () => {
    test.setTimeout(90_000)
    const { unknown, afterUnknown, added, stored, after, errors } = await onFollowedPage(
        false,
        "follow-add-by-link",
        async (_page, control) => {
            const unknown = await addByLink(control, "https://unknown-demo.org/manga/other-series/chapter-1")
            const afterUnknown = await library(control)
            // Typed as http with a sign-in in it: kept as the https address, with no sign-in stored.
            const added = await addByLink(control, CHAPTER_URL.replace("https://", "http://reader:secret@"))
            await control.screenshot({ path: path.join(SHOTS, "follow-add-by-link.png") })
            const stored = await control.evaluate(async () =>
                JSON.stringify((await chrome.runtime.sendMessage({ type: "library:list" }))?.data ?? [])
            )
            return { unknown, afterUnknown, added, stored, after: await library(control) }
        }
    )
    expect(unknown).toContain("StoryHoard does not know this site yet")
    expect(afterUnknown).toHaveLength(0)
    expect(added).toBe("Added to your library. This chapter is marked read.")
    expect(after).toHaveLength(1)
    expect(after[0].lastReadChapterNumber).toBe(3)
    expect(stored).toContain(`https://${HOST}/manga/demo-series`)
    expect(stored).not.toContain("secret")
    expect(stored).not.toContain("http://")
    expect(errors).toEqual([])
})

test("followed site, auto-add on: Mark & next saves chapter 3, then opens chapter 4", async () => {
    test.setTimeout(90_000)
    const { url, after, errors } = await markAndNext(true, "follow-mark-next-on")
    expect(url).toBe(NEXT_URL)
    expect(after).toHaveLength(1)
    expect(after[0].lastReadChapterNumber).toBeGreaterThanOrEqual(3)
    expect(errors).toEqual([])
})

test("followed site, auto-add off: Mark & next stays on the chapter and says Not in library", async () => {
    test.setTimeout(90_000)
    const { url, buttons, after, errors } = await markAndNext(false, "follow-mark-next-off")
    expect(url).toBe(CHAPTER_URL)
    expect(buttons).toContain("Not in library")
    expect(after).toHaveLength(0)
    expect(errors).toEqual([])
})
