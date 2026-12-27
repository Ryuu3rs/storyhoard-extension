import "fake-indexeddb/auto"
import { beforeEach, describe, expect, it, vi } from "vitest"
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
const {
    addSite,
    capture,
    changeSource,
    chapterOf,
    db,
    markRead,
    pageOf,
    putTitle,
    reading,
    reset,
    titles,
    visitUnknown
} = await movedSites()
const { adoptFormerSeriesEntries } = await import("../sources")
const [ONE, TWO, THREE, READ] = ["one.example", "two.example", "three.example", "read.two.example"] as const
const A = `${ONE}:manga:quiet-garden`
const Z = "x.example:manga:z"
const at = async (id: string) => {
    const title = await db.manga.get(id)
    return title && { site: title.sourceId, address: title.mangaUrl, read: title.lastReadChapterNumber }
}

beforeEach(async () => {
    await reset()
    for (const host of [ONE, TWO]) addSite(host)
})

const visits = [
    ["a visit", capture],
    ["Mark read", markRead]
] as const

describe.each(visits)("%s to a place a title has left", (_, visit) => {
    it("is reading of the title, at its first site and at one between", async () => {
        addSite(THREE)
        await putTitle(A, ONE, "quiet-garden", 5)
        await changeSource(A, TWO, "qg")
        await visit(chapterOf(TWO, "qg", 6))
        await changeSource(A, THREE, "q-g")
        for (const [host, series, number] of [
            [TWO, "qg", 7],
            [ONE, "quiet-garden", 8]
        ] as const) {
            await visit(chapterOf(host, series, number))
            expect(await titles()).toHaveLength(1)
            expect(await at(A)).toEqual({ site: THREE, address: pageOf(THREE, "q-g"), read: number })
        }
    })

    it("is not when it was never read there: that is another series", async () => {
        await putTitle(A, ONE, "quiet-garden", 5)
        await changeSource(A, TWO, "iron-harbor")
        await changeSource(A, TWO, "qg")
        await visit(chapterOf(TWO, "iron-harbor", 50))
        expect(await reading()).toEqual({ [A]: 5, [`${TWO}:manga:iron-harbor`]: 50 })
    })

    it("leaves it at the series of the same site the reader picked", async () => {
        await putTitle(A, ONE, "quiet-garden", 5)
        await changeSource(A, ONE, "garden-new")
        for (const number of [12, 13]) {
            await visit(chapterOf(ONE, "quiet-garden", number))
            expect(await at(A)).toEqual({ site: ONE, address: pageOf(ONE, "garden-new"), read: number })
        }
        expect(await titles()).toHaveLength(1)
    })

    it("belongs to the title that lives there now, under any id", async () => {
        await putTitle(A, TWO, "qg", 5)
        await putTitle(Z, ONE, "quiet-garden", 9)
        await visit(chapterOf(ONE, "quiet-garden", 12))
        expect(await reading()).toEqual({ [A]: 5, [Z]: 12 })
    })

    it("belongs to a detected title of that site before one that was there", async () => {
        const detected = `detected:${A}`
        await putTitle(detected, ONE, "quiet-garden", 9, { sourceId: `detected:${ONE}` })
        await putTitle(Z, TWO, "z", 5, { formerIds: [A] })
        await visit(chapterOf(ONE, "quiet-garden", 12))
        const read = await reading()
        expect(read[Z]).toBe(5)
        expect(Object.values(read)).toEqual(expect.arrayContaining([5, 12]))
        expect(Object.keys(read)).toHaveLength(2)
    })

    it("belongs to neither of two titles that were there", async () => {
        await putTitle(Z, TWO, "a", 5, { formerIds: [A] })
        await putTitle("x.example:manga:y", TWO, "b", 6, { formerIds: [A] })
        await visit(chapterOf(ONE, "quiet-garden", 12))
        expect(await reading()).toEqual({ [Z]: 5, "x.example:manga:y": 6, [A]: 12 })
    })

    it("finds one that was read there before the site was added", async () => {
        await putTitle(`detected:${A}`, TWO, "qg", 5)
        await visit(chapterOf(ONE, "quiet-garden", 7))
        expect(await reading()).toEqual({ [`detected:${A}`]: 7 })
    })

    it.each([
        ["quiet-garden-9f8e7d6c", true],
        ["QUIET-GARDEN-1A2B3C4D", true],
        ["quiet-garden-2", false],
        ["quiet-garden-ii", false],
        ["the-quiet-garden", false],
        ["quiet", false]
    ])("at %s, where it was read at quiet-garden-1a2b3c4d: %s", async (series, isTitle) => {
        const id = `${ONE}:manga:quiet-garden-1a2b3c4d`
        await putTitle(id, TWO, "qg", 5)
        await visit(chapterOf(ONE, series, 12))
        expect(await reading()).toEqual(isTitle ? { [id]: 12 } : { [id]: 5, [`${ONE}:manga:${series}`]: 12 })
    })

    it("takes neither of two titles with the name before the hash", async () => {
        await putTitle(`${ONE}:manga:quiet-garden-1a2b3c4d`, TWO, "a", 5)
        await putTitle(`${ONE}:manga:quiet-garden-2b3c4d5e`, TWO, "b", 6)
        await visit(chapterOf(ONE, "quiet-garden-9f8e7d6c", 12))
        expect(Object.values(await reading()).sort()).toEqual([12, 5, 6])
    })
})

describe("a title version 0.35.3 pointed at another series of its site", () => {
    it.each(visits)("goes home at %s to its own, and the other series is its own title", async (_, visit) => {
        await putTitle(A, ONE, "iron-harbor", 10)
        await db.chapters.put({
            id: `${A}:ext:ch-10`,
            mangaId: A,
            sourceId: ONE,
            title: "10",
            url: chapterOf(ONE, "quiet-garden", 10),
            sortKey: 10
        })
        await visit(chapterOf(ONE, "quiet-garden", 10))
        expect(await at(A)).toMatchObject({ address: pageOf(ONE, "quiet-garden") })
        await visit(chapterOf(ONE, "iron-harbor", 45))
        expect(await reading()).toEqual({ [A]: 10, [`${ONE}:manga:iron-harbor`]: 45 })
    })
})

describe("a title that was read on a site that is not added", () => {
    it("stays on the main site when its reading address is visited", async () => {
        const id = `detected:${READ}:manga:quiet-garden`
        await putTitle(id, TWO, "qg", 8)
        await visitUnknown(`https://${READ}/manga/quiet-garden/chapter-9`)
        expect(await titles()).toHaveLength(1)
        expect(await at(id)).toEqual({ site: TWO, address: pageOf(TWO, "qg"), read: 9 })
    })

    it("is still known there when the reader removed the site since", async () => {
        const added = "gone.example.com:manga:quiet-garden"
        const detected = "detected:other.example.com:manga:iron-harbor"
        await putTitle(added, TWO, "qg", 5)
        await putTitle(detected, TWO, "ih", 5)
        await visitUnknown("https://gone.example.com/novel/quiet-garden/chapter-9")
        await visitUnknown("https://other.example.com/novel/iron-harbor/chapter-9")
        expect(await reading()).toEqual({ [added]: 9, [detected]: 9 })
    })
})

describe("a series that has a new id on a site its title has left", () => {
    const resolved = (former: string, now: string) =>
        ({
            manga: { id: `${ONE}:manga:${now}`, title: "Quiet Garden" },
            sourceId: ONE,
            sourceMangaId: now,
            url: pageOf(ONE, now),
            formerSourceMangaIds: [former]
        }) as never
    const link = { mangaId: A, title: "x", addedAt: 1, updatedAt: 1 }

    it.each([TWO, ONE])("is reading of the title, which stays where the reader put it on %s", async host => {
        await putTitle(A, ONE, "quiet-garden", 5)
        await changeSource(A, host, "garden-new")
        await adoptFormerSeriesEntries(resolved("quiet-garden", "qg-77"))
        expect(await at(A)).toMatchObject({ site: host, address: pageOf(host, "garden-new") })
        await capture(chapterOf(ONE, "qg-77", 9))
        expect(await reading()).toEqual({ [A]: 9 })
        expect(await at(A)).toMatchObject({ site: host, address: pageOf(host, "garden-new") })
    })

    it("is where the title goes when it has not left", async () => {
        await putTitle(A, ONE, "quiet-garden", 5)
        await db.sourceLinks.put({
            ...link,
            sourceId: ONE,
            sourceMangaId: "quiet-garden",
            url: pageOf(ONE, "quiet-garden")
        })
        await adoptFormerSeriesEntries(resolved("quiet-garden", "qg-77"))
        expect(await reading()).toEqual({ [`${ONE}:manga:qg-77`]: 5 })
    })
})
