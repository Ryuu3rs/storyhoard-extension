import "fake-indexeddb/auto"
import Dexie from "dexie"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { HandlerContext } from "../../background/handler-types"
import { recordChanges } from "../../test-support/change-recorder"

const changes = recordChanges()
const notifyMock = vi.hoisted(() => vi.fn())
vi.mock("../updates/notifications", () => ({ notifyNewChapters: notifyMock }))

const settings = vi.hoisted(() => ({ autoAdd: true, markReadOnVisit: true, language: "en" }))
vi.mock("../../settings", () => ({ getSettings: async () => ({ ...settings }) }))
vi.mock("../sources/tab-fetch", () => ({ fetchChapterHtmlViaTab: vi.fn() }))

const findSourceProbe = vi.hoisted(() => ({ run: undefined as (() => void) | undefined }))
vi.mock("../sources/sources", async importOriginal => {
    const actual = await importOriginal<typeof import("../sources/sources")>()
    return {
        ...actual,
        findSource: (...args: Parameters<typeof actual.findSource>) => {
            findSourceProbe.run?.()
            return actual.findSource(...args)
        }
    }
})

const scheduleMock = vi.fn()
vi.mock("../updates/chapter-cache", async importOriginal => ({
    ...(await importOriginal<typeof import("../updates/chapter-cache")>()),
    scheduleChapterListRefresh: (...args: unknown[]) => scheduleMock(...args)
}))

const executeScript = vi.fn()
vi.stubGlobal("browser", {
    action: {
        setBadgeBackgroundColor: vi.fn().mockResolvedValue(undefined),
        setBadgeText: vi.fn().mockResolvedValue(undefined)
    },
    scripting: { executeScript }
})
const fetchSpy = vi.fn(() => Promise.reject(new Error("a detected page must never cause a network request")))
vi.stubGlobal("fetch", fetchSpy)

const { db } = await import("../../core/db/database")
const { readerHandlers } = await import("./handlers")
const { chapterListForUrl } = await import("../sources/arch-sources")
const { handlers } = await import("../../background/dispatch")

const ctx: HandlerContext = { sender: {} as HandlerContext["sender"] }

const ORIGIN = "https://reader.example"
const PAGE = `${ORIGIN}/manga/demo-title/chapter-4`
const MANGA_ID = "detected:reader.example:manga:demo-title"

const OPAQUE_ORIGIN = "https://mangafire.example"
const OPAQUE_PAGE = `${OPAQUE_ORIGIN}/title/demo-title.abc/chapter/9475194`
const OPAQUE_MANGA_ID = "detected:mangafire.example:manga:demo-title.abc"

type Tracked = {
    supported: boolean
    tracked?: boolean
    retry?: boolean
    mangaId?: string
    created?: boolean
    chapterNumber?: number | null
}

const senderFor = (url: string) => ({ sender: { tab: { url } } }) as unknown as HandlerContext

const trackDetected = (
    url: string,
    extra: { label?: string; markRead?: boolean } = {},
    c: HandlerContext = senderFor(url)
) => readerHandlers["work:track-detected"]!({ type: "work:track-detected", url, ...extra }, c) as Promise<Tracked>

const link = (n: number, text = `Chapter ${n}`) => ({ url: `${ORIGIN}/manga/demo-title/chapter-${n}`, text })

async function record(page: string, items: Array<{ url: string; text: string }>, mangaId?: string) {
    return (await readerHandlers["work:record-chapter-list"]!(
        { type: "work:record-chapter-list", url: page, items, ...(mangaId ? { mangaId } : {}) },
        ctx
    )) as { recorded: number; advanced: boolean }
}

beforeEach(async () => {
    vi.clearAllMocks()
    settings.autoAdd = true
    settings.markReadOnVisit = true
    await Promise.all([
        db.manga.clear(),
        db.chapters.clear(),
        db.progress.clear(),
        db.historyEvents.clear(),
        db.sourceLinks.clear()
    ])
})

describe("work:track-detected", () => {
    it("is wired into the dispatch table", () => {
        expect(handlers["work:track-detected"]).toBe(readerHandlers["work:track-detected"])
    })

    it("keeps a tracking-only record for a site with no registered source", async () => {
        const result = await trackDetected(PAGE)

        expect(result).toMatchObject({ supported: true, tracked: true, created: true, mangaId: MANGA_ID })
        expect(result.chapterNumber).toBe(4)
        const manga = await db.manga.get(MANGA_ID)
        expect(manga).toMatchObject({
            sourceId: "detected:reader.example",
            sourceMangaId: "demo-title",
            title: "Demo Title",
            lastReadChapterNumber: 4
        })
        expect(await db.chapters.where("mangaId").equals(MANGA_ID).count()).toBe(1)
        expect(changes.of("chapters")?.titleIds).toEqual([MANGA_ID])
    })

    it("never reaches the network and never schedules a background list refresh", async () => {
        await trackDetected(PAGE)
        await record(PAGE, [link(5), link(4)])
        await chapterListForUrl(PAGE)

        expect(fetchSpy).not.toHaveBeenCalled()
        expect(scheduleMock).not.toHaveBeenCalled()
    })

    it("honours auto-add: with it off nothing is created, but an existing title still advances", async () => {
        settings.autoAdd = false
        const declined = await trackDetected(PAGE)
        expect(declined).toMatchObject({ supported: true, tracked: false, retry: false })
        expect(await db.manga.count()).toBe(0)

        settings.autoAdd = true
        await trackDetected(`${ORIGIN}/manga/demo-title/chapter-3`)
        settings.autoAdd = false
        const advanced = await trackDetected(PAGE)
        expect(advanced).toMatchObject({ tracked: true, created: false })
        expect((await db.manga.get(MANGA_ID))?.lastReadChapterNumber).toBe(4)
    })

    it("a Mark read click from the page adds nothing with auto-add off", async () => {
        settings.autoAdd = false
        const result = await trackDetected(PAGE, { markRead: true })
        expect(result).toMatchObject({ tracked: false })
        expect(await db.manga.get(MANGA_ID)).toBeUndefined()
    })

    it("does not mark the chapter read on a plain visit when mark-read-on-visit is off", async () => {
        settings.markReadOnVisit = false
        await trackDetected(PAGE)
        expect(await db.chapters.where("mangaId").equals(MANGA_ID).count()).toBe(1)
        expect(await db.progress.count()).toBe(0)
        expect((await db.manga.get(MANGA_ID))?.lastReadChapterNumber).toBeUndefined()
    })

    it.each([
        { visit: "ahead of", chapter: 9 },
        { visit: "behind", chapter: 2 },
        { visit: "at", chapter: 4 }
    ])("leaves the reading position where it is on a visit $visit it, with mark read on visit off", async at => {
        await trackDetected(PAGE)
        const reading = async () => [await db.progress.toArray(), await db.historyEvents.toArray()]
        const before = await reading()
        settings.markReadOnVisit = false

        await trackDetected(link(at.chapter).url)

        expect(await db.manga.get(MANGA_ID)).toMatchObject({
            lastReadChapterNumber: 4,
            lastReadChapterId: `${MANGA_ID}:ext:ch-4`
        })
        expect(await reading()).toEqual(before)
    })

    it("numbers an opaque-id chapter from the page label, and waits for one rather than record an id", async () => {
        const waiting = await trackDetected(OPAQUE_PAGE)
        expect(waiting).toMatchObject({ supported: true, tracked: false, retry: true })
        expect(await db.manga.count()).toBe(0)

        const result = await trackDetected(OPAQUE_PAGE, { label: "Ch. 86" })
        expect(result).toMatchObject({ tracked: true, mangaId: OPAQUE_MANGA_ID, chapterNumber: 86 })
        const rows = await db.chapters.where("mangaId").equals(OPAQUE_MANGA_ID).toArray()
        expect(rows.map(c => c.sortKey)).toEqual([86])
    })

    it("declines a page it may not observe, or one from another site", async () => {
        expect(await trackDetected("https://en.wikipedia.org/manga/demo-title/chapter-4")).toEqual({
            supported: false
        })
        expect(await trackDetected("https://mangadex.org/chapter/3f1a5c8e-7b2d-4c1a-9e3f-0a1b2c3d4e5f")).toEqual({
            supported: false
        })
        const foreign = { sender: { tab: { url: "https://evil.example/page" } } } as unknown as HandlerContext
        expect(await trackDetected(PAGE, {}, foreign)).toEqual({ supported: false })
        const own = { sender: { tab: { url: PAGE } } } as unknown as HandlerContext
        expect(await trackDetected(PAGE, {}, own)).toMatchObject({ supported: true, tracked: true })
    })
})

describe("a detected page whose chapter id is a UUID and whose labels are Chinese", () => {
    const UUID_ORIGIN = "https://comics.example"
    const uuidChapter = (n: number) =>
        `${UUID_ORIGIN}/comic/demo-series/chapter/${n.toString(16).padStart(8, "0")}-3474-11f0-8269-fa163e02432f`
    const UUID_MANGA_ID = "detected:comics.example:manga:demo-series"

    it("records the visit from the page title's 第N話 label, then the list from its 第N话 entries", async () => {
        // The panel sends the document title when the page shows no selected chapter entry.
        const visit = await trackDetected(uuidChapter(1), { label: "演示漫画 - 第01話 - 漫画站" })
        expect(visit).toMatchObject({ supported: true, tracked: true, mangaId: UUID_MANGA_ID, chapterNumber: 1 })

        const items = [3, 2, 1].map(n => ({ url: uuidChapter(n), text: `第${n}话` }))
        expect(await record(uuidChapter(1), items, UUID_MANGA_ID)).toMatchObject({ advanced: true })
        const rows = await db.chapters.where("mangaId").equals(UUID_MANGA_ID).toArray()
        expect(rows.map(c => c.sortKey).sort()).toEqual([1, 2, 3])
        expect((await db.manga.get(UUID_MANGA_ID))?.latestChapterNumber).toBe(3)
    })

    it("still waits rather than record the UUID when the page names no chapter", async () => {
        expect(await trackDetected(uuidChapter(1), { label: "演示漫画 - 漫画站" })).toMatchObject({
            tracked: false,
            retry: true
        })
        expect(await db.manga.count()).toBe(0)
    })
})

describe("work:record-chapter-list on a detected page (no registered source)", () => {
    it("records the page's own list against the tracking-only title and fills the dropdown", async () => {
        await trackDetected(PAGE)

        const result = await record(PAGE, [link(5), link(4), link(3), link(2), link(1)], MANGA_ID)

        expect(result).toEqual({ recorded: 5, advanced: true })
        const dropdown = await chapterListForUrl(PAGE)
        expect(dropdown.map(entry => entry.sortKey)).toEqual([1, 2, 3, 4, 5])
        const siblings = (await readerHandlers["chapter:siblings"]!({ type: "chapter:siblings", url: PAGE }, ctx)) as {
            prevUrl: string | null
            nextUrl: string | null
            mangaId: string | null
        }
        expect(siblings).toMatchObject({ prevUrl: `${ORIGIN}/manga/demo-title/chapter-3`, mangaId: MANGA_ID })
        expect(siblings.nextUrl).toBe(`${ORIGIN}/manga/demo-title/chapter-5`)
    })

    it("finds the title without being told its id", async () => {
        await trackDetected(PAGE)
        expect((await record(PAGE, [link(5), link(3)])).recorded).toBe(2)
    })

    it("drops foreign-origin, other-series and non-chapter links", async () => {
        await trackDetected(PAGE)

        await record(PAGE, [
            link(5),
            { url: "https://evil.example/manga/demo-title/chapter-9", text: "Chapter 9" },
            { url: `${ORIGIN}/manga/other-title/chapter-8`, text: "Chapter 8" },
            { url: `${ORIGIN}/about`, text: "Chapter 7" },
            { url: "javascript:alert(1)", text: "Chapter 6" }
        ])

        const stored = await db.chapters.where("mangaId").equals(MANGA_ID).toArray()
        expect(stored.filter(c => c.id.includes(":chapter:")).map(c => c.sortKey)).toEqual([5])
    })

    it("does not create a title, or store anything, for an untracked series", async () => {
        const result = await record(PAGE, [link(5), link(4)])

        expect(result).toEqual({ recorded: 0, advanced: false })
        expect(await db.chapters.count()).toBe(0)
        expect(await db.manga.count()).toBe(0)
    })

    it("will not write onto a title of another source, whatever id it is handed", async () => {
        await db.manga.put({
            id: "mangadex:manga:abc",
            title: "Other",
            normalizedTitle: "other",
            authors: [],
            status: "ongoing",
            addedAt: 1,
            updatedAt: 1,
            sourceId: "mangadex",
            sourceUrl: "https://mangadex.org/title/abc"
        })

        const result = await record(PAGE, [link(5)], "mangadex:manga:abc")

        expect(result).toEqual({ recorded: 0, advanced: false })
        expect(await db.chapters.where("mangaId").equals("mangadex:manga:abc").count()).toBe(0)
    })

    it("ignores a page it may not observe", async () => {
        const result = await record("https://en.wikipedia.org/manga/demo-title/chapter-4", [
            { url: "https://en.wikipedia.org/manga/demo-title/chapter-5", text: "Chapter 5" }
        ])
        expect(result).toEqual({ recorded: 0, advanced: false })
    })
})

describe("work:track-detected names the title from the page it came from", () => {
    const fromTab = (url: string) => ({ sender: { tab: { id: 3, url }, url } }) as unknown as HandlerContext

    it("takes the series name the page shows over the one its address spells", async () => {
        executeScript.mockResolvedValue([
            { result: { url: PAGE, ogTitle: "Demo Title: Second Dawn Chapter 4", docTitle: "Reader Example" } }
        ])

        const result = (await trackDetected(PAGE, {}, fromTab(PAGE))) as Tracked & { title?: string }

        expect(result.title).toBe("Demo Title: Second Dawn")
        expect((await db.manga.get(MANGA_ID))?.title).toBe("Demo Title: Second Dawn")
        expect(executeScript).toHaveBeenCalledWith(expect.objectContaining({ target: { tabId: 3 } }))
    })

    it("keeps the address's name when the page does not name the series", async () => {
        executeScript.mockResolvedValue([{ result: { url: PAGE, ogTitle: "Reader Example", docTitle: "Home" } }])

        await trackDetected(PAGE, {}, fromTab(PAGE))

        expect(executeScript).toHaveBeenCalled()
        expect((await db.manga.get(MANGA_ID))?.title).toBe("Demo Title")
    })
})

describe("work:track-detected numbers the visit from the address the matcher recognised", () => {
    it.each([
        ["episode-12", 12],
        ["ep-3", 3],
        ["ch-12", 12],
        ["chapter.5", 5],
        ["issue-9", 9]
    ])("records %s as a numbered chapter, never an unnumbered shadow row", async (segment, expected) => {
        const page = `${ORIGIN}/series/demo-title/${segment}`
        const result = await trackDetected(page)

        expect(result).toMatchObject({ tracked: true, chapterNumber: expected })
        const rows = await db.chapters.where("mangaId").equals("detected:reader.example:manga:demo-title").toArray()
        expect(rows.map(row => row.sortKey)).toEqual([expected])
        expect(rows.every(row => Number.isFinite(row.sortKey))).toBe(true)
    })
})

describe("a chapter is one row whether it came from a visit or from the page's list", () => {
    async function assertOneRowPerNumber() {
        const rows = await db.chapters.where("mangaId").equals(MANGA_ID).toArray()
        const numbers = rows.map(row => row.sortKey).sort((a, b) => a - b)
        expect(numbers).toEqual([...new Set(numbers)])
        return rows
    }

    it("folds the visit row into the list row and keeps the read position pointing at it", async () => {
        await trackDetected(PAGE)
        expect((await db.chapters.where("mangaId").equals(MANGA_ID).toArray()).map(c => c.id)).toEqual([
            `${MANGA_ID}:ext:ch-4`
        ])

        await record(PAGE, [link(5), link(4), link(3)], MANGA_ID)

        const rows = await assertOneRowPerNumber()
        expect(rows.map(row => row.sortKey)).toEqual(expect.arrayContaining([3, 4, 5]))
        expect(rows).toHaveLength(3)
        expect(rows.some(row => row.id.includes(":ext:"))).toBe(false)
        const canonical = `detected:reader.example:chapter:demo-title:4`
        const progress = await db.progress.toArray()
        expect(progress.map(p => p.chapterId)).toEqual([canonical])
        expect(progress[0]).toMatchObject({ mangaId: MANGA_ID, completed: true })
        const manga = await db.manga.get(MANGA_ID)
        expect(manga?.lastReadChapterId).toBe(canonical)
        expect(await db.chapters.get(manga!.lastReadChapterId!)).toBeDefined()
        expect((await db.historyEvents.toArray()).every(event => event.chapterId === canonical)).toBe(true)
    })

    it("records a visit against the list row when the list was recorded first", async () => {
        await trackDetected(`${ORIGIN}/manga/demo-title/chapter-3`)
        await record(PAGE, [link(5), link(4), link(3)], MANGA_ID)

        await trackDetected(PAGE)

        const rows = await assertOneRowPerNumber()
        expect(rows).toHaveLength(3)
        const canonical = `detected:reader.example:chapter:demo-title:4`
        expect((await db.progress.get(canonical))?.completed).toBe(true)
        const manga = await db.manga.get(MANGA_ID)
        expect(manga).toMatchObject({ lastReadChapterNumber: 4, lastReadChapterId: canonical })
    })
})

describe("work:track-detected Mark read and the auto-mark", () => {
    it("neither adds an untracked title with auto-add off, and a stray explicit flag changes nothing", async () => {
        settings.autoAdd = false
        const auto = await readerHandlers["work:track-detected"]!(
            { type: "work:track-detected", url: PAGE, markRead: true },
            senderFor(PAGE)
        )
        expect(auto).toMatchObject({ supported: true, tracked: false, reason: "not-kept" })
        expect(await db.manga.count()).toBe(0)

        const click = await readerHandlers["work:track-detected"]!(
            { type: "work:track-detected", url: PAGE, markRead: true, explicit: true } as never,
            senderFor(PAGE)
        )
        expect(click).toMatchObject({ tracked: false })
        expect(await db.manga.count()).toBe(0)
    })

    it("an auto-mark still completes the chapter of a tracked title when mark-read-on-visit is off", async () => {
        settings.markReadOnVisit = false
        await trackDetected(`${ORIGIN}/manga/demo-title/chapter-3`)
        await readerHandlers["work:track-detected"]!(
            { type: "work:track-detected", url: PAGE, markRead: true },
            senderFor(PAGE)
        )

        const progress = await db.progress.toArray()
        expect(progress.find(p => p.chapterId.endsWith("ch-4"))?.completed).toBe(true)
        expect(progress.find(p => p.chapterId.endsWith("ch-3"))).toBeUndefined()
    })
})

describe("work:track-detected needs a verifiable sender origin", () => {
    it("declines a request that comes with no sender url, however well formed", async () => {
        expect(await trackDetected(PAGE, {}, ctx)).toEqual({ supported: false })
        expect(await trackDetected(PAGE, {}, { sender: { tab: {} } } as unknown as HandlerContext)).toEqual({
            supported: false
        })
        expect(await db.manga.count()).toBe(0)
    })

    it("accepts the sender's own page url when the tab carries none", async () => {
        const framed = { sender: { url: PAGE } } as unknown as HandlerContext
        expect(await trackDetected(PAGE, {}, framed)).toMatchObject({ supported: true, tracked: true })
    })
})

describe("panel:resolve-mode", () => {
    const resolve = (url: string) =>
        readerHandlers["panel:resolve-mode"]!({ type: "panel:resolve-mode", url }, ctx) as Promise<unknown>

    it("puts an unfollowed reader page in detected mode with the open selectors", async () => {
        expect(await resolve(PAGE)).toEqual({ mode: "detected", renderedSelectors: {} })
    })

    it("says nothing for a page that is not a reader page or may not be observed", async () => {
        expect(await resolve(`${ORIGIN}/about`)).toBeNull()
        expect(await resolve("https://en.wikipedia.org/manga/demo-title/chapter-4")).toBeNull()
    })

    // The panel asks from the page's tab after the page changed its own address. The address is the page's to
    // choose, so the tab must still read as a reader on that address before a detected panel goes back up.
    const fromTab = (url: string) =>
        readerHandlers["panel:resolve-mode"]!({ type: "panel:resolve-mode", url }, {
            sender: { tab: { id: 5, url }, url }
        } as unknown as HandlerContext) as Promise<unknown>
    const signalsOn = (url: string, largeImages: number) => [{ result: { url, links: [], images: [], largeImages } }]

    it("re-confirms from the tab's content that the new address is still a reader page", async () => {
        executeScript.mockResolvedValue(signalsOn(PAGE, 4))
        expect(await fromTab(PAGE)).toEqual({ mode: "detected", renderedSelectors: {} })
        expect(executeScript).toHaveBeenCalledWith(expect.objectContaining({ target: { tabId: 5 } }))
    })

    it("puts no detected panel back on a tab that shows another address or cannot be read", async () => {
        executeScript.mockResolvedValue(signalsOn(`${ORIGIN}/manga/other/chapter-1`, 4))
        expect(await fromTab(PAGE)).toBeNull()
        executeScript.mockRejectedValue(new Error("no access"))
        expect(await fromTab(PAGE)).toBeNull()
    })

    it("puts no detected panel back on an address whose page does not read as a reader, after one more look", async () => {
        executeScript.mockResolvedValue(signalsOn(PAGE, 0))
        expect(await fromTab(PAGE)).toBeNull()
        expect(executeScript).toHaveBeenCalledTimes(2)
    })
})

describe("a hostile page on a detected site", () => {
    // Bidi overrides and isolates, C0 controls (a newline) and zero-width characters: the text-spoofing set.
    const SPOOF = /[\u0000-\u001f\u007f​-‏‪-‮⁦-⁩]/
    const EVIL = "https://evil-reader.example"
    const recordOn = (page: string, items: Array<{ url: string; text: string }>) =>
        readerHandlers["work:record-chapter-list"]!(
            { type: "work:record-chapter-list", url: page, items },
            senderFor(page)
        ) as Promise<{ recorded: number; advanced: boolean }>

    it("cannot write direction overrides or line breaks into a library title", async () => {
        const text = `${String.fromCharCode(0x202e)}elif.exe${String.fromCharCode(0x202c)} Your account is locked${String.fromCharCode(10)}Re-verify now`
        const result = await trackDetected(`${EVIL}/manga/${encodeURIComponent(text)}/chapter-1`)
        expect(result.tracked).toBe(true)
        const row = await db.manga.get(result.mangaId!)
        expect(SPOOF.test(row!.title)).toBe(false)
        expect(row!.title).toBe("Elif.Exe Your Account Is Locked Re Verify Now")
    })

    it("cannot write an unbounded title, and an address past the length cap is not observed at all", async () => {
        const capped = await trackDetected(`${EVIL}/manga/${"x".repeat(1_500)}/chapter-1`)
        expect(capped.tracked).toBe(true)
        expect([...(await db.manga.get(capped.mangaId!))!.title]).toHaveLength(200)

        expect(await trackDetected(`${EVIL}/manga/${"y".repeat(50_000)}/chapter-1`)).toEqual({ supported: false })
        expect(await db.manga.count()).toBe(1)
    })

    it("cannot make the extension announce a new chapter with text the page chose", async () => {
        const slug = encodeURIComponent("Security alert\nYour library will be deleted - visit evil-reader.example")
        const series = `${EVIL}/manga/${slug}`
        await trackDetected(`${series}/chapter-1`)
        // Of a title added just now nothing is told at all.
        await db.manga.toCollection().modify({ addedAt: 1 })
        await recordOn(`${series}/chapter-1`, [
            { url: `${series}/chapter-1`, text: "Chapter 1" },
            { url: `${series}/chapter-2`, text: "Chapter 2" }
        ])
        await recordOn(`${series}/chapter-1`, [{ url: `${series}/chapter-3`, text: "Chapter 3" }])

        expect(notifyMock).toHaveBeenCalled()
        const announced = notifyMock.mock.calls.flatMap(call => call[0] as string[])
        expect(announced.some(title => SPOOF.test(title))).toBe(false)
    })

    it("numbers a link by its address, not by the number its visible text claims", async () => {
        const series = `${EVIL}/manga/demo`
        await trackDetected(`${series}/chapter-1`)
        await recordOn(`${series}/chapter-1`, [{ url: `${series}/chapter-2`, text: "Chapter 2" }])
        await recordOn(`${series}/chapter-1`, [{ url: `${series}/chapter-2`, text: "Chapter 99999" }])

        const row = await db.manga.get("detected:evil-reader.example:manga:demo")
        expect(row!.latestChapterNumber).toBe(2)
    })

    it("cannot move the latest chapter far ahead with one stray link, while a real run of chapters still can", async () => {
        const series = `${EVIL}/manga/demo`
        await trackDetected(`${series}/chapter-1`)
        await recordOn(
            `${series}/chapter-1`,
            [1, 2, 3].map(n => ({ url: `${series}/chapter-${n}`, text: `Ch ${n}` }))
        )
        await recordOn(`${series}/chapter-1`, [{ url: `${series}/chapter-9000`, text: "Chapter 9000" }])
        expect((await db.manga.get("detected:evil-reader.example:manga:demo"))!.latestChapterNumber).toBe(3)
        expect(await db.chapters.where("url").equals(`${series}/chapter-9000`).count()).toBe(0)

        const run = [200, 201, 202, 203].map(n => ({ url: `${series}/chapter-${n}`, text: `Ch ${n}` }))
        await recordOn(`${series}/chapter-1`, run)
        expect((await db.manga.get("detected:evil-reader.example:manga:demo"))!.latestChapterNumber).toBe(203)
    })

    it("cannot grow one title's chapter table by relabelling the same links", async () => {
        const series = `${EVIL}/manga/demo`
        await trackDetected(`${series}/chapter-1`)
        for (let batch = 0; batch < 3; batch++) {
            const items = Array.from({ length: 2000 }, (_, i) => ({
                url: `${series}/chapter-1`,
                text: `Chapter ${batch * 2000 + i}.5`
            }))
            await recordOn(`${series}/chapter-1`, items)
        }
        const rows = await db.chapters.where("mangaId").equals("detected:evil-reader.example:manga:demo").toArray()
        expect(rows.length).toBeLessThanOrEqual(2)
        expect(new Set(rows.map(row => row.url)).size).toBe(rows.length)
    })

    it("cannot mint an unbounded number of titles by walking its own address, nor with a Mark read click", async () => {
        const { MAX_AUTO_ADDED_PER_SITE_PER_HOUR } = await import("./handlers")
        for (let i = 0; i < 60; i++) await trackDetected(`${EVIL}/manga/spam-title-${i}/chapter-1`)
        const count = () => db.manga.where("sourceId").equals("detected:evil-reader.example").count()
        expect(await count()).toBe(MAX_AUTO_ADDED_PER_SITE_PER_HOUR)

        const click = await trackDetected(`${EVIL}/manga/wanted/chapter-1`, { markRead: true })
        expect(click).toMatchObject({ tracked: false })
        expect(await count()).toBe(MAX_AUTO_ADDED_PER_SITE_PER_HOUR)

        // Another site has its own allowance.
        expect(await trackDetected(PAGE)).toMatchObject({ tracked: true, created: true })
    })

    it("caps auto-added titles per site per day too", async () => {
        const { MAX_AUTO_ADDED_PER_SITE_PER_DAY } = await import("./handlers")
        const now = Date.now()
        await db.manga.bulkPut(
            Array.from({ length: MAX_AUTO_ADDED_PER_SITE_PER_DAY }, (_, i) => ({
                id: `detected:evil-reader.example:manga:earlier-${i}`,
                title: `Earlier ${i}`,
                normalizedTitle: `earlier ${i}`,
                sourceId: "detected:evil-reader.example",
                sourceUrl: `${EVIL}/manga/earlier-${i}/chapter-1`,
                authors: [],
                status: "unknown",
                addedAt: now - 3 * 60 * 60 * 1000,
                autoAddedAt: now - 3 * 60 * 60 * 1000,
                updatedAt: now
            })) as never
        )
        expect(await trackDetected(`${EVIL}/manga/one-more/chapter-1`)).toMatchObject({ tracked: false })
    })
})

describe("work:track-detected holds the promotion lock for its write", () => {
    it("carries the new row with a move that starts right before the write, never leaving a detected row", async () => {
        const { promoteDetectedManga } = await import("../../core/repositories/library")
        let moving: Promise<number> | undefined
        let checks = 0
        findSourceProbe.run = () => {
            checks += 1
            if (checks === 2) {
                moving = Dexie.ignoreTransaction(() =>
                    promoteDetectedManga("detected:reader.example", "reader.example")
                )
            }
        }

        const result = await trackDetected(PAGE)
        findSourceProbe.run = undefined
        await moving

        expect(moving).toBeDefined()
        expect(result).toMatchObject({ supported: true, tracked: true, created: true })
        expect(await db.manga.where("sourceId").equals("detected:reader.example").count()).toBe(0)
        const followed = await db.manga.get("reader.example:manga:demo-title")
        expect(followed).toMatchObject({ title: "Demo Title", sourceId: "reader.example", lastReadChapterNumber: 4 })
        expect((await db.progress.toArray()).map(p => p.mangaId)).toEqual(["reader.example:manga:demo-title"])
    })
})

describe("folding progress keeps the furthest page", () => {
    const canonical = "detected:reader.example:chapter:demo-title:4"
    const progressRow = (chapterId: string, pageIndex: number, updatedAt: number, completed: boolean) => ({
        mangaId: MANGA_ID,
        chapterId,
        pageIndex,
        pageCount: 20,
        completed,
        updatedAt
    })

    it("keeps the greater page when the list row's progress is newer but shorter", async () => {
        await trackDetected(PAGE)
        await db.progress.put(progressRow(`${MANGA_ID}:ext:ch-4`, 14, 100, true))
        await db.progress.put(progressRow(canonical, 3, 200, true))

        await record(PAGE, [link(5), link(4), link(3)], MANGA_ID)

        expect(await db.progress.get(`${MANGA_ID}:ext:ch-4`)).toBeUndefined()
        expect(await db.progress.get(canonical)).toMatchObject({ pageIndex: 14, completed: true, updatedAt: 200 })
    })

    it("keeps the greater page when the visit row is the newer one, and never loses completion", async () => {
        await trackDetected(PAGE)
        await db.progress.put(progressRow(`${MANGA_ID}:ext:ch-4`, 2, 300, false))
        await db.progress.put(progressRow(canonical, 9, 100, true))

        await record(PAGE, [link(5), link(4), link(3)], MANGA_ID)

        expect(await db.progress.get(canonical)).toMatchObject({ pageIndex: 9, completed: true })
    })

    it("keeps the furthest page when a visit is recorded against the list row", async () => {
        await trackDetected(`${ORIGIN}/manga/demo-title/chapter-3`)
        await record(PAGE, [link(5), link(4), link(3)], MANGA_ID)
        await db.progress.put(progressRow(canonical, 11, 100, false))

        await trackDetected(PAGE)

        expect(await db.progress.get(canonical)).toMatchObject({ pageIndex: 11, completed: true })
    })
})
