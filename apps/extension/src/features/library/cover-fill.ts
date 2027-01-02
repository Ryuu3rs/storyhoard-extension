import { isOnSameSite } from "@amr/source-sdk"
import { sourceRegistry } from "@amr/sources"
import { db, type LibraryManga } from "../../core/db/database"
import { isPersonalUrl, isPlaceholderCoverUrl, isPublicCoverUrl } from "../../core/cover-url"
import { cacheCover, dropCachedCover, dropPlaceholderCover, readCoverLookups } from "../../core/repositories/covers"
import { isStillSample } from "../../core/sample-rows"
import { fillCover, setCover } from "../../core/repositories/titles"
import { fetchCoverBlob } from "./covers"
import { proxiedCoverUrl } from "./cover-crossorigin"
import {
    isRefusedPageCover,
    isRefusedSiteCover,
    lastSiteCover,
    loadedAgain,
    noteSiteCover,
    refusePageCover,
    refuseSiteCover,
    remembersCover,
    siteCoverOf,
    tookSiteCover,
    wasGoneBefore,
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
    const row = await db.manga.get(mangaId)
    return row !== undefined && !row.coverUrl && (await mayBeCoverOf(row, coverUrl))
}

async function mayBeCoverOf(title: LibraryManga, coverUrl: string): Promise<boolean> {
    if (!isPublicCoverUrl(coverUrl) || isPlaceholderCoverUrl(coverUrl)) return false
    return !(await coverAddresses(await db.manga.toArray())).isShared(title, coverUrl)
}

// The image at an address the title's site named: "refused" when it cannot be the title's cover, no blob when it cannot
// be downloaded from here.
async function siteCoverImage(title: LibraryManga, coverUrl: string): Promise<Blob | null | undefined | "refused"> {
    if (!(await mayBeCoverOf(title, coverUrl))) return "refused"
    const blob = await downloadCover(coverUrl)
    // A logo whose address changes on every page is told by its image.
    if (blob && !isCatalogCoverUrl(coverUrl) && (await isAnotherWorksImage(title.id, blob))) {
        await refuseSiteCover(title, coverUrl)
        return "refused"
    }
    return blob
}

// `title` where the cover goes by that name and by the link the title has with it. `nsfw`: an adult cover is only for a
// title that is still marked so.
export type CoverSnapshot = {
    coverUrl?: string | undefined
    sourceId: string
    cachedAt: number | undefined
    nsfw: boolean | undefined
    title?: string
    anilistId?: number | undefined
}

// "drop" clears both the address and the image. Otherwise an absent key leaves that part alone and a
// null image deletes the cached one.
export type CoverWrite = "drop" | { coverUrl?: string; image?: { blob: Blob; fetchedFrom: string } | null }

// Finding a cover takes seconds on the network. Capture or a source change can save a real cover meanwhile,
// so a write only lands while the row still holds what the search started from.
// The database helpers below join this transaction, so the check and the write cannot interleave.
export async function writeCoverIfUnchanged(mangaId: string, seen: CoverSnapshot, write: CoverWrite): Promise<boolean> {
    return db.transaction("rw", [db.manga, db.covers], async () => {
        const row = await db.manga.get(mangaId)
        const cover = await db.covers.get(mangaId)
        if (
            !row ||
            row.coverUrl !== seen.coverUrl ||
            row.sourceId !== seen.sourceId ||
            row.nsfw !== seen.nsfw ||
            (seen.title !== undefined && (row.title !== seen.title || row.anilistId !== seen.anilistId)) ||
            cover?.cachedAt !== seen.cachedAt
        ) {
            return false
        }
        if (write === "drop") {
            await dropPlaceholderCover(mangaId)
            return true
        }
        if (write.coverUrl !== undefined) await setCover(mangaId, write.coverUrl)
        if (write.image === null) await dropCachedCover(mangaId)
        else if (write.image) await cacheCover(mangaId, write.image.blob, write.image.fetchedFrom)
        return true
    })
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
    const row = await db.manga.get(mangaId)
    if (!row || row.coverUrl) return
    const blob = await siteCoverImage(row, coverUrl)
    if (blob === "refused") return
    // Gone at its host: a title without a cover can still get one from a catalog.
    if (blob === null && !isRoutedCover(coverUrl)) return await refuseSiteCover(title, coverUrl)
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

// Whether a title may take the cover its own page shows in the reader's tab, which is past any bot check: when it has
// none, or one of the same site that has not loaded on this device. A cover from anywhere else stays, and so does one on
// a host this device cannot read, as it may well load on the pages.
export async function wantsPageCover(title: LibraryManga): Promise<boolean> {
    const { coverUrl } = title
    if (isStillSample(title)) return false
    if (!coverUrl) return true
    if (!isPublicCoverUrl(coverUrl) || isCatalogCoverUrl(coverUrl) || !isOnTitleSite(title, coverUrl)) return false
    if (!remembersCover(title) || (await db.covers.get(title.id)) || !(await canReadCoverHost(coverUrl))) return false
    return lastSiteCover(await readCoverLookups(), title)?.took === undefined
}

// Whether a picture of a title's page is worth a look at all.
export async function mayBePageCover(title: LibraryManga, coverUrl: string): Promise<boolean> {
    if (!isPublicCoverUrl(coverUrl) || isPersonalUrl(coverUrl)) return false
    return !(await isRefusedPageCover(title, coverUrl)) && !(await isRefusedSiteCover(title, coverUrl))
}

// Gives a title the cover its page shows. One it has already is replaced only when its host says on two days
// that it is gone, by a picture that was downloaded here, and once per device: two devices that are shown different
// pictures would trade them forever.
export async function takePageCover(mangaId: string, coverUrl: string): Promise<boolean> {
    const title = await db.manga.get(mangaId)
    if (!title || !(await wantsPageCover(title)) || !(await mayBePageCover(title, coverUrl))) return false
    const held = title.coverUrl
    const { sourceId, nsfw } = title
    const seen = { coverUrl: held, sourceId, nsfw, cachedAt: (await db.covers.get(mangaId))?.cachedAt }
    if (held) {
        const image = await downloadCover(held)
        if (image) {
            await cacheIfCurrent(mangaId, held, image)
            await loadedAgain(title)
            return false
        }
        if (image === undefined || isRoutedCover(held) || !(await wasGoneBefore(title, held))) {
            await refusePageCover(title, coverUrl)
            return false
        }
    }
    const blob = await siteCoverImage(title, coverUrl)
    const isGone = blob === null && !isRoutedCover(coverUrl)
    if (blob === "refused" || isGone || (held && !blob)) {
        await refusePageCover(title, coverUrl)
        return false
    }
    const write = { coverUrl, ...(blob ? { image: { blob, fetchedFrom: coverUrl } } : {}) }
    if (!(await writeCoverIfUnchanged(mangaId, seen, write))) return false
    await noteSiteCover(title, coverUrl, { isFromTab: true })
    await tookSiteCover(title, coverUrl)
    return true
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
