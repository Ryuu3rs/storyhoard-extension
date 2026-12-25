import type { SourceLinkRecord } from "@amr/contracts"
import { sourceRegistry } from "@amr/sources"
import { latestNumberedChapter, type FurtherLists, type FurtherRead, type SourceChapter } from "@amr/source-sdk"
import { seriesMatchers } from "../../core/chapter-urls"
import { db, type LibraryManga } from "../../core/db/database"
import { isReadOnSeries } from "../../core/repositories/chapters"
import { isProfileSource, isTabListSource } from "../sources"
import { listChaptersViaRenderedTab } from "./chapter-cache"
import { changeState, hasRested, readState, titleKey, type State } from "./page-budget"

// A page can link only a part of its title's chapters. The links are the list while they reach what the title has. When
// they do not, or when another title showed that this site's links end early, the check looks further: in the page's own
// data and at the address it names (both in the source engine), and last in a page opened in a background tab.

const DAY = 24 * 60 * 60 * 1000

export type FurtherLook = {
    // The furthest chapter the title has here, listed or read.
    known: number | undefined
    further: FurtherLists
    // Its last page brought nothing, so it waits longer than for its turn.
    hasMissed: boolean
    seen: boolean
    // The address its page names brought nothing the last time.
    hasMissedAddress: boolean
    // When the links of its site were last found to end early.
    shortSince: number
    // Its page was opened and read, whatever it showed.
    hasPage?: boolean
    read?: FurtherRead
}

const topOf = (chapters: SourceChapter[]): number => latestNumberedChapter(chapters)?.sortKey ?? -1

function seriesIdOf(link: SourceLinkRecord): string | undefined {
    if (link.sourceMangaId) return link.sourceMangaId
    try {
        return sourceRegistry.get(link.sourceId)?.parseMangaUrl?.(new URL(link.url))?.sourceMangaId
    } catch {
        return undefined
    }
}

const keyOf = (link: SourceLinkRecord): string => titleKey(link.sourceId, seriesIdOf(link) ?? link.url)

export const titlesSharing = (links: SourceLinkRecord[]): Set<string> => new Set(links.map(keyOf))

// What is known about a title before its list is read. Only for a site read through a profile.
export async function lookFurther(item: LibraryManga, link: SourceLinkRecord): Promise<FurtherLook | undefined> {
    const source = isProfileSource(link.sourceId) ? sourceRegistry.get(link.sourceId) : undefined
    if (!source) return undefined
    const row = item.lastReadChapterId ? await db.chapters.get(item.lastReadChapterId) : undefined
    const read = row && isReadOnSeries(item, row, seriesMatchers(source)) ? row.sortKey : undefined
    const known = Math.max(item.latestChapterNumber ?? -1, read ?? -1)
    const { looks, short } = await readState().catch((): Pick<State, "looks" | "short"> => ({ looks: {}, short: {} }))
    const shortSince = short[link.sourceId] ?? -Infinity
    const { page, address, seen = false } = looks[keyOf(link)] ?? {}
    const look: FurtherLook = {
        known: known < 0 ? undefined : known,
        further: {
            isShort: shortSince > 0,
            mayAsk: !address || hasRested(address),
            onRead: read => (look.read = read)
        },
        hasMissed: (page?.misses ?? 0) > 0,
        seen,
        hasMissedAddress: address !== undefined,
        shortSince
    }
    return look
}

// Whether the chapters read so far leave something that only an opened page can show.
export function wantsPage(link: SourceLinkRecord, look: FurtherLook | undefined, chapters: SourceChapter[]): boolean {
    if (!isTabListSource(link.sourceId) || look?.hasPage) return false
    if (chapters.length === 0) return true
    const top = topOf(chapters)
    const isPart = look?.further.isShort === true && top <= (look.read?.links ?? -1)
    return isPart || top < (look?.known ?? -1)
}

// The chapters with those of the title's page rendered in a background tab, when that shows more of them. Undefined when
// the title's turn for a page has not come.
export async function listRenderedChapters(
    item: LibraryManga,
    link: SourceLinkRecord,
    chapters: SourceChapter[],
    look: FurtherLook | undefined,
    sharing: ReadonlySet<string>
): Promise<SourceChapter[] | undefined> {
    const source = sourceRegistry.get(link.sourceId)
    if (!source) return undefined
    const sourceMangaId = seriesIdOf(link)
    if (!sourceMangaId) return chapters
    const above = topOf(chapters)
    const rendered = await listChaptersViaRenderedTab(item, source, sourceMangaId, link.url, { above, sharing }).catch(
        error => {
            // A page that stays on a bot check is the reader's to open only when there is no list at all.
            if (chapters.length === 0) throw error
            return []
        }
    )
    if (look && rendered && rendered.length > 0) look.hasPage = true
    if (!rendered || (chapters.length > 0 && topOf(rendered) <= above)) return rendered && chapters
    if (look?.read) look.read.cheaper = above
    return rendered
}

// The highest chapter of the lists read before the one that went past them, for a title whose list was never looked for
// there: what is above it has been out for an unknown time (see applyUpdateCheckResult).
export function linksEndAt(look: FurtherLook | undefined, chapters: SourceChapter[]): number | undefined {
    const end = look?.seen ? -1 : (look?.read?.cheaper ?? -1)
    return end >= 0 && topOf(chapters) > end ? end : undefined
}

// Keeps what the reading of a list showed, once the list is stored.
export async function noteLook(link: SourceLinkRecord, look: FurtherLook | undefined, chapters: SourceChapter[]) {
    if (!look?.read) return
    const { known = 0, read, further, seen, shortSince } = look
    const now = Date.now()
    const reached = topOf(chapters) >= known
    const isPart = read.links >= 0 && read.links < known && reached && now - shortSince > DAY
    const isLooked =
        !seen && reached && !wantsPage(link, look, chapters) && (read.links < known || further.isShort === true)
    const isAddressNews = read.address === "nothing" || (read.address === "more" && look.hasMissedAddress)
    if (!isPart && !isLooked && !isAddressNews) return
    await changeState(({ looks, short }) => {
        const own = (looks[keyOf(link)] ??= {})
        if (isPart) short[link.sourceId] = now
        if (isLooked) own.seen = true
        if (read.address === "nothing") own.address = { at: now, misses: (own.address?.misses ?? 0) + 1 }
        else if (isAddressNews) delete own.address
        return true
    }).catch(() => {})
}
