import { db, type LibraryManga } from "../../core/db/database"
import { isPlaceholderCoverUrl, isPublicCoverUrl } from "../../core/cover-url"
import { cacheCover, readCoverLookups } from "../../core/repositories/covers"
import { fillCover } from "../../core/repositories/titles"
import { fetchCoverBlob } from "./covers"
import { proxiedCoverUrl } from "./cover-crossorigin"
import { lastSiteCover, noteSiteCover, siteCoverOf, type SiteTitle } from "./cover-lookup"
import { holdersOfImage, includesAnotherWork, isCatalogCoverUrl } from "./placeholder-covers"

// Whether a cover address a site names for a title is a picture it shows for any title (a logo, a share card):
// another work in the library has it as its cover, or its series page named it too. Judged from the library as it
// is now, so a real cover is free again once the other title is gone.
export async function isSharedCover(
    title: LibraryManga,
    coverUrl: string,
    library: () => Promise<readonly LibraryManga[]>
): Promise<boolean> {
    if (isCatalogCoverUrl(coverUrl)) return false
    const lookups = await readCoverLookups()
    const holders = (await library()).filter(
        row => row.id !== title.id && (row.coverUrl === coverUrl || lastSiteCover(lookups, row)?.url === coverUrl)
    )
    return includesAnotherWork(title, holders)
}

// The titles whose cover the series page of another work names too. Alone in having it, such a title keeps it until
// something better loads: it may be the one the picture belongs to.
export async function suspectCoverIds(rows: readonly LibraryManga[]): Promise<Set<string>> {
    const lookups = await readCoverLookups()
    const namedBy = new Map<string, LibraryManga[]>()
    for (const row of rows) {
        const url = lastSiteCover(lookups, row)?.url
        if (url !== undefined) namedBy.set(url, [...(namedBy.get(url) ?? []), row])
    }
    const suspects = rows.filter(row => {
        if (!row.coverUrl || isCatalogCoverUrl(row.coverUrl)) return false
        return includesAnotherWork(
            row,
            (namedBy.get(row.coverUrl) ?? []).filter(other => other.id !== row.id)
        )
    })
    return new Set(suspects.map(row => row.id))
}

// Whether a cover found for a title may be written to it: only a title without a cover takes one, so a cover
// already there, from a catalog or another device, is never traded for the page's picture.
export async function mayFillCover(mangaId: string, coverUrl: string): Promise<boolean> {
    if (!isPublicCoverUrl(coverUrl) || isPlaceholderCoverUrl(coverUrl)) return false
    const row = await db.manga.get(mangaId)
    if (!row || row.coverUrl) return false
    return !(await isSharedCover(row, coverUrl, () => db.manga.toArray()))
}

// Saves the image at a title's cover address, unless the address changed while it was downloading. An image that
// cannot be downloaded leaves the saved one as it is.
export async function saveCoverImage(mangaId: string, coverUrl: string): Promise<void> {
    const blob = await downloadCover(coverUrl)
    if (blob) await cacheIfCurrent(mangaId, coverUrl, blob)
}

async function cacheIfCurrent(mangaId: string, coverUrl: string, blob: Blob): Promise<void> {
    if ((await db.manga.get(mangaId))?.coverUrl === coverUrl) await cacheCover(mangaId, blob, coverUrl)
}

export async function fillMissingCover(mangaId: string, coverUrl: string): Promise<void> {
    if (!(await mayFillCover(mangaId, coverUrl))) return
    const blob = await downloadCover(coverUrl)
    // A logo whose address changes on every page is told by its image.
    if (blob && !isCatalogCoverUrl(coverUrl) && (await isAnotherWorksImage(mangaId, blob))) return
    if ((await fillCover(mangaId, coverUrl)) && blob) await cacheIfCurrent(mangaId, coverUrl, blob)
}

async function isAnotherWorksImage(mangaId: string, blob: Blob): Promise<boolean> {
    const sameSize = await db.covers
        .filter(cover => cover.mangaId !== mangaId && cover.blob.size === blob.size)
        .toArray()
    const same = await holdersOfImage(blob, sameSize)
    if (same.length === 0) return false
    const title = await db.manga.get(mangaId)
    const holders = (await db.manga.bulkGet(same.map(cover => cover.mangaId))).filter(row => row !== undefined)
    return title !== undefined && includesAnotherWork(title, holders)
}

// Looks up and fills the cover of a title that has none, asking its site no more often than siteCoverOf allows.
export async function findMissingCover(mangaId: string, title: SiteTitle): Promise<void> {
    const row = await db.manga.get(mangaId)
    if (!row || row.coverUrl) return
    const found = await siteCoverOf(title)
    if (found?.url) await fillMissingCover(mangaId, found.url)
}

// For a series page read for another reason: what it said about the cover counts as the site's answer.
export async function takeSiteCover(mangaId: string, title: SiteTitle, coverUrl: string | undefined): Promise<void> {
    await noteSiteCover(title, coverUrl)
    if (coverUrl) await fillMissingCover(mangaId, coverUrl)
}

// A cover on a site's image host is often readable by <img> only: the site was added by its own host, and no
// further access is asked for. Nothing is downloaded from such a host.
export async function canReadCoverHost(coverUrl: string): Promise<boolean> {
    const address = proxiedCoverUrl(coverUrl)
    if (isCatalogCoverUrl(address)) return true
    try {
        const { hostname } = new URL(address)
        return await browser.permissions.contains({ origins: [`https://${hostname}/*`] })
    } catch {
        return true
    }
}

export async function downloadCover(coverUrl: string): Promise<Blob | undefined> {
    return (await canReadCoverHost(coverUrl)) ? await fetchCoverBlob(proxiedCoverUrl(coverUrl)) : undefined
}
