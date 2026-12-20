import type { ChapterRecord } from "@amr/contracts"
import { stripSlugHash } from "@amr/source-engine"
import {
    SourceChallengeError,
    SourceRequestError,
    type SourceAdapter,
    type SourceChapter,
    type SourceManga
} from "@amr/source-sdk"
import { db, trackTitles, type LibraryManga } from "../../core/db/database"
import {
    holdsRecordedChapter,
    removeTitleIfUnchanged,
    type RecordedChapter,
    type SeenTitle
} from "../../core/repositories/library"
import { hasReaderValues } from "../../core/repositories/title-fields"
import { isOnAnotherSite, setSeriesDetails, type SeriesDetails } from "../../core/repositories/titles"
import {
    findSameSourceTitle,
    foldVisitRows,
    saveResolvedChapter,
    trackExternalChapter
} from "../../core/repositories/chapters"
import { chapterUrlWithoutPage, EXTERNAL_CHAPTER_TITLE, isSiteWideUrl, seriesMatchers } from "../../core/chapter-urls"
import { createBackup } from "../../core/repositories/backups"
import { saveProgress } from "../../core/repositories/progress"
import { cacheCover, hasFreshCover } from "../../core/repositories/covers"
import { recordAnalyticsEvent } from "../../core/repositories/analytics"
import { diag } from "../../core/log"
import { ADD_AVAILABLE_BADGE } from "./follow-all-offer"
import {
    adoptFormerSeriesEntries,
    findSource,
    isHostnameTitle,
    isProfileSource,
    resolveChapterUrl,
    resolveMangaMetadata,
    visitTo
} from "../sources"
import { getSettings } from "../../settings"
import { scheduleChapterListRefresh } from "../updates"
import { fetchCoverBlob, findMissingCover, proxiedCoverUrl, takeSiteCover } from "../library"
import { seriesNameFromPage, type PageNameSignals } from "./series-name"

// URLs currently being captured - deduplicate concurrent calls for the same URL
// (e.g. rapid navigation events or the same URL from multiple listener paths).
const capturingUrls = new Set<string>()

// A page turn in a reader that keeps the page in its address is the same chapter, so it costs no request
// until this wait has passed. A chapter that failed gets a shorter wait, so a page that recovers still counts.
const PAGE_TURN_WAIT_MS = 10 * 60_000
const FAILED_PAGE_TURN_WAIT_MS = 60_000
const pageTurnWaitUntil = new Map<string, number>()

// Series page reads a visit starts without waiting for them, for the title and cover.
const backgroundWork = new Set<Promise<void>>()

export function inBackground(work: Promise<void>): void {
    backgroundWork.add(work)
    const done = () => {
        backgroundWork.delete(work)
    }
    void work.then(done, done)
}

// Resolves once that work has finished, including work it started in turn.
export async function backgroundWorkSettled(): Promise<void> {
    while (backgroundWork.size > 0) await Promise.allSettled([...backgroundWork])
}

function isPageTurnWaiting(chapterUrl: string): boolean {
    const until = pageTurnWaitUntil.get(chapterUrl)
    if (until === undefined) return false
    if (until > Date.now()) return true
    pageTurnWaitUntil.delete(chapterUrl)
    return false
}

// A capture the extension makes on its own (the startup repair) is quiet: no "ADD" flash and no capture count,
// because the user did not just open the chapter. `markRead` overrides the mark-read-on-visit setting, for a
// chapter the repair knows was read.
export type CaptureOptions = { quiet?: boolean; markRead?: boolean; readAt?: number }

export async function captureChapter(url: string, options: CaptureOptions = {}) {
    const chapterUrl = chapterUrlWithoutPage(url)
    const isPageTurn = chapterUrl !== url
    if (capturingUrls.has(chapterUrl) || (isPageTurn && isPageTurnWaiting(chapterUrl))) {
        return { supported: true as const, added: false as const }
    }
    capturingUrls.add(chapterUrl)
    try {
        const result = await doCaptureChapter(chapterUrl, options)
        if (isPageTurn) {
            pageTurnWaitUntil.set(
                chapterUrl,
                Date.now() + (result.supported && result.added ? PAGE_TURN_WAIT_MS : FAILED_PAGE_TURN_WAIT_MS)
            )
        }
        return result
    } finally {
        capturingUrls.delete(chapterUrl)
    }
}

async function doCaptureChapter(url: string, { quiet = false, markRead: markReadOverride, readAt }: CaptureOptions) {
    const parsedUrl = new URL(url)
    const source = findSource(parsedUrl)

    if (!source || source.match(parsedUrl) !== "chapter") {
        return { supported: false as const }
    }

    const settings = await getSettings()
    const markRead = markReadOverride ?? settings.markReadOnVisit ?? true
    if (!settings.autoAdd) {
        // Auto-add is off, so don't create anything - but still advance read progress for a
        // title already in the library (createIfMissing:false), so opening a chapter on the
        // source site of a book you already track keeps your position current.
        if (markRead) {
            let mangaInfo = source.parseMangaUrl?.(parsedUrl) ?? undefined
            let number: number | undefined
            if (!mangaInfo) {
                // The address names only the chapter: the chapter page says which series it belongs to.
                try {
                    const resolved = await resolveChapterUrl(url)
                    mangaInfo = { sourceMangaId: resolved.manga.sourceMangaId, mangaUrl: resolved.manga.url }
                    if (Number.isFinite(resolved.chapter.sortKey)) number = resolved.chapter.sortKey
                } catch {}
            }
            try {
                await trackExternalChapter({
                    ...visitTo(source, url),
                    completed: true,
                    createIfMissing: false,
                    ...(number !== undefined ? { number } : {}),
                    ...(mangaInfo ? { mangaInfo } : {}),
                    matchers: seriesMatchers(source)
                })
            } catch (error) {
                console.debug("[AMR] mark-read-on-visit (auto-add off) failed", { url, error })
            }
        }
        return { supported: true as const, added: false as const }
    }

    let resolved
    try {
        resolved = await resolveChapterUrl(url)
    } catch (error) {
        // The source's images can't be scraped (anti-scrape / spoiler / dead CDN).
        // Still add the title and track it by URL so the library follows progress
        // even when the chapter only reads on the source site.
        if (!quiet)
            void recordAnalyticsEvent({
                event: "capture_error",
                sourceId: source.manifest.id,
                detail: JSON.stringify({ errorType: classifyError(error) }),
                ts: Date.now()
            })
        const cause = classifyError(error)
        const mangaInfo = source.parseMangaUrl?.(parsedUrl) ?? undefined
        let tracked
        try {
            tracked = await trackExternalChapter({
                ...visitTo(source, url),
                completed: markRead,
                ...(readAt !== undefined ? { readAt } : {}),
                ...(mangaInfo ? { mangaInfo } : {}),
                matchers: seriesMatchers(source)
            })
        } catch (trackError) {
            diag.error("capture", "Chapter not recorded: could not save it", {
                source: source.manifest.id,
                cause,
                path: parsedUrl.pathname,
                error: trackError
            })
            return { supported: true as const, added: false as const }
        }
        if (!tracked.tracked) {
            diag.warn("capture", "Chapter not recorded: its title could not be read and the address names none", {
                source: source.manifest.id,
                cause,
                path: parsedUrl.pathname,
                error
            })
            return { supported: true as const, added: false as const }
        }
        diag.info("capture", "Chapter recorded from its address only", {
            source: source.manifest.id,
            cause,
            path: parsedUrl.pathname,
            title: tracked.title,
            chapter: tracked.chapterNumber,
            created: tracked.created
        })
        // Best-effort: prime the chapter list so the on-page panel can show prev/next.
        // Uses tab injection for JS-rendered list pages (e.g. Webtoons) to get the
        // full episode count, not just what SW-fetch returns. Gate on tracked.created
        // like on-page/handlers.ts's chapter:track: without it, a fully-populated title (e.g. a
        // oneshot) whose images can't be scraped re-opened the up-to-20-tab crawl on
        // every cooldown-apart revisit. Use tracked.mangaId (the actual DB entry).
        if (mangaInfo && tracked.created) {
            scheduleChapterListRefresh(source, mangaInfo.sourceMangaId, mangaInfo.mangaUrl, tracked.mangaId)
        }
        // The external-track path only has a humanized-slug title and no cover (resolveChapter
        // was blocked). Best-effort pull the real title/cover from the manga page. Retry on ANY
        // visit where the title is still a slug placeholder - not only on first creation: if the
        // manga page was also gated at mint time the title would otherwise stay a slug forever
        // (no periodic job re-derives title). scheduleChapterListRefresh stays created-gated to
        // avoid re-opening the tab-crawl on every revisit.
        if (
            mangaInfo &&
            !tracked.onAnotherSite &&
            (tracked.created || isPlaceholderTitle(tracked.title, mangaInfo.sourceMangaId))
        ) {
            inBackground(refreshExternalMangaMetadata(source.manifest.id, mangaInfo, tracked.mangaId))
        }
        if (!quiet) await flashAddedBadge()
        return {
            supported: true as const,
            added: true as const,
            external: true as const,
            title: tracked.title,
            mangaId: tracked.mangaId,
            chapterId: tracked.chapterId
        }
    }

    await adoptFormerSeriesEntries(resolved.manga)

    const owned = await db.manga.get(resolved.manga.manga.id)
    if (owned && isOnAnotherSite(owned, visitTo(source, url))) {
        return await recordOnTrackedTitle(source, resolved, url, markRead, quiet, readAt)
    }
    // The chapter resolved to a series id the library has no title under, but a title of this source
    // already owns the address (the site moved the series to a new slug since it was added). The visit
    // is that title's: record it there, keeping its id, instead of starting a second title.
    if (!owned) {
        const owner = await findSameSourceTitle({
            sourceId: source.manifest.id,
            url,
            seriesId: resolved.manga.sourceMangaId,
            ...seriesMatchers(source)
        })
        if (owner) return await recordOnTrackedTitle(source, resolved, url, markRead, quiet, readAt)
    }

    if (!quiet) void recordAnalyticsEvent({ event: "capture_ok", sourceId: source.manifest.id, ts: Date.now() })
    diag.info("capture", "Chapter recorded", {
        source: source.manifest.id,
        path: parsedUrl.pathname,
        title: resolved.manga.manga.title,
        chapter: resolved.chapter.sortKey
    })

    // A profile (user-added) source resolves a chapter without ever reading the series page, so the
    // title it hands back is the URL slug and there is no cover. Note what is already stored so a
    // real title/cover is neither overwritten by that placeholder nor left unfilled.
    const profileSource = isProfileSource(source.manifest.id)
    const stored = profileSource ? await db.manga.get(resolved.manga.manga.id) : undefined
    const keepStoredIdentity = !!stored && !isPlaceholderTitle(stored.title, resolved.manga.sourceMangaId)
    const needsMetadata = profileSource && !keepStoredIdentity
    const coverUrl = resolved.manga.manga.coverUrl
    const coverFresh = coverUrl ? await hasFreshCover(resolved.manga.manga.id, coverUrl) : false

    await saveResolvedChapter({
        manga: keepStoredIdentity
            ? {
                  ...resolved.manga.manga,
                  title: stored.title,
                  normalizedTitle: stored.normalizedTitle,
                  ...(stored.coverUrl ? { coverUrl: stored.coverUrl } : {})
              }
            : resolved.manga.manga,
        chapter: resolved.chapter,
        sourceLink: {
            mangaId: resolved.manga.manga.id,
            sourceId: resolved.manga.sourceId,
            sourceMangaId: resolved.manga.sourceMangaId,
            url: resolved.manga.url,
            title: resolved.manga.manga.title,
            addedAt: Date.now(),
            updatedAt: Date.now()
        }
    })
    await foldEarlierVisitRows(resolved.manga.manga.id, resolved.chapter, url)
    // Mark the visited chapter read (ratcheting forward only, never regressing) so reading on
    // the source site keeps progress current, same as the AMR reader would. saveResolvedChapter
    // has already written this chapter row, so saveProgress can look up its sortKey.
    if (markRead) {
        try {
            await saveProgress({
                mangaId: resolved.manga.manga.id,
                chapterId: resolved.chapter.id,
                pageIndex: 0,
                pageCount: 1,
                completed: true,
                updatedAt: readAt ?? Date.now()
            })
        } catch (error) {
            console.debug("[AMR] mark-read-on-visit failed", { url, error })
        }
    }

    // Fill the real title and cover from the series page (through the source's own request scope).
    // Fire-and-forget: a gated or failing series page just leaves the placeholder, retried on the
    // next visit because the stored title still equals it.
    if (needsMetadata) {
        inBackground(
            refreshExternalMangaMetadata(
                source.manifest.id,
                { sourceMangaId: resolved.manga.sourceMangaId, mangaUrl: resolved.manga.url },
                resolved.manga.manga.id
            )
        )
    }

    // Best-effort: cache the cover as a Blob so the UI can render it from IndexedDB
    // instead of hotlinking the source CDN on every render. The manga record keeps
    // its real remote coverUrl untouched - a cover-fetch failure here must never
    // fail the capture itself.
    if (coverUrl) {
        if (!coverFresh) {
            try {
                const blob = await fetchCoverBlob(proxiedCoverUrl(coverUrl))
                if (blob) await cacheCover(resolved.manga.manga.id, blob, coverUrl)
            } catch (error) {
                console.warn("[AMR] Failed to cache cover", { url: coverUrl, error })
            }
        }
    } else if (!needsMetadata) {
        inBackground(fillMissingCover(resolved.manga))
    }

    // Fire-and-forget: cache the full chapter list so the on-page panel can
    // show prev/next siblings without a network round-trip on each visit.
    // Dedup by manga so two rapid captures of the same series don't double-fetch.
    scheduleChapterListRefresh(source, resolved.manga.sourceMangaId, resolved.manga.url, resolved.manga.manga.id)

    if (!quiet) await flashAddedBadge()
    return {
        supported: true as const,
        added: true as const,
        manga: resolved.manga.manga,
        mangaId: resolved.manga.manga.id,
        chapterId: resolved.chapter.id
    }
}

async function recordOnTrackedTitle(
    source: SourceAdapter,
    { manga: resolved, chapter }: Awaited<ReturnType<typeof resolveChapterUrl>>,
    url: string,
    markRead: boolean,
    quiet: boolean,
    readAt: number | undefined
) {
    const tracked = await trackExternalChapter({
        ...visitTo(source, url),
        completed: markRead,
        ...(readAt !== undefined ? { readAt } : {}),
        createIfMissing: false,
        ...(Number.isFinite(chapter.sortKey) ? { number: chapter.sortKey, numberFromSource: true } : {}),
        mangaInfo: { sourceMangaId: resolved.sourceMangaId, mangaUrl: resolved.url },
        matchers: seriesMatchers(source)
    })
    if (!tracked.tracked) {
        diag.warn("capture", "Chapter not recorded: the title that lists it could not be matched", {
            source: source.manifest.id,
            path: new URL(url).pathname
        })
        return { supported: true as const, added: false as const }
    }
    if (!quiet) void recordAnalyticsEvent({ event: "capture_ok", sourceId: source.manifest.id, ts: Date.now() })
    diag.info("capture", "Chapter recorded on the title that already owns this series", {
        source: source.manifest.id,
        path: new URL(url).pathname,
        title: tracked.title,
        chapter: tracked.chapterNumber
    })
    if (!quiet) await flashAddedBadge()
    return {
        supported: true as const,
        added: true as const,
        external: true as const,
        title: tracked.title,
        mangaId: tracked.mangaId,
        chapterId: tracked.chapterId
    }
}

// A title moved over from a detected site, or recorded from an earlier visit, keeps the row that visit made for
// this chapter. Fold it into the row just saved, so capturing the page again leaves one row and one progress.
async function foldEarlierVisitRows(mangaId: string, chapter: SourceChapter, pageUrl: string): Promise<void> {
    try {
        await db.transaction("rw", [db.manga, db.chapters, db.progress, db.historyEvents], async () => {
            const manga = await db.manga.get(mangaId)
            if (!manga) return
            const urls = [...new Set([chapter.url, pageUrl])]
            const earlier = (await db.chapters.where("url").anyOf(urls).toArray()).filter(
                row => row.mangaId === mangaId && row.id !== chapter.id
            )
            if (earlier.length > 0) await foldVisitRows(manga, earlier, [chapter])
        })
    } catch (error) {
        console.debug("[AMR] Folding an earlier visit row failed", { mangaId, error })
    }
}

// A chapter page may carry no cover, and the startup pass that fills them only runs when the browser restarts.
// The series page has one, so a new title does not have to wait.
async function fillMissingCover(manga: SourceManga): Promise<void> {
    try {
        await findMissingCover(manga.manga.id, {
            sourceId: manga.sourceId,
            sourceMangaId: manga.sourceMangaId,
            mangaUrl: manga.url
        })
    } catch (error) {
        console.debug("[AMR] Could not fill a missing cover", { mangaId: manga.manga.id, error })
    }
}

const SITE_WIDE_STUB_REPAIR_FLAG = "siteWideStubRepairDone1"
const SITE_WIDE_STUB_KEPT_IDS = "siteWideStubRepairKept1"
const SITE_WIDE_STUB_STATE = "siteWideStubRepairState1"
const SITE_WIDE_STUB_MAX_CHAPTERS = 10
const SITE_WIDE_STUB_RETRY_MS = 6 * 60 * 60_000

// Per placeholder: the title and chapter row each of its chapter addresses was recorded on again, and when to ask
// its site again after a chapter could not be recorded.
type StubState = {
    recorded: Record<string, { holder: string; chapterId: string }>
    retryAt?: number
}

function isSiteWideStub(manga: LibraryManga, chapters: readonly { title: string; sortKey: number }[]): boolean {
    if (manga.sourceMangaId !== undefined || manga.manualTracking || !manga.mangaUrl) return false
    if (hasReaderValues(manga)) return false
    // Its chapters carry no number, so a read or latest number on it was typed by the reader (here or on a device
    // it synced from).
    if (manga.lastReadChapterNumber !== undefined || manga.latestChapterNumber !== undefined) return false
    if (!isSiteWideUrl(manga.mangaUrl) || manga.title !== new URL(manga.mangaUrl).hostname) return false
    return (
        chapters.length > 0 &&
        chapters.every(chapter => chapter.title === EXTERNAL_CHAPTER_TITLE && !Number.isFinite(chapter.sortKey))
    )
}

// What older versions or a damaged store left in the repair's own storage is read only where it has the shape
// the repair writes, so one bad entry cannot stop every later start.
function storedKeptIds(value: unknown): string[] | undefined {
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : undefined
}

function storedRecord(value: unknown): { holder: string; chapterId: string } | undefined {
    if (!value || typeof value !== "object") return undefined
    const { holder, chapterId } = value as {
        holder?: unknown
        chapterId?: unknown
    }
    return typeof holder === "string" && typeof chapterId === "string" ? { holder, chapterId } : undefined
}

function storedStates(value: unknown): Record<string, StubState> {
    if (!value || typeof value !== "object") return {}
    const states: Record<string, StubState> = {}
    for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
        if (!raw || typeof raw !== "object") continue
        const { recorded, retryAt } = raw as {
            recorded?: unknown
            retryAt?: unknown
        }
        const entries =
            recorded && typeof recorded === "object" ? Object.entries(recorded as Record<string, unknown>) : []
        states[id] = {
            recorded: Object.fromEntries(
                entries.flatMap(([url, entry]) => {
                    const valid = storedRecord(entry)
                    return valid ? [[url, valid]] : []
                })
            ),
            ...(typeof retryAt === "number" && Number.isFinite(retryAt) ? { retryAt } : {})
        }
    }
    return states
}

// The chapter addresses of a placeholder the reader had read, each with when it was last read there: the read is
// recorded on the real title at that time, so it neither clears a status set since nor beats a later reset.
async function readAddresses(manga: LibraryManga, chapters: readonly ChapterRecord[]): Promise<Map<string, number>> {
    const progress = await db.progress.bulkGet(chapters.map(chapter => chapter.id))
    const completedAt = new Map<string, number>()
    for (const event of await db.historyEvents.where("mangaId").equals(manga.id).toArray()) {
        if (event.type !== "completed") continue
        completedAt.set(event.chapterId, Math.max(completedAt.get(event.chapterId) ?? 0, event.occurredAt))
    }
    const read = new Map<string, number>()
    chapters.forEach((chapter, i) => {
        const row = progress[i]
        const times = [
            row?.completed ? row.updatedAt : undefined,
            completedAt.get(chapter.id),
            manga.lastReadChapterId === chapter.id ? (manga.lastReadAt ?? manga.updatedAt) : undefined
        ].filter((time): time is number => time !== undefined && Number.isFinite(time))
        if (times.length === 0) return
        const url = chapterUrlWithoutPage(chapter.url)
        read.set(url, Math.max(read.get(url) ?? 0, ...times))
    })
    return read
}

// One-time clean-up for the placeholder older versions made when a chapter's title could not be read: an entry
// named after the site, with one row per page turn, that every later chapter on the site landed on. Each real
// chapter in it is recorded again the normal way, quietly, read (at the time it was read) only where it was read,
// and the placeholder and its history go only once every one of them is on a real title, and only if nothing
// changed it meanwhile. A renamed entry, one the reader set any value or chapter number on, or one holding a
// numbered chapter, is left alone. A placeholder that cannot go yet (its site is not recognised, auto-add is off, a
// chapter could not be recorded, it changed, or the delete failed) is kept, and the repair runs again on later
// starts, looking only at the placeholders it kept. The backup is taken only on a run that removes one, so a start
// with nothing to remove does not push the user's own safety backups out.
export async function repairSiteWideStubs(): Promise<void> {
    const stored = await browser.storage.local.get([
        SITE_WIDE_STUB_REPAIR_FLAG,
        SITE_WIDE_STUB_KEPT_IDS,
        SITE_WIDE_STUB_STATE
    ])
    if (stored[SITE_WIDE_STUB_REPAIR_FLAG]) return
    const keptIds = storedKeptIds(stored[SITE_WIDE_STUB_KEPT_IDS])
    const states = storedStates(stored[SITE_WIDE_STUB_STATE])
    const candidates: {
        seen: SeenTitle
        urls: string[]
        read: Map<string, number>
        rows: number
    }[] = []
    const kept = new Set<string>()
    let autoAdd: boolean
    try {
        autoAdd = (await getSettings()).autoAdd
        const listed = keptIds
            ? (await db.manga.bulkGet(keptIds)).filter(manga => manga !== undefined)
            : await db.manga.toArray()
        for (const manga of listed) {
            const chapters = await db.chapters.where("mangaId").equals(manga.id).toArray()
            if (!isSiteWideStub(manga, chapters)) continue
            const urls = [...new Set(chapters.map(chapter => chapterUrlWithoutPage(chapter.url)))]
            // With no source that reads these addresses as chapters, none can be recorded again.
            if (!urls.every(isRecognisedChapterUrl)) {
                kept.add(manga.id)
                diag.warn("repair", "Kept a placeholder named after the site: the site is not recognised yet", {
                    source: manga.sourceId,
                    host: manga.title
                })
                continue
            }
            const seen = {
                manga,
                chapterIds: chapters.map(chapter => chapter.id),
                shadow: await db.syncShadow.get(manga.id)
            }
            candidates.push({
                seen,
                urls,
                read: await readAddresses(manga, chapters),
                rows: chapters.length
            })
        }
    } catch (error) {
        diag.warn("repair", "Site-wide placeholder check did not run, will retry", error)
        return
    }

    const ready: {
        seen: SeenTitle
        recorded: RecordedChapter[]
        rows: number
        chapters: number
    }[] = []
    for (const { seen, urls, read, rows } of candidates) {
        const id = seen.manga.id
        const context = {
            source: seen.manga.sourceId,
            host: seen.manga.title,
            chapters: urls.length
        }
        kept.add(id)
        if (!autoAdd) {
            diag.warn(
                "repair",
                "Kept a placeholder named after the site: auto-add is off, so its chapters stay here",
                context
            )
            continue
        }
        let state: StubState
        try {
            state = await recordStubChaptersAgain(id, urls, read, states[id])
        } catch (error) {
            diag.warn("repair", "Kept a placeholder named after the site: recording its chapters failed", error)
            continue
        }
        states[id] = state
        if (urls.every(url => state.recorded[url] !== undefined)) {
            const recorded = urls.map(url => ({
                ...state.recorded[url]!,
                read: read.has(url)
            }))
            ready.push({ seen, recorded, rows, chapters: urls.length })
        } else {
            diag.warn("repair", "Kept a placeholder named after the site: not every chapter could be recorded again", {
                ...context,
                recorded: urls.filter(url => state.recorded[url] !== undefined).length
            })
        }
    }

    if (ready.length > 0) {
        try {
            await createBackup("pre-cleanup")
        } catch (error) {
            diag.warn("repair", "Site-wide placeholders kept: the backup before removing them failed", error)
            ready.length = 0
        }
    }
    for (const { seen, recorded, rows, chapters } of ready) {
        const context = {
            source: seen.manga.sourceId,
            host: seen.manga.title,
            rows,
            chapters
        }
        try {
            if (await removeTitleIfUnchanged(seen, recorded, isSiteWideStub)) {
                kept.delete(seen.manga.id)
                delete states[seen.manga.id]
                diag.warn("repair", "Removed a placeholder named after the site", context)
            } else {
                diag.warn("repair", "Kept a placeholder named after the site: it changed while the repair ran", context)
            }
        } catch (error) {
            diag.error("repair", "Could not remove a placeholder named after the site, will retry", error)
        }
    }

    const keptStates = Object.fromEntries(Object.entries(states).filter(([id]) => kept.has(id)))
    const progress: Record<string, unknown> =
        kept.size === 0
            ? {
                  [SITE_WIDE_STUB_REPAIR_FLAG]: true,
                  [SITE_WIDE_STUB_KEPT_IDS]: [],
                  [SITE_WIDE_STUB_STATE]: {}
              }
            : {
                  [SITE_WIDE_STUB_KEPT_IDS]: [...kept],
                  [SITE_WIDE_STUB_STATE]: keptStates
              }
    await browser.storage.local.set(progress)
}

// Records again the chapters of one placeholder not yet on a real title, at most a few per start: read at the time
// the placeholder had them read, unread where it had them unread. A chapter already recorded, and still held by
// its title as the same chapter row, is never asked again. It stops at the first one that fails and waits a while
// before asking that site again, so a site that refuses is not asked on every worker start. A wait set by a clock
// that ran ahead is not kept. A chapter its title no longer holds (the title was removed, or added again without
// it) is recorded again.
async function recordStubChaptersAgain(
    stubId: string,
    urls: readonly string[],
    read: ReadonlyMap<string, number>,
    previous: StubState | undefined
): Promise<StubState> {
    const recorded: StubState["recorded"] = {}
    for (const [url, entry] of Object.entries(previous?.recorded ?? {})) {
        if (urls.includes(url) && (await holdsRecordedChapter({ ...entry, read: read.has(url) }))) {
            recorded[url] = entry
        }
    }
    const retryAt = previous?.retryAt
    if (retryAt !== undefined && retryAt > Date.now() && retryAt <= Date.now() + SITE_WIDE_STUB_RETRY_MS) {
        return { recorded, retryAt }
    }
    const pending = urls.filter(url => recorded[url] === undefined).slice(0, SITE_WIDE_STUB_MAX_CHAPTERS)
    for (const url of pending) {
        const readAt = read.get(url)
        const options = {
            quiet: true,
            markRead: readAt !== undefined,
            ...(readAt !== undefined ? { readAt } : {})
        }
        const result = await captureChapter(url, options).catch(() => undefined)
        const entry =
            result?.supported && result.added && result.chapterId !== undefined
                ? { holder: result.mangaId, chapterId: result.chapterId }
                : undefined
        if (
            entry === undefined ||
            entry.holder === stubId ||
            !(await holdsRecordedChapter({ ...entry, read: readAt !== undefined }))
        ) {
            return { recorded, retryAt: Date.now() + SITE_WIDE_STUB_RETRY_MS }
        }
        recorded[url] = entry
    }
    return { recorded }
}

function isRecognisedChapterUrl(url: string): boolean {
    try {
        const parsed = new URL(url)
        return findSource(parsed)?.match(parsed) === "chapter"
    } catch {
        return false
    }
}

// Best-effort metadata recovery for an externally-tracked title (added while the chapter
// page was bot-blocked, so it has only a slug title and no cover). New titles only - the
// caller gates on tracked.created - so this never clobbers a title the user renamed. A
// failure here is expected on fully-gated sources and leaves the slug title untouched.
// A raw URL slug ("solo-leveling-season-2"): separator-joined, no whitespace, and all lowercase.
// The lowercase check is what keeps genuinely hyphenated single-token DISPLAY titles - "Spider-Man",
// "Re-Zero", "Kaiju-No8" - from being mistaken for a slug and discarded in favour of the humanized
// placeholder; a real adapter slug is lowercased, a display title keeps its capitals.
export function isSlugLikeTitle(title: string): boolean {
    return /[-_]/.test(title) && !/\s/.test(title) && !/[A-Z]/.test(title)
}

// A title that is still the placeholder derived from the URL: either a raw slug, or the humanized slug
// ("demo title" / "Demo Title") that trackExternalChapter and the profile engine write, with or without
// the per-series hash some sites append ("lantern keeper 3f9c2b71" / "Lantern Keeper"). Unlike isSlugLikeTitle this
// also catches the spaced form, which is what a freshly captured profile-source row carries, so the
// metadata recovery fires for it. Case and separators are ignored, nothing else: "The Hero's Return" is a
// real name for the-hero-s-return, and "Kaiju No. 8" one for kaiju-no-8.
export function isPlaceholderTitle(title: string, sourceMangaId: string): boolean {
    if (isSlugLikeTitle(title) || isHostnameTitle(title) || title.trim() === "Untitled") return true
    const loose = (value: string): string =>
        value
            .toLocaleLowerCase("en")
            .replace(/[\s_-]+/g, " ")
            .trim()
    const slug = loose(decodedSlug(sourceMangaId))
    if (slug.length === 0) return false
    const own = loose(title)
    if (own === slug || own === loose(stripSlugHash(decodedSlug(sourceMangaId)))) return true
    // Older Webtoons rows were named from the title_no key: "Title No:5656".
    const squash = (value: string): string => value.toLocaleLowerCase("en").replace(/[^\p{L}\p{N}]+/gu, "")
    return squash(title) === `titleno${squash(sourceMangaId)}`
}

function decodedSlug(slug: string): string {
    try {
        return decodeURIComponent(slug)
    } catch {
        return slug
    }
}

export async function refreshExternalMangaMetadata(
    sourceId: string,
    mangaInfo: { sourceMangaId: string; mangaUrl: string },
    mangaId: string
): Promise<void> {
    try {
        const meta = await resolveMangaMetadata({
            sourceId,
            sourceMangaId: mangaInfo.sourceMangaId,
            mangaUrl: mangaInfo.mangaUrl
        })
        if (!meta) return
        const details: SeriesDetails = {}
        // Only replace the title trackExternalChapter already humanized (dashes/underscores
        // -> spaced, title-cased) when resolveManga returned a REAL title, not an adapter's
        // raw-slug fallback (e.g. comix returns "solo-leveling-season-2" on a parse miss).
        // A slug-shaped string - separators and no spaces - is a downgrade, so keep ours.
        // The stored title is read again first: the reader's own page may have named it while
        // the series page was being fetched, and that name is not traded for this one.
        const stored = await db.manga.get(mangaId)
        const storedIsPlaceholder = !stored || isPlaceholderTitle(stored.title, mangaInfo.sourceMangaId)
        if (meta.title && !isSlugLikeTitle(meta.title) && storedIsPlaceholder) {
            details.name = {
                title: meta.title,
                normalizedTitle: meta.title.toLocaleLowerCase("en").replace(/\s+/g, " ")
            }
        }
        if (meta.coverUrl && !stored) details.coverUrl = meta.coverUrl
        if (Object.keys(details).length > 0) await setSeriesDetails(mangaId, details)
        if (stored) await takeSiteCover(mangaId, { sourceId, ...mangaInfo }, meta.coverUrl)
    } catch (error) {
        console.debug("[AMR] External metadata refresh failed", { mangaId, error })
    }
}

// Injected into the reader's own tab: the texts that name the page. Self-contained so it can be serialized.
function pageNameInspector(): { url: string } & PageNameSignals {
    const text = (value: string | null | undefined): string => (value ?? "").replace(/\s+/g, " ").trim().slice(0, 400)
    const meta = (property: string): string =>
        text(document.querySelector(`meta[property="${property}"]`)?.getAttribute("content"))
    return {
        url: location.href,
        ogTitle: meta("og:title"),
        siteName: meta("og:site_name"),
        docTitle: text(document.title),
        heading: text(document.querySelector("h1")?.textContent)
    }
}

async function readPageName(tabId: number, pageUrl: URL): Promise<PageNameSignals | undefined> {
    try {
        const results = await browser.scripting.executeScript({ target: { tabId }, func: pageNameInspector })
        const signals = results[0]?.result as ({ url: string } & PageNameSignals) | undefined
        if (!signals) return undefined
        const seen = new URL(signals.url)
        return seen.origin === pageUrl.origin && seen.pathname === pageUrl.pathname ? signals : undefined
    } catch {
        return undefined
    }
}

// Titles whose page was read this session and named nothing better than the title they still carry.
const pageNameSettled = new Set<string>()

// Names a title still called after its address from the series name the reader's own page shows. The user's
// tab is already past any challenge the series page fetch runs into, so it is the one place the name can
// always be read. Only a placeholder is replaced, checked again in the write, so a real name is never
// overwritten. "renamed" and "kept" end the attempts; "unread" means the page had no name to give yet.
export async function nameTitleFromPage(input: {
    tabId: number
    pageUrl: string
    mangaId: string
    sourceMangaId: string
}): Promise<{ outcome: "renamed" | "kept" | "unread"; title?: string }> {
    let pageUrl: URL
    try {
        pageUrl = new URL(input.pageUrl)
    } catch {
        return { outcome: "kept" }
    }
    const stored = await db.manga.get(input.mangaId)
    if (!stored || !isPlaceholderTitle(stored.title, input.sourceMangaId)) return { outcome: "kept" }
    const settledKey = `${input.mangaId}\n${stored.title}`
    if (pageNameSettled.has(settledKey)) return { outcome: "kept" }
    const signals = await readPageName(input.tabId, pageUrl)
    if (!signals) return { outcome: "unread" }
    const name = seriesNameFromPage(signals, { slug: input.sourceMangaId, host: pageUrl.hostname })
    if (!name) return { outcome: "unread" }
    const sameName = (a: string, b: string): boolean =>
        a.toLocaleLowerCase("en").replace(/\s+/g, " ") === b.toLocaleLowerCase("en").replace(/\s+/g, " ")
    const renamed = await db.transaction("rw", db.manga, async () => {
        const row = await db.manga.get(input.mangaId)
        if (!row || !isPlaceholderTitle(row.title, input.sourceMangaId) || sameName(row.title, name)) return false
        await trackTitles([input.mangaId], () =>
            db.manga.update(input.mangaId, {
                title: name,
                normalizedTitle: name.toLocaleLowerCase("en").replace(/\s+/g, " ")
            })
        )
        return true
    })
    if (!renamed) {
        pageNameSettled.add(settledKey)
        return { outcome: "kept" }
    }
    diag.info("capture", "Title named from its page", { source: stored.sourceId, title: name })
    return { outcome: "renamed", title: name }
}

// A full page load can finish before the visit's capture has written the title, and a reader drawn by its
// own script may set its title late, so the page is looked at again after these waits.
const PAGE_NAME_DELAYS_MS = [0, 1500, 4000]

// The chapter page open in this tab, on a site the extension reads, names the title it was filed under.
export async function nameTitleFromTab(tabId: number, rawUrl: string, firstDelayMs = 0): Promise<void> {
    let url: URL
    try {
        url = new URL(rawUrl)
    } catch {
        return
    }
    const source = findSource(url)
    if (!source || source.match(url) !== "chapter") return
    const info = source.parseMangaUrl?.(url) ?? undefined
    for (const [attempt, delay] of PAGE_NAME_DELAYS_MS.entries()) {
        const wait = attempt === 0 ? firstDelayMs : delay
        if (wait > 0) await new Promise<void>(resolve => setTimeout(resolve, wait))
        const manga =
            (info ? await db.manga.get(`${source.manifest.id}:manga:${info.sourceMangaId}`) : undefined) ??
            (await findSameSourceTitle({
                sourceId: source.manifest.id,
                url: rawUrl,
                ...seriesMatchers(source)
            }))
        if (!manga) continue
        if (isOnAnotherSite(manga, visitTo(source, rawUrl))) {
            return
        }
        const sourceMangaId = manga.sourceMangaId ?? info?.sourceMangaId
        if (!sourceMangaId) return
        const { outcome } = await nameTitleFromPage({ tabId, pageUrl: rawUrl, mangaId: manga.id, sourceMangaId })
        if (outcome !== "unread") return
    }
}

// Alarm that clears the "ADD" badge. A setTimeout does not survive MV3 service-worker
// suspension, so a worker torn down before the timeout fired would leave the badge
// stuck. An alarm wakes the worker to clear it; background.ts also clears it on
// startup as a final net.
export const ADD_BADGE_ALARM_NAME = "amr:clear-add-badge"

export async function clearAddedBadge() {
    await browser.action.setBadgeText({ text: "" })
}

export async function flashAddedBadge() {
    await browser.action.setBadgeBackgroundColor({ color: "#2d8a61" })
    await browser.action.setBadgeText({ text: "ADD" })
    // setTimeout keeps the flash short while the worker stays alive; the alarm is the
    // durable clear for the case where the worker suspends before it fires.
    setTimeout(() => void clearAddedBadge(), 4000)
    // Best-effort: the alarms API is absent in some contexts (and in unit tests); the
    // setTimeout above still handles the common case, so a missing alarms API is fine.
    await browser.alarms?.create(ADD_BADGE_ALARM_NAME, { when: Date.now() + 4000 })
}

// "Add available": a per-tab badge on an unrecognised reader page. Tab-scoped so it never fights the
// global "ADD" flash above, and tracked so only a badge we set is ever cleared (a blanket tab clear
// would hide the global flash on that tab).
const addAvailableTabs = new Set<number>()

export async function setAddAvailableBadge(tabId: number): Promise<void> {
    addAvailableTabs.add(tabId)
    await browser.action.setBadgeBackgroundColor({ tabId, color: "#3b6fd4" })
    await browser.action.setBadgeText({ tabId, text: ADD_AVAILABLE_BADGE })
}

// Clears the per-tab hint. Presence comes from the browser's own tab badge, not only the in-memory
// set: the set is lost when the service worker is suspended, which left a stale "+" on a tab whose
// page has since moved on. The global "ADD" flash is a different text, so it is never cleared here.
export async function clearAddAvailableBadge(tabId: number): Promise<void> {
    const tracked = addAvailableTabs.delete(tabId)
    let text = ""
    try {
        text = (await browser.action.getBadgeText({ tabId })) ?? ""
    } catch {
        // getBadgeText is best-effort; fall back to what this worker remembers
    }
    if (!tracked && text !== ADD_AVAILABLE_BADGE) return
    // null drops the per-tab override so the global badge text shows again; "" would pin a blank badge.
    // Both browsers accept null, but the bundled typings only declare string.
    await browser.action.setBadgeText({ tabId, text: null as unknown as string })
}

export function classifyError(error: unknown): string {
    if (error instanceof SourceChallengeError) return "bot-block"
    if (error instanceof SourceRequestError) {
        const s = error.status
        if (s === 403 || s === 502 || s === 503) return "bot-block"
        if (s === 404) return "not-found"
        if (s === undefined) return "network"
        return `http-${s}`
    }
    return "unknown"
}

export function isBotBlocked(error: unknown): boolean {
    if (!(error instanceof SourceRequestError)) return false
    const { status } = error
    // Adapter deliberately signalled bot-block - use tab fallback.
    if (error.message === "blocked") return true
    // CDN / reverse-proxy blocks that real browser session can bypass.
    return status === 403 || status === 502 || status === 503
    // NOTE: status === undefined (network timeout / connection refused) is intentionally
    // NOT treated as bot-blocked here. A genuinely-down site should fast-fail the reader
    // rather than burning 25 s on a tab that also can't load.
}
