import { isNonReaderSeries } from "@amr/source-engine"
import type { SourceAdapter } from "@amr/source-sdk"
import { sourceRegistry } from "@amr/sources"
import { seriesMatchers } from "../../core/chapter-urls"
import { db } from "../../core/db/database"
import { findSameSourceTitle } from "../../core/repositories/chapters"
import { isProfileSource } from "./arch-sources"
import { titleOnSite } from "./title-on-site"

export const isReadSource = (sourceId: string): boolean => sourceRegistry.get(sourceId) !== undefined

// Whether this chapter address is really a post in a news, blog or forum area at the root of a site the user added,
// which has the address of a chapter when the site keeps its series at the root too. A series can be named by such a
// word, so one the library already holds is never refused.
export async function isPostOutsideSeries(source: SourceAdapter, url: URL): Promise<boolean> {
    if (!isProfileSource(source.manifest.id)) return false
    const info = source.parseMangaUrl?.(url)
    if (!info || !isNonReaderSeries(info.sourceMangaId, url.pathname)) return false
    const kept = await findSameSourceTitle({
        sourceId: source.manifest.id,
        url: url.toString(),
        seriesId: info.sourceMangaId,
        ...seriesMatchers(source)
    })
    return !kept && !(await db.manga.get((await titleOnSite(source, info)).id))
}

// A visit to an address of this source, as isOnAnotherSite and trackExternalChapter take it.
export function visitTo(source: SourceAdapter, url: string) {
    const number = source.chapterNumberOf?.(new URL(url))
    return {
        sourceId: source.manifest.id,
        url,
        domains: source.manifest.domains,
        isSource: isReadSource,
        ...(number !== undefined ? { number } : {})
    }
}
