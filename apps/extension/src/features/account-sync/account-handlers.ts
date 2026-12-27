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
import { type AccountSide, createBackup, sanitizeMangaRow } from "../../core/repositories/backups"
import {
    addSyncedManga,
    applySyncAnswer,
    clearSyncShadows,
    forgetGoneShadows,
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
import { isDefaultStatus } from "../../core/repositories/title-fields"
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
    getTombstoneMoves,
    getTombstones,
    isCurrentAccountRun,
    noteMovedTitles,
    recordTombstone,
    setClockBack,
    StaleAccountSyncError,
    startAccountRun,
    toSyncItem,
    updateAccountProfile,
    whereDetected,
    CLOCKS,
    type AccountClocks,
    type AccountProfile,
    type AccountRun,
    type AccountStatus,
    type PushResult,
    type SyncItem
} from "./account"
import { accountAlarmName, configureAccountAlarm } from "../../background/alarms"
import { userSourcesReady } from "../../background/user-sources-ready"
import {
    followedSourceForDetected,
    isDetectedSourceId,
    isJoinedOnAccount,
    canHaveOlderName,
    isNamedAnew,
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
import { WORK_SOURCE_ID, hasNoSite, isWorkId, workIdOfRowId, workRowUrl } from "../../core/work-identity"

const PUSH_BATCH = 400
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
const accountNow = () => Date.now() - clockAhead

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

// A pulled row is untrusted input: it is checked field by field like an imported file row, and a row
// without a usable id, title or timestamp is refused so one bad row cannot end the sync.
export function parseSyncItem(raw: unknown, now = accountNow()): SyncItem | undefined {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
    const r = raw as Record<string, unknown>
    const clientId = text(r["clientId"])
    const times = believable(r, now)
    const { clientUpdatedAt } = times
    if (!clientId || clientUpdatedAt === undefined) return undefined
    const title = text(r["title"])?.trim()
    if (r["deleted"] === true) {
        return { clientId, title: title ?? clientId, normalizedTitle: clientId, deleted: true, clientUpdatedAt }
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
    return values
}

// Sync values as stored on a library row: null clears the field. A name from the account is no longer the page's.
function toLocalPatch(changes: SyncValues): Record<string, unknown> {
    const patch: Record<string, unknown> = {}
    for (const [field, value] of Object.entries(changes)) {
        if (field === "clientId" || field === "clientUpdatedAt" || field === "accountClocks") continue
        patch[field] = value ?? undefined
    }
    if (changes.title) patch["pageName"] = undefined
    return patch
}

// The read-only values the server decides, and the clocks that travel with the fields. These never count
// as local edits, so they are applied whichever row is newer.
function serverValues(local: LibraryManga | undefined, item: SyncItem): Record<string, unknown> {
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
        if (typeof theirs === "number" && theirs > (local?.[stamp] ?? 0)) patch[stamp] = theirs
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

async function removePulled(local: LibraryManga, deletedAt: number, tabs = tabListing()): Promise<boolean> {
    await noteTitlesRemoved([local], tabs).catch(() => undefined)
    return await removeSyncedMangaUnlessNewer(local.id, deletedAt)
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
    if (!local || placedHereAt(local) > clientUpdatedAt || !(await isJoinedOnAccount(local))) return local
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
    const fromFile = !!local.notes && local.notes === local.fileNote
    const isOlder = history.isOlder || local.restoredAt !== undefined || local.imported !== undefined
    const { changes } = mergePulled(mine, known, values, local.updatedAt, { ...history, fromFile, isOlder })
    if (!("notes" in changes) && !same(mine.notes, local.notes)) changes.notes = mine.notes
    return { mine, changes }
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
async function foldMoved(gone: Map<string, SyncItem>): Promise<void> {
    const rows = await db.manga.bulkGet([...gone.keys()])
    const here = new Map(rows.flatMap(title => (title ? [[title.id, title] as const] : [])))
    const left = [...gone.keys()].filter(id => canGetNewId(id, here.get(id)))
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

const clockOnAccount = (shown: KnownAccount | undefined): number =>
    shown?.accountClocks?.clientUpdatedAt ?? shown?.clientUpdatedAt ?? 0

// What the reader sets or reads in a title, which tells whether they did anything with it since the account showed it.
const USED_FIELDS = [...READER_FIELDS, "categories", "lastReadChapterNumber", "lastReadAt"] as const

// Titles another device removed before it could hear that they moved under their added site here. The account has not
// shown them under the new id, so the removal is meant for that one, unless the reader used the title since. `gone` is
// everything the account removed, without what only moved.
async function removeMoved(gone: ReadonlyMap<string, SyncItem>, tabs = tabListing()): Promise<void> {
    const moves = await getTombstoneMoves()
    for (const [from, { clientUpdatedAt }] of gone) {
        const to = moves[from]
        if (to === undefined || !isDetectedSourceId(from) || Object.values(moves).filter(id => id === to).length > 1)
            continue
        const own = await db.manga.get(to)
        const known = liveShadow(await db.syncShadow.get(from))
        if (!own || !known || (await db.syncShadow.get(to)) || !detectedIdsOf(own).includes(from)) continue
        const mine = { ...toSyncItem(own), notes: ownNote(own.notes, known) }
        if (placedHereAt(own) > clientUpdatedAt || !USED_FIELDS.every(field => same(mine[field], known[field])))
            continue
        await backupBeforePulledDelete()
        if (!(await removePulled(own, own.updatedAt, tabs))) continue
        await forgetTombstones([from])
        await forgetMovedTitles([from])
    }
}

// A title that moved under its site here, and that another device still changed under its old id: the change goes onto
// the moved title, told apart by what the account showed of the old one before, and the removal waiting for the old id
// goes out as made after it. Answers whether this is such a title.
async function takeForMoved(item: SyncItem): Promise<boolean> {
    const to = (await getTombstoneMoves())[item.clientId]
    const own = to === undefined ? undefined : await db.manga.get(to)
    if (!own || !isMovedTo(own, item.clientId, item)) return false
    const known = await db.syncShadow.get(item.clientId)
    const values = normalizeRemote(item)
    const shown = { ...values, notes: item.notes ?? null } as SyncShadow
    await mergeSyncedManga(
        own.id,
        withEarlier(shown, known),
        local => {
            const { changes } = mergeShown(local, known, values, { apart: true })
            const taken = Object.fromEntries(Object.entries(changes).filter(([field]) => !SERIES_FIELDS.has(field)))
            const patch = { ...toLocalPatch(taken), ...serverValues(local, item) }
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

// A title from the catalog that the account was never sent is the same as the one there with its AniList number, its
// name and a site. The account holds nothing of it to remove.
async function foldUnsentCatalogRows(): Promise<void> {
    const library = await db.manga.filter(row => row.anilistId !== undefined).toArray()
    const parked = await getTombstones()
    const catalog = library.filter(row => hasNoSite(row) && parked[row.id] === undefined)
    const known = await db.syncShadow.bulkGet(catalog.map(row => row.id))
    const unsent = catalog.filter((_, i) => known[i] === undefined)
    if (unsent.length === 0) return
    const nameOf = (row: LibraryManga) => `${row.anilistId} ${titleKey(row.title)}`
    const wanted = new Set(unsent.map(nameOf))
    const onSite = library.filter(row => !hasNoSite(row) && wanted.has(nameOf(row)))
    const shown = await db.syncShadow.bulkGet(onSite.map(row => row.id))
    const byName = Map.groupBy(
        onSite.filter((_, i) => liveShadow(shown[i])),
        nameOf
    )
    const moves = unsent.flatMap(row => {
        const [own, another] = byName.get(nameOf(row)) ?? []
        return own && !another ? [[row.id, own.id] as const] : []
    })
    await noteMovedTitles(moves)
    for (const [from, to] of moves) await foldMovedTitle(from, to)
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
            ? { sourceId: WORK_SOURCE_ID, sourceUrl: workRowUrl(rowWorkId), manualTracking: true }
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

// Applies one server row by the three-way rules in sync-merge. Local edits survive, a clear can travel,
// and a server-only change arrives even when its row clock did not move. Returns whether the library
// changed. Rows applied one after another share `tabs`, so the open tabs are listed once for all their removals. One held
// back since it was `heard` takes nothing from a page opened after that, when its title is not here.
export async function applyRemoteItem(raw: SyncItem, tabs = tabListing(), heard?: number): Promise<boolean> {
    const item = parseSyncItem(raw)
    if (!item) {
        diag.warn("account-sync", "skipped a malformed pulled row", {
            clientId: typeof raw?.clientId === "string" ? raw.clientId : null
        })
        return false
    }
    if (item.deleted) {
        const held = pendingRemovals && (await db.manga.get(item.clientId))
        if (held && isNamedAnew(held)) {
            pendingPromotions?.set(held.sourceId, await placeOf(held.sourceId))
            pendingRemovals?.push(raw)
            return false
        }
        const local = await afterJoin(item)
        // What a title that moved here showed last is still needed under its new id, until its removal has gone out.
        if ((await getTombstoneMoves())[item.clientId] === undefined) await forgetSyncShadow(item.clientId)
        if (!local) {
            // A removal made here comes back from the account later, when its chapter may have been opened again.
            const isEcho = async () => (await getMovedTitles())[item.clientId] !== undefined
            await noteTitlesRemoved([{ ...item, id: item.clientId }], tabs, isEcho, heard).catch(() => undefined)
            return false
        }
        if (local.updatedAt > item.clientUpdatedAt) return false
        // Put back here after the account took the removal, by a restore or import: the push adds it again, and the
        // account only looks at that when its clock is newer than the removal's.
        if (placedHereAt(local) > item.clientUpdatedAt) {
            await patchSyncedManga(item.clientId, { updatedAt: placedHereAt(local) })
            return false
        }
        await backupBeforePulledDelete()
        return removePulled(local, item.clientUpdatedAt, tabs)
    }
    const values = normalizeRemote(item)
    let present = await db.manga.get(item.clientId)
    if (!present) {
        if (await takeForMoved(item)) return true
        // A removal still waiting to reach the server must not be undone by the row it is about to delete.
        const parked = (await getTombstones())[item.clientId]
        if (parked !== undefined && parked > item.clientUpdatedAt) {
            return (await takeNoteOfMoved(item, values, undefined))?.changed ?? false
        }
        const detected = item.sourceId && canHaveOlderName(item) ? item.sourceId : undefined
        const place = detected && (await placeOf(detected))
        const taken = parked !== undefined && place ? await takeNoteOfMoved(item, values, place) : undefined
        const created = await createFromRemote(item, { ...values, ...(taken ? { notes: taken.notes } : {}) })
        // The removal lost to this newer copy. Left parked, it would make the title look like one the reader added
        // again here, and the next sync would skip what other devices do to it.
        if (created === true && parked !== undefined) await clearTombstones({ [item.clientId]: parked })
        if (created !== "present") {
            if (created && place === detected) {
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
            const isEdited = (field: (typeof SITE_FIELDS)[number]) =>
                shadow ? !same(mine[field], shadow[field]) : oneSite ? !nowhere || undone : !remoteIsNewer || undone
            const takesSite = oneSite && nowhere && !!values.mangaUrl && !undone && !ADDRESS_FIELDS.some(isEdited)
            // Whether a title is left out of the checks goes with the site it is on.
            for (const field of isElsewhere ? SITE_FIELDS : ADDRESS_FIELDS) {
                delete changes[field]
                if (same(mine[field], values[field])) continue
                if (takesSite) {
                    Object.assign(changes, { [field]: values[field] ?? null })
                    continue
                }
                const localEdit = isEdited(field)
                const kept = localEdit ? (shadow ? shadow[field] : values[field]) : mine[field]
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
            const patch = { ...toLocalPatch(changes), ...serverValues(local, item) }
            if (takesSite) patch["sourceUrl"] = values.mangaUrl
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
            if (field in values) taken[field] = values[field as keyof SyncValues]
        }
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
            latestResetAt: values.latestResetAt ?? null
        }
        const accountSourceId = server.sourceId ? { accountSourceId: server.sourceId } : {}
        const shadow = (
            previous ? { ...previous, ...taken, ...stamps, ...accountSourceId } : { ...values, ...accountSourceId }
        ) as SyncShadow
        const mine = toSyncItem(local)
        const editedSince = (field: string) => !same(mine[field as keyof SyncItem], sentFrom[field as keyof SyncItem])
        // The read number and its link were edited together or not at all.
        const readEdited = editedSince("lastReadChapterNumber") || editedSince("lastReadChapterUrl")
        const followed = Object.fromEntries(
            Object.entries(taken).filter(([field]) =>
                field === "lastReadChapterNumber" || field === "lastReadChapterUrl" ? !readEdited : !editedSince(field)
            )
        )
        return { shadow, patch: { ...toLocalPatch(followed as SyncValues), ...serverValues(local, server) } }
    })
}

// What the server now holds for a row just sent: its values, without the wire's own flags.
function withoutFlags(row: SyncItem): SyncValues {
    const { patch: _patch, deleted: _deleted, ...values } = row
    return values
}

// What a rewrite of the library answers. Only a restore says how many titles `stayed`.
type Rewritten = { undone: readonly string[]; placed: readonly string[]; stayed?: number }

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
        const { shadowReady, pullCursor } = await getAccountProfile()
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
        return rewritten
    })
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

// What the reader changed on their other devices, for a sync that is about to send out what is set here. Waits for the
// account sync that runs, or does one when the reader lets it run by itself and the last is `oldMs` ago or more.
export async function hearOtherDevices(oldMs = 0): Promise<void> {
    const { token, autoSync, invalid, lastSyncAt } = await getAccountProfile()
    const isOld = Math.abs(Date.now() - lastSyncAt) >= oldMs
    if (token && autoSync && !invalid && isOld) await (running ??= whileBusy(() => syncUntilCurrent()))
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

async function syncOnce(run: AccountRun, token: string): Promise<AccountProfile> {
    let profile = run.profile
    const { signal } = run
    const commit = <T>(write: () => Promise<T>) => commitForAccountRun(run, write)
    const ensureCurrent = () => {
        if (!isCurrentAccountRun(run)) throw new StaleAccountSyncError()
    }
    backedUpThisSync = false
    try {
        // The account's analytics opt-out applies whatever happens to the sync, so it is read first and on
        // its own, also while sync waits for Firefox's permission.
        await refreshAccountStatus(run, token)
        if (!(await syncDataAllowed())) return await commit(() => updateAccountProfile({ syncProblem: "permission" }))

        // A device on the old rules, on a new link, or whose library was restored cannot be sure the account still
        // holds what it showed, so it pulls everything once.
        if (!profile.shadowReady) {
            profile = await commit(async () => {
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
        const pull = async (): Promise<void> => {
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
                    const page = await apiPull(token, cursor, signal)
                    if (pages === 1) {
                        const ahead = page?.serverTime > EARLIEST_CLOCK ? askedAt - page.serverTime : 0
                        clockAhead = ahead > CLOCK_SKEW_MS ? ahead : 0
                        // On a clock that is behind, times that are right look as if they had not come yet.
                        await commit<unknown>(() =>
                            ahead < -CLOCK_SKEW_MS ? healFutureUpdatedAt() : setClockBack(clockAhead)
                        )
                    }
                    const items: unknown[] = Array.isArray(page?.items) ? page.items : []
                    const [heard, tabs] = [removalHeard(), tabListing()]
                    for (const raw of items) {
                        const item = raw as SyncItem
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
            // One that has moved here instead is gone from the account already. Sent again, with the time of the move, its
            // removal would take what another device has read in it since.
            await commit(async () => {
                const ids = removals.map(({ clientId }) => clientId)
                const held = await db.manga.bulkGet(ids)
                const joined = ids.filter((_, i) => !held[i])
                await forgetTombstones(joined)
                await forgetSyncShadows(joined)
            })
            if (isWhole) await commit(foldUnsentCatalogRows)
            await commit(cleanSavedNames)
            await commit(() => joinCutNames({ synced: true }))
            // The pulled rows are already merged and their shadows saved, so a push failing below doesn't send
            // this run back over them.
            const pulledTo = cursor
            if (pulledTo) await commit(() => updateAccountProfile({ pullCursor: pulledTo }))
        }
        await pull()

        // Rows the account has not taken in this run. A parked removal of a title moved onto one of them waits, so
        // the old row stays on the account until the new one is there.
        const refused = new Set<string>()
        // What the server took is recorded batch by batch, so a failure partway costs only the rest.
        const pushBatches = async (items: SyncItem[], onResult: (result: PushResult) => Promise<void>) => {
            for (let i = 0; i < items.length; i += PUSH_BATCH) {
                ensureCurrent()
                const result = pushResultOf(await apiPush(token, items.slice(i, i + PUSH_BATCH), false, signal))
                for (const bad of result.invalid) if (bad?.clientId) refused.add(bad.clientId)
                if (result.invalid.length > 0) {
                    diag.warn("account-sync", "the server refused rows", { invalid: result.invalid })
                }
                await commit(() => onResult(result))
            }
        }

        const notTaken = new Map<string, { title: string; field: string }>()
        // What each row held when its push was built, so an answer does not undo an edit made since.
        const builtFrom = new Map<string, SyncItem>()
        // The account answered that a title pushed to it is removed there. Answers the row to add it again with, if any.
        const followRemoval = async (server: SyncItem, tabs: ReturnType<typeof tabListing>): Promise<SyncItem[]> => {
            const local = await afterJoin(server)
            if (!local) return []
            // Only a title placed here after the removal is a real re-add: added, or moved onto this
            // id by the user. A row that a background write merely touched goes with the removal.
            if (placedHereAt(local) > server.clientUpdatedAt) {
                refused.add(local.id)
                const placed = onlyMoved(local) ? local : await stampFreshStart(local)
                return [{ ...toSyncItem(placed), deleted: false }]
            }
            await forgetSyncShadow(local.id)
            await backupBeforePulledDelete()
            // The delete wins here on addedAt, so an older edit still goes; only an edit made
            // after this decision, during the backup, keeps the title.
            const decidedAt = Math.max(server.clientUpdatedAt ?? Date.now(), local.updatedAt)
            await removePulled(local, decidedAt, tabs)
            return []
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
                    const canHaveMoved =
                        isGone && !shownGone.has(r.clientId) && canGetNewId(r.clientId, await db.manga.get(r.clientId))
                    if (canHaveMoved) {
                        removedSince.push(r)
                    } else if (r.reason === "deleted") {
                        reAdds.push(...(await followRemoval(r.server, tabs)))
                    } else if (r.reason === "held") {
                        const fields = MERGED_FIELDS.filter(field => field in row)
                        await applyServerFields(r.server, fields, sentFrom(row))
                    } else {
                        await applyRemoteItem(r.server, tabs)
                    }
                }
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
        const reAddedHere = library.filter(m => parked[m.id] !== undefined && placedHereAt(m) > parked[m.id]!)
        const freshReAdds = new Set<string>()
        beingReAdded.clear()
        for (const manga of reAddedHere) beingReAdded.add(manga.id)
        await pushBatches(
            reAddedHere.map(m => ({
                clientId: m.id,
                title: m.id,
                normalizedTitle: m.id,
                deleted: true,
                clientUpdatedAt: parked[m.id]!
            })),
            async result => {
                for (const clientId of result.accepted) freshReAdds.add(clientId)
            }
        )
        for (const [i, manga] of library.entries()) {
            if (freshReAdds.has(manga.id) && !onlyMoved(manga)) library[i] = await commit(() => stampFreshStart(manga))
        }

        const movedFrom = new Map(Object.entries(moved).map(([from, to]) => [to, from]))
        // When this title left a name that another device can have for a series of its own. It goes out as changed after
        // that, also with nothing else to send, so that device can tell the move from a removal by the reader.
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
            // Undoing a source change leaves updatedAt alone, so a whole row goes out stamped at the undo.
            const whole = {
                ...current,
                clientUpdatedAt: Math.max(current.clientUpdatedAt, manga.sourceRestoredAt ?? 0),
                ...(freshReAdds.has(manga.id) ? { deleted: false } : {})
            }
            const joinedName = isNameGivenHere(manga, shadow?.title)
            let row = shadow ? buildPatch(current, shadow, now, { joinedName }) : whole
            // The account names another source and this row is not moving it, so this device's chapter count is
            // not sent to it.
            if (
                row?.patch &&
                !("sourceId" in row) &&
                shadow?.accountSourceId &&
                shadow.accountSourceId !== manga.sourceId
            ) {
                const { latestChapterNumber: _latest, latestResetAt: _reset, ...rest } = row
                row = MERGED_FIELDS.some(field => field in rest) ? rest : null
            }
            // A device that has yet to move this title takes no note (null) for one never seen, so a note cleared here
            // goes as "".
            const lastShown = shadow ?? shadows.get(movedFrom.get(manga.id) ?? "")
            if (row?.notes === null && (lastShown?.notes || lastShown?.earlierNotes) && !ownNote(null, lastShown)) {
                row = { ...row, notes: "" }
            }
            const left = leftAt(manga)
            if (left > 0) {
                const { clientId, title, normalizedTitle } = current
                row ??= { clientId, title, normalizedTitle, patch: true, clientUpdatedAt: now }
                const clientUpdatedAt = Math.max(row.clientUpdatedAt, left + 1, clockOnAccount(shadow) + 1)
                row = { ...row, clientUpdatedAt }
            }
            if (row) rows.push(row)
            if (row || held?.sent) {
                const known = shadow ?? { clientId: manga.id, outdated: "rewritten" as const }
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
                    if (reason === "deleted") reAdds.push(...(await followRemoval(server, tabs)))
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
        const { tombstones, outgoing } = await commit(async () => {
            const tombstones = await getTombstones()
            const moves = await getTombstoneMoves()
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
                        clientUpdatedAt: at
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
            return { tombstones, outgoing }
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
            const tabs = tabListing()
            for (const r of result.rejected) {
                const shown = r.server?.clientId === r.clientId ? parseSyncItem(r.server) : undefined
                if (shown && !shown.deleted && (await takeForMoved(shown))) continue
                await settle(r.clientId)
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
                ...(cursor ? { pullCursor: cursor } : {}),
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

    // A run already on its way may have missed the reader's last change, so this click gets one of its own after it.
    "account:sync": async () => {
        while (running) await running.catch(() => undefined)
        return runAccountSync()
    },

    // Scales balance for the footer indicator. Not linked -> a zero sentinel, no network call.
    // A failed fetch (offline, revoked token) also reports zero rather than throwing at the panel.
    "account:wallet": async () => {
        const profile = await getAccountProfile()
        if (!profile.token) return { linked: false, balance: 0 }
        const wallet = await apiWallet(profile.token).catch(() => null)
        return { linked: true, balance: wallet?.balance ?? 0 }
    }
}
