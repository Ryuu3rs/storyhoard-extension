import { normalizeTitle } from "@amr/normalize"
import type { HandlerMap } from "../background/handler-types"
import {
    addImportedManga,
    createBackup,
    db,
    mergeImportedManga,
    type ImportGroup,
    type LibraryManga
} from "../database"
import { getImportFormat, type ImportedManga } from "../import"
import { buildAdoptRequest, entryNeedsSource } from "../find-source"
import { sanitizePageText } from "../page-text"
import { resolveSource } from "../source-resolver"
import { libraryHandlers } from "./library"

// Upper bound on how many sourceless rows one auto-resolve pass will touch, so a huge
// imported library can't fire hundreds of live source searches in a single run. The
// remainder stay tracking rows the user can still resolve manually via "Find source",
// and a later pass picks them up.
const MAX_AUTO_RESOLVE = 100

// Titles of each preview group sent back for the user to eyeball, so a wrong mapping shows before
// anything is written. The counts always cover the whole file.
const SAMPLE_PER_GROUP = 20

// A date from another app's file is used only when it is a plausible past epoch-ms value.
const plausibleTime = (t: number | undefined, now: number): t is number =>
    typeof t === "number" && Number.isFinite(t) && t > 946684800000 && t <= now

// The preview and the commit send the same file, so the preview's parse is kept for the commit,
// keyed by format and content hash. A different or changed file misses and parses again; a commit
// empties the cache.
const PARSE_CACHE_MAX = 2
const parseCache = new Map<string, ImportedManga[]>()

async function parseCacheKey(format: string, bytes: Uint8Array<ArrayBuffer>): Promise<string> {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
    let hex = ""
    for (const b of digest) hex += b.toString(16).padStart(2, "0")
    return `${format}:${hex}`
}

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
    const bin = atob(b64)
    const out = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
    return out
}

// Map a normalized imported entry to a library row. Tracking-first: we can't resolve another app's
// numeric source ids, so an entry with an AniList id is keyed as an AniList tracking row (same shape
// as library:quick-add) and one without is keyed by title. addImportedManga then dedups by anilistId
// and by normalized title, so nothing already in the library is duplicated.
function toCandidate(m: ImportedManga): LibraryManga {
    const now = Date.now()
    const normalizedTitle = normalizeTitle(m.title)
    // Another app's file is untrusted: a fractional or negative media id would key the row as
    // an AniList entry the restore schema later rejects, and a local file:// cover never loads.
    const hasAniList = Number.isInteger(m.anilistId) && (m.anilistId as number) > 0
    const coverUrl = m.coverUrl && /^(https?:\/\/|data:image\/)/i.test(m.coverUrl) ? m.coverUrl : undefined
    const categories = m.categories.filter(c => c.trim().length > 0)
    const maxRead = m.maxReadChapter
    return {
        id: hasAniList ? `anilist:manga:${m.anilistId}` : `import:manga:${normalizedTitle}`,
        title: m.title,
        normalizedTitle,
        authors: [],
        status: m.status,
        sourceId: hasAniList ? "anilist.co" : "import",
        sourceUrl: hasAniList
            ? `https://anilist.co/manga/${m.anilistId}`
            : `amr:import:${encodeURIComponent(normalizedTitle)}`,
        manualTracking: true,
        addedAt: plausibleTime(m.addedAt, now) ? m.addedAt : now,
        updatedAt: now,
        ...(hasAniList ? { anilistId: m.anilistId } : {}),
        ...(coverUrl ? { coverUrl } : {}),
        ...(m.genres.length > 0 ? { genres: m.genres } : {}),
        ...(categories.length > 0 ? { categories } : {}),
        ...(m.notes ? { notes: m.notes } : {}),
        ...(typeof maxRead === "number" && Number.isFinite(maxRead) && maxRead > 0
            ? {
                  lastReadChapterNumber: maxRead,
                  latestChapterNumber: maxRead,
                  lastReadAt: plausibleTime(m.lastReadAt, now) ? m.lastReadAt : now
              }
            : {}),
        // No readingStatusUpdatedAt: the status is from the file, not a change made now (status sync
        // falls back to lastReadAt).
        ...(m.readingStatus ? { readingStatus: m.readingStatus } : {})
    }
}

export const importHandlers: HandlerMap = {
    // Import a library/list from another reader (Mihon/Tachiyomi etc). `format` selects the parser
    // from the registry (the UI dropdown); `dataB64` is the raw file. `preview` parses + counts
    // without writing, so the UI can confirm before merging. Additive/merge only - never wipes.
    "import:reader": async request => {
        const format = getImportFormat(request.format)
        if (!format) throw new Error(`Unknown import format: ${request.format}`)

        const bytes = base64ToBytes(request.dataB64)
        const cacheKey = await parseCacheKey(format.id, bytes)
        let parsed = parseCache.get(cacheKey)
        if (!request.preview) parseCache.clear()
        try {
            if (!parsed) {
                parsed = await format.parse(bytes)
                if (request.preview) {
                    if (parseCache.size >= PARSE_CACHE_MAX) parseCache.delete(parseCache.keys().next().value!)
                    parseCache.set(cacheKey, parsed)
                }
            }
        } catch (cause) {
            const detail = cause instanceof Error ? cause.message : String(cause)
            // A low-level decode error means the file is cut off or not this format; say so plainly
            // instead of importing whatever part of it happened to read.
            if (/protobuf|zip|inflate|decompress|gzip|incorrect header|unexpected end/i.test(detail)) {
                throw new Error(`That file looks cut off or is not a ${format.label} backup. Nothing was imported.`)
            }
            throw cause
        }
        const inLibrary = parsed.filter(m => !m.notInLibrary)
        const notInLibrary = parsed.length - inLibrary.length
        const withAniList = inLibrary.filter(m => typeof m.anilistId === "number").length
        const withProgress = inLibrary.filter(m => typeof m.maxReadChapter === "number").length
        const raiseProgress = request.raiseProgress !== false
        const options = { mergeMatches: true, raiseProgress }

        const snapshotId = request.preview ? undefined : await createBackup("pre-import")
        const plan = await mergeImportedManga(inLibrary.map(toCandidate), {
            ...options,
            dryRun: Boolean(request.preview)
        })
        const samples: Partial<Record<ImportGroup, typeof plan.rows>> = {}
        for (const row of plan.rows) {
            const list = (samples[row.group] ??= [])
            if (list.length < SAMPLE_PER_GROUP) list.push(row)
        }
        return {
            preview: Boolean(request.preview),
            total: inLibrary.length,
            notInLibrary,
            withAniList,
            withProgress,
            counts: plan.counts,
            samples,
            raiseProgress,
            ...(snapshotId !== undefined ? { snapshotId } : {})
        }
    },

    // Background auto-resolve pass (resolver slice 4): sweep the tracking-only rows an
    // import (or a Discover add) left behind and, for each, adopt a live reader source
    // ONLY on a high-confidence exact match - the same safety gate the reconcile
    // auto-link path uses. Anything ambiguous is left untouched for the user to resolve
    // manually via "Find source", so a wrong source is never attached automatically.
    // Owner ruling 2026-09-27: auto-adopt on exact only. Best-effort and idempotent -
    // re-running skips rows that now have a real source; per-row failures are swallowed
    // so one dead candidate never aborts the sweep. Reuses the validated library:switch
    // primitive (with allowTabFallback:false - the background never opens a tab), so an
    // adopted source is proven to have chapters and all progress/notes/workId is kept.
    "import:resolve": async (_request, ctx) => {
        const rows = await db.manga.toArray()
        const needing = rows.filter(m => entryNeedsSource(m))
        const targets = needing.slice(0, MAX_AUTO_RESOLVE)
        let resolved = 0
        for (const manga of targets) {
            try {
                const result = await resolveSource({
                    title: manga.title,
                    ...(manga.anilistId !== undefined ? { anilistId: manga.anilistId } : {})
                })
                if (result.confidence !== "high" || !result.best) continue
                await libraryHandlers["library:switch"]!(buildAdoptRequest(manga.id, result.best, false), ctx)
                resolved++
            } catch {
                // Leave this row as a tracking entry; auto-resolve is best-effort.
            }
        }
        return { scanned: targets.length, resolved, remaining: needing.length - resolved }
    },

    // Deep-link from the weeb.ltd site ("Open in StoryHoard"): add the AniList title to
    // the library as a tracking row (deduped by the anilist-scoped id, same as an import),
    // auto-resolve a live reader source on a high-confidence exact match, then open the app
    // focused on that title. The sender gate lets it in from the weeb.ltd bridge only; the title
    // is still page text, so it is cleaned and capped. Opening the tab is what makes the button
    // feel like "read".
    "site:open": async (request, ctx) => {
        const now = Date.now()
        const id = `anilist:manga:${request.anilistId}`
        const title = sanitizePageText(request.title) || `AniList ${request.anilistId}`
        const base: LibraryManga = {
            id,
            title,
            normalizedTitle: normalizeTitle(title),
            authors: [],
            status: "unknown",
            sourceId: "anilist.co",
            sourceUrl: `https://anilist.co/manga/${request.anilistId}`,
            manualTracking: true,
            addedAt: now,
            updatedAt: now,
            anilistId: request.anilistId,
            readingStatus: "planning",
            readingStatusUpdatedAt: now,
            ...(request.coverUrl ? { coverUrl: request.coverUrl } : {}),
            ...(request.genres && request.genres.length > 0 ? { genres: request.genres } : {})
        }
        await addImportedManga([base])
        let resolved = false
        try {
            const result = await resolveSource({ title, anilistId: request.anilistId })
            if (result.confidence === "high" && result.best) {
                await libraryHandlers["library:switch"]!(buildAdoptRequest(id, result.best, false), ctx)
                resolved = true
            }
        } catch {
            // Adopt is best-effort; the title is still added and openable.
        }
        await browser.tabs.create({ url: browser.runtime.getURL(`/app.html?open=${encodeURIComponent(id)}`) })
        return { added: true, resolved }
    }
}
