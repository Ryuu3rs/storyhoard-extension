import { looksLikeChapterUrl, looksLikeReaderPage } from "@amr/source-engine"
import {
    addSourceFromTab,
    captureTabSignals,
    chapterBesideSeries,
    deriveSeedListOnVisit,
    findSource,
    findUpgradeableSeed,
    getSourceById,
    isAddableUrl,
    isInternalTab,
    isInternalUrl,
    isPostOutsideSeries,
    knownSourceFor,
    learnSiteChapterAddress,
    linksToItsSeries,
    onSourceDomain,
    readingSourceFor,
    sourceAddressFor
} from "../sources"
import { chapterUrlWithoutPage } from "../../core/chapter-urls"
import { trackExternalChapter } from "../../core/repositories/chapters"
import { getSettings } from "../../settings"
import { captureChapter, clearAddAvailableBadge, inBackground, nameTitleFromTab, setAddAvailableBadge } from "./capture"
import { coverTitleFromTab } from "./page-cover"
import { injectPanelForTab } from "./panel-injection"
import {
    chapterSourceOf,
    forgetVisit,
    isChapterPage,
    isOnVisit,
    moveVisit,
    noteVisit,
    onVisit,
    tabChange,
    takeVisit,
    visitLost,
    whileRecording,
    type TabChange,
    type Visit
} from "./unrecorded-visits"
import { isStorageFailure, visitNotStored, visitStored } from "./unstored-visit"
import { userSourcesReady } from "../../background/user-sources-ready"

// A single-page reader changes its address without a page load: tabs.onUpdated reports the new url
// but never status "complete". The page is given a moment to render the new chapter before it is
// inspected.
const SPA_SETTLE_MS = 1200

// Which page an address is: origin, path and query. The #fragment only counts for "#/..." routing, so a
// reader that rewrites the fragment as the user scrolls is still one page, while ?ch=5 and ?ch=6 are two.
function pageKey(url: URL): string {
    return url.origin + url.pathname + url.search + (url.hash.startsWith("#/") ? url.hash : "")
}

// The last page a tab was offered "add" for, so the url event and the later "complete" event for the
// same navigation inspect the page once.
const offeredUrl = new Map<number, string>()

// The check running for each tab right now. The url event and the settle timer can both reach
// offerAddIfReader for the same navigation while the first is still awaiting host access or tab signals,
// so the "already offered" check has not been reached yet; this coalesces them to one run, which is what
// stops a detected page being injected (and auto-followed) twice. A new page, or a reload of the same
// one, replaces the run, and the old run stops at its next step.
type OfferRun = { page: string }
const offering = new Map<number, OfferRun>()

// Many readers draw their pages with their own script a moment after the browser reports the load
// finished, so a page that host access lets us read is looked at again after these delays.
const RECHECK_DELAYS_MS = [1500, 4000]

async function hasHostAccess(origin: string): Promise<boolean> {
    try {
        return await browser.permissions.contains({ origins: [`${origin}/*`] })
    } catch {
        return false
    }
}

// With host access held the page itself decides, not its address, so a reader whose chapter address
// carries no number (an opaque id, a page counter) is still found. A page that is not a reader yet is
// looked at again while its own script may still be drawing it; the checks stop as soon as the tab is
// on another page. Everything read stays in this worker.
async function pageIsReader(tabId: number, url: URL, run: OfferRun): Promise<boolean> {
    for (let attempt = 0; ; attempt++) {
        const signals = await captureTabSignals(tabId)
        if (!signals || offering.get(tabId) !== run) return false
        let seen: URL
        try {
            seen = new URL(signals.url)
        } catch {
            return false
        }
        if (pageKey(seen) !== run.page) return false
        if (looksLikeReaderPage(signals)) return true
        const delay = RECHECK_DELAYS_MS[attempt]
        if (delay === undefined) return false
        await new Promise<void>(resolve => setTimeout(resolve, delay))
        if (offering.get(tabId) !== run) return false
    }
}

// Offer the toolbar "+" hint on a reader page the extension does not recognise (or only recognises as
// a tracking-only stand-in). Without host access nothing may be read, so only the (deliberately
// strict) address check applies and a wiki or podcast page whose address merely ends in "chapter-3"
// or "episode-12" is not flagged. With access, the page itself must show it is a reader (page-sized
// images or a reader container). No network request is made either way.
//
// When access is held, the page is confirmed a reader and nothing recognises the site at all, the
// observe-only panel is put on it too: the grant the user gave (for this site, or "Detect on all
// sites") is what makes that possible, and the panel only watches the user's own tab. A page with no
// access gets the hint and nothing more.
async function offerAddIfReader(tabId: number, rawUrl: string): Promise<void> {
    let url: URL
    try {
        url = new URL(rawUrl)
    } catch {
        return
    }
    const page = pageKey(url)
    if (offeredUrl.get(tabId) === page || offering.get(tabId)?.page === page) return
    const run: OfferRun = { page }
    offering.set(tabId, run)
    try {
        const known = knownSourceFor(url)
        if (known && !(await findUpgradeableSeed(url))) return
        if (!isAddableUrl(url)) return
        const hasAccess = await hasHostAccess(url.origin)
        const chapterAddress = looksLikeChapterUrl(rawUrl)
        if (!hasAccess && !chapterAddress) return
        if (hasAccess && !(await pageIsReader(tabId, url, run))) return
        if (offering.get(tabId) !== run) return
        // Added or turned on from another tab while this page was being checked.
        if (!known && knownSourceFor(url)) {
            if (chapterSourceOf(rawUrl)) await showFollowedPage(tabId, rawUrl)
            return
        }
        offeredUrl.set(tabId, page)
        // The hint is cosmetic: a failed badge must not cost the page its panel.
        await setAddAvailableBadge(tabId).catch(() => undefined)
        if (!known && chapterSourceOf(rawUrl)) {
            await clearAddAvailableBadge(tabId).catch(() => {})
            await showFollowedPage(tabId, rawUrl)
            return
        }
        if (hasAccess && !known) {
            const injected = await injectPanelForTab(tabId, rawUrl, "detected").catch(() => false)
            // Following adds the site with no click, so it needs the address to say "chapter" as well as
            // the page: any page with a few large images passes the content check alone.
            if (injected && chapterAddress) await followIfOptedIn(tabId, rawUrl)
        }
    } finally {
        if (offering.get(tabId) === run) offering.delete(tabId)
    }
}

// The opt-in "follow recognised sites automatically" setting (off unless the user turned it on). It runs
// the same add pipeline the toolbar popup's Add does, on a site whose access the user already granted;
// without the setting a detected page is only ever offered the popup's Add.
async function followIfOptedIn(tabId: number, rawUrl: string): Promise<void> {
    const settings = await getSettings().catch(() => undefined)
    if (settings?.autoFollowDetected !== true) return
    await onVisit(tabId, rawUrl, async ({ visit }) => {
        const added = await addSourceFromTab({ url: rawUrl, tabId }).catch(() => undefined)
        // The add leaves the chapter on screen to the popup it is asked from, and nothing asked here.
        if (added?.ok) void captureVisit(chapterUrlWithoutPage(rawUrl), visit)
    })
}

async function offerAfterSettle(tabId: number, rawUrl: string): Promise<void> {
    if (!looksLikeChapterUrl(rawUrl)) {
        let origin: string
        try {
            origin = new URL(rawUrl).origin
        } catch {
            return
        }
        if (!(await hasHostAccess(origin))) return
    }
    await new Promise<void>(resolve => setTimeout(resolve, SPA_SETTLE_MS))
    let current: { url?: string | undefined; status?: string | undefined } | undefined
    try {
        current = await browser.tabs.get(tabId)
    } catch {
        return
    }
    // Moved on again, or a full page load is still in flight (its own "complete" event handles it).
    if (!current || current.url !== rawUrl || current.status === "loading") return
    await offerAddIfReader(tabId, rawUrl)
}

async function captureVisit(url: string, visit: Visit): Promise<void> {
    await whileRecording(visit, mayAdd => captureChapter(url, mayAdd)).catch(async error => {
        console.warn("[StoryHoard] Automatic chapter capture failed", error)
        if (!isStorageFailure(error)) return
        // Loading the page again records it once storage works.
        await visitLost(visit)
        await visitNotStored(error)
    })
}

// A visit is recorded when the tab's address changes. One that came before its site was added or turned on is
// recorded here instead, once.
async function showFollowedPage(tabId: number, rawUrl: string): Promise<void> {
    const mayAdd = await takeVisit(tabId, rawUrl)
    // On the chapter's own address: the wait between page turns began when nothing read the site.
    if (mayAdd) void captureVisit(chapterUrlWithoutPage(rawUrl), mayAdd.visit)
    await showSitePanel(tabId, rawUrl)
}

async function showSitePanel(tabId: number, rawUrl: string): Promise<void> {
    if (await injectPanelForTab(tabId, rawUrl)) return
    void recordOnceLinked(tabId, rawUrl, [0, ...RECHECK_DELAYS_MS]).catch(() => {})
}

// A chapter whose series only its page can tell is recorded once the page shows it, which its script may do late. It is
// still the same visit then: a title removed meanwhile is not added.
const recordOnceLinked = (tabId: number, rawUrl: string, delays: readonly number[]): Promise<void> =>
    onVisit(tabId, rawUrl, async ({ visit }) => {
        const source = chapterSourceOf(rawUrl)
        const url = new URL(sourceAddressFor(rawUrl))
        if (!source || !(await isPostOutsideSeries(source, url))) return
        for (const delay of delays) {
            if (delay > 0) await new Promise<void>(resolve => setTimeout(resolve, delay))
            if (!(await linksToItsSeries(source, url, tabId))) continue
            void captureVisit(rawUrl, visit)
            await injectPanelForTab(tabId, rawUrl)
            return
        }
    })

// A chapter that has the address of a series on its site is recorded once its page shows that it is one.
async function recordBesideSeries(tabId: number, rawUrl: string, delays: readonly number[]): Promise<void> {
    if (!looksLikeChapterUrl(rawUrl)) return
    for (const delay of delays) {
        if (delay > 0) await new Promise<void>(resolve => setTimeout(resolve, delay))
        const chapter = await chapterBesideSeries(new URL(rawUrl), tabId)
        if (!chapter) continue
        const { markReadOnVisit } = await getSettings()
        const visit = { ...chapter, completed: markReadOnVisit, createIfMissing: false }
        if ((await trackExternalChapter(visit)).tracked) await visitStored()
        return
    }
}

// Turning a site on can find dozens of its chapters open, so they are read a few at a time.
const READS_AT_ONCE = 3
const readers = Array.from({ length: READS_AT_ONCE }, () => Promise.resolve())
let nextReader = 0
function captureInTurn(tabId: number, rawUrl: string): void {
    const reader = nextReader++ % READS_AT_ONCE
    const turn = readers[reader]!
    const read = onVisit(tabId, rawUrl, async () => {
        const mayAdd = await takeVisit(tabId, rawUrl, turn)
        if (mayAdd) await captureVisit(chapterUrlWithoutPage(rawUrl), mayAdd.visit)
    })
    readers[reader] = read.then(() => turn)
    inBackground(read)
}

// A site was added or turned on from one tab: its chapters already open in other tabs get no event of their own, so
// they get the site's panel here. The page the add was asked from is handled by the add itself, and a page still
// loading by its "complete" event.
export async function joinOpenTabs(sourceId: string, asked?: { tabId: number; url: string }): Promise<void> {
    if (asked) await takeVisit(asked.tabId, asked.url)
    const domains = getSourceById(sourceId)?.manifest.domains ?? []
    const open = await browser.tabs.query({})
    await Promise.all(
        open.map(async ({ id, url, status }) => {
            if (id === undefined || !url || status === "loading" || isInternalTab(id)) return
            if (id === asked?.tabId && url === asked.url) return
            if (!onSourceDomain(new URL(url).hostname, domains)) return
            await learnChapterAddressOf(url, id)
            if (chapterSourceOf(url)?.manifest.id !== sourceId) return
            forgetTab(id)
            await clearAddAvailableBadge(id).catch(() => {})
            captureInTurn(id, url)
            await showSitePanel(id, url).catch(() => {})
        })
    )
}

// The cover comes after the name, which it is told by. Nothing of a private window is kept. `delayMs`: the page is drawn
// by script, without a load.
async function readTitleFromTab(tabId: number, rawUrl: string, { incognito }: ChangedTab, delayMs = 0): Promise<void> {
    if (isChapterOfKnownSource(rawUrl)) await nameTitleFromTab(tabId, rawUrl, delayMs).catch(() => {})
    else if (delayMs > 0) await new Promise<void>(resolve => setTimeout(resolve, delayMs))
    if (!incognito) await coverTitleFromTab(tabId, rawUrl, delayMs === 0).catch(() => {})
}

function isChapterOfKnownSource(rawUrl: string): boolean {
    try {
        const url = new URL(rawUrl)
        return findSource(url)?.match(url) === "chapter"
    } catch {
        return false
    }
}

// `loadedTab`: the tab whose page is there to be read.
async function learnChapterAddressOf(rawUrl: string, loadedTab?: number): Promise<void> {
    try {
        const proof = loadedTab === undefined ? {} : { page: () => captureTabSignals(loadedTab) }
        await learnSiteChapterAddress(new URL(rawUrl), proof)
    } catch (error) {
        console.warn("[StoryHoard] Learning a site's chapter address failed", error)
    }
}

type ChangeInfo = { url?: string | undefined; status?: string | undefined }
type ChangedTab = { url?: string | undefined; incognito?: boolean }

export async function handleTabUpdated(tabId: number, changeInfo: ChangeInfo, tab: ChangedTab): Promise<void> {
    // A tab the browser wakes can pass an empty page on the way back to its own.
    const isPage = changeInfo.url && changeInfo.url !== "about:blank" && !isInternalTab(tabId)
    const change = isPage ? tabChange(tabId, changeInfo.url, tab.incognito) : undefined
    const handle = () => followTab(tabId, changeInfo, tab, change)
    await (change?.visit ? whileRecording(change.visit, handle) : handle())
}

async function followTab(
    tabId: number,
    changeInfo: ChangeInfo,
    tab: ChangedTab,
    change: TabChange | undefined
): Promise<void> {
    // Leaving a page drops its "Add available" badge. Awaited so a hint set for the new page below
    // can never be wiped by this clear landing late.
    // A reload keeps the address, so a loading event also forgets the offer; otherwise the same url
    // would be treated as already offered and the hint would never come back after the page reloads.
    // A check still running for the page being reloaded ends too, so the reloaded page gets checks of its own.
    if (changeInfo.status === "loading") {
        offeredUrl.delete(tabId)
        offering.delete(tabId)
    }
    if (changeInfo.url) {
        offeredUrl.delete(tabId)
        await clearAddAvailableBadge(tabId).catch(() => {})
    }
    // A title, favicon or audio change says nothing about the page, and nothing below acts on one.
    if (!changeInfo.url && !changeInfo.status) return
    const internal = isInternalTab(tabId)

    // Added sources are re-registered from storage each time the worker starts, and a worker woken
    // by this very navigation gets here first. Every source decision below waits for that.
    await userSourcesReady()

    // A site in the library that does not know its chapter addresses yet learns them here, before anything below
    // asks whether this page is one of its chapters.
    const visited = changeInfo.url ?? (changeInfo.status === "complete" ? tab.url : undefined)
    if (visited && !internal && !isInternalUrl(visited)) {
        await learnChapterAddressOf(visited, changeInfo.status === "complete" ? tabId : undefined)
    }

    if (change && changeInfo.url && !internal && !isInternalUrl(changeInfo.url)) {
        const { url } = changeInfo
        if (tab.incognito || !isChapterPage(url)) await forgetVisit(tabId, change)
        else await noteVisit(tabId, url, chapterSourceOf(url) !== undefined, change)
        if (change.visit) void captureVisit(url, change.visit)
    }

    if (changeInfo.status === "complete" && tab.url && !internal && !isInternalUrl(tab.url)) {
        let parsedUrl: URL
        try {
            parsedUrl = new URL(tab.url)
        } catch {
            return
        }
        const source = findSource(parsedUrl)
        if (!source && readingSourceFor(new URL(chapterUrlWithoutPage(tab.url)))) {
            // A chapter on the www twin of a registered site: that site's panel, nothing learned from the twin.
            await showFollowedPage(tabId, tab.url)
        } else if (source?.match(parsedUrl) === "chapter") {
            await showFollowedPage(tabId, tab.url)
            void readTitleFromTab(tabId, tab.url, tab)
            void deriveSeedListOnVisit(tabId, tab.url).catch(error => {
                console.warn("[StoryHoard] Working out a site's chapter list failed", error)
            })
        } else {
            void readTitleFromTab(tabId, tab.url, tab)
            void recordBesideSeries(tabId, tab.url, [0, ...RECHECK_DELAYS_MS]).catch(visitNotStored)
            await offerAddIfReader(tabId, tab.url)
        }
        return
    }

    if (changeInfo.url && !changeInfo.status && !internal && !isInternalUrl(changeInfo.url)) {
        // A single-page reader on a site the extension reads: its title is named, and gets its cover, from the page
        // once the new one has rendered, as a full load's "complete" event does above.
        void readTitleFromTab(tabId, changeInfo.url, tab, SPA_SETTLE_MS)
        if (isChapterOfKnownSource(changeInfo.url)) {
            void recordOnceLinked(tabId, changeInfo.url, [SPA_SETTLE_MS, ...RECHECK_DELAYS_MS]).catch(() => {})
        } else {
            void recordBesideSeries(tabId, changeInfo.url, [SPA_SETTLE_MS, ...RECHECK_DELAYS_MS]).catch(visitNotStored)
        }
        await offerAfterSettle(tabId, changeInfo.url)
    }
}

type TabUpdatedListener = Parameters<typeof browser.tabs.onUpdated.addListener>[0]

// handleTabUpdated acts only on a page's status and address. Firefox on desktop drops every other change before
// it wakes the event page; Chromium takes no filter here. No URL filter: a user-added site's origin is not in
// SOURCE_ORIGINS, so it would never fire for one.
// Firefox for Android takes no filter either and throws when given one. This runs while the background starts,
// before it listens for messages, so a throw here leaves every page without a background.
export function listenForTabUpdates(listener: TabUpdatedListener): void {
    if (import.meta.env.BROWSER === "firefox") {
        const event = browser.tabs.onUpdated as unknown as {
            addListener(listener: TabUpdatedListener, filter: { properties: string[] }): void
        }
        try {
            event.addListener(listener, { properties: ["status", "url"] })
            return
        } catch {
            // Firefox for Android: listen unfiltered below.
        }
    }
    browser.tabs.onUpdated.addListener(listener)
}

export function forgetTab(tabId: number): void {
    offeredUrl.delete(tabId)
    offering.delete(tabId)
}

export function closeTab(tabId: number, { isWindowClosing }: { isWindowClosing?: boolean } = {}): void {
    forgetTab(tabId)
    void forgetVisit(tabId, undefined, isWindowClosing)
}

// The browser swapped a tab for another one. Its page can be another one than the tab before it showed, and there is no
// address change to say so. On the same page, as when the browser puts a tab to sleep, nobody opened a chapter. In a
// private window nothing is known of the page before.
export async function replaceTab(addedTabId: number, removedTabId: number): Promise<void> {
    forgetTab(removedTabId)
    await moveVisit(removedTabId, addedTabId)
    const tab = await browser.tabs.get(addedTabId).catch(() => undefined)
    if (!tab?.url) return
    const isSamePage = tab.incognito || (await isOnVisit(addedTabId, tab.url))
    await handleTabUpdated(addedTabId, { url: isSamePage ? undefined : tab.url, status: tab.status }, tab)
}

// A grant or setting changed what an already loaded page is offered (the popup's one-click setup), so the
// page the tab is on now is looked at again without the user reloading it. A page still loading is left to
// its own "complete" event.
export async function recheckTab(tabId: number): Promise<void> {
    let tab: { url?: string | undefined; status?: string | undefined }
    try {
        tab = await browser.tabs.get(tabId)
    } catch {
        return
    }
    if (!tab.url || tab.status === "loading" || isInternalTab(tabId) || isInternalUrl(tab.url)) return
    await userSourcesReady()
    forgetTab(tabId)
    await offerAddIfReader(tabId, tab.url)
}
