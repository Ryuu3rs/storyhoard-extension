import type { ChapterRecord } from "@amr/contracts"
import { isPageOfOneSeries, nameOfPiece, withoutIssue, type SiteAdapter } from "@amr/source-engine"
import { SourceError, UNNUMBERED_SORT_KEY, type SourceAdapter } from "@amr/source-sdk"
import { seriesMatchers } from "../../core/chapter-urls"
import { isPublicCoverUrl } from "../../core/cover-url"
import { db, type LibraryManga } from "../../core/db/database"
import { saveResolvedChapter, titleAtAddress, type SeriesAddress } from "../../core/repositories/chapters"
import { cacheCover } from "../../core/repositories/covers"
import { dropPlaceholderChapter } from "../../core/repositories/titles"
import { withoutPageWords } from "../on-page"
import {
    findSource,
    isPostOutsideSeries,
    isProfileSource,
    isTabListSource,
    isTrackingOnlySource,
    lacksSiteAccess,
    listChaptersBySource,
    resolveSeriesPage,
    seriesAddressFor
} from "../sources"
import { scheduleChapterListRefresh } from "../updates"
import { proxiedCoverUrl } from "./cover-crossorigin"
import { fetchCoverBlob } from "./covers"

type NewTitle = SeriesAddress & { sourceId: string; title: string; coverUrl?: string | undefined }

// Writes a title nothing is read of, with the chapters its site lists now.
export async function addUnread(
    { sourceId, sourceMangaId, mangaUrl, title, coverUrl }: NewTitle,
    chapters: ChapterRecord[]
): Promise<string> {
    const mangaId = `${sourceId}:manga:${sourceMangaId}`
    const now = Date.now()
    const added = { addedAt: now, updatedAt: now }
    const manga = {
        id: mangaId,
        title,
        normalizedTitle: title.toLocaleLowerCase("en"),
        ...(coverUrl ? { coverUrl } : {}),
        authors: [],
        status: "unknown" as const,
        ...added
    }
    const sourceLink = { mangaId, sourceId, sourceMangaId, url: mangaUrl, title, ...added }

    if (chapters.length > 0) {
        // saveResolvedChapter is the DB layer's manga + link + chapters writer. The
        // representative (latest numbered chapter, else the first) only sets the manga's
        // latest-chapter fields - it writes NO progress row, so the title lands unread,
        // and latestChapterNumber is set from the max finite sortKey.
        const numbered = chapters.filter(c => Number.isFinite(c.sortKey))
        const representative =
            numbered.length > 0 ? numbered.reduce((max, c) => (c.sortKey > max.sortKey ? c : max)) : chapters[0]!
        await saveResolvedChapter({ manga, chapter: representative, sourceLink, chapters })
    } else {
        // No chapters resolved - still create the record (manga + link) unread. No DB
        // primitive writes a manga+link with no chapter, so drive saveResolvedChapter
        // with a throwaway representative and an empty chapters list (nothing is written
        // to db.chapters), then clear the dangling latest-chapter id it stamps from that
        // placeholder. An UNNUMBERED sortKey keeps latestChapterNumber unset.
        const placeholder: ChapterRecord = {
            id: `${mangaId}:pending`,
            mangaId,
            sourceId,
            title,
            url: mangaUrl,
            sortKey: UNNUMBERED_SORT_KEY
        }
        await saveResolvedChapter({ manga, chapter: placeholder, sourceLink, chapters: [] })
        await dropPlaceholderChapter(mangaId, mangaUrl)
    }

    // Best-effort cover cache so the cover renders from the extension origin (some CDNs
    // refuse a service-worker fetch of a hotlinked <img>). Never fails the add.
    if (coverUrl) {
        try {
            const blob = await fetchCoverBlob(proxiedCoverUrl(coverUrl))
            if (blob) await cacheCover(mangaId, blob, coverUrl)
        } catch {
            // best-effort; covers:backfill retries later
        }
    }
    return mangaId
}

const NO_ACCESS = "Site access is required to add this title."
const NO_PAGE = "There is no page at this address, so nothing was added. Check the link and try again."
const NOT_READ =
    "The site did not let StoryHoard read this series page, so nothing was added. Try again later, or paste the address of one of its chapters."
const NO_SERIES =
    "StoryHoard found no chapters of one title on this page, so nothing was added. Paste the address of a title's series page or of one of its chapters."

// Whether a page of a site the user added is the page of one series. Such a site is known by the form of its addresses
// alone, which a genre or a "popular" page can have too: that lists nothing, or only chapters of several other series.
// Where the list cannot be read here (`list` undefined, or only a tab shows it) the address itself has to say it.
function isOneSeries(source: SourceAdapter, series: SeriesAddress, url: URL, list?: readonly ChapterRecord[]): boolean {
    const { id } = source.manifest
    const { seriesIdOf } = seriesMatchers(source)
    const named = new Set(list?.map(chapter => seriesIdOf?.(chapter.url)))
    if (named.has(series.sourceMangaId)) return true
    if (named.size > 1 && !named.has(undefined)) return false
    if (list && !isTrackingOnlySource(id) && !isTabListSource(id)) return list.length > 0
    const isSure = (source as SiteAdapter).elsewhere?.(url) !== "unsure"
    return isSure && isPageOfOneSeries(series.sourceMangaId, series.mangaUrl)
}

// The title of a series that a release up to 0.35.3 stored at the address with the word "issue" behind the series.
async function titleBehindIssue(sourceId: string, { mangaUrl }: SeriesAddress): Promise<LibraryManga | undefined> {
    const foldersOf = (address = "") =>
        URL.canParse(address) ? new URL(address).pathname.split("/").filter(Boolean) : []
    const series = foldersOf(mangaUrl).join("/")
    const titles = await db.manga.where("sourceId").equals(sourceId).toArray()
    return titles.find(title => {
        const folders = foldersOf(title.mangaUrl)
        const own = withoutIssue(folders)
        return own.length < folders.length && own.join("/") === series
    })
}

export type AddedSeries = { supported: false } | { supported: true; added: boolean; mangaId: string; title: string }

// The reader pasted the page of a series: the title is added with nothing read. One the library has is left as it is.
export async function addBySeriesPage(pasted: URL): Promise<AddedSeries> {
    const url = seriesAddressFor(pasted)
    url.hash = ""
    const source = findSource(url)
    if (source?.match(url) !== "manga" || (await isPostOutsideSeries(source, url, true))) return { supported: false }
    const sourceId = source.manifest.id
    const heldAt = async (mangaInfo: SeriesAddress): Promise<AddedSeries | undefined> => {
        const held =
            (await titleAtAddress({ sourceId, url: url.href, mangaInfo, matchers: seriesMatchers(source) })) ??
            (await titleBehindIssue(sourceId, mangaInfo))
        return held && { supported: true, added: false, mangaId: held.id, title: held.title }
    }
    const named = source.parseMangaUrl?.(url) ?? undefined
    const known = named && (await heldAt(named))
    if (known) return known
    if (await lacksSiteAccess(sourceId)) throw new SourceError("invalid-input", NO_ACCESS)

    const page = await resolveSeriesPage(url).catch(error => {
        const isGone = error instanceof SourceError && error.code === "not-found"
        console.warn("[StoryHoard] series page not read", error)
        throw new SourceError(isGone ? "not-found" : "invalid-response", isGone ? NO_PAGE : NOT_READ)
    })
    const series = named ?? { sourceMangaId: page.sourceMangaId, mangaUrl: page.url }
    const { sourceMangaId, mangaUrl } = series
    const isAdded = isProfileSource(sourceId)
    const list = await listChaptersBySource(sourceId, sourceMangaId, mangaUrl).catch(() => undefined)
    if (isAdded && !isOneSeries(source, series, url, list)) throw new SourceError("invalid-response", NO_SERIES)

    // The site can have been removed, or the title added, while the pages were read.
    if (findSource(url)?.manifest.id !== sourceId) return { supported: false }
    const addedMeanwhile = await heldAt(series)
    if (addedMeanwhile) return addedMeanwhile
    const { title: shown, coverUrl } = page.manga
    const title = isAdded
        ? nameOfPiece(withoutPageWords(shown, { slug: sourceMangaId, host: url.hostname }), mangaUrl)
        : shown
    const chapters = list ?? []
    const mangaId = await addUnread(
        { sourceId, ...series, title, coverUrl: isPublicCoverUrl(coverUrl) ? coverUrl : undefined },
        chapters
    )
    if (chapters.length === 0) scheduleChapterListRefresh(source, sourceMangaId, mangaUrl, mangaId)
    return { supported: true, added: true, mangaId, title }
}
