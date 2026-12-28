import { isOnSameSite } from "@amr/source-sdk"
import { sourceRegistry } from "@amr/sources"
import { db, type LibraryManga } from "../../core/db/database"
import { isPlaceholderCoverUrl, isPublicCoverUrl } from "../../core/cover-url"
import { cacheCover, readCoverLookups } from "../../core/repositories/covers"
import { fillCover } from "../../core/repositories/titles"
import { fetchCoverBlob } from "./covers"
import { proxiedCoverUrl } from "./cover-crossorigin"
import {
    isRefusedSiteCover,
    lastSiteCover,
    noteSiteCover,
    refuseSiteCover,
    siteCoverOf,
    type SiteTitle
} from "./cover-lookup"
import {
    CoverAddresses,
    coversNamedForOthers,
    holdersOfImage,
    includesAnotherWork,
    isCatalogCoverUrl
} from "./placeholder-covers"

// What the covers of `titles` and the last answers of their series pages say about each address.
export async function coverAddresses(titles: readonly LibraryManga[]): Promise<CoverAddresses> {
    const lookups = await readCoverLookups()
    return new CoverAddresses(titles, title => lastSiteCover(lookups, title as LibraryManga)?.url)
}

// The titles whose cover the series page of another work names too. Alone in having it, such a title keeps it until
// something better loads: it may be the one the picture belongs to.
export async function suspectCoverIds(rows: readonly LibraryManga[]): Promise<Set<string>> {
    const lookups = await readCoverLookups()
    return new Set(coversNamedForOthers(rows, row => lastSiteCover(lookups, row)?.url).map(row => row.id))
}

// Whether a cover's host belongs to the site the title is on, so that the site vouches for it.
export function isOnTitleSite(title: LibraryManga, coverUrl: string): boolean {
    const hosts = [title.mangaUrl, title.sourceUrl].flatMap(address => {
        try {
            return address ? [new URL(address).hostname] : []
        } catch {
            return []
        }
    })
    hosts.push(...(sourceRegistry.get(title.sourceId)?.manifest.domains ?? []))
    const { hostname } = new URL(coverUrl)
    return hosts.some(host => isOnSameSite(hostname, host))
}

// Whether two addresses look like one picture of the title's site. Some sites name another of their image hosts, or
// another query, each time the page is read.
export function isSiteMirror(title: LibraryManga, coverUrl: string, other: string): boolean {
    return (
        new URL(coverUrl).pathname === new URL(other).pathname &&
        isOnTitleSite(title, coverUrl) &&
        isOnTitleSite(title, other)
    )
}

// Whether a cover found for a title may be written to it: only a title without a cover takes one, so a cover
// already there, from a catalog or another device, is never traded for the page's picture.
export async function mayFillCover(mangaId: string, coverUrl: string): Promise<boolean> {
    if (!isPublicCoverUrl(coverUrl) || isPlaceholderCoverUrl(coverUrl)) return false
    const row = await db.manga.get(mangaId)
    if (!row || row.coverUrl) return false
    return !(await coverAddresses(await db.manga.toArray())).isShared(row, coverUrl)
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

async function fillMissingCover(mangaId: string, title: SiteTitle, coverUrl: string): Promise<void> {
    if (!(await mayFillCover(mangaId, coverUrl))) return
    const blob = await downloadCover(coverUrl)
    // A logo whose address changes on every page is told by its image.
    if (blob && !isCatalogCoverUrl(coverUrl) && (await isAnotherWorksImage(mangaId, blob))) {
        await refuseSiteCover(title, coverUrl)
        return
    }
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

// Looks up and fills the cover of a title that has none, asking its site no more often than siteCoverOf allows. The
// answer is whether the title still waits for its site.
export async function findMissingCover(mangaId: string, title: SiteTitle): Promise<boolean> {
    const row = await db.manga.get(mangaId)
    if (!row || row.coverUrl) return false
    const found = await siteCoverOf(title)
    if (found?.waitsUntil !== undefined) return true
    if (found?.url && !found.refused) await fillMissingCover(mangaId, title, found.url)
    return false
}

// For a series page read for another reason: what it said about the cover counts as the site's answer.
export async function takeSiteCover(mangaId: string, title: SiteTitle, coverUrl: string | undefined): Promise<void> {
    if (coverUrl && (await isRefusedSiteCover(title, coverUrl))) return
    await noteSiteCover(title, coverUrl)
    if (coverUrl) await fillMissingCover(mangaId, title, coverUrl)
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

// Loaded through weeb.ltd, which answers 404 also when the cover's own host is only down.
export function isRoutedCover(coverUrl: string): boolean {
    return proxiedCoverUrl(coverUrl) !== coverUrl
}

// null when its host says the cover is gone.
export async function downloadCover(coverUrl: string): Promise<Blob | null | undefined> {
    return (await canReadCoverHost(coverUrl)) ? await fetchCoverBlob(proxiedCoverUrl(coverUrl)) : undefined
}
