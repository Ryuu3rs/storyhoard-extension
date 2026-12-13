import { normalizeTitle } from "@amr/normalize"
import type { HandlerMap } from "../../background/handler-types"
import type { RuntimeRequest } from "../../runtime"
import { db, type LibraryManga } from "../../core/db/database"
import { addOrFindTitle, mergeImportedManga, type ImportGroup } from "../../core/repositories/library"
import { createBackup } from "../../core/repositories/backups"
import { noteAddedSince } from "../account-sync"
import { getImportFormat, type ImportedManga } from "./"
import { buildAdoptRequest, entryNeedsSource, hasNoSite, resolveSource } from "../titles"
import { sanitizePageText } from "../../core/page-text"
import { effectiveReadingStatus, switchSource } from "../library"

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
        // The file's own add time can be older than a removal the account holds.
        placedAt: now,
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

type SiteOpenRequest = Extract<RuntimeRequest, { type: "site:open" }>
type SiteOpened = { added: boolean; resolved: Promise<boolean> }

// Opens still adding their title, by AniList id: a second click joins the first instead of racing it.
const openingFromSite = new Map<number, Promise<SiteOpened>>()

function openFromSite(request: SiteOpenRequest): Promise<SiteOpened> {
    const running = openingFromSite.get(request.anilistId)
    if (running) return running
    const opening = addAndOpen(request).finally(() => openingFromSite.delete(request.anilistId))
    openingFromSite.set(request.anilistId, opening)
    return opening
}

// Adds the title as Plan to read (or finds the row it already has), opens the app on that row, and only then
// looks for a source. The title is page text, so it is cleaned and capped.
async function addAndOpen(request: SiteOpenRequest): Promise<SiteOpened> {
    const now = Date.now()
    const { anilistId } = request
    const name = sanitizePageText(request.title)
    const title = name || `AniList ${anilistId}`
    const row: LibraryManga = {
        id: `anilist:manga:${anilistId}`,
        title,
        normalizedTitle: normalizeTitle(title),
        authors: [],
        status: "unknown",
        sourceId: "anilist.co",
        sourceUrl: `https://anilist.co/manga/${anilistId}`,
        manualTracking: true,
        addedAt: now,
        updatedAt: now,
        anilistId,
        // No stamp: opening a title is not choosing a status, so one set on another device always wins.
        readingStatus: "planning",
        ...(request.coverUrl ? { coverUrl: request.coverUrl } : {}),
        ...(request.genres && request.genres.length > 0 ? { genres: request.genres } : {})
    }
    const { mangaId, added } = await addOrFindTitle(row)
    // With no row to open, the app searches for the name instead.
    const link = new URLSearchParams({
        open: mangaId ?? row.id,
        ...(mangaId === undefined && name ? { title: name } : {})
    })
    await browser.tabs.create({ url: browser.runtime.getURL(`/app.html?${link}`) })
    const manga = mangaId === undefined ? undefined : await db.manga.get(mangaId)
    if (!manga) return { added, resolved: Promise.resolve(false) }
    const resolved = awaitsSource(manga) ? adoptSource(manga) : Promise.resolve(!entryNeedsSource(manga))
    return { added, resolved }
}

// Whether opening a title may find it a site: only one on no site that the reader has done nothing with, so not
// one they started, set a status on or undid a source of. For any other the reader picks one with Find source.
function awaitsSource(manga: LibraryManga): boolean {
    const status = effectiveReadingStatus(manga, { autoPauseDays: 0, now: Date.now() })
    const untouched = (status === "planning" || status === "unread") && !manga.readingStatusUpdatedAt
    return hasNoSite(manga) && untouched && manga.sourceRestoredAt === undefined
}

// Puts a title on the site a search is sure about, if it still awaits one by then. Best-effort: the title is in the
// library and usable whether or not this ever finishes.
async function adoptSource(manga: LibraryManga): Promise<boolean> {
    try {
        const result = await resolveSource({
            title: manga.title,
            ...(manga.anilistId !== undefined ? { anilistId: manga.anilistId } : {})
        })
        if (result.confidence !== "high" || !result.best) return false
        await switchSource(buildAdoptRequest(manga.id, result.best, false), { onlyIf: awaitsSource })
        return true
    } catch {
        return false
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
        if (snapshotId !== undefined) {
            await noteAddedSince(
                snapshotId,
                plan.rows.flatMap(row => (row.group === "new" && row.mangaId !== undefined ? [row.mangaId] : []))
            )
        }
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
    "import:resolve": async () => {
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
                await switchSource(buildAdoptRequest(manga.id, result.best, false))
                resolved++
            } catch {
                // Leave this row as a tracking entry; auto-resolve is best-effort.
            }
        }
        return { scanned: targets.length, resolved, remaining: needing.length - resolved }
    },

    // "Open in StoryHoard" on weeb.ltd. The sender gate lets it in from the weeb.ltd bridge only. `added` is
    // whether the title is new here, `resolved` whether it has a site to read on. The reply waits for a source
    // search because an unanswered message keeps the background worker alive for it; the tab is open long before
    // that, and nothing depends on the reply.
    "site:open": async request => {
        const { added, resolved } = await openFromSite(request)
        return { added, resolved: await resolved }
    }
}
