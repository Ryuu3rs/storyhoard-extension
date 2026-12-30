import "fake-indexeddb/auto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import type { LibraryManga } from "../../core/db/database"
import { FakeAniList, refused } from "../../test-support/fake-anilist"
import type { LinkAnswer } from "./link-question"

const { db } = await import("../../core/db/database")
const { noteLinkDoubt, readLinkDoubts, updateLinkDoubts } = await import("../../core/repositories/link-doubts")
const { changedLink, mergeTitleRows } = await import("../../core/repositories/titles")
const { getAniListConfig, setAniListConfig } = await import("./anilist")
const { linkHandlers } = await import("./link-question")
const { runAniListImport, runAniListSync } = await import("./handlers")

const DAY = 24 * 60 * 60_000
const FROM = { id: 7, title: "Quiet Bakers" }
const TO = { id: 8, title: "Quiet Baker" }
const ASKED = { from: FROM, to: TO, isChanged: false }
const CHANGED = { ...ASKED, isChanged: true }
// Change put the new series on the reader's list, as it was not there.
const added = () => ({ ...CHANGED, isAdded: true, undoUntil: Date.now() + 30 * DAY })
const ctx = { sender: {} as never }
let aniList: FakeAniList

const row = (id: string, more: Partial<LibraryManga> = {}): LibraryManga => ({
    id,
    title: TO.title,
    normalizedTitle: "quiet baker",
    sourceId: "reader.example",
    sourceUrl: `https://reader.example/manga/${id}/1`,
    authors: [],
    status: "ongoing",
    addedAt: 1,
    updatedAt: 1,
    anilistId: FROM.id,
    lastReadChapterNumber: 9,
    lastReadAt: 5,
    ...more
})
const doubt = (id: string) =>
    updateLinkDoubts(({ titles }) => void (titles[id] = { name: TO.title, from: FROM, to: TO }))
const ask = (mangaId = "t") => linkHandlers["anilist:link"]!({ type: "anilist:link", mangaId } as never, ctx)
const tell = (answer: string, { mangaId = "t", from = FROM.id, to = TO.id } = {}) => {
    const request = { type: "anilist:link-answer", mangaId, from, to, answer } as never
    return linkHandlers["anilist:link-answer"]!(request, ctx) as Promise<LinkAnswer>
}
const say = async (...answer: Parameters<typeof tell>) => (await tell(...answer)).question
const linkOf = async (id = "t") => (await db.manga.get(id))?.anilistId

beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 11, 20) })
    fakeBrowser.reset()
    vi.stubGlobal("browser", { ...fakeBrowser, permissions: { contains: async () => true } })
    aniList = new FakeAniList()
    vi.stubGlobal("fetch", async (_url: unknown, init?: RequestInit) => aniList.answer(init))
    const { _resetProtectedStoreForTests } = await import("../../core/protected-store")
    await _resetProtectedStoreForTests()
    await db.manga.clear()
    await db.manga.put(row("t"))
    aniList.account("A", "reader")
    await setAniListConfig({ token: "A" })
    await doubt("t")
})

describe("the question about an AniList link", () => {
    it("is asked for a doubtful link only", async () => {
        expect(await ask()).toEqual(ASKED)
        expect(await ask("other")).toBeNull()
        expect(aniList.saved).toEqual([])
    })

    it.each<[string, () => Promise<unknown>]>([
        ["AniList is no longer connected", () => setAniListConfig({ token: "" })],
        ["the title has another name now", () => db.manga.update("t", { title: "Other" })],
        ["the title has another link now", () => db.manga.update("t", { anilistId: 12 })],
        ["the title is gone", () => db.manga.delete("t")],
        [
            "the other series is a title without a site here",
            () => db.manga.put(row("anilist:manga:8", { sourceId: "anilist.co", anilistId: 8 }))
        ]
    ])("is not asked when %s, and an answer to it then changes nothing", async (_when, change) => {
        await change()
        const before = await db.manga.toArray()
        expect(await ask()).toBeNull()
        expect(await say("change")).toBeNull()
        expect(await db.manga.toArray()).toEqual(before)
        expect(aniList.saved).toEqual([])
    })

    it("takes no answer to a question that is not the one shown", async () => {
        expect(await say("change", { to: 99 })).toEqual(ASKED)
        expect(await say("keep", { from: 99 })).toEqual(ASKED)
        expect(await linkOf()).toBe(FROM.id)
    })

    it("is not asked again once the link is kept, also not for another copy or after the title moved", async () => {
        expect(await say("keep")).toBeNull()
        await db.manga.put(row("u"))
        await doubt("u")
        expect(await ask("u")).toBeNull()
        expect(await linkOf()).toBe(FROM.id)
        expect(await say("undo")).toEqual(ASKED)
        expect((await readLinkDoubts()).kept).toEqual([])
    })

    it("changes the link once, and offers to take that back for 30 days", async () => {
        const [first, second] = await Promise.all([say("change"), say("change")])
        const shown = added()
        expect([first, second]).toEqual([shown, shown])
        expect(await db.manga.get("t")).toMatchObject({ anilistId: 8, anilistWas: [7], anilistSetAt: Date.now() })
        vi.setSystemTime(Date.now() + 29 * DAY)
        expect(await ask()).toEqual(shown)
        vi.setSystemTime(Date.now() + 2 * DAY)
        expect(await ask()).toBeNull()
        await say("undo")
        expect(await linkOf()).toBe(TO.id)
    })

    it("takes it back to the same question", async () => {
        await say("change")
        expect(await say("undo")).toEqual({ ...ASKED, isAdded: true })
        const back = await db.manga.get("t")
        expect(back).toMatchObject({ anilistId: 7, anilistSetAt: Date.now() })
        expect(back).not.toHaveProperty("anilistWas")
        expect(await say("change")).toEqual(added())
    })

    it("does not say that Change put a series on the list that was there before", async () => {
        aniList.change(aniList.account("A"), TO.id, { progress: 2 })
        const { isAdded: _none, ...shown } = added()
        expect(await say("change")).toEqual(shown)
        expect(await say("undo")).toEqual(ASKED)
    })

    it("offers the way back also when the title is named otherwise since, or was looked at again", async () => {
        await say("change")
        await db.manga.update("t", { title: "Quiet Baker (Official)" })
        await noteLinkDoubt("t", { name: TO.title, from: FROM, to: TO })
        await noteLinkDoubt("t", { name: "Quiet Baker (Official)", from: TO, to: { id: 9, title: "Other" } })
        expect(await ask()).toEqual(added())
        expect(await say("undo")).toBeNull()
        expect(await linkOf()).toBe(FROM.id)
    })

    it("tells a series that only has the title's name as another one", async () => {
        const known = { id: 8, title: "Shizuka na Panya" }
        await updateLinkDoubts(({ titles }) => void (titles["t"] = { name: TO.title, from: FROM, to: known }))
        expect(await ask()).toEqual({ ...ASKED, to: known, alsoKnownAs: TO.title })
        await updateLinkDoubts(({ titles }) => {
            titles["t"] = { name: TO.title, from: FROM, to: { id: 8, title: "QUIET  BAKER!" } }
        })
        expect(await ask()).not.toHaveProperty("alsoKnownAs")
    })

    it.each<[string, () => Response, "entry" | "save", RegExp]>([
        ["does not answer the first question", () => refused(504, "Down"), "entry", /so nothing was changed/],
        ["refuses the change", () => refused(400, "Validation"), "save", /so nothing was changed/],
        ["is asked too often", () => refused(429, "Too Many Requests."), "save", /so nothing was changed/],
        ["fails while it is changed", () => refused(504, "Down"), "save", /link was not changed.*may be on your/],
        [
            "is not reached while it is changed",
            () => {
                throw new TypeError("Failed to fetch")
            },
            "save",
            /link was not changed.*may be on your/
        ]
    ])("leaves the link and says what may have happened when AniList %s", async (_when, answer, kind, text) => {
        aniList.before = request => (request.kind === kind ? answer() : undefined)
        await expect(say("change")).rejects.toThrow(text)
        aniList.before = undefined
        expect(await linkOf()).toBe(FROM.id)
        expect(await ask()).toMatchObject(ASKED)
    })

    it("knows that Change put the series on the list also when AniList only said so later", async () => {
        aniList.before = request => {
            if (request.kind !== "save") return
            aniList.change(aniList.account("A"), TO.id, { progress: 9 })
            return refused(504, "Down")
        }
        await say("change").catch(() => undefined)
        aniList.before = undefined
        await say("change")
        expect(await say("undo")).toEqual({ ...ASKED, isAdded: true })
    })

    it("takes answers one at a time", async () => {
        const [changed, back, again] = await Promise.all([say("change"), say("undo"), say("change")])
        expect([changed, back, again]).toEqual([added(), { ...ASKED, isAdded: true }, added()])
        expect(await linkOf()).toBe(TO.id)
        await Promise.all([say("undo"), say("undo")])
        expect(await linkOf()).toBe(FROM.id)
    })

    it("says of Undo whether the link was changed back, and what that put on the list", async () => {
        const list = aniList.account("A")
        await say("change")
        expect(await tell("undo")).toEqual({ question: { ...ASKED, isAdded: true }, undone: { isPutBack: true } })
        expect(list.get(FROM.id)).toMatchObject({ progress: 9 })
        await say("change")
        await db.manga.update("t", { title: "Quiet Baker (Official)" })
        expect(await tell("undo")).toEqual({ question: null, undone: { isPutBack: false } })
        expect(await tell("undo")).toEqual({ question: null })
    })

    it.each<[string, () => Promise<unknown>]>([
        ["has another link by now", () => db.manga.update("t", { anilistId: 12 })],
        ["is gone", () => db.manga.delete("t")]
    ])("says that Undo changed nothing when the title %s, and forgets no change", async (_when, change) => {
        await say("change")
        const changedAt = Date.now()
        await change()
        const before = await db.manga.toArray()
        expect(await tell("undo")).toEqual({ question: null })
        expect(await db.manga.toArray()).toEqual(before)
        expect((await readLinkDoubts()).titles["t"]).toMatchObject({ changedAt })
    })

    it("sends nothing of a title that was never read", async () => {
        const { lastReadChapterNumber: _read, lastReadAt: _at, ...unread } = row("t")
        await db.manga.put(unread)
        await say("change")
        expect(await linkOf()).toBe(TO.id)
        expect(aniList.saved).toEqual([])
    })

    it("does not write a status that the reader did not let StoryHoard send", async () => {
        await db.manga.update("t", { readingStatus: "paused" })
        await say("change")
        expect(aniList.account("A").get(8)).toMatchObject({ progress: 9, status: "CURRENT" })
        expect((await getAniListConfig()).relinked).toEqual({ 8: { at: Date.now(), status: undefined, was: [7] } })
    })
})

describe("the AniList import after a link was changed", () => {
    const OTHER = "anilist:manga:7"
    async function changed(progress: number, status = "CURRENT") {
        aniList.change(aniList.account("A"), FROM.id, { progress, status })
        await say("change")
    }
    const ids = async () => (await db.manga.toArray()).map(m => m.id).sort()

    it("brings in the other series when the reader got further in it than in the title", async () => {
        await changed(40)
        const before = await db.manga.get("t")
        expect(await runAniListImport()).toEqual({ imported: 1, skipped: 1, total: 2 })
        expect(await db.manga.get(OTHER)).toMatchObject({ anilistId: 7, lastReadChapterNumber: 40 })
        expect(await db.manga.get("t")).toEqual(before)
        expect(await runAniListImport()).toMatchObject({ imported: 0 })
        // Undo leaves them two titles.
        await say("undo")
        expect(await db.manga.get("t")).toMatchObject({ anilistId: 7, lastReadChapterNumber: 9 })
        expect(await ids()).toEqual([OTHER, "t"])
    })

    it.each([
        ["the chapters read in the title", 9, {}],
        ["fewer chapters", 4, {}],
        ["none", 0, {}],
        ["the whole chapters of a half one", 9, { lastReadChapterNumber: 9.5 }],
        ["what was read before the number was set back", 9, { lastReadChapterNumber: 3, progressResetAt: 6 }]
    ] as [string, number, Partial<LibraryManga>][])("leaves it out when it has %s", async (_what, progress, extra) => {
        await changed(progress)
        await db.manga.update("t", extra)
        expect(await runAniListImport()).toMatchObject({ imported: 0 })
        expect(await ids()).toEqual(["t"])
    })

    it.each([
        ["has a new chapter", { latestChapterNumber: 10, latestChapterId: "c10" }],
        ["is dropped", { readingStatus: "dropped" }],
        ["is paused", { readingStatus: "paused" }]
    ] as [string, Partial<LibraryManga>][])(
        "leaves it out when the title was Completed under it, and %s since",
        async (_what, since) => {
            await db.manga.update("t", { status: "completed", latestChapterNumber: 9, latestChapterId: "c9" })
            await changed(12, "COMPLETED")
            await db.manga.update("t", since)
            expect(await runAniListImport()).toMatchObject({ imported: 0 })
            expect(await ids()).toEqual(["t"])
        }
    )

    it("goes by the chapters also when the title here is finished", async () => {
        aniList.totals.set(FROM.id, 12)
        await db.manga.update("t", { status: "completed", latestChapterNumber: 9, latestChapterId: "c9" })
        await changed(12)
        expect(await runAniListImport()).toMatchObject({ imported: 0 })
        aniList.change(aniList.account("A"), FROM.id, { progress: 11 })
        expect(await runAniListImport()).toMatchObject({ imported: 1 })
    })

    it("leaves it out when the title was Completed under it and had another status before the link was changed", async () => {
        aniList.totals.set(FROM.id, 12)
        await changed(12, "PAUSED")
        expect(await runAniListImport()).toMatchObject({ imported: 0 })
        aniList.change(aniList.account("A"), FROM.id, { progress: 11 })
        expect(await runAniListImport()).toMatchObject({ imported: 1 })
    })

    it("leaves it out when the title was never read and the entry is only planned", async () => {
        const { lastReadChapterNumber: _read, lastReadAt: _at, ...unread } = row("t")
        await db.manga.put(unread)
        await changed(0, "PLANNING")
        expect(await runAniListImport()).toMatchObject({ imported: 0 })
    })

    it("goes by the title that was read furthest of those that left it", async () => {
        await db.manga.put(row("u", { title: "Other", anilistId: 9, anilistWas: [7], lastReadChapterNumber: 40 }))
        await changed(40)
        expect(await runAniListImport()).toMatchObject({ imported: 0 })
        aniList.change(aniList.account("A"), FROM.id, { progress: 41 })
        expect(await runAniListImport()).toMatchObject({ imported: 1 })
    })
})

it("links a title to the series most people read, though it is adult and the title is not marked so", async () => {
    const named = { title: { english: TO.title }, synonyms: [], format: "MANGA", status: "RELEASING", genres: [] }
    const media = [
        { ...named, id: 11, popularity: 12, isAdult: false },
        { ...named, id: 33, popularity: 90_000, isAdult: true }
    ]
    aniList.before = ({ kind }) =>
        kind === "search" ? new Response(JSON.stringify({ data: { Page: { media } } })) : undefined
    const { anilistId: _none, ...unlinked } = row("t")
    await db.manga.put(unlinked)
    const list = aniList.account("A")
    aniList.change(list, 33, { progress: 5 })
    await runAniListSync()
    expect([...list].map(([id, { progress }]) => [id, progress])).toEqual([[33, 9]])
    expect(await linkOf()).toBe(33)
})

describe("the links a title had", () => {
    it("are kept when one replaces another, and only then", () => {
        vi.setSystemTime(100)
        expect(changedLink(row("t"), 8)).toEqual({ anilistWas: [7], anilistSetAt: 100 })
        expect(changedLink(row("t"), 7)).toEqual({})
        const { anilistId: _none, ...unlinked } = row("t")
        expect(changedLink(unlinked, 8)).toEqual({})
        expect(changedLink(row("t", { anilistId: 8, anilistWas: [7] }), 7)).toEqual({
            anilistWas: [8],
            anilistSetAt: 100
        })
    })

    it("are not before a status or a chapter from a clock that ran ahead", () => {
        vi.setSystemTime(100)
        expect(changedLink(row("t", { readingStatusUpdatedAt: 300 }), 8)).toMatchObject({ anilistSetAt: 300 })
        expect(changedLink(row("t", { lastReadAt: 400 }), 8)).toMatchObject({ anilistSetAt: 400 })
    })

    it("stay with two titles that become one, in either order", () => {
        const [a, b] = [
            row("a", { anilistId: 8, anilistWas: [7], anilistSetAt: 50 }),
            row("b", { anilistId: 7, anilistWas: [3] })
        ]
        for (const [into, from] of [
            [a, b],
            [b, a]
        ] as const) {
            const joined = mergeTitleRows(into, from, { sameSource: false })
            expect([...joined.anilistWas!].sort()).toEqual([3, 7].filter(id => id !== joined.anilistId))
            expect(joined.anilistSetAt).toBe(joined.anilistId === 8 ? 50 : undefined)
        }
    })

    it("keep the latest time when both have the same link, in either order", () => {
        const plain = row("a", { anilistId: 8 })
        const early = row("b", { anilistId: 8, anilistWas: [7], anilistSetAt: 50 })
        const late = row("c", { anilistId: 8, anilistWas: [5], anilistSetAt: 90 })
        for (const [into, from, at, was] of [
            [plain, early, 50, [7]],
            [early, plain, 50, [7]],
            [early, late, 90, [5, 7]],
            [late, early, 90, [5, 7]]
        ] as const) {
            const joined = mergeTitleRows(into, from, { sameSource: false })
            expect(joined.anilistSetAt).toBe(at)
            expect([...joined.anilistWas!].sort()).toEqual(was)
        }
    })

    it("stay no more than a library file may have", () => {
        const was = (from: number) => Array.from({ length: 20 }, (_, i) => from + i)
        const [a, b] = [100, 200].map(from => row(`r${from}`, { anilistId: 8, anilistWas: was(from) }))
        expect(mergeTitleRows(a!, b!, { sameSource: true }).anilistWas).toHaveLength(20)
    })
})
