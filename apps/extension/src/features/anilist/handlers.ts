import { normalizeTitle } from "@amr/normalize"
import { withoutIssue } from "@amr/source-engine"
import { chapterAddressKey } from "../../core/chapter-urls"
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
    getLeavingEntry,
    saveMediaStatus,
    deleteMediaListEntry,
    getKnownMembership,
    setKnownMembership,
    resolveStatusSync,
    aniListStatusToLocal,
    type AniListConfig,
    type RemovedTitle,
    type StatusSyncDecision,
    type StatusThere,
    type SyncStatusKind
} from "./anilist"
import {
    aniListStatusOf,
    answerStatus,
    pausedBy,
    problemOf,
    switchedOn,
    waitLeft,
    type AniListRound,
    type AniListStatus,
    type RoundTitles
} from "./round"
import { resolveMetadata } from "../metadata"
import { configureAniListAlarm, minutesSinceAniListSync } from "../../background/alarms"
import { whileBusy } from "../self-update"
import type { HandlerMap } from "../../background/handler-types"
import {
    getAccountProfile,
    hearOtherDevices,
    syncDataAllowed,
    SyncDataPermissionError,
    untoldRemovals
} from "../account-sync"
import {
    dropRemovedFromAniList,
    foundAt,
    markCompletedFromAniList,
    setAnilistId,
    setReadingStatus
} from "../../core/repositories/titles"
import { replacedStatusOf, type ReplacedStatus } from "../../core/repositories/shadows"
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
export function localStatusKind(m: LibraryManga): SyncStatusKind | "unread" {
    if (m.readingStatus === "dropped") return "dropped"
    if (m.readingStatus === "paused") return "paused"
    const hasRead = !neverRead(m)
    if (hasRead && hasKnownLatest(m) && !hasNewerChapters(m) && seriesFinished(m)) return "completed"
    if (m.readingStatus === "planning" && !hasRead) return "planning"
    if (hasRead) return "reading"
    return "unread"
}

export type AniListImportResult = { imported: number; skipped: number; total: number }

// The furthest chapter that the titles which were linked to each AniList entry before were read to. No sync gave the
// entry a higher one, unless the number here was set back since, or another device read on in the title. That one is
// asked about through the StoryHoard account, and without its answer nothing is told. Two devices that share only an
// AniList account cannot be told apart from a reader who follows both series.
async function readUnderFormerLinks(config: AniListConfig, isHeard = true): Promise<Map<number, number>> {
    const read = new Map<number, number>()
    for (const m of await db.manga.toArray()) {
        const number = !isHeard || m.progressResetAt ? Infinity : (m.lastReadChapterNumber ?? 0)
        for (const id of asLinked(m, config).anilistWas ?? []) read.set(id, Math.max(read.get(id) ?? 0, number))
    }
    return read
}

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
    let left = await readUnderFormerLinks(config)
    if (left.size > 0) left = await readUnderFormerLinks(config, await hearOrGoOn())
    const { leaving } = await getAniListConfig()
    const now = Date.now()
    const candidates: LibraryManga[] = []
    for (const entry of entries) {
        try {
            const title = entry.title.trim()
            if (!title || entry.anilistId <= 0 || leaving?.[entry.anilistId]) continue
            // The reader said that a title here is not this series. Its entry stays on their list, and is no new title,
            // unless they got further in it than in that one: they follow both. An entry at its last chapter does not
            // say so, as AniList puts it there when a title that is finished here makes it Completed.
            const isWhole = entry.rawListStatus === "COMPLETED" || entry.progress === entry.totalChapters
            if (left.has(entry.anilistId) && (isWhole || entry.progress <= left.get(entry.anilistId)!)) continue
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

// Without an entry on AniList there is no status there either.
const forgetStatus = ({ statuses }: AniListConfig, id: number): Pick<AniListConfig, "statuses"> => {
    const { [id]: _gone, ...rest } = statuses ?? {}
    return { statuses: rest }
}

const warnOfRemoval = (error: unknown) => console.warn("[StoryHoard] AniList remove failed", error)

// Deletes the list entry of a title that was removed here, unless another copy of the series is still there or the
// title is back by now. One just added has no AniList id yet, so it goes by the address of its series, which can have
// named it otherwise before, and its name. Its id here does not tell where many series of a site have the same one. It is
// given the AniList id then: without one, a second removal before the next sync would leave the entry there. An entry that
// AniList refuses to look up or delete counts as done: it would refuse again.
async function deleteEntry(anilistId: number, removed: RemovedTitle, token: string): Promise<void> {
    const seriesAt = ({ mangaUrl = "" }: RemovedTitle) => chapterAddressKey(withoutIssue(mangaUrl.split("/")).join("/"))
    const address = seriesAt(removed)
    const isBack = (m: LibraryManga) => {
        const at = seriesAt(m)
        if (at !== undefined && at === address) return true
        return m.id === removed.id && (!at || !address || m.normalizedTitle === removed.normalizedTitle)
    }
    // The title got another link after the removal, so nobody removed what it was linked to until then.
    const isLeft = (m: LibraryManga) =>
        Boolean(m.anilistWas?.includes(anilistId)) && (m.anilistSetAt ?? 0) >= (removed.at ?? 0)
    let isHere = false
    try {
        const { id, isNamed } = await getLeavingEntry(token, anilistId)
        const here = (await db.manga.toArray()).filter(m =>
            m.anilistId === undefined ? isBack(m) || isNamed(m.title) : m.anilistId === anilistId || isLeft(m)
        )
        isHere = here.length > 0
        for (const m of here) if (m.anilistId === undefined) await setAnilistId(m.id, anilistId)
        if (id !== undefined && !isHere) await deleteMediaListEntry(token, id)
    } catch (error) {
        if (problemOf(error)) throw error
        warnOfRemoval(error)
    }
    await setAniListConfig(held => {
        const { [anilistId]: _done, ...leaving } = held.leaving ?? {}
        if (isHere) return { leaving }
        // Added again later, the title is a new one: its missing entry is no sign that the reader took it off there.
        return {
            leaving,
            knownMembership: minus(held.knownMembership, anilistId),
            offList: minus(held.offList, anilistId),
            ...forgetStatus(held, anilistId),
            ...(held.round ? { gone: plus(held.gone, anilistId) } : {})
        }
    }, token)
}

// After this long an entry goes although the account could not be told.
const TELL_WITHIN_MS = 24 * 60 * 60_000
const HEARD_JUST_NOW_MS = 60_000

let removing = false
// How many more account syncs the removals that still wait for one may begin.
let tells = 0

async function deleteEntries(): Promise<void> {
    const failed = new Set<number>()
    let asked = false
    for (;;) {
        const { token, leaving = {}, round } = await getAniListConfig()
        const ids = Object.keys(leaving)
            .map(Number)
            .filter(id => !failed.has(id))
        if (!token || ids.length === 0 || (round && waitLeft(round) > 0) || !(await syncDataAllowed())) return
        const untold = await untoldRemovals()
        const toldAt = (id: number) => untold[leaving[id]!.id]
        const told = ids.find(id => toldAt(id) === undefined)
        const next = told ?? ids.find(id => Math.abs(Date.now() - toldAt(id)!) >= TELL_WITHIN_MS)
        if (told === undefined && tells > 0) {
            tells--
            asked = true
            await hearOtherDevices()
        } else if (next === undefined) {
            return
        } else if (!asked) {
            // It may have waited for long: the account can be back by now, and so can the title, on another device.
            asked = true
            await hearOtherDevices(HEARD_JUST_NOW_MS)
        } else {
            try {
                await whileBusy(() => deleteEntry(next, leaving[next]!, token))
            } catch (error) {
                if (problemOf(error) !== "offline") throw error
                warnOfRemoval(error)
                failed.add(next)
                // AniList may fail on this title only, for ever. The others go on when it does answer something else.
                await getViewerName(token)
            }
        }
        // Many titles removed at once: the ones that go meanwhile are told to the account together.
        await pause()
    }
}

// Takes the titles that were removed here off the reader's AniList list, each once the account has heard that it was
// removed. Another device takes an entry that is gone for one the reader took off there, and marks the title dropped.
// Did it see that before it could hear of the removal, the drop would be the later change and bring the title back.
// What cannot go now stays for after the next sync with the account or with AniList, so this can be cut off anywhere.
export async function sendRemovals(): Promise<void> {
    if (removing) return
    removing = true
    try {
        await deleteEntries()
    } catch (error) {
        warnOfRemoval(error)
    } finally {
        removing = false
    }
}

// A title was removed from the library. No-op unless membership sync is on and the title has a known AniList id. The
// reader does not wait for this, and it swallows its own errors, so a library removal never fails on it.
export async function removeFromAniList(
    anilistId: number | undefined,
    id: string,
    mangaUrl?: string | undefined,
    normalizedTitle?: string | undefined
): Promise<void> {
    if (!anilistId) return
    try {
        const { token, syncMembership } = await getAniListConfig()
        if (!token || !syncMembership) return
        const removed = { id, mangaUrl, normalizedTitle, at: Date.now() }
        await setAniListConfig(({ leaving }) => ({ leaving: { ...leaving, [anilistId]: removed } }), token)
        // The first can be a sync that already runs, and sent the removals before this one was there.
        tells = 2
        await sendRemovals()
    } catch (error) {
        warnOfRemoval(error)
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
    // When the last sync that ended had gone through every title.
    lastEnd: number
    // When the account was last asked why an entry is gone, and whether it answered.
    heardAt: number
    isHeard: boolean
    // The account keeps the time of every value and goes by the last thing the reader did. A status that is only found on
    // AniList is none, and must not bring back a title they removed on another device before.
    isDated: boolean
}

const HEAR_MS = 20_000

// Hears what was changed on the reader's other devices, and goes on without that when no answer comes. False then.
async function hearOrGoOn(oldMs = 0): Promise<boolean> {
    const tooLong = new Promise<boolean>(resolve =>
        AbortSignal.timeout(HEAR_MS).addEventListener("abort", () => resolve(false))
    )
    return await Promise.race([hearOtherDevices(oldMs), tooLong]).catch(() => false)
}

const wantsStatus = (config: AniListConfig): boolean => Boolean(config.statusPush || config.statusPull)

// Read titles always push progress. With membership sync on, unread titles that already have a cached AniList id are
// added to the list (as PLANNING) too - we don't resolve every library title to keep the request budget bounded. With
// status sync on, any title carrying an AniList id is in scope so its status can be reconciled even if it has no read
// progress (e.g. a dropped-before-reading title).
export const inSync = (m: LibraryManga, config: AniListConfig): boolean =>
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
    return manga && config.token === token && inSync(manga, config)
        ? { manga: asLinked(manga, config), config }
        : undefined
}

// The title's AniList id, looked up once and kept. Throws when AniList could not be asked, as every other question
// does. Only the id is stored. Do NOT stamp metadataUpdatedAt here: that field means "metadata enrichment
// (status/cover/genres) was attempted", and this sync fetched none of that - stamping it would make the enrichment
// pass skip the title for the full retry window.
async function findAniListId(manga: LibraryManga): Promise<number | undefined> {
    let failure: unknown
    const meta = await resolveMetadata(manga, error => (failure ??= error))
    if (!meta?.anilistId && failure) throw failure
    if (!meta?.anilistId) return undefined
    const now = await db.manga.get(manga.id)
    if (now?.anilistId !== undefined) return now.anilistId
    await setAnilistId(manga.id, meta.anilistId)
    return meta.anilistId
}

type EntryOnAniList = Awaited<ReturnType<typeof getViewerListEntry>>

// When the reader's entry last changed on AniList (which counts in seconds), 0 when AniList does not say.
const changedAt = (entry: EntryOnAniList): number => Math.min((entry?.updatedAt ?? 0) * 1000, Date.now())

export const numberHere = (manga: LibraryManga): number => Math.floor(manga.lastReadChapterNumber ?? 0)

// What an entry also has when nobody chose a status for it.
const isUnchosen = (status: string): boolean => status === "CURRENT" || status === "PLANNING"

// The entry has the status the last sync saw and was changed since, but nothing else in it is different: the status was
// set to another one and back. With another score, number or note it cannot be told, and is taken for that change alone.
const isSetBack = (entry: EntryOnAniList, { status, look }: StatusThere): boolean =>
    Boolean(look && entry?.look && entry.status === status && look.rest === entry.look.rest && look.at < entry.look.at)

// Since when an entry has the status it has. AniList only tells when anything in it changed, and every number that is
// sent there, by any device, is a change. So a status is as old as when it was first seen, and one seen for the first
// time as old as the entry, unless nobody chose it and the entry has the number of here, from after it was read here:
// then its time says when that number was sent.
function statusSince(
    manga: LibraryManga,
    entry: NonNullable<EntryOnAniList>,
    status: string,
    before: StatusThere | undefined,
    config: AniListConfig
): number {
    const at = changedAt(entry)
    if (before) return before.status === status ? Math.min(before.at, at) : at
    const { lastReadAt = 0, readingStatus, readingStatusUpdatedAt: setAt = Infinity } = manga
    // The version before kept no statuses, but its last whole sync sent a hold that was set here by then. An entry
    // that was changed after that sync and has no hold now got its status from the reader.
    const { lastSyncAt = 0, syncedFrom, statusPush } = config
    const wasSent = statusPush && syncedFrom === undefined && setAt < lastSyncAt
    if (wasSent && lastSyncAt < at && (readingStatus === "paused" || readingStatus === "dropped")) return at
    const isNumber = lastReadAt > 0 && lastReadAt <= at && entry.progress === numberHere(manga)
    // One stored here with that very time was taken over from there, by this device or another one.
    return isNumber && isUnchosen(status) && manga.readingStatusUpdatedAt !== at ? 0 : at
}

// Whether AniList got its status from another device that had not heard yet of the change that replaced it here: the
// reader set it after this device last looked there, and it came there before the account knew of the later one. It is as
// old as the reader's change then, not as the sending of it.
const isLateSending = (entry: EntryOnAniList, seen: number | undefined, replaced: ReplacedStatus): boolean =>
    seen !== undefined &&
    replaced.at > seen &&
    changedAt(entry) <= replaced.until &&
    entry?.status === (replaced.status?.toUpperCase() ?? "CURRENT")

// The status a title has here, and since when. Explicit = the RESOLVED kind is a user choice (paused/dropped/planning),
// not the raw readingStatus field: a title marked "planning" that has since been read resolves to a DERIVED "reading",
// which must not be treated as explicit. An explicit status stamps readingStatusUpdatedAt; a derived one is as old as the
// last read, or as the status that was cleared or taken over last. Do NOT fall back to `updatedAt` for the tiebreak -
// unrelated writes (the genre/status backfill) churn it, which would let a legacy title wrongly win last-writer over a
// genuinely newer remote change.
function statusHere(manga: LibraryManga) {
    const kind = localStatusKind(manga)
    const setAt = Math.min(manga.readingStatusUpdatedAt ?? 0, Date.now())
    const readAt = Math.min(manga.lastReadAt ?? 0, Date.now())
    const explicit = kind === "paused" || kind === "dropped" || (kind === "planning" && !isDefaultStatus(manga))
    return { kind, setAt, explicit, at: explicit ? setAt || readAt : Math.max(setAt, readAt) }
}

// The title with when it was newly linked to its entry, and what it was linked to before. An account that keeps one time
// for a whole title does not say that one moved: it comes as a new title then, and only this device still knows.
function asLinked(manga: LibraryManga, { relinked }: AniListConfig): LibraryManga {
    const known = manga.anilistSetAt === undefined ? relinked?.[manga.anilistId ?? 0] : undefined
    if (!known) return manga
    return { ...manga, anilistSetAt: known.at, ...(known.was ? { anilistWas: known.was } : {}) }
}

// Whether this device has not looked at the title's entry since the title was linked to it in place of another one.
const isNewLink = ({ anilistId = 0, anilistSetAt = 0 }: LibraryManga, config: AniListConfig): boolean =>
    anilistSetAt > (config.relinked?.[anilistId]?.at ?? 0)

// The status an entry had when the title was newly linked to it, as long as it still has that one: the reader gave it to
// the entry without this title in mind. Undefined for any other title.
function statusAtLink(manga: LibraryManga, entry: EntryOnAniList, config: AniListConfig): string | undefined {
    const { anilistId = 0, anilistSetAt } = manga
    if (anilistSetAt === undefined || !entry?.status) return undefined
    const known = isNewLink(manga, config) ? undefined : config.relinked?.[anilistId]?.status
    const before = config.statuses?.[anilistId]
    if (known === null || (before && isSetBack(entry, before))) return undefined
    const isSame = !known || known === entry.status || (isUnchosen(known) && isUnchosen(entry.status))
    return isSame ? (known ?? entry.status) : undefined
}

// Whether the status here is from before the title was newly linked to an entry that is `there`: it was not meant for
// that entry. Read chapters do take one on from Planning or Reading, but say nothing against what the reader chose there.
function isFromBeforeLink(manga: LibraryManga, there: string | undefined): boolean {
    const { explicit, setAt } = statusHere(manga)
    if (manga.anilistSetAt === undefined || there === undefined || (!explicit && isUnchosen(there))) return false
    return setAt <= manga.anilistSetAt
}

type StatusDecision = StatusSyncDecision & {
    since: number
    // What AniList has once this is done, for the next sync to go by.
    leaves?: StatusThere | undefined
}

// Which side's status goes over: with both directions on, the more recently changed one (last-writer). `lastSeen` is
// what the last sync saw or left on AniList, `replaced` the status the account had before the one set here.
function decideStatus(
    manga: LibraryManga,
    entry: EntryOnAniList,
    config: AniListConfig,
    lastSeen: StatusThere | undefined,
    replaced: ReplacedStatus | undefined
): StatusDecision {
    // Which status it had in between is not known, only that this one was chosen again after it.
    const before = lastSeen && isSetBack(entry, lastSeen) ? { ...lastSeen, status: "" } : lastSeen
    const { kind, setAt, explicit, at } = statusHere(manga)
    const status = entry?.status
    const seenSince = status ? statusSince(manga, entry, status, before, config) : 0
    const isLate = replaced !== undefined && isLateSending(entry, lastSeen?.seen, replaced)
    const since = isLate ? Math.min(seenSince, replaced.at) : seenSince
    const sent = before && before.status === status ? before.sent : undefined
    const there = status ? { status, at: since, ...(sent ? { sent } : {}) } : undefined
    if (kind === "unread") return { action: "none", since, leaves: there }
    // A series can end long after its last chapter was read, and no time here says so. Reading or Planning on AniList
    // is then only out of date, unless the reader put it there in place of another status than Planning.
    const chosenThere =
        (before && before.status !== status && before.status !== "PLANNING") || (setAt > 0 && setAt === since && !sent)
    const outOfDate = kind === "completed" && status !== undefined && isUnchosen(status) && !chosenThere
    // Another device can take over what AniList had just before this one sent its status, and stamp that later than the
    // reader set the one that was sent. Heard of here, it looks like the reader's last change. Were it sent back, the
    // other device would take over what was sent first, and so on for ever. So it is left alone until that device has
    // taken over what was sent. Only what was set, or read, after the sending is new for certain.
    const isHere = (s: string | undefined) =>
        s !== undefined && aniListStatusToLocal(s).readingStatus === (manga.readingStatus ?? null)
    const isOld = sent && since < at && at <= sent.at && isHere(sent.over) && !isHere(status)
    if (isOld && !outOfDate && config.statusPush) return { action: "none", since, leaves: there }
    const decision: StatusSyncDecision = !outOfDate
        ? resolveStatusSync({
              local: { kind, ts: at, explicit, clearedAt: setAt },
              remote: { ...(status ? { status } : {}), ts: since },
              push: Boolean(config.statusPush),
              pull: Boolean(config.statusPull)
          })
        : config.statusPush
          ? { action: "push", status: "COMPLETED" }
          : { action: "none" }
    if (decision.action === "push") {
        const over = since < at ? status : undefined
        return { ...decision, since, leaves: { status: decision.status, at, sent: { at: Date.now(), over } } }
    }
    // The same on both sides, but first seen with a number this device has not heard of yet. Whether its time is that of
    // the number can only be told once the chapter is known here.
    const early =
        decision.action === "none" && !before && isUnchosen(status ?? "") && entry!.progress > numberHere(manga)
    return { ...decision, since, leaves: early ? undefined : there }
}

// The title with the status of its series. The same series can be here from several sites, and those copies have one
// entry on AniList. What goes there is the status they would have as one title: did each copy send its own, they would
// take turns there for ever. So the last change wins, and as in one title, reading a chapter takes back what was set
// before it, and a plan to read says nothing once a chapter was read, but takes back what that copy had before. So does
// clearing the status of a copy that was never read.
async function asSeries(
    manga: LibraryManga,
    anilistId: number,
    config: AniListConfig,
    entry: EntryOnAniList
): Promise<LibraryManga> {
    const counts = (m: LibraryManga) =>
        m.anilistId === anilistId && inSync(m, config) && !isFromBeforeLink(m, entry?.status)
    const copies = (await db.manga.toArray()).map(m => asLinked(m, config)).filter(counts)
    const isRead = copies.some(m => !neverRead(m))
    const all = copies.map(statusHere)
    const statuses = all
        .filter(({ kind, explicit }) => kind !== "unread" && (kind !== "planning" || (explicit && !isRead)))
        .sort((a, b) => b.at - a.at || Number(b.explicit) - Number(a.explicit))
    const [last] = statuses
    if (copies.length < 2 || !last) return manga
    const isPutAside = statuses.some(it => it.explicit)
    const readingStatus = last.explicit ? last.kind : undefined
    const readingStatusUpdatedAt = isPutAside ? last.at : Math.max(...all.map(it => it.setAt))
    return { ...manga, readingStatus, readingStatusUpdatedAt } as LibraryManga
}

// Takes over the status the reader set on AniList, with the time it has there: it is no change made here, and loses
// to a later one on any side. Only a status that replaces a later one here, as AniList's always does with push off, is
// stamped with the time the round began, so a change the reader makes here while it runs is newer and is kept. With
// an account that dates every value it is stamped right after the one it replaces.
async function pullStatus(
    manga: LibraryManga,
    entry: EntryOnAniList,
    status: string,
    since: number,
    run: SyncRun,
    config: AniListConfig
): Promise<boolean> {
    const local = aniListStatusToLocal(status)
    const replacing = run.isDated ? foundAt(manga, run.startedAt) : run.startedAt
    const at = config.statusPush ? since : Math.max(replacing, since)
    if (!local.completed) {
        const readingStatus = local.readingStatus ?? undefined
        const held = manga.readingStatus === readingStatus
        if (held && since <= (manga.readingStatusUpdatedAt ?? 0)) return false
        await setReadingStatus(manga.id, readingStatus, held ? since : at)
        return true
    }
    // Only complete when the SERIES is actually finished per AniList AND a real total is known - never stamp
    // publication-finished from the user's list status alone (S7, same rule as import).
    if (entry?.totalChapters === undefined || !entry.seriesFinished) return false
    await markCompletedFromAniList(manga.id, entry.totalChapters, at, changedAt(entry))
    return true
}

// What becomes of a series that was on the reader's AniList list and has no entry there now. "off": the reader took it
// off, and every copy of it that was read here is dropped. "later": a copy was given a status after the round began, or
// the account did not say what another device did to the title, so the next round decides. "wanted": the reader added it
// again or took its status back after it was last known to be there, on this device or another one, or linked a title to
// it since. A title that came from an AniList import was not added again.
async function missingEntry(
    anilistId: number,
    config: AniListConfig,
    run: SyncRun
): Promise<"off" | "later" | "wanted"> {
    const copies = await db.manga.filter(m => m.anilistId === anilistId).toArray()
    const knownAt = run.onList.has(anilistId) ? run.startedAt : run.lastEnd
    const isNew = (m: LibraryManga) => m.addedAt > knownAt && m.sourceId !== "anilist.co"
    const isBack = (m: LibraryManga) => !m.readingStatus && (m.readingStatusUpdatedAt ?? 0) > knownAt
    const isLinked = (m: LibraryManga) => isNewLink(m, config)
    if (copies.length > 0 && (copies.every(isNew) || copies.some(isBack) || copies.some(isLinked))) return "wanted"
    if (!run.isHeard) return "later"
    let dropped = true
    for (const copy of copies) {
        if (neverRead(copy) || copy.readingStatus === "dropped" || !inSync(copy, config)) continue
        if (!(await dropRemovedFromAniList(copy.id, run.startedAt, run.isDated))) dropped = false
    }
    return dropped ? "off" : "later"
}

// `asked`: AniList got requests for this title, so the next one has to wait. `onList`: its id, when it is on the
// reader's list now, and `status` the one it has there. `off`: its id, when the reader took it off that list.
// `changedAt`: when the title was last changed here, as the sync saw it when it decided. `linked`: what this look says of
// an entry the title was newly linked to.
type TitleDone = {
    linked?: NonNullable<AniListConfig["relinked"]>
    asked?: boolean
    missed?: boolean
    onList?: number
    status?: StatusThere | undefined
    off?: number
    changedAt?: number
}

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

    // Its entry can also be gone because the title was removed on another device, and the account knows that by then.
    if (!onList && wasListed(before.config) && Date.now() - run.heardAt >= HEARD_JUST_NOW_MS) {
        run.heardAt = Date.now()
        run.isHeard = await hearOrGoOn()
    }

    const now = await asItIs(mangaId, token)
    // The questions fitted another state of the title: it gets another turn.
    if (!now || neverRead(now.manga) === read || (now.manga.anilistId ?? anilistId) !== anilistId) {
        return { asked: true }
    }
    result.checked++
    const { manga, config } = now
    const linkedWith = (status: string | null | undefined): Pick<TitleDone, "linked"> =>
        manga.anilistSetAt === undefined
            ? {}
            : { linked: { [anilistId]: { at: manga.anilistSetAt, status, was: manga.anilistWas } } }
    const done: TitleDone = { asked: true, changedAt: changedHere(manga, config), ...linkedWith(null) }

    // Off the list although it was on it: the reader took it off there. Pushing would put back the very entry they
    // removed. The same goes for a title dropped here, and for an unread one they took off before.
    if (!onList && wasListed(config)) {
        const fate = await missingEntry(anilistId, config, run)
        if (fate !== "wanted") return fate === "off" ? { ...done, off: anilistId } : done
    }
    if (!onList && config.syncMembership) {
        if (manga.readingStatus === "dropped" || (!read && config.offList?.includes(anilistId))) return done
    }

    const replaced = reconcile ? await replacedStatusOf(manga) : undefined
    const atLink = statusAtLink(manga, entry, config)
    // An entry the title was newly linked to is not paused, dropped or finished by what the title was before, and the
    // title not by what the entry was.
    const decide = (as: LibraryManga): StatusDecision => {
        const decision = decideStatus(as, entry, config, config.statuses?.[anilistId], replaced)
        const isOff = decision.action === "push" ? isFromBeforeLink(as, entry?.status) : atLink !== undefined
        if (decision.action === "none" || !isOff) return decision
        return { action: "none", since: decision.since, leaves: { status: entry!.status!, at: decision.since } }
    }
    let decision = reconcile ? decide(manga) : undefined
    // A pause or drop there that this copy does not have may be that of another copy, from before this one was read. With
    // pull on this copy takes it over, and the next chapter read takes it back.
    const isHeld = (status: string | undefined) => status === "PAUSED" || status === "DROPPED"
    const ofAnother = !config.statusPull && isHeld(entry?.status) && !isHeld(manga.readingStatus?.toUpperCase())
    if (decision?.action === "push" || (decision && ofAnother)) {
        decision = decide(await asSeries(manga, anilistId, config, entry))
    }
    if (decision?.action === "pullLocal") {
        if (await pullStatus(manga, entry, decision.status, decision.since, run, config)) result.statusPulled++
    }

    // Branch on neverRead, NOT on progress > 0 - a title read only to Ch 0 / 0.5 floors to 0 but is still read, so it
    // must push progress. Only a higher number goes out, so a sync never lowers AniList.
    const progressHere = numberHere(manga)
    const progress = read && (progressThere === undefined || progressHere > progressThere) ? [progressHere] : []
    const adds = !read && !onList && config.syncMembership
    let look = entry?.look
    if (decision?.action === "push") {
        look = await saveMediaStatus(token, anilistId, decision.status, ...progress)
        result.statusPushed++
    } else if (progress[0] !== undefined) {
        look = await saveViewerProgress(token, anilistId, progress[0])
    } else if (adds) {
        // Unread library title: add as PLANNING only when not already on the list, so an existing
        // CURRENT/COMPLETED status is never clobbered.
        await saveMediaStatus(token, anilistId, "PLANNING")
    }
    if (progress.length > 0) result.pushed++
    if (adds) result.added++
    // An entry that was only given a number gets a status from AniList, which the next look sees.
    const isSeen = reconcile && (onList || progress.length === 0)
    const isGiven = decision?.action === "push" || adds
    const known = isNewLink(manga, config) ? undefined : config.relinked?.[anilistId]?.status
    const linked = linkedWith(isGiven ? null : isSeen ? (atLink ?? null) : known)
    return {
        ...done,
        ...linked,
        onList: anilistId,
        status: decision?.leaves && { ...decision.leaves, look, seen: Date.now() }
    }
}

// AniList allows ~90 requests/min, and a title mostly takes two: what is there, and the change.
const pause = () => new Promise<void>(r => setTimeout(r, 1300))

// The titles of a new round, or with the ids of one (`had`) those that came since, as a title does that moves to another
// source, and those that changed here since their turn in it. The ones read last go first, so they reach AniList even
// when the rest takes many parts.
async function titlesToSync(config: AniListConfig, round?: AniListRound, had?: Set<string>): Promise<string[]> {
    const isDue = (m: LibraryManga) =>
        inSync(m, config) &&
        (!round || !had?.has(m.id) || changedHere(m, config) > (round.seen?.[m.id] ?? round.startedAt))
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

// Whether a switch was turned on since the round began: what it asks for was not done for the titles before.
const asksForMore = (config: AniListConfig, round: AniListRound): boolean =>
    switchedOn(config).some(name => !round.switches.includes(name))

// Does as much of the library as it can, from where the last part stopped, or from the top once every title was done.
async function syncPart(result: AniListSyncResult, goesOn: () => void): Promise<void> {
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
    let titles = open && !asksForMore(config, open) ? await getProtected<RoundTitles>("anilistRound") : undefined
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
        const total = titles.ids.length
        round = { startedAt, done: 0, total, missed: 0, tries: 0, switches: switchedOn(config), added: [] }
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
    await keep(round)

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
        listed: new Set(titles.onList ? [...(await getKnownMembership()), ...onList] : []),
        lastEnd: config.lastSyncAt ?? config.syncedFrom ?? Infinity,
        heardAt: 0,
        isHeard: false,
        isDated: (await getAccountProfile()).rules === 2
    }

    for (;;) {
        goesOn()
        const now = await getAniListConfig()
        const left = round.total - round.done
        if (now.token !== token || (anilistSyncAborted && left > 0)) return
        if (asksForMore(now, round)) return await syncPart(result, goesOn)
        if (left === 0) {
            // What came or was read here since goes out too before the reader is told that the sync is done.
            const ids: string[] = titles.ids.slice(0, round.total)
            const again = await titlesToSync(now, round, new Set(ids))
            if (again.length === 0) break
            titles = { ...titles, ids: [...ids, ...again] }
            await setProtected("anilistRound", titles)
            await keep({ ...round, total: titles.ids.length })
            await pause()
            continue
        }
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
        const { onList: here, off, status, changedAt: changed = changedBefore } = title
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
                switches: switchedOn(now),
                added: isNew ? [...round.added, here] : round.added,
                ...(changed > round.startedAt ? { seen: { ...round.seen, [mangaId]: changed } } : {})
            },
            held => {
                const relinked = title.linked && { relinked: { ...held.relinked, ...title.linked } }
                if (off !== undefined) {
                    return {
                        ...relinked,
                        gone: plus(held.gone, off),
                        offList: plus(held.offList, off),
                        ...forgetStatus(held, off)
                    }
                }
                if (here === undefined) return { ...relinked }
                return {
                    ...relinked,
                    gone: minus(held.gone, here),
                    offList: minus(held.offList, here),
                    ...(status ? { statuses: { ...held.statuses, [here]: status } } : {})
                }
            }
        )
        if (title.asked && round.done < round.total) await pause()
    }

    // Persist the membership known as of this completed round: the remote list unioned with everything the pushes
    // added, so the next one can tell a real removal from a title the user never tracked. An id that was known and is
    // off the list now stays known until its title here was dropped. Without a list, as for a new account that has
    // none yet, only what this round put or found there is added.
    const { gone, knownMembership = [] } = await getAniListConfig()
    const off = new Set(gone)
    if (config.syncMembership && titles.onList) {
        const inLibrary = new Set((await db.manga.toArray()).map(m => m.anilistId))
        const known = [...run.listed].filter(id => !off.has(id) && (run.onList.has(id) || inLibrary.has(id)))
        await setKnownMembership(known, token)
    }
    const added = titles.onList ? [] : round.added
    // Only now is it a finished sync: until then the page says how far it got.
    await setAniListConfig(
        {
            ...(round.total === 0 || round.missed < round.total ? { lastSyncAt: Date.now() } : {}),
            syncedFrom: round.startedAt,
            missed: round.missed,
            ...(added.length > 0
                ? { knownMembership: [...new Set([...knownMembership, ...added])].filter(id => !off.has(id)) }
                : {}),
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
        await whileBusy(goesOn => syncPart(result, goesOn))
        return result
    } finally {
        anilistSyncRunning = false
        anilistSyncAborted = false
        await configureAniListAlarm()
        void sendRemovals()
    }
}

const HEARD_LONG_AGO_MS = 30 * 60_000

// The alarm went off: the next part of an open sync, or a new one. The alarm of the last part, a minute later, can
// outlive a background that was stopped right after it, and is no reason to go through the library again. A new sync, and
// one that lay still, for instance while the browser was closed, first hears what was changed on the reader's other
// devices, or it would send AniList what is out of date here. It goes on without that when no answer comes. One that
// AniList does not answer lies still too, and tries every ten minutes: the account is not asked that often.
export async function runDueAniListSync(): Promise<void> {
    const config = await getAniListConfig()
    const { round } = config
    if (!round && !(config.autoSync && minutesSinceAniListSync(config) >= 60)) return await configureAniListAlarm()
    const layStill = !round || Date.now() - (round.at ?? round.startedAt) >= HEARD_LONG_AGO_MS
    if (layStill && (await syncDataAllowed())) {
        await configureAniListAlarm(true)
        await hearOrGoOn(round ? HEARD_LONG_AGO_MS : 0)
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
    leaving: undefined,
    statuses: undefined,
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
        // Turned on again much later, it would delete entries the reader has kept there since.
        if (patch.syncMembership === false) patch.leaving = undefined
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
