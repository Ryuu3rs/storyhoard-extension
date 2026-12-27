import "fake-indexeddb/auto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { deriveSlug } from "../../core/chapter-urls"
import { movedSites } from "../../test-support/moved-sites"

vi.mock("../updates/notifications", () => ({ notifyNewChapters: vi.fn() }))
vi.mock("../../settings", async importOriginal => ({
    ...(await importOriginal<typeof import("../../settings")>()),
    getSettings: async () => ({ language: "en", autoAdd: true, markReadOnVisit: true, updateIntervalMinutes: 720 })
}))
vi.mock("../sources/site-approvals", () => ({
    approveSiteOrigins: vi.fn(),
    forgetSiteOrigins: vi.fn(),
    onSiteApprovalsChanged: () => () => {},
    holdsChosenAccess: async () => true
}))
vi.mock("../sources/tab-fetch", () => ({ fetchChapterHtmlViaTab: vi.fn() }))

const { addSite, capture, markRead, putTitle, reading, reset } = await movedSites()
const HOST = "reader.example"
const at = (chapter: string) => `https://${HOST}/${chapter}/`

// The site keeps its chapters at its root, with the name of the series in front of the number.
beforeEach(async () => {
    await reset()
    const chapter = "^/[a-zA-Z0-9][a-zA-Z0-9._-]*chapter[a-zA-Z0-9._-]*/?$"
    addSite(HOST, { match: { manga: "^/manga/([^/]+)/?$", chapter }, template: "/manga/{slug}/" })
})

const stored = (series: string, chapter: string, read: number, more = {}) =>
    putTitle(`${HOST}:manga:${series}`, HOST, series, read, {
        sourceMangaId: undefined,
        mangaUrl: at(`manga/${series}`),
        sourceUrl: at(chapter),
        ...more
    } as never)

describe("a series with the word chapter in its name", () => {
    it.each([
        ["the-last-chapter-chapter-5", "the-last-chapter"],
        ["quiet-garden-chapter-50-recap-of-chapter-3", "quiet-garden"],
        ["quiet-garden-chapter-5-the-last-chapter-2", "quiet-garden"],
        ["quiet-garden-chapter-final", "quiet-garden"],
        ["the-last-chapter-chapter-final", "the-last"]
    ])("reads %s as a chapter of %s", (chapter, series) => {
        expect(deriveSlug(new URL(at(chapter)))).toBe(series)
    })

    it("is another title than the series its name begins with", async () => {
        await stored("the-last", "the-last-chapter-5", 5)
        await capture(at("the-last-chapter-chapter-60"))
        await markRead(at("the-last-chapter-chapter-61"))
        await markRead(at("the-last-chapter-6"))
        expect(await reading()).toEqual({ [`${HOST}:manga:the-last`]: 6, [`${HOST}:manga:the-last-chapter`]: 61 })
    })

    it.each([
        ["capture", capture],
        ["Mark read", markRead]
    ])("goes on in the title 0.35.3 filed under the shorter name, by %s", async (_, visit) => {
        await stored("the-last", "the-last-chapter-chapter-5", 5)
        await visit(at("the-last-chapter-chapter-6"))
        await visit(at("the-last-chapter-chapter-7"))
        expect(await reading()).toEqual({ [`${HOST}:manga:the-last`]: 7 })
    })

    it("goes on in its own title when both are stored", async () => {
        await stored("the-last", "the-last-chapter-chapter-5", 5)
        await stored("the-last-chapter", "the-last-chapter-chapter-6", 6)
        await markRead(at("the-last-chapter-chapter-7"))
        expect(await reading()).toEqual({ [`${HOST}:manga:the-last`]: 5, [`${HOST}:manga:the-last-chapter`]: 7 })
    })
})
