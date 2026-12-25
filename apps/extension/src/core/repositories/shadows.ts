import { type LibraryManga, trackTitles, db } from "../db/database"
import type { KnownAccount } from "../../features/account-sync/sync-merge"
import { keepIdsWithTheirNumbers } from "./titles"
import type { SourceLinkRecord } from "@amr/contracts"

// What the account last showed for one row. Sync treats a field that differs from it as a local edit.
// `accountSourceId` is the source the account's copy names, kept apart from the address fields, which hold this
// device's own address when the two differ. A chapter count belongs to its source, so it travels only between
// devices on the same one. `sent` and `outdated` say how far it can be trusted (see KnownAccount).
// `gone` marks one whose title a restore took out of the library: the account most likely still holds it, but a title
// added here under that id since is not that copy edited.
export type SyncShadow = KnownAccount & { clientId: string; accountSourceId?: string; gone?: true }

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

type StillTold = Pick<KnownAccount, "intact" | "relinked">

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
                for (const field of ["sent", "intact", "relinked"] as const) delete shadow[field]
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

// This device's clock runs `ahead`. Each such time that has not come yet goes back by that much, but stays later than
// the title's other times, which all came before it here. `removed` holds the parked removals by title; answers them
// set back the same way.
export async function setTimesBack(
    ahead: number,
    removed: Readonly<Record<string, number>>
): Promise<Record<string, number>> {
    const present = Date.now() - ahead
    const isLate = (at: number | undefined): at is number => at !== undefined && at > present
    const back = Object.fromEntries(Object.entries(removed).map(([id, at]) => [id, isLate(at) ? at - ahead : at]))
    const late = (row: LibraryManga) => isLate(removed[row.id]) || COMPARED_TIMES.some(time => isLate(row[time]))
    const ids = await db.manga.filter(late).primaryKeys()
    if (ids.length === 0) return back
    await trackTitles(ids, () =>
        db.manga.filter(late).modify(row => {
            const times = [removed[row.id], ...COMPARED_TIMES.map(time => row[time])]
            const last = Math.max(0, ...times.filter(at => at !== undefined && !isLate(at)).map(Number))
            const earlier = (at: number) => Math.max(at - ahead, last + 1)
            for (const time of COMPARED_TIMES) {
                const at = row[time]
                if (isLate(at)) row[time] = earlier(at)
            }
            if (isLate(removed[row.id])) back[row.id] = earlier(removed[row.id]!)
        })
    )
    return back
}

// One pulled row: re-reads inside a transaction, because a member's edit can land during a long paged
// pull, and records what the server showed together with the merge. Returns whether the row changed.
export async function mergeSyncedManga(
    mangaId: string,
    shadow: SyncShadow,
    merge: (local: LibraryManga) => Record<string, unknown>
): Promise<boolean> {
    return trackTitles([mangaId], () =>
        db.transaction("rw", db.manga, db.syncShadow, db.chapters, async () => {
            const local = await db.manga.get(mangaId)
            if (!local) return false
            const patch = merge(local)
            await db.syncShadow.put(shadow)
            if (Object.keys(patch).length === 0) return false
            await keepSyncedIdsWithTheirNumbers(local, patch)
            await db.table("manga").update(mangaId, patch)
            return true
        })
    )
}

// Chapter ids never sync, so a number taken from the account keeps this device's id only when that id's
// chapter has the number.
async function keepSyncedIdsWithTheirNumbers(local: LibraryManga, patch: Record<string, unknown>): Promise<void> {
    const ids = [local.lastReadChapterId, local.latestChapterId].filter((id): id is string => id !== undefined)
    const rows = await db.chapters.bulkGet(ids)
    const numbers = new Map(rows.flatMap(row => (row ? [[row.id, row.sortKey] as const] : [])))
    keepIdsWithTheirNumbers(local, patch, id => numbers.get(id))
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
        db.transaction("rw", db.manga, db.syncShadow, db.chapters, async () => {
            const local = await db.manga.get(mangaId)
            if (!local) return false
            const { shadow, patch } = answer(local, liveShadow(await db.syncShadow.get(mangaId)))
            await db.syncShadow.put(shadow)
            if (Object.keys(patch).length === 0) return false
            await keepSyncedIdsWithTheirNumbers(local, patch)
            await db.table("manga").update(mangaId, patch)
            return true
        })
    )
}

// The link a row's own address implies. Without a link a title is never checked for updates.
function impliedSourceLink(row: LibraryManga): SourceLinkRecord | undefined {
    const url = row.mangaUrl
    if (!url || !/^https?:\/\//i.test(url)) return undefined
    return {
        mangaId: row.id,
        sourceId: row.sourceId,
        url,
        ...(row.sourceMangaId ? { sourceMangaId: row.sourceMangaId } : {}),
        ...(row.title.trim() ? { title: row.title.trim() } : {}),
        addedAt: row.addedAt,
        updatedAt: Date.now()
    }
}

// A pulled title that is not here. Returns false, writing nothing, when a title with its id was added here
// since the caller looked: that one is merged with the pulled copy instead of replaced by it.
export async function addSyncedManga(record: LibraryManga): Promise<boolean> {
    return trackTitles(
        [record.id],
        () =>
            db.transaction("rw", db.manga, db.sourceLinks, async () => {
                if (await db.manga.get(record.id)) return false
                await db.manga.put(record)
                const link = impliedSourceLink(record)
                if (link && !(await db.sourceLinks.get(record.id))) await db.sourceLinks.put(link)
                return true
            }),
        ["sourceLinks"]
    )
}

// Titles pulled from the account sync before addSyncedManga wrote a link have none. Rebuilds it from the
// row so those titles are checked again instead of each waiting for a manual relink.
export async function restoreSourceLink(mangaId: string): Promise<SourceLinkRecord | undefined> {
    return trackTitles(
        [mangaId],
        () =>
            db.transaction("rw", db.manga, db.sourceLinks, async () => {
                const existing = await db.sourceLinks.get(mangaId)
                if (existing) return existing
                const row = await db.manga.get(mangaId)
                const link = row ? impliedSourceLink(row) : undefined
                if (link) await db.sourceLinks.put(link)
                return link
            }),
        ["sourceLinks"]
    )
}
