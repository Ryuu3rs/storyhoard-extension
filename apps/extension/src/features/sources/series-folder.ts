import {
    createSiteAdapter,
    foldersOfSite,
    isBehindSeries,
    isNamedLikeAFolder,
    isPieceOfSeries,
    volumeFolderIn,
    withOwnVolumes,
    type SiteAdapter,
    type SiteProfile
} from "@amr/source-engine"
import { halfNamedBy } from "../../core/chapter-number"
import { db } from "../../core/db/database"
import { isOwnPiece } from "./detected-site"

// Sites of a release up to 0.35.3 with a series among their folders ("/read/lantern/{slug}"): it took the volume or
// language behind the series for the name. By site and address of the series, that folder.
const foldersTakenForSeries = new Map<string, { folder: string; hasOldNames: boolean }>()
const keyOf = ({ id, series }: SiteProfile): string => `${id} ${series.urlTemplate}`

export const folderTakenForSeries = (site: SiteProfile): string | undefined =>
    foldersTakenForSeries.get(keyOf(site))?.folder

// By site, the series that count from 1 again in every volume. Each volume of those is a title of its own, as its
// chapters would take the place of the ones of another.
const seriesInVolumes = new Map<string, Set<string>>()

// How a site is read, by its stored profile. others: chapter patterns the site has besides the profile's own.
export function siteAdapterOf(site: SiteProfile, others: readonly string[] = []): SiteAdapter {
    const { folder: behind, hasOldNames = true } = foldersTakenForSeries.get(keyOf(site)) ?? {}
    return withOwnVolumes(
        createSiteAdapter(site, { behind, hasOldNames, others, halfNamedBy }),
        series => seriesInVolumes.get(site.id)?.has(series) === true
    )
}

const noteSeriesInVolumes = (sourceId: string, series: string) =>
    seriesInVolumes.set(sourceId, (seriesInVolumes.get(sourceId) ?? new Set()).add(series))

// A title that is one volume of its series tells that by itself. Returns whether it is one.
export function noteOwnVolume(
    sourceId: string,
    title: { sourceMangaId?: string | undefined; mangaUrl?: string | undefined }
): boolean {
    const id = isOwnPiece(title) ? title.sourceMangaId! : ""
    const at = id.search(/-(?:v|vol|volume)[-_.]?\d{1,4}$/i)
    if (at > 0) noteSeriesInVolumes(sourceId, id.slice(0, at))
    return at > 0
}

// Told from the titles the library has for volumes of the site, under any of these ids of it: what was read of a volume
// comes after what was read of the ones in front, unless the series counts from 1 again.
export async function noteOwnVolumes(
    siteId: string,
    sourceIds: readonly string[],
    siteReader: () => SiteAdapter | undefined
): Promise<void> {
    const keys = await db.manga.where("sourceId").anyOf(sourceIds).primaryKeys()
    const volumes = await db.manga.bulkGet(keys.filter(key => /(?:v|vol|volume)[-_.]?\d{1,4}$/i.test(key)))
    const titles = volumes.flatMap(title => (title && !noteOwnVolume(siteId, title) ? [title] : []))
    const site = titles.length > 1 ? siteReader() : undefined
    if (!site?.seriesAt) return
    // By series and volume, the first and last number read.
    const read = new Map<string, Map<number, [number, number]>>()
    for (const { id, mangaUrl = "", lastReadChapterNumber = NaN } of titles) {
        const rows = await db.chapters.where("mangaId").equals(id).toArray()
        for (const { url, sortKey } of rows.length ? rows : [{ url: mangaUrl, sortKey: lastReadChapterNumber }]) {
            const volume = Number(/\d+$/.exec(volumeFolderIn(url) ?? "")?.[0])
            const series = URL.canParse(url) && site.seriesAt(new URL(url))?.sourceMangaId
            if (!series || Number.isNaN(volume) || !Number.isFinite(sortKey)) continue
            const spans = read.get(series) ?? new Map<number, [number, number]>()
            const [first, last] = spans.get(volume) ?? [sortKey, sortKey]
            read.set(series, spans.set(volume, [Math.min(first, sortKey), Math.max(last, sortKey)]))
        }
    }
    for (const [series, spans] of read) {
        let read = -Infinity
        for (const [, [first, last]] of [...spans].sort(([a], [b]) => a - b)) {
            if (first <= read) noteSeriesInVolumes(siteId, series)
            read = Math.max(read, last)
        }
    }
}
const segmentsOf = (address: string | undefined): string[] =>
    address && URL.canParse(address) ? new URL(address).pathname.split("/").filter(Boolean) : []

// Whether a title is filed under the language or volume its chapters are in. A series can be named "It".
export function isNamedByFolder({ id, title }: { id: string; title: string }): boolean {
    const name = id.slice(id.indexOf(":manga:") + ":manga:".length)
    return isBehindSeries(name) && (isPieceOfSeries(name) || title.toLowerCase() !== name)
}

// Told from the library: every title it has on such a site is named by a folder of that kind, or was recorded since then
// at an address of the site as it is read now, which tells it too once the first title is gone. With one other title the
// folder is one of the site, such as a genre.
async function noteFolderTakenForSeries(site: SiteProfile): Promise<void> {
    foldersTakenForSeries.delete(keyOf(site))
    const folders = foldersOfSite(site)
    if (!folders || isNamedLikeAFolder(folders.at(-1)!)) return
    const titles = await db.manga.where("sourceId").equals(site.id).toArray()
    const folderOf = (title: (typeof titles)[number]): string | undefined => {
        if (isNamedByFolder(title)) return title.id.split(":manga:")[1]
        const [last = "", ...front] = segmentsOf(title.mangaUrl).reverse()
        if (front.length + 1 === folders.length) return "volume-1"
        const isBehind = isBehindSeries(last) && [front[0], `${front[0]}-${last}`].includes(title.sourceMangaId)
        return isBehind && front.length === folders.length ? last : undefined
    }
    const taken = titles.map(folderOf)
    if (!taken[0] || !taken.every(Boolean)) return
    foldersTakenForSeries.set(keyOf(site), { folder: taken[0], hasOldNames: titles.some(isNamedByFolder) })
}

// What only the library tells about the folders of a site, noted before the site is read.
export async function noteFoldersOfSite(site: SiteProfile): Promise<void> {
    await noteFolderTakenForSeries(site)
    await noteOwnVolumes(site.id, [site.id], () => siteAdapterOf(site))
}
