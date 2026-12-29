import "fake-indexeddb/auto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import type { LibraryManga } from "../../core/db/database"
import { FakeAniList } from "../../test-support/fake-anilist"

const { db } = await import("../../core/db/database")
const { readLinkDoubts, updateLinkDoubts } = await import("../../core/repositories/link-doubts")
const { changedLink, mergeTitleRows } = await import("../../core/repositories/titles")
const { getAniListConfig, setAniListConfig } = await import("./anilist")
const { linkHandlers } = await import("./link-question")

const DAY = 24 * 60 * 60_000
const FROM = { id: 7, title: "Quiet Bakers" }
const TO = { id: 8, title: "Quiet Baker" }
const ASKED = { from: FROM, to: TO, isChanged: false }
const CHANGED = { ...ASKED, isChanged: true }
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
const say = (answer: string, { mangaId = "t", from = FROM.id, to = TO.id } = {}) =>
    linkHandlers["anilist:link-answer"]!({ type: "anilist:link-answer", mangaId, from, to, answer } as never, ctx)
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

    it("changes the link once, and offers to take that back for a week", async () => {
        const [first, second] = await Promise.all([say("change"), say("change")])
        expect([first, second]).toEqual([CHANGED, CHANGED])
        expect(await db.manga.get("t")).toMatchObject({ anilistId: 8, anilistWas: [7], anilistSetAt: Date.now() })
        vi.setSystemTime(Date.now() + 6 * DAY)
        expect(await ask()).toEqual(CHANGED)
        vi.setSystemTime(Date.now() + 2 * DAY)
        expect(await ask()).toBeNull()
        await say("undo")
        expect(await linkOf()).toBe(TO.id)
    })

    it("takes it back to the same question", async () => {
        await say("change")
        expect(await say("undo")).toEqual(ASKED)
        expect(await db.manga.get("t")).toMatchObject({ anilistId: 7, anilistWas: [8] })
        expect(await say("change")).toEqual(CHANGED)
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
        expect((await getAniListConfig()).relinked).toEqual({ 8: { at: Date.now(), status: undefined } })
    })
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
})
