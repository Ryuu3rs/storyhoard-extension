import { expect, test } from "@playwright/test"
import { chromiumExtension } from "../../src/paths.js"
import { chromium } from "./chromium.js"
import { extensionDb } from "./extension-db.js"
import { ID, OLD, RIGHT, TITLE, doubtfulLibrary, fakeAniList } from "./fixtures/anilist-link.js"

// An old lookup linked a title to an AniList series that is only named alike. The background notes that by itself, and
// the title's page asks the reader. AniList is answered here, with a list the test looks at.

test.setTimeout(60_000)

async function withDoubtfulTitle(body) {
    const aniList = fakeAniList(OLD, RIGHT)
    const context = await chromium.launchPersistentContext("", {
        channel: "chromium",
        headless: true,
        args: [
            `--disable-extensions-except=${chromiumExtension}`,
            `--load-extension=${chromiumExtension}`,
            "--host-resolver-rules=MAP * ~NOTFOUND"
        ]
    })
    try {
        await context.route("https://graphql.anilist.co/**", route =>
            route.fulfill({ json: { data: aniList.answer(route.request().postDataJSON()) } })
        )
        let [worker] = context.serviceWorkers()
        worker ??= await context.waitForEvent("serviceworker")
        await worker.evaluate(() => true)
        const app = await context.newPage()
        await app.goto(`chrome-extension://${new URL(worker.url()).host}/app.html`)
        const send = async message => {
            const answer = await app.evaluate(m => chrome.runtime.sendMessage(m), message)
            expect(answer.ok, JSON.stringify(answer)).toBe(true)
        }
        await send({ type: "data:import", envelope: doubtfulLibrary() })
        await send({ type: "anilist:config", config: { token: "made-up" } })
        await send({ type: "library:covers:backfill", automatic: true })
        await expect
            .poll(() => app.evaluate(async () => (await chrome.storage.local.get("linkDoubts")).linkDoubts?.titles))
            .toMatchObject({ [ID]: { from: OLD, to: RIGHT } })
        const linked = async () =>
            (await app.evaluate(extensionDb, { read: ["manga"] })).manga.find(row => row.id === ID).anilistId
        const open = async () => {
            await app.reload()
            const menu = app.getByRole("navigation", { name: "Main navigation" })
            await menu.getByRole("button", { name: "Library" }).click()
            await app.locator("article", { hasText: TITLE }).getByRole("button", { name: "Options" }).click()
            return app.locator("#detail-anilist")
        }
        await body({ app, aniList, linked, open })
    } finally {
        await context.close()
    }
}

test("the reader changes a doubtful AniList link on the title's page, and takes that back", async () => {
    await withDoubtfulTitle(async ({ app, aniList, linked, open }) => {
        const section = await open()
        await expect(section).toContainText(`This title is linked to ${OLD.title} on AniList.`)
        expect(aniList.looks).toEqual([[TITLE, [OLD.id]]])

        await section.getByRole("button", { name: "Change" }).press("Enter")
        await expect(section.getByRole("status")).toContainText(`Now linked to ${TITLE}.`)
        await expect(section).toContainText("You can undo this here until ")
        await expect(section).toBeFocused()
        expect(await linked()).toBe(RIGHT.id)
        expect(aniList.list.get(RIGHT.id)).toMatchObject({ progress: 9, status: "CURRENT" })
        expect(aniList.list.get(OLD.id)).toMatchObject({ progress: 9, status: "CURRENT", updatedAt: 1 })

        await app.keyboard.press("Tab")
        await section.getByRole("button", { name: "Undo" }).press("Enter")
        await expect(section).toContainText("Which one is it?")
        await expect(section.getByRole("status")).toContainText(
            `Linked to ${OLD.title} again. If ${TITLE} is still on your AniList list, where Change put it, you can remove it there`
        )
        await expect(section).toBeFocused()
        expect(await linked()).toBe(OLD.id)
        await app.screenshot({ path: test.info().outputPath("question.png") })
    })
})

test("on a phone the question fits, and a kept link is not asked about again", async () => {
    await withDoubtfulTitle(async ({ app, linked, open }) => {
        const section = await open()
        await app.setViewportSize({ width: 360, height: 740 })
        await section.scrollIntoViewIfNeeded()
        for (const name of ["Change", "Keep"]) {
            const box = await section.getByRole("button", { name, exact: true }).boundingBox()
            expect(box.x).toBeGreaterThanOrEqual(0)
            expect(box.x + box.width).toBeLessThanOrEqual(360)
        }
        expect(await section.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true)
        await app.screenshot({ path: test.info().outputPath("question-phone.png") })

        await section.getByRole("button", { name: "Keep", exact: true }).click()
        await expect(section).toContainText(`The link to ${OLD.title} stays.`)
        await app.setViewportSize({ width: 1280, height: 800 })
        await open()
        await expect(app.getByText("Chapters", { exact: true }).first()).toBeVisible()
        await expect(app.locator("#detail-anilist")).toHaveCount(0)
        expect(await linked()).toBe(OLD.id)
    })
})
