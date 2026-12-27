import { hasChallengeMarker } from "@amr/source-sdk"
import { traceLook, traceStep, type Look } from "../../core/check-trace"

// Tab IDs opened internally by fetchChapterHtmlViaTab. Excluded from the main
// tabs.onUpdated listener so our own background tabs don't re-trigger captureChapter
// and race against the in-flight tab fetch.
const internalTabIds = new Set<number>()

// URLs currently loading in an internal fetch tab. Registered synchronously BEFORE
// tabs.create resolves, closing the window where the tab's first onUpdated url event
// fires before we learn its tabId and would be mistaken for user navigation.
const internalUrls = new Set<string>()

// The tabs are closed in a finally, which never runs when the worker is killed mid-fetch, and the set
// above dies with it. The open ids are kept in storage.session as well so the next worker can close
// what the dead one left. Session storage on purpose: it is cleared when the browser restarts, when
// tab ids start over and a stale id could name one of the user's own tabs.
const OPEN_TABS_KEY = "internalFetchTabs"
// Concurrent fetches each read, change and write the same record; chained so no update is lost.
let openTabRecordQueue: Promise<void> = Promise.resolve()

function updateOpenTabRecord(change: (ids: number[]) => number[]): Promise<void> {
    const run = openTabRecordQueue
        .then(async () => {
            const area = browser.storage?.session
            if (!area) return
            const stored = (await area.get(OPEN_TABS_KEY))[OPEN_TABS_KEY]
            const ids = Array.isArray(stored) ? stored.filter((id): id is number => typeof id === "number") : []
            const next = change(ids)
            if (next.length > 0) await area.set({ [OPEN_TABS_KEY]: next })
            else if (stored !== undefined) await area.remove(OPEN_TABS_KEY)
        })
        .catch(() => {})
    openTabRecordQueue = run
    return run
}

// Close the fetch tabs an earlier worker opened and never got to close. A tab a fetch in this worker
// still has open is left to that fetch.
export async function closeLeftoverInternalTabs(): Promise<void> {
    const leftover: number[] = []
    await updateOpenTabRecord(ids => {
        for (const id of ids) if (!internalTabIds.has(id)) leftover.push(id)
        return ids.filter(id => internalTabIds.has(id))
    })
    await Promise.all(leftover.map(id => browser.tabs.remove(id).catch(() => {})))
}

export function isInternalTab(tabId: number): boolean {
    return internalTabIds.has(tabId)
}

export function isInternalUrl(url: string | undefined): boolean {
    return url !== undefined && internalUrls.has(url)
}

export const hiddenTabOpen = (): boolean => internalUrls.size + internalTabIds.size > 0

// A Cloudflare (or similar) managed challenge reports "complete" for the interim
// "Just a moment..." page itself, then auto-solves and reloads the real page a
// few seconds later - a second "complete" event we'd otherwise miss since we
// only waited for the first one. hasChallengeMarker tells us to keep waiting
// instead of extracting the challenge page's HTML by mistake (see readPage).

// A src worth replacing from a data-* lazy attr: truly empty, an inline data: URI, or a
// URL whose FILENAME is itself a known placeholder ("loading.gif", "1x1.png", "spacer.png").
// Kept as an exported twin of the copy inlined into extractHtml's injected function below
// (browser.scripting serializes that function, so it cannot close over this) - the two MUST
// stay in sync. Testing the whole-URL tokens flagged real page images on any CDN whose path
// happened to contain "loading"/"blank"/"spacer"/"1x1".
export function isLazyPlaceholderSrc(src: string | null): boolean {
    if (!src || !src.trim()) return true
    if (/^data:/i.test(src)) return true
    const path = src.split(/[?#]/)[0] ?? src
    const file = (path.split("/").pop() ?? "").replace(/\.[a-z0-9]+$/i, "")
    return /^(1x1|blank|spacer|placeholder|loading)$/i.test(file) || /^\d{1,3}x\d{1,3}$/i.test(file)
}

// Host-permission patterns ("https://site.example/*") and bare origins both name an origin; reduce each
// to the origin a tab URL is compared against.
function toOrigins(entries: string[]): string[] {
    const origins: string[] = []
    for (const entry of entries) {
        try {
            origins.push(new URL(entry.replace(/\/\*$/, "")).origin)
        } catch {
            // an unparseable entry names no origin
        }
    }
    return origins
}

// Fail closed unless the tab is still on an origin the caller named. The tab runs in the user's real
// session, and a hostile page can redirect it to another origin the extension holds access to (the
// extension's own site, a bundled source); reading that page would leak data the request never
// asked for. An unreadable tab URL (a redirect to an origin without host access) is a mismatch too.
async function assertTabOnAllowedOrigin(tabId: number, allowedOrigins: string[]): Promise<void> {
    const tab = await browser.tabs.get(tabId)
    let origin: string | undefined
    try {
        origin = tab.url ? new URL(tab.url).origin : undefined
    } catch {
        origin = undefined
    }
    if (origin === undefined || !allowedOrigins.includes(origin)) {
        throw new Error("The tab was redirected away from the requested site")
    }
}

async function extractHtml(tabId: number, allowedOrigins: string[] | undefined): Promise<string> {
    const results = await browser.scripting.executeScript({
        target: { tabId },
        args: [allowedOrigins ?? null],
        func: async (allowed: string[] | null) => {
            // The tab can navigate between the check above and this injection; read nothing from
            // a page that is no longer on the requested site.
            if (allowed && !allowed.includes(location.origin)) return ""
            // Some readers (e.g. MangaHub) server-render only a small preload window of
            // page <img> elements and inject the rest via JavaScript once a follow-up API
            // call returns - so an outerHTML snapshot taken at "load" captures only those
            // first few pages. Watch for <img> insertions and snapshot once they have
            // quiesced, so every injected page is present. A MutationObserver (not a fixed
            // sleep or count-poll) handles a slow/late API without either exiting early on
            // the preload window or always paying a worst-case wait. Deliberately no
            // scrolling: some strip readers append the NEXT chapter's images on
            // scroll-to-bottom, which would pollute this chapter's page list. Best-effort.
            try {
                await new Promise<void>(resolve => {
                    // Resolve this long after the last <img> is inserted (injection settled);
                    // this same floor also bounds the "nothing ever injects" case, and the
                    // hard cap bounds a page that keeps mutating forever.
                    const QUIET_MS = 1000
                    const NO_INJECT_FLOOR_MS = 3000
                    const HARD_CAP_MS = 8000
                    let settled = false
                    let quietTimer: ReturnType<typeof setTimeout> | undefined
                    const finish = () => {
                        if (settled) return
                        settled = true
                        observer.disconnect()
                        if (quietTimer) clearTimeout(quietTimer)
                        clearTimeout(hardTimer)
                        resolve()
                    }
                    const bump = (delay: number) => {
                        if (quietTimer) clearTimeout(quietTimer)
                        quietTimer = setTimeout(finish, delay)
                    }
                    const observer = new MutationObserver(mutations => {
                        for (const mutation of mutations) {
                            for (const node of mutation.addedNodes) {
                                if (
                                    node.nodeName === "IMG" ||
                                    (node instanceof Element && node.querySelector("img") !== null)
                                ) {
                                    bump(QUIET_MS)
                                    return
                                }
                            }
                        }
                    })
                    observer.observe(document.documentElement, { childList: true, subtree: true })
                    bump(NO_INJECT_FLOOR_MS)
                    const hardTimer = setTimeout(finish, HARD_CAP_MS)
                })
            } catch {
                // Settle is best-effort; fall through and snapshot whatever is present.
            }
            // Lazy-loading readers keep the real image URL on a data-* attribute until
            // each <img> scrolls into view, so an un-scrolled outerHTML snapshot only has
            // real src on the initial preload window. Fill any empty/placeholder src from
            // those data-* attrs so the snapshot carries every page. Best-effort only.
            try {
                // Only a truly empty/inline src, or a src whose FILENAME is itself a known
                // placeholder ("loading.gif", "1x1.png", "spacer.png"...), counts as a
                // placeholder to replace. Testing the tokens against the whole URL matched
                // real page images on any CDN whose path/title happened to contain "loading",
                // "blank", "spacer" or "1x1" (e.g. .../loading-scans/1.jpg) and clobbered
                // them with the wrong lazy attr.
                const isPlaceholder = (s: string | null): boolean => {
                    if (!s || !s.trim()) return true
                    if (/^data:/i.test(s)) return true
                    const path = s.split(/[?#]/)[0] ?? s
                    const file = (path.split("/").pop() ?? "").replace(/\.[a-z0-9]+$/i, "")
                    return /^(1x1|blank|spacer|placeholder|loading)$/i.test(file) || /^\d{1,3}x\d{1,3}$/i.test(file)
                }
                for (const img of Array.from(document.querySelectorAll("img"))) {
                    const src = img.getAttribute("src")
                    if (!isPlaceholder(src)) continue
                    const lazy =
                        img.getAttribute("data-src") ??
                        img.getAttribute("data-original") ??
                        img.getAttribute("data-lazy-src")
                    if (lazy) img.setAttribute("src", lazy)
                }
            } catch {
                // Snapshot whatever is present rather than failing the whole fetch.
            }
            return document.documentElement.outerHTML
        }
    })
    const html = results[0]?.result
    return typeof html === "string" ? html : ""
}

// Firefox opens a new tab on about:blank and reports that as "complete" before the requested page starts.
function isBlankTab(url: string | undefined): boolean {
    return url === "about:blank"
}

function waitForTabComplete(tabId: number, timeoutMs: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        let settled = false
        const cleanup = () => {
            clearTimeout(timeoutId)
            browser.tabs.onUpdated.removeListener(listener)
        }
        const listener = (changedId: number, info: { status?: string }, tab?: { url?: string | undefined }) => {
            if (changedId === tabId && info.status === "complete" && !isBlankTab(tab?.url) && !settled) {
                settled = true
                cleanup()
                resolve()
            }
        }
        const timeoutId = setTimeout(() => {
            if (settled) return
            settled = true
            cleanup()
            reject(new Error("Tab load timed out"))
        }, timeoutMs)
        browser.tabs.onUpdated.addListener(listener)
        // A fast or cached page can reach "complete" before the listener attached, so
        // the event never arrives - poll once so we don't wait out the full timeout for
        // a load that already finished.
        void browser.tabs
            .get(tabId)
            .then(tab => {
                if (tab.status === "complete" && !isBlankTab(tab.url) && !settled) {
                    settled = true
                    cleanup()
                    resolve()
                }
            })
            .catch(() => {})
    })
}

// A page that hangs, in a loop of its own script or behind a dialog, never answers a look. A look at any other page
// ends within the ten seconds it takes at most.
const LOOK_TIMEOUT_MS = 25_000
const HANGS = "Tab read timed out"

async function inTime<T>(look: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const limit = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(HANGS)), LOOK_TIMEOUT_MS)
    })
    try {
        return await Promise.race([look, limit])
    } finally {
        clearTimeout(timer)
    }
}

// How often a page is looked at again, at least five seconds apart: while a bot check stands there, or the page is just
// being replaced, and while it does not show yet what it was opened for.
const MORE_LOOKS = 5
const MORE_LOOKS_WHEN_BARE = 3

// The page once it is there. A bot check that passes puts the real page in its place, also in the middle of a look at it:
// that look ends in an error (Chromium) or without a page (Firefox), and only the next one tells what is there.
async function readPage(
    tabId: number,
    allowed: string[] | undefined,
    isRead: ((html: string) => Promise<boolean>) | undefined,
    note: (saw: Look) => void
): Promise<string> {
    for (let look = 0; ; look++) {
        if (allowed) await assertTabOnAllowedOrigin(tabId, allowed)
        let html = ""
        let error: unknown
        try {
            html = await inTime(extractHtml(tabId, allowed))
        } catch (failure) {
            error = failure
            if ((failure as Error).message === HANGS) throw failure
            // Closed meanwhile, by the reader say.
            await browser.tabs.get(tabId)
        }
        const isShown = html !== "" && !!(await isRead?.(html))
        const isThere = html !== "" && !hasChallengeMarker(html)
        const isDone = isShown || (isThere && !isRead)
        note(isDone ? "shown" : isThere ? "bare" : html ? "check" : "gone")
        if (isDone) return html
        if (look >= (isThere ? MORE_LOOKS_WHEN_BARE : MORE_LOOKS)) {
            if (error) throw error
            return html
        }
        await new Promise<void>(resolve => setTimeout(resolve, 2_000))
    }
}

// Open a background tab, wait for it to fully load, then extract the page HTML.
// Used as a fallback when direct fetch is blocked by bot-detection (5xx, 403).
// The tab uses the user's real browser session (cookies, TLS fingerprint).
// allowedOrigins: when given, the tab must stay on one of these origins (or host-permission patterns)
// for the whole load, or the fetch fails. The untrusted probe of a user-added site passes its own
// origins. Omitted, a redirect anywhere is tolerated: a bundled source may legitimately hop between
// the domains it rotates through.
// An error named NO_TAB says that the browser opened no tab at all (it has no window, say).
// isRead: whether the page shows what it was opened for, which a script can add some time after the page has loaded.
export async function fetchChapterHtmlViaTab(
    url: string,
    allowedOrigins?: string[],
    isRead?: (html: string) => Promise<boolean>
): Promise<string> {
    // Mark the URL internal before creating the tab: onUpdated can fire the tab's first
    // url event before tabs.create resolves and we learn its tabId, and without this
    // that event would be captured as if the user had navigated there.
    internalUrls.add(url)
    let tabId: number | undefined
    try {
        tabId = (await browser.tabs.create({ url, active: false }).catch(() => undefined))?.id
        if (!tabId) throw Object.assign(new Error("Tab creation failed"), { name: "NO_TAB" })
        internalTabIds.add(tabId)
        const opened = tabId
        await updateOpenTabRecord(ids => [...ids.filter(id => id !== opened), opened])
        const allowed = allowedOrigins ? toOrigins(allowedOrigins) : undefined
        await waitForTabComplete(tabId, 25_000)
        traceStep("page loaded", url)
        return await readPage(tabId, allowed, isRead, saw => traceLook(saw, url))
    } finally {
        // Clear the internal markers only AFTER the tab is actually gone - mirroring the
        // register-before-create ordering at the top. If we cleared first, a challenge that
        // auto-solves and reloads the tab in the window before tabs.remove settles would no
        // longer be excluded, and onUpdated would treat it as real user navigation -> a
        // spurious re-capture from a background scraping tab mid-teardown.
        if (tabId !== undefined) {
            await browser.tabs.remove(tabId).catch(() => {})
            internalTabIds.delete(tabId)
            const closed = tabId
            await updateOpenTabRecord(ids => ids.filter(id => id !== closed))
        }
        internalUrls.delete(url)
    }
}
