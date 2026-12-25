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
import { configureAniListAlarm, minutesSinceAniListSync } from "../../background/alarms"
import type { HandlerMap } from "../../background/handler-types"
import { hearOtherDevices, syncDataAllowed, SyncDataPermissionError } from "../account-sync"
import {
    dropRemovedFromAniList,
    markCompletedFromAniList,
    setAnilistId,
    setReadingStatus
} from "../../core/repositories/titles"
import { isDefaultStatus } from "../../core/repositories/title-fields"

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

const plus = (ids: number[] | undefined, id: number): number[] => (ids?.includes(id) ? ids : [...(ids ?? []), id])
const minus = (ids: number[] | undefined, id: number): number[] | undefined => ids?.filter(held => held !== id)

// Deletes a title's AniList list entry when it's removed from the library, unless another copy of the series is still
// there. No-op unless membership sync is on and the title has a known AniList id. Fire-and-forget safe: swallows its
// own errors so a library removal never fails on an AniList hiccup.
export async function removeFromAniList(anilistId: number | undefined): Promise<void> {
    if (!anilistId || !(await syncDataAllowed())) return
    try {
        const config = await getAniListConfig()
        if (!config.token || !config.syncMembership) return
        if ((await db.manga.filter(m => m.anilistId === anilistId).count()) > 0) return
        const entryId = await getMediaListEntryId(config.token, anilistId)
        if (entryId !== undefined) await deleteMediaListEntry(config.token, entryId)
        // Added again later, the title is a new one: its missing entry is no sign that the reader took it off there.
        await setAniListConfig(
            held => ({
                knownMembership: minus(held.knownMembership, anilistId),
                offList: minus(held.offList, anilistId),
                ...(held.round ? { gone: plus(held.gone, anilistId) } : {})
            }),
            config.token
        )
    } catch (error) {
        console.warn("[StoryHoard] AniList remove failed", error)
    }
}

type SyncRun = {
    token: string
    startedAt: number
    // Ids on the reader's AniList list: read for this round, and put or found there since.
    onList: Set<number>
    // Those and the ones known from the last sync. Empty when AniList gave no list for this round. Deliberately NOT
    // derived from local anilistIds: metadata enrichment stamps an id on nearly every title, so a local id proves
    // nothing about whether the reader ever tracked it on AniList.
    listed: Set<number>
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

// When the reader last did something here that a sync may have to send.
const changedHere = (m: LibraryManga | undefined, config: AniListConfig): number =>
    Math.max(m?.lastReadAt ?? 0, (config.statusPush && m?.readingStatusUpdatedAt) || 0)

// The title and the settings as they are now, or undefined when the title is not to be synced (any more): it was
// removed or put on hold, or another account was linked. Asked again after every answer AniList gives, so a sync
// never acts on what a title was before the reader changed it.
async function asItIs(mangaId: string, token: string) {
    const config = await getAniListConfig()
    const manga = await db.manga.get(mangaId)
    return manga && config.token === token && inSync(manga, config) ? { manga, config } : undefined
}

// The title's AniList id, looked up once and kept. Throws when AniList could not be asked, as every other question
// does. Only the id is stored. Do NOT stamp metadataUpdatedAt here: that field means "metadata enrichment
// (status/cover/genres) was attempted", and this sync fetched none of that - stamping it would make the enrichment
// pass skip the title for the full retry window.
async function findAniListId(manga: LibraryManga): Promise<number | undefined> {
    let failure: unknown
    const meta = await resolveMetadata(
        {
            title: manga.title,
            sourceId: manga.sourceId,
            ...(manga.sourceMangaId ? { sourceMangaId: manga.sourceMangaId } : {})
        },
        error => (failure ??= error)
    )
    if (!meta?.anilistId && failure) throw failure
    if (!meta?.anilistId) return undefined
    const now = await db.manga.get(manga.id)
    if (now?.anilistId !== undefined) return now.anilistId
    await setAnilistId(manga.id, meta.anilistId)
    return meta.anilistId
}

type EntryOnAniList = Awaited<ReturnType<typeof getViewerListEntry>>

// Which side's status goes over: with both directions on, the more recently changed one (last-writer).
function decideStatus(manga: LibraryManga, entry: EntryOnAniList, config: AniListConfig) {
    const kind = localStatusKind(manga)
    if (kind === "unread") return { action: "none" } as const
    const now = Date.now()
    const there = changedAt(entry)
    const setAt = Math.min(manga.readingStatusUpdatedAt ?? 0, now)
    const readAt = Math.min(manga.lastReadAt ?? 0, now)
    // Explicit = the RESOLVED kind is a user choice (paused/dropped/planning), not the raw readingStatus field: a
    // title marked "planning" that has since been read resolves to a DERIVED "reading", which must not be treated as
    // explicit. An explicit status stamps readingStatusUpdatedAt; a derived one is as old as the last read, or as the
    // status that was cleared or taken over last. Do NOT fall back to `updatedAt` for the tiebreak - unrelated writes
    // (the genre/status backfill) churn it, which would let a legacy title wrongly win last-writer over a genuinely
    // newer remote change.
    const explicit = kind === "paused" || kind === "dropped" || (kind === "planning" && !isDefaultStatus(manga))
    // A series can end long after its last chapter was read, and no time here says so. A CURRENT that was there before
    // the last sync began, and was not taken over as the reader's own choice, is then only out of date.
    const endedSince =
        kind === "completed" &&
        entry?.status === "CURRENT" &&
        setAt < there &&
        there < (config.syncedFrom ?? config.lastSyncAt ?? 0)
    return resolveStatusSync({
        local: {
            kind,
            ts: endedSince ? now : explicit ? setAt || readAt : Math.max(setAt, readAt),
            explicit,
            clearedAt: manga.readingStatus ? undefined : setAt
        },
        remote: { ...(entry?.status ? { status: entry.status } : {}), ts: there },
        push: Boolean(config.statusPush),
        pull: Boolean(config.statusPull)
    })
}

// When the reader's entry last changed on AniList (which counts in seconds), 0 when AniList does not say.
const changedAt = (entry: EntryOnAniList): number => Math.min((entry?.updatedAt ?? 0) * 1000, Date.now())

// Takes over the status the reader set on AniList, with AniList's own time of it: it is no change made here, and loses
// to a later one on any side. Only a status that replaces a later one here, as AniList's always does with push off, is
// stamped with the time the round began, so a change the reader makes here while it runs is newer and is kept.
async function pullStatus(
    manga: LibraryManga,
    entry: EntryOnAniList,
    status: string,
    run: SyncRun,
    config: AniListConfig
): Promise<boolean> {
    const local = aniListStatusToLocal(status)
    const there = changedAt(entry)
    if (!local.completed) {
        const readingStatus = local.readingStatus ?? undefined
        const held = manga.readingStatus === readingStatus
        if (held && there <= (manga.readingStatusUpdatedAt ?? 0)) return false
        await setReadingStatus(
            manga.id,
            readingStatus,
            config.statusPush || held ? there : Math.max(run.startedAt, there)
        )
        return true
    }
    // Only complete when the SERIES is actually finished per AniList AND a real total is known - never stamp
    // publication-finished from the user's list status alone (S7, same rule as import).
    if (entry?.totalChapters === undefined || !entry.seriesFinished) return false
    const at = config.statusPush ? there : Math.max(run.startedAt, there)
    await markCompletedFromAniList(manga.id, entry.totalChapters, at, there)
    return true
}

// The reader took the series off their AniList list: every copy of it that was read here becomes dropped. False when
// one was not, because its status was set after the round began: the next round decides about it.
async function dropCopies(anilistId: number, config: AniListConfig, run: SyncRun): Promise<boolean> {
    let dropped = true
    for (const copy of await db.manga.filter(m => m.anilistId === anilistId).toArray()) {
        if (neverRead(copy) || copy.readingStatus === "dropped" || !inSync(copy, config)) continue
        if (!(await dropRemovedFromAniList(copy.id, run.startedAt))) dropped = false
    }
    return dropped
}

// `asked`: AniList got requests for this title, so the next one has to wait. `onList`: its id, when it is on the
// reader's list now. `off`: its id, when the reader took it off that list. `changedAt`: when the title was last
// changed here, as the sync saw it when it decided.
type TitleDone = { asked?: boolean; missed?: boolean; onList?: number; off?: number; changedAt?: number }

async function syncTitle(mangaId: string, run: SyncRun, result: AniListSyncResult): Promise<TitleDone> {
    const { token } = run
    const before = await asItIs(mangaId, token)
    if (!before) return {}
    const anilistId = before.manga.anilistId ?? (await findAniListId(before.manga))
    if (anilistId === undefined) {
        result.skipped++
        return { asked: true }
    }
    const read = !neverRead(before.manga)
    const reconcile = wantsStatus(before.config) && localStatusKind(before.manga) !== "unread"
    if (!read && !before.config.syncMembership && !reconcile) {
        result.skipped++
        return {}
    }
    const wasListed = (config: AniListConfig) =>
        config.syncMembership && run.listed.has(anilistId) && !config.gone?.includes(anilistId)

    // Everything AniList has to say comes first. The entry is read before anything is pushed: a push stamps it as
    // changed just now, and it would look newer than the status the reader set here.
    let entry: EntryOnAniList
    let progressThere: number | undefined
    let onList = true
    if (wasListed(before.config) && !run.onList.has(anilistId)) {
        onList = (await getMediaListEntryId(token, anilistId)) !== undefined
    }
    if (onList && reconcile) {
        entry = await getViewerListEntry(token, anilistId)
        progressThere = entry?.progress
        onList = entry !== undefined
    } else if (onList && read) {
        progressThere = await getViewerProgress(token, anilistId)
        onList = progressThere !== undefined
    } else if (onList) {
        onList = (await getMediaListEntryId(token, anilistId)) !== undefined
    }

    const now = await asItIs(mangaId, token)
    // The questions fitted another state of the title: it gets another turn.
    if (!now || neverRead(now.manga) === read || (now.manga.anilistId ?? anilistId) !== anilistId) {
        return { asked: true }
    }
    result.checked++
    const { manga, config } = now
    const done: TitleDone = { asked: true, changedAt: changedHere(manga, config) }

    // Off the list although it was on it: the reader took it off there. Pushing would put back the very entry they
    // removed. The same goes for a title dropped here, and for an unread one they took off before.
    if (!onList && wasListed(config)) {
        return (await dropCopies(anilistId, config, run)) ? { ...done, off: anilistId } : done
    }
    if (!onList && config.syncMembership) {
        if (manga.readingStatus === "dropped" || (!read && config.offList?.includes(anilistId))) return done
    }

    const decision = reconcile ? decideStatus(manga, entry, config) : undefined
    if (decision?.action === "pullLocal" && (await pullStatus(manga, entry, decision.status, run, config))) {
        result.statusPulled++
    }

    // Branch on neverRead, NOT on progress > 0 - a title read only to Ch 0 / 0.5 floors to 0 but is still read, so it
    // must push progress. Only a higher number goes out, so a sync never lowers AniList.
    const progressHere = Math.floor(manga.lastReadChapterNumber ?? 0)
    const progress = read && (progressThere === undefined || progressHere > progressThere) ? [progressHere] : []
    const adds = !read && !onList && config.syncMembership
    if (decision?.action === "push") {
        await saveMediaStatus(token, anilistId, decision.status, ...progress)
        result.statusPushed++
    } else if (progress[0] !== undefined) {
        await saveViewerProgress(token, anilistId, progress[0])
    } else if (adds) {
        // Unread library title: add as PLANNING only when not already on the list, so an existing
        // CURRENT/COMPLETED status is never clobbered.
        await saveMediaStatus(token, anilistId, "PLANNING")
    }
    if (progress.length > 0) result.pushed++
    if (adds) result.added++
    return { ...done, onList: anilistId }
}

// AniList allows ~90 requests/min, and a title mostly takes two: what is there, and the change.
const pause = () => new Promise<void>(r => setTimeout(r, 1300))

// The titles of a new round, or with `round` those that changed here since their turn in it. The ones read last go
// first, so they reach AniList even when the rest takes many parts.
async function titlesToSync(config: AniListConfig, round?: AniListRound): Promise<string[]> {
    const isDue = (m: LibraryManga) =>
        inSync(m, config) && (!round || changedHere(m, config) > (round.seen?.[m.id] ?? round.startedAt))
    const mangas = await db.manga.filter(isDue).toArray()
    return mangas.sort((a, b) => (b.lastReadAt ?? 0) - (a.lastReadAt ?? 0)).map(m => m.id)
}

// Firefox is asked again in an hour, not every minute.
const askFirefoxLater = (round: AniListRound): AniListRound => ({
    ...round,
    problem: undefined,
    waitUntil: Date.now() + 60 * 60_000
})

// How the round waits after an error, or undefined when it goes on without what was asked. After the third one that
// is only so when AniList does answer something else: in an outage it would pass over title after title.
async function waitAfter(error: unknown, round: AniListRound, token: string): Promise<AniListRound | undefined> {
    const paused = pausedBy(error, round)
    if (paused || round.tries < 2) return paused
    try {
        await getViewerName(token)
        return undefined
    } catch (outage) {
        return pausedBy(outage, { ...round, tries: 0 })
    }
}

// Does as much of the library as it can, from where the last part stopped, or from the top once every title was done.
async function syncPart(result: AniListSyncResult): Promise<void> {
    const startedAt = Date.now()
    const config = await getAniListConfig()
    const { token } = config
    if (!token) throw new Error("No AniList token configured")
    const open = config.round
    if (!(await syncDataAllowed())) {
        if (open) await setAniListConfig({ round: askFirefoxLater(open) }, token)
        return
    }
    if (open?.problem === "limit" && waitLeft(open) > 0) return

    // From here on the browser may stop the background at any moment.
    await configureAniListAlarm(true)
    let titles = open && (await getProtected<RoundTitles>("anilistRound"))
    if (titles?.startedAt !== open?.startedAt) titles = undefined
    let round: AniListRound
    if (open && titles) {
        round = {
            ...open,
            tries: open.tries < 3 ? open.tries + 1 : open.tries,
            problem: undefined,
            waitUntil: undefined
        }
    } else {
        titles = { startedAt, ids: await titlesToSync(config) }
        await setProtected("anilistRound", titles)
        round = { startedAt, done: 0, total: titles.ids.length, missed: 0, tries: 0, added: [] }
    }
    const keep = async (next: AniListRound, learned?: (held: AniListConfig) => Partial<AniListConfig>) => {
        round = next
        await setAniListConfig(held => ({ round, ...learned?.(held) }), token)
    }
    // The browser stopped three parts while they waited here, which left nobody to see an error. What is asked for here
    // gets one more try once AniList does answer something else.
    const mayAsk = async () => {
        if (round.tries < 3) return
        if (round.tries > 3) throw new Error("No answer")
        await getViewerName(token)
        await keep({ ...round, tries: 4 })
    }
    await keep(round, open && round.startedAt === open.startedAt ? undefined : () => ({ gone: undefined }))

    if (!config.viewerName) {
        try {
            const viewerName = await getViewerName(token)
            if (viewerName) await setAniListConfig({ viewerName }, token)
        } catch {
            // Asked again by the next part.
        }
    }

    // The reader's list as the round finds it, so that a title taken off it at any time after is known to have been
    // there. An EMPTY remote is indistinguishable from a soft failure, so like a failed one it says nothing: never
    // drop anything on it.
    if (config.syncMembership && titles.listedAt === undefined) {
        let onList: number[] = []
        try {
            await mayAsk()
            onList = (await getViewerMangaList(token)).map(e => e.anilistId)
        } catch (error) {
            const paused = await waitAfter(error, round, token)
            if (paused) return await keep(paused)
            console.warn("[StoryHoard] AniList reconcile: remote fetch failed, skipping reconcile", error)
        }
        titles = { ...titles, listedAt: Date.now(), ...(onList.length > 0 ? { onList } : {}) }
        await setProtected("anilistRound", titles)
        await keep({ ...round, tries: 0 })
    }
    const onList = new Set([...(titles.onList ?? []), ...round.added])
    const run: SyncRun = {
        token,
        startedAt: round.startedAt,
        onList,
        listed: new Set(titles.onList ? [...(await getKnownMembership()), ...onList] : [])
    }

    for (;;) {
        while (round.done < round.total) {
            const now = await getAniListConfig()
            if (anilistSyncAborted || now.token !== token) return
            if (!(await syncDataAllowed())) return await keep(askFirefoxLater(round))
            const mangaId = titles.ids[round.done]!
            const changedBefore = changedHere(await db.manga.get(mangaId), now)
            let title: TitleDone
            try {
                await mayAsk()
                title = await syncTitle(mangaId, run, result)
            } catch (error) {
                const paused = await waitAfter(error, round, token)
                result.skipped++
                if (paused) return await keep(paused)
                console.warn("[StoryHoard] AniList sync: a title was passed over", error)
                title = { asked: true, missed: true }
            }
            const { onList: here, off, changedAt: changed = changedBefore } = title
            const isNew = now.syncMembership && here !== undefined && !run.onList.has(here)
            if (isNew) {
                run.onList.add(here)
                run.listed.add(here)
            }
            await keep(
                {
                    ...round,
                    done: round.done + 1,
                    at: Date.now(),
                    missed: round.missed + (title.missed ? 1 : 0),
                    tries: 0,
                    added: isNew ? [...round.added, here] : round.added,
                    ...(changed > round.startedAt ? { seen: { ...round.seen, [mangaId]: changed } } : {})
                },
                held => {
                    if (off !== undefined) return { gone: plus(held.gone, off), offList: plus(held.offList, off) }
                    return here === undefined
                        ? {}
                        : { gone: minus(held.gone, here), offList: minus(held.offList, here) }
                }
            )
            if (title.asked && round.done < round.total) await pause()
        }
        // What was read here since goes out too before the reader is told that the sync is done.
        const again = await titlesToSync(await getAniListConfig(), round)
        if (again.length === 0) break
        titles = { ...titles, ids: [...titles.ids.slice(0, round.total), ...again] }
        await setProtected("anilistRound", titles)
        await keep({ ...round, total: titles.ids.length })
    }

    // Persist the membership known as of this completed round: the remote list unioned with everything the pushes
    // added, so the next one can tell a real removal from a title the user never tracked. An id that was known and is
    // off the list now stays known until its title here was dropped. Only when the remote fetch actually succeeded.
    if (config.syncMembership && titles.onList) {
        const { gone } = await getAniListConfig()
        const off = new Set(gone)
        const inLibrary = new Set((await db.manga.toArray()).map(m => m.anilistId))
        const known = [...run.listed].filter(id => !off.has(id) && (run.onList.has(id) || inLibrary.has(id)))
        await setKnownMembership(known, token)
    }
    // Only now is it a finished sync: until then the page says how far it got.
    await setAniListConfig(
        {
            ...(round.total === 0 || round.missed < round.total ? { lastSyncAt: Date.now() } : {}),
            syncedFrom: round.startedAt,
            missed: round.missed,
            round: undefined,
            gone: undefined
        },
        token
    )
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

const HEAR_MS = 20_000
const HEARD_LONG_AGO_MS = 30 * 60_000

// The alarm went off: the next part of an open sync, or a new one. The alarm of the last part, a minute later, can
// outlive a background that was stopped right after it, and is no reason to go through the library again. A new sync, and
// one that lay still, for instance while the browser was closed, first hears what was changed on the reader's other
// devices, or it would send AniList what is out of date here. It goes on without that when no answer comes.
export async function runDueAniListSync(): Promise<void> {
    const config = await getAniListConfig()
    const { round } = config
    if (!round && !(config.autoSync && minutesSinceAniListSync(config) >= 60)) return await configureAniListAlarm()
    const layStill = !round || Date.now() - (round.at ?? round.startedAt) >= HEARD_LONG_AGO_MS
    if (layStill && (await syncDataAllowed())) {
        await configureAniListAlarm(true)
        const tooLong = new Promise(resolve => AbortSignal.timeout(HEAR_MS).addEventListener("abort", resolve))
        await Promise.race([hearOtherDevices(), tooLong]).catch(() => undefined)
    }
    await runAniListSync()
}

// Firefox can take the data permission back at any time, so what the page is told is asked for now, not remembered.
const withPermission = async (status: AniListStatus): Promise<AniListStatus> =>
    status.hasToken && !(await syncDataAllowed()) ? { ...status, problem: "permission" } : status

// What is known of the linked account is only true for that account: the known list of another one would mark the
// whole library dropped, as nothing on it is on the new one's list.
const ANOTHER_ACCOUNT = {
    knownMembership: undefined,
    gone: undefined,
    offList: undefined,
    lastSyncAt: undefined,
    syncedFrom: undefined,
    missed: undefined,
    round: undefined
}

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
