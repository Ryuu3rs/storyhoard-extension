import type { ReadingProgress } from "@amr/contracts"
import { withoutStrayNumbers } from "@amr/source-sdk"
import { db } from "../../core/db/database"
import { recordAnalyticsEvent } from "../../core/repositories/analytics"
import { putChapters, saveReaderResolvedChapter, startListReading } from "../../core/repositories/chapters"
import { saveProgress } from "../../core/repositories/progress"
import { getSettings } from "../../settings"
import type { HandlerMap } from "../../background/handler-types"
import {
    chaptersForLanguage,
    fetchChapterHtmlViaTab,
    findSource,
    getSourceById,
    isProfileSource,
    labelForSource,
    listChaptersBySource,
    resolveChapterFromHtml,
    resolveChapterUrl,
    tabOriginsForSource
} from "../sources"
import { ensureChapterListRefreshed, mineAndCacheEpisodesFromHtml, scheduleChapterListRefresh } from "../updates"
import { isBotBlocked } from "./capture"
import { dropMangahubInternalIds } from "./handlers"

// What the development reader page (entrypoints/reader) asks for. No shipped page sends these, so a shipped build
// leaves them out with the page: see dispatch.ts.
export const readerPageHandlers: HandlerMap = {
    // Name + tip link of a source, for the reader header's support buttons.
    "source:info": async request => {
        const source = getSourceById(request.sourceId)
        if (!source) return null
        return {
            id: source.manifest.id,
            name: await labelForSource(source.manifest.id),
            homepage: source.manifest.homepage ?? null,
            supportUrl: source.manifest.supportUrl ?? null
        }
    },

    "reader:resolve": async request => {
        // Offline fallback: if the chapter can't be fetched (no network) but a downloaded copy
        // exists, build a ResolvedChapter from the stored rows so the reader still opens it (its
        // refreshDownloadState swaps in the page blobs) and progress still records. Keyed by the
        // exact opened URL via the cached chapter row.
        const resolveFromDownload = async (): Promise<Awaited<ReturnType<typeof resolveChapterUrl>> | null> => {
            const chapterRow = await db.chapters.where("url").equals(request.url).first()
            if (!chapterRow) return null
            const download = await db.downloads.get(chapterRow.id)
            if (!download || download.pageCount <= 0) return null
            const mangaRow = await db.manga.get(chapterRow.mangaId)
            if (!mangaRow) return null
            const link = await db.sourceLinks.get(chapterRow.mangaId)
            return {
                manga: {
                    manga: mangaRow,
                    sourceId: mangaRow.sourceId,
                    sourceMangaId: mangaRow.sourceMangaId ?? "",
                    url: link?.url ?? mangaRow.mangaUrl ?? mangaRow.sourceUrl ?? request.url
                },
                chapter: { ...chapterRow, sourceChapterId: chapterRow.id, language: chapterRow.language ?? "en" },
                // Placeholder pages sized to the download; the reader renders the real blobs.
                pages: Array.from({ length: download.pageCount }, (_, i) => ({
                    id: `${chapterRow.id}:offline:${i}`,
                    url: ""
                }))
            }
        }

        let resolved
        try {
            resolved = await resolveChapterUrl(request.url)
            const directSrcId = findSource(new URL(request.url))?.manifest.id
            void recordAnalyticsEvent({
                event: "resolve_direct",
                ...(directSrcId ? { sourceId: directSrcId } : {}),
                ts: Date.now()
            })
        } catch (fetchError) {
            if (isBotBlocked(fetchError)) {
                const srcId = findSource(new URL(request.url))?.manifest.id
                void recordAnalyticsEvent({
                    event: "resolve_tab",
                    ...(srcId ? { sourceId: srcId } : {}),
                    ts: Date.now()
                })
                const html = await fetchChapterHtmlViaTab(request.url, srcId ? tabOriginsForSource(srcId) : undefined)
                resolved = await resolveChapterFromHtml(request.url, html)
                // Mine all episode links from the rendered viewer DOM and cache
                // them so the on-site panel's prev/next and mark-as-read work.
                // Awaited (not fire-and-forget): it's a local regex parse + bulkPut,
                // not a network call, and the reader calls loadSiblings right after
                // this handler returns - a race here would leave siblings empty.
                await mineAndCacheEpisodesFromHtml(
                    resolved.manga.manga.id,
                    resolved.manga.sourceId,
                    resolved.manga.sourceMangaId,
                    new URL(request.url).hostname,
                    html
                ).catch(() => {})
            } else {
                // Network fetch failed (e.g. offline) and it's not a bot-block. Serve a
                // downloaded copy if we have one before surfacing the error.
                const offline = await resolveFromDownload()
                if (offline) return offline
                throw fetchError
            }
        }
        // Slug-rotation self-heal (some sites rotate the per-series slug hash): the
        // URL the reader opened resolves to a FRESH source/manga/chapter id, but the library
        // entry lives under the slug it was added with. If the resolved manga id isn't in the
        // library yet a cached chapter row already maps this exact URL to an existing entry,
        // rebind the resolved identity onto that entry - otherwise saveProgress silently drops
        // every write (its manga-exists guard) and nothing is ever tracked.
        if ((await db.manga.get(resolved.manga.manga.id)) === undefined) {
            const owned = await db.chapters.where("url").equals(request.url).first()
            if (owned && (await db.manga.get(owned.mangaId))) {
                resolved.manga.manga.id = owned.mangaId
                resolved.chapter.id = owned.id
                resolved.chapter.mangaId = owned.mangaId
            }
        }
        // Persist chapter so saveProgress can look up its sortKey for
        // lastReadChapterNumber, plus backfill coverUrl into the library entry if
        // missing - one transaction. Both writes report their own changes.
        await saveReaderResolvedChapter({
            chapter: resolved.chapter,
            mangaId: resolved.manga.manga.id,
            ...(resolved.manga.manga.coverUrl ? { coverUrl: resolved.manga.manga.coverUrl } : {})
        })
        return resolved
    },

    "reader:chapters": async request => {
        // The chapter dropdown shows only the user's preferred language on a
        // multi-language source; chaptersForLanguage keeps untagged chapters and falls
        // back to the full list when nothing matches (see its doc in sources.ts).
        const { language } = await getSettings()
        const readTo = (await db.manga.get(request.mangaId))?.lastReadChapterNumber
        const fromCache = async () => {
            const cached = await db.chapters.where("mangaId").equals(request.mangaId).sortBy("sortKey")
            return chaptersForLanguage(dropMangahubInternalIds(withoutStrayNumbers(cached, readTo)), language).map(
                c => ({
                    url: c.url,
                    sortKey: c.sortKey,
                    title: c.title
                })
            )
        }

        const source = getSourceById(request.sourceId)
        if (source?.getChapterListUrl) {
            // JS-rendered list page - a plain SW fetch is known to
            // return a partial/empty list, so check the DB cache first instead of
            // attempting a fetch we already know will fail.
            const cached = await fromCache()
            if (cached.length > 0) {
                // Already have something to show - refresh in the background without
                // blocking this response (picks up newly published episodes, and keeps
                // paginating for the true total on a long-running series).
                scheduleChapterListRefresh(source, request.sourceMangaId, request.mangaUrl, request.mangaId)
                return cached
            }
            // Nothing cached yet - this is the very first time this title's chapter
            // list has ever been requested. Firing scheduleChapterListRefresh here and
            // returning the (empty) cache immediately would race it: reader:resolve's
            // own viewer-page mining only sees whatever handful of nearby episodes
            // the viewer dropdown happens to have rendered, which is often too
            // few to populate the cache, so the response would come back empty and the
            // reader would show no prev/next controls on a title's first-ever open.
            // Await the tab-rendered list-page refresh (joins the same in-flight
            // refresh if one is already running, e.g. from auto-capture) so the first
            // response reflects real data instead of racing it.
            await ensureChapterListRefreshed(source, request.sourceMangaId, request.mangaUrl, request.mangaId)
            const refreshed = await fromCache()
            if (refreshed.length > 0) return refreshed
        }

        try {
            const reading = await startListReading(request.mangaId)
            const chapters = await listChaptersBySource(
                request.sourceId,
                request.sourceMangaId,
                request.mangaUrl,
                language ? [language] : undefined
            )
            // A list that's just the 2-3 paginate prev/next links isn't useful - fall
            // back to whatever's cached rather than showing a broken nav with 1-2 items.
            if (chapters.length <= 2) return await fromCache()
            await putChapters(chapters, { reading, foldVisits: isProfileSource(request.sourceId) })
            return chaptersForLanguage(dropMangahubInternalIds(withoutStrayNumbers(chapters, readTo)), language)
                .map(c => ({ url: c.url, sortKey: c.sortKey, title: c.title }))
                .sort((a, b) => a.sortKey - b.sortKey)
        } catch {
            // Source can't list chapters over the network (its list is not fetchable, or bot-blocked
            // mid-session) - fall back to whatever's cached rather than no nav at all.
            return await fromCache()
        }
    },

    "reader:progress:get": async request => {
        return (await db.progress.get(request.chapterId)) ?? null
    },

    "reader:progress": async request => {
        const progress: ReadingProgress = {
            mangaId: request.mangaId,
            chapterId: request.chapterId,
            pageIndex: request.pageIndex,
            pageCount: request.pageCount,
            completed: request.completed,
            updatedAt: Date.now()
        }
        await saveProgress(progress)
        return progress
    }
}
