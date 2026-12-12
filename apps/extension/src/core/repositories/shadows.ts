import { type LibraryManga, trackTitles, db } from "../db/database"
import type { SyncValues } from "../../features/account-sync/sync-merge"
import { keepIdsWithTheirNumbers } from "./titles"
import type { SourceLinkRecord } from "@amr/contracts"

// What the account last showed for one row. Sync treats a field that differs from it as a local edit.
// `accountSourceId` is the source the account's copy names, kept apart from the address fields, which hold this
// device's own address when the two differ. A chapter count belongs to its source, so it travels only between
// devices on the same one. An `outdated` shadow no longer tells local edits apart (the library was restored, or the
// row was sent and the answer is not in): it only says which fields the account is known to have held.
export type SyncShadow = SyncValues & { clientId: string; accountSourceId?: string; outdated?: true }

export const liveShadow = (held: SyncShadow | undefined): SyncShadow | undefined => (held?.outdated ? undefined : held)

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

export async function saveOutdatedShadows(shadows: readonly SyncShadow[]): Promise<void> {
    await db.syncShadow.bulkPut(shadows.map(shadow => ({ ...shadow, outdated: true as const })))
}

// A shadow with the source the title is on here, and what goes with that source, so the next sync sees no edit in
// them: for a source the account's copy should not follow.
export function withSourceOf(manga: LibraryManga, shadow: SyncShadow): SyncShadow {
    return {
        ...shadow,
        sourceId: manga.sourceId,
        sourceMangaId: manga.sourceMangaId ?? null,
        // Sent as the address of a title that holds no series page of its own (toSyncItem).
        mangaUrl: manga.mangaUrl ?? manga.sourceUrl,
        manualTracking: manga.manualTracking ?? null,
        ...(shadow.accountSourceId !== manga.sourceId ? { latestChapterNumber: manga.latestChapterNumber ?? null } : {})
    }
}

// A source change nobody chose stays on this device when the account's copy is on a source of its own. Runs inside
// the caller's write of the row.
export async function keepSourceFromAccount(movedFrom: string, manga: LibraryManga): Promise<void> {
    const shadow = liveShadow(await db.syncShadow.get(manga.id))
    if (!shadow?.accountSourceId || shadow.accountSourceId === movedFrom) return
    await db.syncShadow.put(withSourceOf(manga, shadow))
}

// The library or the account link changed under the shadows. Those of titles no longer here go.
export async function outdateSyncShadows(): Promise<void> {
    await db.transaction("rw", db.manga, db.syncShadow, async () => {
        const here = new Set(await db.manga.toCollection().primaryKeys())
        const kept = (await db.syncShadow.toArray()).filter(shadow => here.has(shadow.clientId))
        await db.syncShadow.clear()
        await saveOutdatedShadows(kept)
    })
}

// Account sync's own stamps on a row (a fresh start's reset stamps), written as given with no merge. Untyped
// table, so `undefined` clears a field. Lint keeps it to account sync and the core.
export async function patchSyncedManga(mangaId: string, patch: Record<string, unknown>): Promise<void> {
    await trackTitles([mangaId], () => db.table("manga").update(mangaId, patch))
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
