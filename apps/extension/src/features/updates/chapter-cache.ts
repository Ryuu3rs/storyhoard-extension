import type { ChapterRecord } from "@amr/contracts"
import {
    isChallengePage,
    latestNumberedChapter,
    SourceChallengeError,
    type SourceAdapter,
    type SourceChapter
} from "@amr/source-sdk"
import { isWholeList } from "@amr/source-engine"
import { traceGaveUp, traceLinks, traceStep, traceTab, traceTabFailure } from "../../core/check-trace"
import { db, trackKeys, type LibraryManga } from "../../core/db/database"
import {
    chaptersForUpdateCheck,
    isStillListedFrom,
    putChapters,
    startListReading,
    type ListReading
} from "../../core/repositories/chapters"
import { onAndroid } from "../../core/platform"
import { getSettings } from "../../settings"
import {
    fetchChapterHtmlViaTab,
    findSource,
    isProfileSource,
    listChaptersBySource,
    listChaptersFromSourceHtml,
    listPageOf,
    tabOriginsForSource
} from "../sources"
import { lacksList, namesIn, showsList, storedList, withoutLoneNumber } from "./list-reach"
import { notifyNewChapters } from "./notifications"
import { namesShown, readState, takePage, titleKey, type PageTurn } from "./page-budget"

// Manga IDs currently having their chapter list refreshed, mapped to the in-flight
// refresh promise - dedupes concurrent calls for the same manga (e.g. capturing
// chapter 1 then chapter 2 in quick succession) AND lets a caller that actually
// needs the result (reader:chapters on a cache-miss) await the same in-flight work
// instead of racing it or starting a second, redundant tab-fetch. Private: the
// library group (library:relink), the reader/capture group (doCaptureChapter,
// chapter:track, reader:chapters) all share this dedup, so it's hidden behind
// scheduleChapterListRefresh/ensureChapterListRefreshed below rather than exported
// directly - no two groups touch the same mutable Map.
const inFlightRefreshes = new Map<string, Promise<void>>()

// Fire-and-forget freshness refreshes are cheap for SW-fetch sources but expensive
// for tab-crawl sources (Webtoons: up to 20 real background tab loads, ~25s each).
// Gate them behind a per-manga cooldown so a burst of Prev/Next clicks or rapid
// captures doesn't re-run the crawl back-to-back. Module-scope on purpose: an MV3
// SW restart wiping this map just means at most one extra refresh per SW lifetime,
// which is acceptable - persisting it to storage would add an async read to every
// call for no real benefit. ensureChapterListRefreshed callers are NOT gated (they
// explicitly need the refresh to run and await it).
const REFRESH_COOLDOWN_MS = 10 * 60 * 1000
// A crawl that cached nothing (tab-load timeout, challenge interstitial, unminable
// list) holds only this much cooldown instead of the full window, so the reader's
// next open can retry rather than showing no prev/next nav for 10 minutes - while a
// rapid burst of triggers is still gated enough to prevent the tab storm.
const FAILED_REFRESH_RETRY_MS = 60 * 1000
const lastRefreshStartedAt = new Map<string, number>()

// A new chapter in a list read for a page or the app is told here: the next check finds it already stored. Not of a
// title that the checks leave alone, nor of one just added: its first list holds what was there before.
export function tellOf({ title, addedAt, manualTracking, onHold }: LibraryManga): void {
    const isJustAdded = Date.now() - addedAt < REFRESH_COOLDOWN_MS
    if (!isJustAdded && !manualTracking && !onHold) void notifyNewChapters([title])
}

// A JS-built chapter list is read by rendering its page in a real tab, which costs far more than a fetch. Every one
// comes out of a budget (see page-budget.ts), and at most this many run at once across every path.
export const MAX_CONCURRENT_TAB_RENDERS = 2
let activeTabRenders = 0
const tabRenderWaiters: Array<() => void> = []

async function withTabRenderSlot<T>(task: () => Promise<T>): Promise<T> {
    if (activeTabRenders >= MAX_CONCURRENT_TAB_RENDERS) {
        await new Promise<void>(resolve => tabRenderWaiters.push(resolve))
    } else {
        activeTabRenders++
    }
    try {
        return await task()
    } finally {
        const next = tabRenderWaiters.shift()
        if (next) next()
        else activeTabRenders--
    }
}

// Render the page a source's chapter list lives on in a background tab and return its HTML. The tab
// may only stay on the source's own origins when it is a profile source.
function renderListPage(
    source: SourceAdapter,
    sourceMangaId: string,
    mangaUrl: string,
    isRead: (html: string) => Promise<boolean>
): Promise<string> {
    // The list of any other source takes requests of its own, so its page is read once.
    const looks = source.listChaptersFromHtml ? [isRead] : []
    const url = listPageOf(source, sourceMangaId, mangaUrl)
    return withTabRenderSlot(() => fetchChapterHtmlViaTab(url, tabOriginsForSource(source.manifest.id), ...looks))
}

// A list, and not a few chapters that a page names by the way (see isWholeList).
const isList = (chapters: SourceChapter[]): boolean => chapters.length > 3 || isWholeList(chapters)

// Read one title's chapter list by rendering its page in a background tab. Returns undefined when the title's turn has
// not come, or the browser opened no tab, and nothing was done; otherwise the chapters the rendered page lists (empty
// when the render or the parse found none). `above`: the highest chapter read without the page, so one that shows no more
// counts as a miss. `named`: those chapters, when they were only named by the way, so just a page that shows their list counts.
// `onOpened`: the page came up, and it is no bot check.
// Throws SourceChallengeError when the tab was still on a challenge page after waiting for it to clear,
// because that needs the user, and an empty list would read as "the site changed".
export async function listChaptersViaRenderedTab(
    manga: LibraryManga,
    source: SourceAdapter,
    sourceMangaId: string,
    mangaUrl: string,
    {
        above = -1,
        named,
        onOpened,
        ...pageTurn
    }: Omit<PageTurn, "named"> & { above?: number; named?: SourceChapter[] | undefined; onOpened?: () => void } = {}
): Promise<SourceChapter[] | undefined> {
    const came = await takePage(titleKey(source.manifest.id, sourceMangaId), {
        ...pageTurn,
        named: named && namesIn(named)
    })
    if (!came) return void traceStep("no page opened for it this time")
    traceTab(listPageOf(source, sourceMangaId, mangaUrl))
    let html: string | undefined
    let chapters: SourceChapter[] = []
    const read = async (page: string) => {
        chapters = await listChaptersFromSourceHtml(manga, source.manifest.id, sourceMangaId, mangaUrl, page).catch(
            () => []
        )
        if (named) chapters = withoutLoneNumber(chapters, named)
    }
    const topOf = () => latestNumberedChapter(chapters)?.sortKey ?? Infinity
    const showsMore = () => (named ? showsList(chapters, named) : chapters.length > 0 && topOf() > above)
    try {
        html = await renderListPage(source, sourceMangaId, mangaUrl, async page => {
            await read(page)
            return above < 0 ? chapters.length > 0 && isList(chapters) : showsMore()
        })
    } catch (error) {
        if (error instanceof Error && error.name === "NO_TAB") {
            traceGaveUp("no-tab")
            await came("unopened")
            return undefined
        }
        // The page did not load in time.
        traceTabFailure(error)
    }
    // Nothing came up in the tab.
    if (!html) html = undefined
    else traceLinks(html)
    chapters = []
    const isChallenged = html !== undefined && isChallengePage(html)
    if (html !== undefined && !isChallenged) {
        onOpened?.()
        await read(html)
    }
    const isMore = showsMore()
    if (isChallenged) await came(above < 0 ? "blocked" : "failed")
    else await came(isMore ? "more" : html === undefined ? "failed" : "nothing")
    if (isChallenged) {
        const url = listPageOf(source, sourceMangaId, mangaUrl)
        throw new SourceChallengeError(new URL(url).origin, undefined, { url })
    }
    return chapters
}

// Site-wide sequential id floor for MangaHub's "alternate version" id-slug chapter
// anchors - see INTERNAL_ID_MIN in the mangahub adapter, now in the site lab (that package only
// exposes a single entrypoint, so this app-side copy mirrors the same threshold rather
// than importing it; keep the two in sync if it ever changes).
export const ID_SIZED_CHAPTER_MIN = 100_000

// Delete MangaHub chapter rows left over from before extractChapters' dominant-slug/
// canonical-vs-id-slug dedupe fix - poisoned rows have a junk sortKey (a site-wide
// internal id, not a real chapter number) that's no longer present in a fresh
// chapter-list fetch. Mirrors the title_no self-heal in mineAndCacheEpisodesFromHtml
// above (Webtoons' equivalent stale-row purge), generalized for MangaHub. Call this
// from every path that persists a fresh MangaHub chapter list (checkUpdates and
// listChaptersWithTabFallback below) so the deletion logic never drifts between them.
export async function purgeStaleMangahubChapterRows(mangaId: string, freshChapterIds: Set<string>): Promise<void> {
    const stale = await db.chapters
        .where("mangaId")
        .equals(mangaId)
        .filter(c => c.sourceId === "mangahub" && c.sortKey >= ID_SIZED_CHAPTER_MIN && !freshChapterIds.has(c.id))
        .toArray()
    const staleIds = stale.map(c => c.id)
    if (staleIds.length > 0) await trackKeys("chapters", staleIds, () => db.chapters.bulkDelete(staleIds))
}

// Test-only: clear cooldown state so tests aren't order-dependent on module-scope
// state leaking between test cases.
export function _resetRefreshCooldownForTests(): void {
    lastRefreshStartedAt.clear()
}

// Test-only: await every currently in-flight refresh so a test can deterministically
// wait for a fire-and-forget scheduleChapterListRefresh() to fully settle (including
// its async IndexedDB writes) instead of guessing a macrotask-tick count - the latter
// flaked under full-suite load when fake-indexeddb needed more ticks than assumed.
export async function _awaitRefreshesForTests(): Promise<void> {
    await Promise.allSettled([...inFlightRefreshes.values()])
}

// Start (or join) a chapter-list refresh, returning a promise that resolves once the
// cache reflects the result (success or failure - this never rejects). Use this
// instead of calling listChaptersWithTabFallback directly - it dedupes concurrent
// calls for the same manga, joins an in-flight one, and (like
// scheduleChapterListRefresh) skips starting a fresh crawl if one already ran within
// REFRESH_COOLDOWN_MS. The cooldown gate matters because reader:chapters calls this on
// a cache miss, and the reader re-runs that on every change to its title's chapters: without
// the gate, a Webtoons title whose crawl mined nothing cacheable would reopen the
// up-to-20-tab tab-crawl on every event (mark-as-read, open-in-reader, a background
// update check). The first-ever open still crawls (no prior timestamp); only repeats
// inside the window are skipped, leaving siblings from whatever the last crawl cached.
export function ensureChapterListRefreshed(
    source: ReturnType<typeof findSource>,
    sourceMangaId: string,
    mangaUrl: string,
    mangaId: string
): Promise<void> {
    if (!source) return Promise.resolve()
    const mangaKey = `${source.manifest.id}:${sourceMangaId}`
    const existing = inFlightRefreshes.get(mangaKey)
    if (existing) return existing
    const last = lastRefreshStartedAt.get(mangaKey)
    if (last !== undefined && Date.now() - last < REFRESH_COOLDOWN_MS) return Promise.resolve()
    // Record the attempt start (not completion) so a slow or failed crawl still
    // resets the cooldown clock for this manga - a schedule()/ensure() call moments
    // later shouldn't redundantly re-crawl.
    lastRefreshStartedAt.set(mangaKey, Date.now())
    // Roll the cooldown back to a short retry window when the crawl cached nothing, so a
    // flaky first open isn't locked out of prev/next nav for the full cooldown. A crawl
    // that DID cache keeps the full window. Uses the crawl's own returned count (not a
    // post-hoc db read), and treats a thrown crawl the same as "cached nothing" so a
    // failure fails toward allowing a retry, never toward the full lockout.
    const shortenCooldownForRetry = (): void => {
        lastRefreshStartedAt.set(mangaKey, Date.now() - (REFRESH_COOLDOWN_MS - FAILED_REFRESH_RETRY_MS))
    }
    const promise = listChaptersWithTabFallback(source, sourceMangaId, mangaUrl, mangaId)
        .then(
            cachedCount => {
                if (cachedCount === 0) shortenCooldownForRetry()
            },
            () => {
                shortenCooldownForRetry()
            }
        )
        .finally(() => inFlightRefreshes.delete(mangaKey))
    inFlightRefreshes.set(mangaKey, promise)
    return promise
}

// Fire-and-forget: cache the full chapter list so the on-page panel can show
// prev/next siblings without a network round-trip on each visit. Call this instead
// of calling listChaptersWithTabFallback directly - it dedupes concurrent calls for
// the same manga, and skips the refresh entirely if one was started for this manga
// within the last REFRESH_COOLDOWN_MS (see comment above).
export function scheduleChapterListRefresh(
    source: ReturnType<typeof findSource>,
    sourceMangaId: string,
    mangaUrl: string,
    mangaId: string
): void {
    if (!source) return
    const mangaKey = `${source.manifest.id}:${sourceMangaId}`
    const last = lastRefreshStartedAt.get(mangaKey)
    if (last !== undefined && Date.now() - last < REFRESH_COOLDOWN_MS) return
    void ensureChapterListRefreshed(source, sourceMangaId, mangaUrl, mangaId)
}

// Mine episode_no-style links from HTML and persist them as ChapterRecords.
// Works for both tab-injected viewer HTML (which has all episodes in the dropdown)
// and tab-injected list page HTML (which has the full paginated episode list).
// The `viewer?...episode_no=N&title_no=M` URL shape and the title_no match-check below
// are Webtoons-specific - this is only wired up for sources that implement
// getChapterListUrl, which today is Webtoons alone. A future source using this path
// with a different URL scheme would need its own title-match guard here.
// Returns the episode numbers mined from this HTML (empty = nothing useful found) so
// the pagination loop can track episode identity across the whole crawl and stop when
// a page re-serves already-seen episodes instead of counting per-page link totals.
export async function mineAndCacheEpisodesFromHtml(
    mangaId: string,
    sourceId: string,
    sourceMangaId: string,
    hostname: string,
    html: string,
    reading?: ListReading
): Promise<number[]> {
    const epLinks: Array<{ url: string; epNo: number }> = []
    const seen = new Set<number>()

    for (const m of html.matchAll(/href="([^"]*\bviewer\?[^"]*\bepisode_no=(\d+)[^"]*)"/gi)) {
        const rawHref = m[1] ?? ""
        const epNo = Number(m[2] ?? "")
        if (!rawHref || !Number.isFinite(epNo) || epNo < 1 || seen.has(epNo)) continue
        const decoded = rawHref.replace(/&amp;/g, "&")
        const epUrl = decoded.startsWith("http") ? decoded : `https://${hostname}${decoded}`
        // Viewer pages show "Recommended for you" widgets linking to OTHER series'
        // episodes, which also match this href pattern - only accept links whose
        // title_no matches the manga we're mining for, or every mined chapter list
        // gets polluted with wrong-series episodes (breaks Prev/Next entirely).
        let linkTitleNo: string | null
        try {
            linkTitleNo = new URL(epUrl).searchParams.get("title_no")
        } catch {
            continue
        }
        if (linkTitleNo !== sourceMangaId) continue
        seen.add(epNo)
        epLinks.push({ url: epUrl, epNo })
    }

    // Ignore if we only got the 2-3 paginate prev/next links present in SSR HTML.
    if (epLinks.length <= 2) return []

    const dbChapters: ChapterRecord[] = epLinks.map(({ url, epNo }) => ({
        id: `${sourceId}:chapter:${sourceMangaId}:${epNo}`,
        mangaId,
        sourceId,
        title: `Episode ${epNo}`,
        url,
        sortKey: epNo,
        language: "en"
    }))

    // A no-op re-mine of an already-cached list changes no row and so reports nothing: the reader reloads its
    // siblings on its title's chapter changes, and a report on every re-mine fed a tab-crawl -> report ->
    // loadSiblings loop that reopened a background source tab endlessly (Webtoons' tab-list path).
    const stored = await putChapters(dbChapters, {
        reading: reading ?? (await startListReading(mangaId)),
        counted: dbChapters,
        onNew: tellOf,
        foldVisits: true,
        // Self-heal: rows of another series, mined from "Recommended for you" links before the title_no filter
        // above existed. Their id embeds a DIFFERENT sourceMangaId. A visit's own row stays.
        prune: async () => {
            const own = `${sourceId}:chapter:`
            await db.chapters
                .where("mangaId")
                .equals(mangaId)
                .filter(c => c.id.startsWith(own) && !c.id.startsWith(`${own}${sourceMangaId}:`))
                .delete()
        },
        keepUnheld: true
    })
    return stored.length > 0 ? epLinks.map(({ epNo }) => epNo) : []
}

// Fetch and cache the full chapter list for a manga.
// If the source provides getChapterListUrl (signals JS-rendered list page), tab-inject
// that URL directly - SW fetch would return a partial/empty list.
// Otherwise use the standard SW-fetch path and update the stored chapter count.
// Returns how many chapters this crawl mined/cached (0 when it produced nothing) so
// the caller can decide the cooldown without a post-hoc db.chapters count() - that
// re-count was unscoped and raced concurrent writers/deleters (remove/merge/relink)
// of the same mangaId, and could read the wrong result either direction.
export async function listChaptersWithTabFallback(
    source: ReturnType<typeof findSource>,
    sourceMangaId: string,
    mangaUrl: string,
    mangaId: string
): Promise<number> {
    const reading = startListReading(mangaId)
    const listUrl = source?.getChapterListUrl?.(sourceMangaId, mangaUrl) ?? null

    if (listUrl) {
        if (import.meta.env.BROWSER === "firefox" && (await onAndroid())) return 0
        let totalCached = 0
        // Tab injection: gets the fully-rendered DOM so we can mine all episode links.
        // The standalone list page paginates (Webtoons: &page=N, newest page first) -
        // page 1 alone badly undercounts long-running series (100+ episodes: page 1
        // only has the newest handful), so follow pagination up to a cap. Stop as
        // soon as a page adds nothing new, or its own pagination control stops
        // advertising a next page - mirrors the equivalent SW-fetch pagination loop
        // in webtoons.ts's own listChapters().
        const MAX_PAGES = 20
        // Track episode identity across the whole crawl, not per-page link counts. A
        // site that clamps &page=N (Webtoons re-serves the last page while still
        // advertising a next page) would otherwise drive the loop to MAX_PAGES for zero
        // new data - stop as soon as a page contributes no episode not already seen.
        const seenEpNos = new Set<number>()
        for (let page = 1; page <= MAX_PAGES; page++) {
            const pageUrl = new URL(listUrl)
            if (page > 1) pageUrl.searchParams.set("page", String(page))
            // Each page is a real tab load, so it takes a slot like every other background render.
            const html = await withTabRenderSlot(() => fetchChapterHtmlViaTab(pageUrl.toString()))
            const minedEpNos = await mineAndCacheEpisodesFromHtml(
                mangaId,
                source!.manifest.id,
                sourceMangaId,
                pageUrl.hostname,
                html,
                await reading
            )
            const newEpNos = minedEpNos.filter(epNo => !seenEpNos.has(epNo))
            if (newEpNos.length === 0) break
            for (const epNo of newEpNos) seenEpNos.add(epNo)
            totalCached += newEpNos.length
            // Webtoons uses &amp; in href attributes, so check for the raw number only.
            const hasNext = new RegExp(`page=${page + 1}(?:\\D|$)`).test(html)
            if (!hasNext) break
        }
        // A visit that rewrote the link meanwhile ended the crawl halfway: read the title again soon.
        return (await isStillListedFrom(mangaId, (await reading).from)) ? totalCached : 0
    }

    // Standard path: SW-fetch the chapter list then persist + update latest count.
    const title = await db.manga.get(mangaId)
    const lastRead = title?.lastReadChapterUrl ?? title?.sourceUrl
    let chapters = await listChaptersBySource(source!.manifest.id, sourceMangaId, mangaUrl, undefined, lastRead).catch(
        error => {
            // A tab may clear a challenge the plain fetch cannot, so the tab tier below still gets its turn.
            if (error instanceof SourceChallengeError && source!.chapterListViaMangaPageTab) return []
            throw error
        }
    )
    // Bot-walled manga page (e.g. Comix behind Cloudflare): the SW fetch 403s so the list
    // comes back empty. Tab-render the manga page with the user's real session and re-run
    // the adapter's own listChapters against that HTML, which the source parses normally.
    let named: SourceChapter[] | undefined
    if (source!.chapterListViaMangaPageTab && lacksList(chapters)) {
        const listed = await storedList(mangaId, source!.manifest.id)
        const state = await readState().catch(() => undefined)
        const shown = namesShown(state?.looks[titleKey(source!.manifest.id, sourceMangaId)])
        if (lacksList(chapters, { listed, shown })) named = chapters
    }
    if ((chapters.length === 0 || named) && source!.chapterListViaMangaPageTab && !(await onAndroid())) {
        const manga = await db.manga.get(mangaId)
        const isFirstList = (await db.chapters.where("mangaId").equals(mangaId).count()) === 0
        // Still challenged, not loaded or not its turn: the list stays empty for a later visit.
        const rendered =
            manga &&
            (await listChaptersViaRenderedTab(manga, source!, sourceMangaId, mangaUrl, {
                isFirstList,
                named,
                above: latestNumberedChapter(chapters)?.sortKey ?? -1
            }).catch(() => []))
        if (rendered && (!named || showsList(rendered, named))) chapters = rendered
    }
    if (chapters.length === 0) return 0
    // Like mineAndCacheEpisodesFromHtml, a no-op re-fetch reports nothing, so the reader's sibling reload cannot
    // re-drive this crawl.
    const profileListed = isProfileSource(source!.manifest.id)
    const stored = await putChapters(chapters, {
        reading: await reading,
        counted: await chaptersForUpdateCheck(mangaId, chapters, (await getSettings()).language, profileListed),
        onNew: tellOf,
        foldVisits: profileListed,
        ...(source!.manifest.id === "mangahub"
            ? { prune: (ids: Set<string>) => purgeStaleMangahubChapterRows(mangaId, ids) }
            : {})
    })
    return stored.length
}
