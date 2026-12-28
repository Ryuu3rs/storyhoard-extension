import { db, type LibraryManga } from "../../core/db/database"
import { diag } from "../../core/log"
import { readCoverRechecks, updateCoverRechecks } from "../../core/repositories/covers"
import { hasNoSite, workIdOfRowId } from "../../core/work-identity"
import { compareEntries } from "../metadata"
import { isHostnameTitle } from "../sources"
import { downloadCover, siteCoverImage, writeCoverIfUnchanged } from "./cover-fill"
import { COVER_ANSWER_MS, siteCoverOf, tookSiteCover } from "./cover-lookup"
import { isCatalogCoverUrl } from "./placeholder-covers"

// Up to 0.35.0 a title without a cover took that of whichever series AniList ranked first for its name, often another
// one. Such a cover loads like any other, so nothing asks for a better one. Here each is looked at again, once per
// title and device, and gives way only to a cover that is known to be the title's.

// How many titles a cover pass looks at, and how long it begins new looks: each is a request to AniList, which waits its
// turn among all others there.
export const COVER_RECHECKS_PER_PASS = 40
const RECHECK_TIME_MS = 60_000
const MAX_FAILURES = 3

const ANILIST_COVER = /\/manga\/cover\/(?:[a-z]+\/)?[a-z]{0,3}(\d{1,9})(?:-[^/]*)?\.\w+$/i

// The AniList entry a cover is of, which its file is named after, also when it loads through weeb.ltd.
export function entryOfCover(coverUrl: string | undefined): number | undefined {
    if (!coverUrl || !isCatalogCoverUrl(coverUrl)) return undefined
    const url = new URL(coverUrl)
    const inner = url.searchParams.get("u")
    const image = inner && URL.canParse(inner) ? new URL(inner) : url
    if (!/(?:^|\.)anilist\.co$/.test(image.hostname)) return undefined
    const id = ANILIST_COVER.exec(image.pathname)?.[1]
    return id === undefined ? undefined : Number(id)
}

// The entry whose cover a title may have got by its name alone. Not for a title the reader picked in Discover, a search
// or their AniList list, even if it is read on a site by now: that one came with its cover.
function entryToCheck(title: LibraryManga): number | undefined {
    if (hasNoSite(title) || workIdOfRowId(title.id) !== undefined || isHostnameTitle(title.title)) return undefined
    const entry = entryOfCover(title.coverUrl)
    const isPicked = [title.id, ...(title.formerIds ?? [])].includes(`anilist:manga:${entry}`)
    return isPicked ? undefined : entry
}

type Found = { coverUrl: string; image: Blob; isFromSite?: true }

// "keep" when nothing shows that another cover is the right one, "unanswered" when a lookup said nothing. Throws when
// AniList was the one that did not answer.
async function betterCover(title: LibraryManga, entry: number): Promise<Found | "keep" | "unanswered"> {
    const { named, held } = await compareEntries(title.title, entry)
    const names = [title.title, title.displayTitle].filter(name => name !== undefined)
    if (!held || names.some(held.isNamed)) return "keep"
    if (named) {
        if (!named.coverUrl) return "keep"
        const image = await downloadCover(named.coverUrl)
        if (image === null) return "keep"
        return image ? { coverUrl: named.coverUrl, image } : "unanswered"
    }
    // That no entry has the name proves nothing: a series goes by many. The cover is taken for another series' only when
    // that one's names are nothing like the title's and the title is not linked to it, and then the site has to name one.
    if (title.anilistId === entry || names.some(held.isNamedNearly)) return "keep"
    const site = await siteCoverOf(title)
    if (!site || site.waitsUntil !== undefined) return "unanswered"
    // One it was given before was changed on another device since.
    if (!site.url || site.refused || site.url === site.took) return "keep"
    const image = await siteCoverImage(title, site.url)
    if (image === undefined) return "unanswered"
    if (image === null || image === "refused" || !(await isPortrait(image))) return "keep"
    return { coverUrl: site.url, image, isFromSite: true }
}

async function isPortrait(image: Blob): Promise<boolean> {
    try {
        const bitmap = await createImageBitmap(image)
        const { width, height } = bitmap
        bitmap.close()
        return width >= 120 && height >= width * 1.2 && height <= width * 2
    } catch {
        return false
    }
}

const isDue = (lookedAt: number | undefined, now: number): boolean =>
    lookedAt === undefined || (lookedAt > 0 && !(now >= lookedAt && now - lookedAt < COVER_ANSWER_MS))

// Tells how many covers were replaced.
export async function recheckCatalogCovers(library: readonly LibraryManga[]): Promise<number> {
    const startedAt = Date.now()
    const known = await readCoverRechecks()
    const due = library.filter(title => isDue(known[title.id], startedAt) && entryToCheck(title) !== undefined)
    if (due.length === 0) return 0
    // Those that got no answer go last, or they would hold up all the others. A cover of another entry than the title is
    // linked to is the likeliest to be wrong.
    const rank = (title: LibraryManga) =>
        (known[title.id] ? 2 : 0) + (title.anilistId === entryToCheck(title) || title.anilistId === undefined ? 1 : 0)
    due.sort((a, b) => rank(a) - rank(b))
    const kept = new Set(library.map(title => title.id))
    await updateCoverRechecks(rechecks => {
        for (const id of Object.keys(rechecks)) if (!kept.has(id)) delete rechecks[id]
    })
    const note = (id: string, at: number) => updateCoverRechecks(rechecks => void (rechecks[id] = at))

    let replaced = 0
    let failures = 0
    for (const { id } of due.slice(0, COVER_RECHECKS_PER_PASS)) {
        if (failures >= MAX_FAILURES || Date.now() - startedAt > RECHECK_TIME_MS) break
        const title = await db.manga.get(id)
        const entry = title && entryToCheck(title)
        if (!title || entry === undefined) continue
        const { coverUrl, sourceId } = title
        const seen = { coverUrl, sourceId, cachedAt: (await db.covers.get(id))?.cachedAt }
        let found: Awaited<ReturnType<typeof betterCover>>
        try {
            found = await betterCover(title, entry)
            failures = 0
        } catch {
            found = "unanswered"
            failures += 1
        }
        if (typeof found === "object") {
            const write = { coverUrl: found.coverUrl, image: { blob: found.image, fetchedFrom: found.coverUrl } }
            if (!(await writeCoverIfUnchanged(id, seen, write))) continue
            if (found.isFromSite) await tookSiteCover(title, found.coverUrl)
            replaced += 1
            diag.info("cover-backfill", `cover of another series replaced for ${sourceId}`, { mangaId: id })
        }
        await note(id, found === "unanswered" ? Date.now() : 0)
    }
    return replaced
}
