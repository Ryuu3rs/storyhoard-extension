import type { SourceLinkRecord } from "@amr/contracts"
import { sourceRegistry } from "@amr/sources"
import { latestNumberedChapter, type FurtherLists, type FurtherRead, type SourceChapter } from "@amr/source-sdk"
import { seriesMatchers } from "../../core/chapter-urls"
import { db, type LibraryManga } from "../../core/db/database"
import { isReadOnSeries } from "../../core/repositories/chapters"
import { isProfileSource, isTabListSource } from "../sources"
import { listChaptersViaRenderedTab } from "./chapter-cache"
import { lacksList, showsList, storedList, type Reach } from "./list-reach"
import {
    changeState,
    hasRested,
    isWaiting,
    namesShown,
    readState,
    siteWorks,
    STEPS,
    titleKey,
    type PageTurn,
    type State,
    type Tries
} from "./page-budget"

// A page can link only a part of its title's chapters. The links are the list while they reach what the title has. When
// they do not, or when another title showed that this site's links end early, the check looks further: in the page's own
// data and at the address it names (both in the source engine), and last in a page opened in a background tab.

const DAY = 24 * 60 * 60 * 1000

// The addresses the pages of one site name for their lists, in one check. One bad answer is ordinary. After two in a row
// the site is not asked for another one. Those of titles that failed before may be the titles' own fault, so six of them
// count for two, and a few that never answer do not stand in the way of the others.
const BAD_ANSWERS = 6
export type ListAddresses = {
    // What those in a row that did not answer count for.
    failed: number
    // One of them brought more than the links.
    isUp?: boolean
    // The titles read in this check, by id, and whether their list ends early for want of an answer.
    ends: Map<string, boolean>
    // One of those was asked for.
    isAsked?: boolean
}

export type FurtherLook = {
    // The furthest chapter the title has here, listed or read.
    known: number | undefined
    further: FurtherLists
    // What is stored and known of the list of a title that only an opened page shows.
    reach: Reach
    // Its last page brought nothing, so it waits longer than for its turn. One that was cut off says nothing of the title.
    hasMissed: boolean
    seen: boolean
    // What came of the address its page names the last time, when that was nothing.
    address: Tries | undefined
    // That address is left alone in this check: "new" because those of other titles just did not answer, "old" because it
    // did not answer itself, more than once.
    silence?: Silence | undefined
    site: ListAddresses
    // It asked for a page and has not had one since.
    isWaiting: boolean
    // When each step was last the one that led furthest past the links of its site.
    short: State["short"][string]
    // What its page showed once it was opened and read.
    page?: "more" | "nothing"
    // A page of it came up, whatever it showed, and it was no bot check.
    isOpened?: boolean
    read?: FurtherRead
}

type Silence = "new" | "old"

const topOf = (chapters: SourceChapter[], look?: FurtherLook): number =>
    latestNumberedChapter(chapters, look?.known)?.sortKey ?? -1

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

export const waitsForPage = async (link: SourceLinkRecord): Promise<boolean> =>
    isWaiting((await readState().catch(() => undefined))?.looks[keyOf(link)])

// What is known about a title before its list is read. Only for a site read through a profile. `addresses`: by site.
// `isAskedFor`: the reader asked for this title or its site by itself, so its address waits no longer.
export async function lookFurther(
    item: LibraryManga,
    link: SourceLinkRecord,
    addresses: Map<string, ListAddresses>,
    isAskedFor: boolean
): Promise<FurtherLook | undefined> {
    const source = isProfileSource(link.sourceId) ? sourceRegistry.get(link.sourceId) : undefined
    if (!source) return undefined
    const row = item.lastReadChapterId ? await db.chapters.get(item.lastReadChapterId) : undefined
    const read = row && isReadOnSeries(item, row, seriesMatchers(source)) ? row.sortKey : undefined
    const known = Math.max(item.latestChapterNumber ?? -1, read ?? -1)
    const state = await readState().catch((): Pick<State, "looks" | "short"> => ({ looks: {}, short: {} }))
    const short = state.short[link.sourceId] ?? {}
    const own = state.looks[keyOf(link)]
    const { page, address, seen = false } = own ?? {}
    const site: ListAddresses = addresses.get(link.sourceId) ?? { failed: 0, ends: new Map() }
    addresses.set(link.sourceId, site)
    const isSilent = site.failed >= BAD_ANSWERS
    const isResting = address !== undefined && !isAskedFor && !hasRested(address)
    const look: FurtherLook = {
        known: known < 0 ? undefined : known,
        reach: {
            listed: isTabListSource(link.sourceId) ? await storedList(item.id, link.sourceId) : [],
            shown: namesShown(own)
        },
        further: {
            isShort: STEPS.some(step => short[step]),
            isPastData: short.address !== undefined,
            mayAsk: !isSilent && !isResting,
            onRead: read => {
                // A title whose list can be in two places can have both read. It is one title all the same.
                const isAgain = look.read?.address === "failed"
                look.read = read
                if (read.address === "failed") site.failed += isAgain ? 0 : address?.failed ? 1 : BAD_ANSWERS / 2
                else if (read.address && read.address !== "unasked") site.failed = 0
                if (read.address === "more") site.isUp = true
            }
        },
        hasMissed: (page?.misses ?? 0) > 0 && !page?.isOpen,
        seen,
        address,
        silence: isResting ? (address.failed ? "old" : undefined) : isSilent ? "new" : undefined,
        site,
        isWaiting: isWaiting(own),
        short
    }
    return look
}

// Whether the chapters read so far leave something that only an opened page can show.
export function wantsPage(link: SourceLinkRecord, look: FurtherLook | undefined, chapters: SourceChapter[]): boolean {
    if (!isTabListSource(link.sourceId) || look?.page) return false
    if (chapters.length === 0 || lacksList(chapters, look?.reach)) return true
    const top = topOf(chapters, look)
    const links = look?.read?.links ?? -1
    const isPart = look?.further.isShort === true && links >= 0 && (top <= links || look.short.page !== undefined)
    return isPart || look?.read?.goesOn === true || top < (look?.known ?? -1)
}

// The chapters with those of the title's page rendered in a background tab, when that shows more of them. Undefined when
// the title's turn for a page has not come.
export async function listRenderedChapters(
    item: LibraryManga,
    link: SourceLinkRecord,
    chapters: SourceChapter[],
    look: FurtherLook | undefined,
    turn: PageTurn
): Promise<SourceChapter[] | undefined> {
    const source = sourceRegistry.get(link.sourceId)
    if (!source) return undefined
    const sourceMangaId = seriesIdOf(link)
    if (!sourceMangaId) return chapters
    const above = topOf(chapters, look)
    const named = lacksList(chapters, look?.reach) ? chapters : undefined
    const onOpened = () => {
        if (look) look.isOpened = true
    }
    const rendered = await listChaptersViaRenderedTab(item, source, sourceMangaId, link.url, {
        ...turn,
        above,
        named,
        onOpened
    }).catch(error => {
        // A page that stays on a bot check is the reader's to open only when there is no list at all.
        if (chapters.length === 0) throw error
        return []
    })
    if (look && rendered && rendered.length > 0) look.page = "nothing"
    if (!rendered) return undefined
    const isMore = named ? showsList(rendered, named) : chapters.length === 0 || topOf(rendered, look) > above
    if (!isMore) return chapters
    if (look) look.page = "more"
    if (look?.read) Object.assign(look.read, { cheaper: above, goesOn: false })
    return rendered
}

// The highest chapter of the lists read before the one that went past them, for a title whose list was never looked for
// there: what is above it has been out for an unknown time (see applyUpdateCheckResult).
export function linksEndAt(look: FurtherLook | undefined, chapters: SourceChapter[]): number | undefined {
    const end = look?.seen ? -1 : (look?.read?.cheaper ?? -1)
    return end >= 0 && topOf(chapters, look) > end ? end : undefined
}

// Whether the address a title's page names for its list did not answer, or was left alone because of that. "new" when it
// did the time before, or when nobody asked it: that says nothing of the title.
export function silenceOf({ read, silence, address }: FurtherLook): Silence | undefined {
    if (read?.address === "failed") return address?.failed ? "old" : "new"
    return read?.address === "unasked" ? silence : undefined
}

// The titles of a site whose lists end early since an address of it last brought more than the links: those read in this
// check, and of the ones that were behind before it those it did not read.
export function titlesBehind({ isUp, ends }: ListAddresses, titles: string[], before: string[] = []): string[] {
    const earlier = new Set(before)
    return isUp ? [] : titles.filter(id => ends.get(id) ?? earlier.has(id))
}

// Whether a title's list was looked for as far as it goes, so that a chapter found past the links from now on is new. An
// address that did not answer, or a page that showed no more than the links for the first time, does not say so.
function isLooked(link: SourceLinkRecord, look: FurtherLook, read: FurtherRead, chapters: SourceChapter[]): boolean {
    if (wantsPage(link, look, chapters) || read.goesOn) return false
    if (look.page === "more" || (topOf(chapters, look) > read.links && !look.further.isPastData)) return true
    return read.address !== "gone" && !silenceOf(look) && (look.page === undefined || look.hasMissed)
}

// Keeps what the reading of a list showed, once the list is stored.
export async function noteLook(link: SourceLinkRecord, look: FurtherLook | undefined, chapters: SourceChapter[]) {
    if (!look?.read) return
    const { known = 0, read, further, seen, short, page } = look
    const now = Date.now()
    const reached = topOf(chapters, look) >= known
    const step = page === "more" ? "page" : read.step
    const partAt = step && reached && read.links >= 0 && read.links < known && now - (short[step] ?? 0) > DAY && step
    const isNew = !seen && reached && (read.links < known || !!further.isShort) && isLooked(link, look, read, chapters)
    const isBare = read.address === "nothing"
    const isMissed = read.address === "failed" || read.address === "gone" || isBare
    const isAnswered = read.address === "more" && look.address !== undefined
    const isDone = look.isWaiting && !page && !wantsPage(link, look, chapters)
    // A chapter came out among the links, so the next one can be past them.
    const isGrown = look.hasMissed && read.links > known
    if (!partAt && !isNew && !isMissed && !isAnswered && !isDone && !isGrown) return
    await changeState(state => {
        const key = keyOf(link)
        const own = (state.looks[key] ??= {})
        if (partAt) (state.short[link.sourceId] ??= {})[partAt] = now
        if (isNew) own.seen = true
        if (isDone) delete own.asked
        if (isGrown && own.page) own.page.misses = Math.min(own.page.misses, 1)
        const { misses = 0, failed } = own.address ?? {}
        if (failed && misses > 0 && (isBare || isAnswered)) siteWorks(state, key, "address")
        // One that answered costs a single request, so it never rests longer than two days. The first that did not
        // answer is no miss yet, so it is asked again in the next check.
        if (isBare) own.address = { at: now, misses: Math.min((failed ? 0 : misses) + 1, 2) }
        else if (isMissed)
            own.address = { at: now, misses: failed ? misses + 1 : read.address === "gone" ? 2 : 0, failed: true }
        else if (isAnswered) delete own.address
        return true
    }).catch(() => {})
}
