import { expect, test } from "@playwright/test"
import { extensionDb } from "./extension-db.js"
import { makeInstall, openBrowser, openPage, send } from "./message-pages.js"

// Fix-it tells a list too long to read apart from a passing problem, offers to read a short list again, offers a
// relink for an entry an older version filed under the site's name, and gives a site whose list stopped working
// one row with its last repair try. A site's row names the titles it is about. The sites are made up.

const SHORT_SITE = "short-lists.example"
const STOPPED_SITE = "stopped-lists.example"

const profileOf = host => ({
    profileFormat: 2,
    id: host,
    name: host,
    engine: "generic",
    origin: `https://${host}`,
    domains: [host],
    languages: ["en"],
    capabilities: ["chapters", "manga"],
    numberingKind: "chapter",
    requestRateLimit: { requests: 50, intervalMs: 1000 },
    origins: [`https://${host}/*`],
    match: { manga: "^/series/([a-z0-9-]+)/?$", chapter: "^/series/([a-z0-9-]+)/chapter-([0-9.]+)/?$" },
    series: { urlTemplate: "/series/{slug}", titlePattern: "<h1>(?<title>[^<]+)</h1>" },
    list: { itemPattern: '<a href="(?<chapterUrl>/series/[a-z0-9-]+/chapter-(?<chapterNumber>[0-9.]+))">' }
})

const seed = async (page, { manga, status, health }) => {
    await page.evaluate(extensionDb, { put: { manga } })
    await page.evaluate(values => chrome.storage.local.set(values), { updateStatus: status, profileHealth: health })
}

// The problems below are only kept for titles the library still has on those sites, and a title on a site the app
// does not know waits for it to be turned back on instead, so the reader has added both sites.
async function openApp(install) {
    const profiles = [SHORT_SITE, STOPPED_SITE].map(profileOf)
    install.editManifest(manifest => manifest.host_permissions.push(...profiles.flatMap(profile => profile.origins)))
    const context = await openBrowser(install)
    const page = await openPage(context, "app")
    const envelope = {
        format: "all-mangas-reader",
        version: 1,
        data: {
            archProfiles: profiles.map(profile => ({
                id: profile.id,
                profile,
                importedAt: Date.now(),
                origin: "user"
            }))
        }
    }
    expect(await send(page, { type: "data:import", envelope })).toMatchObject({ ok: true })
    return { context, page }
}

const base = { authors: [], status: "ongoing", addedAt: 1, updatedAt: 1 }

const onSite = (sourceId, id, title) => ({
    ...base,
    id: `${sourceId}:manga:${id}`,
    title,
    normalizedTitle: title.toLowerCase(),
    sourceId,
    sourceMangaId: id,
    mangaUrl: `https://${sourceId}/series/${id}`,
    sourceUrl: `https://${sourceId}/series/${id}/chapter-9`
})

const manga = [
    {
        ...base,
        id: "stub-site.example:manga:stub",
        title: "stub-site.example",
        normalizedTitle: "stub-site.example",
        sourceId: "stub-site.example",
        mangaUrl: "https://stub-site.example",
        sourceUrl: "https://stub-site.example/chapter/9"
    },
    onSite(SHORT_SITE, "long-title", "Long Running Title"),
    ...["one", "two", "three", "four"].map(id => onSite(SHORT_SITE, id, `Short ${id}`)),
    ...["one", "two"].map(id => onSite(STOPPED_SITE, id, `Stopped ${id}`))
]
const listTitles = (sourceId, kind, ids) => ids.map(id => ({ mangaId: `${sourceId}:manga:${id}`, sourceId, kind }))

const status = {
    checkedAt: Date.now(),
    checked: 4,
    updated: 0,
    failed: 1,
    errors: [
        {
            mangaId: `${SHORT_SITE}:manga:long-title`,
            title: "Long Running Title",
            message: "Request limit of 20 exceeded",
            sourceId: SHORT_SITE,
            cause: "request-limit"
        }
    ],
    shortLists: { [SHORT_SITE]: 4 },
    emptyLists: { [STOPPED_SITE]: 2 },
    listTitles: [
        ...listTitles(SHORT_SITE, "short", ["one", "two", "three", "four"]),
        ...listTitles(STOPPED_SITE, "empty", ["one", "two"])
    ]
}

const health = {
    [STOPPED_SITE]: {
        state: "degraded",
        badRuns: 2,
        degradedSince: Date.now() - 60_000,
        lastRunAt: Date.now() - 60_000,
        heal: { at: Date.now() - 30_000, ok: false, message: "Found this title's page but no chapter list in it." }
    }
}

test("a too-long list, a short list, a stopped list and a site-named entry each get their own fix", async () => {
    const install = makeInstall()
    let context
    try {
        const opened = await openApp(install)
        context = opened.context
        const { page } = opened
        await seed(page, { manga, status, health })
        await page.reload({ waitUntil: "domcontentloaded" })
        await page.locator("nav button", { hasText: "Sources" }).first().click()
        await page
            .getByRole("navigation", { name: "Sources pages" })
            .getByRole("button", { name: "Fix updates" })
            .click()
        const fixit = page.locator("main [data-fixit]")

        const tooLong = fixit.locator("[data-fixit-too-long]")
        await expect(tooLong.getByText("Long Running Title")).toBeVisible()
        await expect(tooLong.getByText("does not clear by waiting")).toBeVisible()
        await expect(fixit.getByText("Will retry on their own")).toHaveCount(0)

        const short = fixit.locator("[data-fixit-short]")
        await expect(short.getByText("4 titles", { exact: true })).toBeVisible()
        const shortTitles = short.locator("[data-fixit-site-titles]")
        await expect(shortTitles).toHaveText("Titles: Short one, Short two, Short three and 1 more")
        await shortTitles.getByRole("button", { name: "1 more" }).click()
        await expect(shortTitles).toHaveText("Titles: Short one, Short two, Short three, Short four")
        const reread = short.getByRole("button", { name: "Re-read this site's list" })
        await expect(reread).toBeVisible()
        await reread.click()
        await expect(reread).toHaveCount(0)

        const broken = fixit.locator("[data-fixit-broken]")
        await expect(broken.getByText("Stopped listing chapters")).toBeVisible()
        await expect(broken.getByText("Open any chapter on this site")).toBeVisible()
        await expect(broken.getByText("2 titles", { exact: true })).toBeVisible()
        await expect(broken.locator("[data-fixit-site-titles]")).toHaveText("Titles: Stopped one, Stopped two")
        await expect(broken.getByText("Last try: Found this title's page but no chapter list in it.")).toBeVisible()
        await expect(broken.getByRole("button", { name: "Re-read this site's list" })).toBeVisible()
        await expect(fixit.getByText("Add the site again")).toHaveCount(0)

        const stubs = fixit.locator("[data-fixit-stubs]")
        await expect(stubs.getByText("stub-site.example")).toBeVisible()
        await expect(stubs.getByText("Pick the series it belongs to")).toBeVisible()
        await expect(fixit.locator("#fixit-names")).toHaveCount(0)
        await expect(fixit.locator("#fixit-sites")).toHaveCount(0)
    } finally {
        await context?.close()
        install.remove()
    }
})
