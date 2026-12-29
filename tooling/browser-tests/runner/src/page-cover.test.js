import { expect, test } from "@playwright/test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { chromium } from "./chromium.js"
import { copyChromiumBuild } from "./copy-build.js"
import { extensionDb } from "./extension-db.js"
import { HOST, ORIGIN } from "./fixtures/gated-site.js"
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

// A site that refuses the background: only the page in the reader's own tab can say what a title's cover is. As in
// site-gate.test.js, the site runs on this machine and its grant is written into a temp copy of the manifest.

test.setTimeout(60_000)

function buildWithGrant() {
    const directory = mkdtempSync(path.join(tmpdir(), "amr-page-cover-"))
    copyChromiumBuild(directory)
    const manifestPath = path.join(directory, "manifest.json")
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
    manifest.host_permissions = [...(manifest.host_permissions ?? []), `${ORIGIN}/*`]
    writeFileSync(manifestPath, JSON.stringify(manifest))
    return directory
}

const send = (app, message) => app.evaluate(m => chrome.runtime.sendMessage(m), message)

async function coverOf(app, series) {
    const { manga } = await app.evaluate(extensionDb, { read: ["manga"] })
    return manga.find(row => row.id === titleId(series)).coverUrl ?? null
}

// Runs with the series in the library, without a cover, after the background asked the site for it in vain.
async function withRefusedSeries(series, body) {
    const extension = buildWithGrant()
    const site = await startWalledSite()
    const context = await chromium.launchPersistentContext("", {
        channel: "chromium",
        headless: true,
        args: [
            `--disable-extensions-except=${extension}`,
            `--load-extension=${extension}`,
            `--host-resolver-rules=MAP ${HOST}:443 127.0.0.1:${site.sitePort},MAP * ~NOTFOUND`,
            "--ignore-certificate-errors"
        ]
    })
    try {
        let [worker] = context.serviceWorkers()
        worker ??= await context.waitForEvent("serviceworker")
        await worker.evaluate(() => true)
        const app = await context.newPage()
        await app.goto(`chrome-extension://${new URL(worker.url()).host}/app.html`)
        const imported = await send(app, { type: "data:import", envelope: walledLibrary() })
        expect(imported.ok, JSON.stringify(imported)).toBe(true)
        await send(app, { type: "library:covers:backfill", mangaId: titleId(series) })
        expect(refusedFor(site, series).length).toBeGreaterThan(0)
        expect(await coverOf(app, series)).toBeNull()
        await body({ app, site, tab: await context.newPage() })
    } finally {
        await context.close()
        await site.close()
        rmSync(extension, { recursive: true, force: true })
    }
}

test("a title gets the cover its series page shows, and the library shows it", async () => {
    await withRefusedSeries(NAMED, async ({ app, tab }) => {
        await tab.goto(seriesUrl(NAMED))
        await expect.poll(() => coverOf(app, NAMED), { timeout: 20_000 }).toBe(COVER_URL)

        await app.reload()
        await app.getByRole("navigation", { name: "Main navigation" }).getByRole("button", { name: "Library" }).click()
        const image = app.locator(`img[src="${COVER_URL}"]`).first()
        await expect(image).toBeVisible()
        await expect.poll(() => image.evaluate(img => img.naturalWidth)).toBe(400)
    })
})

test("a logo and wide pictures with the series' name are not taken", async () => {
    await withRefusedSeries(BANNERS, async ({ app, site, tab }) => {
        await tab.goto(seriesUrl(BANNERS))
        // The page is asked for the size of the picture it shares last, so then all of it was looked at.
        await expect.poll(() => loadsOf(site, WIDE_SHARE).length, { timeout: 20_000 }).toBe(1)
        await app.waitForTimeout(1000)
        expect(await coverOf(app, BANNERS)).toBeNull()
    })
})

test("a chapter's first page is not taken for the cover its page shares", async () => {
    await withRefusedSeries(CHAPTERS, async ({ app, site, tab }) => {
        const sharedBy = async () => {
            const { coverLookups } = await app.evaluate(() => chrome.storage.local.get("coverLookups"))
            return Object.values(coverLookups?.answers ?? {}).flatMap(({ share }) => share ?? [])
        }
        for (const chapter of [1, 2]) {
            await tab.goto(chapterUrl(CHAPTERS, chapter))
            await expect.poll(sharedBy, { timeout: 20_000 }).toEqual([{ url: ORIGIN + firstPageOf(chapter), chapter }])
            await app.waitForTimeout(1000)
            expect(await coverOf(app, CHAPTERS)).toBeNull()
            expect(loadsOf(site, firstPageOf(chapter))).toEqual([])
        }
    })
})

test("a page opened by the site's own script does not get the picture of the page before it", async () => {
    await withRefusedSeries(SCRIPTED, async ({ app, site, tab }) => {
        await tab.goto(seriesUrl(SIDE_STORY))
        await expect.poll(() => coverOf(app, SIDE_STORY), { timeout: 20_000 }).toBe(ORIGIN + SIDE_STORY_SHARE)
        const loads = loadsOf(site, SIDE_STORY_SHARE).length

        await tab.evaluate(
            ([url, title]) => {
                history.pushState({}, "", url)
                document.title = title
            },
            [seriesUrl(SCRIPTED), SCRIPTED.title]
        )
        await app.waitForTimeout(PAGE_LOOK_MS)
        expect(await coverOf(app, SCRIPTED)).toBeNull()
        expect(loadsOf(site, SIDE_STORY_SHARE)).toHaveLength(loads)

        // Loaded, the same address names its own.
        await tab.goto(seriesUrl(SCRIPTED))
        await expect.poll(() => coverOf(app, SCRIPTED), { timeout: 20_000 }).toBe(ORIGIN + SCRIPTED_SHARE)
        expect(await coverOf(app, SIDE_STORY)).toBe(ORIGIN + SIDE_STORY_SHARE)
    })
})
