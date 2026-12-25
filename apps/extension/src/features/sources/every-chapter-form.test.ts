import "fake-indexeddb/auto"
import { sourceRegistry } from "@amr/sources"
import { addressNumberText, type CaptureSignals, type SiteProfile } from "@amr/source-engine"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { HandlerContext } from "../../background/handler-types"
import { db } from "../../core/db/database"
import { skipPauses } from "../../test-support/skip-pauses"

// The pause an update check takes after each title.
skipPauses(2000)
const clock = Date.now

// One site whose chapters differ in form, added now or by 0.35.3, read and checked with the real engine.

const captureTabSignalsMock = vi.fn()
vi.mock("./arch-sources", async importOriginal => ({
    ...(await importOriginal<typeof import("./arch-sources")>()),
    captureTabSignals: (...args: unknown[]) => captureTabSignalsMock(...args)
}))
vi.mock("../updates/chapter-cache", async importOriginal => ({
    ...(await importOriginal<typeof import("../updates/chapter-cache")>()),
    scheduleChapterListRefresh: vi.fn()
}))
vi.mock("../../settings", () => ({
    getSettings: async () => ({ language: "en", autoAdd: true, markReadOnVisit: true })
}))
const notifyNewChaptersMock = vi.fn()
vi.mock("../updates/notifications", () => ({
    notifyNewChapters: (...args: unknown[]) => notifyNewChaptersMock(...args)
}))
let rendered: string[] | undefined
// The words of a link, where they are more than "read", or of each link to the same chapter.
let texts: Record<string, string | string[]> = {}
const linksTo = (ending: string) =>
    [texts[ending] ?? "read"].flat().map(words => `<a href="/manga/demo-title/${ending}">${words}</a>`)
const rowsOf = (endings: string[]) => `<title>Demo Title</title>${endings.flatMap(linksTo).join("")}`
vi.mock("./tab-fetch", () => ({
    fetchChapterHtmlViaTab: async () => (rendered ? rowsOf(rendered) : Promise.reject(new Error("no tab")))
}))
vi.mock("../on-page/panel-injection", () => ({ injectPanelForTab: vi.fn(async () => true) }))

const storage = new Map<string, unknown>()
const tabs = { get: vi.fn(), query: vi.fn() }
vi.stubGlobal("browser", {
    permissions: {
        getAll: async () => ({ origins: [] }),
        contains: async () => true,
        request: async () => true,
        remove: async () => true
    },
    tabs,
    runtime: { getURL: (p: string) => `chrome-extension://amr-id/${p}` },
    action: { setBadgeBackgroundColor: async () => undefined, setBadgeText: async () => undefined },
    storage: {
        local: {
            get: async (key: string) => (storage.has(key) ? { [key]: storage.get(key) } : {}),
            set: async (items: Record<string, unknown>) => {
                for (const [key, value] of Object.entries(items)) storage.set(key, value)
            },
            remove: async (key: string) => void storage.delete(key)
        }
    }
})

const { addSourceHandlers, deriveSeedListOnVisit } = await import("./add-source-handlers")
const { captureChapter } = await import("../on-page/capture")
const { checkUpdates } = await import("../updates/handlers")
const { beginUserSourcesInit } = await import("../../background/user-sources-ready")
const { deleteImportedProfile, resyncStoredArchProfiles, updateModeOf } = await import("./arch-sources")
const { dataSyncSettingsHandlers } = await import("../data-sync/data-sync-settings-handlers")
const { createBackup } = await import("../../core/repositories/backups")

const HOST = "reader.example"
const TITLE = `${HOST}:manga:demo-title`
const at = (ending: string, series = "demo-title") => `https://${HOST}/manga/${series}/${ending}`
const fromPopup = { sender: { url: "chrome-extension://amr-id/popup.html" } } as unknown as HandlerContext

let published: string[] = []
// Only ever moves forward: the response cache every source has outlives a test.
let now = Date.now()

const signalsOf = (url: string) =>
    ({
        url,
        ogTitle: "Demo Title | Example Reader",
        ogSiteName: "Example Reader",
        links: [],
        images: [],
        largeImages: 5,
        readerContainer: true
    }) as unknown as CaptureSignals

function showing(url: string): void {
    tabs.get.mockResolvedValue({ id: 7, url })
    tabs.query.mockResolvedValue([{ id: 7, url }])
    captureTabSignalsMock.mockResolvedValue(signalsOf(url))
}

async function add(url: string): Promise<void> {
    showing(url)
    const request = { type: "source:add-from-tab" as const, url, tabId: 7 }
    expect(await addSourceHandlers["source:add-from-tab"]!(request, fromPopup)).toMatchObject({ ok: true })
}

// The row 0.35.3 left for a site added from a chapter with this after its number.
const NUMBER_0353 = "[0-9]{1,6}(?:[._-][0-9]{1,6})?"
const VOLUME_0353 = "(?:[vV](?:ol|olume)?[-_.]?[0-9]{1,4}/)?"
async function addedIn0353(rest: string, extra: Partial<SiteProfile> = {}): Promise<SiteProfile> {
    await add(at("chapter-1"))
    const { profile } = (await db.archProfiles.get(HOST))! as { profile: SiteProfile }
    const chapter = (series: string, group: string) =>
        `/manga/${series}/${VOLUME_0353}chapter-(${group}${NUMBER_0353})${rest}/?`
    const old: SiteProfile = {
        ...profile,
        match: { ...profile.match, chapter: `^${chapter("([^/]+)", "")}$` },
        list: {
            itemPattern: `href=["'](?<chapterUrl>(?:(?:https?:)?//[^"'/]+)?${chapter("{slug}", "?<chapterNumber>")})["']`
        },
        ...extra
    }
    await db.archProfiles.put({ id: HOST, profile: old, importedAt: 1, origin: "user" })
    return old
}

async function check(): Promise<void> {
    now += 60 * 60 * 1000
    await checkUpdates()
}

const title = (id = TITLE) => db.manga.get(id)
const numbers = async () =>
    [...new Set((await db.chapters.where("mangaId").equals(TITLE).toArray()).map(row => row.sortKey))].sort(
        (a, b) => a - b
    )
const announced = () => notifyNewChaptersMock.mock.calls.filter(([titles]) => (titles as string[]).length > 0).length

const reads = (ending: string) => sourceRegistry.get(HOST)!.match(new URL(at(ending))) === "chapter"
const plain = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `chapter-${from + i}`)

beforeEach(async () => {
    vi.clearAllMocks()
    storage.clear()
    now += 60 * 60 * 1000
    const started = clock()
    // Moves on by the pauses the check takes, which it waits for by the clock.
    vi.spyOn(Date, "now").mockImplementation(() => now + clock() - started)
    beginUserSourcesInit(async () => undefined)
    sourceRegistry.unregister(HOST)
    await Promise.all([
        db.archProfiles.clear(),
        db.manga.clear(),
        db.chapters.clear(),
        db.progress.clear(),
        db.historyEvents.clear(),
        db.sourceLinks.clear()
    ])
    rendered = undefined
    texts = {}
    published = ["chapter-1", "chapter-2", "chapter-2-5", "chapter-3-the-storm", "chapter-4-part-2", "chapter-5"]
    vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
            const found = new URL(url).pathname === "/manga/demo-title"
            const response = new Response(found ? rowsOf(published) : "gone", {
                status: found ? 200 : 404
            })
            return Object.defineProperty(response, "url", { value: url })
        })
    )
})

afterEach(() => {
    vi.restoreAllMocks()
})

const LISTED = [1, 2, 2.5, 3, 4.2, 5]
// Every stored chapter, and whether it was read.
const chapters = async () => {
    const marks = new Set((await db.progress.toArray()).flatMap(row => (row.completed ? [row.chapterId] : [])))
    const rows = (await db.chapters.toArray()).sort((a, b) => a.sortKey - b.sortKey)
    return rows.map(({ id, url, sortKey }) => [sortKey, url.split("/").pop(), marks.has(id)])
}

describe("a site added from any form of chapter", () => {
    it.each(["chapter-2", "chapter-2-5", "chapter-3-the-storm", "chapter-4-part-2"])(
        "%s: reads on, lists the rest and announces a new titled chapter once",
        async from => {
            await add(at(from))
            await captureChapter(at(from))
            await captureChapter(at("chapter-4-part-2"))
            await captureChapter(at("chapter-3-the-storm", "other-title"))
            expect(await title()).toMatchObject({ lastReadChapterNumber: 4.2 })
            expect(await title(`${HOST}:manga:other-title`)).toMatchObject({ lastReadChapterNumber: 3 })
            await check()
            expect(await numbers()).toEqual(LISTED)
            notifyNewChaptersMock.mockClear()
            published.push("chapter-6-the-calm")
            await check()
            await check()
            expect(await title()).toMatchObject({ latestChapterNumber: 6 })
            expect(announced()).toBe(1)
        }
    )

    it("a later page of the chapter: reads and lists the next ones", async () => {
        published = published.map(ending => `${ending}/1`)
        await add(at("chapter-2/3"))
        expect(updateModeOf(HOST)).toBe("auto")
        await captureChapter(at("chapter-2/3"))
        await captureChapter(at("chapter-3-the-storm/1"))
        expect(await title()).toMatchObject({ lastReadChapterNumber: 3 })
        await check()
        expect(await numbers()).toEqual(LISTED)
    })

    it.each(["chapter-2", "chapter-2-5", "chapter-3-the-storm"])(
        "%s, whose list links end in .html: is checked for new chapters",
        async from => {
            published = published.map(ending => `${ending}.html`)
            await add(at(from))
            expect(updateModeOf(HOST)).toBe("auto")
            await captureChapter(at(from))
            await captureChapter(at("chapter-5.html"))
            expect(await title()).toMatchObject({ lastReadChapterNumber: 5 })
            await check()
            expect(await numbers()).toEqual(LISTED)
            expect(await db.chapters.count()).toBe(LISTED.length)
            notifyNewChaptersMock.mockClear()
            published.push("chapter-6.html")
            await check()
            expect(announced()).toBe(1)
        }
    )

    it("whose plain page links one chapter in a page file is read from the rendered page", async () => {
        rendered = published
        published = ["chapter-1.html"]
        await add(at("chapter-5"))
        await captureChapter(at("chapter-5"))
        await check()
        expect(await numbers()).toEqual(LISTED)
        notifyNewChaptersMock.mockClear()
        rendered = [...rendered, "chapter-6"]
        now += 4 * 60 * 60 * 1000
        await check()
        expect(await numbers()).toEqual([...LISTED, 6])
        expect(announced()).toBe(1)
    })

    it.each(["chapter-9-comments.html", "chapter-9.jpg", "chapter-9.html/2"])(
        "a page that only links to %s has no list",
        async ending => {
            published = [ending]
            await add(at("chapter-2"))
            expect(updateModeOf(HOST)).toBe("on-visit")
        }
    )
})

describe("a site 0.35.3 added", () => {
    it.each(["", "-the-storm", "-part-2"])("from a chapter ending in '%s' reads and lists every form", async rest => {
        const old = await addedIn0353(rest)
        await resyncStoredArchProfiles()
        await captureChapter(at("chapter-3-the-storm"))
        await captureChapter(at("chapter-4-part-2"))
        expect(await title()).toMatchObject({ lastReadChapterNumber: 4.2 })
        await check()
        expect(await numbers()).toEqual(LISTED)
        expect((await db.archProfiles.get(HOST))!.profile).toEqual(old)
    })

    it("does not announce older chapters it now sees for the first time", async () => {
        published = ["chapter-1", "chapter-2", "chapter-5"]
        await addedIn0353("")
        await resyncStoredArchProfiles()
        await captureChapter(at("chapter-5"))
        await check()
        notifyNewChaptersMock.mockClear()
        published.push("chapter-3-the-storm", "chapter-4-part-2")
        await check()
        expect(await numbers()).toEqual([1, 2, 3, 4.2, 5])
        expect(announced()).toBe(0)
        expect(await title()).toMatchObject({ lastReadChapterNumber: 5, latestChapterNumber: 5 })
    })

    it("on a later page gets its list back on a visit to any chapter", async () => {
        await addedIn0353("/3", { listSource: "on-visit" })
        await resyncStoredArchProfiles()
        expect(updateModeOf(HOST)).toBe("on-visit")
        const open = at("chapter-5/1")
        await captureChapter(open)
        expect(await title()).toMatchObject({ lastReadChapterNumber: 5 })
        showing(open)
        await deriveSeedListOnVisit(7, open)
        expect(updateModeOf(HOST)).toBe("auto")
        await resyncStoredArchProfiles()
        await check()
        expect(await numbers()).toEqual(LISTED)
        await captureChapter(at("chapter-1/3"))
        expect(await title()).toMatchObject({ lastReadChapterNumber: 5 })
    })

    it("that a script lists, with one old link in .html on its plain page, is still read from the tab", async () => {
        await addedIn0353("", { listSource: "tab" })
        rendered = published
        published = ["chapter-1.html"]
        await resyncStoredArchProfiles()
        await captureChapter(at("chapter-5"))
        await check()
        expect(await numbers()).toEqual(LISTED)
    })

    it("that lists its chapters in .html gets its list on a visit", async () => {
        await addedIn0353("", { listSource: "on-visit" })
        published = published.map(ending => `${ending}.html`)
        await resyncStoredArchProfiles()
        expect(updateModeOf(HOST)).toBe("on-visit")
        const open = at("chapter-5")
        await captureChapter(open)
        showing(open)
        await deriveSeedListOnVisit(7, open)
        expect(updateModeOf(HOST)).toBe("auto")
        await resyncStoredArchProfiles()
        await check()
        expect(await numbers()).toEqual(LISTED)
        expect(await title()).toMatchObject({ lastReadChapterNumber: 5 })
    })

    it("still reads every form after a visit repaired its list", async () => {
        await addedIn0353("-the-storm")
        await resyncStoredArchProfiles()
        storage.set("profileHealth", {
            [HOST]: { state: "degraded", badRuns: 2, lastRunAt: now - 1, degradedSince: now - 1 }
        })
        const open = at("chapter-3-the-storm")
        showing(open)
        await deriveSeedListOnVisit(7, open)
        expect((await db.archProfiles.get(HOST))!.previousProfile).toBeDefined()
        await captureChapter(at("chapter-5"))
        expect(await title()).toMatchObject({ lastReadChapterNumber: 5 })
    })

    // "vf" is the site's own ending when it follows more than one chapter, and then says that 12-5 is a half chapter.
    describe("from a chapter ending in words that could be the site's", () => {
        const HALF = "/manga/demo-title/chapter-12-5-vf"
        const stored = (ending: string) =>
            db.chapters.put({
                id: `${HOST}:chapter:demo-title:${ending}`,
                mangaId: TITLE,
                sourceId: HOST,
                title: ending,
                url: at(ending),
                sortKey: Number(/\d+/.exec(ending)![0])
            })
        it("keeps the ending after two chapters with it", async () => {
            const { match } = await addedIn0353("-vf")
            await stored("chapter-11-vf")
            await stored("chapter-12-vf")
            await resyncStoredArchProfiles()
            expect([reads("chapter-13-vf"), reads("chapter-13-the-storm")]).toEqual([true, false])
            expect(sourceRegistry.get(HOST)!.chapterNumberOf!(new URL(at("chapter-12-5-vf")))).toBe(
                Number(addressNumberText(match.chapter!, HALF))
            )
        })

        it("takes it for a title after one", async () => {
            await addedIn0353("-vf")
            await stored("chapter-12-vf")
            await stored("chapter-11-the-storm")
            await resyncStoredArchProfiles()
            expect([reads("chapter-13-vf"), reads("chapter-13-the-storm")]).toEqual([true, true])
        })

        describe("which is judged once and remembered", () => {
            const MEMORY = "chapterFormsOpened"
            const OTHER = "other.example"

            it.each(["get", "set"] as const)("works as before when storage fails to %s it", async method => {
                await addedIn0353("-vf")
                await stored("chapter-11-vf")
                storage.set(MEMORY, [OTHER])
                sourceRegistry.unregister(HOST)
                const { local } = browser.storage
                const working = local[method] as (arg: unknown) => Promise<unknown>
                vi.spyOn(local, method).mockImplementation(async (arg: unknown) => {
                    if (arg === MEMORY || Object.hasOwn(Object(arg), MEMORY)) throw new Error("storage failed")
                    return working(arg)
                })
                await resyncStoredArchProfiles()
                expect([reads("chapter-13-vf"), reads("chapter-13")]).toEqual([true, true])
                expect(storage.get(MEMORY)).toEqual([OTHER])
            })

            it("until the site is removed", async () => {
                await addedIn0353("-vf")
                await stored("chapter-11-vf")
                storage.set(MEMORY, [OTHER])
                await resyncStoredArchProfiles()
                expect(storage.get(MEMORY)).toEqual([OTHER, HOST])
                await deleteImportedProfile(HOST)
                expect(storage.get(MEMORY)).toEqual([OTHER])
            })

            it("until a backup that knows more chapters is restored", async () => {
                await addedIn0353("-vf")
                await resyncStoredArchProfiles()
                await captureChapter(at("chapter-11-vf"))
                await stored("chapter-12-vf")
                const id = await createBackup("auto")
                await db.chapters.delete(`${HOST}:chapter:demo-title:chapter-12-vf`)
                await resyncStoredArchProfiles()
                expect(storage.get(MEMORY)).toEqual([HOST])
                expect(reads("chapter-13")).toBe(true)
                await dataSyncSettingsHandlers["data:backup:restore"]!({ type: "data:backup:restore", id }, fromPopup)
                expect([reads("chapter-13-vf"), reads("chapter-13")]).toEqual([true, false])
                expect(storage.get(MEMORY)).toEqual([])
            })
        })

        it("does not keep a part for one", async () => {
            await addedIn0353("-part-2")
            await stored("chapter-11-part-2")
            await stored("chapter-12-part-2")
            await resyncStoredArchProfiles()
            expect(reads("chapter-13")).toBe(true)
        })
    })
})

describe("a site that writes chapter 3 as 003 and ends every address in the same words", () => {
    const ALL = ["001", "002", "003", "003-5", "004", "005"].map(number => `chapter-${number}-vf`)
    const right = (read: string[], listed = ALL) =>
        ALL.flatMap((ending, i) =>
            listed.includes(ending) ? [[[1, 2, 3, 3.5, 4, 5][i], ending, read.includes(ending)]] : []
        )

    it.each(["with", "without"])("reads a half chapter as itself, %s a list on its series page", async list => {
        published = list === "with" ? ALL : []
        await add(at(ALL[0]!))
        const opened = ALL.slice(0, 4)
        for (const ending of opened) await captureChapter(at(ending))
        expect(await title()).toMatchObject({ lastReadChapterNumber: 3.5 })
        expect(await chapters()).toEqual(right(opened, opened))
        await check()
        expect(await chapters()).toEqual(right(opened, list === "with" ? ALL : opened))
    })

    it("files a half chapter opened too early under its own number once two others show the ending", async () => {
        published = []
        await add(at("chapter-3-vf"))
        await captureChapter(at("chapter-3-vf"))
        await captureChapter(at("chapter-4-5-vf"))
        await captureChapter(at("chapter-2-vf"))
        const read = [
            [2, "chapter-2-vf", true],
            [3, "chapter-3-vf", true],
            [4.5, "chapter-4-5-vf", true]
        ]
        expect(await chapters()).toEqual(read)
        expect(await title()).toMatchObject({ lastReadChapterNumber: 4.5 })
        const half = (await db.chapters.toArray()).find(row => row.sortKey === 4.5)!
        expect((await title())!.lastReadChapterId).toBe(half.id)
        expect(await db.historyEvents.where("chapterId").equals(half.id).count()).toBeGreaterThan(0)
        await check()
        expect(await chapters()).toEqual(read)
    })

    it("keeps chapter 4 when what follows it is only its title", async () => {
        published = []
        await add(at("chapter-3-the-storm"))
        for (const ending of ["3-the-storm", "4-2-years-later", "5-home", "6"])
            await captureChapter(at(`chapter-${ending}`))
        expect((await chapters()).map(([number]) => number)).toEqual([3, 4, 5, 6])
    })

    // 0.35.3 wrote the half as "003.5" in its id. The first check after the update wrote "3.5" beside it.
    it.each([
        ["0.35.3", ["003.5"]],
        ["0.35.3 and checked since", ["003.5", "3.5"]]
    ])("keeps one row for a half read before the first list by %s", async (_, texts) => {
        await addedIn0353("-vf")
        published = ALL
        await resyncStoredArchProfiles()
        await captureChapter(at(ALL[0]!))
        const [row, mark] = [(await db.chapters.toArray())[0]!, (await db.progress.toArray())[0]!]
        await Promise.all([db.chapters.clear(), db.progress.clear(), db.historyEvents.clear()])
        const idOf = (text: string) => `${HOST}:chapter:demo-title:${text}`
        await db.chapters.bulkPut(
            texts.map(text => ({
                ...row,
                id: idOf(text),
                title: `Ch.${text}`,
                url: at("chapter-003-5-vf"),
                sortKey: 3.5
            }))
        )
        await db.progress.put({ ...mark, chapterId: idOf("003.5") })
        const half = { lastReadChapterId: idOf("003.5"), lastReadChapterNumber: 3.5 }
        await db.manga.update(TITLE, { ...half, latestChapterId: idOf(texts.at(-1)!), latestChapterNumber: 3.5 })

        storage.clear()
        await resyncStoredArchProfiles()
        for (let round = 0; round < 2; round++) {
            await check()
            expect(await chapters()).toEqual(right(["chapter-003-5-vf"]))
        }
        const { lastReadChapterId, lastReadChapterNumber } = (await title())!
        expect(lastReadChapterNumber).toBe(3.5)
        expect(await db.chapters.get(lastReadChapterId!)).toMatchObject({ sortKey: 3.5 })
        await captureChapter(at("chapter-003-5-vf"))
        expect(await chapters()).toEqual(right(["chapter-003-5-vf"]))
    })
})

describe("a site whose list names its chapters, with titles in their addresses", () => {
    const HALF = "chapter-6-5-last-light"
    const NAMES = {
        "chapter-5-end-of-days": "Chapter 5 - End of Days",
        "chapter-6-homecoming": "Chapter 6 - Homecoming",
        [HALF]: `<span class="name">Chapter 6.5</span> - Last Light`,
        "chapter-14-2-years-later": "Chapter 14 - 2 Years Later"
    }
    const ALL = Object.keys(NAMES)
    const listed = (read: string[]) => ALL.map((ending, i) => [[5, 6, 6.5, 14][i], ending, read.includes(ending)])
    beforeEach(() => {
        texts = NAMES
        published = ALL
    })
    // One chapter as an older release or build stored and read it.
    async function filedAs(number: number, ending: string): Promise<void> {
        const id = `${HOST}:chapter:demo-title:${number}`
        const [row, mark, event] = [
            await db.chapters.toArray(),
            await db.progress.toArray(),
            await db.historyEvents.toArray()
        ]
        await Promise.all([db.chapters.clear(), db.progress.clear(), db.historyEvents.clear()])
        await db.chapters.put({ ...row[0]!, id, title: `Ch.${number}`, url: at(ending), sortKey: number })
        await db.progress.put({ ...mark[0]!, chapterId: id })
        await db.historyEvents.put({ ...event[0]!, chapterId: id })
        const known = { chapterId: id, chapterNumber: number }
        await db.manga.update(TITLE, {
            lastReadChapterId: known.chapterId,
            lastReadChapterNumber: known.chapterNumber,
            latestChapterId: known.chapterId,
            latestChapterNumber: known.chapterNumber
        })
    }

    it.each([HALF, ALL[0]!, ALL[3]!])("added from %s, takes the half the list names", async from => {
        await add(at(from))
        await captureChapter(at(from))
        await check()
        expect(await chapters()).toEqual(listed([from]))
        await captureChapter(at(HALF))
        await check()
        expect(await chapters()).toEqual(listed([from, HALF]))
    })

    it.each([
        ["Capítulo 6.5 - Last Light", 6.5],
        ["Kapitel 6,5: Last Light", 6.5],
        [`<b title="new">Cap&#237;tulo</b>&nbsp;<i>6.5</i>`, 6.5],
        ["Chapter 6 - 5 Last Lights", 6],
        ["read", 6]
    ])("a link that says '%s' is chapter %s", async (text, number) => {
        texts = { [HALF]: text }
        published = [ALL[0]!, HALF]
        await add(at(ALL[0]!))
        await captureChapter(at(ALL[0]!))
        await check()
        expect(await chapters()).toContainEqual([number, HALF, false])
    })

    it("keeps the half 0.35.3 filed on a visit before the first check", async () => {
        await addedIn0353("-last-light")
        await resyncStoredArchProfiles()
        await captureChapter(at(HALF))
        await filedAs(6.5, HALF)
        for (let i = 0; i < 2; i++) {
            await captureChapter(at(HALF))
            expect(await chapters()).toEqual([[6.5, HALF, true]])
        }
        await check()
        expect(await chapters()).toEqual(listed([HALF]))
        expect(await title()).toMatchObject({ lastReadChapterNumber: 6.5 })
    })

    it("still takes a title that starts with a number out of the number 0.35.3 gave it, on a visit", async () => {
        await addedIn0353("-years-later")
        await resyncStoredArchProfiles()
        await captureChapter(at(ALL[3]!))
        await filedAs(14.2, ALL[3]!)
        await captureChapter(at(ALL[3]!))
        expect(await chapters()).toEqual([[14, ALL[3], true]])
        await check()
        expect(await chapters()).toEqual(listed([ALL[3]!]))
    })

    it.each([HALF, `${HALF}/3`])("a check puts right a half filed as the whole chapter at %s", async ending => {
        await add(at(ALL[0]!))
        await captureChapter(at(ALL[0]!))
        await filedAs(6, ending)
        await check()
        expect(await chapters()).toEqual(listed([HALF]))
        const half = (await db.chapters.toArray()).find(row => row.sortKey === 6.5)!
        expect(await title()).toMatchObject({ lastReadChapterId: half.id, lastReadChapterNumber: 6.5 })
        expect((await db.historyEvents.toArray()).map(event => event.chapterId)).toEqual([half.id])
    })

    // A picture and a name can each link to a chapter, and "Latest" above the list links to it once more.
    describe("and link to a part more than once", () => {
        const [BEFORE, PART, AFTER, WHOLE] = [
            "chapter-12-the-calm",
            "chapter-13-1-the-gate",
            "chapter-14-the-sea",
            "chapter-13-homecoming"
        ]
        const WORDS = { [BEFORE]: "Chapter 12", [WHOLE]: "Chapter 13 - Homecoming", [AFTER]: "Chapter 14" }
        const PICTURE = `<img src="/thumb.webp" alt="">`
        const NAME = "Chapter 13.1 - The Gate"
        const LINKS = [
            [PICTURE, NAME],
            [NAME, PICTURE],
            ["Latest", PICTURE, NAME]
        ]
        const links = LINKS.flatMap(words => [false, true].map(newestFirst => [words, newestFirst] as const))
        const list = (words: string[], newestFirst: boolean, ...endings: string[]) => {
            texts = { ...WORDS, [PART]: words }
            published = newestFirst ? endings.toReversed() : endings
        }

        it.each(links)("%j, newest first %s: is one new chapter", async (words, newestFirst) => {
            list(words, newestFirst, BEFORE)
            await add(at(BEFORE))
            await captureChapter(at(BEFORE))
            await check()
            notifyNewChaptersMock.mockClear()
            list(words, newestFirst, BEFORE, PART)
            for (let i = 0; i < 2; i++) {
                await check()
                expect(await chapters()).toEqual([
                    [12, BEFORE, true],
                    [13.1, PART, false]
                ])
                expect(await title()).toMatchObject({ latestChapterNumber: 13.1 })
                expect(announced()).toBe(1)
            }
            await captureChapter(at(PART))
            await check()
            expect(await chapters()).toEqual([
                [12, BEFORE, true],
                [13.1, PART, true]
            ])
            expect(await title()).toMatchObject({ lastReadChapterNumber: 13.1, latestChapterNumber: 13.1 })
            expect(announced()).toBe(1)
        })

        it.each(links)("%j, newest first %s: chapter 13 at its own address stays", async (words, newestFirst) => {
            const four = [BEFORE, WHOLE, PART, AFTER] as const
            list(words, newestFirst, ...four)
            await add(at(BEFORE))
            await captureChapter(at(BEFORE))
            await check()
            const right = (...read: string[]) =>
                four.map((ending, i) => [[12, 13, 13.1, 14][i], ending, read.includes(ending)])
            expect(await chapters()).toEqual(right(BEFORE))
            for (const ending of newestFirst ? [PART, WHOLE] : [WHOLE, PART]) await captureChapter(at(ending))
            await check()
            expect(await chapters()).toEqual(right(BEFORE, WHOLE, PART))
        })

        // What a check stored for the page before: 13 alone, or 13 and 13.1, with either of them read or none.
        it.each([
            ["13", [13], undefined],
            ["13, read", [13], 13],
            ["13 and 13.1", [13, 13.1], undefined],
            ["13 and 13.1, the first read", [13, 13.1], 13],
            ["13 and 13.1, the last read", [13, 13.1], 13.1]
        ])("stored as %s: a check leaves one, and it is no new chapter", async (_, stored, read) => {
            list([PICTURE, NAME], true, BEFORE)
            await add(at(BEFORE))
            await captureChapter(at(BEFORE))
            await check()
            const [row, mark] = [(await db.chapters.toArray())[0]!, (await db.progress.toArray())[0]!]
            const idOf = (number: number) => `${HOST}:chapter:demo-title:${number}`
            await db.chapters.bulkPut(
                stored.map(n => ({ ...row, id: idOf(n), title: `Ch.${n}`, url: at(PART), sortKey: n }))
            )
            if (read) await db.progress.put({ ...mark, chapterId: idOf(read) })
            const latest = stored.at(-1)!
            await db.manga.update(TITLE, {
                latestChapterId: idOf(latest),
                latestChapterNumber: latest,
                ...(read && { lastReadChapterId: idOf(read), lastReadChapterNumber: read })
            })
            notifyNewChaptersMock.mockClear()
            list([PICTURE, NAME], true, BEFORE, PART)
            for (let i = 0; i < 2; i++) {
                await check()
                expect(await chapters()).toEqual([
                    [12, BEFORE, true],
                    [13.1, PART, read !== undefined]
                ])
                expect(await title()).toMatchObject({
                    lastReadChapterNumber: read ? 13.1 : 12,
                    latestChapterNumber: 13.1
                })
                expect(announced()).toBe(0)
            }
        })
    })
})

// Every start reads the site from what is stored, and what a check or a visit stored must not change how it is read.
describe("over three rounds of start, check and visit", () => {
    // Publishes, checks and opens the next chapter each round: it is announced once and read.
    async function followsOn(next: number): Promise<void> {
        for (const number of [next, next + 1, next + 2]) {
            await resyncStoredArchProfiles()
            published.push(`chapter-${number}`)
            notifyNewChaptersMock.mockClear()
            await check()
            await check()
            await captureChapter(at(`chapter-${number}`))
            expect(await title()).toMatchObject({ latestChapterNumber: number, lastReadChapterNumber: number })
            expect(announced()).toBe(1)
        }
    }
    async function updatedFrom0353(rest: string, open: string): Promise<SiteProfile> {
        const old = await addedIn0353(rest)
        await resyncStoredArchProfiles()
        await captureChapter(at(open))
        await check()
        return old
    }

    const TITLES = ["-the-storm", "-season-finale", "-special", "-side-story", "-extra", "-epilogue", "-uncensored"]
    it.each(TITLES)("a site 0.35.3 added from a %s chapter, two of them beside plain ones, stays open", async rest => {
        published = [...plain(1, 30), `chapter-12${rest}`, `chapter-20${rest}`]
        const old = await updatedFrom0353(rest, `chapter-12${rest}`)
        await followsOn(31)
        expect((await db.archProfiles.get(HOST))!.profile).toEqual(old)
    })

    it.each(TITLES)("and so with a number of their own for the %s chapters", async rest => {
        published = [...plain(1, 11), `chapter-12${rest}`, ...plain(13, 23), `chapter-24${rest}`, ...plain(25, 30)]
        await updatedFrom0353(rest, `chapter-12${rest}`)
        await followsOn(31)
    })

    it("a title starting with a number, filed as a decimal by 0.35.3, is one chapter", async () => {
        const ending = "chapter-14-2-years-later"
        published = [...plain(1, 13), ending, ...plain(15, 20)]
        await addedIn0353("-years-later")
        await resyncStoredArchProfiles()
        await captureChapter(at(ending))
        const row = (await db.chapters.where("mangaId").equals(TITLE).first())!
        const id = `${HOST}:chapter:demo-title:14.2`
        await db.chapters.clear()
        await db.chapters.put({ ...row, id, sortKey: 14.2 })
        await db.manga.update(TITLE, {
            latestChapterId: id,
            latestChapterNumber: 14.2,
            lastReadChapterId: id,
            lastReadChapterNumber: 14.2
        })
        storage.clear()
        await resyncStoredArchProfiles()
        await check()
        await followsOn(21)
    })

    it.each(["raw", "es", "release-date", "spoilers", "announcement", "preview"])(
        "chapter-N-%s never stands for the chapter on a site added from a plain one",
        async word => {
            published = plain(1, 30)
            await updatedFrom0353("", "chapter-30")
            for (const number of [31, 32, 33]) {
                await resyncStoredArchProfiles()
                published.push(`chapter-${number}-${word}`)
                notifyNewChaptersMock.mockClear()
                await check()
                await captureChapter(at(`chapter-${number}-${word}`))
                const before = { latestChapterNumber: number - 1, lastReadChapterNumber: number - 1 }
                expect(await title()).toMatchObject(before)
                expect(announced()).toBe(0)
                published.push(`chapter-${number}`)
                await check()
                expect(announced()).toBe(1)
                await captureChapter(at(`chapter-${number}`))
                expect(await title()).toMatchObject({ latestChapterNumber: number, lastReadChapterNumber: number })
            }
        }
    )

    it.each(["-raw", "-es"])("a site whose chapters all end in %s keeps following them", async rest => {
        published = plain(1, 5)
        await addedIn0353(rest)
        published = published.map(ending => ending + rest)
        await resyncStoredArchProfiles()
        await captureChapter(at(`chapter-5${rest}`))
        await check()
        for (const number of [6, 7, 8]) {
            await resyncStoredArchProfiles()
            published.push(`chapter-${number}${rest}`)
            notifyNewChaptersMock.mockClear()
            await check()
            await captureChapter(at(`chapter-${number}${rest}`))
            expect(await title()).toMatchObject({ latestChapterNumber: number, lastReadChapterNumber: number })
            expect(announced()).toBe(1)
        }
    })
})
