import { restartUsageWindow } from "../../core/usage-window"
import { isPublicCoverUrl } from "../../core/cover-url"
import { DETECTED_SOURCE_PREFIX, SITE_BASE } from "../../core/config"
import { isChapterLink } from "../../core/chapter-link"
import { detectedSourceIdFor } from "../../core/chapter-urls"
import { movesOf } from "../../core/repositories/backups"
import { REMOVED_PLACES_KEY } from "../../core/repositories/removed-places"
import { forgetClearTimes, setTimesBack } from "../../core/repositories/shadows"
import type { ActTimes } from "../../core/repositories/act-times"
import { db, type LibraryManga } from "../../core/db/database"
import { getProtected, removeProtected, setProtected } from "../../core/protected-store"
import { canHaveOlderName, detectedNamesOf, isDetectedSourceId, isNamedByFolder, olderIdsOf } from "../sources"
import { clockOnAccount, lastShownAct } from "./act-rules"
import { same } from "./sync-merge"

const TOMBSTONES_KEY = "accountTombstones"
const TOMBSTONE_MOVES_KEY = "accountTombstoneMoves"
const REMOVALS_KEY = "accountRemovals"
const MOVED_TITLES_KEY = "accountMovedTitles"
const MOVED_TITLES_MAX = 2000
const HEARD_REMOVALS_KEY = "accountHeardRemovals"
const LAST_ACCOUNT_KEY = "accountLastUserId"
const REFUSED_ROWS_KEY = "accountRefusedRows"

export type AccountProfile = {
    // The device link token pasted from weeb.ltd/account. Absent = not linked.
    token?: string
    userId?: string
    name?: string
    image?: string
    itemCount?: number
    // Local clock of the newest item pushed; the next push sends items updated after it.
    lastPushAt: number
    // Opaque keyset cursor from the last successful V2 pull; the next pull resumes strictly after
    // it. undefined = pull from the beginning (also the one-time full re-pull when upgrading from
    // the V1 `since`-based sync, which is safe: applies are last-writer-wins and re-adds idempotent).
    // Explicit `| undefined` so the link handler can reset it under exactOptionalPropertyTypes.
    pullCursor?: string | undefined
    lastSyncAt: number
    // The account's last answer said that it keeps a time for every value (see DATED_RULES). Absent: one for a whole row.
    rules?: 2 | undefined
    // Set when the server rejected the token (revoked on the site). Sync stops until re-linked.
    invalid: boolean
    // This device has a copy of what the server showed it, which the merge rules need.
    shadowReady?: boolean
    // Why the last sync did not finish. Cleared by the next one that does.
    // "permission": Firefox has not granted the browsingActivity data permission, so nothing is sent.
    syncProblem?: "suspended" | "failed" | "permission" | undefined
    // Values the account refused in the last sync, so they are only on this device. The reader is told which.
    notTaken?: Array<{ title: string; field: string }> | undefined
    // How many more there were than `notTaken` names.
    notTakenMore?: number | undefined
    autoSync: boolean
    // The community id last confirmed linked on the site; re-sent only when it changes.
    communityLinkedId?: string
    // The account's analytics opt-out, when weeb.ltd reports it. Usage analytics sends nothing while it is set.
    analyticsOptOut?: boolean
}

const defaultProfile: AccountProfile = { lastPushAt: 0, lastSyncAt: 0, invalid: false, autoSync: true }

export async function getAccountProfile(): Promise<AccountProfile> {
    return { ...defaultProfile, ...((await getProtected<Partial<AccountProfile>>("account")) ?? {}) }
}

// Every link, re-link (also of the same account), unlink and library restore starts a new account generation. A
// sync run belongs to the generation it started in. Once that has ended, a reply the run is still waiting for must
// not touch the library, the shadows, the parked removals or the profile, so each of those writes takes the account
// lock and checks the generation inside it. Network waits stay outside the lock.
let generation = 0
let generationRequests = new AbortController()
let accountLock: Promise<unknown> = Promise.resolve()

// A local write that must not interleave with a sync run's writes. Like a sync write, it must not wait on the
// network or take this lock again.
export function withAccountLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = accountLock.then(fn, fn)
    accountLock = next.then(
        () => {},
        () => {}
    )
    return next
}

export class StaleAccountSyncError extends Error {
    constructor() {
        super("The account changed while this sync was running.")
    }
}

export type AccountRun = { generation: number; signal: AbortSignal; profile: AccountProfile }

export function startAccountRun(): Promise<AccountRun> {
    return withAccountLock(async () => ({
        generation,
        signal: generationRequests.signal,
        profile: await getAccountProfile()
    }))
}

export function isCurrentAccountRun(run: Pick<AccountRun, "generation">): boolean {
    return run.generation === generation
}

// Runs a local write for a sync run, or throws StaleAccountSyncError once the account changed. The write must
// not wait on the network or take this lock again.
export function commitForAccountRun<T>(run: Pick<AccountRun, "generation">, write: () => Promise<T>): Promise<T> {
    return withAccountLock(async () => {
        if (run.generation !== generation) throw new StaleAccountSyncError()
        return write()
    })
}

// Ends the current generation, cancels its requests, then applies the account change while no sync write runs.
export function changeAccount<T>(change: () => Promise<T>): Promise<T> {
    return withAccountLock(async () => {
        generation++
        generationRequests.abort()
        generationRequests = new AbortController()
        return change()
    })
}

function usageOptOutApplies(profile: AccountProfile): boolean {
    return Boolean(profile.token && !profile.invalid && profile.analyticsOptOut === true)
}

// What usage analytics counted while the account had it off is never sent, also once the opt-out stops
// applying (unlink, revoked link, or turned back on).
async function endUsageOptOut(before: AccountProfile, after: AccountProfile): Promise<void> {
    if (usageOptOutApplies(before) && !usageOptOutApplies(after)) await restartUsageWindow()
}

export async function updateAccountProfile(patch: Partial<AccountProfile>): Promise<AccountProfile> {
    const before = await getAccountProfile()
    const next = { ...before, ...patch }
    await setProtected("account", next)
    await endUsageOptOut(before, next)
    return next
}

// Remembers which account the device was on, so removals made while unlinked reach that account on
// a re-link and never another one.
export function clearAccountProfile(): Promise<AccountProfile> {
    return changeAccount(async () => {
        const before = await getAccountProfile()
        if (before.userId) await browser.storage.local.set({ [LAST_ACCOUNT_KEY]: before.userId })
        await removeProtected("account")
        await endUsageOptOut(before, defaultProfile)
        return { ...defaultProfile }
    })
}

// A different account must not inherit this device's parked removals, refused rows or cleared values.
// Answers whether the device was on this same account before.
export async function forgetPendingForOtherAccount(userId: string): Promise<boolean> {
    const stored = await browser.storage.local.get(LAST_ACCOUNT_KEY)
    const last = (stored[LAST_ACCOUNT_KEY] as string | undefined) ?? (await getAccountProfile()).userId
    if (last !== undefined && last !== userId) {
        await withTombstoneLock(() =>
            browser.storage.local.remove([
                TOMBSTONES_KEY,
                TOMBSTONE_MOVES_KEY,
                REMOVALS_KEY,
                MOVED_TITLES_KEY,
                REMOVED_PLACES_KEY,
                HEARD_REMOVALS_KEY,
                REFUSED_ROWS_KEY
            ])
        )
        await forgetClearTimes()
    }
    await browser.storage.local.remove(LAST_ACCOUNT_KEY)
    return last === userId
}

// Local removals must reach the server as tombstones, but library:remove deletes the row
// outright, so the id is parked here until the next successful push.
// The tombstone map is a read-modify-write on one storage key, and both recordTombstone
// (fired unawaited from library:remove) and clearTombstones (end of a sync push) touch it.
// Without serialization a removal made DURING an in-flight sync is clobbered when clear writes
// back its stale snapshot, so that deletion never reaches the server and the title resurrects
// on the next pull. This lock chains every mutation so their get+set pairs cannot interleave.
let tombstoneLock: Promise<unknown> = Promise.resolve()
function withTombstoneLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = tombstoneLock.then(fn, fn)
    tombstoneLock = next.then(
        () => {},
        () => {}
    )
    return next
}

// `replacedBy` names the row that took over when a title moved address: its old row must not be
// deleted from the account until the server has taken the new one.
export async function recordTombstone(mangaId: string, replacedBy?: string, at = Date.now()): Promise<void> {
    await recordTombstones([mangaId], replacedBy, at)
}

// A title has another id since its site was added here. Where the reader removed it and opened it again, and the account
// has not heard of that, the account hears of the removal under both ids: as a move it would give the title all it had
// before, and another device can have moved its copy to the new id already.
export async function recordNewId(mangaId: string, id: string): Promise<void> {
    const isRemovalKept = await withTombstoneLock(async () => {
        const [list, removals] = [await getTombstones(), await getRemovals()]
        const [at, removal] = [list[mangaId], removals[mangaId]]
        if (at === undefined || !removal) return false
        if (list[id] === undefined || list[id] < at) {
            const [parked, reasons] = [
                { ...list, [id]: at },
                { ...removals, [id]: removal }
            ]
            await browser.storage.local.set({ [TOMBSTONES_KEY]: parked, [REMOVALS_KEY]: reasons })
        }
        return true
    })
    if (!isRemovalKept) await recordTombstone(mangaId, id)
}

type TakeBack = (mangaIds: readonly string[]) => Promise<void>

// Why the reader has a title no longer: they removed it, or all of them. One that moved has the id it has now instead.
export type RemovalReason = "reader" | "clear"

// What is parked beside such a removal, read before the title goes: how far it was read here, and when the reader had
// last joined another title into it as far as this device knew.
export type ParkedRemoval = Pick<SyncItem, "lastReadChapterNumber" | "lastReadAt" | "progressResetAt"> & {
    why: RemovalReason
    seenJoined: number
    // The last thing done with the title that this device had heard of, and the clock its row had on the account: the
    // removal came after both, whatever the clocks of the devices say.
    after?: number
    clock?: number
    // What the account showed of a title that an undone import had added: with anything else of the reader's it stays.
    untouched?: Record<string, unknown>
}

async function removalsOf(mangaIds: readonly string[], why: RemovalReason): Promise<Map<string, ParkedRemoval>> {
    const [rows, shown] = [await db.manga.bulkGet([...mangaIds]), await db.syncShadow.bulkGet([...mangaIds])]
    return new Map(
        mangaIds.map((mangaId, i) => {
            const { actedAt, lastReadChapterNumber, lastReadAt, progressResetAt } = rows[i] ?? {}
            const seenJoined = Math.max(actedAt?.joined ?? 0, shown[i]?.at?.joined ?? 0)
            const read =
                lastReadChapterNumber === undefined ? {} : { lastReadChapterNumber, lastReadAt, progressResetAt }
            const known = shown[i] && { after: lastShownAct(shown[i], why), clock: clockOnAccount(shown[i]) }
            return [mangaId, JSON.parse(JSON.stringify({ why, seenJoined, ...known, ...read })) as ParkedRemoval]
        })
    )
}

// The titles that an undone import had added and nobody touched here since, with when the account last had them changed.
export async function recordUndone(
    titles: ReadonlyMap<string, { at: number; untouched: Record<string, unknown> }>
): Promise<void> {
    if (titles.size === 0 || !(await hasAccount())) return
    const reasons = await removalsOf([...titles.keys()], "reader")
    await withTombstoneLock(async () => {
        const [list, moves, removals] = [await getTombstones(), await getTombstoneMoves(), await getRemovals()]
        for (const [mangaId, { at, untouched }] of titles) {
            list[mangaId] = at
            delete moves[mangaId]
            removals[mangaId] = { ...reasons.get(mangaId)!, untouched }
        }
        const removed = [...titles.keys()].map(mangaId => [mangaId, ""] as const)
        await browser.storage.local.set({
            [TOMBSTONES_KEY]: list,
            [TOMBSTONE_MOVES_KEY]: moves,
            [REMOVALS_KEY]: removals,
            [MOVED_TITLES_KEY]: movedTitlesWith(await getMovedTitles(), removed)
        })
    })
}

// Whether this device is on an account, or was and can come back to it.
async function hasAccount(): Promise<boolean> {
    if ((await getAccountProfile()).token) return true
    return Boolean((await browser.storage.local.get(LAST_ACCOUNT_KEY))[LAST_ACCOUNT_KEY])
}

// Answers a function that takes back the removals parked here for the given ids, as long as no later removal
// replaced them, and puts back what was parked for them before.
export async function recordTombstones(
    mangaIds: readonly string[],
    replacedBy?: string,
    at = Date.now(),
    why?: RemovalReason
): Promise<TakeBack> {
    const nothing: TakeBack = async () => {}
    if (mangaIds.length === 0 || !(await hasAccount())) return nothing
    type Parked = { at: number | undefined; move: string | undefined; moved: string | undefined }
    const before = new Map<string, Parked & { removal: ParkedRemoval | undefined }>()
    const reasons = why ? await removalsOf(mangaIds, why) : undefined
    await withTombstoneLock(async () => {
        const list = await getTombstones()
        const removals = await getRemovals()
        const moves = await getTombstoneMoves()
        const moved = await getMovedTitles()
        for (const mangaId of mangaIds) {
            if (!before.has(mangaId)) {
                const removal = removals[mangaId]
                before.set(mangaId, { at: list[mangaId], move: moves[mangaId], moved: moved[mangaId], removal })
            }
            const reason = reasons?.get(mangaId)
            if (reason) removals[mangaId] = reason
            else delete removals[mangaId]
            list[mangaId] = at
            if (replacedBy) moves[mangaId] = replacedBy
            else delete moves[mangaId]
        }
        await browser.storage.local.set({
            [TOMBSTONES_KEY]: list,
            [TOMBSTONE_MOVES_KEY]: moves,
            [REMOVALS_KEY]: removals,
            [MOVED_TITLES_KEY]: movedTitlesWith(
                moved,
                mangaIds.map(mangaId => [mangaId, replacedBy ?? ""])
            )
        })
    })
    return ids =>
        withTombstoneLock(async () => {
            const list = await getTombstones()
            const moves = await getTombstoneMoves()
            const removals = await getRemovals()
            const movedBefore: [string, string | undefined][] = []
            for (const mangaId of ids) {
                const previous = before.get(mangaId)
                if (!previous || list[mangaId] !== at) continue
                if (previous.at === undefined) delete list[mangaId]
                else list[mangaId] = previous.at
                if (previous.move === undefined) delete moves[mangaId]
                else moves[mangaId] = previous.move
                if (previous.removal === undefined) delete removals[mangaId]
                else removals[mangaId] = previous.removal
                movedBefore.push([mangaId, previous.moved])
            }
            if (movedBefore.length === 0) return
            await browser.storage.local.set({
                [TOMBSTONES_KEY]: list,
                [TOMBSTONE_MOVES_KEY]: moves,
                [REMOVALS_KEY]: removals,
                [MOVED_TITLES_KEY]: movedTitlesWith(await getMovedTitles(), movedBefore)
            })
        })
}

// A title leaving the library here must leave the account too. Its removal is parked before the local delete,
// and both run under the account lock, so a sync never applies a pulled row or settles the parked removals
// between them. A removal that cannot be parked stops the delete, and a delete that fails takes its removals
// back, so `remove` must be the delete alone, one transaction: a throw from it means nothing went. Work after
// the delete belongs to the caller, after this returns. `remove` answers the ids it removed: a parked id it left
// alone is taken back, and one it removed that was not parked is parked after it. Like a sync write, neither
// callback may wait on the network. `why` is the reader's reason, when it was theirs to remove the title.
export function removeEverywhere<T>(
    ids: () => Promise<readonly string[]>,
    replacedBy: string | undefined,
    remove: () => Promise<{ removed: readonly string[]; value: T }>,
    why?: RemovalReason
): Promise<{ removed: readonly string[]; value: T }> {
    return withAccountLock(async () => {
        const parked = await ids()
        const takeBack = await recordTombstones(parked, replacedBy, Date.now(), why)
        let outcome: { removed: readonly string[]; value: T }
        try {
            outcome = await remove()
        } catch (error) {
            await takeBack(parked).catch(() => undefined)
            throw error
        }
        const removed = new Set(outcome.removed)
        await takeBack(parked.filter(id => !removed.has(id)))
        await recordTombstones(
            outcome.removed.filter(id => !parked.includes(id)),
            replacedBy,
            Date.now(),
            why
        )
        return outcome
    })
}

export async function getTombstoneMoves(): Promise<Record<string, string>> {
    const stored = await browser.storage.local.get(TOMBSTONE_MOVES_KEY)
    const raw = stored[TOMBSTONE_MOVES_KEY]
    return raw && typeof raw === "object" ? (raw as Record<string, string>) : {}
}

// The parked removals that say why, by title.
export async function getRemovals(): Promise<Record<string, ParkedRemoval>> {
    const raw = (await browser.storage.local.get(REMOVALS_KEY))[REMOVALS_KEY]
    return raw && typeof raw === "object" ? (raw as Record<string, ParkedRemoval>) : {}
}

// Where each title went that moved to another id here, kept after its removal was sent: a restore point from before
// the move still names the old id. A title the reader removed is kept as "" until it is back: the account does not say
// whether a detected title was removed or moved under its site, and only a removed one starts over when it is read again.
export async function getMovedTitles(): Promise<Record<string, string>> {
    const raw = (await browser.storage.local.get(MOVED_TITLES_KEY))[MOVED_TITLES_KEY]
    return raw && typeof raw === "object" ? (raw as Record<string, string>) : {}
}

// The removals on the account that this device has heard of, by title, with the clock each row has there. A title that is
// here again was placed after its own, whatever the clocks of the devices say. One that a pull or a restore put here is
// taken off the list: its own time has to tell.
async function getHeardRemovals(): Promise<Record<string, number>> {
    const raw = (await browser.storage.local.get(HEARD_REMOVALS_KEY))[HEARD_REMOVALS_KEY]
    return raw && typeof raw === "object" ? (raw as Record<string, number>) : {}
}

export async function isBackAfter(mangaId: string, clock: number): Promise<boolean> {
    return (await getHeardRemovals())[mangaId]! >= clock
}

export async function noteHeardRemovals(removals: ReadonlyMap<string, number>, forget: readonly string[] = []) {
    if (removals.size + forget.length === 0) return
    await withTombstoneLock(async () => {
        const heard = await getHeardRemovals()
        if (removals.size === 0 && !forget.some(id => id in heard)) return
        const old = new Set([...removals.keys(), ...forget])
        const others = Object.entries(heard).filter(([id]) => !old.has(id))
        await browser.storage.local.set({
            [HEARD_REMOVALS_KEY]: Object.fromEntries([...others, ...removals].slice(-MOVED_TITLES_MAX))
        })
    })
}
// Titles the account shows under another id now. Noted before they move here, so one stopped in between is known.
export async function noteMovedTitles(moves: readonly (readonly [mangaId: string, to: string])[]): Promise<void> {
    if (moves.length === 0) return
    await withTombstoneLock(async () => {
        await browser.storage.local.set({ [MOVED_TITLES_KEY]: movedTitlesWith(await getMovedTitles(), moves) })
    })
}

// The ids that titles have now, by the ones they had. A page or a reader keeps the one a title had when it was opened.
// `sameSeries` leaves out the copies that went into another title: only one that can have got a new id counts.
export async function movedIds(
    mangaIds: readonly string[],
    { sameSeries = false }: { sameSeries?: boolean } = {}
): Promise<Map<string, string>> {
    const now = new Map<string, string>()
    if (mangaIds.length === 0) return now
    const here = await db.manga.bulkGet([...mangaIds])
    const gone = mangaIds.filter((_, i) => !here[i])
    if (gone.length === 0) return now
    const moved = await getMovedTitles()
    for (const id of gone) {
        const title = (await db.manga.bulkGet([...movesOf(id, moved)])).find(row => row !== undefined)
        if (title && (!sameSeries || (await isOfSeries(id, title)))) now.set(id, title.id)
    }
    return now
}

// Whether a title can get a new id by itself: a detected one when its site is added, one that 0.35.3 named after a
// folder when its site is added again, and a season when another device has it under such a name.
export function canGetNewId(id: string, title?: Pick<LibraryManga, "title" | "mangaUrl">): boolean {
    return isDetectedSourceId(id) || (!!title && (isNamedByFolder({ ...title, id }) || canHaveOlderName(title)))
}

// The id such a title has on a device that only detected its site.
export const whereDetected = (id: string): string => (isDetectedSourceId(id) ? id : `${DETECTED_SOURCE_PREFIX}${id}`)

async function isOfSeries(oldId: string, title: LibraryManga): Promise<boolean> {
    if (!canGetNewId(oldId, title)) return false
    const id = whereDetected(oldId)
    if (detectedIdsOf(title).includes(id)) return true
    const chapters = await db.chapters.where("mangaId").equals(title.id).toArray()
    return olderIdsOf(
        title.mangaUrl,
        chapters.map(({ url }) => url)
    ).includes(id)
}

type Placed = Pick<SyncItem, "sourceMangaId" | "mangaUrl">

// The source a title's site has, or would have, on a device that only detected it.
export function detectedSiteOf({ mangaUrl }: Placed): string | undefined {
    return mangaUrl && URL.canParse(mangaUrl) ? detectedSourceIdFor(new URL(mangaUrl).hostname) : undefined
}

// The ids a title of an added site had, or would have, on a device that only detected its site.
export function detectedIdsOf(title: Placed, chapters?: readonly (string | null | undefined)[]): string[] {
    const site = detectedSiteOf(title)
    return site ? detectedNamesOf(title, chapters).map(name => `${site}:manga:${name}`) : []
}

// A title removed without a move counts as moved no longer. When the list is full the removed ones go first.
function movedTitlesWith(
    titles: Record<string, string>,
    moves: readonly (readonly [mangaId: string, to: string | undefined])[]
): Record<string, string> {
    const moved = new Map(Object.entries(titles))
    for (const [mangaId, to] of moves) {
        moved.delete(mangaId)
        if (to !== undefined) moved.set(mangaId, to)
    }
    const kept = [...moved].sort(([, a], [, b]) => Number(a !== "") - Number(b !== ""))
    return Object.fromEntries(kept.slice(-MOVED_TITLES_MAX))
}

export async function forgetMovedTitles(mangaIds: readonly string[]): Promise<void> {
    if (mangaIds.length === 0) return
    await withTombstoneLock(async () => {
        const moved = await getMovedTitles()
        if (!mangaIds.some(mangaId => moved[mangaId] !== undefined)) return
        await browser.storage.local.set({
            [MOVED_TITLES_KEY]: movedTitlesWith(
                moved,
                mangaIds.map(mangaId => [mangaId, undefined])
            )
        })
    })
}

// Builds before the merge rules kept a list of rows the server refused. A refused row now stays different
// from its shadow, so it is sent again without one, and the old list is dropped.
export async function forgetLegacyRefusedRows(): Promise<void> {
    await browser.storage.local.remove(REFUSED_ROWS_KEY)
}

export async function getTombstones(): Promise<Record<string, number>> {
    const stored = await browser.storage.local.get(TOMBSTONES_KEY)
    const raw = stored[TOMBSTONES_KEY]
    return raw && typeof raw === "object" ? (raw as Record<string, number>) : {}
}

// This device's clock runs `ahead` of the account's (0 when it is right): the times of its titles and parked removals
// that have not come yet go back.
export async function setClockBack(ahead: number): Promise<void> {
    await withTombstoneLock(async () => {
        const list = await getTombstones()
        const back = await setTimesBack(ahead, list, (await getAccountProfile()).lastSyncAt)
        if (!same(back, list)) await browser.storage.local.set({ [TOMBSTONES_KEY]: back })
    })
}

// Titles put back here before their removal went out: the account may still hold them, so nothing is removed.
export async function forgetTombstones(mangaIds: readonly string[]): Promise<void> {
    const list = await getTombstones()
    await clearTombstones(
        Object.fromEntries(mangaIds.flatMap(id => (list[id] === undefined ? [] : [[id, list[id]] as const])))
    )
}

// Clear only the tombstones that were actually pushed, and only if their timestamp is still
// the one we pushed - a re-removal that landed during the sync (a newer timestamp, or a
// brand-new id) is left parked for the next sync rather than dropped.
export async function clearTombstones(pushed: Record<string, number>): Promise<void> {
    await withTombstoneLock(async () => {
        const list = await getTombstones()
        const moves = await getTombstoneMoves()
        const removals = await getRemovals()
        let changed = false
        for (const [id, at] of Object.entries(pushed)) {
            if (list[id] === at) {
                delete list[id]
                delete moves[id]
                delete removals[id]
                changed = true
            }
        }
        if (!changed) return
        await browser.storage.local.set({
            [TOMBSTONES_KEY]: list,
            [TOMBSTONE_MOVES_KEY]: moves,
            [REMOVALS_KEY]: removals
        })
    })
}

export const CLOCKS = [
    "clientUpdatedAt",
    "readingStatusUpdatedAt",
    "progressResetAt",
    "latestResetAt",
    "lastReadAt"
] as const
export type AccountClocks = { [clock in (typeof CLOCKS)[number]]?: number }

// The times a title goes with: `placed` is when it was last put under its id.
export type SentTimes = ActTimes & { placed?: number }

// Why and when a title was removed. `to`: the id it has now, `seen`: the row clock the account had last shown the device
// that moved it, `seenJoined`: when another title had last been joined into it as far as the device knew.
export type Removed = {
    at: number
    why: RemovalReason | "moved"
    to?: string
    seen?: number
    seenJoined?: number
}

export type SyncItem = {
    clientId: string
    title: string
    normalizedTitle: string
    anilistId?: number | null
    sourceId?: string | null
    sourceMangaId?: string | null
    mangaUrl?: string | null
    coverUrl?: string | null
    genres?: string[] | null
    status?: string | null
    readingStatus?: string | null
    // When readingStatus was last explicitly set. Must cross devices: the AniList sync uses it as
    // the last-writer tiebreak (readingStatusUpdatedAt ?? lastReadAt ?? 0) and deliberately refuses
    // to fall back to updatedAt, so without it a status synced to another device reads as ts 0 and
    // AniList silently clobbers it.
    readingStatusUpdatedAt?: number | null
    // When progress or the latest chapter was last lowered on purpose. Without one they only rise.
    progressResetAt?: number | null
    latestResetAt?: number | null
    rating?: number | null
    lastReadChapterNumber?: number | null
    // The read chapter's address. It belongs to lastReadChapterNumber and only travels with it.
    lastReadChapterUrl?: string | null
    latestChapterNumber?: number | null
    lastReadAt?: number | null
    // User-owned library metadata + per-title reader overrides. Synced so a library carries
    // its notes, tags, flags and reader tweaks across devices, not just read progress.
    notes?: string | null
    categories?: string[] | null
    onHold?: boolean | null
    manualTracking?: boolean | null
    nsfw?: boolean | null
    pageWidthPct?: number | null
    readingDirection?: string | null
    pageFit?: string | null
    noGapContinuous?: boolean | null
    continuousScroll?: boolean | null
    readerTheme?: string | null
    deleted?: boolean
    // A partial row: absent keys keep the server's value, and null clears.
    patch?: boolean
    clientUpdatedAt: number
    // Only with an account that keeps them (see DATED_RULES), which gives one for each value it knows it of.
    at?: SentTimes
    removed?: Removed
    // Never sent. The times the account holds for the title that have not come yet: a value with one of them as its
    // clock counts there next only with a later one.
    accountClocks?: AccountClocks | undefined
    // Read-only, from a pull: what the server shows after its own title and cover fixes.
    displayTitle?: string | null
    displayCoverUrl?: string | null
    // Read-only extras carried by a V2 pull / rejected-push server copy. Server-authoritative:
    // the client never sends these (a client-sent workId is stripped server-side). workId is the
    // canonical Work bridge (C4), null until the server resolves it; mediaType comes from the Work.
    workId?: string | null
    mediaType?: string | null
}

const isHttpUrl = (v: string | undefined): v is string => typeof v === "string" && /^https?:\/\//.test(v)

const stringsOnly = (v: unknown): string[] | null =>
    Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : null

export function toSyncItem(m: LibraryManga): SyncItem {
    const mangaUrl = m.mangaUrl ?? m.sourceUrl
    return {
        clientId: m.id,
        title: m.title,
        normalizedTitle: m.normalizedTitle,
        anilistId: m.anilistId ?? null,
        sourceId: m.sourceId,
        sourceMangaId: m.sourceMangaId ?? null,
        mangaUrl: isHttpUrl(mangaUrl) ? mangaUrl : null,
        coverUrl: isPublicCoverUrl(m.coverUrl) ? m.coverUrl : null,
        genres: stringsOnly(m.genres),
        status: m.status,
        readingStatus: m.readingStatus ?? null,
        readingStatusUpdatedAt: m.readingStatusUpdatedAt ?? null,
        progressResetAt: m.progressResetAt ?? null,
        latestResetAt: m.latestResetAt ?? null,
        rating: m.rating ?? null,
        lastReadChapterNumber: m.lastReadChapterNumber ?? null,
        lastReadChapterUrl:
            m.lastReadChapterNumber !== undefined && isChapterLink(m.lastReadChapterUrl) ? m.lastReadChapterUrl : null,
        latestChapterNumber: m.latestChapterNumber ?? null,
        lastReadAt: m.lastReadAt ?? null,
        notes: m.notes ?? null,
        categories: stringsOnly(m.categories),
        onHold: m.onHold ?? null,
        manualTracking: m.manualTracking ?? null,
        nsfw: m.nsfw ?? null,
        pageWidthPct: m.pageWidthPct ?? null,
        readingDirection: m.readingDirection ?? null,
        pageFit: m.pageFit ?? null,
        noGapContinuous: m.noGapContinuous ?? null,
        continuousScroll: m.continuousScroll ?? null,
        readerTheme: m.readerTheme ?? null,
        clientUpdatedAt: m.updatedAt
    }
}

// Says which sync rules this build follows. The server applies per-field rules only to clients that send it. The second
// asks for the rules where every value has its own time and a removal says why; an account that has them says so in every
// answer, also to the first, and one that does not takes the two for the same. Contract: ECO_SYNC_RULES_2.
export const SYNC_RULES = "ext/1"
export const DATED_RULES = "ext/2"
export type AskedRules = typeof SYNC_RULES | typeof DATED_RULES

export class AccountAuthError extends Error {
    readonly code = "ACCOUNT_AUTH"
}
export class AccountSuspendedError extends Error {
    readonly code = "ACCOUNT_SUSPENDED"
}
// fetch rejects with a TypeError when the site cannot be reached at all.
export class AccountNetworkError extends Error {
    readonly code = "NETWORK"
}

async function request<T>(token: string, path: string, init: RequestInit = {}): Promise<T> {
    const res = await fetch(`${SITE_BASE}${path}`, {
        ...init,
        credentials: "omit",
        headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
            "X-SH-Sync": SYNC_RULES,
            ...(init.headers ?? {})
        }
    }).catch((cause: unknown) => {
        if (cause instanceof TypeError) {
            throw new AccountNetworkError("Could not reach weeb.ltd. Check your connection and try again.", { cause })
        }
        throw cause
    })
    if (res.status === 401) throw new AccountAuthError("This link token is no longer valid.")
    if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string; code?: string }
        if (res.status === 403 && body.code === "account_suspended") {
            throw new AccountSuspendedError("Your weeb.ltd account is suspended, so sync is paused.")
        }
        throw new Error(body.error ?? `weeb.ltd request failed: ${res.status}`)
    }
    return res.json() as Promise<T>
}

export type AccountStatus = {
    userId: string
    name: string | null
    image: string | null
    itemCount: number
    analyticsOptOut?: boolean
}

export function apiAccountStatus(token: string): Promise<AccountStatus> {
    return request<AccountStatus>(token, "/api/sync/status")
}

export type HandoffRedeem = { deviceToken: string; userId: string; handle: string }

// H34 link handoff: redeem a one-time code (bound to the install-generated nonce) for a device
// token, called by the background with NO existing auth - the whole point is to obtain the token.
// The server validates the code (single-use, 120s TTL, bound to userId+nonce) and returns one
// generic 400 for every failure, so this throws on any non-2xx and the caller falls back to paste.
export async function apiRedeemHandoff(code: string, nonce: string, browserName?: string): Promise<HandoffRedeem> {
    const res = await fetch(`${SITE_BASE}/api/ext/redeem`, {
        method: "POST",
        credentials: "omit",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, nonce, ...(browserName ? { browser: browserName } : {}) })
    })
    if (!res.ok) throw new Error(`handoff redeem failed: ${res.status}`)
    return res.json() as Promise<HandoffRedeem>
}

// The member's Scales wallet (weeb.ltd reward coins). Device-token auth, same as sync.
// Only `balance` is shown in the extension today; the rest of the contract is kept for future use.
export type Wallet = { ok: boolean; balance: number; lifetimeEarned: number; level: number }

export function apiWallet(token: string): Promise<Wallet> {
    return request<Wallet>(token, "/api/me/wallet")
}

// Sync V2 (/api/sync/v2) per-record push result. `accepted` is the clientIds the server stored;
// `rejected` lost the last-writer compare and carry the newer server copy to adopt; `invalid`
// failed validation and never reached the merge. `?preview=1` computes the merge and writes
// nothing (dry-run) - same shape with `preview: true`.
export type PushResult = {
    accepted: string[]
    // `target`: the title it was to move to, which is refused because that one has moved to this one.
    rejected: Array<{ clientId: string; reason?: "stale" | "deleted" | "held"; server: SyncItem; target?: SyncItem }>
    // Rows taken, but with fields the server held back. Those follow `server`.
    adjusted?: Array<{ clientId: string; fields: string[]; server: SyncItem }>
    invalid: Array<{ clientId: string | null; issues: string[] }>
    serverTime: number
    preview?: boolean
    rules?: number
}

export function apiPush(
    token: string,
    items: SyncItem[],
    preview = false,
    signal?: AbortSignal,
    rules: AskedRules = SYNC_RULES
): Promise<PushResult> {
    const q = preview ? "?preview=1" : ""
    return request<PushResult>(token, `/api/sync/v2${q}`, {
        method: "POST",
        body: JSON.stringify({ items }),
        headers: { "X-SH-Sync": rules },
        ...(signal ? { signal } : {})
    })
}

// One keyset page of a V2 pull. Loop on `hasMore`, passing `nextCursor` back in, until it is false;
// persist the final cursor so the next sync resumes strictly after the last row seen.
export type PullPage = {
    items: SyncItem[]
    nextCursor: string | null
    hasMore: boolean
    serverTime: number
    rules?: number
}

export function apiPull(
    token: string,
    cursor?: string,
    signal?: AbortSignal,
    rules: AskedRules = SYNC_RULES
): Promise<PullPage> {
    const q = cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""
    return request<PullPage>(token, `/api/sync/v2${q}`, {
        headers: { "X-SH-Sync": rules },
        ...(signal ? { signal } : {})
    })
}

// Ties this device's anonymous community id (amr-api) to the account so the site can own the
// community history. Only sent when community features are enabled here.
export function apiLinkCommunity(
    token: string,
    communityUserId: string,
    signal?: AbortSignal
): Promise<{ ok: boolean }> {
    return request(token, "/api/sync/link", {
        method: "POST",
        body: JSON.stringify({ communityUserId }),
        ...(signal ? { signal } : {})
    })
}
