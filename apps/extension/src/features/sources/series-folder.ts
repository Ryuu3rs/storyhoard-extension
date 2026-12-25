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
// at an address of the site as it is read now. With one other title the folder is one of the site, such as a genre.
export async function noteFolderTakenForSeries(site: SiteProfile): Promise<void> {
    foldersTakenForSeries.delete(keyOf(site))
    const folders = foldersOfSite(site)
    if (!folders || isNamedLikeAFolder(folders.at(-1)!)) return
    const titles = await db.manga.where("sourceId").equals(site.id).toArray()
    const isReadAnew = (address: string | undefined) => {
        const [last = "", ...front] = segmentsOf(address).reverse()
        return front.length + 1 === folders.length || (isBehindSeries(last) && front.length === folders.length)
    }
    const taken = titles.find(isNamedByFolder)?.sourceMangaId
    const all = titles.every(title => isNamedByFolder(title) || isReadAnew(title.mangaUrl))
    if (taken && all) foldersTakenForSeries.set(keyOf(site), taken)
}
