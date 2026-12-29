import { type LibraryManga, CLOCK_SKEW_MS, trackKeys, trackTitles, db } from "../db/database"
import { DETECTED_SOURCE_PREFIX } from "../config"
import { hasNoSite } from "../work-identity"
import type { KnownAccount } from "../../features/account-sync/sync-merge"
import { actedAt, actsIn, isEmptyAct, latestPlaced, standingPutBack, takenOffAfter, VALUE_ACTS } from "./act-times"
import { CHAPTER_TABLES } from "./chapters"
import { formerIdsFromAccount, placeAt, type AccountPlaces } from "./former-ids"
import { removedPlaces } from "./removed-places"
import { isAsImported, readerValues } from "./title-fields"
import { impliedSourceLink, settleSite } from "./title-site"
import { keepIdsWithTheirNumbers, keepListEnd } from "./titles"
import type { SourceLinkRecord } from "@amr/contracts"

// What the account last showed for one row. Sync treats a field that differs from it as a local edit.
// `accountSourceId` is the source the account's copy names, kept apart from the address fields, which hold this
// device's own address when the two differ. A chapter count belongs to its source, so it travels only between
// devices on the same one. `sent` and `outdated` say how far it can be trusted (see KnownAccount).
// `gone` marks one whose title a restore took out of the library: the account most likely still holds it, but a title
// added here under that id since is not that copy edited.
// `earlierNotes` are the last few notes the account showed before this one, newest last.
// `replacedStatus` is the reading status the account held, set at `at`, until this device sent another one at `until`.
export type SyncShadow = KnownAccount &
    AccountPlaces & {
        clientId: string
        accountSourceId?: string
        gone?: true
        earlierNotes?: string[]
        replacedStatus?: ReplacedStatus | undefined
    }

export type ReplacedStatus = { status: string | null; at: number; until: number }

const EARLIER_NOTES = 5

// The new shadow with what the one before it still tells. A status that came from another device since makes the one
// replaced here an old story.
export function withEarlier(shadow: SyncShadow, was: SyncShadow | undefined): SyncShadow {
    const replaced = was?.notes && was.notes !== shadow.notes ? [was.notes] : []
    const earlierNotes = [...(was?.earlierNotes ?? []), ...replaced].slice(-EARLIER_NOTES)
    const { replacedStatus } = (shadow.readingStatus ?? null) === (was?.readingStatus ?? null) ? (was ?? {}) : shadow
    return {
        ...shadow,
        ...(latestPlaced(was) > latestPlaced(shadow) ? { placed: latestPlaced(was) } : {}),
        ...(earlierNotes.length > 0 ? { earlierNotes } : {}),
        ...(replacedStatus ? { replacedStatus } : {})
    }
}

// The status that another device can still have sent on, to AniList, after the reader set another one here: it had heard
// of that one, and not of the change here.
export async function replacedStatusOf(manga: LibraryManga): Promise<ReplacedStatus | undefined> {
    const shadow = (await db.syncShadow.get(manga.id)) ?? (await db.syncShadow.get(DETECTED_SOURCE_PREFIX + manga.id))
    if (!shadow || shadow.gone) return undefined
    const { readingStatus: status = null, readingStatusUpdatedAt: at } = shadow
    if (status === (manga.readingStatus ?? null)) return shadow.replacedStatus
    return at ? { status, at, until: Date.now() } : undefined
}

// The note that a title under a new id is told apart from, `was` being what the account last showed under the old one.
// A device that moved the title before it had pulled its last note sends the one from before that, or none (null), which
// is no edit. One cleared there comes as "".
export function noteBeforeMove(
    was: SyncShadow | undefined,
    theirs: string | null | undefined
): string | null | undefined {
    if (theirs === null || theirs === undefined) return null
    return was?.earlierNotes?.includes(theirs) ? theirs : was?.notes
}

export function liveShadow(held: SyncShadow | undefined): SyncShadow | undefined {
    if (!held || held.outdated || held.gone) return undefined
    const { sent: _sent, ...shadow } = held
    return shadow
}

export async function saveSyncShadow(shadow: SyncShadow): Promise<void> {
    await db.syncShadow.put(shadow)
}

export async function forgetSyncShadow(clientId: string): Promise<void> {
    await db.syncShadow.delete(clientId)
}

export async function forgetSyncShadows(clientIds: readonly string[]): Promise<void> {
    await db.syncShadow.bulkDelete([...clientIds])
}

export async function clearSyncShadows(): Promise<void> {
    await db.syncShadow.clear()
}

export async function saveSyncShadows(shadows: readonly SyncShadow[]): Promise<void> {
    await db.syncShadow.bulkPut([...shadows])
}

// The library or the account link changed under the shadows. One whose title is gone stays marked until a full pull has
// shown what the account holds (forgetGoneShadows), and goes when the title was added here again meanwhile.
export async function outdateSyncShadows(since: NonNullable<KnownAccount["outdated"]>): Promise<void> {
    await markShadows(since, true)
}

type StillTold = Pick<KnownAccount, "intact" | "relinked" | "restoredNote">

// The same after a restore or import wrote the library: a title it put back is the copy the account showed. `told`
// answers what the shadow of a title still tells.
export async function outdateRewrittenShadows(told: (mangaId: string) => StillTold): Promise<void> {
    await markShadows("rewritten", false, told)
}

async function markShadows(
    since: NonNullable<KnownAccount["outdated"]>,
    addedSince: boolean,
    told?: (mangaId: string) => StillTold
): Promise<void> {
    await db.transaction("rw", db.manga, db.syncShadow, async () => {
        const here = new Set(await db.manga.toCollection().primaryKeys())
        if (addedSince) await db.syncShadow.filter(shadow => Boolean(shadow.gone) && here.has(shadow.clientId)).delete()
        await db.syncShadow.toCollection().modify(shadow => {
            if (since === "rewritten") {
                for (const field of ["sent", "intact", "relinked", "restoredNote"] as const) delete shadow[field]
                Object.assign(shadow, told?.(shadow.clientId))
            }
            if (shadow.outdated !== "rewritten") shadow.outdated = since
            if (here.has(shadow.clientId)) delete shadow.gone
            else shadow.gone = true
        })
    })
}

export async function forgetGoneShadows(): Promise<void> {
    await db.syncShadow.filter(shadow => Boolean(shadow.gone)).delete()
}

// The account no longer keeps the times of the values it showed.
export async function forgetShownTimes(): Promise<void> {
    await db.syncShadow
        .filter(shadow => shadow.at !== undefined)
        .modify(shadow => {
            delete shadow.at
            delete shadow.placed
        })
}

// When the reader cleared values here. That was said to the account before: the next one still has its own there.
export async function forgetClearTimes(): Promise<void> {
    const cleared = (row: LibraryManga) =>
        VALUE_ACTS.filter(key => row.actedAt?.[key] !== undefined && isEmptyAct(key, row))
    const ids = await db.manga.filter(row => cleared(row).length > 0).primaryKeys()
    if (ids.length === 0) return
    await trackTitles(ids, () =>
        db.manga
            .where("id")
            .anyOf(ids)
            .modify(row => {
                for (const key of cleared(row)) delete row.actedAt![key]
            })
    )
}

export async function readSyncShadows(): Promise<SyncShadow[]> {
    return db.syncShadow.toArray()
}

// Account sync's own stamps on a row (a fresh start's reset stamps), written as given with no merge. Untyped
// table, so `undefined` clears a field. Lint keeps it to account sync and the core.
export async function patchSyncedManga(mangaId: string, patch: Record<string, unknown>): Promise<void> {
    await trackTitles([mangaId], () => db.table("manga").update(mangaId, patch))
}

// The times of a title that sync compares with those of other devices.
const COMPARED_TIMES = [
    "updatedAt",
    "addedAt",
    "placedAt",
    "restoredAt",
    "lastReadAt",
    "readingStatusUpdatedAt",
    "progressResetAt",
    "latestResetAt",
    "sourceRestoredAt"
] as const

// Sets the times back that have not come yet. This device's clock runs `ahead`, and they go back by that much. At 0 the
// clock is right by now, which does not say how wrong it was: the latest time of a title goes back to the present then,
// and its others by as much. Either way they keep their order and stay later than the title's times that have come,
// which were all there before. `removed` holds the parked removals by title; answers them set back as well. One of a
// title that is gone was made after the last sync, at `since`, or that would have sent it.
export async function setTimesBack(
    ahead: number,
    removed: Readonly<Record<string, number>>,
    since: number
): Promise<Record<string, number>> {
    const present = Date.now() - ahead
    const limit = ahead > 0 ? present : present + CLOCK_SKEW_MS
    const isLate = (at: number | undefined): at is number => at !== undefined && at > limit
    const setBack = (times: readonly (number | undefined)[]): Map<number, number> => {
        const inOrder = [...new Set(times)].filter(at => at !== undefined).sort((a, b) => a - b)
        const by = ahead || inOrder.at(-1)! - present
        const moved = new Map<number, number>()
        let last = 0
        for (const at of inOrder) {
            last = isLate(at) ? Math.max(at - by, last + 1) : at
            moved.set(at, last)
        }
        return moved
    }
    const back = { ...removed }
    const held: Record<string, number> = {}
    const late = (row: LibraryManga) =>
        isLate(removed[row.id]) ||
        [
            ...COMPARED_TIMES.map(time => row[time]),
            ...Object.values(row.actedAt ?? {}),
            ...Object.values(row.takenOff ?? {})
        ].some(isLate)
    const ids = await db.manga.filter(late).primaryKeys()
    if (ids.length > 0) {
        await trackTitles(ids, () =>
            db.manga.filter(late).modify(row => {
                const { id, imported } = row
                const untouched = isAsImported(row)
                const acts: Record<string, number> = row.actedAt ?? {}
                const off = row.takenOff ?? {}
                const own = [...COMPARED_TIMES.map(time => row[time]), ...Object.values(acts), ...Object.values(off)]
                const times = setBack([removed[id], imported?.at, ...own])
                for (const at of [acts, off]) for (const key of Object.keys(at)) at[key] = times.get(at[key]!)!
                for (const time of COMPARED_TIMES) if (row[time] !== undefined) row[time] = times.get(row[time])!
                // The title is here, so it was placed after that removal, also where only the removal was late.
                const placed = Math.max(row.addedAt, row.placedAt ?? 0)
                if (isLate(removed[id])) held[id] = Math.min(times.get(removed[id])!, placed - 1)
                else if (removed[id] !== undefined) held[id] = removed[id]
                if (imported) {
                    imported.at = times.get(imported.at)!
                    if (untouched) imported.as = readerValues(row)
                }
            })
        )
    }
    for (const id of ids) delete back[id]
    for (const [id, at] of Object.entries(back)) {
        if (isLate(at)) back[id] = Math.max(ahead > 0 ? at - ahead : present, since + 1)
    }
    return { ...back, ...held }
}

// Version 0.35.3 noted only the source the account named. Where that is this title's own, so was the series.
const placesTold = (was: SyncShadow | undefined): SyncShadow | undefined =>
    was && !was.accountPlace && was.sourceId && was.sourceMangaId && was.accountSourceId === was.sourceId
        ? { ...was, accountPlace: placeAt(was.sourceId, was.sourceMangaId) }
        : was

// One pulled row: re-reads inside a transaction, because a member's edit can land during a long paged
// pull, and records what the server showed together with the merge. `before` is what it showed of the title under the id
// it had before it moved, if any. Returns whether the row changed.
export async function mergeSyncedManga(
    mangaId: string,
    shadow: SyncShadow,
    merge: (local: LibraryManga) => Record<string, unknown>,
    before?: SyncShadow
): Promise<boolean> {
    return trackTitles([mangaId], () =>
        db.transaction("rw", db.manga, db.syncShadow, db.chapters, db.sourceLinks, async () => {
            const local = await db.manga.get(mangaId)
            if (!local) return false
            const patch = merge(local)
            const own = placesTold(await db.syncShadow.get(mangaId))
            const was = own?.accountPlace ? own : (placesTold(before) ?? own)
            const chapters = was?.listedPlace ? await db.chapters.where("mangaId").equals(mangaId).toArray() : []
            const at = { ...local, ...patch }
            const { formerIds, ...places } = formerIdsFromAccount(at, shadow.accountPlace, was, chapters)
            await db.syncShadow.put({ ...shadow, ...places })
            const isChanged = await writeSyncedValues(local, patch, shadow)
            if (formerIds !== local.formerIds) await db.manga.update(mangaId, { formerIds })
            return isChanged
        })
    )
}

// One title went into another, which the account shows too. What the shadow of the first tells of its status and its places
// is told of the other from now on: a place the account has left since goes from the list.
export async function joinShadows(fromId: string, toId: string): Promise<void> {
    const [held, shown] = (await db.syncShadow.bulkGet([fromId, toId])).map(shadow =>
        shadow?.gone ? undefined : placesTold(shadow)
    )
    const title = await db.manga.get(toId)
    if (!held || !shown || !title) return
    const joined = { ...shown }
    if (held.replacedStatus && !shown.replacedStatus && (held.readingStatus ?? null) === (shown.readingStatus ?? null))
        joined.replacedStatus = held.replacedStatus
    if (held.listedPlace && shown.accountPlace) {
        const chapters = await db.chapters.where("mangaId").equals(toId).toArray()
        const { formerIds, listedPlace } = formerIdsFromAccount(title, shown.accountPlace, held, chapters)
        if (listedPlace) joined.listedPlace ??= listedPlace
        if (formerIds !== title.formerIds) await trackTitles([toId], () => db.manga.update(toId, { formerIds }))
    }
    await db.syncShadow.put(joined)
}

// A title on no site that takes the account's is checked there from now on, so its link names that site too.
async function writeSyncedValues(
    local: LibraryManga,
    patch: Record<string, unknown>,
    { at, clientUpdatedAt }: SyncShadow
): Promise<boolean> {
    if (Object.keys(patch).length === 0) return false
    await keepSyncedIdsWithTheirNumbers(local, patch)
    // A value the account gave without its time was not given then: the time of the one it replaces goes.
    const replaced = actsIn(patch).filter(key => local.actedAt?.[key] !== undefined)
    const row = { ...local, ...patch }
    // An account without a time for each value says when the title was changed last.
    const now = Date.now()
    const takenOff = takenOffAfter(local, row, key => Math.min(at?.[key] ?? clientUpdatedAt ?? now, now))
    const changes = {
        ...actedAt(replaced, undefined),
        ...patch,
        ...(takenOff ? { takenOff } : {}),
        putBack: standingPutBack(row, [local])
    }
    await db.table("manga").update(local.id, changes)
    const link = hasNoSite(local) && !hasNoSite(row) ? impliedSourceLink(row) : undefined
    if (link) await trackKeys("sourceLinks", [local.id], () => db.sourceLinks.put(link))
    return true
}

// Chapter ids never sync, so a number taken from the account keeps this device's id only when that id's
// chapter has the number.
async function keepSyncedIdsWithTheirNumbers(local: LibraryManga, patch: Record<string, unknown>): Promise<void> {
    const ids = [local.lastReadChapterId, local.latestChapterId].filter((id): id is string => id !== undefined)
    const rows = await db.chapters.bulkGet(ids)
    const numbers = new Map(rows.flatMap(row => (row ? [[row.id, row.sortKey] as const] : [])))
    keepIdsWithTheirNumbers(local, patch, id => numbers.get(id))
    const latest =
        "latestChapterNumber" in patch ? (patch["latestChapterNumber"] ?? undefined) : local.latestChapterNumber
    if (latest === local.latestChapterNumber) return
    const held = await db.chapters.where("mangaId").equals(local.id).toArray()
    Object.assign(patch, keepListEnd(local, latest as number | undefined, held))
}

// A push answer for one row: the row and what the account last showed for it are read inside one transaction,
// because a member's edit can land while the push is on the network. `answer` returns the new shadow and the
// local patch. Returns whether the row changed.
export async function applySyncAnswer(
    mangaId: string,
    answer: (
        local: LibraryManga,
        shadow: SyncShadow | undefined
    ) => { shadow: SyncShadow; patch: Record<string, unknown> }
): Promise<boolean> {
    return trackTitles([mangaId], () =>
        db.transaction("rw", db.manga, db.syncShadow, db.chapters, db.sourceLinks, async () => {
            const local = await db.manga.get(mangaId)
            if (!local) return false
            const { shadow, patch } = answer(local, liveShadow(await db.syncShadow.get(mangaId)))
            await db.syncShadow.put(shadow)
            return writeSyncedValues(local, patch, shadow)
        })
    )
}

// A pulled title that is not here. Returns false, writing nothing, when a title with its id was added here
// since the caller looked: that one is merged with the pulled copy instead of replaced by it.
export async function addSyncedManga(record: LibraryManga): Promise<boolean> {
    const removed = await removedPlaces()
    const isAdded = await trackTitles(
        [record.id],
        () =>
            db.transaction("rw", db.manga, db.sourceLinks, async () => {
                if (await db.manga.get(record.id)) return false
                await db.manga.put(record)
                await removed.giveTo([record.id])
                const link = impliedSourceLink(record)
                if (link && !(await db.sourceLinks.get(record.id))) await db.sourceLinks.put(link)
                return true
            }),
        ["sourceLinks"]
    )
    await removed.settled()
    return isAdded
}

// The link of a title that has none, or whose link names another site than its row: titles pulled from the account before
// addSyncedManga wrote a link, and titles version 0.35.3 left on two sites (see settleSite). They are put right here, so
// they are checked again instead of each waiting for a manual relink.
export async function restoreSourceLink(mangaId: string): Promise<SourceLinkRecord | undefined> {
    return trackTitles(
        [mangaId],
        () =>
            db.transaction("rw", [...CHAPTER_TABLES, db.sourceLinks], async () => {
                const existing = await db.sourceLinks.get(mangaId)
                const row = await db.manga.get(mangaId)
                if (existing || !row) return existing && row ? settleSite(row, existing) : existing
                const link = impliedSourceLink(row)
                if (link) await db.sourceLinks.put(link)
                return link
            }),
        ["sourceLinks"]
    )
}
