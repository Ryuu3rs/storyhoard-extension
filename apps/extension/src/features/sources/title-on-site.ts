import type { SourceAdapter } from "@amr/source-sdk"
import { chapterAddressKey } from "../../core/chapter-urls"
import { db } from "../../core/db/database"
import { detectedSourceIdFor } from "./detected-site"

export type TitleOnSite = { id: string; sourceId: string }

// The title a series of this source is kept under: the source's own, or while it has none, the one its site was
// detected with before the source read this address (the www twin of an added site, or a chapter written another way).
// Reading goes on there, as a second title would start again without its rating, tags and history. Moving it under the
// source is left to the add and the sync (see promoteDetectedManga).
export async function titleOnSite(
    source: SourceAdapter,
    series: { sourceMangaId: string; mangaUrl: string }
): Promise<TitleOnSite> {
    const under = (sourceId: string) => ({ id: `${sourceId}:manga:${series.sourceMangaId}`, sourceId })
    const own = under(source.manifest.id)
    if (!URL.canParse(series.mangaUrl) || (await db.manga.get(own.id))) return own
    const { hostname } = new URL(series.mangaUrl)
    const detected = under(detectedSourceIdFor(hostname))
    const held = await db.manga.get(detected.id)
    if (!held) return own
    // Moved to another site by the reader, which leaves only the id to know it by.
    if (held.sourceId !== detected.sourceId) return detected
    // A detected title is named by the last part of its address only, which another folder of the site can share.
    if (held.mangaUrl && chapterAddressKey(held.mangaUrl) === chapterAddressKey(series.mangaUrl)) return detected
    const rows = await db.chapters.where("mangaId").equals(held.id).toArray()
    const isRead = rows.some(({ url }) => {
        if (!URL.canParse(url)) return false
        const address = new URL(url)
        address.hostname = hostname
        return source.parseMangaUrl?.(address)?.sourceMangaId === series.sourceMangaId
    })
    return isRead ? detected : own
}
