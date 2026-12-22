import "fake-indexeddb/auto"
import { sourceRegistry } from "@amr/sources"
import type { CaptureSignals, SiteProfile } from "@amr/source-engine"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import type { HandlerContext } from "../../background/handler-types"
import { db } from "../../core/db/database"
import { _resetProtectedStoreForTests } from "../../core/protected-store"
import { storageReturnsCopies } from "../../test-support/fake-storage"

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
const settings = vi.hoisted(() => ({ language: "en", autoAdd: true, markReadOnVisit: true }))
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

const { addSourceHandlers } = await import("./add-source-handlers")
const { readerHandlers } = await import("../on-page/handlers")
const { fixItHandlers } = await import("./fix-it-handlers")
const { libraryHandlers } = await import("../library/handlers")
const { closeTab, handleTabUpdated } = await import("../on-page/tab-updated")
const { backgroundWorkSettled, captureChapter } = await import("../on-page/capture")
const { applyRemoteItem } = await import("../account-sync/account-handlers")
const { beginUserSourcesInit } = await import("../../background/user-sources-ready")
const { deleteImportedProfile, resyncStoredArchProfiles } = await import("./arch-sources")
const { putArchProfile } = await import("../../core/repositories/sources")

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
        await new Promise(resolve => setTimeout(resolve, 0))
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

const openTabs = new Map<number, { url: string; status: string }>()

afterEach(settle)

beforeEach(async () => {
    vi.clearAllMocks()
    settings.autoAdd = true
    settings.markReadOnVisit = true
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
        const { dataSyncSettingsHandlers } = await import("../data-sync/data-sync-settings-handlers")
        await addFromFirstTab()
        await createBackup("auto")
        const [backup] = await listBackups()
        await openIn(SECOND_TAB, `https://${HOST}/manga/other-title/chapter-8`)
        await settle()
        await switchOff()
        await open()
        await loaded()
        await dataSyncSettingsHandlers["data:backup:restore"]!(
            { type: "data:backup:restore", id: backup!.id },
            fromPopup
        )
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

it("keeps nothing of a page on a site that was never added, and no private tab's visit at all", async () => {
    permissions.contains.mockResolvedValue(false)
    await openIn(SECOND_TAB, "https://nobody.example/manga/secret/chapter-1?token=abc")
    expect(await fakeBrowser.storage.session.get()).toEqual({})

    openTabs.set(THIRD_TAB, { url: SECOND_URL, status: "complete" })
    await handleTabUpdated(THIRD_TAB, { url: SECOND_URL, status: "loading" }, { url: SECOND_URL, incognito: true })
    permissions.contains.mockResolvedValue(true)
    await addFromFirstTab()
    await settle()
    expect(await siteTitles()).toEqual([])
    expect(await fakeBrowser.storage.session.get()).toEqual({})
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
