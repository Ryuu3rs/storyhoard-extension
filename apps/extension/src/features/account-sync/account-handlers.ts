import { idSchema } from "@amr/contracts"
import { normalizeTitle } from "@amr/normalize"
import { titleKey } from "../../core/work-identity"
import {
    CLOCK_SKEW_MS,
    clampTimestamp,
    db,
    healFutureUpdatedAt,
    isHttpUrl,
    type LibraryManga
} from "../../core/db/database"
import { foldMovedTitle, removeSyncedMangaUnlessNewer } from "../../core/repositories/library"
import type { ActKey } from "../../core/repositories/act-times"
import { type AccountSide, createBackup, movesOf, sanitizeMangaRow } from "../../core/repositories/backups"
import {
    addSyncedManga,
    applySyncAnswer,
    clearSyncShadows,
    forgetGoneShadows,
    forgetShownTimes,
    forgetSyncShadow,
    forgetSyncShadows,
    liveShadow,
    mergeSyncedManga,
    outdateRewrittenShadows,
    outdateSyncShadows,
    patchSyncedManga,
    readSyncShadows,
    saveSyncShadow,
    saveSyncShadows,
    noteBeforeMove,
    withEarlier,
    type SyncShadow
} from "../../core/repositories/shadows"
import { placeAt } from "../../core/repositories/former-ids"
import { forgetRemovedPlaces, givePlacesToLaterTitle, noteRemovedPlaces } from "../../core/repositories/removed-places"
import { isDefaultStatus, RESET_STAMPS, touchedMark } from "../../core/repositories/title-fields"
import { changedLink } from "../../core/repositories/titles"
import { recordAnalyticsEvent } from "../../core/repositories/analytics"
import { libraryMangaSchema } from "../../core/validate"
import { isPublicCoverUrl } from "../../core/cover-url"
import { isChapterLink } from "../../core/chapter-link"
import {
    AccountAuthError,
    AccountSuspendedError,
    apiAccountStatus,
    apiWallet,
    apiLinkCommunity,
    apiPull,
    apiPush,
    canGetNewId,
    changeAccount,
    clearAccountProfile,
    clearTombstones,
    commitForAccountRun,
    detectedIdsOf,
    detectedSiteOf,
    forgetLegacyRefusedRows,
    forgetPendingForOtherAccount,
    forgetMovedTitles,
    forgetTombstones,
    getAccountProfile,
    getMovedTitles,
    getRemovals,
    getTombstoneMoves,
    getTombstones,
    isBackAfter,
    isCurrentAccountRun,
    noteHeardRemovals,
    noteMovedTitles,
    recordTombstone,
    recordTombstones,
    recordUndone,
    setClockBack,
    StaleAccountSyncError,
    startAccountRun,
    toSyncItem,
    updateAccountProfile,
    whereDetected,
    CLOCKS,
    DATED_RULES,
    SYNC_RULES,
    type AccountClocks,
    type AccountProfile,
    type AccountRun,
    type AccountStatus,
    type AskedRules,
    type ParkedRemoval,
    type PushResult,
    type Removed,
    type SentTimes,
    type SyncItem
} from "./account"
import {
    actsOn,
    clockOnAccount,
    isLaterAct,
    latestActs,
    outlives,
    parseRemoved,
    parseTimes,
    timesAfter,
    unheardActs,
    unsentActs
} from "./act-rules"
import { accountAlarmName, configureAccountAlarm } from "../../background/alarms"
import { userSourcesReady, userSourcesRegistered } from "../../background/user-sources-ready"
import {
    followedSourceForDetected,
    isDetectedSourceId,
    isJoinedOnAccount,
    canHaveOlderName,
    isNamedAnew,
    isReadSource,
    joinOlderNames,
    moveTitlesUnder,
    olderIdsOf
} from "../sources"
import { cleanSavedNames, isNameGivenHere, joinCutNames, noteTitlesRemoved, removalHeard, tabListing } from "../on-page"
import { diag } from "../../core/log"
import { fromExtensionPage, type HandlerMap } from "../../background/handler-types"
import { communityAllowed, getCommunityProfile } from "../community"
import { sendRemovals } from "../anilist"
import { whileBusy } from "../self-update"
import { syncDataAllowed } from "./sync-data-permission"
import {
    buildPatch,
    MERGED_FIELDS,
    mergePulled,
    noteAfterMove,
    ownNote,
    READER_FIELDS,
    same,
    type KnownAccount,
    type MergedField,
    type SyncValues,
    type ValueHistory
} from "./sync-merge"
import {
    MANUAL_SOURCE_ID,
    WORK_SOURCE_ID,
    hasNoSite,
    isWorkId,
    workIdOfRowId,
    workRowUrl
} from "../../core/work-identity"

const PUSH_BATCH = 400
// An account that takes longer notes takes 8 MB at once.
const PUSH_BATCH_BYTES = 4_000_000
const MAX_PULL_PAGES = 200
const STATUSES = new Set(["unknown", "ongoing", "completed", "hiatus", "cancelled"])
const READING = new Set(["paused", "dropped", "planning"])
const READING_DIRECTIONS = new Set(["ltr", "rtl", "vertical"])
const PAGE_FITS = new Set(["width", "height", "contain", "original", "actual"])
const READER_THEMES = new Set(["auto", "light", "dark"])
const ADDRESS_FIELDS = ["sourceId", "sourceMangaId", "mangaUrl"] as const
const SITE_FIELDS = [...ADDRESS_FIELDS, "manualTracking"] as const
// What a site or a lookup says of a title, which one copy of it has as good as another.
const SERIES_FIELDS: ReadonlySet<string> = new Set([
    ...ADDRESS_FIELDS,
    "title",
    "normalizedTitle",
    "anilistId",
    "coverUrl",
    "genres",
    "status"
])

type Status = LibraryManga["status"]

function pickStatus(v: string | null | undefined): Status {
    return STATUSES.has(v ?? "") ? (v as Status) : "unknown"
}

function pickReading(v: string | null | undefined): LibraryManga["readingStatus"] {
    return READING.has(v ?? "") ? (v as LibraryManga["readingStatus"]) : undefined
}

function pickRating(v: number | null | undefined): number | undefined {
    if (typeof v !== "number") return undefined
    const r = Math.round(v)
    return r >= 1 && r <= 5 ? r : undefined
}

const text = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v : undefined)
const finite = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined)
const flag = (v: unknown): boolean | undefined => (typeof v === "boolean" ? v : undefined)
const strings = (v: unknown): string[] | undefined => {
    if (!Array.isArray(v)) return undefined
    const kept = v.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    return kept.length > 0 ? kept : undefined
}

// How far this device's clock runs ahead of the account's, as the last sync found it; 0 for less than a minute.
let clockAhead = 0
// The same to the second, below zero for a clock that is behind.
let aheadOfAccount = 0
const accountNow = () => Date.now() - clockAhead
// How far it runs behind. A removal is believed by the account's clock: seen as earlier than it is, it would lose to what
// the title here had before it.
let clockBehind = 0

// An account time from before this is no clock.
const EARLIEST_CLOCK = Date.UTC(2025, 0)
// The latest time the account takes.
const LATEST_CLOCK = 253_402_300_799_999

// The times the account holds for a title, none later than this device can believe. A device whose clock was wrong
// may have left one that has not come yet.
function believable(row: Record<string, unknown>, now = accountNow()) {
    const times: AccountClocks = {}
    const accountClocks: AccountClocks = {}
    for (const clock of CLOCKS) {
        const at = row[clock]
        const believed = clampTimestamp(at, now)
        if (believed === undefined) continue
        times[clock] = believed
        const held = Math.trunc(Number(at))
        if (held > believed && held < LATEST_CLOCK) accountClocks[clock] = held
    }
    return { ...times, accountClocks: Object.keys(accountClocks).length > 0 ? accountClocks : undefined }
}

const believableTimes = (at: SentTimes | undefined): SentTimes =>
    Object.fromEntries(Object.entries(at ?? {}).map(([key, time]) => [key, clampTimestamp(time, accountNow())!]))

// A pulled row is untrusted input: it is checked field by field like an imported file row, and a row
// without a usable id, title or timestamp is refused so one bad row cannot end the sync.
export function parseSyncItem(raw: unknown, now = accountNow()): SyncItem | undefined {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
    const r = raw as Record<string, unknown>
    const clientId = text(r["clientId"])
    const times = believable(r, now)
    const { clientUpdatedAt } = times
    if (!idSchema.safeParse(clientId).success || !clientId || clientUpdatedAt === undefined) return undefined
    const title = text(r["title"])?.trim()
    if (r["deleted"] === true) {
        const [gone, removed] = [believable(r, now + clockBehind), parseRemoved(r["removed"])]
        return {
            ...{ clientId, title: title ?? clientId, normalizedTitle: clientId, deleted: true },
            clientUpdatedAt: gone.clientUpdatedAt!,
            ...(gone.accountClocks ? { accountClocks: gone.accountClocks } : {}),
            ...(removed ? { removed: { ...removed, at: clampTimestamp(removed.at, now + clockBehind)! } } : {})
        }
    }
    if (!title) return undefined
    const mangaUrl = text(r["mangaUrl"])
    const anilistId = finite(r["anilistId"])
    const item: SyncItem = {
        clientId,
        title,
        normalizedTitle: text(r["normalizedTitle"])?.trim() || normalizeTitle(title),
        clientUpdatedAt,
        accountClocks: times.accountClocks,
        anilistId: anilistId !== undefined && Number.isInteger(anilistId) && anilistId > 0 ? anilistId : null,
        sourceId: text(r["sourceId"]) ?? null,
        sourceMangaId: text(r["sourceMangaId"]) ?? null,
        mangaUrl: mangaUrl && isHttpUrl(mangaUrl) ? mangaUrl : null,
        coverUrl: isPublicCoverUrl(r["coverUrl"]) ? r["coverUrl"] : null,
        genres: strings(r["genres"]) ?? null,
        status: text(r["status"]) ?? null,
        readingStatus: text(r["readingStatus"]) ?? null,
        readingStatusUpdatedAt: times.readingStatusUpdatedAt ?? null,
        progressResetAt: times.progressResetAt ?? null,
        latestResetAt: times.latestResetAt ?? null,
        rating: finite(r["rating"]) ?? null,
        lastReadChapterNumber: finite(r["lastReadChapterNumber"]) ?? null,
        latestChapterNumber: finite(r["latestChapterNumber"]) ?? null,
        lastReadAt: clampTimestamp(r["lastReadAt"], now) ?? null,
        notes: typeof r["notes"] === "string" ? r["notes"] : null,
        categories: strings(r["categories"]) ?? null,
        onHold: flag(r["onHold"]) ?? null,
        manualTracking: flag(r["manualTracking"]) ?? null,
        nsfw: flag(r["nsfw"]) ?? null,
        pageWidthPct: finite(r["pageWidthPct"]) ?? null,
        readingDirection: text(r["readingDirection"]) ?? null,
        pageFit: text(r["pageFit"]) ?? null,
        noGapContinuous: flag(r["noGapContinuous"]) ?? null,
        continuousScroll: flag(r["continuousScroll"]) ?? null,
        readerTheme: text(r["readerTheme"]) ?? null,
        workId: isWorkId(r["workId"]) ? r["workId"] : null
    }
    if ("at" in r) item.at = parseTimes(r["at"])
    // Only a row that states it: an absent link is not a clear.
    if ("lastReadChapterUrl" in r) {
        item.lastReadChapterUrl = isChapterLink(r["lastReadChapterUrl"]) ? r["lastReadChapterUrl"] : null
    }
    if ("displayTitle" in r) item.displayTitle = text(r["displayTitle"])?.trim() ?? null
    if ("displayCoverUrl" in r)
        item.displayCoverUrl = isPublicCoverUrl(r["displayCoverUrl"]) ? r["displayCoverUrl"] : null
    return item
}

const orNull = <T>(value: T | undefined): T | null => value ?? null

// A checked pulled row reduced to values this extension can hold, so a value it would refuse is never
// mistaken for a local edit. Source fields are left out when empty, because a device that doesn't hold them
// must not blank them.
export function normalizeRemote(item: SyncItem): SyncValues {
    const width = item.pageWidthPct
    const values: SyncValues = {
        clientId: item.clientId,
        title: item.title,
        normalizedTitle: item.normalizedTitle || normalizeTitle(item.title),
        anilistId: item.anilistId ? item.anilistId : null,
        coverUrl: item.coverUrl || null,
        genres: item.genres?.length ? item.genres : null,
        status: pickStatus(item.status),
        readingStatus: orNull(pickReading(item.readingStatus)),
        readingStatusUpdatedAt: item.readingStatusUpdatedAt ?? null,
        progressResetAt: item.progressResetAt ?? null,
        latestResetAt: item.latestResetAt ?? null,
        rating: orNull(pickRating(item.rating)),
        lastReadChapterNumber: typeof item.lastReadChapterNumber === "number" ? item.lastReadChapterNumber : null,
        latestChapterNumber: typeof item.latestChapterNumber === "number" ? item.latestChapterNumber : null,
        lastReadAt: typeof item.lastReadAt === "number" ? item.lastReadAt : null,
        notes: item.notes || null,
        categories: item.categories?.length ? item.categories : null,
        onHold: typeof item.onHold === "boolean" ? item.onHold : null,
        manualTracking: typeof item.manualTracking === "boolean" ? item.manualTracking : null,
        nsfw: typeof item.nsfw === "boolean" ? item.nsfw : null,
        // Clamp to the same 30-100 range the UI enforces, so a corrupt or crafted server value can't reach
        // the reader as an out-of-range width.
        pageWidthPct: typeof width === "number" && width >= 30 && width <= 100 ? width : null,
        readingDirection: READING_DIRECTIONS.has(item.readingDirection ?? "") ? item.readingDirection! : null,
        pageFit: PAGE_FITS.has(item.pageFit ?? "") ? item.pageFit! : null,
        noGapContinuous: typeof item.noGapContinuous === "boolean" ? item.noGapContinuous : null,
        continuousScroll: typeof item.continuousScroll === "boolean" ? item.continuousScroll : null,
        readerTheme: READER_THEMES.has(item.readerTheme ?? "") ? item.readerTheme! : null,
        clientUpdatedAt: item.clientUpdatedAt,
        accountClocks: item.accountClocks
    }
    if ("lastReadChapterUrl" in item) {
        values.lastReadChapterUrl = values.lastReadChapterNumber === null ? null : (item.lastReadChapterUrl ?? null)
    }
    if (item.sourceId) values.sourceId = item.sourceId
    if (item.sourceMangaId) values.sourceMangaId = item.sourceMangaId
    if (item.mangaUrl) values.mangaUrl = item.mangaUrl
    if (item.at) values.at = item.at
    return values
}

// Sync values as stored on a library row: null clears the field. A name from the account is no longer the page's.
const NOT_LOCAL: ReadonlySet<string> = new Set(["clientId", "clientUpdatedAt", "accountClocks", "at"])
function toLocalPatch(changes: SyncValues, local?: LibraryManga): Record<string, unknown> {
    const patch: Record<string, unknown> = local ? { ...changedLink(local, changes.anilistId) } : {}
    for (const [field, value] of Object.entries(changes)) {
        if (NOT_LOCAL.has(field)) continue
        patch[field] = value ?? undefined
    }
    if (changes.title) patch["pageName"] = undefined
    return patch
}

// The read-only values the server decides, and the clocks that travel with the fields. These never count
// as local edits, so they are applied whichever row is newer. An account that dates every value may
// lower the time of a status that has not come yet: such a time is not taken, and one it was told of or showed before, as
// `known` tells, gives way. It answers with a reset as that was sent.
function serverValues(local: LibraryManga | undefined, item: SyncItem, known?: SyncValues): Record<string, unknown> {
    const patch: Record<string, unknown> = {}
    if ("displayTitle" in item && (item.displayTitle ?? undefined) !== local?.displayTitle) {
        patch["displayTitle"] = item.displayTitle ?? undefined
    }
    if ("displayCoverUrl" in item && (item.displayCoverUrl ?? undefined) !== local?.displayCoverUrl) {
        patch["displayCoverUrl"] = item.displayCoverUrl ?? undefined
    }
    if (item.workId && item.workId !== local?.workId) patch["workId"] = item.workId
    for (const stamp of ["readingStatusUpdatedAt", "progressResetAt", "latestResetAt"] as const) {
        const theirs = item[stamp]
        const isLowered = stamp === "readingStatusUpdatedAt" && item.accountClocks?.[stamp] !== undefined
        if (item.at && isLowered) continue
        const isKnown = item.at && typeof known?.[stamp] === "number" && known[stamp] === local?.[stamp]
        if (typeof theirs === "number" && (isKnown || theirs > (local?.[stamp] ?? 0))) patch[stamp] = theirs
    }
    return patch
}

// A synced delete also wipes the title's chapters, history and bookmarks, which the account does not hold,
// so they could not come back any other way. One backup per sync covers every delete in it. If the
// backup fails this throws, which ends the sync with the title still here.
let backedUpThisSync = false
async function backupBeforePulledDelete(): Promise<void> {
    if (backedUpThisSync) return
    await createBackup("pre-sync-delete")
    backedUpThisSync = true
}

// `removedAt` is when the title was removed. One added since at one of its places is that title, read again there.
async function removePulled(
    local: LibraryManga,
    deletedAt: number,
    tabs = tabListing(),
    removedAt = deletedAt
): Promise<boolean> {
    await noteTitlesRemoved([local], tabs).catch(() => undefined)
    await noteRemovedPlaces([local])
    const isRemoved = await removeSyncedMangaUnlessNewer(local.id, deletedAt)
    if (isRemoved) await givePlacesToLaterTitle(local, removedAt)
    else await forgetRemovedPlaces([local.id])
    return isRemoved
}

async function followedSiteOf(sourceId: string | null | undefined): Promise<string | undefined> {
    if (!sourceId || !isDetectedSourceId(sourceId)) return undefined
    await userSourcesReady()
    return followedSourceForDetected(sourceId)
}

// The source the titles of a detected site belong under here: the site once it is added, and else the detected one.
const placeOf = async (sourceId: string): Promise<string> => (await followedSiteOf(sourceId)) ?? sourceId

// Detected copies pulled this run by detected source, with the source they belong under. They move once the
// whole pull is in, so the site's own copy from the account is merged first and the move can tell which copy
// changed later. Outside a sync run this is undefined and a copy moves as it arrives.
let pendingPromotions: Map<string, string> | undefined
// Removals pulled this run of titles that can have gone into the one another device has of the series, which may still
// come. They wait until the copies have moved, so what was read of such a title here goes there too.
let pendingRemovals: SyncItem[] | undefined

async function promotePulled(detectedSourceId: string, place: string): Promise<boolean> {
    const options = { fromSync: true, removedHere: await getTombstones() }
    const moved = place === detectedSourceId ? 0 : await moveTitlesUnder(detectedSourceId, place, options)
    return (await joinOlderNames(place, options)) + moved > 0
}

// The title a removal is about, if it stays here. When another device put it into the older title of its series, it goes
// there on this device too. Where that one counts another series by now it is placed again, as no reader removed it.
async function afterJoin({ clientId, clientUpdatedAt }: SyncItem): Promise<LibraryManga | undefined> {
    const local = await db.manga.get(clientId)
    if (!local || placedHereAt(local) > clientUpdatedAt || !(await isJoinedOnAccount(local, clientUpdatedAt)))
        return local
    const options = { fromSync: true, removedHere: await getTombstones() }
    await joinOlderNames(local.sourceId, options, clientId)
    await placeAgain(clientId, clientUpdatedAt)
    return db.manga.get(clientId)
}

async function placeAgain(clientId: string, removedAt: number): Promise<void> {
    const placedAt = Math.max(Date.now(), removedAt + 1)
    await patchSyncedManga(clientId, { placedAt, restoredAt: placedAt, updatedAt: placedAt })
}

// The ids that a title on a detected site can be moved from, in the order they tell: its own, that of the series its
// address is in, and those of the series last read in it.
type DetectedTitle = Pick<SyncItem, "sourceMangaId" | "mangaUrl" | "lastReadChapterUrl"> & { sourceUrl?: string }
function movedFrom(id: string, title: DetectedTitle): string[] {
    const { mangaUrl, sourceUrl, lastReadChapterUrl } = title
    return [id, ...detectedIdsOf(title, [lastReadChapterUrl, sourceUrl === mangaUrl ? undefined : sourceUrl])]
}

// Whether a title is one that a detected title became when its site was added.
function isMovedTo(own: LibraryManga, id: string, title: DetectedTitle): boolean {
    const ids = detectedIdsOf(own)
    return movedFrom(id, title).some(from => ids.includes(from))
}

// Moves the copies a pull queued. Runs even when the pull failed partway, so a copy already pulled is not left
// as a second source for its site, and one failing move does not hold back the rest.
async function promoteQueued(queued: Map<string, string>): Promise<boolean> {
    let changed = false
    for (const [detectedSourceId, place] of queued) {
        try {
            // The site may have been removed while the pull ran.
            if ((await placeOf(detectedSourceId)) !== place) continue
            changed = (await promotePulled(detectedSourceId, place)) || changed
        } catch (error) {
            diag.warn("account-sync", "could not move a pulled copy under its site", {
                sourceId: detectedSourceId,
                error: String(error)
            })
        }
    }
    return changed
}

// The values here merged with those the account shows. `known` is what it showed before, `noted` the same of the note:
// one a restore put back here is no change of the reader's.
function mergeShown(
    local: LibraryManga,
    known: KnownAccount | undefined,
    values: SyncValues,
    history: ValueHistory,
    noted = known
): { mine: SyncItem; changes: SyncValues } {
    const mine = { ...toSyncItem(local), notes: ownNote(local.notes, noted) }
    if (values.at) Object.assign(mine, { at: actsOn(local, true) })
    const shown = values.at ? { ...values, at: believableTimes(values.at) } : values
    const fromFile = !!local.notes && local.notes === local.fileNote
    const isBack = local.restoredAt !== undefined || local.imported !== undefined
    const { changes } = mergePulled(mine, known, shown, local.updatedAt, { ...history, fromFile, isBack })
    if (!("notes" in changes) && !same(mine.notes, local.notes)) changes.notes = mine.notes
    return { mine, changes }
}

// The times of the values a title here ends with after `changes`. None when the account keeps no times.
function timesWith(
    local: LibraryManga,
    values: SyncValues,
    changes: SyncValues,
    known?: KnownAccount
): Record<string, unknown> {
    if (!values.at) return {}
    const mine = { ...toSyncItem(local), at: actsOn(local, true) }
    return timesAfter(mine, { ...values, at: believableTimes(values.at) }, { ...mine, ...changes }, known)
}

// Whether a title has another series here than the one it moved to on another device. The last chapter read comes from
// the account, so the address and the chapters here tell.
async function countsAnother(
    title: LibraryManga,
    to: string | undefined,
    movedTo: (ids: string[]) => string | undefined
): Promise<boolean> {
    if (!to) return true
    if (movedTo([whereDetected(title.id), ...detectedIdsOf(title)])) return false
    const chapters = await db.chapters.where("mangaId").equals(title.id).toArray()
    const urls = chapters.map(({ url }) => url)
    return urls.length > 0 && !detectedIdsOf(title, urls).some(id => movedTo([id]) === to)
}

// Whether 0.35.3 can have given this title that id of an added site, which other series there can have had too.
const isOnceNamed = ({ mangaUrl, lastReadChapterUrl }: LibraryManga, id: string): boolean =>
    olderIdsOf(mangaUrl, [lastReadChapterUrl]).includes(whereDetected(id))

// Titles the account shows as removed that only moved: a device that adds a site takes them from their detected id to
// that site, and the account names no reason. It is a move when the site's title is here and on the account. Then it is
// no removal here either: all the reader has under the old id goes on in that title. Takes them out of `gone`. One that
// 0.35.3 named after a folder can count another series here than the title that moved: it stays, placed here again. An
// added site gives such a title the name of its series as well, once it is added again. There the reader can also have
// removed it, and it moved when the account has a title changed since that can have had its name (see leftAt).
// An account that names the reason is taken at its word.
async function foldMoved(gone: Map<string, SyncItem>): Promise<void> {
    await foldToldMoves(gone)
    const rows = await db.manga.bulkGet([...gone.keys()])
    const here = new Map(rows.flatMap(title => (title ? [[title.id, title] as const] : [])))
    const left = [...gone.keys()].filter(id => !gone.get(id)!.removed && canGetNewId(id, here.get(id)))
    const sites = new Set(left.map(id => whereDetected(id).split(":manga:")[0]))
    if (sites.size === 0) return
    const library = await db.manga.toArray()
    const onSite = library.filter(
        own => !isDetectedSourceId(own.sourceId) && !gone.has(own.id) && sites.has(detectedSiteOf(own))
    )
    const shown = await db.syncShadow.bulkGet(onSite.map(own => own.id))
    const live = onSite.filter((_, i) => liveShadow(shown[i]))
    const changedAt = new Map(shown.map(row => [row?.clientId, clockOnAccount(row)]))
    const ids = live.map(own => [own.id, detectedIdsOf(own)] as const)
    // The name the site gives it counts before the one its address gives.
    const byId = new Map<string, string>()
    for (const at of [1, 0]) for (const [to, from] of ids) if (from[at]) byId.set(from[at], to)
    const [moved, waiting] = [await getMovedTitles(), await getTombstoneMoves()]
    const moves = new Map<string, string>()
    const movedTo = (ids: string[]) => ids.map(id => byId.get(id)).find(Boolean)
    for (const from of left) {
        // One the reader removed here starts over when it is read again.
        if (moved[from] === "") continue
        const title = here.get(from)
        const old = whereDetected(from)
        const to = movedTo(title ? movedFrom(old, title) : [from])
        const removedAt = gone.get(from)!.clientUpdatedAt
        const others = live.filter(own => isOnceNamed(own, from))
        const hasMoved = to || old === from || others.some(own => changedAt.get(own.id)! > removedAt)
        if (title && others.length > 0 && hasMoved && (await countsAnother(title, to, movedTo)))
            await placeAgain(from, removedAt)
        else if (to) moves.set(from, to)
    }
    await noteMovedTitles([...moves])
    for (const [from, to] of moves) {
        if (here.has(from)) await foldMovedTitle(from, to)
        else if (waiting[from] === undefined) await forgetSyncShadow(from)
        gone.delete(from)
    }
}

const removalOf = (raw: SyncItem | undefined): Removed | undefined => raw && parseSyncItem(raw)?.removed

// The titles whose removal names the id they have now go into the title there with what the reader has here. One the
// reader put here again since stays. Where that title was removed as well, its removal is about this one too.
async function foldToldMoves(gone: Map<string, SyncItem>): Promise<void> {
    const moved = await getMovedTitles()
    const waiting = await getTombstoneMoves()
    for (const [from, raw] of [...gone]) {
        const removed = removalOf(raw)
        if (removed?.why !== "moved" || moved[from] === "") continue
        const title = await db.manga.get(from)
        if (title && !canGetNewId(from, title) && outlives((await actsHere(title)).acts, toSyncItem(title), removed))
            continue
        let to: string | undefined = removed.to!
        for (let steps = 0; steps < 8 && to !== undefined; steps++) {
            const next: Removed | undefined = removalOf(gone.get(to))
            if (next?.why !== "moved" && (next || (await db.manga.get(to)))) break
            to = next?.to ?? (moved[to] || undefined)
        }
        const own = to === undefined || to === from ? undefined : await db.manga.get(to)
        if (own) {
            await noteMovedTitles([[from, own.id]])
            if (title) await foldMovedTitle(from, own.id, isMovedTo(own, from, title))
            else if (waiting[from] === undefined) await forgetSyncShadow(from)
            gone.delete(from)
        } else if (to !== undefined && removalOf(gone.get(to))) gone.set(from, { ...gone.get(to)!, clientId: from })
    }
}

// What the reader did with a title here and when, for a removal to be judged by. `shown` is what the account last showed
// of it, unless it was put here again after a removal that is still to be sent.
async function actsHere(local: LibraryManga): Promise<{ acts: SentTimes; shown: SyncShadow | undefined }> {
    const stored = await db.syncShadow.get(local.id)
    const parked = (await getTombstones())[local.id] ?? Infinity
    const shown = stored?.title === undefined || stored.gone || placedHereAt(local) > parked ? undefined : stored
    const acts = actsOn(local, shown !== undefined)
    return { acts: shown ? unsentActs(toSyncItem(local), acts, shown) : acts, shown }
}

// Whether a title here stays that the account has as removed. One that moved into a title which is not here any more
// stays with what the account has not seen of it, put here again. It "waits" while that title is one that moved into this
// one here: the account has yet to say which of the two stands.
async function staysAfter(local: LibraryManga, removed: Removed, clock: number): Promise<boolean | "waits"> {
    if (await isBackAfter(local.id, clock)) return true
    const { acts, shown } = await actsHere(local)
    if (outlives(...unheardActs(acts, toSyncItem(local), shown), removed)) return true
    if (removed.why !== "moved") return false
    if ((await getTombstoneMoves())[removed.to!] === local.id) return "waits"
    const mine = toSyncItem(local)
    if (shown && READER_VALUES.every(field => same(mine[field], shown[field]))) return false
    await placeAgain(local.id, removed.at)
    return true
}

// Removes a title here as the account says. What was read further here goes to the account with the same removal, for the
// title to go on from there if the reader adds it to another one.
async function removeAsTold(
    local: LibraryManga,
    removed: Removed,
    tabs: ReturnType<typeof tabListing>
): Promise<boolean> {
    await backupBeforePulledDelete()
    const { why } = removed
    const { shown } = await actsHere(local)
    if (why !== "moved" && (local.lastReadChapterNumber ?? -1) > (shown?.lastReadChapterNumber ?? -1)) {
        await recordTombstones([local.id], undefined, removed.at, why)
    }
    await forgetSyncShadow(local.id)
    return removePulled(local, Math.max(removed.at, local.updatedAt), tabs, removed.at)
}

// The reader removed a title on one device that had another id on the other: the removal is about the title `to` too,
// unless they did something with that one since, or joined it with another title.
async function removeWhereMoved(to: string, removed: Removed, tabs: ReturnType<typeof tabListing>): Promise<void> {
    const own = await movedHere(to)
    if (!own) return
    const { acts, shown } = await actsHere(own)
    if (outlives(latestActs(acts, believableTimes(shown?.at)), toSyncItem(own), removed)) return
    await backupBeforePulledDelete()
    await recordTombstones([own.id], undefined, removed.at, removed.why === "clear" ? "clear" : "reader")
    await removePulled(own, Math.max(removed.at, own.updatedAt), tabs, removed.at)
}

// The title that `id` is here now.
async function movedHere(id: string): Promise<LibraryManga | undefined> {
    const ids = [id, ...movesOf(id, await getMovedTitles())]
    return (await db.manga.bulkGet(ids)).find(title => title !== undefined)
}

// A title the account shows as removed, with the reason. Answers whether it went here.
async function meetRemoval(
    item: SyncItem,
    removed: Removed,
    tabs: ReturnType<typeof tabListing>,
    heard: number | undefined
): Promise<boolean> {
    const { clientId } = item
    const local = await db.manga.get(clientId)
    if (!local) {
        const to = (await getTombstoneMoves())[clientId]
        if (to === undefined) await forgetSyncShadow(clientId)
        else if (removed.why !== "moved") await removeWhereMoved(to, removed, tabs)
        await noteRemovedElsewhere(item, tabs, heard)
        return false
    }
    const stays = await staysAfter(local, removed, clockOnAccount(item))
    if (!stays) return removeAsTold(local, removed, tabs)
    const stored = await db.syncShadow.get(clientId)
    if (stays === true && stored) await saveSyncShadow({ ...stored, outdated: "rewritten" })
    return false
}

// A removal made here comes back from the account later, when its chapter may have been opened again.
async function noteRemovedElsewhere(
    item: SyncItem,
    tabs: ReturnType<typeof tabListing>,
    heard?: number
): Promise<void> {
    const isEcho = async () => (await getMovedTitles())[item.clientId] !== undefined
    await noteTitlesRemoved([{ ...item, id: item.clientId }], tabs, isEcho, heard).catch(() => undefined)
}

// What the reader sets or reads in a title, which tells whether they did anything with it since the account showed it.
const READER_VALUES = [...READER_FIELDS, "categories", "lastReadChapterNumber"] as const
const USED_FIELDS = [...READER_VALUES, "lastReadAt"] as const

// Whether the title is also here under the name 0.35.3 gave it, detected or on its added site.
async function hasOlderCopy(own: LibraryManga, movedFrom: string): Promise<boolean> {
    const older = olderIdsOf(own.mangaUrl, [own.lastReadChapterUrl]).flatMap(id => [
        id,
        `${own.sourceId}${id.slice(id.indexOf(":manga:"))}`
    ])
    const others = older.filter(id => id !== own.id && id !== movedFrom)
    return (await db.manga.where("id").anyOf(others).count()) > 0
}

// A title the reader removed here and read again at another of its places has a new id. One that another device used
// since the removal stays on the account under the old id: that goes into the new one, as when the reader merges them.
async function takeForReadAgain(item: SyncItem): Promise<boolean> {
    if (!item.at || (await getMovedTitles())[item.clientId] !== "") return false
    const [title, another] = await db.manga.where("formerIds").equals(item.clientId).toArray()
    if (!title || another) return false
    await recordTombstone(item.clientId, title.id)
    return takeForMoved(item)
}

// Titles another device removed before it could hear that they moved under their added site here. The account has not
// shown them under the new id, so the removal is meant for that one, unless the reader used the title since, or the other
// device only put it into its older copy. `gone` is everything the account removed, without what only moved. An account
// that names the reason has meetRemoval do this.
async function removeMoved(gone: ReadonlyMap<string, SyncItem>, tabs = tabListing()): Promise<void> {
    const moves = await getTombstoneMoves()
    for (const [from, { clientUpdatedAt, removed }] of gone) {
        const to = moves[from]
        if (
            to === undefined ||
            removed ||
            !isDetectedSourceId(from) ||
            Object.values(moves).filter(id => id === to).length > 1
        )
            continue
        const own = await db.manga.get(to)
        const known = liveShadow(await db.syncShadow.get(from))
        if (!own || !known || (await db.syncShadow.get(to)) || !detectedIdsOf(own).includes(from)) continue
        const mine = { ...toSyncItem(own), notes: ownNote(own.notes, known) }
        if (placedHereAt(own) > clientUpdatedAt || !USED_FIELDS.every(field => same(mine[field], known[field])))
            continue
        if (await hasOlderCopy(own, from)) continue
        await backupBeforePulledDelete()
        if (!(await removePulled(own, own.updatedAt, tabs))) continue
        await forgetTombstones([from])
        await forgetMovedTitles([from])
    }
}

// A title that moved under its site here, and that another device still changed under its old id: the change goes onto
// the moved title, told apart by what the account showed of the old one before, and the removal waiting for the old id
// goes out as made after it. Answers whether this is such a title. An account that keeps the time of every value takes
// the removal of any title that moved, also one the reader merged or moved to another site, only from a device that has
// seen its last change: then only what changed there goes onto the title.
async function takeForMoved(item: SyncItem): Promise<boolean> {
    const to = (await getTombstoneMoves())[item.clientId]
    const own = to === undefined ? undefined : await (item.at ? movedHere(to) : db.manga.get(to))
    const isSameSeries = own !== undefined && isMovedTo(own, item.clientId, item)
    if (!own || (!item.at && !isSameSeries)) return false
    const known = await db.syncShadow.get(item.clientId)
    const values = normalizeRemote(item)
    const shown = { ...values, notes: item.notes ?? null } as SyncShadow
    await mergeSyncedManga(
        own.id,
        withEarlier(shown, known),
        local => {
            const { changes } = mergeShown(local, known, values, { apart: true })
            const taken = Object.fromEntries(
                Object.entries(changes).filter(
                    ([field, value]) =>
                        !SERIES_FIELDS.has(field) &&
                        (isSameSeries || isNewsForMoved(field, value, local, known, values))
                )
            )
            const stamps = isSameSeries
                ? serverValues(local, item)
                : "readingStatus" in taken
                  ? { readingStatusUpdatedAt: values.readingStatusUpdatedAt ?? undefined }
                  : {}
            const patch = { ...toLocalPatch(taken, local), ...stamps, ...timesWith(local, values, taken) }
            // With the time of a note alone, an older value here would count as the later one.
            const isLater = Object.keys(taken).some(field => field !== "notes")
            if (isLater) patch["updatedAt"] = Math.max(local.updatedAt, item.clientUpdatedAt)
            return patch
        },
        known
    )
    if ((await getTombstones())[item.clientId]! <= item.clientUpdatedAt) await recordTombstone(item.clientId, own.id)
    return true
}

// What the account last showed of a title before it got the id it has here now. Kept until the removal of the old id has
// gone out.
async function shownBeforeMove(id: string): Promise<SyncShadow | undefined> {
    const from = Object.entries(await getTombstoneMoves()).flatMap(([old, to]) => (to === id ? old : []))
    const shown = (await db.syncShadow.bulkGet(from)).map(liveShadow)
    return shown.find(shadow => shadow?.listedPlace) ?? shown.find(Boolean)
}

// Whether a value of a title that became another one here was changed since the account showed it before. The other one
// may be on another site: its newest chapter is its own, and the reading only goes further.
function isNewsForMoved(
    field: string,
    value: unknown,
    local: LibraryManga,
    known: SyncShadow | undefined,
    { at }: SyncValues
): boolean {
    if (field === "latestChapterNumber") return false
    const number = field === "lastReadChapterNumber" ? value : undefined
    if (number !== undefined && !(typeof number === "number" && number > (local.lastReadChapterNumber ?? -1)))
        return false
    const key = field as keyof SentTimes
    return !known || !same(value, known[field as MergedField]) || (at?.[key] ?? 0) > (known.at?.[key] ?? 0)
}

// A title from the catalog is the same as the only one with its AniList number, its name and a site. The one of the two
// that the account was never sent goes into the other, which keeps its id: the account holds nothing of it to remove.
// Both can be there as well, sent at the same moment. Only an account that hears where a removed title went keeps what
// another device has not sent of it yet, so on another one they stay apart.
async function foldCatalogRows(isDated: boolean): Promise<void> {
    const library = await db.manga.filter(row => row.anilistId !== undefined).toArray()
    const parked = await getTombstones()
    const catalog = library.filter(row => hasNoSite(row) && parked[row.id] === undefined)
    if (catalog.length === 0) return
    const nameOf = (row: LibraryManga) => `${row.anilistId} ${titleKey(row.title)}`
    const catalogByName = Map.groupBy(catalog, nameOf)
    const onSite = library.filter(row => !hasNoSite(row) && catalogByName.has(nameOf(row)))
    const siteByName = Map.groupBy(onSite, nameOf)
    const ids = [...catalog, ...onSite].map(row => row.id)
    const stored = await db.syncShadow.bulkGet(ids)
    const shadows = new Map(ids.map((id, i) => [id, stored[i]]))
    const isUnsent = ({ id }: LibraryManga) => shadows.get(id) === undefined && parked[id] === undefined
    const isShown = ({ id }: LibraryManga) => liveShadow(shadows.get(id)) !== undefined
    const moves: [string, string][] = []
    for (const [name, rows] of catalogByName) {
        const sites = siteByName.get(name) ?? []
        const [own, another] = sites.filter(isShown)
        for (const row of rows) {
            const isBoth = isDated && isShown(row)
            if (own && !another && (isUnsent(row) || isBoth)) moves.push([row.id, own.id])
        }
        const [row] = rows
        if (rows.length === 1 && sites.length === 1 && isShown(row!) && isUnsent(sites[0]!))
            moves.push([sites[0]!.id, row!.id])
    }
    await noteMovedTitles(moves)
    for (const [from, to] of moves) {
        const shown = shadows.get(from)
        if (shown) {
            await recordTombstone(from, to)
            // The account has what it showed of this one under its old id only, so all of it goes into the other.
            await forgetSyncShadow(from)
        }
        await foldMovedTitle(from, to)
        if (shown) await saveSyncShadow(shown)
    }
}

const placeOnAccount = ({ sourceId, sourceMangaId }: SyncItem): string | undefined =>
    sourceId && sourceMangaId && !hasNoSite({ sourceId }) ? placeAt(sourceId, sourceMangaId) : undefined

// "present" when a title with this id was added here after the caller looked, so nothing was written.
async function createFromRemote(item: SyncItem, values: SyncValues): Promise<boolean | "present"> {
    // A title added by its Work id alone has no site until one is found for it: its id says which Work it is, so
    // until then it is rebuilt from that id.
    const rowWorkId = workIdOfRowId(item.clientId)
    const site =
        rowWorkId !== undefined && (!values.sourceId || !values.mangaUrl || hasNoSite({ sourceId: values.sourceId }))
            ? {
                  sourceId: values.sourceId === MANUAL_SOURCE_ID ? MANUAL_SOURCE_ID : WORK_SOURCE_ID,
                  sourceUrl: workRowUrl(rowWorkId),
                  manualTracking: true
              }
            : values.sourceId && values.mangaUrl
              ? {
                    sourceId: values.sourceId,
                    sourceUrl: values.mangaUrl,
                    mangaUrl: values.mangaUrl,
                    ...(values.sourceMangaId ? { sourceMangaId: values.sourceMangaId } : {})
                }
              : undefined
    if (!site) return false
    const workId = item.workId || rowWorkId
    // The address fields come only from `site`, so a Work row never takes the pulled copy's address.
    const { sourceId: _sourceId, sourceMangaId: _sourceMangaId, mangaUrl: _mangaUrl, ...fields } = toLocalPatch(values)
    const row = sanitizeMangaRow(
        JSON.parse(
            JSON.stringify({
                ...fields,
                ...serverValues(undefined, item),
                ...site,
                ...(workId ? { workId } : {}),
                id: item.clientId,
                authors: [],
                // Not added here: a removal the account answers a push with must still win over a copy that
                // only arrived after it, so the title counts as added no later than the account last changed it.
                addedAt: Math.min(Date.now(), item.clientUpdatedAt),
                updatedAt: item.clientUpdatedAt
            })
        )
    ) as LibraryManga
    const { placed: _placed, ...actedAt } = believableTimes(item.at)
    if (Object.keys(actedAt).length > 0) row.actedAt = actedAt
    if (!libraryMangaSchema.safeParse(row).success) {
        diag.warn("account-sync", "skipped a pulled row that fails the library schema", { clientId: item.clientId })
        return false
    }
    return (await addSyncedManga(row)) || "present"
}

// The account shows a title under the id it moved from here, maybe with a note written on a device that did not know of
// the move. The rest of the row goes with its removal, or folds into the title at its new id on `site`; the note is
// taken over at once, because that title goes out next and another device reads what it lacks as cleared. Returns the
// note the title ends with, or undefined when it is not here.
async function takeNoteOfMoved(item: SyncItem, values: SyncValues, site: string | undefined) {
    const to = (await getTombstoneMoves())[item.clientId]
    const there = to === undefined ? undefined : await db.manga.get(to)
    if (!there || (site !== undefined && there.sourceId !== site)) return undefined
    const was = await db.syncShadow.get(item.clientId)
    const shown = { ...values, ...(item.sourceId ? { accountSourceId: item.sourceId } : {}) } as SyncShadow
    let notes = values.notes ?? null
    const changed = await mergeSyncedManga(
        there.id,
        withEarlier(shown, was),
        local => {
            notes = noteAfterMove(ownNote(local.notes, was), was, values.notes)
            if (same(notes, local.notes)) return {}
            return { notes: notes ?? undefined }
        },
        was
    )
    return { changed, notes }
}

// A reset that has not come yet counts from when the account showed it here first. With a later time it would beat one
// made elsewhere since, and with a new one each time it would take back what was read here in between.
// One that only a clock behind here takes for later counts as it is, or an earlier one of this device would beat it.
async function withKnownResets(item: SyncItem | undefined): Promise<SyncItem | undefined> {
    const isAsked = item && (item.at || clockBehind > 0)
    const late = isAsked ? RESET_STAMPS.filter(stamp => item.accountClocks?.[stamp] !== undefined) : []
    if (!item || late.length === 0) return item
    const known = await db.syncShadow.get(item.clientId)
    const present = Date.now() - aheadOfAccount
    const resets = late.map(stamp => {
        const held = item.accountClocks![stamp]!
        const isKnown = known?.accountClocks?.[stamp] === held
        return [stamp, held <= present ? held : (isKnown && known?.[stamp]) || present]
    })
    return { ...item, ...Object.fromEntries(resets) }
}

// Applies one server row by the three-way rules in sync-merge. Local edits survive, a clear can travel,
// and a server-only change arrives even when its row clock did not move. Returns whether the library
// changed. Rows applied one after another share `tabs`, so the open tabs are listed once for all their removals. One held
// back since it was `heard` takes nothing from a page opened after that, when its title is not here.
export async function applyRemoteItem(raw: SyncItem, tabs = tabListing(), heard?: number): Promise<boolean> {
    const item = await withKnownResets(parseSyncItem(raw))
    if (!item) {
        diag.warn("account-sync", "skipped a malformed pulled row", {
            clientId: typeof raw?.clientId === "string" ? raw.clientId : null
        })
        return false
    }
    if (item.removed) return meetRemoval(item, item.removed, tabs, heard)
    if (item.deleted) {
        const held = pendingRemovals && (await db.manga.get(item.clientId))
        if (held && isNamedAnew(held)) {
            pendingPromotions?.set(held.sourceId, await placeOf(held.sourceId))
            pendingRemovals?.push(raw)
            return false
        }
        const local = await afterJoin(item)
        const stays = local !== undefined && (await outlivesUndo(local, item.clientUpdatedAt))
        // What a title that moved here showed last is still needed under its new id, until its removal has gone out.
        if ((await getTombstoneMoves())[item.clientId] === undefined) await forgetSyncShadow(item.clientId)
        if (!local) {
            await noteRemovedElsewhere(item, tabs, heard)
            return false
        }
        if (stays || local.updatedAt > item.clientUpdatedAt) return false
        // Put back here after the account took the removal, by a restore or import: the push adds it again, and the
        // account only looks at that when its clock is newer than the removal's.
        if (placedHereAt(local) > item.clientUpdatedAt) {
            await patchSyncedManga(item.clientId, { updatedAt: placedHereAt(local) })
            return false
        }
        if (await isBackAfter(local.id, clockOnAccount(item))) return false
        await backupBeforePulledDelete()
        return removePulled(local, item.clientUpdatedAt, tabs)
    }
    const values = normalizeRemote(item)
    let present = await db.manga.get(item.clientId)
    if (!present) {
        if (await takeForMoved(item)) return true
        // A removal still waiting to reach the server must not be undone by the row it is about to delete.
        const parked = (await getTombstones())[item.clientId]
        const removal = item.at && parked !== undefined ? await removalToSend(item.clientId, parked) : undefined
        const stillUndone = await isStillUndone(item, values, parked)
        if (stillUndone && !item.at) return false
        if (removal && stillUndone !== false && !outlives(believableTimes(item.at), item, removal)) return false
        const goneAt = parked === undefined ? 0 : clockOfRemoval(parked, (await getRemovals())[item.clientId])
        if (!removal && stillUndone === undefined && goneAt > clockOnAccount(item)) {
            return (await takeNoteOfMoved(item, values, undefined))?.changed ?? false
        }
        if (await takeForReadAgain(item)) return true
        const detected = item.sourceId && canHaveOlderName(item) ? item.sourceId : undefined
        const place = detected && (await placeOf(detected))
        const taken = parked !== undefined && place ? await takeNoteOfMoved(item, values, place) : undefined
        const created = await createFromRemote(item, { ...values, ...(taken ? { notes: taken.notes } : {}) })
        // The removal lost to this newer copy. Left parked, it would make the title look like one the reader added
        // again here, and the next sync would skip what other devices do to it.
        if (created === true && parked !== undefined) await clearTombstones({ [item.clientId]: parked })
        if (created !== "present") {
            if (created && (place === detected || item.at)) {
                await saveSyncShadow({
                    ...values,
                    notes: item.notes ?? null,
                    ...(item.sourceId ? { accountSourceId: item.sourceId } : {})
                } as SyncShadow)
            }
            // A title read on a site before it was added comes back under its detected id. On a device that has
            // added the site it is moved, or merged, under that site as the add would have done here.
            if (created && detected && place) {
                if (pendingPromotions) pendingPromotions.set(detected, place)
                else await promotePulled(detected, place)
            }
            return created
        }
        // Added here since the look above: the pulled copy merges into it like into any title already here.
        present = await db.manga.get(item.clientId)
        if (!present) return false
    }
    // A copy a run left under its detected id, because it stopped before the move, moves with this one.
    if (pendingPromotions && item.sourceId && canHaveOlderName(item)) {
        pendingPromotions.set(item.sourceId, await placeOf(item.sourceId))
    }
    // Removed and added again here before a sync: the account's copy is of the old title, which the re-add
    // replaces, so it must not be merged into the new one.
    const parkedAt = await getTombstones()
    const placed = placedHereAt(present)
    if (placed > (parkedAt[item.clientId] ?? Infinity)) return false
    const stored = await db.syncShadow.get(item.clientId)
    const held = stored?.gone ? undefined : stored
    const shadow = liveShadow(held)
    // Not one the reader merged into this title, which placed it again after that removal was parked: the account's copy
    // of this title was never that one.
    const movedFrom = Object.entries(await getTombstoneMoves()).flatMap(([from, to]) =>
        to === item.clientId && placed < (parkedAt[from] ?? 0) ? from : []
    )
    const shownBefore = await db.syncShadow.bulkGet(movedFrom)
    const was = shownBefore.find(earlier => earlier?.notes || earlier?.earlierNotes)
    const before = noteBeforeMove(was, item.notes)
    // The account shows this title for the first time since it moved under its site here, as it did on another device:
    // what it showed of the detected one tells what was changed here since.
    const site = detectedSiteOf(present)
    const detectedAt = movedFrom.findIndex(from => from.startsWith(`${site}:manga:`))
    const apart = detectedAt >= 0 && held?.title === undefined
    const earlier = apart ? shownBefore[detectedAt] : undefined
    const known = earlier ? { ...earlier, notes: before ?? null, ...(held?.sent ? { sent: held.sent } : {}) } : held
    // A site that is off, or could not be registered, is still one of this device's and can come back.
    const isKeptByHand =
        item.sourceId === MANUAL_SOURCE_ID &&
        (await userSourcesRegistered()) &&
        !(await db.archProfiles.get(present.sourceId))
    // Saved as the new shadow once merged; its address fields are set below.
    const saved = withEarlier({ ...values, notes: item.notes ?? null } as SyncShadow, stored)
    return mergeSyncedManga(
        item.clientId,
        saved,
        local => {
            const { mine, changes } = mergeShown(
                local,
                known,
                values,
                { before, apart, isOlder: movedFrom.length > 0 },
                held ?? was
            )
            // A title keeps the address this device reads it from: moving it needs its chapters, source link and
            // reader, which a pulled row does not carry. A move or undo made here still reaches the account, so the
            // shadow keeps the account's address while a local one is pending and this device's otherwise, which
            // stops two devices on different sources from sending theirs back and forth.
            const undone =
                local.sourceRestoredAt !== undefined &&
                ((local.sourceRestoredAt ?? 0) > item.clientUpdatedAt ||
                    (!!item.sourceId && item.sourceId !== local.sourceId))
            const remoteIsNewer = item.clientUpdatedAt > local.updatedAt
            const isElsewhere = !!item.sourceId && item.sourceId !== local.sourceId
            // A copy on no site decides neither the address nor the manual tracking of one that has a site. It holds no
            // chapters to move, so here it takes the account's site, unless the reader took the title off that site.
            const nowhere = hasNoSite(local)
            const oneSite = !!item.sourceId && nowhere !== hasNoSite({ sourceId: item.sourceId })
            const pickedAt = item.at && mine.at?.source
            const pickedThere = believableTimes(item.at).source
            const isPicked =
                pickedAt !== undefined
                    ? pickedThere === undefined || isLaterAct("source", mine, pickedAt, values, pickedThere)
                    : pickedThere === undefined && undefined
            const isEdited = (field: (typeof SITE_FIELDS)[number]) =>
                isPicked !== undefined
                    ? isPicked
                    : shadow
                      ? !same(mine[field], shadow[field])
                      : oneSite
                        ? !nowhere || undone
                        : !remoteIsNewer || undone
            // Kept by hand on another device, a title whose source this one does not have either is so here too.
            const isLetGo =
                isKeptByHand && isElsewhere && !isReadSource(local.sourceId) && !ADDRESS_FIELDS.some(isEdited)
            const takesSite =
                isLetGo || (oneSite && nowhere && !!values.mangaUrl && !undone && !ADDRESS_FIELDS.some(isEdited))
            // Whether a title is left out of the checks goes with the site it is on. Of one that ends kept by hand the
            // reader's last act on either device decides it.
            const isByHand = isLetGo || (local.sourceId === MANUAL_SOURCE_ID && isPicked === true)
            for (const field of isElsewhere && !isByHand ? SITE_FIELDS : ADDRESS_FIELDS) {
                delete changes[field]
                if (same(mine[field], values[field])) continue
                if (takesSite && (!isLetGo || values[field])) {
                    Object.assign(changes, { [field]: values[field] ?? null })
                    continue
                }
                const localEdit = isEdited(field)
                const kept = localEdit ? (shadow && !isPicked ? shadow[field] : values[field]) : mine[field]
                if (kept === undefined || kept === null) delete saved[field]
                else Object.assign(saved, { [field]: kept })
            }
            // A copy that names another source, or one from before an undo, counts that source's chapters: this
            // device neither takes that count nor treats its own as an edit to send.
            if (item.sourceId) saved.accountSourceId = item.sourceId
            const place = placeOnAccount(item)
            if (place) saved.accountPlace = place
            const otherSource = isElsewhere && !takesSite
            if (otherSource || (!shadow && undone)) {
                delete changes.latestChapterNumber
                // A move or undo waiting to go out sends its count with it; otherwise the count stays this device's.
                if (otherSource && same(saved.sourceId, mine.sourceId)) {
                    saved.latestChapterNumber = mine.latestChapterNumber ?? null
                }
            }
            // A server from before the read chapter's link sends none, so it holds no link newer than this device's:
            // the shadow takes the link this row ends up with, or every sync would push it again.
            if (!("lastReadChapterUrl" in values)) {
                const number =
                    "lastReadChapterNumber" in changes ? changes.lastReadChapterNumber : mine.lastReadChapterNumber
                saved.lastReadChapterUrl =
                    number === mine.lastReadChapterNumber ? (mine.lastReadChapterUrl ?? null) : null
            }
            const patch: Record<string, unknown> = {
                ...toLocalPatch(changes, local),
                ...serverValues(local, item, known),
                ...timesWith(local, values, changes, known)
            }
            // The account had this title before this device sent it, so undoing the import here does not take it from there.
            if (!stored && local.imported) patch["imported"] = touchedMark(local.imported)
            if (takesSite && !isLetGo) patch["sourceUrl"] = values.mangaUrl
            if (Object.keys(changes).length > 0) patch["updatedAt"] = Math.max(local.updatedAt, item.clientUpdatedAt)
            return patch
        },
        shownBefore.find(earlier => earlier?.listedPlace) ?? shownBefore.find(Boolean)
    )
}

// The server took a row but not all of it. Those fields follow the server exactly, without marking the
// row as changed, so it doesn't push straight back. A number the server held back can be higher or lower
// than this device's, so no ratchet applies here. `sentFrom` is the row the push was built from: a field
// edited here since then keeps the edit, which the account has not seen. The shadow still takes the server's
// value, so that edit goes out with the next push.
// A row the account took with other times than it was sent with counts here with those too.
async function applyServerFields(raw: SyncItem, fields: readonly string[], sentFrom: SyncItem): Promise<boolean> {
    const server = parseSyncItem(raw)
    if (!server || server.deleted) return false
    const values = normalizeRemote(server)
    return applySyncAnswer(server.clientId, (local, previous) => {
        const otherSource = !!server.sourceId && server.sourceId !== local.sourceId
        const taken: Record<string, unknown> = {}
        for (const field of fields) {
            // A chapter count and a mark against checks held for another source are not this device's to follow.
            if ((field === "latestChapterNumber" || field === "manualTracking") && otherSource) continue
            if (field === "at") continue
            if (field in values) taken[field] = values[field as keyof SyncValues]
        }
        // An account that says when the site was picked says which of two stands. This device keeps the one it reads on.
        const mine = toSyncItem(local)
        if (values.at) for (const field of ADDRESS_FIELDS) if (field in taken) taken[field] = mine[field]
        // The link belongs to the number, so a number the server kept brings the link it keeps for it.
        if ("lastReadChapterNumber" in taken && "lastReadChapterUrl" in values) {
            taken["lastReadChapterUrl"] = values.lastReadChapterUrl
        }
        // For the same chapter the server keeps an empty link rather than take this device's, which only a newer
        // read replaces. This device keeps its link, and the shadow records the link that was sent, so it isn't
        // sent again; a link read since then still differs from it and goes next time.
        if (
            "lastReadChapterUrl" in taken &&
            taken["lastReadChapterUrl"] == null &&
            sentFrom.lastReadChapterUrl != null &&
            values.lastReadChapterNumber === sentFrom.lastReadChapterNumber
        ) {
            taken["lastReadChapterUrl"] = sentFrom.lastReadChapterUrl
        }
        // Only the fields taken here follow the server. The rest of the server row may hold another device's
        // edit made after this run's pull, which the next pull must still bring in, so it stays out of the shadow.
        const stamps = {
            clientUpdatedAt: values.clientUpdatedAt,
            accountClocks: values.accountClocks,
            readingStatusUpdatedAt: values.readingStatusUpdatedAt ?? null,
            progressResetAt: values.progressResetAt ?? null,
            latestResetAt: values.latestResetAt ?? null,
            ...(values.at ? { at: values.at } : {})
        }
        const accountSourceId = server.sourceId ? { accountSourceId: server.sourceId } : {}
        const shadow = (
            previous ? { ...previous, ...taken, ...stamps, ...accountSourceId } : { ...values, ...accountSourceId }
        ) as SyncShadow
        const editedSince = (field: string) => !same(mine[field as keyof SyncItem], sentFrom[field as keyof SyncItem])
        // The read number and its link were edited together or not at all.
        const readEdited = editedSince("lastReadChapterNumber") || editedSince("lastReadChapterUrl")
        const followed = Object.fromEntries(
            Object.entries(taken).filter(([field]) =>
                field === "lastReadChapterNumber" || field === "lastReadChapterUrl" ? !readEdited : !editedSince(field)
            )
        )
        const patch = { ...toLocalPatch(followed as SyncValues, local), ...serverValues(local, server) }
        const times = timesWith(local, values, followed as SyncValues, previous)
        if (fields.includes("at")) {
            for (const [key, time] of Object.entries(believableTimes(values.at))) {
                if ((local.actedAt?.[key as ActKey] ?? 0) > time) times[`actedAt.${key}`] = time
            }
        }
        return { shadow, patch: { ...patch, ...times } }
    })
}

// What the server now holds for a row just sent: its values, without the wire's own flags.
function withoutFlags(row: SyncItem): SyncValues {
    const { patch: _patch, deleted: _deleted, ...values } = row
    return values
}

// What a rewrite of the library answers. Only a restore says how many titles `stayed`.
type Rewritten = {
    undone: readonly string[]
    placed: readonly string[]
    stayed?: number
    takenOut?: readonly string[]
}

// A restore, import or backup pull rewrites rows without the account seeing it, so the copy of what the
// account showed no longer tells local edits apart. The next sync pulls everything again and the newer
// value wins, as on a first sync, instead of every restored value going out as a fresh edit. A field the rewrite left as
// it was still tells: a change of the reader's in it that was not sent yet goes out. A sync running at that
// moment ends and starts over: its answers are about the library as it was, and it must not push the restored values
// before it has pulled. `rewrite` runs inside this, so no sync write falls between it and the reset, and only once the
// next sync is sure to start over, so a write that fails later leaves nothing to be sent as an edit. It must not wait
// on the network, and a throw from it means it wrote nothing, so the baseline is put back as it was.
export function resetSyncBaseline<T extends Rewritten>(rewrite: (account: AccountSide) => Promise<T>): Promise<T> {
    return changeAccount(async () => {
        const { shadowReady, pullCursor, rules } = await getAccountProfile()
        const shadows = await readSyncShadows()
        const rowsNow = async () => new Map((await db.manga.toArray()).map(row => [row.id, toSyncItem(row)]))
        const before = await rowsNow()
        if (shadowReady) await updateAccountProfile({ shadowReady: false, pullCursor: undefined })
        await outdateSyncShadows("rewritten")
        let rewritten: T
        try {
            rewritten = await rewrite({
                parked: await getTombstones(),
                parkedMoves: await getTombstoneMoves(),
                moved: await getMovedTitles()
            })
        } catch (error) {
            await saveSyncShadows(shadows)
            if (shadowReady) await updateAccountProfile({ shadowReady, pullCursor })
            throw error
        }
        const after = await rowsNow()
        const known = new Map(shadows.map(shadow => [shadow.clientId, shadow]))
        await outdateRewrittenShadows(mangaId => {
            const [was, is, shadow] = [before.get(mangaId), after.get(mangaId), known.get(mangaId)]
            if (!was || !is || !shadow || shadow.gone) return {}
            const told = shadow.outdated === "rewritten" ? (shadow.intact ?? []) : MERGED_FIELDS
            const relinked = shadow.relinked || shadow.outdated === "relinked" || (!shadowReady && !shadow.outdated)
            let { restoredNote } = shadow
            if (!same(was.notes, is.notes)) {
                // Only an older note than the account's: what an import writes is the reader's choice, and so is a note
                // from before the restore point that was not sent yet.
                const isOlder = rewritten.stayed !== undefined && is.clientUpdatedAt <= (shadow.clientUpdatedAt ?? 0)
                restoredNote = isOlder && (shadow.notes || shadow.earlierNotes) ? orNull(is.notes) : undefined
            }
            return {
                intact: told.filter(field => same(was[field], is[field])),
                ...(relinked ? { relinked } : {}),
                ...(restoredNote !== undefined ? { restoredNote } : {})
            }
        })
        // The account may have taken the removal of a title being added again, and the rewritten row no longer says it
        // was placed here after it. Saying so now lets the next sync add it again instead of removing it here.
        const placedAt = Date.now()
        for (const mangaId of beingReAdded) await patchSyncedManga(mangaId, { placedAt, updatedAt: placedAt })
        await forgetTombstones(rewritten.undone)
        await forgetMovedTitles(rewritten.placed)
        const putBack = [...after.keys()].filter(id => !before.has(id))
        await noteHeardRemovals(new Map(), putBack)
        const takenOut = (rewritten.takenOut ?? []).flatMap(id => known.get(id) ?? [])
        await recordUndone(new Map(takenOut.map(shadow => [shadow.clientId, asLastShown(shadow, rules === 2)])))
        return rewritten
    })
}

// An undone import removes a title as the account last had it, so what another device did with it since comes after.
function asLastShown(shadow: SyncShadow, isDated: boolean): { at: number; untouched: Record<string, unknown> } {
    const { sent } = shadow
    const shown = { ...shadow, ...sent }
    const acts = [shadow, sent].flatMap(row =>
        row
            ? [...Object.values(row.at ?? {}), row.lastReadAt, row.readingStatusUpdatedAt, row.progressResetAt].map(
                  at => at ?? 0
              )
            : []
    )
    const last = isDated ? Math.max(0, ...acts) : Math.max(clockOnAccount(shadow), sent?.clientUpdatedAt ?? 0)
    const values = USED_FIELDS.flatMap(field => (same(shown[field], null) ? [] : [[field, shown[field]]]))
    return { at: last + 1, untouched: Object.fromEntries(values) }
}

// Whether the account still shows such a title as it was. What a check found is nobody's change: the removal then goes
// out as made after it.
async function isStillUndone(
    item: SyncItem,
    values: SyncValues,
    parked: number | undefined
): Promise<boolean | undefined> {
    const untouched = parked === undefined ? undefined : (await getRemovals())[item.clientId]?.untouched
    if (!untouched) return undefined
    if (!USED_FIELDS.every(field => same(values[field], untouched[field]))) return false
    if (!item.at && parked! <= item.clientUpdatedAt) {
        await recordUndone(new Map([[item.clientId, { at: item.clientUpdatedAt + 1, untouched }]]))
    }
    return true
}

// Whether the reader did something here with a title that an undone import took from the account, which had not heard of
// it: only that removal is made right after the last change the account showed. It stays then, placed here again.
async function outlivesUndo(local: LibraryManga, removedAt: number): Promise<boolean> {
    const shown = liveShadow(await db.syncShadow.get(local.id))
    if (!shown || removedAt !== clockOnAccount(shown) + 1) return false
    const mine = toSyncItem(local)
    if (USED_FIELDS.every(field => same(mine[field], shown[field]))) return false
    await placeAgain(local.id, removedAt)
    return true
}

// When a removal parked here at `at` was made, for an account that asks for it, and the clock its row goes out with.
const removedAt = (at: number, { after = -1 }: ParkedRemoval): number => Math.max(at, after + 1)
const clockOfRemoval = (at: number, removal: ParkedRemoval | undefined): number =>
    Math.max(at, (removal?.clock ?? -1) + 1)

// A removal parked here as the account hears of it. None for one that says no reason.
async function removalToSend(clientId: string, at: number): Promise<Removed | undefined> {
    const [moves, removals] = [await getTombstoneMoves(), await getRemovals()]
    const removal = removals[clientId] ?? removals[moves[clientId] ?? ""]
    if (removal) return { at: removedAt(at, removal), why: removal.why, seenJoined: removal.seenJoined }
    return moves[clientId] === undefined ? undefined : { at, why: "reader" }
}

// What a parked removal says besides its time: why the title is gone here, or the id it has now, and how far it was read.
// One that moved into a title that was removed since is removed as that one was.
function removalParts(
    clientId: string,
    parked: Readonly<Record<string, number>>,
    moves: Readonly<Record<string, string>>,
    removals: Readonly<Record<string, ParkedRemoval>>,
    shown: ReadonlyMap<string, SyncShadow>
): Partial<SyncItem> {
    const at = parked[clientId]!
    const to = moves[clientId]
    if (to !== undefined) {
        const { accountClocks, clientUpdatedAt = 0, at: times } = shown.get(clientId) ?? {}
        // One removed before that is back: this one went into it.
        const goneAt = parked[to] ?? 0
        const next = goneAt >= at ? removals[to] : undefined
        if (next && !removals[clientId]) {
            return { removed: { at: removedAt(goneAt, next), why: next.why, seenJoined: times?.joined ?? 0 } }
        }
        return { removed: { at, why: "moved", to, seen: accountClocks?.clientUpdatedAt ?? clientUpdatedAt } }
    }
    const removal = removals[clientId]
    if (!removal) return {}
    const { why, seenJoined, after: _after, clock: _clock, untouched: _untouched, ...read } = removal
    return { removed: { at: removedAt(at, removal), why, seenJoined }, ...read }
}

const clocksOf = (removals: readonly SyncItem[]): Map<string, number> =>
    new Map(removals.map(({ clientId, clientUpdatedAt }) => [clientId, clientUpdatedAt]))

// Of the removals the account shows, notes those of titles that are not here.
async function noteGone(removals: readonly SyncItem[]): Promise<void> {
    if (removals.length === 0) return
    const here = await db.manga.bulkGet(removals.map(({ clientId }) => clientId))
    await noteHeardRemovals(clocksOf(removals.filter((_, i) => !here[i])))
}

// Titles whose old copy a running sync is removing from the account before it adds them again.
const beingReAdded = new Set<string>()

// When the title was last put under its id here: added, or moved or merged onto it by the user. A merge keeps the
// earlier add time of its copies, so only its placement says the title is there again since a removal.
function placedHereAt(manga: LibraryManga): number {
    return Math.max(manga.addedAt, manga.placedAt ?? 0)
}

// A title removed and added again starts over everywhere: a device that never saw the removal still holds
// the old progress and status, so the re-add carries a reset at the moment it was placed here again. Reading
// done after that, here or on another device, still counts. A default status stays without a stamp, which is all
// that tells it from one the reader chose. One a restore or import put back goes on from what it held instead.
async function stampFreshStart(manga: LibraryManga): Promise<LibraryManga> {
    const placed = placedHereAt(manga)
    if (manga.restoredAt === placed) return manga
    const stamps = {
        progressResetAt: Math.max(manga.progressResetAt ?? 0, placed),
        ...(isDefaultStatus(manga)
            ? {}
            : { readingStatusUpdatedAt: Math.max(manga.readingStatusUpdatedAt ?? 0, placed) })
    }
    await patchSyncedManga(manga.id, stamps)
    await forgetMovedTitles([manga.id])
    return { ...manga, ...stamps }
}

function statusPatch(status: AccountStatus): Partial<AccountProfile> {
    return {
        userId: status.userId,
        itemCount: status.itemCount,
        ...(status.name ? { name: status.name } : {}),
        ...(status.image ? { image: status.image } : {}),
        ...(typeof status.analyticsOptOut === "boolean" ? { analyticsOptOut: status.analyticsOptOut } : {})
    }
}

// Validate a device token against the site, store it, and run a first sync. Shared by the
// account:link paste path and the H34 link-handoff receiver (both end with a valid token to
// persist and a sync to run), so the two can never drift in how a link is finalised.
export async function linkAccountWithToken(token: string): Promise<AccountProfile> {
    const status = await apiAccountStatus(token)
    // A sync for the old link may still be waiting on the network. Once this starts a new generation, nothing
    // that sync still receives can write here.
    await changeAccount(async () => {
        if (!(await forgetPendingForOtherAccount(status.userId))) await clearSyncShadows()
        await updateAccountProfile({
            token,
            ...statusPatch(status),
            invalid: false,
            lastPushAt: 0,
            lastSyncAt: 0,
            pullCursor: undefined,
            shadowReady: false
        })
    })
    await configureAccountAlarm()
    return runAccountSync()
}

// A push answer missing a list (an older or broken server) must not fail the whole sync.
function pushResultOf(raw: Partial<PushResult> | null | undefined): PushResult {
    const list = <T>(value: T[] | undefined): T[] => (Array.isArray(value) ? value : [])
    return {
        accepted: list(raw?.accepted).filter((id): id is string => typeof id === "string"),
        rejected: list(raw?.rejected).filter(r => r && typeof r === "object" && typeof r.clientId === "string"),
        adjusted: list(raw?.adjusted).filter(
            a => a && typeof a === "object" && typeof a.clientId === "string" && Array.isArray(a.fields)
        ),
        invalid: list(raw?.invalid).filter(r => r && typeof r === "object"),
        ...(typeof raw?.rules === "number" ? { rules: raw.rules } : {}),
        serverTime: typeof raw?.serverTime === "number" ? raw.serverTime : 0
    }
}

let running: Promise<AccountProfile> | undefined

// The values a row was refused for. An issue starts with the field it is about: "notes: Too big".
function refusedFields(issues: unknown): MergedField[] {
    const named = Array.isArray(issues) ? issues.map(issue => String(issue).split(/[.:]/, 1)[0]) : []
    return MERGED_FIELDS.filter(field => named.includes(field))
}

// What the account can still take of a row it refused for some values. Nothing when it needs one of them or already
// holds the rest.
async function withoutFields(row: SyncItem, refused: readonly string[]): Promise<SyncItem | undefined> {
    // It takes a name and its plain form only together.
    const isName = (field: string) => field === "title" || field === "normalizedTitle"
    const named = refused.some(isName)
    if (!row.patch && named) return undefined
    const rest = Object.fromEntries(
        Object.entries(row).filter(([field]) => !refused.includes(field) && !(named && isName(field)))
    ) as SyncItem
    const shown = await db.syncShadow.get(row.clientId)
    return MERGED_FIELDS.some(field => field in rest && !same(rest[field], shown?.[field])) ? rest : undefined
}

async function refreshAccountStatus(run: AccountRun, token: string): Promise<void> {
    const status = await apiAccountStatus(token).catch(() => null)
    if (status) await commitForAccountRun(run, () => updateAccountProfile(statusPatch(status)))
}

// Whether an answer comes from an account that keeps the time of every value.
const keepsTimes = (answer: { rules?: number } | null | undefined): boolean => (answer?.rules ?? 0) >= 2

// A row of the account as the rules it follows give it. Of a title it gives the times it has, which can be none.
function heardRow(raw: SyncItem, rules: AskedRules): SyncItem {
    if (!raw || typeof raw !== "object") return raw
    const { at, removed, ...row } = raw
    if (rules !== DATED_RULES) return row
    if (row.deleted === true) return { ...row, ...(removed ? { removed } : {}) }
    return { ...row, at: at ?? {} }
}

// A message for an account that has one time for a whole row.
function withoutTimes(item: SyncItem): SyncItem {
    const { at: _at, removed: _removed, ...row } = item
    if (row.deleted !== true) return row
    const { clientId, title, normalizedTitle, deleted, clientUpdatedAt } = row
    return { clientId, title, normalizedTitle, deleted, clientUpdatedAt }
}

function batchesOf(items: readonly SyncItem[], rules: AskedRules): SyncItem[][] {
    const batches: SyncItem[][] = []
    let bytes = 0
    for (const item of items) {
        const size = rules === DATED_RULES ? new TextEncoder().encode(JSON.stringify(item)).length : 0
        const batch = batches.at(-1)
        if (batch && batch.length < PUSH_BATCH && bytes + size <= PUSH_BATCH_BYTES) batch.push(item)
        else [bytes] = [0, batches.push([item])]
        bytes += size
    }
    return batches
}

// Pulls server changes since the last pull, then pushes whatever differs from what the server showed,
// then parked removals. A revoked token flips `invalid` and stops future runs until the user re-links.
export async function runAccountSync(): Promise<AccountProfile> {
    if (running) return getAccountProfile()
    // Counted here, because whoever began it may stop waiting for it.
    const profile = await (running = whileBusy(() => syncUntilCurrent()))
    // Titles leave AniList only once the account heard that they were removed.
    void sendRemovals()
    return profile
}

// A run already on its way may have missed what the reader did last, so that gets a run of its own after it.
async function syncAfterRunning(): Promise<AccountProfile> {
    while (running) await running.catch(() => undefined)
    return runAccountSync()
}

// What the reader changed on their other devices, for a sync that is about to send out what is set here. Waits for the
// account sync that runs, or does one when the reader lets it run by itself and the last is `oldMs` ago or more. False
// when the account should have been heard and gave no answer.
export async function hearOtherDevices(oldMs = 0): Promise<boolean> {
    const { token, autoSync, invalid, lastSyncAt } = await getAccountProfile()
    const isOld = Math.abs(Date.now() - lastSyncAt) >= oldMs
    if (!token || !autoSync) return true
    if (invalid) return false
    if (!isOld) return true
    const profile = await (running ??= whileBusy(() => syncUntilCurrent()))
    return !profile.invalid && !profile.syncProblem
}

// Tells them at once what the reader did here, when they let this sync run by itself.
export async function tellOtherDevices(): Promise<void> {
    const { token, autoSync, invalid } = await getAccountProfile()
    if (token && autoSync && !invalid) await syncAfterRunning()
}

// The titles removed here of which the account, and so the reader's other devices, still has to hear, and when each was
// removed. One is told too once a link that was revoked is made again. Without a link there is no account to tell.
export async function untoldRemovals(): Promise<Record<string, number>> {
    const { token } = await getAccountProfile()
    return token ? await getTombstones() : {}
}

async function syncUntilCurrent(): Promise<AccountProfile> {
    try {
        for (;;) {
            const run = await startAccountRun()
            const { profile } = run
            if (!profile.token || profile.invalid) return profile
            const result = await syncOnce(run, profile.token)
            // A link, re-link or unlink during that run had its first sync turned away by `running`, and a restore
            // ended it partway, so the new generation runs now.
            if (isCurrentAccountRun(run)) return result
        }
    } finally {
        beingReAdded.clear()
        running = undefined
    }
}

// A restore or import that was stopped halfway has put titles back whose removal still waits, so that removal goes no
// further (see resetSyncBaseline): it would take what other devices gave them since.
async function forgetRemovalsPutBack(): Promise<void> {
    const parked = await getTombstones()
    const back = (await db.manga.bulkGet(Object.keys(parked))).filter(
        title => title && title.restoredAt === placedHereAt(title) && title.restoredAt > parked[title.id]!
    )
    await forgetTombstones(back.map(title => title!.id))
}

async function syncOnce(run: AccountRun, token: string): Promise<AccountProfile> {
    let profile = run.profile
    const { signal } = run
    const commit = <T>(write: () => Promise<T>) => commitForAccountRun(run, write)
    const ensureCurrent = () => {
        if (!isCurrentAccountRun(run)) throw new StaleAccountSyncError()
    }
    backedUpThisSync = false
    // The rules this run asks for: those the account last answered with. An answer without them ends them at once, also
    // for the rest of the run. One that has them although they were not asked for begins them with a pull of everything,
    // because what the account showed until then says no times.
    let rules: AskedRules = profile.rules === 2 ? DATED_RULES : SYNC_RULES
    let beginsNext = false
    const hearRules = async (answer: { rules?: number } | null | undefined): Promise<void> => {
        if (keepsTimes(answer) === (rules === DATED_RULES)) return
        beginsNext = rules === SYNC_RULES
        rules = SYNC_RULES
        await commit(async () => {
            if (!beginsNext) await forgetShownTimes()
            await updateAccountProfile(beginsNext ? { rules: 2, pullCursor: undefined } : { rules: undefined })
        })
    }
    try {
        // The account's analytics opt-out applies whatever happens to the sync, so it is read first and on
        // its own, also while sync waits for Firefox's permission.
        await refreshAccountStatus(run, token)
        if (!(await syncDataAllowed())) return await commit(() => updateAccountProfile({ syncProblem: "permission" }))

        // A device on the old rules, on a new link, or whose library was restored cannot be sure the account still
        // holds what it showed, so it pulls everything once.
        if (!profile.shadowReady) {
            profile = await commit(async () => {
                await forgetRemovalsPutBack()
                await outdateSyncShadows("relinked")
                await forgetLegacyRefusedRows()
                return updateAccountProfile({ pullCursor: undefined, shadowReady: true })
            })
        }

        // Pull first, so what is pushed next is measured against what the server holds now. A server that
        // keeps answering hasMore without moving the cursor, or more pages than one run should take, ends
        // the loop; the saved cursor lets the next run carry on.
        let cursor = profile.pullCursor
        let serverTime: number | undefined
        const shownGone = new Set<string>()
        const pull = async (canBegin = false): Promise<void> => {
            const queued = new Map<string, string>()
            const removals: SyncItem[] = []
            // A removal may be a move to a title on a later page, so they wait for the last one.
            const gone = new Map<string, SyncItem>()
            const heardAt = new Map<string, number>()
            pendingPromotions = queued
            pendingRemovals = removals
            let isWhole = false
            try {
                for (let pages = 1; ; pages++) {
                    ensureCurrent()
                    const askedAt = Date.now()
                    const page = await apiPull(token, cursor, signal, rules)
                    await hearRules(page)
                    if (beginsNext && canBegin && pages === 1) {
                        beginsNext = false
                        rules = DATED_RULES
                        cursor = undefined
                        pages = 0
                        continue
                    }
                    if (pages === 1) {
                        const ahead = page?.serverTime > EARLIEST_CLOCK ? askedAt - page.serverTime : 0
                        aheadOfAccount = ahead
                        clockAhead = ahead > CLOCK_SKEW_MS ? ahead : 0
                        clockBehind = ahead < -CLOCK_SKEW_MS ? -ahead : 0
                        // On a clock that is behind, times that are right look as if they had not come yet.
                        await commit<unknown>(() =>
                            ahead < -CLOCK_SKEW_MS ? healFutureUpdatedAt() : setClockBack(clockAhead)
                        )
                    }
                    const items: unknown[] = Array.isArray(page?.items) ? page.items : []
                    const [heard, tabs] = [removalHeard(), tabListing()]
                    for (const raw of items) {
                        const item = heardRow(raw as SyncItem, rules)
                        const clientId = text(item?.clientId)
                        if (clientId) gone.delete(clientId)
                        if (clientId && item.deleted === true) {
                            gone.set(clientId, item)
                            heardAt.set(clientId, heard)
                        } else await commit(() => applyRemoteItem(item, tabs))
                    }
                    const next = typeof page?.nextCursor === "string" && page.nextCursor ? page.nextCursor : undefined
                    const advanced = next !== undefined && next !== cursor
                    if (next) cursor = next
                    serverTime = clampTimestamp(page?.serverTime) ?? serverTime
                    isWhole = page?.hasMore !== true
                    if (isWhole) {
                        await commit(forgetGoneShadows)
                        break
                    }
                    if (!advanced || pages >= MAX_PULL_PAGES) {
                        diag.warn("account-sync", "stopped paging early", { advanced, pages })
                        break
                    }
                }
                for (const clientId of gone.keys()) shownGone.add(clientId)
                await commit(() => foldMoved(gone))
                const tabs = tabListing()
                if (isWhole) await commit(() => removeMoved(gone, tabs))
                for (const [id, item] of gone) await commit(() => applyRemoteItem(item, tabs, heardAt.get(id)))
            } catch (error) {
                pendingPromotions = pendingRemovals = undefined
                // The other removals come again with the next run, which starts from the same place.
                await commit(() => foldMoved(gone)).catch(() => undefined)
                await commit(() => promoteQueued(queued)).catch(() => undefined)
                throw error
            }
            pendingPromotions = pendingRemovals = undefined
            await commit(() => promoteQueued(queued))
            const tabs = tabListing()
            for (const item of removals) await commit(() => applyRemoteItem(item, tabs))
            await commit(async () => {
                const places = await db.manga
                    .where("sourceId")
                    .anyOf([...queued.values()])
                    .primaryKeys()
                await noteHeardRemovals(new Map(), places)
                await noteGone([...gone].map(([clientId, item]) => ({ ...item, clientId })))
            })
            // One that has moved here instead is gone from the account already. Sent again, with the time of the move, its
            // removal would take what another device has read in it since.
            await commit(async () => {
                const ids = removals.map(({ clientId }) => clientId)
                const held = await db.manga.bulkGet(ids)
                const joined = ids.filter((_, i) => !held[i])
                await forgetTombstones(joined)
                await forgetSyncShadows(joined)
            })
            if (isWhole) await commit(() => foldCatalogRows(rules === DATED_RULES))
            await commit(cleanSavedNames)
            await commit(() => joinCutNames({ synced: true }))
            // The pulled rows are already merged and their shadows saved, so a push failing below doesn't send
            // this run back over them.
            const pulledTo = cursor
            if (pulledTo && !beginsNext) await commit(() => updateAccountProfile({ pullCursor: pulledTo }))
        }
        await pull(true)

        // Rows the account has not taken in this run. A parked removal of a title moved onto one of them waits, so
        // the old row stays on the account until the new one is there.
        const refused = new Set<string>()
        // What the server took is recorded batch by batch, so a failure partway costs only the rest.
        const pushBatches = async (items: SyncItem[], onResult: (result: PushResult) => Promise<void>) => {
            for (const batch of batchesOf(items, rules)) {
                ensureCurrent()
                const sent = rules === DATED_RULES ? batch : batch.map(withoutTimes)
                const result = pushResultOf(await apiPush(token, sent, false, signal, rules))
                await hearRules(result)
                for (const held of [...result.rejected, ...(result.adjusted ?? [])]) {
                    held.server = heardRow(held.server, rules)
                }
                for (const bad of result.invalid) if (bad?.clientId) refused.add(bad.clientId)
                if (result.invalid.length > 0) {
                    diag.warn("account-sync", "the server refused rows", { invalid: result.invalid })
                }
                await commit(() => onResult(result))
            }
        }

        const noteTaken = (removals: readonly SyncItem[], { accepted }: PushResult): Promise<void> =>
            noteHeardRemovals(clocksOf(removals.filter(({ clientId }) => accepted.includes(clientId))))

        const notTaken = new Map<string, { title: string; field: string }>()
        // What each row held when its push was built, so an answer does not undo an edit made since.
        const builtFrom = new Map<string, SyncItem>()
        // Whether a refused title was removed there and added here again since, by a clock that is behind.
        const isBack = async ({ clientId, deleted, clientUpdatedAt }: SyncItem): Promise<boolean> =>
            deleted === true && (await isBackAfter(clientId, clientUpdatedAt))
        // The account answered that a title pushed to it is removed there. Answers the row to add it again with, if any.
        const followRemoval = async (server: SyncItem, tabs: ReturnType<typeof tabListing>): Promise<SyncItem[]> => {
            const removed = removalOf(server)
            if (removed) return followTold(server, removed, tabs)
            const joined = await afterJoin(server)
            const stays = joined !== undefined && (await outlivesUndo(joined, server.clientUpdatedAt))
            const local = stays ? await db.manga.get(joined.id) : joined
            if (!local) return []
            // Only a title placed here after the removal is a real re-add: added, or moved onto this
            // id by the user. A row that a background write merely touched goes with the removal.
            const isLater = await isBackAfter(local.id, server.clientUpdatedAt)
            if (isLater || placedHereAt(local) > server.clientUpdatedAt) {
                refused.add(local.id)
                const row = toSyncItem(onlyMoved(local) ? local : await stampFreshStart(local))
                const clientUpdatedAt = Math.max(row.clientUpdatedAt, isLater ? server.clientUpdatedAt + 1 : 0)
                return [{ ...row, clientUpdatedAt, deleted: false }]
            }
            await forgetSyncShadow(local.id)
            await backupBeforePulledDelete()
            // The delete wins here on addedAt, so an older edit still goes; only an edit made
            // after this decision, during the backup, keeps the title.
            const decidedAt = Math.max(server.clientUpdatedAt ?? Date.now(), local.updatedAt)
            await removePulled(local, decidedAt, tabs, server.clientUpdatedAt)
            return []
        }
        // The same when the account says why it is removed.
        const followTold = async (
            server: SyncItem,
            removed: Removed,
            tabs: ReturnType<typeof tabListing>
        ): Promise<SyncItem[]> => {
            if (removed.why === "moved") await foldMoved(new Map([[server.clientId, server]]))
            const local = await db.manga.get(server.clientId)
            const stays = local && (await staysAfter(local, removed, server.clientUpdatedAt))
            if (!local || stays === "waits") return []
            if (!stays) {
                await removeAsTold(local, removed, tabs)
                return []
            }
            refused.add(local.id)
            const { acts } = await actsHere(local)
            const isLater = await isBackAfter(local.id, server.clientUpdatedAt)
            const [placedAt, joinedAt] = [acts.placed ?? 0, acts.joined ?? 0]
            const startsOver = (isLater || placedAt > removed.at) && joinedAt < placedAt && !onlyMoved(local)
            const placed = (await db.manga.get(local.id)) ?? local
            const row = startsOver ? await stampFreshStart(placed) : placed
            const at = { ...acts, ...(await actsHere(row)).acts }
            if (isLater) at.placed = Math.max(at.placed ?? 0, (parseRemoved(server.removed)?.at ?? 0) + 1)
            return [{ ...toSyncItem(row), deleted: false, at }]
        }
        // Titles removed from the account since the pull above that can have another id there now.
        const removedSince: PushResult["rejected"] = []
        const pushRows = async (rows: SyncItem[]): Promise<SyncItem[]> => {
            const sent = new Map(rows.map(row => [row.clientId, row]))
            const sentFrom = (row: SyncItem): SyncItem => ({ ...builtFrom.get(row.clientId), ...row })
            const reAdds: SyncItem[] = []
            const reduced: SyncItem[] = []
            await pushBatches(rows, async result => {
                for (const { clientId, issues } of result.invalid) {
                    const row = sent.get(clientId ?? "")
                    const fields = refusedFields(issues)
                    if (!row || fields.length === 0) continue
                    const { title } = sentFrom(row)
                    for (const field of fields) notTaken.set(`${field} ${row.clientId}`, { title, field })
                    const rest = await withoutFields(row, fields)
                    if (rest) reduced.push(rest)
                    else if (row.patch) refused.delete(row.clientId)
                }
                for (const clientId of result.accepted) {
                    const row = sent.get(clientId)
                    if (!row) continue
                    refused.delete(clientId)
                    const held = await db.syncShadow.get(clientId)
                    const shadow = liveShadow(held)
                    const told = held?.title === undefined ? ((await shownBeforeMove(clientId)) ?? held) : held
                    const isSentHere = ADDRESS_FIELDS.some(field => field in row)
                    const accountPlace = isSentHere ? placeOnAccount(sentFrom(row)) : told?.accountPlace
                    const sentSource = typeof row.sourceId === "string" ? { accountSourceId: row.sourceId } : {}
                    const times = believable(row)
                    const {
                        readingStatus: status = null,
                        readingStatusUpdatedAt: at,
                        replacedStatus
                    } = shadow ?? told ?? {}
                    const isReplaced = "readingStatus" in row && !same(row.readingStatus, status)
                    const shown = {
                        ...shadow,
                        ...withoutFlags(row),
                        ...(rules === DATED_RULES ? { at: { ...shadow?.at, ...row.at } } : {}),
                        ...times,
                        ...(row.patch ? { accountClocks: { ...shadow?.accountClocks, ...times.accountClocks } } : {}),
                        ...("lastReadAt" in row ? { lastReadAt: builtFrom.get(clientId)?.lastReadAt ?? null } : {}),
                        ...sentSource,
                        ...(accountPlace ? { accountPlace } : {}),
                        ...(told?.listedPlace ? { listedPlace: told.listedPlace } : {}),
                        replacedStatus: isReplaced
                            ? at
                                ? { status, at, until: Date.now() }
                                : undefined
                            : replacedStatus
                    } as SyncShadow
                    await saveSyncShadow(withEarlier(shown, shadow))
                }
                for (const held of result.adjusted ?? []) {
                    if (!sent.has(held.clientId) || held.server?.clientId !== held.clientId) continue
                    const row = sent.get(held.clientId)!
                    await applyServerFields(held.server, held.fields, sentFrom(row))
                }
                const tabs = tabListing()
                for (const r of result.rejected) {
                    const row = sent.get(r.clientId)
                    if (!row || r.server?.clientId !== r.clientId) continue
                    const isGone = r.reason === "deleted" || r.server.deleted === true
                    const { why, to } = removalOf(r.server) ?? {}
                    const canHaveMoved =
                        isGone &&
                        !shownGone.has(r.clientId) &&
                        (why
                            ? to !== undefined && !(await db.manga.get(to))
                            : canGetNewId(r.clientId, await db.manga.get(r.clientId)))
                    if (canHaveMoved) {
                        removedSince.push(r)
                    } else if (r.reason === "deleted" || (await isBack(r.server))) {
                        reAdds.push(...(await followRemoval(r.server, tabs)))
                    } else if (r.reason === "held") {
                        const fields = MERGED_FIELDS.filter(field => field in row)
                        await applyServerFields(r.server, fields, sentFrom(row))
                    } else {
                        await applyRemoteItem(r.server, tabs)
                    }
                }
                await noteGone(result.rejected.flatMap(({ server }) => (server?.deleted === true ? [server] : [])))
            })
            // The account takes one message for a title per request, so the rest of a refused row goes in the next.
            if (reduced.length > 0) reAdds.push(...(await pushRows(reduced)))
            return reAdds
        }

        // Edits made while the pull ran.
        if (clockAhead > 0) await commit(() => setClockBack(clockAhead))
        const library = await db.manga.toArray()
        // A detected title also leaves the account by moving under its site. Read again here while the library holds
        // the site's title of the series, and neither was removed by the reader, it does not start over. The site's
        // title may be one the reader removed that another device's edit just brought back.
        const onlyMoved = (title: LibraryManga) =>
            (parked[title.id] === undefined ? moved[title.id] !== "" : moves[title.id] !== undefined) &&
            isDetectedSourceId(title.sourceId) &&
            library.some(
                own =>
                    own.sourceId !== title.sourceId &&
                    detectedSiteOf(own) === title.sourceId &&
                    moved[own.id] !== "" &&
                    isMovedTo(own, title.id, title)
            )
        const localIds = new Set(library.map(m => m.id))
        const shadows = new Map(
            (await readSyncShadows()).filter(shadow => !shadow.gone).map(shadow => [shadow.clientId, shadow])
        )

        // A title removed and added again here under the same id before a sync: the account still holds the
        // old one, so the removal goes first and the title then goes as an explicit re-add, which starts fresh
        // instead of taking back the old progress.
        const parked = await getTombstones()
        const moves = await getTombstoneMoves()
        const moved = await getMovedTitles()
        const removals = await getRemovals()
        const reAddedHere = library.filter(m => parked[m.id] !== undefined && placedHereAt(m) > parked[m.id]!)
        const freshReAdds = new Set<string>()
        beingReAdded.clear()
        for (const manga of reAddedHere) beingReAdded.add(manga.id)
        const theirRemovals: SyncItem[] = reAddedHere.map(m => ({
            clientId: m.id,
            title: m.id,
            normalizedTitle: m.id,
            deleted: true,
            clientUpdatedAt: clockOfRemoval(parked[m.id]!, removals[m.id]),
            ...removalParts(m.id, parked, moves, removals, shadows)
        }))
        await pushBatches(theirRemovals, async result => {
            for (const clientId of result.accepted) freshReAdds.add(clientId)
            await noteTaken(theirRemovals, result)
        })
        for (const [i, manga] of library.entries()) {
            if (freshReAdds.has(manga.id) && !onlyMoved(manga)) library[i] = await commit(() => stampFreshStart(manga))
        }

        const movedFrom = new Map(Object.entries(moved).map(([from, to]) => [to, from]))
        // When this title left a name that another device can have for a series of its own. It goes out as changed after
        // that, also with nothing else to send, so that device can tell the move from a removal by the reader. Where a
        // removal says its reason, that tells it.
        const renamed = Object.entries(moves).filter(([from]) => !isDetectedSourceId(from))
        const leftAt = (title: LibraryManga) =>
            Math.max(
                0,
                ...renamed.flatMap(([from, to]) =>
                    to === title.id && isOnceNamed(title, from) ? (parked[from] ?? 0) : []
                )
            )
        const now = accountNow()
        const rows: SyncItem[] = []
        // A push whose answer never arrives may still have been taken, so what it holds is noted before it goes. One
        // from an earlier run was not taken if the pull above did not show it. A title goes out whole when the
        // account is not known to hold it.
        const unanswered: SyncShadow[] = []
        for (const manga of library) {
            const current = toSyncItem(manga)
            builtFrom.set(manga.id, current)
            // Added or read here again since its removal, it is not the title the account showed under this id, also
            // when the account keeps that one because another device changed it.
            const held = beingReAdded.has(manga.id) ? undefined : shadows.get(manga.id)
            const shadow = liveShadow(held)
            const acts = rules === DATED_RULES ? actsOn(manga, held?.title !== undefined) : undefined
            // Undoing a source change leaves updatedAt alone, so a whole row goes out stamped at the undo.
            const whole = {
                ...current,
                clientUpdatedAt: Math.max(current.clientUpdatedAt, manga.sourceRestoredAt ?? 0),
                ...(freshReAdds.has(manga.id) || (acts && beingReAdded.has(manga.id)) ? { deleted: false } : {}),
                ...(acts ? { at: acts } : {})
            }
            const joinedName = isNameGivenHere(manga, shadow?.title)
            let row = shadow ? buildPatch(current, shadow, now, { joinedName, acts, isBehind: clockBehind > 0 }) : whole
            // The account names another source and this row is not moving it, so this device's chapter count is
            // not sent to it.
            if (
                row?.patch &&
                !("sourceId" in row) &&
                shadow?.accountSourceId &&
                shadow.accountSourceId !== manga.sourceId
            ) {
                const { latestChapterNumber: _latest, latestResetAt: _reset, ...rest } = row
                row = rest.at || MERGED_FIELDS.some(field => field in rest) ? rest : null
            }
            // A device that has yet to move this title takes no note (null) for one never seen, so a note cleared here
            // goes as "".
            const lastShown = shadow ?? shadows.get(movedFrom.get(manga.id) ?? "")
            if (row?.notes === null && (lastShown?.notes || lastShown?.earlierNotes) && !ownNote(null, lastShown)) {
                row = { ...row, notes: "" }
            }
            const left = acts ? 0 : leftAt(manga)
            if (left > 0) {
                const { clientId, title, normalizedTitle } = current
                row ??= { clientId, title, normalizedTitle, patch: true, clientUpdatedAt: now }
                const clientUpdatedAt = Math.max(row.clientUpdatedAt, left + 1, clockOnAccount(shadow) + 1)
                row = { ...row, clientUpdatedAt }
            }
            if (row) rows.push(row)
            if (row || held?.sent) {
                const known = shadow ?? (acts && held) ?? { clientId: manga.id, outdated: "rewritten" as const }
                unanswered.push({ ...known, ...(row ? { sent: withoutFlags(row) } : {}) })
            }
        }
        if (unanswered.length > 0) await commit(() => saveSyncShadows(unanswered))
        const reAdds = await pushRows(rows)
        if (removedSince.length > 0) {
            // Another device may have moved them while this one was pushing, which only a pull can tell.
            await pull()
            const tabs = tabListing()
            for (const { reason, server } of removedSince) {
                await commit(async () => {
                    if (reason === "deleted" || (await isBack(server)))
                        reAdds.push(...(await followRemoval(server, tabs)))
                    else if (await db.manga.get(server.clientId)) await applyRemoteItem(server, tabs)
                })
            }
        }
        if (reAdds.length > 0) await pushRows(reAdds)
        beingReAdded.clear()

        // Rows first, so a moved title's old row stays on the account until its new row is safely there.
        // A parked removal for a title that is back in the library is out of date, so it is dropped. The parked
        // list and the library are read again for this, under the account lock: a title removed while the rows
        // were pushed is gone and its removal goes out, and a removal parked just before its title's delete is
        // seen only once the delete is done.
        const {
            tombstones,
            outgoing,
            removals: reasons,
            moves: reasonsMoved
        } = await commit(async () => {
            const tombstones = await getTombstones()
            const moves = await getTombstoneMoves()
            const removals = await getRemovals()
            const shown = new Map((await readSyncShadows()).map(shadow => [shadow.clientId, shadow]))
            const stillHere = new Set(
                (await db.manga.bulkGet([...Object.keys(tombstones), ...Object.values(moves)])).flatMap(manga =>
                    manga ? [manga.id] : []
                )
            )
            const isUnsent = (id: string) => refused.has(id) || (stillHere.has(id) && !localIds.has(id))
            const outOfDate: Record<string, number> = {}
            const outgoing: SyncItem[] = []
            for (const [clientId, at] of Object.entries(tombstones)) {
                if (localIds.has(clientId) && stillHere.has(clientId)) outOfDate[clientId] = at
                else if (!isUnsent(moves[clientId] ?? "")) {
                    outgoing.push({
                        clientId,
                        title: clientId,
                        normalizedTitle: clientId,
                        deleted: true,
                        // What the account showed of a title that moved here went along to its new id, so the old one
                        // goes after that, also where this device's clock is behind the account's time for it.
                        clientUpdatedAt: Math.max(
                            clockOfRemoval(at, removals[clientId]),
                            clockOnAccount(shown.get(clientId)) + 1
                        ),
                        ...removalParts(clientId, tombstones, moves, removals, shown)
                    })
                }
            }
            if (Object.keys(outOfDate).length > 0) await clearTombstones(outOfDate)
            const removed = Object.keys(moved).filter(id => moved[id] === "" && tombstones[id] === undefined)
            if (removed.length > 0) {
                const sites = new Set(removed.map(id => id.split(":manga:")[0]))
                const back = new Set(
                    library.flatMap(title => [
                        title.id,
                        ...(sites.has(detectedSiteOf(title)) ? detectedIdsOf(title) : [])
                    ])
                )
                await forgetMovedTitles(removed.filter(id => back.has(id)))
            }
            return { tombstones, outgoing, removals, moves }
        })
        // Each batch's removals are cleared as the account answers it, so a later batch failing does not send
        // them again.
        await pushBatches(outgoing, async result => {
            const settled: Record<string, number> = {}
            const settle = async (clientId: string) => {
                const at = tombstones[clientId]
                if (at !== undefined) settled[clientId] = at
                await forgetSyncShadow(clientId)
            }
            for (const clientId of result.accepted) await settle(clientId)
            await noteTaken(outgoing, result)
            const tabs = tabListing()
            for (const r of result.rejected) {
                const shown = r.server?.clientId === r.clientId ? parseSyncItem(r.server) : undefined
                const target = r.target && heardRow(r.target, rules)
                if (shown && target && tombstones[r.clientId] !== undefined) {
                    // The title it went into here has gone into this one, which came first: that is the one that stays.
                    await clearTombstones({ [r.clientId]: tombstones[r.clientId]! })
                    await forgetMovedTitles([r.clientId])
                    await applyRemoteItem(r.server, tabs)
                    await foldMoved(new Map([[target.clientId, target]]))
                    continue
                }
                if (shown && !shown.deleted && (await takeForMoved(shown))) continue
                if (shown?.removed) {
                    const { why, to } = shown.removed
                    const mine = reasons[r.clientId] ?? reasons[reasonsMoved[r.clientId] ?? ""]
                    if (why !== "moved") await applyRemoteItem(r.server, tabs)
                    else if (mine) await removeWhereMoved(to!, { at: tombstones[r.clientId]!, why: mine.why }, tabs)
                    await settle(r.clientId)
                    continue
                }
                await settle(r.clientId)
                // The account keeps it, so the removal is over here too.
                if (shown?.at && r.clientId in settled) await clearTombstones({ [r.clientId]: settled[r.clientId]! })
                if (shown) await applyRemoteItem(r.server, tabs)
            }
            if (Object.keys(settled).length > 0) await clearTombstones(settled)
        })

        const community = await getCommunityProfile()
        const shouldLink =
            community.userId && community.userId !== profile.communityLinkedId && (await communityAllowed(community))
        ensureCurrent()
        const linked = shouldLink ? await apiLinkCommunity(token, community.userId, signal).catch(() => null) : null
        profile = await commit(() =>
            updateAccountProfile({
                lastPushAt: Date.now(),
                ...(cursor && !beginsNext ? { pullCursor: cursor } : {}),
                lastSyncAt: Math.min(serverTime || Date.now(), Date.now()),
                syncProblem: undefined,
                notTaken: notTaken.size > 0 ? [...notTaken.values()].slice(0, 20) : undefined,
                notTakenMore: notTaken.size > 20 ? notTaken.size - 20 : undefined,
                ...(linked?.ok ? { communityLinkedId: community.userId } : {})
            })
        )
        return profile
    } catch (error) {
        // Only this run's own link can be revoked or failed by it; a link, re-link or unlink since then is
        // untouched.
        try {
            return await commit(async () => {
                if (error instanceof StaleAccountSyncError) throw error
                if (error instanceof AccountAuthError) {
                    await browser.alarms.clear(accountAlarmName)
                    return updateAccountProfile({ invalid: true })
                }
                console.warn("[StoryHoard] Account sync failed", error)
                return updateAccountProfile({
                    syncProblem: error instanceof AccountSuspendedError ? "suspended" : "failed"
                })
            })
        } catch (stale) {
            if (!(stale instanceof StaleAccountSyncError)) throw stale
            return getAccountProfile()
        }
    }
}

export const accountHandlers: HandlerMap = {
    // The device token is a long-lived credential, so only the extension's own pages get it. A content
    // script (the weeb.ltd bridge) only needs to know whether an account is linked.
    "account:status": async (_request, ctx) => {
        const profile = await getAccountProfile()
        if (fromExtensionPage(ctx)) return profile
        const { token, ...rest } = profile
        return { ...rest, linked: typeof token === "string" && token !== "" && !profile.invalid }
    },

    // Validate the pasted token against the site, store it, then run a first sync so the
    // library appears on the account straight away.
    "account:link": async request => {
        const result = await linkAccountWithToken(request.token.trim())
        // Count the conversion only when the link is usable: a first sync that hit a revoked token
        // leaves the profile invalid without throwing, which is not a successful link.
        if (!result.invalid) void recordAnalyticsEvent({ event: "account_linked", ts: Date.now() })
        return result
    },

    "account:unlink": async () => {
        await browser.alarms.clear(accountAlarmName)
        return clearAccountProfile()
    },

    "account:sync": () => syncAfterRunning(),

    // Scales balance for the footer indicator. Not linked -> a zero sentinel, no network call.
    // A failed fetch (offline, revoked token) also reports zero rather than throwing at the panel.
    "account:wallet": async () => {
        const profile = await getAccountProfile()
        if (!profile.token) return { linked: false, balance: 0 }
        const wallet = await apiWallet(profile.token).catch(() => null)
        return { linked: true, balance: wallet?.balance ?? 0 }
    }
}
