import { normalizeTitle } from "@amr/normalize"
import { db, type LibraryManga } from "../../core/db/database"
import { addImportedManga } from "../../core/repositories/library"
import { getProtected, setProtected } from "../../core/protected-store"
import { getSettings } from "../../settings"
import { hasKnownLatest, hasNewerChapters, neverRead, seriesFinished } from "../library"
import {
    getAniListConfig,
    setAniListConfig,
    getAniListStatus,
    getViewerName,
    getViewerProgress,
    saveViewerProgress,
    getViewerMangaList,
    getViewerListEntry,
    getMediaListEntryId,
    saveMediaStatus,
    deleteMediaListEntry,
    getKnownMembership,
    setKnownMembership,
    resolveStatusSync,
    aniListStatusToLocal,
    type AniListConfig,
    type SyncStatusKind
} from "./anilist"
import {
    aniListStatusOf,
    answerStatus,
    pausedBy,
    waitLeft,
    type AniListRound,
    type AniListStatus,
    type RoundTitles
} from "./round"
import { resolveMetadata } from "../metadata"
import { configureAniListAlarm } from "../../background/alarms"
import type { HandlerMap } from "../../background/handler-types"
import { syncDataAllowed, SyncDataPermissionError } from "../account-sync"
import {
    dropRemovedFromAniList,
    markCompletedFromAniList,
    setAnilistId,
    setReadingStatus
} from "../../core/repositories/titles"
import { isDefaultStatus } from "../../core/repositories/title-fields"

// How long the list read at the start of a round is taken for what the reader has on AniList.
const LIST_GOOD_FOR_MS = 3 * 60 * 60_000

let anilistSyncRunning = false
let anilistSyncAborted = false

// Signal a running sync to stop at the next title boundary. Answers whether one still runs.
export function abortAniListSync(): boolean {
    if (anilistSyncRunning) anilistSyncAborted = true
    return anilistSyncRunning
}

export type AniListSyncResult = {
    pushed: number
    added: number
    checked: number
    skipped: number
    statusPushed: number
    statusPulled: number
}

// The library reading-status a title should sync to AniList: explicit paused/dropped/
// planning overrides, else derived completed (finished + caught up) / reading. "unread"
// (never opened) is excluded - membership sync handles the PLANNING add for those. Mirrors
// effectiveReadingStatus but deliberately ignores the inactivity auto-pause, which is a
// local convenience the user never asked to push to AniList.
function localStatusKind(m: LibraryManga): SyncStatusKind | "unread" {
    if (m.readingStatus === "dropped") return "dropped"
    if (m.readingStatus === "paused") return "paused"
    const hasRead = !neverRead(m)
    if (hasRead && hasKnownLatest(m) && !hasNewerChapters(m) && seriesFinished(m)) return "completed"
    if (m.readingStatus === "planning" && !hasRead) return "planning"
    if (hasRead) return "reading"
    return "unread"
}

export type AniListImportResult = { imported: number; skipped: number; total: number }

// Pulls the user's AniList manga list INTO the library. Each new title lands as a
// backup-style "needs a source" entry: a hostname-style (dot-containing) sourceId
// plus manualTracking, exactly the shape a broken backup import produces, so the
// SAME ImportReconcile relink flow (App.svelte's libraryNeedsAttention filter keys
// on `manualTracking && sourceId.includes(".")`) surfaces it for the user to attach a
// real mirror. Dedup + write are atomic in addImportedManga; one malformed entry
// never aborts the batch.
export async function runAniListImport(): Promise<AniListImportResult> {
    const config = await getAniListConfig()
    if (!config.token) throw new Error("Connect your AniList account first")
    const entries = await getViewerMangaList(config.token)
    const settings = await getSettings()
    const now = Date.now()
    const candidates: LibraryManga[] = []
    for (const entry of entries) {
        try {
            const title = entry.title.trim()
            if (!title || entry.anilistId <= 0) continue
            // Respect the import-status opt-outs: when the user turned off importing
            // paused/dropped/planning titles, skip those AniList entries entirely.
            if (entry.listStatus === "paused" && !settings.anilistImportPaused) continue
            if (entry.listStatus === "dropped" && !settings.anilistImportDropped) continue
            if (entry.listStatus === "planning" && !settings.anilistImportPlanning) continue
            // Skip light novels: AniList's type:MANGA bucket includes NOVEL / LIGHT_NOVEL,
            // which have no manga mirror to attach, so importing them only creates broken
            // "needs a source" entries that trigger fruitless searches (S9). ONE_SHOT stays.
            if (entry.format === "NOVEL" || entry.format === "LIGHT_NOVEL") continue
            // A COMPLETED AniList entry is imported as a finished, caught-up title (status
            // completed + latest = lastRead = the integer total) so it derives "completed"
            // (reading-status.ts) instead of landing in Reading - but ONLY when the SERIES is
            // actually finished per AniList publication status, never from the user's list
            // status alone. A still-ongoing series the user marked "completed" on their list
            // must not be stamped publication-finished (S7); it falls through to the normal
            // import. Also requires a real chapter total (no mirror search needed).
            // Narrows to a number in the completed branch below (satisfies
            // exactOptionalPropertyTypes: a plain boolean flag would not).
            const seriesIsFinished = entry.status === "completed" || entry.status === "cancelled"
            const completedTotal =
                entry.rawListStatus === "COMPLETED" && seriesIsFinished ? entry.totalChapters : undefined
            candidates.push({
                id: `anilist:manga:${entry.anilistId}`,
                title,
                normalizedTitle: normalizeTitle(title),
                authors: entry.authors ?? [],
                status: completedTotal !== undefined ? "completed" : entry.status,
                addedAt: now,
                updatedAt: now,
                anilistId: entry.anilistId,
                sourceId: "anilist.co",
                sourceUrl: `https://anilist.co/manga/${entry.anilistId}`,
                manualTracking: true,
                ...(entry.nsfw ? { nsfw: true } : {}),
                ...(entry.coverUrl ? { coverUrl: entry.coverUrl } : {}),
                ...(entry.genres.length > 0 ? { genres: entry.genres } : {}),
                ...(completedTotal !== undefined
                    ? {
                          latestChapterNumber: completedTotal,
                          latestChapterAt: now,
                          lastReadChapterNumber: completedTotal
                      }
                    : {
                          ...(entry.progress > 0 ? { lastReadChapterNumber: entry.progress } : {}),
                          ...(entry.listStatus ? { readingStatus: entry.listStatus } : {})
                      })
            })
        } catch (error) {
            console.warn("[StoryHoard] AniList import: skipping a malformed entry", error)
        }
    }
    const { imported } = await addImportedManga(candidates)
    return { imported, skipped: entries.length - imported, total: entries.length }
}

// Deletes a title's AniList list entry when it's removed from the library. No-op
// unless membership sync is on and the title has a known AniList id. Fire-and-forget
// safe: swallows its own errors so a library removal never fails on an AniList hiccup.
export async function removeFromAniList(anilistId: number | undefined): Promise<void> {
    if (!anilistId || !(await syncDataAllowed())) return
    try {
        const config = await getAniListConfig()
        if (!config.token || !config.syncMembership) return
        const entryId = await getMediaListEntryId(config.token, anilistId)
        if (entryId !== undefined) await deleteMediaListEntry(config.token, entryId)
    } catch (error) {
        console.warn("[StoryHoard] AniList remove failed", error)
    }
}

type SyncRun = {
    token: string
    startedAt: number
    // Ids the reader had on their AniList list and has taken off it since: known from the last sync, and not on the
    // list as it is now. Deliberately NOT derived from local anilistIds: metadata enrichment stamps an id on nearly
    // every title, so a local id proves nothing about whether the reader ever tracked it on AniList.
    removed: Set<number>
}

const wantsStatus = (config: AniListConfig): boolean => Boolean(config.statusPush || config.statusPull)

// Read titles always push progress. With membership sync on, unread titles that already have a cached AniList id are
// added to the list (as PLANNING) too - we don't resolve every library title to keep the request budget bounded. With
// status sync on, any title carrying an AniList id is in scope so its status can be reconciled even if it has no read
// progress (e.g. a dropped-before-reading title).
const inSync = (m: LibraryManga, config: AniListConfig): boolean =>
    !m.onHold &&
    (m.lastReadChapterNumber !== undefined ||
        (m.anilistId !== undefined && (config.syncMembership || wantsStatus(config))))

// The title and the settings as they are now, or undefined when the title is not to be synced (any more): it was
// removed or put on hold, or another account was linked. Asked again after every answer AniList gives, so a sync
// never acts on what a title was before the reader changed it.
async function asItIs(mangaId: string, token: string) {
    const config = await getAniListConfig()
    const manga = await db.manga.get(mangaId)
    return manga && config.token === token && inSync(manga, config) ? { manga, config } : undefined
}

// The title's AniList id, looked up once and kept. Only the id is stored. Do NOT stamp metadataUpdatedAt here: that
// field means "metadata enrichment (status/cover/genres) was attempted", and this sync fetched none of that - stamping
// it would make the enrichment pass skip the title for the full retry window.
async function findAniListId(manga: LibraryManga): Promise<{ anilistId?: number; missed?: boolean }> {
    let unanswered = false
    const meta = await resolveMetadata(
        {
            title: manga.title,
            sourceId: manga.sourceId,
            ...(manga.sourceMangaId ? { sourceMangaId: manga.sourceMangaId } : {})
        },
        () => (unanswered = true)
    )
    if (!meta?.anilistId) return { missed: unanswered }
    const now = await db.manga.get(manga.id)
    if (now?.anilistId !== undefined) return { anilistId: now.anilistId }
    await setAnilistId(manga.id, meta.anilistId)
    return { anilistId: meta.anilistId }
}

type EntryOnAniList = Awaited<ReturnType<typeof getViewerListEntry>>

// Which side's status goes over: with both directions on, the more recently changed one (last-writer).
function decideStatus(manga: LibraryManga, entry: EntryOnAniList, config: AniListConfig) {
    const kind = localStatusKind(manga)
    if (kind === "unread") return { action: "none" } as const
    const now = Date.now()
    // Explicit = the RESOLVED kind is a user choice (paused/dropped/planning), not the raw readingStatus field: a
    // title marked "planning" that has since been read resolves to a DERIVED "reading", which must not be treated as
    // explicit. An explicit status stamps readingStatusUpdatedAt; a derived one does not. Do NOT fall back to
    // `updatedAt` for the tiebreak - unrelated writes (the genre/status backfill) churn it, which would let a legacy
    // title wrongly win last-writer over a genuinely newer remote change.
    const explicit = kind === "paused" || kind === "dropped" || (kind === "planning" && !isDefaultStatus(manga))
    return resolveStatusSync({
        local: { kind, ts: Math.min(manga.readingStatusUpdatedAt ?? manga.lastReadAt ?? 0, now), explicit },
        remote: { ...(entry?.status ? { status: entry.status } : {}), ts: changedAt(entry) },
        push: Boolean(config.statusPush),
        pull: Boolean(config.statusPull)
    })
}

// When the reader's entry last changed on AniList (which counts in seconds), 0 when AniList does not say.
const changedAt = (entry: EntryOnAniList): number => Math.min((entry?.updatedAt ?? 0) * 1000, Date.now())

// Takes over the status the reader set on AniList. Every write is stamped with the time the round began, or with
// AniList's own when that is later, so a change the reader makes here while it runs is newer and is kept.
async function pullStatus(manga: LibraryManga, entry: EntryOnAniList, status: string, run: SyncRun): Promise<boolean> {
    const at = Math.max(run.startedAt, changedAt(entry))
    const local = aniListStatusToLocal(status)
    if (!local.completed) {
        await setReadingStatus(manga.id, local.readingStatus ?? undefined, at)
        return true
    }
    // Only complete when the SERIES is actually finished per AniList AND a real total is known - never stamp
    // publication-finished from the user's list status alone (S7, same rule as import).
    if (entry?.totalChapters === undefined || !entry.seriesFinished) return false
    await markCompletedFromAniList(manga.id, entry.totalChapters, at, changedAt(entry))
    return true
}

// `asked`: AniList got requests for this title, so the next one has to wait. `onList`: its id, when it is on the
// reader's list now.
type TitleDone = { asked?: boolean; missed?: boolean; onList?: number }

async function syncTitle(mangaId: string, run: SyncRun, result: AniListSyncResult): Promise<TitleDone> {
    const { token } = run
    const before = await asItIs(mangaId, token)
    if (!before) return {}
    const found = before.manga.anilistId === undefined ? await findAniListId(before.manga) : before.manga
    const { anilistId } = found
    if (anilistId === undefined) {
        result.skipped++
        return { asked: true, missed: "missed" in found && found.missed === true }
    }
    const read = !neverRead(before.manga)

    // Genuine removal: the user had this on their AniList list and has since deleted it there. Mark it dropped
    // locally and DO NOT push it - pushing would re-create the very entry we just detected as removed (the
    // oscillation bug). Only read, not-already-dropped titles are touched, and only when it is still off the list.
    let removed = before.config.syncMembership && run.removed.has(anilistId)
    if (removed && read && before.manga.readingStatus !== "dropped") {
        removed = (await getMediaListEntryId(token, anilistId)) === undefined
        if (removed) {
            const now = await asItIs(mangaId, token)
            if (now?.config.syncMembership && !neverRead(now.manga) && now.manga.readingStatus !== "dropped") {
                await dropRemovedFromAniList(mangaId, run.startedAt)
            }
            return { asked: true }
        }
    }

    // Everything AniList has to say comes first. The entry is read before anything is pushed: a push stamps it as
    // changed just now, and it would look newer than the status the reader set here.
    const reconcile = !removed && wantsStatus(before.config) && localStatusKind(before.manga) !== "unread"
    if (!read && !before.config.syncMembership && !reconcile) {
        result.skipped++
        return {}
    }
    const progressThere = read ? await getViewerProgress(token, anilistId) : undefined
    const listed =
        !read && before.config.syncMembership ? (await getMediaListEntryId(token, anilistId)) !== undefined : undefined
    const entry = reconcile ? await getViewerListEntry(token, anilistId) : undefined

    const now = await asItIs(mangaId, token)
    // The questions fitted another state of the title: the next round asks again.
    if (!now || neverRead(now.manga) === read || (now.manga.anilistId ?? anilistId) !== anilistId) {
        return { asked: true }
    }
    result.checked++
    const { manga, config } = now
    const decision = reconcile ? decideStatus(manga, entry, config) : undefined
    if (decision?.action === "pullLocal" && (await pullStatus(manga, entry, decision.status, run))) {
        result.statusPulled++
    }

    // Branch on neverRead, NOT on progress > 0 - a title read only to Ch 0 / 0.5 floors to 0 but is still read, so it
    // must push progress. Only a higher number goes out, so a sync never lowers AniList.
    const progressHere = Math.floor(manga.lastReadChapterNumber ?? 0)
    const progress = read && (progressThere === undefined || progressHere > progressThere) ? [progressHere] : []
    if (decision?.action === "push") {
        await saveMediaStatus(token, anilistId, decision.status, ...progress)
        result.statusPushed++
    } else if (progress[0] !== undefined) {
        await saveViewerProgress(token, anilistId, progress[0])
    } else if (listed === false && config.syncMembership) {
        // Unread library title: add as PLANNING only when not already on the list, so an existing
        // CURRENT/COMPLETED status is never clobbered.
        await saveMediaStatus(token, anilistId, "PLANNING")
    }
    if (progress.length > 0) result.pushed++
    if (listed === false) result.added++
    return { asked: true, onList: anilistId }
}

// AniList allows ~90 requests/min: two for a title and its number, four with status sync.
const pause = (config: AniListConfig) => new Promise<void>(r => setTimeout(r, wantsStatus(config) ? 2600 : 1300))

// The titles of a new round. The ones read last go first, so they reach AniList even when the rest takes many parts.
async function titlesToSync(config: AniListConfig): Promise<string[]> {
    const mangas = await db.manga.filter(m => inSync(m, config)).toArray()
    return mangas.sort((a, b) => (b.lastReadAt ?? 0) - (a.lastReadAt ?? 0)).map(m => m.id)
}

// Does as much of the library as it can, from where the last part stopped, or from the top once every title was done.
async function syncPart(result: AniListSyncResult): Promise<void> {
    const startedAt = Date.now()
    const config = await getAniListConfig()
    const { token } = config
    if (!token) throw new Error("No AniList token configured")
    const open = config.round
    if (!(await syncDataAllowed())) {
        // Firefox is asked again in an hour, not every minute.
        const waitUntil = startedAt + 60 * 60_000
        if (open) await setAniListConfig({ round: { ...open, problem: undefined, waitUntil } }, token)
        return
    }
    if (open?.problem === "limit" && waitLeft(open) > 0) return

    let titles = open && (await getProtected<RoundTitles>("anilistRound"))
    if (titles?.startedAt !== open?.startedAt) titles = undefined
    let round: AniListRound
    if (open && titles) {
        round = { ...open, problem: undefined, waitUntil: undefined }
    } else {
        titles = { startedAt, ids: await titlesToSync(config) }
        await setProtected("anilistRound", titles)
        round = { startedAt, done: 0, total: titles.ids.length, missed: 0, tries: 0, added: [] }
    }
    const keep = async (next: AniListRound) => {
        round = next
        await setAniListConfig({ round }, token)
    }
    await keep(round)
    // From here on the browser may stop the background at any moment.
    await configureAniListAlarm()

    if (!config.viewerName) {
        try {
            const viewerName = await getViewerName(token)
            if (viewerName) await setAniListConfig({ viewerName }, token)
        } catch {
            // Asked again by the next part.
        }
    }

    // The reader's list, read before the first push so that a title taken off it is seen as absent although a push
    // re-creates it, and again when the round is resumed much later. An EMPTY remote is indistinguishable from a soft
    // failure, so like a failed one it says nothing: never drop anything on it.
    if (config.syncMembership && startedAt - (titles.listedAt ?? 0) > LIST_GOOD_FOR_MS) {
        try {
            const remote = await getViewerMangaList(token)
            const onList = remote.length > 0 ? { onList: remote.map(e => e.anilistId) } : {}
            titles = { ...titles, ...onList, listedAt: startedAt }
            await setProtected("anilistRound", titles)
        } catch (error) {
            // Without an answer at all the first title finds out what is wrong.
            const paused = answerStatus(error) === undefined ? undefined : pausedBy(error, round)
            if (paused) return await keep(paused)
            console.warn("[StoryHoard] AniList reconcile: remote fetch failed, skipping reconcile", error)
        }
    }
    const onList = new Set(titles.onList)
    const known = titles.onList ? await getKnownMembership() : []
    const run: SyncRun = { token, startedAt: round.startedAt, removed: new Set(known.filter(id => !onList.has(id))) }

    while (round.done < round.total) {
        const now = await getAniListConfig()
        if (anilistSyncAborted || now.token !== token) return
        let title: TitleDone
        try {
            title = await syncTitle(titles.ids[round.done]!, run, result)
        } catch (error) {
            result.skipped++
            const paused = pausedBy(error, round)
            if (paused) return await keep(paused)
            console.warn("[StoryHoard] AniList sync: a title was passed over", error)
            title = { asked: true, missed: true }
        }
        const isNew = now.syncMembership && title.onList !== undefined && !onList.has(title.onList)
        await keep({
            ...round,
            done: round.done + 1,
            at: Date.now(),
            missed: round.missed + (title.missed ? 1 : 0),
            tries: 0,
            added: isNew ? [...round.added, title.onList!] : round.added
        })
        if (title.asked && round.done < round.total) await pause(now)
    }

    // Persist the membership known as of this completed round: the remote list unioned with everything the pushes
    // added, so the next one can tell a real removal from a title the user never tracked. Only when the remote fetch
    // actually succeeded.
    if (config.syncMembership && titles.onList)
        await setKnownMembership([...new Set([...onList, ...round.added])], token)
    // Only now is it a finished sync: until then the page says how far it got.
    await setAniListConfig({ lastSyncAt: Date.now(), missed: round.missed, round: undefined }, token)
}

// Syncs the library with the reader's AniList list: read progress, and with the settings on, statuses and what is on
// the list. Re-entrancy-latched and abort-aware like the other background loops; what is left when it stops is done
// by the next one (see configureAniListAlarm).
export async function runAniListSync(): Promise<AniListSyncResult> {
    const result = { pushed: 0, added: 0, checked: 0, skipped: 0, statusPushed: 0, statusPulled: 0 }
    if (anilistSyncRunning) return result
    anilistSyncRunning = true
    anilistSyncAborted = false
    try {
        await syncPart(result)
        return result
    } finally {
        anilistSyncRunning = false
        anilistSyncAborted = false
        await configureAniListAlarm()
    }
}

// Firefox can take the data permission back at any time, so what the page is told is asked for now, not remembered.
const withPermission = async (status: AniListStatus): Promise<AniListStatus> =>
    status.hasToken && !(await syncDataAllowed()) ? { ...status, problem: "permission" } : status

// What is known of the linked account is only true for that account: the known list of another one would mark the
// whole library dropped, as nothing on it is on the new one's list.
const ANOTHER_ACCOUNT = { knownMembership: undefined, lastSyncAt: undefined, missed: undefined, round: undefined }

export const anilistHandlers: HandlerMap = {
    "anilist:status": async () => {
        return await withPermission(await getAniListStatus())
    },
    "anilist:config": async request => {
        const patch: Partial<AniListConfig> = Object.fromEntries(
            Object.entries(request.config).filter(([, v]) => v !== undefined)
        )
        // Validate a newly-pasted token. Reject only on a genuine AUTH error (4xx) so a
        // bad paste fails fast; on a transient error (5xx / 429 / network - AniList down) save
        // the token anyway rather than rejecting a good token during an outage.
        if (patch.token) {
            let viewerName: string | undefined
            try {
                viewerName = await getViewerName(patch.token)
            } catch (cause) {
                const status = answerStatus(cause)
                if (status !== undefined && status >= 400 && status < 500 && status !== 429) {
                    throw new Error("That AniList token was rejected. Check it and try again.")
                }
                // transient - fall through and save the (presumably valid) token unverified
            }
            const held = await getAniListConfig()
            const same = patch.token === held.token || (viewerName !== undefined && viewerName === held.viewerName)
            if (!same) Object.assign(patch, ANOTHER_ACCOUNT, { viewerName })
            else if (held.round) patch.round = { ...held.round, problem: undefined, waitUntil: undefined }
        }
        const next = await setAniListConfig(patch)
        await configureAniListAlarm()
        return await withPermission(aniListStatusOf(next))
    },
    "anilist:sync": async () => {
        const config = await getAniListConfig()
        if (!config.token) throw new Error("Connect your AniList account first")
        if (!(await syncDataAllowed())) throw new SyncDataPermissionError()
        // Fire-and-forget: the full push can run for minutes across a large library,
        // longer than an MV3 message channel survives. The worker keeps running it; each title it
        // changes reports itself, and the Data page reloads how far it got through anilist:status.
        void runAniListSync().catch(error => console.warn("[StoryHoard] AniList sync failed", error))
        return { started: true }
    },
    "anilist:import": async () => {
        // Awaits the full import and returns counts; each title it adds reports itself.
        return await runAniListImport()
    }
}
