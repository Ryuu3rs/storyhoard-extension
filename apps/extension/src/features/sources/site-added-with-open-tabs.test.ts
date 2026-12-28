import "fake-indexeddb/auto"
import type { SourceAdapter } from "@amr/source-sdk"
import type { CaptureSignals, SiteProfile } from "@amr/source-engine"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import type { HandlerContext } from "../../background/handler-types"
import { db } from "../../core/db/database"
import { trackExternalChapter } from "../../core/repositories/chapters"
import { _resetProtectedStoreForTests } from "../../core/protected-store"
import { storageReturnsCopies } from "../../test-support/fake-storage"
import { databaseQuiet, skipPauses } from "../../test-support/skip-pauses"

// An address change nothing recognises waits 1.2 s for the page to settle before anything is offered.
skipPauses(2000)

// Two tabs are open on one site nothing reads yet. The site is added, or turned back on, from the first; these follow
// the chapter being read in the second.

// What the script that reads a page answers, by tab.
const pageSignals = vi.fn()
const probeSourceMock = vi.fn()
vi.mock("@amr/source-engine", async importOriginal => ({
    ...(await importOriginal<typeof import("@amr/source-engine")>()),
    probeSource: (...args: unknown[]) => probeSourceMock(...args)
}))
vi.mock("../updates/chapter-cache", async importOriginal => ({
    ...(await importOriginal<typeof import("../updates/chapter-cache")>()),
    scheduleChapterListRefresh: vi.fn()
}))
const settings = vi.hoisted(() => ({ language: "en", autoAdd: true, markReadOnVisit: true, autoFollowDetected: false }))
const settingsGate = vi.hoisted(() => ({ wait: undefined as Promise<void> | undefined }))
vi.mock("wxt/browser", () => ({
    get browser() {
        return (globalThis as unknown as { browser: unknown }).browser
    }
}))
vi.mock("../../settings", () => ({
    getSettings: async () => {
        await settingsGate.wait
        return { ...settings }
    }
}))
vi.mock("../updates/notifications", () => ({ notifyNewChapters: vi.fn() }))
vi.mock("./tab-fetch", async importOriginal => ({
    ...(await importOriginal<typeof import("./tab-fetch")>()),
    fetchChapterHtmlViaTab: vi.fn(async () => Promise.reject(new Error("no tab")))
}))

storageReturnsCopies()
const permissions = { contains: vi.fn(), request: vi.fn(), remove: vi.fn(), getAll: vi.fn() }
const tabs = { get: vi.fn(), query: vi.fn() }
type Injection = { target: { tabId: number }; func: { name: string }; args?: unknown[] }
const executeScript = vi.fn(async (injection: Injection) =>
    injection.func.name === "captureInspector" ? [{ result: await pageSignals(injection.target.tabId) }] : []
)
const badges = new Map<number, string>()
const setBadgeText = vi.fn(async ({ tabId, text }: { tabId?: number; text: string | null }) => {
    if (tabId === undefined) return
    if (text) badges.set(tabId, text)
    else badges.delete(tabId)
})
const getBadgeText = vi.fn(async ({ tabId }: { tabId: number }) => badges.get(tabId) ?? "")
vi.stubGlobal("browser", {
    permissions,
    tabs,
    scripting: { executeScript },
    storage: fakeBrowser.storage,
    runtime: { getURL: (p: string) => `chrome-extension://amr-id/${p}`, getManifest: () => ({ host_permissions: [] }) },
    action: { setBadgeBackgroundColor: vi.fn().mockResolvedValue(undefined), setBadgeText, getBadgeText },
    alarms: { create: vi.fn(), clear: vi.fn() }
})
vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("gone", { status: 404 }))
)

const loadBackground = async () => ({
    ...(await import("@amr/sources")),
    ...(await import("./add-source-handlers")),
    ...(await import("../on-page/handlers")),
    ...(await import("./fix-it-handlers")),
    ...(await import("../library/handlers")),
    ...(await import("../on-page/tab-updated")),
    ...(await import("../on-page/unrecorded-visits")),
    ...(await import("../on-page/capture")),
    ...(await import("../account-sync/account-handlers")),
    ...(await import("../data-sync/data-sync-settings-handlers")),
    ...(await import("../../background/user-sources-ready")),
    ...(await import("./arch-sources")),
    ...(await import("../../core/repositories/sources"))
})
type Background = Awaited<ReturnType<typeof loadBackground>>
let sourceRegistry: Background["sourceRegistry"]
let addSourceHandlers: Background["addSourceHandlers"]
let readerHandlers: Background["readerHandlers"]
let fixItHandlers: Background["fixItHandlers"]
let libraryHandlers: Background["libraryHandlers"]
let dataSyncSettingsHandlers: Background["dataSyncSettingsHandlers"]
let closeTab: Background["closeTab"]
let replaceTab: Background["replaceTab"]
let startVisits: Background["startVisits"]
let handleTabUpdated: Background["handleTabUpdated"]
let backgroundWorkSettled: Background["backgroundWorkSettled"]
let captureChapter: Background["captureChapter"]
let applyRemoteItem: Background["applyRemoteItem"]
let beginUserSourcesInit: Background["beginUserSourcesInit"]
let deleteImportedProfile: Background["deleteImportedProfile"]
let resyncStoredArchProfiles: Background["resyncStoredArchProfiles"]
let putArchProfile: Background["putArchProfile"]
const run = (background: Background) =>
    ({
        sourceRegistry,
        addSourceHandlers,
        readerHandlers,
        fixItHandlers,
        libraryHandlers,
        dataSyncSettingsHandlers,
        closeTab,
        replaceTab,
        startVisits,
        handleTabUpdated,
        backgroundWorkSettled,
        captureChapter,
        applyRemoteItem,
        beginUserSourcesInit,
        deleteImportedProfile,
        resyncStoredArchProfiles,
        putArchProfile
    } = background)
run(await loadBackground())

// The browser stops the worker and starts another: every module is loaded again and nothing in memory is left. The
// added sources are registered by the time this settles, or, given `ready`, once that does.
async function restartWorker(ready?: Promise<void>): Promise<void> {
    await settle()
    vi.resetModules()
    run(await loadBackground())
    const registered = beginUserSourcesInit(async () => {
        await ready
        await resyncStoredArchProfiles()
    })
    if (!ready) await registered
}

const HOST = "reader.example"
const FIRST_TAB = 7
const SECOND_TAB = 8
const THIRD_TAB = 9
const FIRST_URL = `https://${HOST}/manga/demo-title/chapter-2`
const SECOND_URL = `https://${HOST}/manga/other-title/chapter-9`
const SECOND_TITLE = `${HOST}:manga:other-title`
const fromPopup = { sender: { url: "chrome-extension://amr-id/popup.html" } } as unknown as HandlerContext
const fromPage = (id: number, url: string) => ({ sender: { tab: { id, url } } }) as unknown as HandlerContext

const signalsOf = (url: string): CaptureSignals => {
    const base = url.replace(/chapter-\d+$/, "chapter-")
    const number = Number(/chapter-(\d+)$/.exec(url)![1])
    return {
        url,
        ogTitle: `Demo Chapter ${number} | Example Reader`,
        ogSiteName: "Example Reader",
        links: [
            { href: new URL(`${base}${number - 1}`).pathname, text: "Prev" },
            { href: new URL(`${base}${number + 1}`).pathname, text: "Next" }
        ],
        images: [],
        largeImages: 6,
        readerContainer: true
    } as unknown as CaptureSignals
}

type Answer = { ok: boolean; supported?: boolean; tracked?: boolean; reason?: string; mangaId?: string }

async function addFromFirstTab(): Promise<void> {
    const added = (await addSourceHandlers["source:add-from-tab"]!(
        { type: "source:add-from-tab", url: FIRST_URL, tabId: FIRST_TAB },
        fromPopup
    )) as Answer
    expect(added.ok).toBe(true)
    expect(sourceRegistry.get(HOST)).toBeDefined()
}

// The site in the library but switched off: its row is stored and its access is gone.
async function siteSwitchedOff(): Promise<void> {
    await addFromFirstTab()
    await switchOff()
}

async function switchOff(): Promise<void> {
    const profile = (await db.archProfiles.get(HOST))!.profile
    sourceRegistry.unregister(HOST)
    await db.archProfiles.clear()
    await putArchProfile(HOST, profile, "user")
    permissions.contains.mockResolvedValue(false)
    await resyncStoredArchProfiles()
    expect(sourceRegistry.get(HOST)).toBeUndefined()
    executeScript.mockClear()
}

async function turnOnFromFirstTab(): Promise<void> {
    permissions.contains.mockResolvedValue(true)
    const on = (await addSourceHandlers["source:turn-on"]!(
        { type: "source:turn-on", url: FIRST_URL, tabId: FIRST_TAB },
        fromPopup
    )) as Answer
    expect(on).toMatchObject({ ok: true, id: HOST })
}

// The panel on the tab: the last one put there, as a panel of another mode replaces the one before it.
const panelOn = (tabId: number) =>
    executeScript.mock.calls
        .map(([injection]) => injection)
        .filter(injection => injection.target.tabId === tabId && typeof injection.args?.[4] === "string")
        .at(-1)?.args![4]

const open = (url = SECOND_URL) => {
    openTabs.set(SECOND_TAB, { url, status: "loading" })
    return handleTabUpdated(SECOND_TAB, { url, status: "loading" }, { url })
}
const loaded = (url = SECOND_URL) => {
    openTabs.set(SECOND_TAB, { url, status: "complete" })
    return handleTabUpdated(SECOND_TAB, { status: "complete" }, { url })
}
// What the detected panel sends as it opens, and when the reader presses Mark read on it.
const panelReport = (extra: { markRead?: boolean } = {}, sender = SECOND_URL) =>
    readerHandlers["work:track-detected"]!(
        { type: "work:track-detected", url: SECOND_URL, ...extra },
        fromPage(SECOND_TAB, sender)
    ) as Promise<Answer>

// Lets work that was started without being waited for finish.
async function settle(): Promise<void> {
    for (let i = 0; i < 10; i++) {
        await databaseQuiet()
        await backgroundWorkSettled()
    }
}

// Everything the library holds about the second tab's chapter, and what that tab shows.
async function secondTab() {
    await settle()
    const rows = await db.chapters.where("url").equals(SECOND_URL).toArray()
    const progress = (await db.progress.toArray()).filter(p => rows.some(row => row.id === p.chapterId))
    const titles = (await db.manga.toArray()).filter(manga => manga.id.endsWith(":manga:other-title"))
    return {
        titles: titles.map(manga => manga.id),
        chapters: rows.map(row => row.mangaId),
        read: progress.filter(p => p.completed).length,
        panel: panelOn(SECOND_TAB),
        badge: badges.get(SECOND_TAB)
    }
}

const RECORDED_ONCE = {
    titles: [SECOND_TITLE],
    chapters: [SECOND_TITLE],
    read: 1,
    panel: "followed",
    badge: undefined
}

const openTabs = new Map<number, { url: string; status: string; incognito?: boolean }>()

afterEach(settle)

beforeEach(async () => {
    vi.clearAllMocks()
    settings.autoAdd = true
    settings.markReadOnVisit = true
    settings.autoFollowDetected = false
    settingsGate.wait = undefined
    badges.clear()
    fakeBrowser.reset()
    await _resetProtectedStoreForTests()
    beginUserSourcesInit(async () => undefined)
    sourceRegistry.unregister(HOST)
    closeTab(FIRST_TAB)
    closeTab(SECOND_TAB)
    closeTab(THIRD_TAB)
    openTabs.clear()
    openTabs.set(FIRST_TAB, { url: FIRST_URL, status: "complete" })
    await Promise.all([
        db.archProfiles.clear(),
        db.manga.clear(),
        db.chapters.clear(),
        db.progress.clear(),
        db.historyEvents.clear(),
        db.sourceLinks.clear(),
        db.sourcePrefs.clear(),
        db.versions.clear()
    ])
    tabs.query.mockImplementation(async () => [...openTabs].map(([id, tab]) => ({ id, ...tab })))
    tabs.get.mockImplementation(async (id: number) => ({ id, ...openTabs.get(id) }))
    pageSignals.mockImplementation(async (id: number) => signalsOf(openTabs.get(id)!.url))
    permissions.contains.mockResolvedValue(true)
    permissions.request.mockResolvedValue(true)
    permissions.getAll.mockResolvedValue({ origins: [] })
    probeSourceMock.mockImplementation(async (profile: SiteProfile) => ({
        ok: true,
        effectiveOrigin: profile.origin,
        originCorrected: false,
        profile,
        stages: [{ stage: "chapters", ok: true, detail: "2 chapter(s)" }]
    }))
})

// The page is read for reader content while the site is added or turned on, and answers after.
async function whileThePageIsChecked(work: () => Promise<void>): Promise<void> {
    let answer!: () => void
    const checking = new Promise<void>(resolve => (answer = resolve))
    let asked = false
    pageSignals.mockImplementation(async (id: number) => {
        if (id === SECOND_TAB) {
            asked = true
            await checking
        }
        return signalsOf(openTabs.get(id)!.url)
    })
    const load = loaded()
    await vi.waitFor(() => expect(asked).toBe(true))
    await work()
    answer()
    await load
}

describe("a chapter open in a second tab when its site is not added", () => {
    it("stays a detected title with the detected panel", async () => {
        await open()
        await loaded()
        await panelReport()
        expect(await secondTab()).toEqual({
            titles: [`detected:${HOST}:manga:other-title`],
            chapters: [`detected:${HOST}:manga:other-title`],
            read: 1,
            panel: "detected",
            badge: "+"
        })
    })
})

describe.each([
    { how: "added", before: async () => undefined, follow: addFromFirstTab },
    { how: "turned back on", before: siteSwitchedOff, follow: turnOnFromFirstTab }
])("a chapter open in a second tab when its site is $how from the first", ({ how, before, follow }) => {
    // Host access comes with the click, before the add starts its checks. A site turned on had none until then.
    const accessGranted = () => permissions.contains.mockResolvedValue(true)

    beforeEach(before)

    it("is recorded once when it was still loading", async () => {
        await open()
        await follow()
        await loaded()
        expect(await secondTab()).toEqual(RECORDED_ONCE)
    })

    it("is recorded once when it is opened after", async () => {
        await follow()
        await open()
        await loaded()
        expect(await secondTab()).toEqual(RECORDED_ONCE)
    })

    it("is recorded once when the page was still being checked", async () => {
        await open()
        accessGranted()
        await whileThePageIsChecked(follow)
        expect(await secondTab()).toEqual(RECORDED_ONCE)
    })

    it("is recorded once when the check had answered and the panel had reported it", async () => {
        await open()
        accessGranted()
        await loaded()
        expect(panelOn(SECOND_TAB)).toBe("detected")
        await panelReport()
        await follow()
        expect(await secondTab()).toEqual(RECORDED_ONCE)
    })

    it("is recorded once when the panel's report comes too late to be kept as a detected title", async () => {
        await open()
        accessGranted()
        await loaded()
        await follow()
        await panelReport()
        expect(await secondTab()).toEqual(RECORDED_ONCE)
    })

    it("is recorded once when the page only had the add hint, without access to read it", async () => {
        permissions.contains.mockResolvedValue(false)
        await open()
        await loaded()
        expect(badges.get(SECOND_TAB)).toBe("+")
        if (how === "added") accessGranted()
        await follow()
        expect(await secondTab()).toEqual(RECORDED_ONCE)
    })

    it("takes a Mark read pressed on the old panel after, with mark read on visit off", async () => {
        settings.markReadOnVisit = false
        await open()
        accessGranted()
        await loaded()
        await follow()
        expect(await secondTab()).toEqual({ ...RECORDED_ONCE, read: 0 })

        expect(await panelReport({ markRead: true })).toMatchObject({ tracked: true, mangaId: SECOND_TITLE })
        expect(await secondTab()).toEqual(RECORDED_ONCE)
    })

    it("keeps a Mark read pressed on the old panel before", async () => {
        settings.markReadOnVisit = false
        await open()
        accessGranted()
        await loaded()
        expect(await panelReport({ markRead: true })).toMatchObject({ tracked: true })
        await follow()
        expect(await secondTab()).toEqual(RECORDED_ONCE)
    })

    it("takes a Mark read that was waiting while the site was followed", async () => {
        settings.markReadOnVisit = false
        await open()
        accessGranted()
        await loaded()
        let release!: () => void
        settingsGate.wait = new Promise(resolve => (release = resolve))
        const marked = panelReport({ markRead: true })
        settingsGate.wait = undefined
        await follow()
        release()
        expect(await marked).toMatchObject({ tracked: true, mangaId: SECOND_TITLE })
        expect(await secondTab()).toEqual(RECORDED_ONCE)
    })
})

describe("a chapter open in a tab when its site is turned on from the Sources page", () => {
    it("is recorded once, with the site's panel", async () => {
        await siteSwitchedOff()
        await open()
        await loaded()
        permissions.contains.mockResolvedValue(true)
        const on = await fixItHandlers["fixit:enable-site"]!(
            { type: "fixit:enable-site", sourceId: HOST } as never,
            fromPopup
        )
        expect(on).toEqual({ enabled: true })
        expect(await secondTab()).toEqual(RECORDED_ONCE)
    })
})

describe("titles read while a site was off, when it is turned on from the Library or Sources page", () => {
    const chapter = (n: number) => `https://${HOST}/manga/other-title/chapter-${n}`
    const DETECTED_TITLE = `detected:${HOST}:manga:other-title`
    const turnOn = (sourceId = HOST) =>
        fixItHandlers["fixit:enable-site"]!({ type: "fixit:enable-site", sourceId } as never, fromPopup)
    // The page and the panel it gets while the site is off and "Detect on all sites" is on.
    async function readWhileOff(url: string): Promise<void> {
        await open(url)
        await loaded(url)
        await readerHandlers["work:track-detected"]!({ type: "work:track-detected", url }, fromPage(SECOND_TAB, url))
    }
    async function visit(url: string): Promise<void> {
        await open(url)
        await loaded(url)
        await settle()
    }
    // A second title of the series, as older versions started under the site next to the detected one.
    async function readOnSecondTitle(...numbers: number[]): Promise<void> {
        const mangaInfo = { sourceMangaId: "other-title", mangaUrl: `https://${HOST}/manga/other-title` }
        const [detected] = await db.manga.toArray()
        await db.manga.put({ ...detected!, ...mangaInfo, id: SECOND_TITLE, sourceId: HOST })
        for (const number of numbers)
            await trackExternalChapter({ url: chapter(number), sourceId: HOST, completed: true, number, mangaInfo })
    }
    async function library() {
        await settle()
        const numbers = new Map<string, number[]>()
        for (const row of await db.chapters.orderBy("sortKey").toArray()) {
            numbers.set(row.mangaId, [...(numbers.get(row.mangaId) ?? []), row.sortKey])
        }
        const finished = (await db.historyEvents.toArray()).filter(event => event.type === "completed").length
        return {
            titles: (await db.manga.toArray()).map(row => [row.id, row.lastReadChapterNumber, numbers.get(row.id)]),
            finished
        }
    }

    describe("with the site's row stored", () => {
        beforeEach(async () => {
            await siteSwitchedOff()
            permissions.contains.mockResolvedValue(true)
        })

        it("carries the title over, and the next chapter goes on under it", async () => {
            await readWhileOff(chapter(8))
            await readWhileOff(chapter(9))
            expect((await library()).titles).toEqual([[DETECTED_TITLE, 9, [8, 9]]])

            expect(await turnOn()).toEqual({ enabled: true })
            expect(await library()).toEqual({ titles: [[SECOND_TITLE, 9, [8, 9]]], finished: 2 })

            await visit(chapter(10))
            expect(await library()).toEqual({ titles: [[SECOND_TITLE, 10, [8, 9, 10]]], finished: 3 })
        })

        it("puts a visit nothing had recorded yet on the title it carries over", async () => {
            await readWhileOff(chapter(8))
            await open(chapter(9))
            await loaded(chapter(9))
            await turnOn()
            expect(await library()).toEqual({ titles: [[SECOND_TITLE, 9, [8, 9]]], finished: 2 })
        })

        it("folds the carried title into one already made under the site", async () => {
            await readWhileOff(chapter(8))
            await readWhileOff(chapter(9))
            await resyncStoredArchProfiles()
            await readOnSecondTitle(10)
            expect((await library()).titles).toHaveLength(2)

            await turnOn()
            expect(await library()).toEqual({ titles: [[SECOND_TITLE, 10, [8, 9, 10]]], finished: 3 })
        })

        it("keeps one row for a chapter read both before and under the site", async () => {
            await readWhileOff(chapter(9))
            await resyncStoredArchProfiles()
            await readOnSecondTitle(8, 9)
            await turnOn()
            expect((await library()).titles).toEqual([[SECOND_TITLE, 9, [8, 9]]])
        })

        it.each(["report first", "turn on first"])("leaves one title when both happen at once (%s)", async order => {
            await readWhileOff(chapter(8))
            await open(chapter(9))
            await loaded(chapter(9))
            const report = () => panelReport()
            await Promise.all(order === "report first" ? [report(), turnOn()] : [turnOn(), report()])
            expect(await library()).toEqual({ titles: [[SECOND_TITLE, 9, [8, 9]]], finished: 2 })
        })

        it("changes nothing when turned on a second time", async () => {
            await readWhileOff(chapter(9))
            await turnOn()
            const [title] = await db.manga.toArray()
            await turnOn()
            expect(await db.manga.toArray()).toEqual([title])
        })

        it.each(["reader.example.org", "my-reader.example", "other.example"])(
            "leaves a title of %s where it is",
            async host => {
                const url = `https://${host}/manga/other-title/chapter-3`
                await readWhileOff(url)
                await turnOn()
                expect((await library()).titles).toEqual([[`detected:${host}:manga:other-title`, 3, [3]]])
            }
        )

        it("moves nothing when access was not given", async () => {
            await readWhileOff(chapter(9))
            permissions.contains.mockResolvedValue(false)
            expect(await turnOn()).toEqual({ enabled: false })
            expect((await library()).titles).toEqual([[DETECTED_TITLE, 9, [9]]])
        })
    })
})

describe("the reader's choices on a chapter open in a second tab when its site is added", () => {
    it("adds no title with automatic adding off, by visit or by the panel's Mark read", async () => {
        settings.autoAdd = false
        await open()
        await loaded()
        await addFromFirstTab()
        expect(await panelReport({ markRead: true })).toMatchObject({ tracked: false, reason: "not-kept" })
        expect(await secondTab()).toMatchObject({ titles: [], chapters: [], panel: "followed" })
    })

    it("does not bring back a title removed after the visit was kept", async () => {
        await open()
        await loaded()
        await panelReport()
        await remove(`detected:${HOST}:manga:other-title`)
        expect(await db.manga.count()).toBe(0)
        await handleTabUpdated(SECOND_TAB, { url: `${SECOND_URL}#p4` }, { url: `${SECOND_URL}#p4` })
        await addFromFirstTab()
        expect(await secondTab()).toMatchObject({ titles: [], chapters: [], panel: "followed" })
    })

    it("does not bring back a title removed while the site was off and the chapter open", async () => {
        await addFromFirstTab()
        await open(`https://${HOST}/manga/other-title/chapter-8`)
        await loaded(`https://${HOST}/manga/other-title/chapter-8`)
        expect(await secondTab()).toMatchObject({ titles: [SECOND_TITLE] })
        await switchOff()
        await open()
        await loaded()
        await libraryHandlers["library:remove"]!({ type: "library:remove", mangaId: SECOND_TITLE }, fromPopup)
        await turnOnFromFirstTab()
        expect(await secondTab()).toMatchObject({ titles: [], chapters: [], panel: "followed" })
    })

    it("records nothing under a site removed again before the page finished loading", async () => {
        await open()
        await addFromFirstTab()
        await deleteImportedProfile(HOST)
        await loaded()
        const second = await secondTab()
        expect(second).toMatchObject({ titles: [], chapters: [], panel: "detected" })
    })

    it("refuses a Mark read for the site that comes from a page of another site", async () => {
        await addFromFirstTab()
        const answer = await panelReport({ markRead: true }, "https://other.example/manga/other-title/chapter-9")
        expect(answer).toEqual({ supported: false })
        expect(await secondTab()).toMatchObject({ titles: [], chapters: [] })
    })

    it("records the chapter the asking tab moved on to while the site was added", async () => {
        const next = `https://${HOST}/manga/demo-title/chapter-3`
        await handleTabUpdated(FIRST_TAB, { url: next, status: "loading" }, { url: next })
        await addFromFirstTab()
        openTabs.set(FIRST_TAB, { url: next, status: "complete" })
        await handleTabUpdated(FIRST_TAB, { status: "complete" }, { url: next })
        await settle()
        expect((await db.chapters.where("url").equals(next).toArray()).map(row => row.mangaId)).toEqual([
            `${HOST}:manga:demo-title`
        ])
    })
})

const remove = (mangaId: string) => libraryHandlers["library:remove"]!({ type: "library:remove", mangaId }, fromPopup)
const scrollTo = (hash: string) =>
    handleTabUpdated(SECOND_TAB, { url: `${SECOND_URL}${hash}` }, { url: `${SECOND_URL}${hash}` })
const siteTitles = async () =>
    (await db.manga.toArray()).map(manga => manga.id).filter(id => id.includes("other-title"))
async function openIn(id: number, url: string): Promise<void> {
    openTabs.set(id, { url, status: "complete" })
    await handleTabUpdated(id, { url, status: "loading" }, { url })
    await handleTabUpdated(id, { status: "complete" }, { url })
}
// The title read to chapter 8 while the site was on, then the site off and chapter 9 opened.
async function openedWhileOff(): Promise<void> {
    await addFromFirstTab()
    await openIn(SECOND_TAB, `https://${HOST}/manga/other-title/chapter-8`)
    await settle()
    await switchOff()
    await open()
    await loaded()
}

const READS = ["address only", "whole chapter"] as const

// The site's answer for a chapter waits until released, then is the chapter or a refusal.
function holdChapterRead(how: (typeof READS)[number]) {
    let release!: () => void
    const gate = new Promise<void>(resolve => (release = resolve))
    const asked = vi.fn()
    const match = sourceRegistry.match.bind(sourceRegistry)
    vi.spyOn(sourceRegistry, "match").mockImplementation(url => {
        const source = match(url)
        if (!source) return undefined
        const resolveChapter: typeof source.resolveChapter = async (...input) => {
            asked()
            await gate
            if (how === "address only") throw new Error("blocked")
            return await source.resolveChapter(...input)
        }
        return { ...source, resolveChapter }
    })
    return { release, started: () => vi.waitFor(() => expect(asked).toHaveBeenCalled()) }
}

afterEach(() => {
    if (vi.isMockFunction(sourceRegistry.match)) vi.mocked(sourceRegistry.match).mockRestore()
})

describe("a title removed while a chapter of it stays open", () => {
    it("stays removed when the page rewrites its fragment before the site is turned on", async () => {
        await openedWhileOff()
        await remove(SECOND_TITLE)
        await scrollTo("#p4")
        await turnOnFromFirstTab()
        expect(await secondTab()).toMatchObject({ titles: [], chapters: [] })
    })

    it("stays removed when its chapter was recorded, and the site was off and on since", async () => {
        await addFromFirstTab()
        await open()
        await loaded()
        expect(await secondTab()).toMatchObject({ titles: [SECOND_TITLE] })
        await remove(SECOND_TITLE)
        await switchOff()
        await scrollTo("#p4")
        await turnOnFromFirstTab()
        expect(await secondTab()).toMatchObject({ titles: [], chapters: [] })
    })

    it("stays removed when the removal came from another device", async () => {
        await openedWhileOff()
        await new Promise(resolve => setTimeout(resolve, 5))
        const removal = { clientId: SECOND_TITLE, title: "x", normalizedTitle: "x", deleted: true }
        expect(await applyRemoteItem({ ...removal, clientUpdatedAt: Date.now() })).toBe(true)
        await turnOnFromFirstTab()
        expect(await secondTab()).toMatchObject({ titles: [], chapters: [] })
    })

    it("stays removed when the site gave the series another hash", async () => {
        await addFromFirstTab()
        await openIn(SECOND_TAB, `https://${HOST}/manga/other-title-3f9c2b71/chapter-8`)
        await settle()
        const [title] = await siteTitles()
        await switchOff()
        await openIn(SECOND_TAB, `https://${HOST}/manga/other-title-9a8b7c6d/chapter-9`)
        await remove(title!)
        await turnOnFromFirstTab()
        await settle()
        expect(await siteTitles()).toEqual([])
    })

    it("comes back with a chapter opened after the removal", async () => {
        await openedWhileOff()
        await remove(SECOND_TITLE)
        const next = `https://${HOST}/manga/other-title/chapter-10`
        await openIn(SECOND_TAB, next)
        await turnOnFromFirstTab()
        await settle()
        expect(await siteTitles()).toEqual([SECOND_TITLE])
        expect((await db.manga.get(SECOND_TITLE))?.lastReadChapterNumber).toBe(10)
    })

    it("stays removed when a restore took it out", async () => {
        const { createBackup, listBackups } = await import("../../core/repositories/backups")
        await addFromFirstTab()
        await createBackup("auto")
        const [backup] = await listBackups()
        await openIn(SECOND_TAB, `https://${HOST}/manga/other-title/chapter-8`)
        await settle()
        await switchOff()
        await open()
        await loaded()
        const set = fakeBrowser.storage.session.set
        const titlesWhenMarked: string[][] = []
        vi.spyOn(fakeBrowser.storage.session, "set").mockImplementation(async items => {
            if (JSON.stringify(items).includes("titleRemoved")) titlesWhenMarked.push(await siteTitles())
            await set(items)
        })
        await dataSyncSettingsHandlers["data:backup:restore"]!(
            { type: "data:backup:restore", id: backup!.id },
            fromPopup
        )
        vi.mocked(fakeBrowser.storage.session.set).mockRestore()
        expect(titlesWhenMarked[0]).toEqual([SECOND_TITLE])
        expect(await siteTitles()).toEqual([])
        await turnOnFromFirstTab()
        await settle()
        expect(await siteTitles()).toEqual([])
    })

    it("stays removed when the library was cleared", async () => {
        await openedWhileOff()
        await libraryHandlers["library:clear"]!({ type: "library:clear" }, fromPopup)
        await turnOnFromFirstTab()
        await settle()
        expect(await siteTitles()).toEqual([])
    })

    it.each(READS)("stays removed when that happens while its visit is being read (%s)", async how => {
        await openedWhileOff()
        const reading = holdChapterRead(how)
        await turnOnFromFirstTab()
        await reading.started()
        await remove(SECOND_TITLE)
        reading.release()
        await settle()
        expect(await siteTitles()).toEqual([])
    })

    it.each(["closed", "on the front page", "still there"])(
        "stays removed when that happens while its visit is being read, the tab %s",
        async where => {
            await addFromFirstTab()
            await openIn(THIRD_TAB, `https://${HOST}/manga/other-title/chapter-8`)
            await settle()
            closeTab(THIRD_TAB)
            openTabs.delete(THIRD_TAB)
            const reading = holdChapterRead("whole chapter")
            await open()
            await reading.started()
            if (where === "closed") {
                openTabs.delete(SECOND_TAB)
                closeTab(SECOND_TAB)
            } else if (where !== "still there") await openIn(SECOND_TAB, `https://${HOST}/`)
            await remove(SECOND_TITLE)
            reading.release()
            await settle()
            expect(await siteTitles()).toEqual([])
        }
    )

    // The panel of a page no site reads reports its chapter, and the tab is on another page before that is recorded.
    const report = (url: string, markRead: boolean) => {
        let release!: () => void
        settingsGate.wait = new Promise(resolve => (release = resolve))
        const request = { type: "work:track-detected" as const, url, markRead }
        const answer = readerHandlers["work:track-detected"]!(request, fromPage(SECOND_TAB, url)) as Promise<Answer>
        settingsGate.wait = undefined
        return { answer, release }
    }
    it.each(["not added", "added, on its www twin", "added since"])(
        "stays removed when its panel reported the chapter before the tab left, the site %s",
        async site => {
            const url = site.includes("twin") ? SECOND_URL.replace("//", "//www.") : SECOND_URL
            if (site.includes("twin")) {
                await addFromFirstTab()
                const { profile } = (await db.archProfiles.get(HOST))!
                await putArchProfile(
                    HOST,
                    { ...(profile as SiteProfile), domains: [HOST], origins: [`https://${HOST}/*`] },
                    "user"
                )
                await resyncStoredArchProfiles()
            }
            await openIn(SECOND_TAB, url)
            if (site !== "added since") {
                await readerHandlers["work:track-detected"]!(
                    { type: "work:track-detected", url: url.replace("chapter-9", "chapter-8"), markRead: true },
                    fromPage(THIRD_TAB, url)
                )
                expect(await siteTitles()).toHaveLength(1)
            }
            const { answer, release } = report(url, true)
            if (site === "added since") {
                await addFromFirstTab()
                await settle()
            }
            const titles = await siteTitles()
            expect(titles).toEqual([site === "not added" ? `detected:${SECOND_TITLE}` : SECOND_TITLE])
            await openIn(SECOND_TAB, `https://${HOST}/`)
            await remove(titles[0]!)
            release()
            await answer
            await settle()
            expect(await siteTitles()).toEqual([])
        }
    )

    it("stays removed when its page was still to say which chapter it shows as the tab left", async () => {
        const url = `https://${HOST}/read/other-title/en/86/3`
        const id = `detected:${SECOND_TITLE}`
        const mangaUrl = `https://${HOST}/read/other-title/en`
        const site = { sourceId: `detected:${HOST}`, sourceMangaId: "other-title", sourceUrl: mangaUrl, mangaUrl }
        const about = { title: "Other", normalizedTitle: "other", authors: [], status: "unknown" as const }
        await db.manga.put({ id, ...site, ...about, addedAt: 1, updatedAt: 1 })
        await openIn(SECOND_TAB, url)
        let answerPage!: () => void
        const page = new Promise<void>(resolve => (answerPage = resolve))
        pageSignals.mockClear()
        pageSignals.mockImplementationOnce(async () => {
            await page
            return { ...signalsOf(SECOND_URL), url, ogTitle: "Other Chapter 86", links: [] }
        })
        const { answer, release } = report(url, true)
        release()
        await vi.waitFor(() => expect(pageSignals).toHaveBeenCalled())
        await openIn(SECOND_TAB, `https://${HOST}/`)
        await remove(id)
        answerPage()
        expect(await answer).toMatchObject({ supported: true, tracked: false })
        expect(await siteTitles()).toEqual([])
    })

    it("stays removed when its visit was waiting for others to be read, and its tab was closed", async () => {
        await addFromFirstTab()
        await openIn(SECOND_TAB, `https://${HOST}/manga/other-title/chapter-8`)
        await settle()
        await switchOff()
        const others = [100, 101, 102]
        for (const id of others) await openIn(id, `https://${HOST}/manga/shelf-${id}x/chapter-3`)
        openTabs.delete(SECOND_TAB)
        closeTab(SECOND_TAB)
        await openIn(THIRD_TAB, SECOND_URL)
        const reading = holdChapterRead("whole chapter")
        await turnOnFromFirstTab()
        await reading.started()
        openTabs.delete(THIRD_TAB)
        closeTab(THIRD_TAB)
        await remove(SECOND_TITLE)
        reading.release()
        await settle()
        for (const id of others) closeTab(id)
        expect(await db.manga.toCollection().primaryKeys()).toEqual(others.map(id => `${HOST}:manga:shelf-${id}x`))
    })

    it.each([
        ["before", [SECOND_TAB, THIRD_TAB]],
        ["after", [THIRD_TAB, SECOND_TAB]]
    ])("comes back with the same chapter opened again in a tab listed %s the old one", async (_order, order) => {
        await openedWhileOff()
        await remove(SECOND_TITLE)
        await openIn(THIRD_TAB, SECOND_URL)
        tabs.query.mockImplementation(async () => order.map(id => ({ id, ...openTabs.get(id)! })))
        await turnOnFromFirstTab()
        await settle()
        expect(await siteTitles()).toEqual([SECOND_TITLE])
    })

    // A page turn is not read again for ten minutes.
    it.each([
        ["its tab closed before that", false],
        ["a page turned after that", true]
    ])("comes back with a later page of the same chapter opened right after the removal, %s", async (_how, turned) => {
        await addFromFirstTab()
        await openIn(SECOND_TAB, SECOND_URL)
        await settle()
        expect(await siteTitles()).toEqual([SECOND_TITLE])
        if (!turned) {
            openTabs.delete(SECOND_TAB)
            closeTab(SECOND_TAB)
        }
        await remove(SECOND_TITLE)
        if (turned) await openIn(SECOND_TAB, `${SECOND_URL}/2`)
        await settle()
        expect(await siteTitles()).toEqual([])
        await openIn(THIRD_TAB, `${SECOND_URL}/3`)
        await settle()
        expect(await siteTitles()).toEqual([SECOND_TITLE])
    })

    it("does not count against a title of the same name on another site", async () => {
        permissions.contains.mockResolvedValue(false)
        await open()
        await loaded()
        await db.manga.put({
            id: "elsewhere.example:manga:other-title",
            title: "Other",
            normalizedTitle: "other",
            sourceId: "elsewhere.example",
            sourceMangaId: "other-title",
            sourceUrl: "https://elsewhere.example/manga/other-title",
            authors: [],
            status: "unknown",
            addedAt: 1,
            updatedAt: 1
        })
        await remove("elsewhere.example:manga:other-title")
        permissions.contains.mockResolvedValue(true)
        await addFromFirstTab()
        expect(await secondTab()).toMatchObject({ titles: [SECOND_TITLE] })
    })

    // Releases up to 0.35.3 named a title after the folder of its chapters, which every series of a site can have.
    it.each([
        ["as this version names it", "lantern-keeper", "en"],
        ["as a release before named it", "en", "en"],
        ["as this version names it", "lantern-keeper", "issue"],
        ["as a release before named it", "issue", "issue"]
    ])(
        "does not count against another series in a folder of the same name, filed %s (%s, %s)",
        async (_how, name, folder) => {
            const page = (series: string, n: number) => `https://${HOST}/manga/${series}/${folder}/chapter-${n}`
            permissions.contains.mockResolvedValue(false)
            await openIn(SECOND_TAB, page("other-title", 9))
            const lantern = {
                id: `detected:${HOST}:manga:${name}`,
                title: "Lantern Keeper",
                normalizedTitle: "lantern keeper",
                sourceId: `detected:${HOST}`,
                sourceMangaId: name,
                sourceUrl: page("lantern-keeper", 4),
                mangaUrl: `https://${HOST}/manga/lantern-keeper/${folder}`,
                authors: [],
                status: "unknown" as const,
                addedAt: 1,
                updatedAt: 1
            }
            await db.manga.put(lantern)
            await remove(lantern.id)
            permissions.contains.mockResolvedValue(true)
            openTabs.set(FIRST_TAB, { url: page("demo-title", 2), status: "complete" })
            const type = "source:add-from-tab" as const
            const added = addSourceHandlers[type]!({ type, url: page("demo-title", 2), tabId: FIRST_TAB }, fromPopup)
            expect(await added).toMatchObject({ ok: true })
            await settle()
            expect(await siteTitles()).toEqual([SECOND_TITLE])
        }
    )
})

// The rule for every visit: what the reader takes out of the library stays out for as long as the tab stays on the
// page, whatever the page or the browser does with it, and a chapter opened after that adds the title again. One that
// was merged is read on in the title it is part of now.
describe("a title that left the library while its chapter is on screen", () => {
    const ELSEWHERE = "elsewhere.example:manga:another-name"
    const DETECTED = `detected:${HOST}:manga:other-title`
    const NEXT_URL = `https://${HOST}/manga/other-title/chapter-10`

    const removedElsewhere = (clientId: string) =>
        applyRemoteItem({ clientId, title: "x", normalizedTitle: "x", deleted: true, clientUpdatedAt: Date.now() })
    async function mergedAway(id: string): Promise<void> {
        const other = {
            sourceId: "elsewhere.example",
            sourceMangaId: "another-name",
            sourceUrl: "https://elsewhere.example/manga/another-name",
            mangaUrl: "https://elsewhere.example/manga/another-name"
        }
        await db.manga.put({ ...(await db.manga.get(id))!, ...other, id: ELSEWHERE, title: "Another Name" })
        await libraryHandlers["library:merge"]!(
            { type: "library:merge", primaryId: ELSEWHERE, loserIds: [id] },
            fromPopup
        )
    }
    async function restoredAway(): Promise<void> {
        const { listBackups } = await import("../../core/repositories/backups")
        const [backup] = await listBackups()
        const type = "data:backup:restore" as const
        await dataSyncSettingsHandlers[type]!({ type, id: backup!.id }, fromPopup)
    }
    const LEAVES: Record<string, (id: string) => Promise<unknown>> = {
        "was removed": id => remove(id),
        "was cleared with the library": () => libraryHandlers["library:clear"]!({ type: "library:clear" }, fromPopup),
        "was merged into another title": mergedAway,
        "was taken out by a restore": restoredAway,
        "was removed on another device": removedElsewhere
    }

    const reload = async () => {
        await open()
        await loaded()
    }
    const markRead = () =>
        readerHandlers["chapter:track"]!({ type: "chapter:track", url: SECOND_URL }, fromPage(SECOND_TAB, SECOND_URL))
    const SPEAKS: Record<string, () => Promise<unknown>> = {
        "rewrites its fragment": () => scrollTo("#p4"),
        "turns a page": () => scrollTo("?page=4"),
        "is loaded again": reload,
        "is loaded again with only its status told": () => loaded(),
        "reaches its end and is marked read": markRead,
        "still shows its old panel, which reports it": () => panelReport(),
        "rewrites its fragment twice at once": () => Promise.all([scrollTo("#p4"), scrollTo("#p5")]),
        "is told of again after the worker stopped": async () => {
            await restartWorker()
            await scrollTo("#p5")
        },
        "is told of twice while the next worker starts": async () => {
            let start!: () => void
            await restartWorker(new Promise<void>(resolve => (start = resolve)))
            const told = [open(), scrollTo("#p5"), scrollTo("#p6")]
            await new Promise(resolve => setTimeout(resolve, 5))
            start()
            await Promise.all(told)
        },
        "is told of after the worker stopped, and closed at once": async () => {
            await restartWorker()
            const told = scrollTo("#p5")
            openTabs.delete(SECOND_TAB)
            closeTab(SECOND_TAB)
            await told
        },
        "is told of after the worker stopped, and left at once": async () => {
            await restartWorker()
            await Promise.all([scrollTo("#p5"), openIn(SECOND_TAB, `https://${HOST}/`)])
        },
        "is there when the site is turned off and on": async () => {
            await switchOff()
            await turnOnFromFirstTab()
        },
        "is woken in a tab of another number": async () => {
            openTabs.delete(SECOND_TAB)
            openTabs.set(THIRD_TAB, { url: SECOND_URL, status: "complete" })
            await replaceTab(THIRD_TAB, SECOND_TAB)
        },
        "is woken in a tab of another number after the worker stopped, and rewrites its fragment": async () => {
            await restartWorker()
            openTabs.delete(SECOND_TAB)
            openTabs.set(THIRD_TAB, { url: SECOND_URL, status: "complete" })
            const url = `${SECOND_URL}#p4`
            await Promise.all([replaceTab(THIRD_TAB, SECOND_TAB), handleTabUpdated(THIRD_TAB, { url }, { url })])
        }
    }
    const MERGED = "was merged into another title"
    const readFurther = async () => (await db.manga.get(ELSEWHERE))?.lastReadChapterNumber
    const pairs = (speaks: string[]) =>
        Object.keys(LEAVES).flatMap(how => speaks.map(what => ({ how, what, leave: LEAVES[how]! })))

    it.each(pairs(Object.keys(SPEAKS)))("on an added site: it $how, then the page $what", async at => {
        const { createBackup } = await import("../../core/repositories/backups")
        await addFromFirstTab()
        await createBackup("auto")
        await open()
        await loaded()
        await settle()
        expect(await siteTitles()).toEqual([SECOND_TITLE])
        // The wait between page turns is over by the time a reader does this.
        await restartWorker()

        await at.leave(SECOND_TITLE)
        const kept = await db.manga.toCollection().primaryKeys()
        await SPEAKS[at.what]!()
        await settle()
        expect(await db.manga.toCollection().primaryKeys()).toEqual(kept)

        await openIn(THIRD_TAB, NEXT_URL)
        await settle()
        expect(await siteTitles()).toEqual(at.how === MERGED ? [] : [SECOND_TITLE])
        if (at.how === MERGED) expect(await readFurther()).toBe(10)
    })

    it.each(
        pairs([
            "is loaded again",
            "still shows its old panel, which reports it",
            "is told of again after the worker stopped"
        ])
    )("on a site never added: it $how, then the page $what", async at => {
        const { createBackup } = await import("../../core/repositories/backups")
        await createBackup("auto")
        await open()
        await loaded()
        await panelReport()
        expect(await siteTitles()).toEqual([DETECTED])

        await at.leave(DETECTED)
        const kept = await db.manga.toCollection().primaryKeys()
        await SPEAKS[at.what]!()
        for (const report of [{}, { markRead: true }]) {
            const answer =
                at.how === MERGED ? { tracked: true, mangaId: ELSEWHERE } : { tracked: false, reason: "not-kept" }
            expect(await panelReport(report)).toMatchObject({ supported: true, ...answer })
        }
        await settle()
        expect(await db.manga.toCollection().primaryKeys()).toEqual(kept)

        const type = "work:track-detected" as const
        await openIn(SECOND_TAB, NEXT_URL)
        await readerHandlers[type]!({ type, url: NEXT_URL }, fromPage(SECOND_TAB, NEXT_URL))
        expect(await siteTitles()).toEqual(at.how === MERGED ? [] : [DETECTED])
        if (at.how === MERGED) expect(await readFurther()).toBe(10)
    })

    describe("on a site whose addresses name the chapter and not the series", () => {
        const id = "numbers.example"
        const mangaId = `${id}:manga:quiet-harbor`
        let read = async () => {}
        beforeEach(() => {
            read = async () => {}
            const series = { id: mangaId, title: "Quiet Harbor", normalizedTitle: "quiet harbor", authors: [] }
            const manga = {
                manga: { ...series, status: "unknown", addedAt: 1, updatedAt: 1 },
                sourceId: id,
                sourceMangaId: "quiet-harbor",
                url: `https://${id}/series/quiet-harbor`
            }
            const manifest = { id, name: id, domains: [id], languages: ["en"], capabilities: ["chapters"] }
            sourceRegistry.register({
                manifest: { ...manifest, requestRateLimit: { requests: 1, intervalMs: 1 }, fixtureVersion: 1 },
                match: (url: URL) => (url.hostname === id && url.pathname.startsWith("/read") ? "chapter" : "none"),
                resolveManga: async () => manga,
                listChapters: async () => [],
                resolveChapter: async ({ url }: { url: URL }) => {
                    await read()
                    const sourceChapterId = /\d+/.exec(url.pathname + url.search)![0]
                    const chapter = { id: `${id}:chapter:${sourceChapterId}`, title: "", url: url.href, language: "en" }
                    const ids = { mangaId, sourceId: id, sourceChapterId, sortKey: 1 }
                    return { manga, chapter: { ...chapter, ...ids }, pages: [] }
                }
            } as unknown as SourceAdapter)
        })
        afterEach(() => sourceRegistry.unregister(id))

        it.each([
            ["path", (n: number) => `https://${id}/read/${n}`],
            ["query", (n: number) => `https://${id}/read?no=${n}`]
        ])("it stays out, and the next chapter adds it, the chapter named by the %s", async (_where, address) => {
            await openIn(SECOND_TAB, address(8812))
            await settle()
            expect(await db.manga.toCollection().primaryKeys()).toEqual([mangaId])
            await remove(mangaId)
            await openIn(SECOND_TAB, `${address(8812)}#p4`)
            await settle()
            expect(await db.manga.count()).toBe(0)
            await openIn(SECOND_TAB, address(8813))
            await settle()
            expect(await db.manga.toCollection().primaryKeys()).toEqual([mangaId])
        })

        it("it stays out when a Mark read was still being read and the tab was closed", async () => {
            const url = `https://${id}/read/8812`
            await openIn(SECOND_TAB, url)
            await settle()
            let release!: () => void
            const reading = new Promise<void>(resolve => (release = resolve))
            const asked = vi.fn()
            read = async () => {
                asked()
                await reading
            }
            const type = "chapter:track" as const
            const marked = readerHandlers[type]!({ type, url }, fromPage(SECOND_TAB, url))
            await vi.waitFor(() => expect(asked).toHaveBeenCalled())
            openTabs.delete(SECOND_TAB)
            closeTab(SECOND_TAB)
            await remove(mangaId)
            release()
            expect(await marked).toMatchObject({ tracked: false, reason: "not-kept" })
            expect(await db.manga.count()).toBe(0)
        })
    })
    it("goes on being read on the title it was merged into, when that is on the site", async () => {
        await addFromFirstTab()
        await openIn(SECOND_TAB, SECOND_URL)
        await settle()
        const primaryId = `${HOST}:manga:demo-title`
        await captureChapter(FIRST_URL)
        await settle()
        await libraryHandlers["library:merge"]!(
            { type: "library:merge", primaryId, loserIds: [SECOND_TITLE] },
            fromPopup
        )
        await scrollTo("#p4")
        await settle()
        expect(await db.manga.toCollection().primaryKeys()).toEqual([primaryId])
        expect(await db.manga.get(primaryId)).toMatchObject({ lastReadChapterNumber: 9 })
    })
})

describe("a tab the browser puts in the place of another", () => {
    const wake = async (url: string) => {
        openTabs.delete(SECOND_TAB)
        openTabs.set(THIRD_TAB, { url, status: "complete" })
        await replaceTab(THIRD_TAB, SECOND_TAB)
        await settle()
    }

    it("takes its visit along: nothing is recorded twice, and one not recorded yet still is", async () => {
        await siteSwitchedOff()
        await open()
        await loaded()
        await wake(SECOND_URL)
        expect(await keptPages()).toMatchObject([[THIRD_TAB, { page: SECOND_URL, recorded: false }]])
        await turnOnFromFirstTab()
        expect(await secondTab()).toMatchObject({ titles: [SECOND_TITLE], read: 1 })
        expect(panelOn(THIRD_TAB)).toBe("followed")
    })

    it("has its own chapter recorded when it shows another page", async () => {
        await addFromFirstTab()
        await open()
        await loaded()
        await wake(`https://${HOST}/manga/third-title/chapter-4`)
        expect(await db.manga.get(`${HOST}:manga:third-title`)).toMatchObject({ lastReadChapterNumber: 4 })
        expect(panelOn(THIRD_TAB)).toBe("followed")
    })

    it.each(["the same", "the next"])("is not read again when it is put to sleep, by %s worker", async worker => {
        const { setReadingStatus } = await import("../../core/repositories/titles")
        await addFromFirstTab()
        await openIn(SECOND_TAB, SECOND_URL)
        await settle()
        await setReadingStatus(SECOND_TITLE, "dropped")
        const before = await db.manga.get(SECOND_TITLE)
        if (worker === "the next") await restartWorker()
        openTabs.delete(SECOND_TAB)
        openTabs.set(THIRD_TAB, { url: SECOND_URL, status: "unloaded" })
        await new Promise(resolve => setTimeout(resolve, 5))
        await replaceTab(THIRD_TAB, SECOND_TAB)
        await settle()
        expect(await db.manga.get(SECOND_TITLE)).toEqual(before)
    })
})

describe("the chapter on screen when its site is followed automatically", () => {
    beforeEach(() => {
        settings.autoFollowDetected = true
    })

    it("is recorded, with the site's panel", async () => {
        await open()
        await loaded()
        expect(sourceRegistry.get(HOST)).toBeDefined()
        expect(await secondTab()).toEqual(RECORDED_ONCE)
    })

    it("is recorded once when the panel had reported it", async () => {
        settings.autoFollowDetected = false
        await open()
        await loaded()
        await panelReport()
        settings.autoFollowDetected = true
        await handleTabUpdated(SECOND_TAB, { status: "loading" }, { url: SECOND_URL })
        await loaded()
        expect(await secondTab()).toEqual(RECORDED_ONCE)
    })

    it("does not bring back a title removed from the open page", async () => {
        settings.autoFollowDetected = false
        await open()
        await loaded()
        await panelReport()
        await remove(`detected:${HOST}:manga:other-title`)
        settings.autoFollowDetected = true
        await handleTabUpdated(SECOND_TAB, { status: "loading" }, { url: SECOND_URL })
        await loaded()
        expect(sourceRegistry.get(HOST)).toBeDefined()
        expect(await secondTab()).toMatchObject({ titles: [], chapters: [] })
    })
})

it("reads a few chapters at once when a site with sixty of them open is turned on", async () => {
    await siteSwitchedOff()
    const chapters = Array.from({ length: 60 }, (_, i) => `https://${HOST}/manga/shelf-${i}x/chapter-3`)
    for (const [i, url] of chapters.entries()) await openIn(100 + i, url)
    let reading = 0
    let most = 0
    const match = sourceRegistry.match.bind(sourceRegistry)
    vi.spyOn(sourceRegistry, "match").mockImplementation(url => {
        const source = match(url)
        if (!source) return undefined
        const resolveChapter: typeof source.resolveChapter = async (...input) => {
            most = Math.max(most, ++reading)
            await new Promise(resolve => setTimeout(resolve, 1))
            reading--
            return await source.resolveChapter(...input)
        }
        return { ...source, resolveChapter }
    })
    await turnOnFromFirstTab()
    for (const i of chapters.keys()) await vi.waitFor(() => expect(panelOn(100 + i)).toBe("followed"))
    await settle()
    expect(most).toBe(3)
    expect((await db.chapters.where("url").anyOf(chapters).toArray()).map(row => row.url).sort()).toEqual(
        chapters.sort()
    )
    for (const i of chapters.keys()) closeTab(100 + i)
})

describe("tabs the browser restored when it started", () => {
    // The browser closes, which ends its session storage, and starts again with the same tabs under other numbers. An
    // installed or updated extension finds its session storage empty too. Given `ready`, the sites are added after it.
    async function restartBrowser(ready?: Promise<void>): Promise<void> {
        await settle()
        await fakeBrowser.storage.session.clear()
        const { url } = openTabs.get(SECOND_TAB)!
        openTabs.delete(SECOND_TAB)
        openTabs.set(THIRD_TAB, { url, status: "loading" })
        vi.resetModules()
        run(await loadBackground())
        void startVisits()
        const registered = beginUserSourcesInit(async () => {
            await ready
            await resyncStoredArchProfiles()
        })
        if (!ready) await registered
    }
    const restored = async (url = SECOND_URL) => {
        await handleTabUpdated(THIRD_TAB, { url, status: "loading" }, { url })
        openTabs.set(THIRD_TAB, { url, status: "complete" })
        await handleTabUpdated(THIRD_TAB, { status: "complete" }, { url })
        await settle()
    }

    it("do not bring back a title removed before, and do once the next chapter is opened", async () => {
        await addFromFirstTab()
        await openIn(SECOND_TAB, SECOND_URL)
        await settle()
        await remove(SECOND_TITLE)
        await restartBrowser()
        await handleTabUpdated(THIRD_TAB, { url: "about:blank", status: "loading" }, { url: "about:blank" })
        await restored()
        expect(await siteTitles()).toEqual([])
        expect(panelOn(THIRD_TAB)).toBe("followed")
        await restartWorker()
        await restored()
        expect(await siteTitles()).toEqual([])
        await restored(`https://${HOST}/manga/other-title/chapter-10`)
        expect(await siteTitles()).toEqual([SECOND_TITLE])
    })

    it("go on moving a title that is in the library", async () => {
        await addFromFirstTab()
        await openIn(SECOND_TAB, SECOND_URL)
        await settle()
        await db.progress.clear()
        await db.manga.update(SECOND_TITLE, { lastReadChapterNumber: 5 })
        await restartBrowser()
        await restored()
        expect(await db.manga.get(SECOND_TITLE)).toMatchObject({ lastReadChapterNumber: 9 })
    })

    it("do not bring back a title removed before when they are told of twice at once", async () => {
        await addFromFirstTab()
        await openIn(SECOND_TAB, SECOND_URL)
        await settle()
        await remove(SECOND_TITLE)
        let start!: () => void
        await restartBrowser(new Promise<void>(resolve => (start = resolve)))
        const told = [restored(), restored(`${SECOND_URL}#p4`)]
        await new Promise(resolve => setTimeout(resolve, 5))
        start()
        await Promise.all(told)
        expect(await siteTitles()).toEqual([])
    })

    // A browser started by a chapter link, or an extension just installed or updated: nobody removed anything.
    it("add a title nobody removed, on an added site, however the reader goes on", async () => {
        await addFromFirstTab()
        for (const goesOn of [
            () => restored(),
            () =>
                readerHandlers["chapter:track"]!(
                    { type: "chapter:track", url: SECOND_URL },
                    fromPage(THIRD_TAB, SECOND_URL)
                )
        ]) {
            openTabs.set(SECOND_TAB, { url: SECOND_URL, status: "loading" })
            await restartBrowser()
            await goesOn()
            await settle()
            expect(await db.manga.get(SECOND_TITLE)).toMatchObject({ lastReadChapterNumber: 9 })
            await db.manga.delete(SECOND_TITLE)
        }
    })

    it.each([{}, { markRead: true }])(
        "add a title nobody removed, on a site never added, reported %o",
        async report => {
            openTabs.set(SECOND_TAB, { url: SECOND_URL, status: "complete" })
            await restartBrowser()
            await restored()
            expect(panelOn(THIRD_TAB)).toBe("detected")
            const type = "work:track-detected" as const
            const answer = readerHandlers[type]!({ type, url: SECOND_URL, ...report }, fromPage(THIRD_TAB, SECOND_URL))
            expect(await answer).toMatchObject({ tracked: true })
        }
    )

    it("list their chapter on a title in the library with mark read on visit off", async () => {
        await addFromFirstTab()
        await openIn(SECOND_TAB, `https://${HOST}/manga/other-title/chapter-8`)
        await settle()
        settings.markReadOnVisit = false
        openTabs.set(SECOND_TAB, { url: SECOND_URL, status: "loading" })
        await restartBrowser()
        await restored()
        expect(await db.chapters.where("url").equals(SECOND_URL).count()).toBe(1)
    })

    it("do not count for a chapter opened from one of them while the added sites are not there yet", async () => {
        const series = `https://${HOST}/manga/other-title`
        await addFromFirstTab()
        openTabs.set(SECOND_TAB, { url: series, status: "complete" })
        let start!: () => void
        await restartBrowser(new Promise<void>(resolve => (start = resolve)))
        const told = [handleTabUpdated(THIRD_TAB, { url: series, status: "loading" }, { url: series })]
        await new Promise(resolve => setTimeout(resolve, 5))
        openTabs.set(THIRD_TAB, { url: SECOND_URL, status: "loading" })
        told.push(restored())
        start()
        await Promise.all(told)
        expect(await siteTitles()).toEqual([SECOND_TITLE])
    })

    it.each([
        ["moves its title", true],
        ["is added", false]
    ])("hold a chapter opened while its site was off, which %s when that is turned on", async (_what, isKept) => {
        await addFromFirstTab()
        if (isKept) await openIn(SECOND_TAB, `https://${HOST}/manga/other-title/chapter-8`)
        await settle()
        await switchOff()
        await openIn(SECOND_TAB, SECOND_URL)
        await restartBrowser()
        await restored()
        await turnOnFromFirstTab()
        await settle()
        expect(await db.manga.get(SECOND_TITLE)).toMatchObject({ lastReadChapterNumber: 9 })
    })

    it.each([
        ["the chapter", SECOND_URL],
        ["its third page", `${SECOND_URL}/3`]
    ])("are not read again when the site they were read on is turned off and on, at %s", async (_page, url) => {
        const { setReadingStatus } = await import("../../core/repositories/titles")
        await addFromFirstTab()
        await openIn(SECOND_TAB, url)
        await settle()
        expect(await siteTitles()).toEqual([SECOND_TITLE])
        await setReadingStatus(SECOND_TITLE, "dropped")
        await switchOff()
        await restartBrowser()
        openTabs.set(THIRD_TAB, { url, status: "complete" })
        await turnOnFromFirstTab()
        await settle()
        expect(await db.manga.get(SECOND_TITLE)).toMatchObject({ readingStatus: "dropped" })
    })

    it("do not count against a tab opened after the start", async () => {
        await addFromFirstTab()
        await openIn(SECOND_TAB, SECOND_URL)
        await settle()
        await remove(SECOND_TITLE)
        await restartBrowser()
        await settle()
        await openIn(SECOND_TAB, SECOND_URL)
        await settle()
        expect(await siteTitles()).toEqual([SECOND_TITLE])
    })
})

// Only the page can tell that the folder in front of its series is one of the site, by a link to the series.
it("records a chapter of a series in another folder of the site, open when that is added", async () => {
    const chapter = (series: string, n: number) => `https://${HOST}/comics/${series}/chapter-${n}`
    permissions.contains.mockResolvedValue(false)
    pageSignals.mockImplementation(async (id: number) => {
        const { url } = openTabs.get(id)!
        return { ...signalsOf(url), links: [{ href: new URL(url).pathname.replace(/\/[^/]*$/, ""), text: "Series" }] }
    })
    openTabs.set(FIRST_TAB, { url: chapter("drama/demo-title", 2), status: "complete" })
    await openIn(SECOND_TAB, chapter("action/other-title", 9))
    permissions.contains.mockResolvedValue(true)
    const request = { type: "source:add-from-tab" as const, url: chapter("drama/demo-title", 2), tabId: FIRST_TAB }
    expect(await addSourceHandlers["source:add-from-tab"]!(request, fromPopup)).toMatchObject({ ok: true })
    await settle()
    expect(await siteTitles()).toEqual([SECOND_TITLE])
    expect(panelOn(SECOND_TAB)).toBe("followed")
})

it("records a chapter open on its second page when the site is added within a minute", async () => {
    const chapter = (slug: string, id: string) => `https://${HOST}/manga/${slug}/chapter/${id}`
    const asking = chapter("demo-title", "7c9e6679-7425-40de-944b-e07fc1f90ae7")
    permissions.contains.mockResolvedValue(false)
    openTabs.set(FIRST_TAB, { url: asking, status: "complete" })
    await openIn(SECOND_TAB, `${chapter("other-title", "0f8fad5b-d9cb-469f-a165-70867728950e")}/2`)
    permissions.contains.mockResolvedValue(true)
    pageSignals.mockImplementation(async (id: number) => ({
        url: openTabs.get(id)!.url,
        ogTitle: "Demo Chapter 2",
        links: [
            { href: "/manga/demo-title/chapter/1b4e28ba-2fa1-41d2-883f-0016d3cca427", text: "Chapter 1" },
            { href: new URL(asking).pathname, text: "Chapter 2" }
        ],
        images: [],
        largeImages: 6,
        readerContainer: true
    }))
    const request = { type: "source:add-from-tab" as const, url: asking, tabId: FIRST_TAB }
    expect(await addSourceHandlers["source:add-from-tab"]!(request, fromPopup)).toMatchObject({ ok: true })
    await settle()
    expect(panelOn(SECOND_TAB)).toBe("followed")
    expect(await siteTitles()).toEqual([SECOND_TITLE])
})

it.each(READS)("records nothing for a site removed while its chapter was being read (%s)", async how => {
    await addFromFirstTab()
    await settle()
    const reading = holdChapterRead(how)
    const capture = captureChapter(SECOND_URL)
    await reading.started()
    await deleteImportedProfile(HOST)
    reading.release()
    await capture
    expect(await secondTab()).toMatchObject({ titles: [], chapters: [] })
})

describe("the reading position with mark read on visit off", () => {
    const chapter = (n: number) => `https://${HOST}/manga/other-title/chapter-${n}`
    const position = async () => {
        await settle()
        const { lastReadChapterNumber, lastReadChapterId } = (await db.manga.get(SECOND_TITLE)) ?? {}
        return {
            lastReadChapterNumber,
            lastReadChapterId,
            progress: await db.progress.toArray(),
            history: await db.historyEvents.toArray()
        }
    }

    it.each(READS)("stays where it is when another chapter of an added site is opened (%s)", async how => {
        await addFromFirstTab()
        await openIn(SECOND_TAB, chapter(9))
        const before = await position()
        expect(before.lastReadChapterNumber).toBe(9)
        settings.markReadOnVisit = false
        const reading = holdChapterRead(how)
        reading.release()

        for (const n of [12, 3]) await openIn(SECOND_TAB, chapter(n))

        expect(await position()).toEqual(before)
        const urls = (await db.chapters.where("mangaId").equals(SECOND_TITLE).toArray()).map(row => row.url)
        expect(urls.sort()).toEqual([12, 3, 9].map(chapter))
    })
})

async function keptPages(): Promise<unknown> {
    await settle()
    return (await fakeBrowser.storage.session.get("openChapterPages")).openChapterPages ?? []
}

it("keeps the page of a site that was never added without its query, and only while the tab is on it", async () => {
    permissions.contains.mockResolvedValue(false)
    const page = "https://nobody.example/manga/secret/chapter-1"
    const leaveFor = (url: string) => handleTabUpdated(SECOND_TAB, { url, status: "loading" }, { url })
    for (const next of ["https://nobody.example/", "chrome://newtab/", "chrome-extension://amr-id/library.html"]) {
        await openIn(SECOND_TAB, `${page}?token=abc#key`)
        expect(await keptPages()).toEqual([[SECOND_TAB, { page, order: expect.any(Number), recorded: false }]])
        await leaveFor(next)
        expect(await keptPages()).toEqual([])
    }
    await openIn(SECOND_TAB, page)
    closeTab(SECOND_TAB)
    expect(await keptPages()).toEqual([])
})

it("keeps nothing of a private tab, whose chapter is not recorded when its site is added", async () => {
    const page = { url: SECOND_URL, incognito: true }
    openTabs.set(SECOND_TAB, { ...page, status: "complete" })
    await handleTabUpdated(SECOND_TAB, { url: SECOND_URL, status: "loading" }, page)
    await handleTabUpdated(SECOND_TAB, { status: "complete" }, page)
    expect(await keptPages()).toEqual([])
    await restartWorker()
    await addFromFirstTab()
    await settle()
    expect(await siteTitles()).toEqual([])
    await db.manga.put({ ...(await db.manga.toArray())[0]!, id: SECOND_TITLE, sourceMangaId: "other-title" })
    await remove(SECOND_TITLE)
    expect(JSON.stringify(await fakeBrowser.storage.session.get())).not.toContain("other-title")
})

describe("a worker that stopped while a chapter was read", () => {
    const THIRD_URL = `https://${HOST}/manga/third-title/chapter-4`
    const titles = async () => (await db.manga.toArray()).map(manga => manga.id).sort()

    it("still records the chapters open in two other tabs when their site is added", async () => {
        permissions.contains.mockResolvedValue(false)
        await openIn(SECOND_TAB, SECOND_URL)
        await restartWorker()
        await openIn(THIRD_TAB, THIRD_URL)
        await restartWorker()
        permissions.contains.mockResolvedValue(true)
        await addFromFirstTab()
        expect(await secondTab()).toEqual(RECORDED_ONCE)
        expect(await titles()).toContain(`${HOST}:manga:third-title`)
        expect(panelOn(THIRD_TAB)).toBe("followed")
    })

    it("still records it when the site is turned on, and once only", async () => {
        await siteSwitchedOff()
        await openIn(SECOND_TAB, SECOND_URL)
        await restartWorker()
        await turnOnFromFirstTab()
        expect(await secondTab()).toEqual(RECORDED_ONCE)
        const visits = await db.historyEvents.count()
        await switchOff()
        await restartWorker()
        await turnOnFromFirstTab()
        await settle()
        expect(await db.historyEvents.count()).toBe(visits)
    })

    it.each([
        ["before the removal", true, false],
        ["after it", false, true],
        ["before and after it", true, true]
    ])("keeps a removed title out, stopped %s", async (_when, before, after) => {
        await openedWhileOff()
        await openIn(THIRD_TAB, THIRD_URL)
        if (before) await restartWorker()
        await remove(SECOND_TITLE)
        if (after) await restartWorker()
        await scrollTo("#p4")
        await turnOnFromFirstTab()
        await settle()
        expect(await titles()).toEqual([`${HOST}:manga:third-title`])
    })

    it("does not bring cleared history back", async () => {
        await open()
        await loaded()
        await panelReport()
        await restartWorker()
        await libraryHandlers["library:clear-history"]!({ type: "library:clear-history" }, fromPopup)
        await restartWorker()
        await addFromFirstTab()
        expect(await secondTab()).toMatchObject({ titles: [SECOND_TITLE] })
        expect(await db.progress.count()).toBe(0)
        expect(await db.historyEvents.count()).toBe(0)
    })

    it("keeps nothing of a tab opened and closed while the next one is still starting", async () => {
        permissions.contains.mockResolvedValue(false)
        let start!: () => void
        await restartWorker(new Promise<void>(resolve => (start = resolve)))
        const opening = open()
        await new Promise(resolve => setTimeout(resolve, 5))
        openTabs.delete(SECOND_TAB)
        closeTab(SECOND_TAB)
        start()
        await opening
        expect(await keptPages()).toEqual([])
    })

    it("handles a page opened, and a title removed, while the next one is still starting", async () => {
        await openedWhileOff()
        await openIn(THIRD_TAB, THIRD_URL)
        let start!: () => void
        await restartWorker(new Promise<void>(resolve => (start = resolve)))
        const next = `https://${HOST}/manga/other-title/chapter-10`
        openTabs.set(SECOND_TAB, { url: next, status: "loading" })
        const opening = handleTabUpdated(SECOND_TAB, { url: next, status: "loading" }, { url: next })
        const removing = remove(SECOND_TITLE)
        await vi.waitFor(async () => expect(await db.manga.get(SECOND_TITLE)).toBeUndefined())
        start()
        await Promise.all([opening, removing])
        await turnOnFromFirstTab()
        await settle()
        expect(await titles()).toEqual([`${HOST}:manga:third-title`])
    })
})

it("does not bring cleared history back when a chapter recorded as detected gets its site", async () => {
    await open()
    await loaded()
    await panelReport()
    expect(await db.progress.count()).toBe(1)
    await libraryHandlers["library:clear-history"]!({ type: "library:clear-history" }, fromPopup)
    await addFromFirstTab()
    expect(await secondTab()).toMatchObject({ titles: [SECOND_TITLE] })
    expect(await db.progress.count()).toBe(0)
    expect(await db.historyEvents.count()).toBe(0)
})
