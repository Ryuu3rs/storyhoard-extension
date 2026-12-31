import { db, isHttpUrl } from "../../core/db/database"
import { isPublicCoverUrl } from "../../core/cover-url"
import { isOnAnotherSite, setSeriesDetails, type SeriesDetails } from "../../core/repositories/titles"
import { titleAtAddress, trackExternalChapter } from "../../core/repositories/chapters"
import { chapterUrlWithoutPage, humanizeSlug, isVisitRow, seriesMatchers } from "../../core/chapter-urls"
import { recordAnalyticsEvent } from "../../core/repositories/analytics"
import { chapterNumberInPath, halfNamedBy } from "../../core/chapter-number"
import { diag } from "../../core/log"
import type { ChapterRecord } from "@amr/contracts"
import type { SiteAdapter } from "@amr/source-engine"
import { ADDRESS_ID_MIN, parseChapterLabel } from "@amr/source-sdk"
import { workKeyOf } from "../../core/work-identity"
import {
    isPostOutsideSeries,
    adoptFormerSeriesEntries,
    captureTabSignals,
    chapterListForUrl,
    chapterShownAt,
    chaptersForLanguage,
    chaptersFromPage,
    DETECTED_SOURCE_PREFIX,
    detectedPageFor,
    detectedPageIn,
    findSource,
    getCachedOfficialSites,
    getRankedSourceOrder,
    isOfficialHost,
    isProfileSource,
    isTextNumberedSource,
    isVerifiedOfficialHost,
    labelForSource,
    lacksSiteAccess,
    learnSiteChapterAddress,
    registrableDomain,
    renderedSelectorsOf,
    resolveChapterUrl,
    seriesAddressFor,
    sourceAddressFor,
    tabOriginsForSource,
    isReadSource,
    titleAt,
    visitTo
} from "../sources"
import {
    rankWorkVersions,
    recordMirrorVersions,
    shouldShowBetterHint,
    storedSitesOf,
    versionIdFor,
    withDerivedCanonical,
    type VersionCtx
} from "../titles"
import { firstPagesOf, looksLikeReaderPage } from "@amr/source-engine"
import { chaptersFromObservedList, observedTargetOf, recordObservedChapters } from "./observed-chapter-list"
import { getSettings } from "../../settings"
import { sanitizePageText } from "../../core/page-text"
import { holdPromotion } from "../../core/promotion-lock"
import { ID_SIZED_CHAPTER_MIN, scheduleChapterListRefresh } from "../updates"
import {
    captureChapter,
    inBackground,
    isPlaceholderTitle,
    isSlugLikeTitle,
    nameTitleFromPage,
    refreshExternalMangaMetadata
} from "./capture"
import { onVisit, takeVisit, type MayAdd } from "./unrecorded-visits"
import { visitNotStored, visitStored } from "./unstored-visit"
import {
    contentScriptPage,
    fromContentScript,
    fromExtensionPage,
    type HandlerContext,
    type HandlerMap
} from "../../background/handler-types"

// A content script names a page in its request, but only the document it runs in can vouch for that page:
// the panel on one site must never read or record chapters, lists or titles of another site. Extension
// pages are trusted.
function urlFromOtherSite(ctx: HandlerContext, url: string): boolean {
    if (!ctx.sender?.tab) return false
    const page = contentScriptPage(ctx)
    try {
        if (page && new URL(url).origin === page.origin) return false
    } catch {
        // an unparseable url never vouches for the request; fall through to the extension-page check
    }
    return !fromExtensionPage(ctx)
}

// The address a page's reading is filed under: the page itself, or for a chapter on the www twin of a registered
// site, the chapter's address on the site's own host.
function siteAddressOf(pageUrl: string): string {
    try {
        const pageless = chapterUrlWithoutPage(pageUrl)
        const own = sourceAddressFor(pageless)
        return own === pageless ? pageUrl : own
    } catch {
        return pageUrl
    }
}

// A panel on the www twin of a registered site, or on a later page of a chapter, names the page it is on; it is looked up
// under the chapter's own address. Addresses handed back to the panel are put on the page's host again, so its links and
// its chapter list stay on the address the user reads from, and the chapter it is on is the page itself.
async function onSiteAddress(pageUrl: string): Promise<{ url: string; forPage: (address: string) => string }> {
    const site = siteAddressOf(pageUrl)
    const isUnread = site === pageUrl && URL.canParse(pageUrl) && !findSource(new URL(pageUrl))
    const url = isUnread ? ((await chapterShownAt(pageUrl))?.url ?? pageUrl) : site
    if (url === pageUrl) return { url, forPage: address => address }
    const page = new URL(pageUrl)
    const own = new URL(url)
    const chapter = own.pathname === page.pathname ? [] : [own.pathname, ...firstPagesOf(page.pathname)]
    return {
        url,
        forPage: address => {
            try {
                const parsed = new URL(address)
                if (parsed.host !== own.host) return address
                if (chapter.includes(parsed.pathname)) return pageUrl
                parsed.host = page.host
                return parsed.toString()
            } catch {
                return address
            }
        }
    }
}

// MangaHub internal-id rows (sortKey >= floor) are legacy poison, never a real chapter -
// exclude them from every read-time chapter list so a stale one can't become a phantom
// "next" past the true latest chapter (the "Next always available on MangaHub" bug).
export function dropMangahubInternalIds<T extends { sourceId: string; sortKey: number }>(chapters: T[]): T[] {
    return chapters.filter(
        c => !(c.sourceId === "mangahub" && Number.isFinite(c.sortKey) && c.sortKey >= ID_SIZED_CHAPTER_MIN)
    )
}

// The stored chapter a page shows: its row on the title the page is read under, by its address or by the number in it.
// Any row with the address counts for a page no source reads, and for a title the library does not have. A stored URL
// can legitimately differ from the one the user is on: Comix, for example, addresses
// chapters by an opaque id that only its encrypted API knows, so the cached list uses a
// placeholder-id URL the site redirects to the canonical one. Without this the on-page
// panel's prev/next stayed dead even with a fully cached list. Matches on the manga the
// URL belongs to plus the chapter number in the path, so it only ever resolves to a
// chapter of that same title.
async function storedChapterAt(url: string) {
    const rows = await db.chapters.where("url").equals(url).toArray()
    const page = URL.canParse(url) ? new URL(url) : undefined
    const source = page && findSource(page)
    const title = source && (await titleAt(source, url))
    if (!page || !title) return rows[0]
    const own = rows.find(row => row.mangaId === title.id)
    const num = source.chapterNumberOf?.(page) ?? chapterNumberInPath(page.pathname)
    if (own || !Number.isFinite(num)) return own
    const ofTitle = await db.chapters.where("mangaId").equals(title.id).toArray()
    return chaptersFromPage(title, source, url, ofTitle).find(c => c.sortKey === num)
}

// ARCH TRACK A: build the ranking context from the user's settings. preferredLanguages is the
// primary 2-letter subtag of the language setting.
async function buildVersionCtx(lastReadNumber?: number): Promise<VersionCtx> {
    const { language } = await getSettings()
    const primary = language.toLowerCase().split(/[-_]/)[0] ?? language
    return {
        preferredLanguages: new Set(primary ? [primary] : []),
        now: Date.now(),
        ...(lastReadNumber !== undefined ? { lastReadNumber } : {})
    }
}

function decodeSlug(slug: string): string {
    try {
        return decodeURIComponent(slug)
    } catch {
        return slug
    }
}

// A detected site adds titles on a visit with no click, and the page controls its own address, so one
// page walking through made-up series addresses could fill the library. Past these counts of titles the
// detected path itself added, a visit still records progress on titles already kept but adds no more. A
// site is its registrable domain, so a page that hops across its own subdomains shares one allowance, and
// every detected site together shares the hourly total. A Mark read click on the page panel is a visit
// like any other: a page can draw over the panel, so its click is never allowed past these caps.
export const MAX_AUTO_ADDED_PER_SITE_PER_HOUR = 10
export const MAX_AUTO_ADDED_PER_SITE_PER_DAY = 30
export const MAX_AUTO_ADDED_PER_HOUR = 20
const HOUR_MS = 60 * 60 * 1000

const siteOf = (sourceId: string) => registrableDomain(sourceId.slice(DETECTED_SOURCE_PREFIX.length))

async function autoAddAllowed(sourceId: string): Promise<boolean> {
    const now = Date.now()
    const recent = await db.manga
        .where("sourceId")
        .startsWith(DETECTED_SOURCE_PREFIX)
        .filter(row => typeof row.autoAddedAt === "number" && row.autoAddedAt > now - 24 * HOUR_MS)
        .toArray()
    const inLastHour = (row: (typeof recent)[number]) => (row.autoAddedAt ?? 0) > now - HOUR_MS
    if (recent.filter(inLastHour).length >= MAX_AUTO_ADDED_PER_HOUR) return false
    const site = siteOf(sourceId)
    const sameSite = recent.filter(row => siteOf(row.sourceId) === site)
    if (sameSite.length >= MAX_AUTO_ADDED_PER_SITE_PER_DAY) return false
    return sameSite.filter(inLastHour).length < MAX_AUTO_ADDED_PER_SITE_PER_HOUR
}

// Every auto-add decision and the write it allows run one at a time, so visits that arrive together (tabs
// restored at once, a page opening several) cannot all read the same count below the caps.
let autoAddQueue: Promise<unknown> = Promise.resolve()
function holdAutoAdd<T>(work: () => Promise<T>): Promise<T> {
    const run = autoAddQueue.then(work)
    autoAddQueue = run.catch(() => undefined)
    return run
}

// The tab's own content, read from the isolated world, must still be on this address and look like a
// reader. A single-page reader may still be drawing the new chapter, so it gets one more look.
const READER_RECHECK_MS = 1500

async function tabStillLooksLikeReader(tabId: number, url: URL): Promise<boolean> {
    const pageOf = (u: URL) => u.origin + u.pathname + u.search
    for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt > 0) await new Promise<void>(resolve => setTimeout(resolve, READER_RECHECK_MS))
        const signals = await captureTabSignals(tabId)
        if (!signals) return false
        let seen: URL
        try {
            seen = new URL(signals.url)
        } catch {
            return false
        }
        if (pageOf(seen) !== pageOf(url)) return false
        if (looksLikeReaderPage(signals)) return true
    }
    return false
}

// The list a detected page showed, recorded against the title work:track-detected filed for it. The same
// checks as a registered source's list, with the matcher derived from the page's own address: a link must
// sit on this site's own origins, have this chapter shape, and name this series.
async function recordDetectedList(request: {
    url: string
    mangaId?: string | undefined
    items: Array<{ url: string; text: string }>
}): Promise<{ recorded: number; advanced: boolean }> {
    const none = { recorded: 0, advanced: false }
    const shown = await chapterShownAt(request.url)
    const page = shown && (await detectedPageIn(shown))
    if (!page) return none
    let manga = request.mangaId ? await db.manga.get(request.mangaId) : undefined
    if (manga && manga.sourceId !== page.sourceId) manga = undefined
    if (!manga) {
        manga = await db.manga.get(`${page.sourceId}:manga:${page.sourceMangaId}`)
        // Its namesake in another language does not take the list of the title that is read here.
        const read = manga && (await titleAtAddress({ sourceId: page.sourceId, url: shown.url, mangaInfo: page }))
        if (read && read.id !== manga?.id) return none
    }
    if (!manga) {
        const chapter = await db.chapters.where("url").equals(shown.url).first()
        const owner = chapter ? await db.manga.get(chapter.mangaId) : undefined
        manga = owner?.sourceId === page.sourceId ? owner : undefined
    }
    if (!manga || isOnAnotherSite(manga, { sourceId: page.sourceId, url: request.url, isSource: isReadSource }))
        return none
    // A chapter the added site has listed already is not listed again by a page the site cannot read.
    const rows = await db.chapters.where("mangaId").equals(manga.id).toArray()
    const isListed = (row: ChapterRecord) =>
        row.sourceId !== page.sourceId &&
        !isVisitRow(row.id) &&
        !isOnAnotherSite(manga, { ...row, isSource: isReadSource })
    const listed = new Set(rows.filter(isListed).map(row => row.sortKey))
    const chapters = chaptersFromObservedList({
        sourceId: page.sourceId,
        match: page.match,
        ownerOf: page.ownerOf,
        allowedOrigins: page.allowedOrigins,
        sourceMangaId: page.sourceMangaId,
        mangaId: manga.id,
        numberFromUrl: page.numberFromUrl,
        numberOf: page.numberOf,
        items: request.items
    }).filter(chapter => !listed.has(chapter.sortKey))
    return recordObservedChapters({ mangaId: manga.id, chapters })
}

// Records a chapter page of a registered source, or one on the www twin of a registered site under that site. A visit
// counts as read unless the caller says otherwise.
async function trackChapterOnSite(request: ChapterRequest, ctx: HandlerContext, completed?: boolean) {
    const tabId = fromContentScript(ctx) ? ctx.sender?.tab?.id : undefined
    if (tabId === undefined) return await recordOnSite(request, ctx, () => true, completed)
    // What a page asks for belongs to the visit its tab is on now: the tab can leave while the chapter page is read.
    return await onVisit(tabId, request.url, mayCreate => recordOnSite(request, ctx, mayCreate, completed))
}

type ChapterRequest = { url: string; label?: string | undefined }

async function recordOnSite(
    request: ChapterRequest,
    ctx: HandlerContext,
    mayCreate: () => boolean,
    completed?: boolean
) {
    const asked = !fromContentScript(ctx)
    await learnSiteChapterAddress(new URL(request.url), { asked })
    // A chapter on the www twin of a site the user added is recorded under that site, on its own address.
    const url = siteAddressOf(request.url)
    const parsedUrl = new URL(url)
    const source = findSource(parsedUrl)
    const pageType = source?.match(parsedUrl)
    if (!source || pageType !== "chapter" || (await isPostOutsideSeries(source, parsedUrl, asked))) {
        // The caller tells the user which address to paste instead, so a series page is named as one.
        return pageType === "manga" || (asked && seriesAddressFor(parsedUrl) !== parsedUrl)
            ? { supported: false as const, seriesPage: true as const }
            : { supported: false as const }
    }
    void recordAnalyticsEvent({
        event: "on_site_track",
        sourceId: source.manifest.id,
        ts: Date.now()
    })
    // Prefer the adapter's URL-level series id. When the adapter can't derive one from a
    // chapter URL (e.g. MangaDex's /chapter/<uuid>, which carries no series id, and has no
    // parseMangaUrl at all), a plain URL track keys the entry off deriveSlug's generic
    // first path segment - "chapter" - so EVERY distinct title on that source collapses
    // onto one shared record. A manual mark on a new title then silently merges into the
    // first one tracked and never appears as its own library entry - the "Mark read
    // doesn't add the manga" report. Resolve the chapter once to recover the real series
    // id (unique per title, stable across its chapters) so the entry is a proper,
    // per-title record instead of a colliding stub.
    let mangaInfo = source.parseMangaUrl?.(parsedUrl) ?? undefined
    let resolvedManga: Awaited<ReturnType<typeof resolveChapterUrl>>["manga"] | undefined
    let resolvedChapterSortKey: number | undefined
    if (!mangaInfo) {
        try {
            const resolved = await resolveChapterUrl(url)
            await adoptFormerSeriesEntries(resolved.manga)
            resolvedManga = resolved.manga
            resolvedChapterSortKey = resolved.chapter.sortKey
            mangaInfo = { sourceMangaId: resolved.manga.sourceMangaId, mangaUrl: resolved.manga.url }
        } catch {
            // Offline / bot-blocked - fall through to the lightweight URL track below so
            // the read is still recorded, even if the entry stays a URL-keyed stub.
        }
    }
    // A source whose URL holds only an internal chapter id is numbered from the label the page shows,
    // and so is any address whose number is sized like an id ("/chapter-664275").
    const urlNumber = chapterNumberInPath(parsedUrl.pathname)
    const labelNumber =
        request.label !== undefined &&
        (isTextNumberedSource(source.manifest.id) || (urlNumber !== undefined && urlNumber >= ADDRESS_ID_MIN))
            ? parseChapterLabel(request.label).number
            : undefined
    // An address with no number at all is numbered from the chapter page the resolve above read.
    const pageNumber =
        urlNumber === undefined && Number.isFinite(resolvedChapterSortKey) ? resolvedChapterSortKey : undefined
    const number = labelNumber ?? pageNumber
    // A page can draw over its panel, so a Mark read from the page adds a new title only when auto-add
    // would have added it on the visit anyway.
    const createIfMissing = !fromContentScript(ctx) || (await getSettings()).autoAdd
    // The site may have been removed or switched off while the chapter page or the settings were read.
    if (findSource(parsedUrl)?.manifest.id !== source.manifest.id) return { supported: false as const }
    const tracked = await trackExternalChapter({
        ...visitTo(source, url),
        ...(completed !== undefined ? { completed } : {}),
        ...(createIfMissing ? {} : { createIfMissing: false }),
        mayCreate,
        ...(number !== undefined ? { number } : {}),
        ...(mangaInfo ? { mangaInfo } : {}),
        matchers: seriesMatchers(source)
    })
    if (!tracked.tracked) {
        diag.warn("capture", "Mark read not recorded: the title could not be read and the address names none", {
            source: source.manifest.id,
            path: new URL(url).pathname
        })
    }
    // No chapter-list refresh on a title that already has one. Marking a chapter read
    // must never re-open a tab crawl: on a getChapterListUrl source (Webtoons) that
    // crawl opens up to 20 background tabs, and "Mark read" was doing it on every
    // click. For an already-populated title the list is kept fresh by the page's own
    // auto-capture and, if the reader is open, by its loadSiblings subscriber - both
    // cooldown-gated.
    //
    // But a title being tracked for the FIRST time may have no other populate path at
    // all: auto-capture bails before scheduling anything when the user has auto-add
    // off, and the on-page panel's prev/next comes from a plain DB read that never
    // triggers a crawl. Schedule the populate exactly once - when THIS track created
    // the manga record. A count-based heuristic can't tell "not yet populated" from "a
    // real oneshot with one chapter", so it re-crawled a oneshot on every revisit; the
    // creation flag is unambiguous and fires only on the genuine first track.
    if (tracked.created) {
        if (mangaInfo) {
            scheduleChapterListRefresh(source, mangaInfo.sourceMangaId, mangaInfo.mangaUrl, tracked.mangaId)
        }
        // trackExternalChapter titles a fresh record from the chapter URL slug, which is a
        // placeholder at best ("Chapter", "Title No:95") - upgrade it to the real title and
        // cover so the new entry is recognizable in the library. Use the metadata the
        // resolve above already returned, and best-effort pull what it has not by series id, mirroring
        // the auto-capture external-track path (capture.ts). A site the user added never has the cover there,
        // and names the series after its address.
        const details: SeriesDetails = {}
        if (resolvedManga) {
            if (resolvedManga.manga.title && !isSlugLikeTitle(resolvedManga.manga.title)) {
                details.name = {
                    title: resolvedManga.manga.title,
                    normalizedTitle: resolvedManga.manga.title.toLocaleLowerCase("en").replace(/\s+/g, " ")
                }
            }
            const { coverUrl } = resolvedManga.manga
            if (isPublicCoverUrl(coverUrl)) details.coverUrl = coverUrl
            if (Object.keys(details).length > 0) await setSeriesDetails(tracked.mangaId, details)
        }
        if (mangaInfo && !details.coverUrl) {
            const name = details.name?.title ?? tracked.title
            inBackground(refreshExternalMangaMetadata(source.manifest.id, mangaInfo, tracked.mangaId, name))
        }
    } else if (mangaInfo && !tracked.onAnotherSite && isPlaceholderTitle(tracked.title, mangaInfo.sourceMangaId)) {
        // Not first creation, but the title is still a slug placeholder - the manga page was
        // gated when the entry was minted and no periodic job re-derives title. Retry the
        // recovery on this visit so it doesn't stay a slug forever (mirrors capture.ts).
        inBackground(refreshExternalMangaMetadata(source.manifest.id, mangaInfo, tracked.mangaId))
    }
    return { supported: true as const, ...tracked }
}

export const readerHandlers: HandlerMap = {
    "page:current": async (_request, ctx) => {
        // An extension page shown in a tab (the toolbar popup opens as one on Firefox for Android) asks about the
        // page in front, not about itself.
        const tab = fromContentScript(ctx)
            ? ctx.sender.tab
            : (await browser.tabs.query({ active: true, currentWindow: true }))[0]
        const url = tab?.url
        if (!url) return { supported: false }
        let parsedUrl: URL
        try {
            parsedUrl = new URL(url)
        } catch {
            return { supported: false }
        }
        await learnSiteChapterAddress(parsedUrl, { tabId: tab.id })
        // A chapter on the www twin of an added site is named by its address there, so adding it needs only the
        // access that site already has. A site whose access was taken back is not read through its twin.
        const siteUrl = siteAddressOf(url)
        const twin = siteUrl === url ? undefined : findSource(new URL(siteUrl))
        const address = twin && !(await lacksSiteAccess(twin.manifest.id)) ? siteUrl : url
        const pageUrl = new URL(address)
        const source = findSource(pageUrl)
        const isPost = source !== undefined && (await isPostOutsideSeries(source, pageUrl))
        const pageType = isPost ? "none" : (source?.match(pageUrl) ?? "none")
        const held =
            source && pageType === "chapter"
                ? await titleAtAddress({
                      sourceId: source.manifest.id,
                      url: address,
                      matchers: seriesMatchers(source)
                  }).catch(() => undefined)
                : undefined
        return {
            supported: Boolean(source) && pageType !== "none",
            pageType,
            url: address,
            ...(held ? { inLibrary: true } : {}),
            ...(source ? { sourceName: await labelForSource(source.manifest.id) } : {})
        }
    },

    "page:capture": async request => {
        return await captureChapter(request.url)
    },

    "chapter:siblings": async (request, ctx) => {
        const { autoAdd, language } = await getSettings()
        // autoAdd tells the panel whether a page with no kept title is still waiting for one or never gets
        // one, so it does not report a failed chapter list on a page the user chose not to keep.
        const none = {
            prevUrl: null,
            nextUrl: null,
            mangaTitle: null,
            chapterTitle: null,
            mangaId: null,
            workKey: null,
            autoAdd
        }
        if (urlFromOtherSite(ctx, request.url)) return none
        const { url, forPage } = await onSiteAddress(request.url)
        // Look up cached chapters from DB - no network call needed.
        // auto-capture already stored chapters when the user first visited.
        const chRecord = await storedChapterAt(url)
        if (!chRecord) return none
        const manga = await db.manga.get(chRecord.mangaId)
        if (!manga) return none
        const rows = await db.chapters.where("mangaId").equals(chRecord.mangaId).sortBy("sortKey")
        const all = chaptersFromPage(manga, findSource(new URL(url)), url, rows)
        // Step prev/next within a single language so on a multi-language source (MangaDex
        // serves the same chapter in several languages) "next" lands on the next chapter in
        // that language, never a different translation. Prefer the user's language; if the
        // open chapter isn't in it (they deliberately opened another), stay within THAT
        // chapter's own language rather than the full cross-language list.
        const cleaned = dropMangahubInternalIds(all)
        const preferred = chaptersForLanguage(cleaned, language)
        const inPreferred = preferred.some(c => c.id === chRecord.id)
        const sameLanguage = cleaned.filter(c => (c.language ?? "") === (chRecord.language ?? ""))
        const scoped = inPreferred ? preferred : sameLanguage.length > 0 ? sameLanguage : all
        // Dedupe by chapter number so a leftover duplicate upload of the same number (legacy
        // data from before the adapter deduped) is never a prev/next target; the currently
        // open row always wins for its own number.
        const byNumber = new Map<number, (typeof scoped)[number]>(
            Number.isFinite(chRecord.sortKey) ? [[chRecord.sortKey, chRecord]] : []
        )
        const unnumbered: typeof scoped = []
        for (const chapter of scoped) {
            if (!Number.isFinite(chapter.sortKey)) {
                unnumbered.push(chapter)
                continue
            }
            const current = byNumber.get(chapter.sortKey)
            if (!current || chapter.id === chRecord.id) byNumber.set(chapter.sortKey, chapter)
        }
        const siblings = [...byNumber.values(), ...unnumbered].sort((a, b) => a.sortKey - b.sortKey)
        const idx = siblings.findIndex(c => c.id === chRecord.id)
        // A row from a visit only says the user opened that chapter, not that nothing sits between. Before a
        // list is read, stepping to it would skip every chapter in the gap.
        const stepTo = (row: (typeof siblings)[number] | undefined) =>
            row && (!isVisitRow(row.id) || Math.abs(row.sortKey - chRecord.sortKey) <= 1) ? row : null
        const prev = idx > 0 ? stepTo(siblings[idx - 1]) : null
        const next = idx >= 0 && idx < siblings.length - 1 ? stepTo(siblings[idx + 1]) : null
        return {
            prevUrl: prev ? forPage(prev.url) : null,
            nextUrl: next ? forPage(next.url) : null,
            mangaTitle: manga.title,
            chapterTitle: chRecord.title ?? null,
            // ARCH TRACK A: the work context the panel needs to ask for the best version.
            mangaId: manga.id,
            workKey: workKeyOf(manga, manga.id),
            autoAdd
        }
    },

    "chapter:track": async (request, ctx) => {
        if (urlFromOtherSite(ctx, request.url)) return { supported: false as const }
        return trackChapterOnSite(request, ctx)
    },

    // A reader page the user has not followed, seen from their own tab. Keeps a local tracking-only record
    // (the visit as progress, the title as a row) so the list the page shows has a title to attach to.
    // No source is registered for it, so it is never fetched for in the background, and the identity is
    // only a namespaced id. Declines without error when the site is registered (its own capture owns the visit),
    // is not one the extension may observe, or the request came from a different site's page. A Mark read pressed
    // on a panel put up before the site was added is recorded under the site, as its own panel's would be. On the
    // www twin of a registered site whose source reads the chapter, only a detected title that already exists is
    // updated: the visit itself is recorded under the site's own source.
    "work:track-detected": async (request, ctx) => {
        const none = { supported: false as const }
        const parsedUrl = new URL(request.url)
        // The request names a page, but only the sending document can vouch for it.
        if (contentScriptPage(ctx)?.origin !== parsedUrl.origin) return none
        const tabId = ctx.sender?.tab?.id
        const markOnSite = async (mayCreate: MayAdd) => {
            if (request.markRead !== true) return none
            const marked = await recordOnSite(request, ctx, mayCreate)
            return marked.supported ? { ...marked, retry: false } : none
        }
        if (findSource(parsedUrl)) return onVisit(tabId, request.url, markOnSite)
        if (!detectedPageFor(request.url)) return none
        const asked = getSettings()
        // All of it is for the visit the tab is on now: the tab can leave the page before it is recorded.
        return onVisit(tabId, request.url, async mayCreate => {
            const settings = await asked
            // The site's own source records a chapter on its www twin on its own address (a page number in the address
            // aside).
            const isTwin = () => siteAddressOf(request.url) !== request.url
            const countsAsRead = request.markRead === true ? true : settings.markReadOnVisit
            // A detected panel still up on a twin page the site reads (put up before the site was added) reports the
            // chapter here: it is recorded under the site's own source, as read only when the panel or the settings say
            // so, and the panel is told it was kept there, so the reading is never lost between the two.
            const recordOnTwinSite = async () => {
                if (!isTwin()) return undefined
                const onSite = await recordOnSite(request, ctx, mayCreate, countsAsRead).catch(() => undefined)
                return onSite?.supported && onSite.tracked ? { ...onSite, retry: false } : undefined
            }
            const shown = await chapterShownAt(request.url, async () =>
                tabId === undefined ? undefined : captureTabSignals(tabId)
            )
            const page = shown && detectedPageFor(shown.url, shown.firstPage)
            // A chapter whose URL holds only an internal id is numbered from the label the page shows. With
            // no readable number yet the visit is not recorded: an unnumbered row would shadow the real one
            // the page's list later provides. The panel asks again once the page has rendered. The site a twin page
            // belongs to can read a number in an address this page's shape has none for.
            const labelNumber =
                page?.numberFromUrl === false && request.label !== undefined
                    ? parseChapterLabel(request.label).number
                    : undefined
            if (!page || (!page.numberFromUrl && labelNumber === undefined)) {
                const siteUrl = new URL(siteAddressOf(request.url))
                const isNumbered = findSource(siteUrl)?.chapterNumberOf?.(siteUrl) !== undefined
                const onSite = isNumbered ? await recordOnTwinSite() : undefined
                return onSite ?? { supported: true as const, tracked: false, retry: true, mangaId: "" }
            }
            // The address's own number is read by the matcher that recognised the chapter, because the keywords
            // it accepts (episode, ep, ch, issue, a dotted separator) are more than trackExternalChapter's own
            // parse knows, and a visit it cannot number would be recorded as an unnumbered row. One that can be read
            // both ways is the half chapter when the page calls it that.
            const read = labelNumber ?? page.numberOf(new URL(shown.url))
            const number = halfNamedBy(request.label, shown.url, read) ?? read
            // The site may have been followed in the meantime. The write runs while holding this site's
            // promotion lock, so a move of its titles either finished first (the source is then registered and owns
            // the visit) or starts after the write and carries the new row with it. Either way a visit never
            // recreates the detected title a move has emptied, and this no longer rests on transaction ordering.
            const tracked = await holdPromotion(page.sourceId, async () => {
                if (findSource(parsedUrl)) return undefined
                const { sourceMangaId, mangaUrl } = (await detectedPageIn(shown)) ?? page
                // A detected title left from before the twin's site was added still gets the reading, and none is created.
                // A twin page the site does not read as a chapter is kept here.
                const track = (mayAdd: boolean) =>
                    trackExternalChapter({
                        url: shown.url,
                        sourceId: page.sourceId,
                        isSource: isReadSource,
                        completed: countsAsRead,
                        createIfMissing: mayAdd,
                        mayCreate: () => mayCreate(shown.firstPage !== undefined),
                        ...(mayAdd ? { autoAdded: true } : {}),
                        mangaInfo: { sourceMangaId, mangaUrl },
                        ...(number !== undefined ? { number } : {})
                    })
                const result =
                    settings.autoAdd && !isTwin()
                        ? await holdAutoAdd(async () => track(await autoAddAllowed(page.sourceId)))
                        : await track(false)
                if (result.created) {
                    // trackExternalChapter titles a fresh record from a generic path segment; the series slug read
                    // from this site's own chapter address is a better placeholder.
                    const title = sanitizePageText(humanizeSlug(decodeSlug(page.sourceMangaId))) || result.title
                    await setSeriesDetails(result.mangaId, {
                        name: { title, normalizedTitle: title.toLocaleLowerCase("en") }
                    })
                    result.title = title
                }
                if (result.tracked) {
                    await visitStored()
                    if (tabId !== undefined) await takeVisit(tabId, request.url)
                }
                return result
            }).catch(async error => {
                // The panel answers a Mark read itself.
                if (!request.markRead) await visitNotStored(error)
                throw error
            })
            if (!tracked) return markOnSite(mayCreate)
            const onSite = await recordOnTwinSite()
            if (!tracked.tracked && onSite) return onSite
            // The page the visit came from names its series better than its address does, or than a name saved with the
            // site's words around it.
            if (tracked.tracked && !tracked.onAnotherSite && tabId !== undefined) {
                const named = await nameTitleFromPage({
                    tabId,
                    pageUrl: request.url,
                    mangaId: tracked.mangaId,
                    sourceMangaId: page.sourceMangaId
                })
                if (named.title) tracked.title = named.title
            }
            return { supported: true as const, retry: false, ...tracked }
        })
    },

    // The on-site panel's chapter dropdown list (deduped + language-filtered, with a background
    // refresh for paginated sources). Ships to every user alongside the panel.
    "work:chapter-list": async (request, ctx) => {
        if (urlFromOtherSite(ctx, request.url)) return []
        const { url, forPage } = await onSiteAddress(request.url)
        const list = await chapterListForUrl(url)
        const here = await storedChapterAt(url)
        return list.map(chapter => {
            const isOpen =
                here !== undefined &&
                (chapter.url === here.url || (Number.isFinite(here.sortKey) && chapter.sortKey === here.sortKey))
            return {
                ...chapter,
                ...(url === request.url ? {} : { url: forPage(chapter.url) }),
                ...(isOpen ? { isOpen } : {})
            }
        })
    },

    // The mode the on-site panel belongs in for a page it navigated to without a reload: official and
    // followed for a registered source, detected for a reader page nobody has followed, none otherwise.
    "panel:resolve-mode": async (request, ctx) => {
        if (urlFromOtherSite(ctx, request.url)) return null
        let parsed: URL
        try {
            parsed = new URL(request.url)
        } catch {
            return null
        }
        const sites = await getCachedOfficialSites()
        // A chapter on the www twin of a registered site is that site's, so it gets the followed panel.
        const own = new URL(siteAddressOf(request.url))
        const source = findSource(own)
        if (source) {
            if (source.match(own) !== "chapter" || (await isPostOutsideSeries(source, own))) return null
            if (isOfficialHost(parsed.hostname, sites)) return { mode: "official" as const, renderedSelectors: null }
            return {
                mode: "followed" as const,
                renderedSelectors: isProfileSource(source.manifest.id)
                    ? (renderedSelectorsOf(source.manifest.id) ?? {})
                    : null
            }
        }
        if (detectedPageFor(request.url) === undefined || isOfficialHost(parsed.hostname, sites)) return null
        // The address alone is the page's to choose: a detected panel adds titles as it opens, so the tab
        // it would open in must still read as a reader page, as it had to before the first panel went up.
        const tabId = ctx.sender?.tab?.id
        if (tabId !== undefined && !(await tabStillLooksLikeReader(tabId, parsed))) return null
        return { mode: "detected" as const, renderedSelectors: {} }
    },

    // The chapter list the panel read from the user's own rendered page. This is how a source whose list
    // the extension cannot fetch, or fetches slowly, partially or behind a bot wall, fills its chapter
    // dropdown and notices new chapters: the user's own tab already holds the list. Any registered source
    // is accepted (an official source whose list is JS-rendered or paginated benefits as much as a profile
    // source), the title must already be tracked, and every link is re-checked against the source's own
    // origins and chapter URL shape (see chaptersFromObservedList), so nothing the page reports is trusted.
    "work:record-chapter-list": async (request, ctx) => {
        const none = { recorded: 0, advanced: false }
        if (urlFromOtherSite(ctx, request.url)) return none
        const url = siteAddressOf(request.url)
        const pageUrl = new URL(url)
        const source = findSource(pageUrl)
        if (!source) return recordDetectedList(request)
        // On the www twin, links to the page's own host are read as the site's own addresses. One to the same chapter
        // in another language is not in this list.
        const { languageAt } = source as SiteAdapter
        const isInItsLanguage = ({ url }: { url: string }) =>
            !URL.canParse(url) || languageAt?.(new URL(url)) === languageAt?.(pageUrl)
        const items = request.items
            .map(item => (url === request.url ? item : { ...item, url: siteAddressOf(item.url) }))
            .filter(isInItsLanguage)
        // A profile source carries its granted tab origins; an official source's are its manifest domains.
        const origins = tabOriginsForSource(source.manifest.id) ?? source.manifest.domains.map(d => `https://${d}/*`)
        if (origins.length === 0) return none
        const sourceId = source.manifest.id
        const info = source.parseMangaUrl?.(pageUrl) ?? undefined
        let manga = await titleAt(source, url, info)
        if (!manga && request.mangaId) {
            const named = await db.manga.get(request.mangaId)
            if (named?.sourceId === sourceId) manga = named
        }
        if (!manga) {
            const chapter = await db.chapters.where("url").equals(url).first()
            manga = chapter ? await db.manga.get(chapter.mangaId) : undefined
        }
        const sourceMangaId = manga?.sourceMangaId ?? info?.sourceMangaId
        if (!manga || !sourceMangaId) return none
        if (isOnAnotherSite(manga, visitTo(source, url))) return none
        const chapters = chaptersFromObservedList({
            ...observedTargetOf(source, origins),
            sourceMangaId,
            mangaId: manga.id,
            numberFromUrl: !isTextNumberedSource(sourceId),
            items
        })
        return recordObservedChapters({ mangaId: manga.id, chapters })
    },

    // Record cross-source versions for a tracked title from a mirror check (see recordMirrorVersions).
    "work:record-mirrors": async request => {
        await recordMirrorVersions(request.mangaId, request.mirrors)
        return null
    },

    // ARCH TRACK A: the on-site panel's "a more complete version is available" hint. Returns
    // hasBetter only when the ranker's best clears the silent-unless-clearly-better gate. Names the
    // destination only when it is a verified official site (decision D2 / R4).
    "work:best-for-url": async (request, handlerCtx) => {
        const none = { hasBetter: false as const }
        if (urlFromOtherSite(handlerCtx, request.url)) return none
        const { url } = await onSiteAddress(request.url)
        const chRecord = await storedChapterAt(url)
        if (!chRecord) return none
        const manga = await db.manga.get(chRecord.mangaId)
        if (!manga) return none
        const { versions, pins } = await storedSitesOf(manga)
        if (versions.length < 2) return none // cold start / single version: never nag
        const ctx = withDerivedCanonical(versions, await buildVersionCtx(manga.lastReadChapterNumber))
        const { best } = rankWorkVersions(versions, ctx, pins[0]?.preferredSourceId, await getRankedSourceOrder())
        const current =
            versions.find(v => v.id === versionIdFor(manga.sourceId, manga.sourceMangaId, manga.id)) ??
            versions.find(v => v.sourceId === manga.sourceId)
        if (!current || !best || !isHttpUrl(best.url) || !shouldShowBetterHint(current, best, ctx)) return none
        const sites = await getCachedOfficialSites()
        let official = false
        try {
            official = isVerifiedOfficialHost(new URL(best.url).hostname, sites)
        } catch {
            official = false
        }
        // Only ever point a reader at a VERIFIED OFFICIAL site, never another unofficial/scanlation
        // mirror. Recommending a different pirate source is exactly the positioning + legal line we
        // hold (official / buy-it-legit only), so a better-but-unofficial version shows no hint.
        if (!official) return none
        return { hasBetter: true as const, bestUrl: best.url, bestIsOfficial: true as const }
    }
}
