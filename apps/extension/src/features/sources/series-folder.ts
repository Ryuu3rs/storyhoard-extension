import {
    createSiteAdapter,
    endsInVolume,
    folderBehind,
    foldersOfSite,
    isBehindSeries,
    isNamedLikeAFolder,
    isPieceOfSeries,
    withoutIssue,
    withOwnVolumes,
    type SiteAdapter,
    type SiteProfile
} from "@amr/source-engine"
import { halfNamedBy } from "../../core/chapter-number"
import { db } from "../../core/db/database"

// Sites of a release up to 0.35.3 with a series among their folders ("/read/lantern/{slug}"): it took the volume or
// language behind the series for the name. By site and address of the series, that folder.
const foldersTakenForSeries = new Map<string, { folder: string; hasOldNames: boolean }>()
const keyOf = ({ id, series }: SiteProfile): string => `${id} ${series.urlTemplate}`

export const folderTakenForSeries = (site: SiteProfile): string | undefined =>
    foldersTakenForSeries.get(keyOf(site))?.folder

// How a site is read, by its stored profile. others: chapter patterns the site has besides the profile's own.
export function siteAdapterOf(site: SiteProfile, others: readonly string[] = []): SiteAdapter {
    const { folder: behind, hasOldNames = true } = foldersTakenForSeries.get(keyOf(site)) ?? {}
    return withOwnVolumes(createSiteAdapter(site, { behind, hasOldNames, others, halfNamedBy }), site, others)
}

const segmentsOf = (address: string | undefined): string[] =>
    address && URL.canParse(address) ? new URL(address).pathname.split("/").filter(Boolean) : []

// Whether a title is filed under the language or volume its chapters are in, or the word for them. A series can be named
// "It".
export function isNamedByFolder({ id, title, mangaUrl }: { id: string; title: string; mangaUrl?: string }): boolean {
    const name = id.slice(id.indexOf(":manga:") + ":manga:".length)
    const folders = segmentsOf(mangaUrl)
    if (folders.at(-1) === name && (endsInVolume(folders) || withoutIssue(folders) !== folders)) return true
    return isBehindSeries(name) && (isPieceOfSeries(name) || title.toLowerCase() !== name)
}

// Told from the library before the site is read: every title it has on such a site is named by a folder of that kind, or
// was recorded since then at an address of the site as it is read now, which tells it too once the first title is gone.
// With one other title the folder is one of the site, such as a genre.
export async function noteFoldersOfSite(site: SiteProfile): Promise<void> {
    foldersTakenForSeries.delete(keyOf(site))
    const folders = foldersOfSite(site)
    if (!folders || isNamedLikeAFolder(folders.at(-1)!)) return
    const titles = await db.manga.where("sourceId").equals(site.id).toArray()
    const folderOf = (title: (typeof titles)[number]): string | undefined => {
        if (isNamedByFolder(title)) return title.id.split(":manga:")[1]
        const [last = "", ...front] = segmentsOf(title.mangaUrl).reverse()
        if (front.length + 1 === folders.length) return folderBehind(site)
        const isBehind = isBehindSeries(last) && [front[0], `${front[0]}-${last}`].includes(title.sourceMangaId)
        return isBehind && front.length === folders.length ? last : undefined
    }
    const taken = titles.map(folderOf)
    if (!taken[0] || !taken.every(Boolean)) return
    foldersTakenForSeries.set(keyOf(site), { folder: taken[0], hasOldNames: titles.some(isNamedByFolder) })
}
