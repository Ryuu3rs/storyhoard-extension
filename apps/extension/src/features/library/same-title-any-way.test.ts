import "fake-indexeddb/auto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LibraryManga } from "../../core/db/database"
import { folderShape, movedSites, NOVEL } from "../../test-support/moved-sites"

// A chapter that is visited, one that is pasted, a series page that is pasted and a search result that is added all lead
// to the one title the series is of, also at a place it was read at before it moved.
vi.mock("../updates/notifications", () => ({ notifyNewChapters: vi.fn() }))
vi.mock("../../settings", async importOriginal => ({
    ...(await importOriginal<typeof import("../../settings")>()),
    getSettings: async () => ({ language: "en", autoAdd: true, markReadOnVisit: true, updateIntervalMinutes: 720 })
}))
vi.mock("../sources/site-approvals", async importOriginal => ({
    ...(await importOriginal<typeof import("../sources/site-approvals")>()),
    approveSiteOrigins: vi.fn(),
    forgetSiteOrigins: vi.fn(),
    onSiteApprovalsChanged: () => () => {},
    holdsChosenAccess: async () => true
}))
vi.mock("../sources/tab-fetch", () => ({ fetchChapterHtmlViaTab: vi.fn() }))
for (const level of ["info", "warn", "debug"] as const) vi.spyOn(console, level).mockImplementation(() => {})
const sites = await movedSites()
const { addSite, capture, changeSource, chapterOf, linkTo, markRead, pageOf, putTitle, reading, reset } = sites
const { libraryHandlers } = await import("./handlers")
const { mergeMangaRecords } = await import("../../core/repositories/library")
const ctx = { sender: {} as never }

const [ONE, TWO, THREE] = ["one.example", "two.example", "three.example"] as const
const A = `${ONE}:manga:quiet-garden`
const pasteSeries = async (url: string) =>
    (
        (await libraryHandlers["library:add-series"]!({ type: "library:add-series", url } as never, ctx)) as {
            mangaId: string
        }
    ).mangaId
const add = async (host: string, series: string) =>
    (
        (await libraryHandlers["library:add"]!(
            {
                ...{ type: "library:add", sourceId: host, sourceMangaId: series, mangaUrl: pageOf(host, series) },
                title: "Quiet Garden"
            } as never,
            ctx
        )) as { mangaId: string }
    ).mangaId

const put = (id: string, host: string, more: Partial<LibraryManga> = {}) => putTitle(id, host, "quiet-garden", 5, more)
type Case = [string, () => Promise<string>, [host: string, series: string][]]
const cases: Case[] = [
    [
        "moved to another site",
        async () => {
            await put(A, ONE)
            await changeSource(A, TWO, "garden")
            return A
        },
        [
            [ONE, "quiet-garden"],
            [TWO, "garden"]
        ]
    ],
    [
        "moved twice, and read in between",
        async () => {
            await put(A, ONE)
            await changeSource(A, TWO, "garden")
            await capture(chapterOf(TWO, "garden", 6))
            await changeSource(A, THREE, "g")
            return A
        },
        [
            [ONE, "quiet-garden"],
            [TWO, "garden"],
            [THREE, "g"]
        ]
    ],
    [
        "linked to another site, which gave it that id",
        async () => {
            await put(A, ONE)
            return linkTo(A, TWO, "garden")
        },
        [
            [ONE, "quiet-garden"],
            [TWO, "garden"]
        ]
    ],
    [
        "merged with a copy on another site",
        async () => {
            await put(A, ONE)
            await putTitle(`${TWO}:manga:garden`, TWO, "garden", 3)
            await mergeMangaRecords(A, [`${TWO}:manga:garden`])
            return A
        },
        [
            [ONE, "quiet-garden"],
            [TWO, "garden"]
        ]
    ],
    [
        "detected on a site before it was added, and moved",
        async () => {
            await put(`detected:${A}`, `detected:${ONE}`)
            await changeSource(`detected:${A}`, TWO, "garden")
            return `detected:${A}`
        },
        [
            [ONE, "quiet-garden"],
            [TWO, "garden"]
        ]
    ],
    [
        "saved by the host of the site, on its www twin",
        async () => {
            const at = `https://www.${ONE}`
            const [mangaUrl, sourceUrl] = [`${at}/novel/quiet-garden`, `${at}/novel/quiet-garden/chapter-5`]
            await put("old:quiet-garden", `www.${ONE}`, { mangaUrl, sourceUrl, sourceMangaId: "" })
            return "old:quiet-garden"
        },
        [[ONE, "quiet-garden"]]
    ]
]

beforeEach(reset)

describe.each(cases)("a title that was %s", (_, build, places) => {
    it("is the one every way to add or read it leads to", async () => {
        const ways: Record<string, (host: string, series: string) => Promise<unknown>> = {
            visit: (host, series) => capture(chapterOf(host, series, 9)),
            "visit on the www twin": (host, series) => capture(chapterOf(`www.${host}`, series, 9)),
            "pasted chapter": (host, series) => markRead(chapterOf(host, series, 9)),
            "pasted chapter on the www twin": (host, series) => markRead(chapterOf(`www.${host}`, series, 9)),
            "pasted series page": (host, series) => pasteSeries(pageOf(host, series)),
            "pasted series page on the www twin": (host, series) => pasteSeries(pageOf(`www.${host}`, series)),
            "search result": add
        }
        for (const [host, series] of places) {
            for (const [name, go] of Object.entries(ways)) {
                await reset()
                for (const site of [ONE, TWO, THREE]) addSite(site)
                const id = await build()
                const given = await go(host, series)
                const isRead = /visit|chapter/.test(name)
                const way = `${name} at ${host}`
                if (!isRead) expect(given, way).toBe(id)
                const read = Object.values(await reading())
                expect([way, Object.keys(await reading()), isRead ? read : []]).toEqual([way, [id], isRead ? [9] : []])
            }
        }
    })
})

it("a series that was picked by mistake is another title every way", async () => {
    for (const go of [
        () => capture(chapterOf(TWO, "iron-harbor", 9)),
        () => markRead(chapterOf(TWO, "iron-harbor", 9)),
        () => add(TWO, "iron-harbor")
    ]) {
        await reset()
        for (const site of [ONE, TWO]) addSite(site, site === ONE ? NOVEL : folderShape("/novel"))
        await put(A, ONE)
        await changeSource(A, TWO, "iron-harbor")
        await changeSource(A, TWO, "garden")
        await go()
        expect(Object.keys(await reading()).sort()).toEqual([A, `${TWO}:manga:iron-harbor`])
    }
})
