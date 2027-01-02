import type { ChapterRecord, MangaRecord, SourceLinkRecord } from "@amr/contracts"
import { SourceError, latestNumberedChapter, withoutStrayNumbers } from "@amr/source-sdk"
import { sourceRegistry } from "@amr/sources"
import { normalizeTitle } from "@amr/normalize"
import { removeEverywhere } from "../account-sync"
import { SITE_BASE } from "../../core/config"
import { findWeebCover } from "../discover"
import { sanitizePageText, sanitizeTextList } from "../../core/page-text"
import { askSite, backfillMangaGenres, scheduleChapterListRefresh, siteLimit } from "../updates"
import { db, isHttpUrl, type LibraryManga } from "../../core/db/database"
import {
    addImportedManga,
    applyCleanupGroup,
    clearLibrary,
    mergeMangaRecords,
    removeManga,
    switchMangaSource,
    setMangaNote
} from "../../core/repositories/library"
import {
    linkMangaToUrl,
    putChapters,
    relinkMangaWithChapter,
    saveLinkedChapters,
    saveResolvedChapter,
    startListReading,
    titleAtAddress
} from "../../core/repositories/chapters"
import { humanizeSlug, isVisitRow, seriesMatchers } from "../../core/chapter-urls"
import { createBackup } from "../../core/repositories/backups"
import { forgetSyncShadows } from "../../core/repositories/shadows"
import { hasLeft, isPageItLeft } from "../../core/repositories/former-ids"
import { noteRemovedPlaces } from "../../core/repositories/removed-places"
import { clearHistory } from "../../core/repositories/history"
import { cacheCover, readCoverLookups, readCoverRechecks } from "../../core/repositories/covers"
import { getActivityCalendar, getLocalStats } from "../stats"
import {
    chaptersForLanguage,
    chaptersOfOwnSite,
    fetchChapterHtmlViaTab,
    findSource,
    isProfileSource,
    lacksSiteAccess,
    listChaptersBySource,
    listChaptersForSource,
    listChaptersFromSourceHtml,
    listPageOf,
    resolveChapterUrl,
    resolveCoverFor,
    resolveMangaUrl,
    tabOriginsForSource,
    isReadSource
} from "../sources"
import { getSettings } from "../../settings"
import { isBotBlocked, noteTitlesRemoved } from "../on-page"
import { ensureOwnSourceVersions, matchReadChapterByUrl } from "../titles"
import { libraryOverview, listTitles, titlesByIds, withDisplayValues } from "./library-views"
import { addBySeriesPage, addUnread } from "./add-series"
import { fetchCoverBlob } from "./covers"
import { dueCoverPassAt } from "../../core/cover-pass"
import { isPublicCoverUrl } from "../../core/cover-url"
import { proxiedCoverUrl } from "./cover-crossorigin"
import { isAdultCoverFor, resolveMetadata } from "../metadata"
import { diag } from "../../core/log"
import { matchReadChapterId, misreadFrom } from "../../core/chapter-number"
import { removeFromAniList } from "../anilist"
import { contentScriptPage, fromContentScript, type HandlerMap } from "../../background/handler-types"
import { reopenLibrary } from "../../background/reopen-library"
import type { RuntimeRequest } from "../../runtime"
import {
    canReadCoverHost,
    coverAddresses,
    downloadCover,
    isOnTitleSite,
    isRoutedCover,
    isSiteMirror,
    suspectCoverIds,
    writeCoverIfUnchanged,
    type CoverWrite
} from "./cover-fill"
import {
    COVER_SETTLED_TIMES,
    lastSiteCover,
    pruneSiteCovers,
    refuseSiteCover,
    siteCoverOf,
    tookSiteCover,
    type CoverAsk
} from "./cover-lookup"
import { isKnownAdult, noteAdultSeries, startCoverRecheck } from "./cover-recheck"
import {
    holdersOfImage,
    includesAnotherWork,
    isCatalogCoverUrl,
    isPlaceholderCoverUrl,
    placeholderBlobIds,
    placeholderCoverIds
} from "./placeholder-covers"
import { isStillSample } from "../../core/sample-rows"
import { WORK_SOURCE_ID, isWorkId, workRowId, workRowUrl } from "../../core/work-identity"
import { isChapterLink } from "../../core/chapter-link"
import { userSourcesReady } from "../../background/user-sources-ready"
import {
    changeCategories,
    isOnAnotherSite,
    moveToManualSource,
    relinkTitle,
    readUpTo,
    setCategories,
    setChapterNumbers,
    setManualTracking,
    setNsfw,
    setOnHold,
    setRating,
    setReadingPrefs,
    setReadingStatus,
    type ReadingPrefs
} from "../../core/repositories/titles"

const COVER_BACKFILL_BATCH = 20

// IDs attempted this session so a cover that keeps failing to resolve/fetch
// doesn't loop forever. Cleared when a full backfill pass completes (remaining
// hits 0).
const coverBackfillAttempted = new Set<string>()

const isRemote = (url: string | undefined): url is string => url !== undefined && /^https?:\/\//.test(url)

// Titles leaving the library here leave the account too, or a full pull brings them back (see
// removeEverywhere). `replacedBy` names the title they were folded into, which must reach the account first.
async function removeFromLibraryAndAccount<T>(
    ids: () => Promise<readonly string[]>,
    replacedBy: string | undefined,
    remove: () => Promise<{ removed: readonly string[]; value: T }>,
    why?: "reader" | "clear"
): Promise<T> {
    const { removed, value } = await removeEverywhere(
        async () => {
            const leaving = await ids()
            const titles = (await db.manga.bulkGet([...leaving])).flatMap(row => row ?? [])
            await noteTitlesRemoved(titles).catch(() => undefined)
            if (replacedBy === undefined) await noteRemovedPlaces(titles)
            return leaving
        },
        replacedBy,
        remove,
        why
    )
    // The removal already happened and is parked. A shadow left behind is harmless: settling the removal
    // forgets it, and a title added or read again under the id is never compared with it. A title folded into
    // another keeps its own until then: the account may show it once more, and only that tells its old note from one
    // written elsewhere.
    if (replacedBy === undefined) {
        await forgetSyncShadows(removed).catch((error: unknown) =>
            diag.warn("account-sync", "could not forget the shadows of removed titles", { error: String(error) })
        )
    }
    return value
}

async function presentIds(ids: readonly string[]): Promise<string[]> {
    return (await db.manga.bulkGet([...ids])).flatMap(row => (row ? [row.id] : []))
}

// --- library:cleanup:scan / library:cleanup:apply -------------------------------
//
// Repairs library entries created by trackExternalChapter's fallback path (used
// when a chapter capture can't resolve via the proper source adapter): those
// records never set sourceMangaId, and get a throwaway deriveSlug(chapterUrl)
// title. This tool finds them, re-resolves the real manga via a MANGA-LEVEL
// lookup (adapter.parseMangaUrl - zero network - or, failing that, a chapter-page
// scrape), groups duplicates of the same underlying title together, and merges
// them into one properly-linked record.

type CleanupMatchedBy = "adapter" | "pathname" | "scrape"

type CleanupCandidateRecord = {
    mangaId: string
    title: string
    sourceUrl: string
    matchedChapterNumbers: number[]
    matchedBy: CleanupMatchedBy
}

type CleanupGroup = {
    canonicalId: string
    canonicalTitle: string
    canonicalCoverUrl?: string
    sourceId: string
    sourceMangaId: string
    mangaUrl: string
    representativeChapterUrl: string
    inLibrary: boolean
    // true when canonicalId === the sole candidate's own id: an already-correctly-
    // keyed record that's only missing sourceMangaId, not a real duplicate group.
    selfHeal: boolean
    records: CleanupCandidateRecord[]
    // Set when this group had more than GROUP_RECORDS_CAP members - the remainder
    // isn't dropped, it simply still fails the fallback predicate and gets picked
    // up on a later re-scan.
    overflowCount?: number
}

type CleanupUnresolved = { mangaId: string; title: string; sourceId: string; sourceUrl: string; reason: string }

type CleanupScanResult = { groups: CleanupGroup[]; unresolved: CleanupUnresolved[]; candidateCount: number }

type CleanupApplyResponse = {
    merged: number
    groups: number
    enriched: number
    skippedStale: number
    skippedUnverified: number
    failed: Array<{ canonicalId: string; reason: string }>
    backupId: number
}

// Identifies a fallback-created record: missing sourceMangaId (every real
// adapter-resolved record sets it via saveResolvedChapter), not a bundled seed
// entry, not something the user deliberately set to manual tracking, and whose
// source is currently registered (an unregistered source can't be re-resolved at
// all, so it doesn't qualify as a candidate FOR MERGING even though the scan's
// broader unresolved-listing predicate still surfaces it to the user).
export function isFallbackCreated(m: LibraryManga): boolean {
    if (m.sourceMangaId !== undefined) return false
    if (isStillSample(m)) return false
    if (m.manualTracking) return false
    return sourceRegistry.get(m.sourceId) !== undefined
}

function pathnameOf(url: string): string | null {
    try {
        return new URL(url).pathname
    } catch {
        return null
    }
}

async function matchedChapterNumbersFor(mangaId: string): Promise<number[]> {
    const chapters = await db.chapters.where("mangaId").equals(mangaId).sortBy("sortKey")
    return chapters.map(c => c.sortKey).filter(n => Number.isFinite(n))
}

const CLEANUP_GROUP_RECORDS_CAP = 200

// Resolves ONE candidate as a new group's representative, then greedily folds in
// every other same-source, not-yet-grouped sibling whose own stored chapter URL's
// pathname appears in the representative's freshly-resolved canonical chapter list
// (the "50-to-1" grouping optimization - avoids a network round trip per duplicate).
// Mutates `grouped` to mark every sibling absorbed this way. Returns undefined when
// this candidate itself can't be resolved at all (network/parse failure) - the
// caller reports it as unresolved rather than silently dropping it.
async function resolveGroupFor(
    m: LibraryManga,
    siblings: readonly LibraryManga[],
    grouped: Set<string>,
    sourceId: string
): Promise<CleanupGroup | undefined> {
    const adapter = sourceRegistry.get(sourceId)
    if (!adapter) return undefined
    let repUrl: URL
    try {
        repUrl = new URL(m.sourceUrl)
    } catch {
        return undefined
    }

    let sourceMangaId: string | undefined
    let mangaUrl: string | undefined
    let matchedBy: "adapter" | "scrape" = "adapter"
    let scrapeResolved: Awaited<ReturnType<typeof resolveChapterUrl>> | undefined

    const parsed = adapter.parseMangaUrl?.(repUrl) ?? null
    if (parsed) {
        sourceMangaId = parsed.sourceMangaId
        mangaUrl = parsed.mangaUrl
    } else {
        // No zero-network path available for this adapter - fall back to the full
        // page-scrape resolveChapterUrl uses. This is exactly the call that already
        // failed once at capture time for many of these records, so it may fail
        // again; that's fine, it just lands this candidate in `unresolved`.
        try {
            scrapeResolved = await resolveChapterUrl(m.sourceUrl)
            sourceMangaId = scrapeResolved.manga.sourceMangaId
            mangaUrl = scrapeResolved.manga.url
            matchedBy = "scrape"
        } catch {
            return undefined
        }
    }

    const canonicalId = `${sourceId}:manga:${sourceMangaId}`
    let canonicalChapters: ChapterRecord[] = []
    try {
        canonicalChapters = await listChaptersBySource(sourceId, sourceMangaId, mangaUrl)
    } catch {
        canonicalChapters = []
    }
    if (canonicalChapters.length === 0 && scrapeResolved) canonicalChapters = [scrapeResolved.chapter]

    let canonicalTitle: string
    let canonicalCoverUrl: string | undefined
    if (scrapeResolved) {
        // A successful scrape already carries the real title/cover - use them.
        canonicalTitle = scrapeResolved.manga.manga.title
        canonicalCoverUrl = scrapeResolved.manga.manga.coverUrl
    } else {
        // parseMangaUrl gives no title/cover (by design - it's network-free), so
        // derive a readable placeholder the same way trackExternalChapter's own
        // from-scratch manga creation does, and best-effort fetch a real cover.
        canonicalTitle = humanizeSlug(sourceMangaId) || sourceMangaId
        canonicalCoverUrl = await resolveCoverFor({ sourceId, sourceMangaId, mangaUrl }).catch(() => undefined)
    }

    const records: CleanupCandidateRecord[] = [
        {
            mangaId: m.id,
            title: m.title,
            sourceUrl: m.sourceUrl,
            matchedChapterNumbers: await matchedChapterNumbersFor(m.id),
            matchedBy
        }
    ]

    for (const o of siblings) {
        if (grouped.has(o.id)) continue
        const oPathname = pathnameOf(o.sourceUrl)
        // Reject trivial/empty pathnames so e.g. two candidates that both stored "/"
        // never spuriously match each other.
        if (!oPathname || oPathname.length <= 2) continue
        const hit = canonicalChapters.some(c => pathnameOf(c.url) === oPathname)
        if (!hit) continue
        grouped.add(o.id)
        records.push({
            mangaId: o.id,
            title: o.title,
            sourceUrl: o.sourceUrl,
            matchedChapterNumbers: await matchedChapterNumbersFor(o.id),
            matchedBy: "pathname"
        })
    }

    const overflowCount = Math.max(0, records.length - CLEANUP_GROUP_RECORDS_CAP)
    const cappedRecords = records.slice(0, CLEANUP_GROUP_RECORDS_CAP)
    const inLibrary = (await db.manga.get(canonicalId)) !== undefined

    return {
        canonicalId,
        canonicalTitle,
        ...(canonicalCoverUrl ? { canonicalCoverUrl } : {}),
        sourceId,
        sourceMangaId,
        mangaUrl,
        representativeChapterUrl: m.sourceUrl,
        inLibrary,
        selfHeal: records.length === 1 && records[0]!.mangaId === canonicalId,
        records: cappedRecords,
        ...(overflowCount > 0 ? { overflowCount } : {})
    }
}

type CoverBackfillResult = { updated: number; remaining: number; total: number }

let fullCoverBackfill: Promise<CoverBackfillResult> | undefined

async function runCoverBackfill(ask: CoverAsk, mangaId?: string): Promise<CoverBackfillResult> {
    const targeted = mangaId !== undefined
    let targets: LibraryManga[]
    let images: Array<{ title: LibraryManga; blob: Blob }> = []
    let placeholders = new Set<string>()
    let suspects = new Set<string>()
    let addresses: ReturnType<typeof coverAddresses> | undefined
    const cachedAt = new Map<string, number>()
    const savedFrom = new Map<string, string>()
    // The saved image came from another address than the cover the title has now (a sync pull changed it).
    const isImageOutdated = (m: LibraryManga) =>
        isRemote(m.coverUrl) && savedFrom.has(m.id) && savedFrom.get(m.id) !== m.coverUrl
    if (targeted) {
        const target = await db.manga.get(mangaId)
        const cover = await db.covers.get(mangaId)
        targets = target ? [target] : []
        if (cover) cachedAt.set(mangaId, cover.cachedAt)
        addresses = coverAddresses(await db.manga.toArray())
    } else {
        // A lab sample keeps its bundled cover; one whose sample cover was cleared gets a real one like any title.
        const library = await db.manga.toArray()
        await pruneSiteCovers(library)
        const all = library.filter(m => !isStillSample(m))
        addresses = coverAddresses(all)
        const covers = await db.covers.bulkGet(all.map(m => m.id))
        const cachedBlobs = all.flatMap((m, i) => {
            const cover = covers[i]
            if (!cover) return []
            cachedAt.set(m.id, cover.cachedAt)
            if (cover.fetchedFrom !== undefined) savedFrom.set(m.id, cover.fetchedFrom)
            if (cover.blob) images.push({ title: m, blob: cover.blob })
            return cover.blob ? [{ ...m, blob: cover.blob }] : []
        })
        images = images.filter(({ title }) => !isImageOutdated(title) && !isCatalogCoverUrl(title.coverUrl))
        const sharedAddress = placeholderCoverIds(all)
        // An image saved from another address says nothing about the cover the title has now.
        const sharedImage = await placeholderBlobIds(cachedBlobs.filter(row => !isImageOutdated(row)))
        placeholders = new Set([...sharedAddress, ...sharedImage])
        suspects = await suspectCoverIds(all)
        // Candidates: titles with no cover, titles whose cover is a placeholder, plus titles whose
        // cover is still a remote URL (which can fail to render from the extension origin, and may
        // not have a cached blob yet). Already-attempted (this session) ids are excluded so a failed
        // fetch doesn't loop forever.
        const candidates = all.filter(
            m => !coverBackfillAttempted.has(m.id) && (placeholders.has(m.id) || !m.coverUrl || isRemote(m.coverUrl))
        )
        // A remote coverUrl that already has a cached blob doesn't need to be re-fetched, unless the blob is
        // another address's image.
        const cachedIds = new Set(cachedBlobs.filter(row => !isImageOutdated(row)).map(row => row.id))
        targets = candidates.filter(
            m => placeholders.has(m.id) || suspects.has(m.id) || !(m.coverUrl && cachedIds.has(m.id))
        )
        // The longest unasked first, or a site that answers only a few at a time never gets to the last ones.
        const lookups = await readCoverLookups()
        const askedAt = new Map(targets.map(m => [m.id, lastSiteCover(lookups, m)?.at ?? 0]))
        targets.sort((a, b) => askedAt.get(a.id)! - askedAt.get(b.id)!)
    }

    // Titles on different sources have no reason to block each other - each
    // source operation gets its own fresh rate-limited client, so cross-title
    // throttling isn't the bottleneck. Group by source and run up to 4 groups
    // concurrently, while keeping each group's own titles strictly serial (the
    // only per-source politeness mechanism that currently exists).
    const batch = targets.slice(0, COVER_BACKFILL_BATCH)
    const rechecks = await readCoverRechecks()
    const groups = Map.groupBy(batch, m => m.sourceId)
    const queue = [...groups.values()]
    let updated = 0
    await Promise.all(
        Array.from({ length: Math.min(4, queue.length) }, async () => {
            for (let group = queue.shift(); group; group = queue.shift()) {
                for (const m of group) {
                    if (!targeted) coverBackfillAttempted.add(m.id)
                    try {
                        const isPlaceholder = placeholders.has(m.id)
                        const replaces = isPlaceholder || suspects.has(m.id)
                        const { coverUrl, sourceId, nsfw } = m
                        const seen = { coverUrl, sourceId, nsfw, cachedAt: cachedAt.get(m.id) }
                        const storedRemoteCover = !replaces && isRemote(m.coverUrl) ? m.coverUrl : undefined
                        const canReadStored = !storedRemoteCover || (await canReadCoverHost(storedRemoteCover))

                        // The address was already decided, here or on another device: only its image is missing. It
                        // is left alone also when the image cannot be downloaded, or two devices that can read
                        // different hosts would trade covers forever. Where this one has no access the pages show
                        // the cover by its address, so an older image must not stand in front of it.
                        if (!targeted && storedRemoteCover && isImageOutdated(m)) {
                            const image = await downloadCover(storedRemoteCover)
                            if (image) {
                                const write = { image: { blob: image, fetchedFrom: storedRemoteCover } }
                                if (await writeCoverIfUnchanged(m.id, seen, write)) updated += 1
                            }
                            if (canReadStored) continue
                            if (!(await writeCoverIfUnchanged(m.id, seen, { image: null }))) continue
                            updated += 1
                            seen.cachedAt = undefined
                        }

                        // Try cover sources in order of trust: the stored remote URL, then a
                        // fresh scrape from the source adapter, then the metadata catalog
                        // (AniList -> Jikan, by title), then weeb.ltd's own cover lookup (which
                        // also asks MangaUpdates, server side). Stop at the first whose blob actually
                        // fetches. The metadata fallback is what recovers covers for dead or
                        // moved sources that can no longer be scraped - the previous version
                        // only ever tried the source, so those stayed blank forever.
                        let firstResolved: string | undefined
                        let chosen: string | undefined
                        let blob: Blob | undefined
                        let via = ""
                        const tried = new Set<string>()
                        let gone = false
                        const tryUrl = async (url: string | undefined, from: "stored" | "source" | "catalog") => {
                            if (!url || chosen || tried.has(url)) return
                            tried.add(url)
                            if (!isPublicCoverUrl(url) || isPlaceholderCoverUrl(url)) return
                            if (replaces && url === m.coverUrl) return
                            const isNew = url !== m.coverUrl && !isCatalogCoverUrl(url)
                            if (isNew && (await addresses)!.isShared(m, url)) return
                            const b = await downloadCover(url)
                            if (from === "stored" && b === null) gone = true
                            if (b && isNew) {
                                // A logo whose address changes on every page is told by its image.
                                const holders = (await holdersOfImage(b, images)).map(image => image.title)
                                const others = holders.filter(title => title.id !== m.id)
                                if (
                                    includesAnotherWork(m, others) ||
                                    (isPlaceholder && others.length < holders.length)
                                ) {
                                    await refuseSiteCover(m, url)
                                    return
                                }
                            }
                            if (!gone || from !== "stored") firstResolved ??= url
                            // The site's own cover on a host without access is shown by its address.
                            const isShown = from === "source" && !suspects.has(m.id) && !(await canReadCoverHost(url))
                            if (!b && !isShown) return
                            chosen = url
                            blob = b ?? undefined
                            via = from
                        }

                        // A lookup that failed says nothing about whether the title has a cover.
                        let unanswered = false
                        let isAdult = false
                        await tryUrl(storedRemoteCover, "stored")
                        if (!chosen) {
                            // Catalog covers come from one place, and it being down is not news about this one.
                            if (storedRemoteCover && isCatalogCoverUrl(storedRemoteCover) && !gone) continue
                            const answer = await siteCoverOf(m, { ask, gone: gone ? storedRemoteCover : undefined })
                            // A catalog's cover would stay for good.
                            if (answer?.waitsUntil !== undefined) {
                                await dueCoverPassAt(answer.waitsUntil)
                                continue
                            }
                            if (!answer || answer.noPage) unanswered = true
                            const named = answer?.refused ? undefined : answer?.url
                            // This address was given to the title before and is not what it has now: another device,
                            // which the site may name another one, changed it since. Left alone, or the two would
                            // trade covers forever.
                            const isTraded = named !== undefined && named === answer?.took && !canReadStored
                            if (ask === "cooldown" && isTraded) continue
                            // Without access here the stored address may well still load. One that looks like the
                            // same picture takes its place once the site has kept naming it, or the reader asks.
                            const isSettled = ask !== "cooldown" || (answer?.times ?? 1) >= COVER_SETTLED_TIMES
                            const isKept =
                                named !== undefined &&
                                storedRemoteCover !== undefined &&
                                !canReadStored &&
                                !isSettled &&
                                isPublicCoverUrl(named) &&
                                isSiteMirror(m, storedRemoteCover, named)
                            if (!isKept) await tryUrl(named, "source")
                            // A cover the title has is given up for a catalog's only when nothing speaks for it: its
                            // host says it is gone and the site names none, or its host is one this device cannot
                            // read and not the site's own (a list imported from elsewhere). A routed cover may only
                            // be out of reach, so that takes the reader asking and the site no longer naming it.
                            if (!chosen && storedRemoteCover) {
                                const mayOnlyBeDown =
                                    isRoutedCover(storedRemoteCover) &&
                                    (ask === "cooldown" || named === storedRemoteCover)
                                const given = canReadStored
                                    ? gone && !mayOnlyBeDown && answer !== undefined
                                    : !isOnTitleSite(m, storedRemoteCover)
                                if (!given) continue
                            }
                        }
                        if (!chosen) {
                            isAdult = ask === "cooldown" && isKnownAdult(m, rechecks[m.id]?.adult)
                            const meta = isAdult
                                ? null
                                : await resolveMetadata(m, () => (unanswered = true)).catch(() => {
                                      unanswered = true
                                      return null
                                  })
                            // weeb.ltd leaves out what its catalogs call adult, but one of them may not call this
                            // series so.
                            if (isAdultCoverFor(m, meta)) {
                                isAdult = true
                                await noteAdultSeries(m)
                            }
                            if (isAdult) unanswered = true
                            else await tryUrl(meta?.coverUrl, "catalog")
                        }
                        if (!chosen && !isAdult) {
                            const askWeeb = async (...args: Parameters<typeof fetch>) => {
                                const answer = await fetch(...args).catch((error: unknown) => {
                                    unanswered = true
                                    throw error
                                })
                                if (!answer.ok) unanswered = true
                                return answer
                            }
                            const found = await findWeebCover(
                                { siteBase: SITE_BASE, fetch: askWeeb },
                                { title: m.title, ...(m.anilistId ? { anilistId: m.anilistId } : {}) }
                            )
                            await tryUrl(found, "catalog")
                        }

                        // Fall back to the first URL that at least resolved, so a hotlink can
                        // still render even when no blob was cacheable (e.g. a CDN that serves
                        // <img> but refuses a service-worker fetch).
                        const url = chosen ?? firstResolved
                        if (!url) {
                            diag.warn("cover-backfill", `no cover found for ${m.sourceId}`, { mangaId: m.id })
                            // A cover several titles share can still be the real one of a series tracked twice, so
                            // it goes only when every lookup answered and none had a better one.
                            const drop = isPlaceholder && (isPlaceholderCoverUrl(m.coverUrl) || !unanswered)
                            if (drop && (await writeCoverIfUnchanged(m.id, seen, "drop"))) {
                                updated += 1
                                images = images.filter(({ title }) => title !== m)
                                delete m.coverUrl
                            }
                            continue
                        }
                        if (replaces && !isPlaceholder && !blob) continue
                        const write: Exclude<CoverWrite, "drop"> = {}
                        if (m.coverUrl !== url) write.coverUrl = url
                        if (blob) write.image = { blob, fetchedFrom: url }
                        else if (isPlaceholder) write.image = null
                        if (write.coverUrl === undefined && write.image === undefined) continue
                        if (!(await writeCoverIfUnchanged(m.id, seen, write))) {
                            diag.info("cover-backfill", `cover changed during lookup for ${m.sourceId}`, {
                                mangaId: m.id
                            })
                            continue
                        }
                        if (via === "source") await tookSiteCover(m, url)
                        m.coverUrl = url
                        images = images.filter(({ title }) => title !== m)
                        if (blob && !isCatalogCoverUrl(url)) images.push({ title: m, blob })
                        if (write.coverUrl !== undefined || blob) {
                            updated += 1
                            diag.info("cover-backfill", `cover via ${via || "hotlink"} for ${m.sourceId}`, {
                                mangaId: m.id
                            })
                        }
                    } catch (error) {
                        const message = error instanceof Error ? error.message : "cover backfill failed"
                        diag.warn("cover-backfill", `failed for ${m.sourceId}`, { mangaId: m.id, message })
                    }
                }
            }
        })
    )
    const remaining = Math.max(0, targets.length - COVER_BACKFILL_BATCH)
    // A targeted call naturally has remaining: 0 after processing its one
    // target - don't let that trigger the full-pass "clear the attempted set"
    // logic below, or the same title could be retried forever within a session
    // via repeated targeted calls (exactly what that tracking exists to prevent).
    if (!targeted && remaining === 0) coverBackfillAttempted.clear()
    return { updated, remaining, total: targets.length }
}

// Only one apply run at a time - mirrors features/updates/handlers.ts's updateCheckRunning /
// genreBackfillRunning module-scope guard pattern. This mutates and deletes real
// library rows, so two overlapping applies racing on the same groups is worth
// blocking outright rather than trying to make them safely interleave.
let cleanupApplyRunning = false

const PANEL_VIEW_FIELDS = [
    "pageFit",
    "noGapContinuous",
    "continuousScroll",
    "readerTheme",
    "pageWidthPct",
    "readingDirection"
] as const satisfies ReadonlyArray<keyof LibraryManga>

// A title belongs to the page's site when the site is its source, or its own address is on that site.
function titleIsOnSenderSite(manga: LibraryManga, ctx: Parameters<typeof contentScriptPage>[0]): boolean {
    const page = contentScriptPage(ctx)
    if (!page) return false
    if (findSource(page)?.manifest.id === manga.sourceId) return true
    for (const address of [manga.sourceUrl, manga.mangaUrl]) {
        if (!address) continue
        try {
            if (new URL(address).origin === page.origin) return true
        } catch {
            // an unparseable stored address vouches for nothing
        }
    }
    return false
}

const QUICK_ADD_READ_CHAPTER = "quick-add:read"

// The title a change is for. The page that asks shows the change as made, so one that is gone is an error.
async function storedTitle(mangaId: string): Promise<LibraryManga> {
    const manga = await db.manga.get(mangaId)
    if (!manga) throw new SourceError("not-found", "That title is not in your library")
    return manga
}

type LibrarySwitchRequest = Extract<RuntimeRequest, { type: "library:switch" }>

// Moves a title to another source: fetches the new mirror's chapters and swaps them in, keeping the read
// position where the numbering allows. Other features change a title's source through this. A switch nobody
// chose gives `onlyIf`, asked of the title as it is when the switch is written: a title it refuses stays where it
// is and this throws. So does one whose new series another title is already on: that would put one series in the
// library twice, and only the user can say the two are one title. `found` for a source the user did not pick.
export async function switchSource(
    request: LibrarySwitchRequest,
    { onlyIf, found }: { onlyIf?: (manga: LibraryManga) => boolean; found?: true } = {}
): Promise<{ sourceId: string; latest: number | null }> {
    const existing = await storedTitle(request.mangaId)
    // Bounded tighter than the default (~15s timeout x 2 retries, ~46s worst
    // case) because the reconcile "Search all" sweep can try up to 3 candidates
    // sequentially per title with no outer race - one hanging candidate at the
    // default budget would blow the whole sweep's time estimate by itself.
    // Worst case here: ~10s + one retry with ~300-600ms backoff.
    let chapters: ChapterRecord[]
    try {
        chapters = await listChaptersForSource(existing, request.sourceId, request.sourceMangaId, request.mangaUrl, {
            timeoutMs: 10_000,
            maxRetries: 1
        })
    } catch (cause) {
        // Only the manual per-mirror Switch button opts into the tab-render
        // fallback (allowTabFallback) - the auto-link sweep never opens a tab, it
        // just fails this candidate and moves to the next ranked one. And only a
        // bot-block-shaped rejection (e.g. kagane's Cloudflare-gated series page)
        // is worth the ~25s tab cost; any other failure (timeout, invalid-response,
        // etc.) rethrows exactly as before.
        if (!request.allowTabFallback || !isBotBlocked(cause)) throw cause
        const page = listPageOf(sourceRegistry.get(request.sourceId), request.sourceMangaId, request.mangaUrl)
        const html = await fetchChapterHtmlViaTab(page, tabOriginsForSource(request.sourceId))
        chapters = await listChaptersFromSourceHtml(
            existing,
            request.sourceId,
            request.sourceMangaId,
            request.mangaUrl,
            html
        )
    }
    const switchAdapter = sourceRegistry.get(request.sourceId)
    const hasPages = switchAdapter?.manifest.capabilities.includes("pages") ?? true
    if (chapters.length === 0 && hasPages) throw new SourceError("invalid-response", "No chapters on that mirror")
    // Prefer the highest NUMBERED chapter so an unnumbered chapter (sortKey ===
    // UNNUMBERED_SORT_KEY / Infinity) can't win the pick and leave latestChapterId/
    // sourceUrl pointing at it while the finite-guarded latestChapterNumber stays
    // unset. Fall back to the raw reduce only when nothing is numbered.
    const latest =
        latestNumberedChapter(chapters, existing.lastReadChapterNumber) ??
        chapters.reduce(
            (current, chapter) => (chapter.sortKey > (current?.sortKey ?? -1) ? chapter : current),
            chapters[0]
        )
    // MangaHub numbers chapters by its own internal sequential URL slug
    // (chapter-N), which can diverge from the numbering other sources use for
    // the same manga. This handler never touches the existing
    // lastReadChapterNumber, so after switching TO mangahub from a different
    // source it sits next to mangahub's latestChapterNumber with nothing
    // indicating the two may not be directly comparable. Flag it so a future
    // UI can warn instead of silently comparing chapter counts that don't mean
    // what they look like they mean.
    const numberingMayMismatch =
        request.sourceId === "mangahub" &&
        existing.sourceId !== "mangahub" &&
        existing.lastReadChapterNumber !== undefined
    // The old lastReadChapterId points at a chapter of the site the title leaves. Re-point
    // it at the equivalent chapter in the new mirror by the source-independent read number,
    // so a caught-up title stays caught up instead of resetting to unread. Skipped when the
    // numbering may not be comparable across the two mirrors (mangahub).
    const remappedReadChapterId = numberingMayMismatch
        ? undefined
        : matchReadChapterId(chapters, existing.lastReadChapterNumber)
    // When the read number was never known (a numberless import that preserved only
    // the last-read chapter URL), recover position by matching that URL against the
    // new mirror's chapters - the trailing chapter id (uuid/ulid/numeric) is stable
    // across a same-source re-fetch. Recovers both the id and, when the matched
    // chapter is numbered, the read number itself.
    const recoveredReadChapter =
        !remappedReadChapterId && existing.lastReadChapterNumber === undefined && existing.lastReadChapterId
            ? matchReadChapterByUrl(chapters, (await db.chapters.get(existing.lastReadChapterId))?.url)
            : undefined
    // When we couldn't remap OR recover the old lastReadChapterId onto the new mirror (e.g.
    // the new mirror's lowest chapter is above the read position, or a mangahub switch skips
    // the remap), clear it so it never points at a chapter of the former site -
    // lastReadChapterNumber (the source-independent read position) is deliberately left
    // untouched.
    const clearDanglingReadId =
        existing.lastReadChapterId !== undefined && !remappedReadChapterId && !recoveredReadChapter
    // Old mirror's chapters are stale by definition after switching source -
    // switchMangaSource drops them (any row whose sourceId isn't the new one). Only
    // those that were read and that the new mirror lacks stay, for their numbers in
    // Activity; prev/next and the chapter lists leave them out (see chaptersOfOwnSite).
    const switched = await switchMangaSource({
        mangaId: request.mangaId,
        sourceId: request.sourceId,
        ...(onlyIf ? { onlyIf } : {}),
        ...(found ? { found } : {}),
        chapters,
        mangaPatch: {
            sourceId: request.sourceId,
            sourceMangaId: request.sourceMangaId,
            mangaUrl: request.mangaUrl,
            ...(remappedReadChapterId ? { lastReadChapterId: remappedReadChapterId } : {}),
            ...(recoveredReadChapter
                ? {
                      lastReadChapterId: recoveredReadChapter.id,
                      ...(Number.isFinite(recoveredReadChapter.sortKey) ? readUpTo(recoveredReadChapter) : {})
                  }
                : {}),
            ...(clearDanglingReadId ? { lastReadChapterId: undefined } : {}),
            ...(latest
                ? {
                      sourceUrl: latest.url,
                      latestChapterId: latest.id,
                      ...(Number.isFinite(latest.sortKey) ? { latestChapterNumber: latest.sortKey } : {})
                  }
                : {}),
            updatedAt: Date.now()
        } as Partial<LibraryManga>,
        numberingUnreliable: numberingMayMismatch,
        sourceLink: {
            mangaId: request.mangaId,
            sourceId: request.sourceId,
            sourceMangaId: request.sourceMangaId,
            url: request.mangaUrl,
            title: existing.title,
            addedAt: existing.addedAt,
            updatedAt: Date.now()
        }
    })
    if (onlyIf && !switched) {
        throw new SourceError("invalid-input", "That title changed meanwhile, or its new source already has a title")
    }
    return { sourceId: request.sourceId, latest: latest?.sortKey ?? null }
}

// How long Resume waits for a list. The reader is looking at the button.
const RESUME_LIST_MS = 5_000
// A list that could not be read is not asked for again sooner, however often the button is pressed. Kept in
// storage.session: the worker stops long before.
const RESUME_RETRY_MS = 10 * 60_000
const RESUME_FAILED_KEY = "resumeListFailed"
const resumeLists = new Map<string, Promise<void>>()

async function failedLists(): Promise<Record<string, number>> {
    const stored = await browser.storage.session.get(RESUME_FAILED_KEY)
    const failed = Object.entries((stored[RESUME_FAILED_KEY] ?? {}) as Record<string, number>)
    return Object.fromEntries(failed.filter(([, at]) => Math.abs(Date.now() - at) < RESUME_RETRY_MS))
}

async function readListForResume(manga: LibraryManga, sourceMangaId: string): Promise<void> {
    const { id, sourceId } = manga
    const mangaUrl = manga.mangaUrl ?? manga.sourceUrl
    const site = { sourceId, mangaUrl }
    await userSourcesReady()
    if (!isReadSource(sourceId) || (await lacksSiteAccess(sourceId))) return
    if ((await failedLists())[id] !== undefined || (await siteLimit(site))) return
    const { language } = await getSettings()
    const languages = language ? [language] : undefined
    const reading = await startListReading(id)
    const chapters = await askSite(
        site,
        check =>
            listChaptersForSource(manga, sourceId, sourceMangaId, mangaUrl, { maxRetries: 0 }, languages, check).catch(
                error => {
                    diag.info("chapters", "Resume could not read the list", { mangaId: id, error: String(error) })
                    return []
                }
            ),
        true
    )
    if (chapters === "paused") return
    if (chapters.length > 0) await putChapters(chapters, { reading, foldVisits: isProfileSource(sourceId) })
    else await browser.storage.session.set({ [RESUME_FAILED_KEY]: { ...(await failedLists()), [id]: Date.now() } })
}

// A title that came through the account can have a read number and nothing that says where that chapter is: no list was
// read here yet, and the number came without an address. Its list is read first then, or Resume could only open the
// series page. The same when it was joined with another copy, and all that is stored are chapters below that number that
// were opened here or have that copy's address. A list that comes too late is still kept for the next time.
async function listForResume(manga: LibraryManga): Promise<void> {
    const { id, sourceMangaId, lastReadChapterNumber: read, lastReadChapterUrl } = manga
    if (read === undefined || isChapterLink(lastReadChapterUrl) || !sourceMangaId) return
    const stored = await db.chapters.where("mangaId").equals(id).toArray()
    const left = new Set(stored.filter(row => isPageItLeft(manga, row)))
    if (stored.length > 0 && left.size === 0) return
    if (stored.some(row => row.sortKey >= read || !(left.has(row) || isVisitRow(row.id)))) return
    let list = resumeLists.get(id)
    if (!list) {
        list = readListForResume(manga, sourceMangaId)
            .catch(error =>
                diag.warn("chapters", "Resume went on without a list", { mangaId: id, error: String(error) })
            )
            .finally(() => resumeLists.delete(id))
        resumeLists.set(id, list)
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<void>(resolve => (timer = setTimeout(resolve, RESUME_LIST_MS)))
    await Promise.race([list, late]).finally(() => clearTimeout(timer))
}

export const libraryHandlers: HandlerMap = {
    "library:list": async () => {
        const rows = await listTitles()
        // ARCH TRACK A: keep the best-version pool's own-source rows in step with the library.
        // Fire-and-forget so the list response is never blocked; the pool is a cache the ranker
        // reads later, and a first-call miss is a tolerated cold-start gap.
        void ensureOwnSourceVersions(rows).catch(() => {})
        return rows.map(withDisplayValues)
    },

    // The titles a change named, read again by id so an open page can patch just those rows.
    "library:rows": async request => (await titlesByIds(request.ids)).map(withDisplayValues),

    // The toolbar popup's overview, kept by the background between opens instead of built from the full list.
    "library:overview": () => libraryOverview(),

    // A page's check that the library database opens, not only that the worker is alive: a worker whose
    // database will not open still answers anything kept in extension storage.
    "health:ping": async request => {
        if (request.reopen) await reopenLibrary()
        await db.manga.limit(1).primaryKeys()
        return true
    },

    // The on-page panel reads a title only to restore its reading view, so a content script gets just those
    // fields, and only for a title of the site it runs on: never the notes, history or another site's row.
    "library:get": async (request, ctx) => {
        const manga = await db.manga.get(request.mangaId)
        if (!manga) return null
        if (!fromContentScript(ctx)) return withDisplayValues(manga)
        if (!titleIsOnSenderSite(manga, ctx)) return null
        const view: Partial<LibraryManga> = { id: manga.id }
        for (const key of PANEL_VIEW_FIELDS) {
            if (manga[key] !== undefined) (view as Record<string, unknown>)[key] = manga[key]
        }
        return view
    },

    // Quick-add a Discover suggestion straight into the library without a source, so the user
    // can log what they've already read / plan to read. This feeds the recommendation engine
    // (owned titles are excluded from future suggestions and their genres shape the profile).
    // "read" marks it completed, with no guessed chapter total; "planning" sets the planning override. Manual
    // (no scanning). Keyed by the AniList id, or by the weeb.ltd Work id for a catalog title
    // AniList does not have; addImportedManga dedups by either id.
    "library:quick-add": async request => {
        const now = Date.now()
        const { anilistId, workId } = request
        if (anilistId !== undefined && !(Number.isSafeInteger(anilistId) && anilistId > 0)) {
            throw new Error("This title's AniList id is not valid")
        }
        if (workId !== undefined && !isWorkId(workId)) throw new Error("This title's catalog id is not valid")
        const key =
            anilistId !== undefined
                ? {
                      id: `anilist:manga:${anilistId}`,
                      anilistId,
                      sourceId: "anilist.co",
                      sourceUrl: `https://anilist.co/manga/${anilistId}`
                  }
                : workId !== undefined
                  ? { id: workRowId(workId), sourceId: WORK_SOURCE_ID, sourceUrl: workRowUrl(workId) }
                  : undefined
        if (!key) throw new Error("This title has no catalog entry to save it under")
        const title = sanitizePageText(request.title, 300)
        if (!title) throw new Error("This title has no name to add it under")
        const altTitles = sanitizeTextList(request.altTitles, 8, 300, [title])
        const genres = sanitizeTextList(request.genres, 12, 40)
        const base: LibraryManga = {
            ...key,
            title,
            normalizedTitle: normalizeTitle(title),
            authors: [],
            status: request.mode === "read" ? "completed" : "unknown",
            addedAt: now,
            updatedAt: now,
            ...(workId !== undefined ? { workId } : {}),
            manualTracking: true,
            ...(isPublicCoverUrl(request.coverUrl) ? { coverUrl: request.coverUrl } : {}),
            ...(genres.length > 0 ? { genres } : {}),
            ...(altTitles.length > 0 ? { altTitles } : {}),
            ...(request.mediaType ? { mediaType: request.mediaType } : {}),
            ...(request.mode === "read"
                ? {
                      lastReadChapterNumber: 1,
                      lastReadAt: now,
                      // Marks it caught up with no chapter total. Chapter ids never sync, so no guessed
                      // number reaches the account.
                      latestChapterId: QUICK_ADD_READ_CHAPTER,
                      lastReadChapterId: QUICK_ADD_READ_CHAPTER
                  }
                : { readingStatus: "planning", readingStatusUpdatedAt: now })
        }
        const { imported } = await addImportedManga([base])
        return { added: imported > 0 }
    },

    // Add a series to the library in an UNREAD state from a search result's series-level
    // info. Works for every source (unlike page:capture, which needs a capturable CHAPTER
    // URL a search result doesn't carry). A series the library follows already, also under the id
    // of the site the title was on before, is a no-op that reports added:false rather than a duplicate.
    "library:add": async request => {
        const { sourceId, sourceMangaId, mangaUrl } = request
        const source = sourceRegistry.get(sourceId)
        const held = await titleAtAddress({
            sourceId,
            url: mangaUrl,
            mangaInfo: { sourceMangaId, mangaUrl },
            ...(source ? { matchers: seriesMatchers(source) } : {})
        })
        if (held) return { added: false, mangaId: held.id }

        // Best-effort: pull the series' chapter list so the unread count is right the moment
        // the title lands. A failure (offline / anti-scrape / CF-gated source) must NOT fail
        // the add - the record is still created and the background update check backfills
        // chapters + latestChapterNumber later.
        const chapters = await listChaptersBySource(sourceId, sourceMangaId, mangaUrl).catch(() => [])
        return { added: true, mangaId: await addUnread(request, chapters) }
    },

    "library:add-series": request => addBySeriesPage(new URL(request.url)),
    "library:remove": async request => {
        // Capture the AniList id before the record is gone, then mirror the removal to
        // AniList (no-op unless membership sync is on). Fire-and-forget so a slow/failed
        // AniList call never blocks or fails the local removal.
        const existing = await removeFromLibraryAndAccount(
            () => presentIds([request.mangaId]),
            undefined,
            async () => {
                const row = await db.manga.get(request.mangaId)
                await removeManga(request.mangaId)
                return { removed: row ? [row.id] : [], value: row }
            },
            "reader"
        )
        void removeFromAniList(existing?.anilistId, request.mangaId, existing?.mangaUrl, existing?.normalizedTitle)
        return null
    },

    "library:clear": async () => {
        // Safety-net snapshot before the fully destructive wipe - matches the
        // data:import / sync:pull pattern (see features/data-sync/data-sync-settings-handlers.ts) so a
        // library clear is undoable via data:backup:restore like any other
        // destructive path.
        await createBackup("pre-clear")
        await removeFromLibraryAndAccount(
            async () => db.manga.toCollection().primaryKeys(),
            undefined,
            async () => ({ removed: await clearLibrary(), value: null }),
            "clear"
        )
        return null
    },

    "library:clear-history": async () => {
        await clearHistory()
        return null
    },

    "library:rate": async request => {
        await storedTitle(request.mangaId)
        await setRating(request.mangaId, request.rating)
        return null
    },

    "library:manual": async request => {
        await storedTitle(request.mangaId)
        await setManualTracking(request.mangaId, request.manual)
        return null
    },

    "library:hold": async request => {
        await storedTitle(request.mangaId)
        await setOnHold(request.mangaId, request.onHold)
        return null
    },

    // Manual reading-status override for the non-derivable states (paused/dropped/
    // planning). null clears it, restoring the derived reading/completed/unread status.
    "library:status": async request => {
        await storedTitle(request.mangaId)
        await setReadingStatus(request.mangaId, request.status ?? undefined)
        return null
    },

    "library:dismiss": async request => {
        // Clear the hostname-style sourceId that flags this as a broken import
        // so it no longer appears in the reconcile panel.
        const target = await storedTitle(request.mangaId)
        if (target.sourceId.includes(".")) await moveToManualSource(request.mangaId)
        return null
    },

    "library:merge": async request => {
        // Merge deletes the loser titles' manga rows, source links and chapters with no undo,
        // and the duplicate grouping can union two DISTINCT series that share a title. Snapshot
        // first (like library:clear / cleanup:apply) so a wrong merge is recoverable from Data.
        await createBackup("pre-merge")
        const losers = request.loserIds.filter(id => id !== request.primaryId)
        return removeFromLibraryAndAccount(
            () => presentIds(losers),
            request.primaryId,
            async () => {
                const present = await presentIds(losers)
                const merged = await mergeMangaRecords(
                    request.primaryId,
                    request.loserIds,
                    present.length > 0 ? { placedAt: Date.now(), keepsAddress: request.keepsAddress } : {}
                )
                return { removed: present, value: merged }
            }
        )
    },

    // Read-only: no db.manga/db.chapters/etc writes, only reads plus network GETs for
    // resolution (adapter.parseMangaUrl is network-free; the scrape fallback and
    // listChaptersBySource are network reads that never persist anything here).
    "library:cleanup:scan": async () => {
        const allManga = await db.manga.toArray()
        // Broadest possible candidate set first (per the spec's grouping-optimization
        // note): missing sourceMangaId, not a seed, not manually tracked. This is
        // wider than isFallbackCreated (which also requires a currently-registered
        // source) so a candidate whose source is retired/unregistered still gets
        // listed under `unresolved` instead of silently vanishing from the scan.
        const broadCandidates = allManga.filter(
            m => m.sourceMangaId === undefined && !isStillSample(m) && !m.manualTracking
        )

        const unresolved: CleanupUnresolved[] = []
        const resolvable: LibraryManga[] = []
        for (const m of broadCandidates) {
            const adapter = sourceRegistry.get(m.sourceId)
            if (!adapter) {
                unresolved.push({
                    mangaId: m.id,
                    title: m.title,
                    sourceId: m.sourceId,
                    sourceUrl: m.sourceUrl,
                    reason: "Source is not currently registered"
                })
                continue
            }
            let url: URL
            try {
                url = new URL(m.sourceUrl)
            } catch {
                unresolved.push({
                    mangaId: m.id,
                    title: m.title,
                    sourceId: m.sourceId,
                    sourceUrl: m.sourceUrl,
                    reason: "Stored URL is invalid"
                })
                continue
            }
            if (adapter.match(url) !== "chapter") {
                unresolved.push({
                    mangaId: m.id,
                    title: m.title,
                    sourceId: m.sourceId,
                    sourceUrl: m.sourceUrl,
                    reason: "URL is no longer recognized as a chapter by this source"
                })
                continue
            }
            resolvable.push(m)
        }

        // Per-sourceId strictly serial, up to 4 different sources resolving
        // concurrently - same worker-pool shape as library:covers:backfill above.
        const groups: CleanupGroup[] = []
        const bySource = Map.groupBy(resolvable, m => m.sourceId)
        const queue = [...bySource.entries()]
        await Promise.all(
            Array.from({ length: Math.min(4, queue.length) }, async () => {
                for (let entry = queue.shift(); entry; entry = queue.shift()) {
                    const [sourceId, mangas] = entry
                    const grouped = new Set<string>()
                    for (const m of mangas) {
                        if (grouped.has(m.id)) continue
                        grouped.add(m.id)
                        const group = await resolveGroupFor(m, mangas, grouped, sourceId)
                        if (group) {
                            groups.push(group)
                        } else {
                            unresolved.push({
                                mangaId: m.id,
                                title: m.title,
                                sourceId,
                                sourceUrl: m.sourceUrl,
                                reason: "Could not resolve this manga (network or parsing failure)"
                            })
                        }
                    }
                }
            })
        )

        return { groups, unresolved, candidateCount: resolvable.length } satisfies CleanupScanResult
    },

    "library:cleanup:apply": async request => {
        if (cleanupApplyRunning) {
            throw new SourceError("invalid-input", "A cleanup apply is already running")
        }
        cleanupApplyRunning = true
        try {
            // Backup first, once per apply call (not per group) - required, not
            // best-effort: if this throws, nothing below runs.
            const backupId = await createBackup("pre-cleanup")

            let merged = 0
            let groupsApplied = 0
            let enriched = 0
            let skippedStale = 0
            let skippedUnverified = 0
            const failed: Array<{ canonicalId: string; reason: string }> = []

            for (const group of request.groups) {
                try {
                    // 0. Snapshot whether the canonical record exists before this group's
                    // (possibly slow) network resolution phase starts below - the request
                    // wire shape (see the library:cleanup:apply zod schema in runtime.ts)
                    // doesn't carry the scan-time CleanupGroup.inLibrary flag, so this is
                    // the earliest available signal for telling a concurrent library:remove
                    // during that phase apart from the normal "no canonical yet, this
                    // group creates it" case. Re-checked fresh inside the write transaction
                    // below, since a check done out here is still racy on its own.
                    const existedAtStart = (await db.manga.get(group.canonicalId)) !== undefined

                    // 1. Re-validate every loser still exists and still qualifies -
                    // someone may have fixed it manually, or a concurrent operation
                    // touched it, since the scan ran.
                    const validated: Array<{ mangaId: string; matchedBy: CleanupMatchedBy }> = []
                    for (const loser of group.losers) {
                        if (loser.mangaId === group.canonicalId) continue
                        const rec = await db.manga.get(loser.mangaId)
                        if (!rec || !isFallbackCreated(rec)) {
                            skippedStale += 1
                            continue
                        }
                        validated.push(loser)
                    }

                    // 2. Re-resolve the representative via the SAME adapter the record
                    // claims (sourceRegistry.get(group.sourceId), never a registry-wide
                    // match() lookup, which could silently pick a different adapter).
                    const adapter = sourceRegistry.get(group.sourceId)
                    if (!adapter) {
                        failed.push({ canonicalId: group.canonicalId, reason: "Source is not currently registered" })
                        continue
                    }
                    let repUrl: URL
                    try {
                        repUrl = new URL(group.representativeChapterUrl)
                    } catch {
                        failed.push({ canonicalId: group.canonicalId, reason: "stale-resolution" })
                        continue
                    }

                    let sourceMangaId: string
                    let mangaUrl: string
                    let scrapeResolved: Awaited<ReturnType<typeof resolveChapterUrl>> | undefined
                    const parsed = adapter.parseMangaUrl?.(repUrl) ?? null
                    if (parsed) {
                        sourceMangaId = parsed.sourceMangaId
                        mangaUrl = parsed.mangaUrl
                    } else {
                        try {
                            scrapeResolved = await resolveChapterUrl(group.representativeChapterUrl)
                            sourceMangaId = scrapeResolved.manga.sourceMangaId
                            mangaUrl = scrapeResolved.manga.url
                        } catch (error) {
                            failed.push({
                                canonicalId: group.canonicalId,
                                reason: error instanceof Error ? error.message : "Could not re-resolve this manga"
                            })
                            continue
                        }
                    }

                    // Cross-check: a slug drift between scan and apply (or an adapter
                    // whose match()/id scheme changed) means the whole group is stale -
                    // skip it entirely rather than partially applying it.
                    const freshCanonicalId = `${group.sourceId}:manga:${sourceMangaId}`
                    if (freshCanonicalId !== group.canonicalId) {
                        failed.push({ canonicalId: group.canonicalId, reason: "stale-resolution" })
                        continue
                    }

                    // 4. Fetch the canonical chapter list fresh (manga-page-only, never
                    // bulkPut here - saveResolvedChapter's own transaction does that).
                    let canonicalChapters: ChapterRecord[] = []
                    try {
                        canonicalChapters = await listChaptersBySource(group.sourceId, sourceMangaId, mangaUrl)
                    } catch {
                        canonicalChapters = []
                    }
                    if (canonicalChapters.length === 0 && scrapeResolved) canonicalChapters = [scrapeResolved.chapter]
                    const representativeChapter = latestNumberedChapter(canonicalChapters) ?? canonicalChapters[0]
                    if (!representativeChapter) {
                        failed.push({
                            canonicalId: group.canonicalId,
                            reason: "No chapters could be resolved for this manga"
                        })
                        continue
                    }

                    // 5. Verify pathname/scrape-tagged losers against the fresh list -
                    // "adapter"-tagged losers are a deterministic, network-free parse of
                    // their own stored URL and are trusted without re-verification.
                    const verifiedLoserIds: string[] = []
                    for (const loser of validated) {
                        if (loser.matchedBy === "pathname") {
                            const rec = await db.manga.get(loser.mangaId)
                            const p = rec ? pathnameOf(rec.sourceUrl) : null
                            const ok = p !== null && canonicalChapters.some(c => pathnameOf(c.url) === p)
                            if (!ok) {
                                skippedUnverified += 1
                                continue
                            }
                            verifiedLoserIds.push(loser.mangaId)
                        } else if (loser.matchedBy === "scrape") {
                            // Scrape-resolved losers were each individually resolved, not
                            // group-inferred - re-run their OWN resolution rather than
                            // trusting stale scan data, since scrape resolution can be
                            // flaky/inconsistent between runs.
                            const rec = await db.manga.get(loser.mangaId)
                            if (!rec) {
                                skippedUnverified += 1
                                continue
                            }
                            try {
                                const reconfirmed = await resolveChapterUrl(rec.sourceUrl)
                                if (reconfirmed.manga.manga.id !== group.canonicalId) {
                                    skippedUnverified += 1
                                    continue
                                }
                            } catch {
                                skippedUnverified += 1
                                continue
                            }
                            verifiedLoserIds.push(loser.mangaId)
                        } else {
                            verifiedLoserIds.push(loser.mangaId)
                        }
                    }

                    // 3. Build the canonical manga record - create or enrich-in-place.
                    // saveResolvedChapter's existing merge-safe field behavior makes the
                    // same call correct for both cases. The actual create/enrich write
                    // happens below, inside the transaction, with a fresh existence
                    // re-check - not here.
                    let title: string
                    let coverUrl: string | undefined
                    if (scrapeResolved) {
                        title = scrapeResolved.manga.manga.title
                        coverUrl = scrapeResolved.manga.manga.coverUrl
                    } else {
                        title = humanizeSlug(sourceMangaId) || sourceMangaId
                        coverUrl = await resolveCoverFor({
                            sourceId: group.sourceId,
                            sourceMangaId,
                            mangaUrl
                        }).catch(() => undefined)
                    }
                    const now = Date.now()
                    const mangaRecord: MangaRecord = {
                        id: group.canonicalId,
                        title,
                        normalizedTitle: title.toLocaleLowerCase("en"),
                        ...(coverUrl ? { coverUrl } : {}),
                        authors: [],
                        status: "unknown",
                        addedAt: now,
                        updatedAt: now
                    }

                    // 6+7+8: create/enrich the canonical record, then remap + merge + the
                    // dangling-id fixup, all inside ONE transaction - with existence
                    // re-checks done FRESH inside it, which is what actually closes the
                    // create/enrich resurrection race (a re-check outside a transaction is
                    // still racy): a concurrent library:remove on the canonical id (or on a
                    // loser) during the network phase above must stick, not get silently
                    // undone by saveResolvedChapter's unconditional put or by the merge.
                    // saveResolvedChapter and applyCleanupGroup are both pure-IDB, safe to
                    // run inside a Dexie transaction.
                    const applyGroup = () =>
                        db.transaction(
                            "rw",
                            [
                                db.manga,
                                db.sourceLinks,
                                db.chapters,
                                db.progress,
                                db.historyEvents,
                                db.downloads,
                                db.pageBookmarks,
                                db.covers
                            ],
                            async () => {
                                const canonicalExists = (await db.manga.get(group.canonicalId)) !== undefined
                                // The canonical existed when this group's resolution started but
                                // is gone now - a concurrent library:remove raced the network
                                // phase above. Respect it; don't resurrect the record
                                // saveResolvedChapter would otherwise unconditionally recreate.
                                if (existedAtStart && !canonicalExists) return null
                                // Re-check losers inside the transaction too - a concurrent
                                // removal during the network phase above must stick.
                                const liveLoserIds: string[] = []
                                for (const id of verifiedLoserIds) {
                                    if (await db.manga.get(id)) liveLoserIds.push(id)
                                }
                                // Nothing left of this group at all - creating the canonical now
                                // would resurrect a removal rather than legitimately create a new
                                // record from scratch.
                                if (!canonicalExists && liveLoserIds.length === 0) return null
                                await saveResolvedChapter({
                                    manga: mangaRecord,
                                    chapter: representativeChapter,
                                    sourceLink: {
                                        mangaId: group.canonicalId,
                                        sourceId: group.sourceId,
                                        sourceMangaId,
                                        url: mangaUrl,
                                        title,
                                        addedAt: now,
                                        updatedAt: now
                                    },
                                    chapters: canonicalChapters
                                })
                                if (liveLoserIds.length > 0) {
                                    await applyCleanupGroup(group.canonicalId, liveLoserIds, canonicalChapters)
                                }
                                return { mergedIds: liveLoserIds, existedBefore: canonicalExists }
                            }
                        )
                    const applied = await removeFromLibraryAndAccount(
                        () => presentIds(verifiedLoserIds),
                        group.canonicalId,
                        async () => {
                            const value = await applyGroup()
                            return { removed: value?.mergedIds ?? [], value }
                        }
                    )
                    if (applied === null) {
                        skippedStale += 1
                        continue
                    }
                    merged += applied.mergedIds.length
                    groupsApplied += 1
                    if (applied.existedBefore) enriched += 1

                    // Best-effort cover cache, mirroring capture.ts's successful-capture
                    // path - a cover failure must never fail the whole group. Network call,
                    // so it must run outside the Dexie transaction above.
                    if (coverUrl) {
                        try {
                            const blob = await fetchCoverBlob(proxiedCoverUrl(coverUrl))
                            if (blob) await cacheCover(group.canonicalId, blob, coverUrl)
                        } catch (error) {
                            console.warn("[StoryHoard] Cleanup cover cache failed", {
                                canonicalId: group.canonicalId,
                                error
                            })
                        }
                    }
                } catch (error) {
                    failed.push({
                        canonicalId: group.canonicalId,
                        reason: error instanceof Error ? error.message : "Unknown error"
                    })
                }
            }

            return {
                merged,
                groups: groupsApplied,
                enriched,
                skippedStale,
                skippedUnverified,
                failed,
                backupId
            } satisfies CleanupApplyResponse
        } finally {
            cleanupApplyRunning = false
        }
    },

    "library:numbers": async request => {
        await storedTitle(request.mangaId)
        return setChapterNumbers(request.mangaId, request, request.forwardOnly)
    },

    "library:categories": async ({ mangaId, categories, add, remove }) => {
        await storedTitle(mangaId)
        await (categories ? setCategories(mangaId, categories) : changeCategories(mangaId, { add, remove }))
        return null
    },

    "library:relink": async request => {
        const resolved = await resolveChapterUrl(request.url)
        const existing = await storedTitle(request.mangaId)
        const newId = resolved.manga.manga.id
        const now = Date.now()
        const relinked = relinkTitle(
            existing,
            {
                manga: { ...resolved.manga.manga, id: newId },
                sourceId: resolved.manga.sourceId,
                ...(resolved.manga.sourceMangaId ? { sourceMangaId: resolved.manga.sourceMangaId } : {}),
                chapterUrl: resolved.chapter.url,
                mangaUrl: resolved.manga.url
            },
            now
        )
        const joined = Math.max(now, (relinked.actedAt?.joined ?? 0) + 1)
        const { placedAt, restoredAt } = existing
        // Under the same id it stays where it was last put, which tells a removal from before that.
        const placed =
            newId !== request.mangaId
                ? { placedAt: now, actedAt: { ...relinked.actedAt, joined } }
                : {
                      ...(placedAt === undefined ? {} : { placedAt }),
                      ...(restoredAt === undefined ? {} : { restoredAt })
                  }
        const next: LibraryManga = { ...relinked, ...placed }
        const newSourceLink: SourceLinkRecord = {
            mangaId: newId,
            sourceId: resolved.manga.sourceId,
            ...(resolved.manga.sourceMangaId ? { sourceMangaId: resolved.manga.sourceMangaId } : {}),
            url: resolved.manga.url,
            title: next.title,
            addedAt: now,
            updatedAt: now
        }
        const moved = newId !== request.mangaId ? [request.mangaId] : []
        await removeFromLibraryAndAccount(
            async () => moved,
            newId,
            async () => {
                await relinkMangaWithChapter(request.mangaId, next, newSourceLink, resolved.chapter)
                return { removed: moved, value: null }
            }
        )
        // Fire-and-forget: populate the chapter list for the new source
        const relinkSource = findSource(new URL(request.url))
        scheduleChapterListRefresh(relinkSource, resolved.manga.sourceMangaId, resolved.manga.url, newId)
        return { sourceId: resolved.manga.sourceId, mangaId: newId }
    },

    "library:link-url": async request => {
        // Link a library entry to a manga page URL without fetching it.
        // Used for CF-gated sources that can't appear in reconcile search
        // but whose chapters work via the tab-render fallback.
        const existing = await storedTitle(request.mangaId)
        const url = new URL(request.mangaUrl)
        const adapter = findSource(url)
        if (!adapter || adapter.match(url) !== "manga")
            throw new SourceError(
                "unsupported-url",
                "That URL is not a recognized manga page - make sure it's the series page, not a chapter"
            )
        // Delegate ID extraction to the adapter - handles MangaDex-style URLs
        // where the last segment is an SEO slug, not the internal ID.
        // Fallback to last path segment for CF-gated adapters that reject direct fetches.
        let sourceMangaId: string
        try {
            sourceMangaId = await resolveMangaUrl(url)
        } catch {
            const segs = url.pathname.split("/").filter(Boolean)
            sourceMangaId = segs[segs.length - 1] ?? ""
        }
        if (!sourceMangaId) throw new SourceError("invalid-input", "Could not extract manga ID from that URL")
        const sourceId = adapter.manifest.id
        await linkMangaToUrl(
            request.mangaId,
            {
                sourceId,
                sourceMangaId,
                mangaUrl: request.mangaUrl,
                manualTracking: false,
                updatedAt: Date.now()
            } as Partial<LibraryManga>,
            {
                mangaId: request.mangaId,
                sourceId,
                sourceMangaId,
                url: request.mangaUrl,
                title: existing.title,
                addedAt: existing.addedAt,
                updatedAt: Date.now()
            }
        )
        // Fire-and-forget chapter fetch so chapters appear immediately
        // after linking rather than waiting for the next update alarm.
        void (async () => {
            try {
                const linked = await db.manga.get(request.mangaId)
                if (!linked) return
                const reading = await startListReading(request.mangaId)
                const chapters = await listChaptersForSource(linked, sourceId, sourceMangaId, request.mangaUrl)
                if (chapters.length === 0) return
                // Prefer the highest NUMBERED chapter so an unnumbered chapter
                // (sortKey === UNNUMBERED_SORT_KEY / Infinity) can't win the pick and
                // leave latestChapterId/sourceUrl pointing at it while the finite-guarded
                // latestChapterNumber stays unset. Fall back to the raw reduce only when
                // nothing is numbered.
                const latest =
                    latestNumberedChapter(chapters, linked.lastReadChapterNumber) ??
                    chapters.reduce((cur, ch) => (ch.sortKey > (cur?.sortKey ?? -1) ? ch : cur), chapters[0])
                await saveLinkedChapters(
                    request.mangaId,
                    chapters,
                    latest
                        ? ({
                              latestChapterId: latest.id,
                              sourceUrl: latest.url,
                              ...(Number.isFinite(latest.sortKey) ? { latestChapterNumber: latest.sortKey } : {}),
                              updatedAt: Date.now()
                          } as Partial<LibraryManga>)
                        : undefined,
                    { reading, foldVisits: isProfileSource(sourceId) }
                )
            } catch {
                // best-effort; update alarm will retry
            }
        })()
        return { sourceId }
    },

    "library:switch": request => switchSource(request),

    "library:nsfw": async request => {
        const { id, coverUrl } = await storedTitle(request.mangaId)
        await setNsfw(id, request.nsfw)
        // It may have none only because its series is an adult one.
        if (request.nsfw && !coverUrl) void runCoverBackfill("cooldown", id).catch(() => undefined)
        return null
    },

    // Manual trigger for the metadata enrichment pass (genres, cover, publication status) over
    // every title that's missing them. Additive - only fills empty fields, never removes a title
    // or a user's own tags. Fire-and-forget: the pass is a long rate-limited loop, so we start it
    // and return rather than blocking the message.
    "library:metadata:backfill": async () => {
        void backfillMangaGenres()
        return { started: true }
    },

    "library:covers:backfill": async request => {
        // A targeted call (right after a relink) forces a retry of exactly one manga id, so it
        // always runs. Full passes overlap (the dashboard loop, an import finishing, a second tab);
        // they share one run so no cover is fetched twice and no pass clears another's attempts.
        if (request.mangaId !== undefined) return runCoverBackfill("insist", request.mangaId)
        fullCoverBackfill ??= runCoverBackfill(request.automatic ? "cooldown" : "refresh").finally(() => {
            fullCoverBackfill = undefined
        })
        const result = await fullCoverBackfill
        // Goes on by itself for minutes, so a pass asked for meanwhile is one of its own.
        if (result.remaining === 0) startCoverRecheck()
        return result
    },

    "stats:get": async () => {
        return getLocalStats()
    },

    "history:list": async () => {
        const events = await db.historyEvents.orderBy("occurredAt").reverse().limit(60).toArray()
        const ids = [...new Set(events.map(e => e.mangaId))]
        const mangas = await db.manga.bulkGet(ids)
        const titleById = new Map(ids.map((id, i) => [id, mangas[i]?.displayTitle ?? mangas[i]?.title ?? id]))
        const mangaById = new Map(ids.map((id, i) => [id, mangas[i]]))
        const chapterIds = [...new Set(events.map(e => e.chapterId).filter((c): c is string => Boolean(c)))]
        const chapters = await db.chapters.bulkGet(chapterIds)
        const chapterById = new Map(chapterIds.map((id, i) => [id, chapters[i]]))
        return events.map(e => {
            const chapter = e.chapterId ? chapterById.get(e.chapterId) : undefined
            return {
                mangaId: e.mangaId,
                title: titleById.get(e.mangaId) ?? e.mangaId,
                type: e.type,
                occurredAt: e.occurredAt,
                chapterNumber: chapter && Number.isFinite(chapter.sortKey) ? chapter.sortKey : null,
                chapterTitle: chapter?.title ?? null,
                chapterUrl: chapter?.url ?? null,
                mangaUrl: mangaById.get(e.mangaId)?.mangaUrl ?? mangaById.get(e.mangaId)?.sourceUrl ?? null
            }
        })
    },

    "activity:get": async request => {
        return getActivityCalendar(request.days ?? 120)
    },

    // Which chapter to open when a title is launched from the library: the first chapter past the one
    // read when newer chapters are out, else the last-read chapter, else the furthest chapter at or below
    // the read number (a number typed past the stored list), else the first (lowest-numbered) chapter.
    // Falls back to sourceUrl (the latest chapter) only when nothing else is known. A chapter on another site than
    // the title's, read before a change of source or on another device, is only opened when the title's own site
    // has none to offer.
    "chapter:resume": async request => {
        const manga = await db.manga.get(request.mangaId)
        if (!manga) return { url: undefined }
        await listForResume(manga)
        // The caller opens this url in a tab, and stored urls can come from an imported file,
        // so only web urls are ever handed back.
        const stored = (await db.chapters.where("mangaId").equals(request.mangaId).sortBy("sortKey")).filter(c =>
            isHttpUrl(c.url)
        )
        const chapters = chaptersOfOwnSite(manga, stored)
        const numbered = chapters.filter(c => Number.isFinite(c.sortKey))
        const read = manga.lastReadChapterNumber
        const hasRead = read !== undefined && Number.isFinite(read)
        if (hasRead) {
            const { language } = await getSettings()
            const next = chaptersForLanguage(numbered, language).find(c => c.sortKey > read)
            if (next) return { url: next.url }
        }
        // The read chapter by its row, unless that row names another number than the progress (a number
        // edited by hand before the row followed it, or a higher number pulled from another device); then
        // the row with the read number, then the read number's own link, which a pull brings with it.
        const byId = chapters.find(c => c.id === manga.lastReadChapterId)
        const isHere = (chapter: ChapterRecord | undefined) => chapter && !isPageItLeft(manga, chapter)
        const readRow = byId && (!hasRead || byId.sortKey === read) ? byId : numbered.find(c => c.sortKey === read)
        if (readRow) return { url: readRow.url }
        const link = hasRead && isChapterLink(manga.lastReadChapterUrl) ? manga.lastReadChapterUrl : undefined
        if (link !== undefined) {
            const sourceId = findSource(new URL(link))?.manifest.id ?? ""
            if (!isOnAnotherSite(manga, { sourceId, url: link, isSource: isReadSource })) return { url: link }
        }
        if (byId && isHere(byId)) return { url: byId.url }
        if (hasRead) {
            const { language } = await getSettings()
            const reached = chaptersForLanguage(numbered, language)
                .filter(c => c.sortKey <= read && isHere(c))
                .at(-1)
            if (reached) return { url: reached.url }
        }
        if (link !== undefined) return { url: link }
        const first = (numbered.length > 0 ? numbered : chapters)[0]
        // The source address of a title can be a chapter. One that was joined opens its series page, not an early chapter.
        const hasMoved = manga.formerIds?.some(place => hasLeft(manga, place))
        const page = (hasMoved && manga.mangaUrl) || manga.sourceUrl
        const url = isHere(first) ? first!.url : page
        return { url: isHttpUrl(url) ? url : undefined }
    },

    "chapter:adjacent": async request => {
        const manga = await db.manga.get(request.mangaId)
        if (!manga) return { current: null, next: null, prev: null }
        const current = manga.lastReadChapterNumber ?? null
        const reading = await startListReading(manga.id)
        const keep = (chapters: ChapterRecord[]) =>
            putChapters(chapters, { reading, foldVisits: isProfileSource(manga.sourceId) })

        // Prev/Next steps within the user's preferred language on a multi-language source
        // (chaptersForLanguage keeps untagged chapters and falls back to the full list
        // when none match - see its doc in sources.ts).
        const { language } = await getSettings()
        const pickAdjacent = (chapters: ChapterRecord[]) => {
            let next: ChapterRecord | null = null
            let prev: ChapterRecord | null = null
            let maxSortKey = -Infinity
            for (const chapter of chaptersForLanguage(withoutStrayNumbers(chapters, current ?? -1), language)) {
                // Skip unnumbered chapters (sortKey === UNNUMBERED_SORT_KEY === +Infinity): they have
                // no position, so they can't be a by-number prev/next, and letting Infinity into
                // maxSortKey would make the stale-cache check (maxSortKey <= current) always false
                // (never re-checking the network) and pick the extra as "next" with number Infinity
                // (which serializes to null over the message boundary).
                if (!Number.isFinite(chapter.sortKey)) continue
                if (chapter.sortKey > maxSortKey) maxSortKey = chapter.sortKey
                if (current === null) {
                    if (!next || chapter.sortKey < next.sortKey) next = chapter
                } else {
                    if (chapter.sortKey > current && (!next || chapter.sortKey < next.sortKey)) next = chapter
                    // Below the read number, but the chapter just read all the same (see readThrough).
                    const isReadOne = misreadFrom(chapter.url, current, chapter.sortKey) !== undefined
                    if (chapter.sortKey < current && !isReadOne && (!prev || chapter.sortKey > prev.sortKey)) {
                        prev = chapter
                    }
                }
            }
            return { next, prev, maxSortKey }
        }

        const toResponse = (next: ChapterRecord | null, prev: ChapterRecord | null) => ({
            current,
            next: next ? { url: next.url, title: next.title, number: next.sortKey } : null,
            prev: prev ? { url: prev.url, title: prev.title, number: prev.sortKey } : null
        })

        // Cache-first: db.chapters is already populated by capture, update checks and
        // scheduleChapterListRefresh for almost every title, so most Prev/Next clicks can be
        // served without a network round trip (a full listChaptersForSource fetch, which is
        // slow on throttled sources and a total failure on Cloudflare-gated ones).
        const cached = chaptersOfOwnSite(
            manga,
            await db.chapters.where("mangaId").equals(request.mangaId).sortBy("sortKey")
        )
        if (cached.length > 0) {
            const { next, prev, maxSortKey } = pickAdjacent(cached)
            // The cache might just be stale rather than genuinely exhaustive when it has
            // nothing past the currently-read chapter - a new chapter may have been published
            // since the list was last cached. Double-check the network in that case; otherwise
            // trust the cache and skip the fetch entirely.
            const cacheMightBeStaleForNext = current !== null && maxSortKey <= current
            if (!cacheMightBeStaleForNext) {
                // Skip when there's no sourceMangaId - an empty id would share a
                // cooldown/dedup key across every such title for this source, and for
                // tab-crawl sources (Webtoons) getChapterListUrl("", ...) builds a URL
                // whose mined links can never pass the title_no guard, so it's a wasted
                // tab load that can never produce useful data.
                if (manga.sourceMangaId) {
                    const source = sourceRegistry.get(manga.sourceId)
                    if (source) {
                        scheduleChapterListRefresh(
                            source,
                            manga.sourceMangaId,
                            manga.mangaUrl ?? manga.sourceUrl,
                            manga.id
                        )
                    }
                }
                return toResponse(next, prev)
            }
            try {
                const chapters = await listChaptersForSource(
                    manga,
                    manga.sourceId,
                    manga.sourceMangaId ?? "",
                    manga.mangaUrl ?? manga.sourceUrl,
                    undefined,
                    language ? [language] : undefined
                )
                await keep(chapters)
                const fresh = pickAdjacent(chapters.length > 0 ? chapters : cached)
                return toResponse(fresh.next, fresh.prev)
            } catch {
                // Network unavailable (e.g. Cloudflare-gated source) - the stale cache's
                // answer is still better than nothing.
                return toResponse(next, prev)
            }
        }

        try {
            const chapters = await listChaptersForSource(
                manga,
                manga.sourceId,
                manga.sourceMangaId ?? "",
                manga.mangaUrl ?? manga.sourceUrl
            )
            await keep(chapters)
            const { next, prev } = pickAdjacent(chapters)
            return toResponse(next, prev)
        } catch {
            return { current: null, next: null, prev: null }
        }
    },

    "library:note": async request => {
        await storedTitle(request.mangaId)
        await setMangaNote(request.mangaId, request.note.trim() || undefined)
        return null
    },

    "library:reading-prefs": async (request, ctx) => {
        if (fromContentScript(ctx)) {
            const manga = await db.manga.get(request.mangaId)
            if (!manga || !titleIsOnSenderSite(manga, ctx)) return null
        } else await storedTitle(request.mangaId)
        const patch: ReadingPrefs = {}
        if (request.readingDirection !== undefined) patch.readingDirection = request.readingDirection ?? undefined
        if (request.pageFit !== undefined) patch.pageFit = request.pageFit ?? undefined
        if (request.pageWidthPct !== undefined) patch.pageWidthPct = request.pageWidthPct ?? undefined
        if (request.noGapContinuous !== undefined) patch.noGapContinuous = request.noGapContinuous ?? undefined
        if (request.continuousScroll !== undefined) patch.continuousScroll = request.continuousScroll ?? undefined
        if (request.readerTheme !== undefined) patch.readerTheme = request.readerTheme ?? undefined
        await setReadingPrefs(request.mangaId, patch)
        return null
    }
}
