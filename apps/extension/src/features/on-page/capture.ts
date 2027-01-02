import type { ChapterRecord } from "@amr/contracts"
import {
    hasTitlePadding,
    hintedSeriesTitle,
    isBehindSeries,
    isNameOfSeries,
    isSeasonOfSeries,
    nameOfPiece,
    seriesSlugKey,
    stripSlugHash,
    titleForms
} from "@amr/source-engine"
import {
    isNumberedChapter,
    parseChapterLabel,
    SHORT_ID_MIN,
    SourceChallengeError,
    SourceRequestError,
    type SourceAdapter,
    type SourceChapter,
    type SourceManga
} from "@amr/source-sdk"
import { db, trackTitles, type LibraryManga } from "../../core/db/database"
import {
    chaptersHeldElsewhere,
    findChapterCopies,
    finishedChaptersOnce,
    removeTitleIfUnchanged,
    type ChapterCopies,
    type SeenTitle
} from "../../core/repositories/library"
import { hasReaderValues } from "../../core/repositories/title-fields"
import { hasLeft, placeAt } from "../../core/repositories/former-ids"
import {
    isOnAnotherSite,
    setSeriesDetails,
    takeCleanName,
    takeSeriesName,
    type SeriesDetails
} from "../../core/repositories/titles"
import {
    dropRenumberedRows,
    foldMisreadRows,
    foldVisitRows,
    CHAPTER_TABLES,
    chapterBehindId,
    partsFiledWhole,
    rowsAtChapter,
    saveResolvedChapter,
    titleAtAddress,
    trackExternalChapter,
    type SeriesAddress
} from "../../core/repositories/chapters"
import {
    chapterUrlWithoutPage,
    deriveSlug,
    EXTERNAL_CHAPTER_TITLE,
    humanizeSlug,
    isNameOnly,
    isSiteWideUrl,
    seriesMatchers
} from "../../core/chapter-urls"
import { chapterNumberInAddress } from "../../core/chapter-number"
import { createBackup } from "../../core/repositories/backups"
import { saveProgress } from "../../core/repositories/progress"
import { cacheCover, hasFreshCover } from "../../core/repositories/covers"
import { recordAnalyticsEvent } from "../../core/repositories/analytics"
import { diag } from "../../core/log"
import { sanitizePageText } from "../../core/page-text"
import { titleKey } from "../../core/work-identity"
import { ADD_AVAILABLE_BADGE } from "./follow-all-offer"
import {
    isPostOutsideSeries,
    adoptFormerSeriesEntries,
    findSource,
    DETECTED_SOURCE_PREFIX,
    getSourceById,
    isDetectedSourceId,
    isHostnameTitle,
    isProfileSource,
    isTextNumberedSource,
    resolveChapterUrl,
    resolveMangaMetadata,
    sourceAddressFor,
    titleAt,
    visitTo
} from "../sources"
import { getSettings } from "../../settings"
import { whileBusy } from "../self-update"
import { scheduleChapterListRefresh } from "../updates"
import { fetchCoverBlob, findMissingCover, proxiedCoverUrl, takeSiteCover } from "../library"
import {
    cleanTitleName,
    isAddressOf,
    isNameGivenHere,
    nameAsOnceCut,
    nameInSiteWords,
    titleNameFromPage,
    type PageNameSignals
} from "./series-name"
import { removalsHeard } from "./unrecorded-visits"
import { isStorageFailure, visitStored } from "./unstored-visit"

// URLs currently being captured - deduplicate concurrent calls for the same URL
// (e.g. rapid navigation events or the same URL from multiple listener paths).
const capturingUrls = new Map<string, { mayAdd: () => boolean; done: Promise<unknown> }>()

// A page turn in a reader that keeps the page in its address is the same chapter, so it costs no request and writes no
// second row until this wait has passed, whichever page was opened first. A chapter that failed gets a shorter wait, so
// a page that recovers still counts. It ends when a title is removed, as another visit can bring that one back, and holds
// back no visit that may add its title after one that may not.
const PAGE_TURN_WAIT_MS = 10 * 60_000
const FAILED_PAGE_TURN_WAIT_MS = 60_000
const pageTurnWaits = new Map<string, { until: number; mayAdd: boolean; removals: number }>()

// Captures under way, and the series page reads a visit starts without waiting for them, for the title and cover.
const backgroundWork = new Set<Promise<void>>()

export function inBackground(work: Promise<void>): void {
    backgroundWork.add(work)
    const done = () => {
        backgroundWork.delete(work)
    }
    void whileBusy(() => work).then(done, done)
}

// Resolves once that work has finished, including work it started in turn.
export async function backgroundWorkSettled(): Promise<void> {
    while (backgroundWork.size > 0) await Promise.allSettled([...backgroundWork])
}

function isPageTurnWaiting(chapterUrl: string, mayAdd: boolean): boolean {
    const wait = pageTurnWaits.get(chapterUrl)
    if (!wait) return false
    if (wait.until > Date.now() && wait.removals === removalsHeard()) return wait.mayAdd || !mayAdd
    pageTurnWaits.delete(chapterUrl)
    return false
}

// `mayAdd` false: the visit only moves a title already in the library forward, as with automatic adding off. It is
// asked again as the title is written, and a visit that may add still runs after one of the same chapter that may not.
export async function captureChapter(rawUrl: string, mayAdd: () => boolean = () => true) {
    // A chapter read on the www twin of a site the user added is recorded under that site, on its own address. The
    // page number comes off first: the site reads the chapter's address, not one page of it.
    const pageless = chapterUrlWithoutPage(rawUrl)
    const chapterUrl = readByItsOwnSource(pageless) ? pageless : sourceAddressFor(pageless)
    const isPageTurn = new URL(chapterUrl).pathname !== new URL(rawUrl).pathname
    if (isPageTurn && isPageTurnWaiting(chapterUrl, mayAdd()))
        return { supported: true as const, added: false as const }
    let running = capturingUrls.get(chapterUrl)
    while (running) {
        if (running.mayAdd() || !mayAdd()) return { supported: true as const, added: false as const }
        await running.done.catch(() => undefined)
        running = capturingUrls.get(chapterUrl)
    }
    const removals = removalsHeard()
    const holdPageTurns = (ms: number) =>
        pageTurnWaits.set(chapterUrl, { until: Date.now() + ms, mayAdd: mayAdd(), removals })
    const capture = doCaptureChapter(chapterUrl, mayAdd)
    capturingUrls.set(chapterUrl, { mayAdd, done: capture })
    try {
        inBackground(capture.then(() => undefined))
        const result = await capture
        const isRecorded = result.supported && result.added
        if (isRecorded) await visitStored()
        if (isPageTurn || isRecorded) holdPageTurns(isRecorded ? PAGE_TURN_WAIT_MS : FAILED_PAGE_TURN_WAIT_MS)
        return result
    } catch (error) {
        if (isPageTurn) holdPageTurns(FAILED_PAGE_TURN_WAIT_MS)
        throw error
    } finally {
        capturingUrls.delete(chapterUrl)
    }
}

function readByItsOwnSource(url: string): boolean {
    try {
        return findSource(new URL(url)) !== undefined
    } catch {
        return true
    }
}

async function doCaptureChapter(url: string, mayAdd: () => boolean) {
    const parsedUrl = new URL(url)
    const source = findSource(parsedUrl)

    if (!source || source.match(parsedUrl) !== "chapter" || (await isPostOutsideSeries(source, parsedUrl))) {
        return { supported: false as const }
    }

    const settings = await getSettings()
    const markRead = settings.markReadOnVisit ?? true
    if (!settings.autoAdd || !mayAdd()) {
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
                const { tracked } = await trackExternalChapter({
                    ...visitTo(source, url),
                    completed: true,
                    createIfMissing: false,
                    ...(number !== undefined ? { number } : {}),
                    ...(mangaInfo ? { mangaInfo } : {}),
                    matchers: seriesMatchers(source)
                })
                if (tracked) await visitStored()
            } catch (error) {
                if (isStorageFailure(error)) throw error
                console.debug("[StoryHoard] mark-read-on-visit (auto-add off) failed", { url, error })
            }
        }
        return { supported: true as const, added: false as const }
    }

    const siteWasRemoved = () => findSource(parsedUrl)?.manifest.id !== source.manifest.id
    let resolved
    try {
        resolved = await resolveChapterUrl(url)
    } catch (error) {
        if (siteWasRemoved()) return { supported: false as const }
        // The source's images can't be scraped (anti-scrape / spoiler / dead CDN).
        // Still add the title and track it by URL so the library follows progress
        // even when the chapter only reads on the source site.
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
                mayCreate: mayAdd,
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
            if (isStorageFailure(trackError)) throw trackError
            return { supported: true as const, added: false as const }
        }
        if (tracked.reason === "not-kept") return { supported: true as const, added: false as const }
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
            const name = tracked.created ? tracked.title : undefined
            inBackground(refreshExternalMangaMetadata(source.manifest.id, mangaInfo, tracked.mangaId, name))
        }
        await flashAddedBadge()
        return { supported: true as const, added: true as const, external: true as const, title: tracked.title }
    }

    if (siteWasRemoved()) return { supported: false as const }
    await adoptFormerSeriesEntries(resolved.manga)

    // The title of this series can have another id (the site moved the series to a new slug since it was added, or the
    // reader brought the title here from another site), or it was read here and has left. The visit is that title's:
    // record it there, keeping its id and where it is, instead of starting a second title.
    const { id } = resolved.manga.manga
    const holder = await titleAtAddress({
        ...visitTo(source, url),
        mangaInfo: { ...resolved.manga, mangaUrl: resolved.manga.url },
        matchers: seriesMatchers(source)
    })
    const hasMoved = holder && (hasLeft(holder, id) || isOnAnotherSite(holder, visitTo(source, url)))
    const { sortKey } = resolved.chapter
    const behindId =
        holder && !hasMoved && sortKey >= SHORT_ID_MIN && sortKey === chapterNumberInAddress(parsedUrl)
            ? chapterBehindId(url, await db.chapters.where("mangaId").equals(holder.id).toArray())
            : undefined
    if (behindId?.row) Object.assign(resolved.chapter, behindId.row)
    if (holder && (holder.id !== id || hasMoved || (behindId && !behindId.row))) {
        return await recordOnTrackedTitle(source, resolved, url, markRead)
    }

    void recordAnalyticsEvent({ event: "capture_ok", sourceId: source.manifest.id, ts: Date.now() })
    diag.info("capture", "Chapter recorded", {
        source: source.manifest.id,
        path: parsedUrl.pathname,
        title: resolved.manga.manga.title,
        chapter: resolved.chapter.sortKey
    })

    // A profile (user-added) source resolves a chapter without ever reading the series page, so the
    // title it hands back is the URL slug and there is no cover. Note what is already stored so a
    // real title/cover is neither overwritten by that placeholder nor left unfilled. A stored name that says
    // the same as the slug is kept as it is written ("Keeper of ABC").
    const profileSource = isProfileSource(source.manifest.id)
    const stored = profileSource ? await db.manga.get(resolved.manga.manga.id) : undefined
    const isPlaceholder = !stored || isPlaceholderName(stored, resolved.manga.sourceMangaId)
    const needsMetadata = profileSource && (isPlaceholder || isNamedAfterFolder(stored!))
    const keepStoredIdentity =
        !!stored &&
        (!needsMetadata ||
            (!isPlaceholder && !isNameOnly(resolved.manga.sourceMangaId)) ||
            (/\p{Lu}/u.test(stored.title) && titleKey(stored.title) === titleKey(resolved.manga.manga.title)))
    const coverUrl = resolved.manga.manga.coverUrl
    const coverFresh = coverUrl ? await hasFreshCover(resolved.manga.manga.id, coverUrl) : false

    const chapter = await saveResolvedChapter({
        mayCreate: mayAdd,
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
    if (chapter === false) return { supported: true as const, added: false as const }
    const visitedId = await foldEarlierVisitRows(resolved.manga.manga.id, chapter)
    // Mark the visited chapter read (ratcheting forward only, never regressing) so reading on
    // the source site keeps progress current, same as the AMR reader would. saveResolvedChapter
    // has already written this chapter row, so saveProgress can look up its sortKey.
    if (markRead) {
        try {
            // The row can hold the page the reader stopped at.
            const { pageIndex = 0, pageCount = 1 } = (await db.progress.get(visitedId)) ?? {}
            const progress = {
                mangaId: resolved.manga.manga.id,
                chapterId: visitedId,
                pageIndex,
                pageCount,
                completed: true,
                updatedAt: Date.now()
            }
            await saveProgress(progress, url)
        } catch (error) {
            if (isStorageFailure(error)) throw error
            console.debug("[StoryHoard] mark-read-on-visit failed", { url, error })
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
                console.warn("[StoryHoard] Failed to cache cover", { url: coverUrl, error })
            }
        }
    } else if (!needsMetadata) {
        inBackground(fillMissingCover(resolved.manga))
    }

    // Fire-and-forget: cache the full chapter list so the on-page panel can
    // show prev/next siblings without a network round-trip on each visit.
    // Dedup by manga so two rapid captures of the same series don't double-fetch.
    scheduleChapterListRefresh(source, resolved.manga.sourceMangaId, resolved.manga.url, resolved.manga.manga.id)

    await flashAddedBadge()
    return { supported: true as const, added: true as const, manga: resolved.manga.manga }
}

async function recordOnTrackedTitle(
    source: SourceAdapter,
    { manga: resolved, chapter }: Awaited<ReturnType<typeof resolveChapterUrl>>,
    url: string,
    markRead: boolean
) {
    const mangaInfo = { sourceMangaId: resolved.sourceMangaId, mangaUrl: resolved.url }
    const tracked = await trackExternalChapter({
        ...visitTo(source, url),
        completed: markRead,
        createIfMissing: false,
        ...(Number.isFinite(chapter.sortKey) ? { number: chapter.sortKey, numberFromSource: true } : {}),
        mangaInfo,
        matchers: seriesMatchers(source)
    })
    if (!tracked.tracked) {
        diag.warn("capture", "Chapter not recorded: the title that lists it could not be matched", {
            source: source.manifest.id,
            path: new URL(url).pathname
        })
        return { supported: true as const, added: false as const }
    }
    void recordAnalyticsEvent({ event: "capture_ok", sourceId: source.manifest.id, ts: Date.now() })
    diag.info("capture", "Chapter recorded on the title that already owns this series", {
        source: source.manifest.id,
        path: new URL(url).pathname,
        title: tracked.title,
        chapter: tracked.chapterNumber
    })
    // The list a new title of the site would have read. A title moved to another site keeps that one's.
    if ((isDetectedSourceId(tracked.mangaId) || tracked.chapterNumber === null) && !tracked.onAnotherSite) {
        scheduleChapterListRefresh(source, mangaInfo.sourceMangaId, mangaInfo.mangaUrl, tracked.mangaId)
    }
    await flashAddedBadge()
    return { supported: true as const, added: true as const, external: true as const, title: tracked.title }
}

// A title moved over from a detected site, or recorded from an earlier visit, keeps the row that visit made for
// this chapter, however its address was written then, and an older release may have filed it under a number it
// misread. Fold it into the row just saved, so capturing the page again leaves one row, one progress and one reading.
// Returns the row the visit belongs to.
async function foldEarlierVisitRows(mangaId: string, chapter: SourceChapter): Promise<string> {
    try {
        return await db.transaction("rw", CHAPTER_TABLES, async () => {
            const manga = await db.manga.get(mangaId)
            if (!manga) return chapter.id
            const rowsOfTitle = () => db.chapters.where("mangaId").equals(mangaId).toArray()
            const held = rowsAtChapter(await rowsOfTitle(), chapter)
            const parts = partsFiledWhole(held, [chapter])
            if (parts.length > 0) await dropRenumberedRows(manga, held, parts)
            await foldVisitRows(manga, held, [chapter])
            const current = await db.manga.get(mangaId)
            const stored = await rowsOfTitle()
            return current ? await foldMisreadRows(current, stored, chapter, { readBySource: true }) : chapter.id
        })
    } catch (error) {
        console.debug("[StoryHoard] Folding an earlier visit row failed", { mangaId, error })
        return chapter.id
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
        console.debug("[StoryHoard] Could not fill a missing cover", { mangaId: manga.manga.id, error })
    }
}

const SITE_WIDE_STUB_REPAIR_FLAG = "siteWideStubRepairDone1"
const SITE_WIDE_STUB_KEPT_IDS = "siteWideStubRepairKept1"

function isSiteWideStub(manga: LibraryManga, chapters: readonly { title: string; sortKey: number }[]): boolean {
    if (manga.sourceMangaId !== undefined || manga.manualTracking || !manga.mangaUrl) return false
    if (hasReaderValues(manga)) return false
    // A link to a catalogue entry or a shared work came from the reader or their account, not from a page turn.
    if (manga.anilistId !== undefined || manga.workId !== undefined) return false
    // Its chapters carry no number, so a read or latest number on it was typed by the reader (here or on a device
    // it synced from).
    if (manga.lastReadChapterNumber !== undefined || manga.latestChapterNumber !== undefined) return false
    if (!isSiteWideUrl(manga.mangaUrl) || manga.title !== new URL(manga.mangaUrl).hostname) return false
    return (
        chapters.length > 0 &&
        chapters.every(chapter => chapter.title === EXTERNAL_CHAPTER_TITLE && !Number.isFinite(chapter.sortKey))
    )
}

// What older versions or a damaged store left in the repair's storage is read only where it has the shape the
// repair writes, so one bad entry cannot stop every later start.
function storedKeptIds(value: unknown): string[] | undefined {
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : undefined
}

// One-time clean-up for the placeholder older versions made when a chapter's title could not be read: an entry
// named after the site, with one row per page turn, that every later chapter on the site landed on. It only looks:
// it never opens a page and never writes to another title. A placeholder goes only when every chapter in it is
// already on another title in the library, read there wherever it is read here, and nothing changed it meanwhile.
// A renamed entry, one the reader set any value or chapter number on, or one holding a numbered chapter is left
// alone. Any other placeholder is kept, and later starts look again at the kept ones only. The backup is taken
// only on a run that removes one, so a start with nothing to remove does not push the user's own backups out.
export async function repairSiteWideStubs(): Promise<void> {
    const stored = await browser.storage.local.get([SITE_WIDE_STUB_REPAIR_FLAG, SITE_WIDE_STUB_KEPT_IDS])
    if (stored[SITE_WIDE_STUB_REPAIR_FLAG]) return
    const keptIds = storedKeptIds(stored[SITE_WIDE_STUB_KEPT_IDS])
    const candidates: { seen: SeenTitle; chapters: ChapterRecord[] }[] = []
    let copies: ChapterCopies
    try {
        const listed = keptIds
            ? (await db.manga.bulkGet(keptIds)).filter(manga => manga !== undefined)
            : await db.manga.toArray()
        for (const manga of listed) {
            const chapters = await db.chapters.where("mangaId").equals(manga.id).toArray()
            if (!isSiteWideStub(manga, chapters)) continue
            const seen = {
                manga,
                chapterIds: chapters.map(chapter => chapter.id),
                shadow: await db.syncShadow.get(manga.id)
            }
            candidates.push({ seen, chapters })
        }
        copies = await findChapterCopies(
            candidates.flatMap(({ seen, chapters }) => [
                ...chapters.map(chapter => chapter.url),
                ...(seen.manga.lastReadChapterUrl ? [seen.manga.lastReadChapterUrl] : [])
            ])
        )
    } catch (error) {
        diag.warn("repair", "Site-wide placeholder check did not run, will retry", error)
        return
    }

    const kept = new Set<string>()
    const finished = finishedChaptersOnce()
    const ready: SeenTitle[] = []
    for (const { seen, chapters } of candidates) {
        const context = {
            source: seen.manga.sourceId,
            host: seen.manga.title,
            chapters: chapters.length
        }
        kept.add(seen.manga.id)
        try {
            if (await chaptersHeldElsewhere(seen.manga, chapters, copies, finished)) {
                ready.push(seen)
            } else {
                diag.warn(
                    "repair",
                    "Kept a placeholder named after the site: not every chapter in it is on another title",
                    context
                )
            }
        } catch (error) {
            diag.warn("repair", "Kept a placeholder named after the site: its chapters could not be checked", error)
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
    for (const seen of ready) {
        const context = {
            source: seen.manga.sourceId,
            host: seen.manga.title,
            chapters: seen.chapterIds.length
        }
        try {
            if (await removeTitleIfUnchanged(seen, copies, isSiteWideStub)) {
                kept.delete(seen.manga.id)
                diag.warn("repair", "Removed a placeholder named after the site", context)
            } else {
                diag.warn("repair", "Kept a placeholder named after the site: it changed while the repair ran", context)
            }
        } catch (error) {
            diag.error("repair", "Could not remove a placeholder named after the site, will retry", error)
        }
    }

    const progress: Record<string, unknown> =
        kept.size === 0
            ? { [SITE_WIDE_STUB_REPAIR_FLAG]: true, [SITE_WIDE_STUB_KEPT_IDS]: [] }
            : { [SITE_WIDE_STUB_KEPT_IDS]: [...kept] }
    await browser.storage.local.set(progress)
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
    // Releases up to 0.35.3 named a series after the volume or language behind it: "Volume 4", "En".
    if (isBehindSeries(own.replaceAll(" ", "-"))) return true
    // And a season or part after its own folder, which its address has the series in front of by now: "Season 2".
    if (isSeasonOfSeries(own.replaceAll(" ", "-")) && slug.endsWith(` ${own}`)) return true
    // Older Webtoons rows were named from the title_no key: "Title No:5656".
    const squash = (value: string): string => value.toLocaleLowerCase("en").replace(/[^\p{L}\p{N}]+/gu, "")
    return squash(title) === `titleno${squash(sourceMangaId)}`
}

// A name given on this device can equal the address too ("Lantern Keeper"), and is no placeholder.
const isPlaceholderName = (row: LibraryManga, sourceMangaId: string): boolean =>
    !isNameGivenHere(row) && isPlaceholderTitle(row.title, sourceMangaId)

// Named after a folder of the site in front of its series ("Novel"), unless that is its name.
const isNamedAfterFolder = (row: LibraryManga): boolean =>
    !isNameGivenHere(row) &&
    !isNameOfSeries(row.title) &&
    URL.canParse(row.sourceUrl) &&
    row.title === humanizeSlug(deriveSlug(new URL(row.sourceUrl)) ?? "")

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
    mangaId: string,
    // The name a new title got from its address alone, which can be a folder of the site ("Drama").
    addressName?: string
): Promise<void> {
    try {
        const named = await db.manga.get(mangaId)
        if (named?.coverUrl && isNameGivenHere(named)) return
        const meta = await resolveMangaMetadata({
            sourceId,
            sourceMangaId: mangaInfo.sourceMangaId,
            mangaUrl: mangaInfo.mangaUrl
        })
        if (!meta) return
        const { sourceMangaId: slug, mangaUrl } = mangaInfo
        const name = meta.title
            ? await nameBesideOthers(named, slug, cleanTitleName(meta.title, { slug, mangaUrl }))
            : ""
        const details: SeriesDetails = {}
        // Only replace the title trackExternalChapter already humanized (dashes/underscores
        // -> spaced, title-cased) when resolveManga returned a REAL title, not an adapter's
        // raw-slug fallback (e.g. comix returns "solo-leveling-season-2" on a parse miss).
        // A slug-shaped string - separators and no spaces - is a downgrade, so keep ours.
        // The stored title is read again first: the reader's own page may have named it while
        // the series page was being fetched, and that name is not traded for this one.
        const stored = await db.manga.get(mangaId)
        const storedIsPlaceholder =
            !stored ||
            isPlaceholderName(stored, mangaInfo.sourceMangaId) ||
            isNamedAfterFolder(stored) ||
            (stored.title === addressName && !isNameGivenHere(stored))
        if (meta.title && !isSlugLikeTitle(meta.title) && storedIsPlaceholder) {
            details.name = { title: name, normalizedTitle: asKey(name) }
        }
        if (meta.coverUrl && !stored) details.coverUrl = meta.coverUrl
        if (Object.keys(details).length > 0) await setSeriesDetails(mangaId, details)
        if (stored) await takeSiteCover(mangaId, { sourceId, ...mangaInfo }, meta.coverUrl)
    } catch (error) {
        console.debug("[StoryHoard] External metadata refresh failed", { mangaId, error })
    }
}

// `loadedUrl`: the address the browser loaded the page for, which stays when its script turns to another chapter.
type PageSignals = { url: string; loadedUrl?: string | undefined } & PageNameSignals

// Injected into the reader's own tab: the texts that name the page. Self-contained so it can be serialized.
function pageNameInspector(): PageSignals {
    const text = (value: string | null | undefined): string => (value ?? "").replace(/\s+/g, " ").trim().slice(0, 400)
    const meta = (property: string): string =>
        text(document.querySelector(`meta[property="${property}"]`)?.getAttribute("content"))
    return {
        url: location.href,
        ogTitle: meta("og:title"),
        siteName: meta("og:site_name"),
        docTitle: text(document.title),
        loadedUrl: performance.getEntriesByType("navigation")[0]?.name,
        heading: text(document.querySelector("h1")?.textContent)
    }
}

async function readPageName(tabId: number, pageUrl: URL): Promise<PageSignals | undefined> {
    try {
        const results = await browser.scripting.executeScript({ target: { tabId }, func: pageNameInspector })
        const signals = results[0]?.result as PageSignals | undefined
        if (!signals) return undefined
        const seen = new URL(signals.url)
        return seen.origin === pageUrl.origin && seen.pathname === pageUrl.pathname ? signals : undefined
    } catch {
        return undefined
    }
}

const asKey = (name = ""): string => name.toLocaleLowerCase("en").replace(/\s+/g, " ")

// Not one of the built-in sources, which give their own names again at every visit.
const isAddedOrSeen = (sourceId: string): boolean => isProfileSource(sourceId) || getSourceById(sourceId) === undefined

// A title whose saved name can have a site's words around it, or the name the account shows for it, which the account
// makes out of the saved one. A name out of a catalog has none. Longer names than any page text is read in stay as they
// are.
function canHaveSiteWords({ id, title = "", displayTitle = "", sourceId, sourceMangaId }: LibraryManga): boolean {
    const names = [displayTitle, title]
    return (
        names.some(name => hasTitlePadding(name)) &&
        names.every(name => name.length <= 400) &&
        sourceMangaId !== undefined &&
        !/^(?:anilist|import|weeb):/.test(id) &&
        isAddedOrSeen(sourceId)
    )
}

type IsTaken = (title: LibraryManga, name: string) => boolean

const siteOf = ({ sourceId = "" }: LibraryManga): string => sourceId.replace(DETECTED_SOURCE_PREFIX, "")

// Two titles of one site are two series, and the account's list tells them apart by nothing but their names. So a name is
// taken when another title of the site has it, or could have it with more words off: then neither gets it, whichever is
// looked at first and on whichever device, unless it is the address of only one of them. Titles saved under one and the
// same name are one entry already.
// A title still called after its address (`isNew`) leaves the name only to one that has it or whose address it is. When its
// own address is the name too, but for a number, the site may list the series again: they share the name, unless the other
// got it just here, by losing a site's words. Those two were two entries before.
function takenNames(titles: readonly LibraryManga[], { isNew = false } = {}): IsTaken {
    const placeOf = (row: LibraryManga, name: string): string => `${siteOf(row)}\n${titleKey(name)}`
    const holders = new Map<string, LibraryManga[]>()
    for (const row of titles) {
        const names = [row.title, row.displayTitle].flatMap(name => titleForms(name ?? ""))
        for (const place of new Set(names.map(name => placeOf(row, name)))) {
            const held = holders.get(place)
            if (held) held.push(row)
            else holders.set(place, [row])
        }
    }
    return (title, name) => {
        const isOwn = ({ sourceMangaId = "" }: LibraryManga): boolean => isAddressOf(name, sourceMangaId)
        const isSame = (row: LibraryManga): boolean =>
            asKey(row.title) === asKey(title.title) ||
            seriesSlugKey(row.sourceMangaId ?? "") === seriesSlugKey(title.sourceMangaId ?? "")
        const isCleaned = (row: LibraryManga): boolean =>
            isNameGivenHere(row) && nameAsOnceCut(row.title, row.sourceMangaId ?? "") === undefined
        return (holders.get(placeOf(title, name)) ?? []).some(row => {
            if (isSame(row)) return false
            const hasIt = titleKey(row.title) === titleKey(name)
            if (isNew) return isOwn(title) ? hasIt && isCleaned(row) : hasIt || isOwn(row)
            return hasIt || !isOwn(title) || isOwn(row)
        })
    }
}

// The names of the library, and how many titles have each.
async function namesInLibrary(): Promise<{ isTaken: IsTaken; holders: Map<string, number> }> {
    const titles = await db.manga.toArray()
    const holders = new Map<string, number>()
    for (const { title } of titles) holders.set(titleKey(title), (holders.get(titleKey(title)) ?? 0) + 1)
    return { isTaken: takenNames(titles), holders }
}

// The name a title still called after its address gets from a page that shows `shown`: that one, or what the address calls
// it when the name is another title's. An address without words calls it nothing.
async function nameBesideOthers(title: LibraryManga | undefined, slug: string, shown: string): Promise<string> {
    const called = sanitizePageText(humanizeSlug(decodedSlug(slug)))
    if (!title || titleKey(called) === titleKey(shown) || !hintedSeriesTitle(called, { heading: called })) return shown
    if (!isAddedOrSeen(title.sourceId)) return shown
    const site = siteOf(title)
    const rows = await db.manga.where("sourceId").anyOf(site, `${DETECTED_SOURCE_PREFIX}${site}`).toArray()
    if (!takenNames(rows, { isNew: true })({ ...title, sourceMangaId: slug }, shown)) return shown
    return /\p{Lu}/u.test(title.title) && titleKey(title.title) === titleKey(called) ? title.title : called
}

// Gives the title its real name back, as far as its address or the given page shows it. The name it has now, if any.
// The account's name for it is looked at first: it has fewer words that are not the title's. One without a site's words
// that says something else is left to the account.
async function takeOffSiteWords(
    title: LibraryManga,
    page?: { host: string; signals: PageNameSignals },
    others = namesInLibrary
): Promise<string | undefined> {
    const { title: saved, displayTitle = "", sourceMangaId: slug = "", sourceId } = title
    const cleaned = (name: string) => nameInSiteWords(name, { slug, host: page?.host ?? "" }, page?.signals)
    // A name given here can meet the one the account made of the old name.
    const isOutdated = isNameGivenHere(title) && hintedSeriesTitle(displayTitle, { heading: saved }) !== undefined
    const name = isOutdated ? saved : (cleaned(displayTitle) ?? cleaned(saved))
    if (!name || (displayTitle && !hasTitlePadding(displayTitle) && asKey(displayTitle) !== asKey(name))) return
    const { isTaken, holders } = await others()
    if (isTaken(title, name)) return
    const left = (holders.get(titleKey(saved)) ?? 1) - 1
    const isShared = left > 0
    if (!(await takeCleanName(title.id, title, { title: name, normalizedTitle: asKey(name) }, { isShared }))) return
    holders.set(titleKey(saved), left)
    holders.set(titleKey(name), (holders.get(titleKey(name)) ?? 0) + 1)
    diag.info("capture", "Site words taken off a saved name", { source: sourceId, title: name })
    return name
}

// Titles saved before a page's name was read without the site's words, also on a device that still saves them so, get
// their real name back where their address shows it, without waiting for a visit.
export async function cleanSavedNames(): Promise<void> {
    let names: ReturnType<typeof namesInLibrary> | undefined
    for (const title of await db.manga.filter(canHaveSiteWords).toArray()) {
        await takeOffSiteWords(title, undefined, () => (names ??= namesInLibrary()))
    }
}

// The name an older release cut, when the library holds a title under it and none under the whole one but those their
// page named, which take the cut name as well. Titles of the same series on two sites are one entry by their name, so a
// second site takes the name the first one was given, unless another title there has it. After a sync a whole name another
// site has can be one its page gave on another device, which renames that title itself.
async function storedCutName(
    name: string,
    { mangaId, sourceMangaId }: { mangaId: string; sourceMangaId: string },
    synced = false
): Promise<string | undefined> {
    const cut = nameAsOnceCut(name, sourceMangaId)
    if (cut === undefined) return undefined
    const rows = await db.manga.toArray()
    const others = rows.filter(row => row.id !== mangaId)
    const namedElsewhere = (row: LibraryManga): boolean =>
        synced && !!row.sourceMangaId && nameAsOnceCut(row.title, row.sourceMangaId) !== undefined
    const keepsName = (row: LibraryManga): boolean => !isNameGivenHere(row) && !namedElsewhere(row)
    if (others.some(row => titleKey(row.title) === titleKey(name) && keepsName(row))) return undefined
    const found = others.find(row => titleKey(row.title) === titleKey(cut))?.title
    const own = rows.find(row => row.id === mangaId)
    return found && own && takenNames(rows)(own, found) ? undefined : found
}

// A title under the cut name can arrive after its series was named in full: from a device on an older release, or from a
// second site whose page does not say. The titles named in full by their own page here then take the cut name, so the
// series is one entry whichever came first. A name from anywhere else is never touched.
export async function joinCutNames({ synced = false } = {}): Promise<void> {
    for (const title of await db.manga.filter(row => isNameGivenHere(row)).toArray()) {
        const ids = { mangaId: title.id, sourceMangaId: title.sourceMangaId ?? "" }
        const cut = await storedCutName(title.title, ids, synced)
        if (cut === undefined) continue
        await db.transaction("rw", db.manga, async () => {
            if ((await db.manga.get(title.id))?.title !== title.title) return
            await takeSeriesName(title.id, { title: cut, normalizedTitle: asKey(cut) })
        })
    }
}

// Titles whose page was read this session and named nothing better than the title they still carry.
const pageNameSettled = new Set<string>()

// Names a title still called after its address from the series name the reader's own page shows. The user's
// tab is already past any challenge the series page fetch runs into, so it is the one place the name can
// always be read. Only a placeholder is replaced, checked again in the write, so a real name is never
// overwritten, but a name saved with a site's words around it gets them taken off, once per title where only the page
// tells them from the name. "renamed" and "kept" end the attempts; "unread" means the page had no name to give yet.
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
    if (!stored) return { outcome: "kept" }
    const isPlaceholder = isPlaceholderName(stored, input.sourceMangaId)
    const settledKey = `${input.mangaId}\n${stored.displayTitle ?? stored.title}`
    if (!isPlaceholder) {
        const canClean = canHaveSiteWords(stored)
        const cleaned = canClean ? await takeOffSiteWords(stored) : undefined
        if (cleaned) return { outcome: "renamed", title: cleaned }
        if (isNameGivenHere(stored) && nameAsOnceCut(stored.title, input.sourceMangaId) !== undefined) {
            await joinCutNames()
        }
        if (!canClean || stored.pageName !== undefined) return { outcome: "kept" }
    }
    if (pageNameSettled.has(settledKey)) return { outcome: "kept" }
    const signals = await readPageName(input.tabId, pageUrl)
    if (!signals) return { outcome: "unread" }
    if (!isPlaceholder) {
        const cleaned = await takeOffSiteWords(stored, { host: pageUrl.hostname, signals })
        if (cleaned) return { outcome: "renamed", title: cleaned }
        pageNameSettled.add(settledKey)
        return { outcome: "kept" }
    }
    const { mangaUrl } = stored
    const shown = titleNameFromPage(signals, { slug: input.sourceMangaId, host: pageUrl.hostname, mangaUrl })
    if (!shown) return { outcome: "unread" }
    const found = nameOfPiece((await storedCutName(shown, input)) ?? shown, mangaUrl)
    const name = await db.transaction("rw", db.manga, async () => {
        const row = await db.manga.get(input.mangaId)
        if (!row || !isPlaceholderName(row, input.sourceMangaId) || asKey(row.title) === asKey(found)) return undefined
        const name = await nameBesideOthers(row, input.sourceMangaId, found)
        const isGivenHere = name !== found || nameAsOnceCut(name, input.sourceMangaId) !== undefined
        await trackTitles([input.mangaId], () =>
            db.manga.update(input.mangaId, {
                title: name,
                normalizedTitle: asKey(name),
                ...(isGivenHere ? { pageName: name } : {})
            })
        )
        return name === row.title ? undefined : name
    })
    if (name === undefined) {
        pageNameSettled.add(settledKey)
        return { outcome: "kept" }
    }
    diag.info("capture", "Title named from its page", { source: stored.sourceId, title: name })
    await joinCutNames()
    return { outcome: "renamed", title: name }
}

// The words that make a number in a page's title its chapter: "Mob Psycho 100" and "Kaiju No. 8" are series. A "#3" is
// one too, but not "The #1 Manga Reader".
const NAMES_CHAPTER =
    /(?:\b(?:chapter|chap|ch|episode|ep|issue)\b\.?\s*|[\u7b2c\uc81c]\s*)\d|\d\s*[\u8bdd\u8a71\u7ae0\u56de\u96c6\ud654]/iu
const HAS_NUMBER_SIGN = /#\s*\d[\d.]*(?!\s*[\p{L}\d.])/iu
const chapterNamedIn = (text = ""): number | undefined => {
    const named = NAMES_CHAPTER.exec(text) ?? HAS_NUMBER_SIGN.exec(text)
    return named ? parseChapterLabel(text.slice(named.index)).number : undefined
}

// Where an address holds only the chapter's id, the site's list says which chapter it is. A title that is on another
// site by now never reads that list, so the page open in this tab says it. Tells whether nothing is left to look for.
async function numberChapterFromTab(
    source: SourceAdapter,
    page: { tabId: number; url: URL; mangaId: string; mangaInfo: SeriesAddress | undefined }
): Promise<boolean> {
    if (!isTextNumberedSource(source.manifest.id)) return true
    const url = chapterUrlWithoutPage(page.url.href)
    const rows = await db.chapters.where("mangaId").equals(page.mangaId).toArray()
    const visited = rows.find(row => row.url === url)
    if (!visited) return false
    const isRead = (await db.progress.get(visited.id))?.completed
    if (isNumberedChapter(visited.sortKey) || !isRead) return true
    const signals = await readPageName(page.tabId, page.url)
    if (!signals || chapterUrlWithoutPage(signals.url) !== url) return false
    const number = chapterNamedIn(signals.docTitle) ?? chapterNamedIn(signals.heading)
    if (number === undefined) return false
    // A reader that turned to this chapter by itself can still show the title of the one before it.
    const known = rows.filter(row => row.sortKey === number).map(row => row.id)
    const isReadBefore = (await db.progress.bulkGet(known)).some(progress => progress?.completed)
    const isLoadedHere = signals.loadedUrl !== undefined && chapterUrlWithoutPage(signals.loadedUrl) === url
    if (isReadBefore && !isLoadedHere) return false
    await trackExternalChapter({
        ...visitTo(source, url),
        createIfMissing: false,
        number,
        ...(page.mangaInfo ? { mangaInfo: page.mangaInfo } : {}),
        matchers: seriesMatchers(source)
    })
    return true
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
        const manga = await titleAt(source, rawUrl, info)
        if (!manga) continue
        const hasMoved = info && hasLeft(manga, placeAt(source.manifest.id, info.sourceMangaId))
        if (hasMoved || isOnAnotherSite(manga, visitTo(source, rawUrl))) {
            if (await numberChapterFromTab(source, { tabId, url, mangaId: manga.id, mangaInfo: info })) return
            continue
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
