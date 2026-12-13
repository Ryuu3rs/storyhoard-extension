import { db } from "../../core/db/database"
import { isPlaceholderCoverUrl, isPublicCoverUrl } from "../../core/cover-url"
import { cacheCover, rememberStandInCover, standInCovers } from "../../core/repositories/covers"
import { fillCover } from "../../core/repositories/titles"
import { fetchCoverBlob } from "./covers"
import { proxiedCoverUrl } from "./cover-crossorigin"
import { isCatalogCoverUrl, sharedWithAnotherWork, type CoverRow } from "./placeholder-covers"

// Whether a cover address found for a title is a picture its site shows for any title (a logo, a share card): one
// another work here already has, or one found out to be that before. It is remembered, because once no title holds
// it nothing else tells, and the next look would save it again.
export async function isStandInCover(
    title: CoverRow,
    coverUrl: string,
    library: () => Promise<readonly CoverRow[]>
): Promise<boolean> {
    if (isCatalogCoverUrl(coverUrl)) return false
    if ((await standInCovers()).has(coverUrl)) return true
    if (!sharedWithAnotherWork(title, coverUrl, await library())) return false
    await rememberStandInCover(coverUrl)
    return true
}

// Whether a cover found for a title may be written to it: only a title without a cover takes one, so a cover
// already there, from a catalog or another device, is never traded for the page's picture.
export async function mayFillCover(mangaId: string, coverUrl: string): Promise<boolean> {
    if (!isPublicCoverUrl(coverUrl) || isPlaceholderCoverUrl(coverUrl)) return false
    const row = await db.manga.get(mangaId)
    if (!row || row.coverUrl) return false
    return !(await isStandInCover(row, coverUrl, () => db.manga.toArray()))
}

// Saves the image at a title's cover address, unless the address changed while it was downloading. An image that
// cannot be downloaded leaves the saved one as it is.
export async function saveCoverImage(mangaId: string, coverUrl: string): Promise<void> {
    const blob = await fetchCoverBlob(proxiedCoverUrl(coverUrl))
    if (blob && (await db.manga.get(mangaId))?.coverUrl === coverUrl) await cacheCover(mangaId, blob, coverUrl)
}

export async function fillMissingCover(mangaId: string, coverUrl: string): Promise<void> {
    if (!(await mayFillCover(mangaId, coverUrl)) || !(await fillCover(mangaId, coverUrl))) return
    await saveCoverImage(mangaId, coverUrl)
}

// Whether the extension may download from this address's host. A cover on a site's image host is often readable by
// <img> only: the site was added by its own host, and no further access is asked for.
export async function canReadCoverHost(coverUrl: string): Promise<boolean> {
    try {
        return await browser.permissions.contains({ origins: [`https://${new URL(coverUrl).hostname}/*`] })
    } catch {
        return true
    }
}
