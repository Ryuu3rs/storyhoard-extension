import { db, type LibraryManga } from "../../core/db/database"
import { diag } from "../../core/log"
import { readCoverRechecks, updateCoverRechecks, type CoverRecheck } from "../../core/repositories/covers"
import { noteLinkDoubt, updateLinkDoubts } from "../../core/repositories/link-doubts"
import { isStillSample } from "../../core/sample-rows"
import { hasNoSite, workIdOfRowId } from "../../core/work-identity"
import { getAniListConfig } from "../anilist"
import { isAdultCoverFor, seriesInPlaceOf } from "../metadata"
import { whileBusy } from "../self-update"
import { isHostnameTitle } from "../sources"
import { downloadCover, writeCoverIfUnchanged } from "./cover-fill"
import { COVER_ANSWER_MS, isRecent } from "./cover-lookup"
import { isCatalogCoverUrl } from "./placeholder-covers"

// Up to 0.35.0 a title without a cover took that of whichever series AniList ranked first for its name, often another
// one. Such a cover loads like any other, so nothing asks for a better one. Here each is looked at again, once, and
// gives way only to the cover of a series that has the title's name, when its own is surely another. A wrong cover that
// stays is better than a right one that is lost.
//
// The same lookup linked titles to such a series. Nothing tells who chose a link, so it is only noted, for the title's own
// page to ask about (see link-doubts.ts), and only with an AniList account: without one a link does little.

// How many titles are looked at after a cover pass, and how long new looks begin. Each is a request to AniList, whose
// one queue a sync and the genres wait in too, so most of the time there is left to them.
export const COVER_RECHECKS_PER_PASS = 40
const BETWEEN_LOOKS_MS = 4000
const RECHECK_TIME_MS = 5 * 60_000
const MAX_FAILURES = 3

const ANILIST_COVER = /\/manga\/cover\/(?:[a-z]+\/)?[a-z]{0,3}(\d{1,9})(?:-[^/]*)?\.\w+$/i

// The AniList entry a cover is of, which its file is named after, also when it loads through weeb.ltd.
function entryOfCover(coverUrl: string | undefined): number | undefined {
    if (!coverUrl || !isCatalogCoverUrl(coverUrl)) return undefined
    const url = new URL(coverUrl)
    const inner = url.searchParams.get("u")
    const image = inner && URL.canParse(inner) ? new URL(inner) : url
    if (!/(?:^|\.)anilist\.co$/.test(image.hostname)) return undefined
    const id = ANILIST_COVER.exec(image.pathname)?.[1]
    return id === undefined ? undefined : Number(id)
}

const lookedUpAs = ({ title, anilistId }: LibraryManga) => `${anilistId} ${title}`

export const noteAdultSeries = (title: LibraryManga): Promise<void> =>
    updateCoverRechecks(rechecks => {
        rechecks[title.id] = { ...rechecks[title.id], adult: { at: Date.now(), of: lookedUpAs(title) } }
    })

// Whether the series found for a title without a cover was an adult one lately, which its catalog need not tell again.
export const isKnownAdult = (title: LibraryManga, adult: CoverRecheck["adult"]): boolean =>
    !title.nsfw && adult?.of === lookedUpAs(title) && isRecent(adult, Date.now())

// The reader linked the title to the series `from` again: it gets the cover of that one back in place of the one of `to`,
// which only came because the link was changed. The image comes with the next cover pass.
export async function takeCoverBack(
    mangaId: string,
    before: string | undefined,
    [from, to]: [number, number]
): Promise<void> {
    const title = await db.manga.get(mangaId)
    if (!title || !before || entryOfCover(before) !== from || entryOfCover(title.coverUrl) !== to) return
    const seen = { ...title, nsfw: title.nsfw, cachedAt: (await db.covers.get(mangaId))?.cachedAt }
    await writeCoverIfUnchanged(mangaId, seen, { coverUrl: before, image: null })
}

type ToCheck = { entry?: number | undefined; link?: number | undefined }

// The entry whose cover a title may have got by its name alone, and with `links` the one it may be linked to that way.
// Neither for one the reader picked in Discover, a search or their AniList list, even if the title is read on a site by
// now. The cover of the entry it is linked to stays as long as the link does.
function toCheck(title: LibraryManga, links: boolean): ToCheck {
    const { id, formerIds = [], anilistId, coverUrl } = title
    if (isStillSample(title) || hasNoSite(title) || workIdOfRowId(id) !== undefined || isHostnameTitle(title.title)) {
        return {}
    }
    const unlessPicked = (entry: number | undefined) =>
        [id, ...formerIds].includes(`anilist:manga:${entry}`) ? undefined : entry
    const entry = entryOfCover(coverUrl)
    return {
        entry: entry === anilistId ? undefined : unlessPicked(entry),
        link: links ? unlessPicked(anilistId) : undefined
    }
}

// The cover to take instead, "keep" when the one it has may be right, "unanswered" when its image did not come.
async function betterCover(coverUrl: string | undefined): Promise<CoverImage | "keep" | "unanswered"> {
    if (!coverUrl) return "keep"
    const blob = await downloadCover(coverUrl)
    if (blob === undefined) return "unanswered"
    return blob ? { coverUrl, image: { blob, fetchedFrom: coverUrl } } : "keep"
}
type CoverImage = { coverUrl: string; image: { blob: Blob; fetchedFrom: string } }

// What was found holds for the cover and the link the title had then. Another one, as from a restore or an older device,
// is looked at anew. So is a cover whose better one is adult, once the reader marks the title so.
function stillDue(
    last: CoverRecheck | undefined,
    { entry, link }: ToCheck,
    now: number,
    { nsfw }: LibraryManga
): ToCheck {
    const failedAt = last?.failedAt
    const isWaiting = failedAt !== undefined && now >= failedAt && now - failedAt < COVER_ANSWER_MS
    const isDone = (id: number | undefined, before: number | undefined) =>
        id === before && (failedAt === undefined || isWaiting)
    const isAllowed = last?.isAdult && nsfw
    return {
        entry: isDone(entry, last?.entry) && !isAllowed ? undefined : entry,
        link: isDone(link, last?.link) ? undefined : link
    }
}
const isAny = ({ entry, link }: ToCheck) => entry !== undefined || link !== undefined

async function recheckCatalogCovers(goesOn: () => void, stop: AbortSignal): Promise<void> {
    const stopped = new Promise<void>(resolve => stop.addEventListener("abort", () => resolve(), { once: true }))
    const startedAt = Date.now()
    const known = await readCoverRechecks()
    const links = Boolean((await getAniListConfig()).token)
    const library = await db.manga.toArray()
    const due = library.filter(title => isAny(stillDue(known[title.id], toCheck(title, links), startedAt, title)))
    const kept = new Set(library.map(title => title.id))
    await updateCoverRechecks(rechecks => {
        for (const id of Object.keys(rechecks)) if (!kept.has(id)) delete rechecks[id]
    })
    await updateLinkDoubts(({ titles }) => {
        for (const id of Object.keys(titles)) if (!kept.has(id)) delete titles[id]
    })
    if (due.length === 0) return
    // Those that got no answer go last, or they would hold up all the others. A title linked to another entry than its
    // cover is of is the likeliest to have a wrong one.
    const rank = (title: LibraryManga) =>
        (known[title.id]?.failedAt ? 3 : 0) +
        (toCheck(title, false).entry === undefined ? 2 : title.anilistId === undefined ? 1 : 0)
    due.sort((a, b) => rank(a) - rank(b))
    const note = (id: string, recheck: CoverRecheck) => updateCoverRechecks(rechecks => void (rechecks[id] = recheck))

    let failures = 0
    for (const [index, { id }] of due.slice(0, COVER_RECHECKS_PER_PASS).entries()) {
        if (index > 0) {
            await Promise.race([stopped, new Promise<void>(resolve => setTimeout(resolve, BETWEEN_LOOKS_MS))])
        }
        if (stop.aborted || Date.now() - startedAt > RECHECK_TIME_MS) return
        goesOn()
        const title = await db.manga.get(id)
        const checked = title && toCheck(title, links)
        if (!title || !checked) continue
        const { entry, link } = stillDue(known[id], checked, Date.now(), title)
        const ids = [...new Set([entry, link])].filter(held => held !== undefined)
        if (ids.length === 0) continue
        const seen = { ...title, nsfw: title.nsfw, cachedAt: (await db.covers.get(id))?.cachedAt }
        // What is known of a cover, such as that it waits for its better image, holds when only the link is looked at.
        const looked: CoverRecheck = {
            ...(entry === undefined && checked.entry !== undefined ? known[id] : {}),
            ...checked,
            link: checked.link ?? known[id]?.link,
            adult: known[id]?.adult
        }
        try {
            const found = await seriesInPlaceOf(ids, title)
            failures = 0
            const linked = found?.others.find(other => other.id === link)
            const { anilistId: to, title: name = title.title } = found?.better ?? {}
            if (linked && to !== undefined) {
                await noteLinkDoubt(id, { name: title.title, from: linked, to: { id: to, title: name } })
            }
            const isOther = found?.others.some(other => other.id === entry)
            if (isOther && isAdultCoverFor(title, found!.better)) {
                await note(id, { ...looked, isAdult: true })
                continue
            }
            const better = await betterCover(isOther ? found?.better.coverUrl : undefined)
            if (better === "unanswered") {
                await note(id, { ...looked, failedAt: Date.now() })
            } else if (better === "keep") {
                await note(id, looked)
            } else if (await writeCoverIfUnchanged(id, seen, better)) {
                await note(id, { ...looked, entry: entryOfCover(better.coverUrl) ?? entry })
                diag.info("cover-backfill", `cover of another series replaced for ${title.sourceId}`, { mangaId: id })
            }
        } catch {
            await note(id, { ...looked, failedAt: Date.now() })
            failures += 1
            if (failures === MAX_FAILURES) return
        }
    }
}

let recheck: Promise<void> | undefined
let stopping: AbortController | undefined

// Nobody waits for it: it takes minutes, and every cover it writes is told as any other change.
export function startCoverRecheck(): void {
    if (recheck) return
    const { signal } = (stopping = new AbortController())
    recheck = whileBusy(goesOn => recheckCatalogCovers(goesOn, signal))
        .catch((error: unknown) => {
            diag.warn("cover-backfill", "looking at old covers again failed", { message: String(error) })
        })
        .finally(() => {
            recheck = undefined
        })
}

// Tells whether it still runs. The titles that are left come with the next cover pass.
export function abortCoverRecheck(): boolean {
    if (recheck) stopping?.abort()
    return recheck !== undefined
}

export const coverRecheckSettled = async (): Promise<void> => await recheck
