import { db, type LibraryManga } from "../../core/db/database"
import { diag } from "../../core/log"
import { readCoverRechecks, updateCoverRechecks, type CoverRecheck } from "../../core/repositories/covers"
import { isStillSample } from "../../core/sample-rows"
import { hasNoSite, workIdOfRowId } from "../../core/work-identity"
import { seriesInPlaceOf } from "../metadata"
import { whileBusy } from "../self-update"
import { isHostnameTitle } from "../sources"
import { downloadCover, writeCoverIfUnchanged } from "./cover-fill"
import { COVER_ANSWER_MS } from "./cover-lookup"
import { isCatalogCoverUrl } from "./placeholder-covers"

// Up to 0.35.0 a title without a cover took that of whichever series AniList ranked first for its name, often another
// one. Such a cover loads like any other, so nothing asks for a better one. Here each is looked at again, once, and
// gives way only to the cover of a series that has the title's name, when its own is surely another. A wrong cover that
// stays is better than a right one that is lost.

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

// The entry whose cover a title may have got by its name alone. Not for a title that is linked to that entry, nor for one
// the reader picked in Discover, a search or their AniList list, even if it is read on a site by now: that one came with
// its cover.
function entryToCheck(title: LibraryManga): number | undefined {
    if (hasNoSite(title) || workIdOfRowId(title.id) !== undefined || isHostnameTitle(title.title)) return undefined
    const entry = entryOfCover(title.coverUrl)
    const isPicked = [title.id, ...(title.formerIds ?? [])].includes(`anilist:manga:${entry}`)
    return isPicked || title.anilistId === entry ? undefined : entry
}

// The cover to take instead, "keep" when the one it has may be right, "unanswered" when its image did not come. Throws
// when AniList did not answer.
async function betterCover(title: LibraryManga, entry: number): Promise<CoverImage | "keep" | "unanswered"> {
    const coverUrl = (await seriesInPlaceOf(entry, title))?.coverUrl
    if (!coverUrl) return "keep"
    const blob = await downloadCover(coverUrl)
    if (blob === undefined) return "unanswered"
    return blob ? { coverUrl, image: { blob, fetchedFrom: coverUrl } } : "keep"
}
type CoverImage = { coverUrl: string; image: { blob: Blob; fetchedFrom: string } }

// What was found holds for the cover the title had then. Another one, as from a restore or an older device, is looked at
// anew.
function isDue(last: CoverRecheck | undefined, entry: number, now: number): boolean {
    if (last?.entry !== entry) return true
    const { failedAt } = last
    return failedAt !== undefined && !(now >= failedAt && now - failedAt < COVER_ANSWER_MS)
}

async function recheckCatalogCovers(goesOn: () => void, stop: AbortSignal): Promise<void> {
    const stopped = new Promise<void>(resolve => stop.addEventListener("abort", () => resolve(), { once: true }))
    const startedAt = Date.now()
    const known = await readCoverRechecks()
    const library = await db.manga.toArray()
    const due = library.filter(title => {
        const entry = isStillSample(title) ? undefined : entryToCheck(title)
        return entry !== undefined && isDue(known[title.id], entry, startedAt)
    })
    if (due.length === 0) return
    // Those that got no answer go last, or they would hold up all the others. A title linked to another entry than its
    // cover is of is the likeliest to have a wrong one.
    const rank = ({ id, anilistId }: LibraryManga) => (known[id]?.failedAt ? 2 : 0) + (anilistId === undefined ? 1 : 0)
    due.sort((a, b) => rank(a) - rank(b))
    const kept = new Set(library.map(title => title.id))
    await updateCoverRechecks(rechecks => {
        for (const id of Object.keys(rechecks)) if (!kept.has(id)) delete rechecks[id]
    })
    const note = (id: string, recheck: CoverRecheck) => updateCoverRechecks(rechecks => void (rechecks[id] = recheck))

    let failures = 0
    for (const [index, { id }] of due.slice(0, COVER_RECHECKS_PER_PASS).entries()) {
        if (index > 0) {
            await Promise.race([stopped, new Promise<void>(resolve => setTimeout(resolve, BETWEEN_LOOKS_MS))])
        }
        if (stop.aborted || Date.now() - startedAt > RECHECK_TIME_MS) return
        goesOn()
        const title = await db.manga.get(id)
        const entry = title && entryToCheck(title)
        if (!title || entry === undefined) continue
        const { coverUrl, sourceId } = title
        const seen = { coverUrl, sourceId, title: title.title, cachedAt: (await db.covers.get(id))?.cachedAt }
        try {
            const better = await betterCover(title, entry)
            failures = 0
            if (better === "unanswered") {
                await note(id, { entry, failedAt: Date.now() })
            } else if (better === "keep") {
                await note(id, { entry })
            } else if (await writeCoverIfUnchanged(id, seen, better)) {
                await note(id, { entry: entryOfCover(better.coverUrl) ?? entry })
                diag.info("cover-backfill", `cover of another series replaced for ${sourceId}`, { mangaId: id })
            }
        } catch {
            await note(id, { entry, failedAt: Date.now() })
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
