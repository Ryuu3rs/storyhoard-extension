import "fake-indexeddb/auto"
import { sourceRegistry } from "@amr/sources"
import type { CaptureSignals } from "@amr/source-engine"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import type { HandlerContext } from "../../background/handler-types"
import { db } from "../../core/db/database"
import { _resetProtectedStoreForTests } from "../../core/protected-store"
import { skipPauses } from "../../test-support/skip-pauses"
import { storageReturnsCopies } from "../../test-support/fake-storage"

// Sites that put the same words after every chapter number ("chapter-12-vf"), whichever words those are. Half chapters
// ("chapter-12-5-vf") go through adding the site, the update check and a visit; only the network and the browser are faked.

skipPauses(4000)
storageReturnsCopies()
vi.mock("./notifications", () => ({ notifyNewChapters: vi.fn() }))
const yes = async () => true
let shown: CaptureSignals | undefined
vi.stubGlobal("browser", {
    ...fakeBrowser,
    permissions: { contains: yes, request: yes, remove: yes, getAll: async () => ({ origins: [] }) },
    tabs: {
        get: async () => ({ id: 7, url: shown?.url }),
        query: async () => [],
        create: async () => Promise.reject(new Error("no tab"))
    },
    scripting: { executeScript: async () => (shown ? [{ result: shown }] : []) },
    runtime: { getURL: (p: string) => `chrome-extension://id/${p}`, getManifest: () => ({ host_permissions: [] }) },
    action: { setBadgeBackgroundColor: yes, setBadgeText: yes },
    alarms: { create: vi.fn(), clear: vi.fn() }
})
let listed: string[] = []
vi.stubGlobal("fetch", async (input: unknown) => {
    const url = String(input instanceof Request ? input.url : input)
    const links = listed.map(address => `<a href="${address}">Chapter</a>`).join("")
    const page = `<html><head><title>Demo Title</title></head><body>${links}</body></html>`
    const found = /\/demo\/?$/.test(new URL(url).pathname)
    return Object.defineProperty(new Response(found ? page : "gone", { status: found ? 200 : 404 }), "url", {
        value: url
    })
})

const { resyncStoredArchProfiles } = await import("../sources/arch-sources")
const { addSourceHandlers } = await import("../sources/add-source-handlers")
const { clearSourceResponseCaches } = await import("../sources/sources")
const { beginUserSourcesInit } = await import("../../background/user-sources-ready")
const { captureChapter } = await import("../on-page/capture")
const { recordObservedChapters } = await import("../on-page/observed-chapter-list")
const { trackExternalChapter } = await import("../../core/repositories/chapters")
const { applyUpdateCheckResult } = await import("../../core/repositories/library")
const { checkUpdates } = await import("./handlers")

const HOST = "reader.example"
const NUMBER = "[0-9]{1,6}(?:[._-][0-9]{1,6})?"
type Site = { at: (tail: string) => string; add: (ending: string) => Promise<void> }

// The site as 0.35.3 stored it, with the words after the number fixed in both patterns.
async function keptBy0353(start: string, slug: string, ending: string, seriesPath: string) {
    await db.archProfiles.put({
        id: HOST,
        importedAt: 1,
        origin: "user",
        profile: {
            profileFormat: 2,
            id: HOST,
            name: "Reader",
            engine: "generic",
            numberingKind: "chapter",
            origin: `https://${HOST}`,
            domains: [HOST],
            languages: ["en"],
            capabilities: ["chapters", "manga"],
            requestRateLimit: { requests: 3, intervalMs: 1000 },
            origins: [`https://${HOST}/*`],
            match: { manga: `^${seriesPath}([^/]+)/?$`, chapter: `^${start}${slug}chapter-(${NUMBER})${ending}/?$` },
            series: { titlePattern: "<title>(?<title>[^<]+)</title>", urlTemplate: `${seriesPath}{slug}` },
            list: {
                itemPattern: `href=["'](?<chapterUrl>(?:(?:https?:)?//[^"'/]+)?${start}${slug.replace(/^\(.*\)/, "{slug}")}chapter-(?<chapterNumber>${NUMBER})${ending}/?)["']`
            }
        }
    })
    await resyncStoredArchProfiles()
}

async function addFromTab(url: string) {
    shown = {
        url,
        ogTitle: "Demo Title Chapter 11",
        links: listed.map(href => ({ href, text: "Chapter" })),
        images: []
    }
    const popup = { sender: { url: "chrome-extension://id/popup.html" } } as unknown as HandlerContext
    const added = await addSourceHandlers["source:add-from-tab"]!({ type: "source:add-from-tab", url, tabId: 7 }, popup)
    expect(added).toMatchObject({ ok: true })
}

const folder = (tail: string) => `https://${HOST}/manga/demo/chapter-${tail}`
const flat = (tail: string) => `https://${HOST}/demo-chapter-${tail}`
const SITES: Record<string, Site> = {
    "in a series folder, added in 0.35.3": {
        at: folder,
        add: ending => keptBy0353("/manga/", "([^/]+)/", ending.replace(".", "\\."), "/manga/")
    },
    "with the series in the chapter's name, added in 0.35.3": {
        at: flat,
        add: ending => keptBy0353("/", `([^/"'<>]+?)[-_]`, ending.replace(".", "\\."), "/")
    },
    "in a series folder, added now": { at: folder, add: ending => addFromTab(folder(`11${ending}`)) },
    "with the series in the chapter's name, added now": { at: flat, add: ending => addFromTab(flat(`11${ending}`)) }
}

async function check() {
    clearSourceResponseCaches()
    await checkUpdates()
    const { updateStatus } = await fakeBrowser.storage.local.get("updateStatus")
    return updateStatus as { checked: number; updated: number }
}

async function fresh() {
    fakeBrowser.reset()
    shown = undefined
    await _resetProtectedStoreForTests()
    beginUserSourcesInit(async () => undefined)
    sourceRegistry.unregister(HOST)
    for (const table of db.tables) await table.clear()
}

async function chapterRows() {
    const done = new Set((await db.progress.toArray()).filter(row => row.completed).map(row => row.chapterId))
    return (await db.chapters.toArray())
        .sort((a, b) => a.sortKey - b.sortKey)
        .map(row => `${row.url.split("chapter-")[1]} = ${row.sortKey}${done.has(row.id) ? " read" : ""}`)
}

const ENDINGS = [
    "-vf",
    "-online",
    "-read-online",
    "-manga",
    "-free",
    "-eng-li",
    "-raw",
    "-scan-vf-hd",
    "_vf",
    "-vf.html"
]
const CASES = Object.keys(SITES).flatMap(site => ENDINGS.map(ending => [site, ending] as const))

describe.each(CASES)("a site %s, whose chapters all end in %s", (name, ending) => {
    const { at, add } = SITES[name]!
    const list = (...numbers: string[]) => (listed = numbers.map(number => at(`${number}${ending}`)))

    beforeEach(async () => {
        await fresh()
        list("12", "11-5", "11", "10")
        await add(ending)
        await captureChapter(at(`11${ending}`))
        await check()
    })

    it("lists whole and half chapters under their own numbers", async () => {
        expect(await chapterRows()).toEqual([
            `10${ending} = 10`,
            `11${ending} = 11 read`,
            `11-5${ending} = 11.5`,
            `12${ending} = 12`
        ])
    })

    it("announces a new half chapter", async () => {
        list("12-5", "12", "11-5", "11", "10")
        expect(await check()).toMatchObject({ checked: 1, updated: 1 })
        expect(await chapterRows()).toContain(`12-5${ending} = 12.5`)
    })

    it.each(["before", "after"])("marks only the half chapter read when it is opened %s the check", async when => {
        list("13-5", "13", "12", "11-5", "11", "10")
        if (when === "after") await check()
        await captureChapter(at(`13-5${ending}`))
        await check()
        expect((await chapterRows()).slice(-2)).toEqual([`13${ending} = 13`, `13-5${ending} = 13.5 read`])
        expect(await db.manga.toArray()).toMatchObject([{ lastReadChapterNumber: 13.5, latestChapterNumber: 13.5 }])
    })
})

describe("a half chapter opened before anything shows how its site ends an address", () => {
    const row = (number: number, tail: string) => ({
        id: `${HOST}:chapter:demo:${number}`,
        mangaId: `${HOST}:manga:demo`,
        sourceId: HOST,
        title: `Ch.${number}`,
        url: folder(tail),
        sortKey: number
    })

    it.each(["an update check", "a list shown on the page"])("takes its reading along once %s names it", async how => {
        await fresh()
        const series = { sourceMangaId: "demo", mangaUrl: `https://${HOST}/manga/demo` }
        const visit = { url: folder("12-5-vf"), sourceId: HOST, number: 12, mangaInfo: series }
        const { mangaId } = await trackExternalChapter(visit)
        const chapters = [row(13, "13-vf"), row(12.5, "12-5-vf"), row(12, "12-vf")]
        if (how === "an update check") {
            await applyUpdateCheckResult({
                mangaId,
                chapters,
                latest: chapters[0],
                previousLatestChapterId: undefined,
                previousLatestChapterNumber: undefined,
                profileListed: true
            })
        } else await recordObservedChapters({ mangaId, chapters })
        expect(await chapterRows()).toEqual(["12-vf = 12", "12-5-vf = 12.5 read", "13-vf = 13"])
        expect(await db.manga.get(mangaId)).toMatchObject({ lastReadChapterNumber: 12.5, latestChapterNumber: 13 })
    })
})

describe("a site whose chapters end in their own titles", () => {
    beforeEach(fresh)

    it.each([
        ["alone", ["14-2-years-later", "13-home"], "14-2-years-later"],
        ["beside a plainer address", ["14-the-storm", "14-2-years-later", "13-home"], "14-the-storm"],
        ["beside another number in another title", ["14-2-years-later", "13-2-enemies"], "14-2-years-later"]
    ])("reads a title that opens with a number as chapter 14, %s", async (_name, tails, chapter) => {
        listed = tails.map(folder)
        await addFromTab(folder(tails.at(-1)!))
        await captureChapter(folder(tails.at(-1)!))
        await check()
        await check()
        expect(await chapterRows()).toEqual([`${tails.at(-1)} = 13 read`, `${chapter} = 14`])
    })

    it("keeps a number that opens a title out of the chapter's number", async () => {
        listed = ["15-100-days-left", "14-2-years-later", "13-2-enemies", "12-the-big-fight", "11-home"].map(folder)
        await addFromTab(folder("12-the-big-fight"))
        await captureChapter(folder("12-the-big-fight"))
        await captureChapter(folder("14-2-years-later"))
        await check()
        expect(await chapterRows()).toEqual([
            "11-home = 11",
            "12-the-big-fight = 12 read",
            "13-2-enemies = 13",
            "14-2-years-later = 14 read",
            "15-100-days-left = 15"
        ])
    })
})

const PARTS: Record<string, { before: string[]; parts: string[]; words: string }> = {
    "a title": {
        before: ["12-the-calm", "11-home"],
        parts: ["13-1-the-gate", "13-2-the-gate", "13-3-the-gate"],
        words: `(?:[-_][^/"']*)?`
    },
    "titles of their own": {
        before: ["12-the-calm", "11-home"],
        parts: ["13-1-the-gate", "13-2-the-key", "13-3-kings"],
        words: `(?:[-_][^/"']*)?`
    },
    "the site's own words": { before: [], parts: ["1-1-vf", "1-2-vf", "1-3-vf"], words: "-vf" }
}
// 0.35.3 fixed the title of the chapter a site was added from in the pattern when the series is in the chapter's name.
const FIXED_TITLE = "with the series in the chapter's name, added in 0.35.3"
// Adding a site from a titled chapter fixes that title too when the series is in the chapter's name.
const PART_CASES = Object.keys(SITES).flatMap(site =>
    Object.keys(PARTS)
        .filter(
            words =>
                !(site === FIXED_TITLE && words === "a title") &&
                !(SITES[site]!.at === flat && words === "titles of their own")
        )
        .flatMap(words => ["newest", "oldest"].map(first => [site, words, first] as const))
)

describe.each(PART_CASES)("a site %s, with a chapter in parts before %s, %s first", (name, form, first) => {
    const { at, add } = SITES[name]!
    const { before, parts, words } = PARTS[form]!
    const [one, two, three] = parts as [string, string, string]
    const whole = Number.parseInt(one)
    const list = (...tails: string[]) => {
        const chapters = [...tails, ...before].map(at)
        listed = first === "newest" ? chapters : chapters.reverse()
    }
    const last = async (count: number) => (await chapterRows()).slice(-count)
    const title = async () => (await db.manga.toArray())[0]!
    const historyOf = async () => {
        const rows = new Map((await db.chapters.toArray()).map(row => [row.id, row.url]))
        return new Set((await db.historyEvents.toArray()).map(event => rows.get(event.chapterId)))
    }

    beforeEach(async () => {
        await fresh()
        list(two, one)
        if (name.endsWith("now")) await addFromTab(at(one))
        else await add(words)
        list(one)
        await captureChapter(at(one))
        await check()
    })

    it("announces each later part once and keeps the reading on its own part", async () => {
        list(two, one)
        expect(await check()).toMatchObject({ updated: 1 })
        expect(await last(2)).toEqual([`${one} = ${whole}.1 read`, `${two} = ${whole}.2`])
        const [read] = await db.chapters.where("url").equals(at(one)).toArray()
        expect(await title()).toMatchObject({
            ...{ lastReadChapterId: read!.id, lastReadChapterNumber: whole + 0.1 },
            latestChapterNumber: whole + 0.2
        })
        expect(await historyOf()).toEqual(new Set([at(one)]))
        expect(await check()).toMatchObject({ updated: 0 })

        list(three, two, one)
        expect(await check()).toMatchObject({ updated: 1 })
        await captureChapter(at(two))
        expect(await last(3)).toEqual([`${one} = ${whole}.1 read`, `${two} = ${whole}.2 read`, `${three} = ${whole}.3`])
        expect(await title()).toMatchObject({ lastReadChapterNumber: whole + 0.2 })
    })

    it("keeps both parts read when the later one is opened before the check", async () => {
        list(two, one)
        await captureChapter(at(two))
        await check()
        expect(await last(2)).toEqual([`${one} = ${whole}.1 read`, `${two} = ${whole}.2 read`])
        expect(await title()).toMatchObject({
            lastReadChapterNumber: whole + 0.2,
            latestChapterNumber: whole + 0.2
        })
        expect(await historyOf()).toEqual(new Set([at(one), at(two)]))
        expect(await check()).toMatchObject({ updated: 0 })
    })

    it("tells the later part from the earlier one in a list that has only that", async () => {
        const [earlier] = await last(1)
        list(two)
        expect(await check()).toMatchObject({ updated: 1 })
        expect(await last(2)).toEqual([earlier, `${two} = ${whole}.2`])
    })
})

const LATER: Record<string, { before: string[]; first: [string, number]; later: [string, number]; words?: string }> = {
    "part ten beside part one": {
        before: ["13-9-the-gate", "12-the-calm"],
        first: ["13-1-the-gate", 13.1],
        later: ["13-10-the-gate", 13.1]
    },
    "chapter ten of a volume beside chapter one": {
        before: ["1-9-vf", "1-8-vf"],
        first: ["1-1-vf", 1.1],
        later: ["1-10-vf", 1.1],
        words: "-vf"
    },
    "a part with the title of the whole chapter": {
        before: ["12-the-calm"],
        first: ["13-the-gate", 13],
        later: ["13-2-the-gate", 13.2]
    }
}
const LATER_CASES = Object.keys(SITES)
    .filter(site => site !== FIXED_TITLE)
    .flatMap(site => Object.keys(LATER).map(form => [site, form] as const))

it.each(LATER_CASES)("a site %s keeps %s in a row of its own", async (name, form) => {
    const { at, add } = SITES[name]!
    const { before, first, later, words = `(?:[-_][^/"']*)?` } = LATER[form]!
    const both = async () => {
        const rows = (await chapterRows()).map(row => row.split(" = ") as [string, string])
        return [first, later].map(([tail]) => rows.filter(row => row[0] === tail).map(row => row[1]))
    }
    await fresh()
    listed = [...before, first[0]].map(at)
    if (name.endsWith("now")) await addFromTab(at(first[0]))
    else await add(words)
    await captureChapter(at(first[0]))
    await check()

    listed = [later[0], ...before, first[0]].map(at)
    const { updated } = await check()
    expect(updated).toBe(later[1] > first[1] ? 1 : 0)
    expect(await both()).toEqual([[`${first[1]} read`], [`${later[1]}`]])
    expect(await check()).toMatchObject({ updated: 0 })

    await captureChapter(at(first[0]))
    expect(await both()).toEqual([[`${first[1]} read`], [`${later[1]}`]])
    const [row] = await db.chapters.where("url").equals(at(first[0])).toArray()
    expect((await db.manga.toArray())[0]).toMatchObject({ lastReadChapterId: row!.id, lastReadChapterNumber: first[1] })
    expect(new Set((await db.historyEvents.toArray()).map(event => event.chapterId))).toEqual(new Set([row!.id]))

    await captureChapter(at(later[0]))
    await check()
    expect(await both()).toEqual([[`${first[1]} read`], [`${later[1]} read`]])
})

it.each(["newest", "oldest"])(
    "a visit to part one goes to its own row in a list with part ten, %s first",
    async first => {
        const { at, add } = SITES["in a series folder, added now"]!
        await fresh()
        listed = ["13-9", "12"].map(at)
        await add("")
        await captureChapter(at("13-1"))
        listed = first === "newest" ? ["13-10", "13-9", "13-1", "12"].map(at) : ["12", "13-1", "13-9", "13-10"].map(at)
        await check()
        expect((await chapterRows()).filter(row => row.includes("13.1")).sort()).toEqual([
            "13-1 = 13.1 read",
            "13-10 = 13.1"
        ])
    }
)
