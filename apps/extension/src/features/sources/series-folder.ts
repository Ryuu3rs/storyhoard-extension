import {
    createSiteAdapter,
    foldersOfSite,
    isBehindSeries,
    isNamedLikeAFolder,
    isPieceOfSeries,
    type SiteAdapter,
    type SiteProfile
} from "@amr/source-engine"
import { halfNamedBy } from "../../core/chapter-number"
import { db } from "../../core/db/database"

// Sites of a release up to 0.35.3 with a series among their folders ("/read/lantern/{slug}"): it took the volume or
// language behind the series for the name. By site and address of the series, that folder.
const foldersTakenForSeries = new Map<string, string>()
const keyOf = ({ id, series }: SiteProfile): string => `${id} ${series.urlTemplate}`

export const folderTakenForSeries = (site: SiteProfile): string | undefined => foldersTakenForSeries.get(keyOf(site))

// How a site is read, by its stored profile. others: chapter patterns the site has besides the profile's own.
export const siteAdapterOf = (site: SiteProfile, others: readonly string[] = []): SiteAdapter =>
    createSiteAdapter(site, { behind: folderTakenForSeries(site), others, halfNamedBy })

const segmentsOf = (address: string | undefined): string[] =>
    address && URL.canParse(address) ? new URL(address).pathname.split("/").filter(Boolean) : []

// Whether a title is filed under the language or volume its chapters are in. A series can be named "It".
const isNamedByFolder = ({ sourceMangaId = "", title }: { sourceMangaId?: string | undefined; title: string }) =>
    isBehindSeries(sourceMangaId) && (isPieceOfSeries(sourceMangaId) || title.toLowerCase() !== sourceMangaId)

// Told from the library: every title it has on such a site is named by a folder of that kind, or was recorded since then
// at an address of the site as it is read now, which tells it too once the first title is gone. With one other title the
// folder is one of the site, such as a genre.
export async function noteFolderTakenForSeries(site: SiteProfile): Promise<void> {
    foldersTakenForSeries.delete(keyOf(site))
    const folders = foldersOfSite(site)
    if (!folders || isNamedLikeAFolder(folders.at(-1)!)) return
    const titles = await db.manga.where("sourceId").equals(site.id).toArray()
    const folderOf = (title: (typeof titles)[number]): string | undefined => {
        if (isNamedByFolder(title)) return title.sourceMangaId
        const [last = "", ...front] = segmentsOf(title.mangaUrl).reverse()
        if (front.length + 1 === folders.length) return "volume-1"
        const isBehind = isBehindSeries(last) && front[0] === title.sourceMangaId
        return isBehind && front.length === folders.length ? last : undefined
    }
    const taken = titles.map(folderOf)
    if (taken[0] && taken.every(Boolean)) foldersTakenForSeries.set(keyOf(site), taken[0])
}
