import { SourceRequestError, type SourceManga } from "@amr/source-sdk"
import type { SourceLinkRecord } from "@amr/contracts"
import { removeEverywhere } from "../account-sync"
import { db, type LibraryManga } from "../../core/db/database"
import { moveMangaToNewAddress } from "../../core/repositories/library"
import { hasLeft, placeAt } from "../../core/repositories/former-ids"
import { atNewAddress } from "../../core/repositories/title-site"
import { addFormerId } from "../../core/repositories/titles"
import { diag } from "../../core/log"
import { findMovedSeriesFor, listMangaChapters, type UpdateCheckRequest } from "./sources"
import { chaptersOfOwnSite } from "./title-on-site"

const CHAPTERS_TO_ASK = 3

export function isSeriesGone(error: unknown): boolean {
    return error instanceof SourceRequestError && error.status === 404
}

async function moveTitle(
    item: LibraryManga,
    link: SourceLinkRecord,
    series: { sourceMangaId: string; mangaUrl: string; title?: string | undefined }
): Promise<{ item: LibraryManga; link: SourceLinkRecord }> {
    const id = `${link.sourceId}:manga:${series.sourceMangaId}`
    const title = series.title ?? item.title
    const nextItem: LibraryManga = {
        ...item,
        id,
        title,
        normalizedTitle: title.toLocaleLowerCase("en"),
        sourceMangaId: series.sourceMangaId,
        mangaUrl: series.mangaUrl,
        // Account sync pushes rows by this. The old id goes out as a tombstone, so without it the title would
        // disappear from the account until something else changed it.
        updatedAt: Date.now()
    }
    const { sourceMangaId, mangaUrl: url } = series
    const nextLink = atNewAddress({ ...link, mangaId: id, sourceMangaId, url, title })
    // The old address leaves the account too, or the next account sync would bring it back as its own title.
    await removeEverywhere(
        async () => [item.id],
        id,
        async () => {
            await moveMangaToNewAddress(item.id, nextItem, nextLink)
            return { removed: [item.id], value: null }
        }
    )
    diag.info("update-check", "series moved to a new address", {
        source: link.sourceId,
        from: link.sourceMangaId ?? null,
        to: series.sourceMangaId
    })
    return { item: nextItem, link: nextLink }
}

// A title whose series address answers 404. Ask its own chapter pages where the series is now, and move the
// title only once the new address has given a real list, so a wrong answer costs nothing.
export async function followMovedSeries(
    item: LibraryManga,
    link: SourceLinkRecord,
    language: string,
    check?: UpdateCheckRequest
) {
    const rows = await db.chapters.where("mangaId").equals(item.id).toArray()
    const chapterUrls = chaptersOfOwnSite(item, rows)
        .filter(row => Number.isFinite(row.sortKey))
        .sort((a, b) => b.sortKey - a.sortKey)
        .slice(0, CHAPTERS_TO_ASK)
        .flatMap(row => {
            try {
                return [new URL(row.url)]
            } catch {
                return []
            }
        })
    const series = await findMovedSeriesFor(item, link, chapterUrls, check)
    const current = link.sourceMangaId ?? item.sourceMangaId
    if (!series || series.sourceMangaId === current) return undefined
    const candidate = { ...link, sourceMangaId: series.sourceMangaId, url: series.mangaUrl }
    const chapters = await listMangaChapters(item, candidate, language, check)
    if (chapters.length === 0) return undefined
    return { ...(await moveTitle(item, link, series)), chapters }
}

// A chapter page named a series other than the one its address suggests, so an older entry may sit under
// that guess. Move it across, or the next visit would start a second entry for the same series. One the reader took to
// another series or site stays there, and is read here under the new id as well.
export async function adoptFormerSeriesEntries(resolved: SourceManga): Promise<void> {
    for (const former of resolved.formerSourceMangaIds ?? []) {
        const oldId = placeAt(resolved.sourceId, former)
        const item = await db.manga.get(oldId)
        if (item && (item.sourceId !== resolved.sourceId || hasLeft(item, oldId))) {
            await addFormerId(oldId, placeAt(resolved.sourceId, resolved.sourceMangaId))
            continue
        }
        const link = await db.sourceLinks.get(oldId)
        if (!item || !link) continue
        await moveTitle(item, link, {
            sourceMangaId: resolved.sourceMangaId,
            mangaUrl: resolved.url,
            // A chapter page may only know the id. Keep the name the title already has.
            ...(resolved.manga.title !== resolved.sourceMangaId ? { title: resolved.manga.title } : {})
        })
    }
}
