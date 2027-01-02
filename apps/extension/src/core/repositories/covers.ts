import { trackKeys, db, trackTitles, type CoverCacheRecord } from "../db/database"

export async function cacheCover(mangaId: string, blob: Blob, fetchedFrom: string): Promise<void> {
    // Guard against orphaning a covers row for a manga removed between the (often
    // fire-and-forget, network-bound) cover fetch and this write - by now the title may
    // be gone. A bare put() would create a row keyed by a non-existent manga that nothing
    // reconciles, wasting space and able to resurface as a stale image if the id is reused.
    await trackKeys("covers", [mangaId], () =>
        db.transaction("rw", [db.manga, db.covers], async () => {
            if (!(await db.manga.get(mangaId))) return
            await db.covers.put({ mangaId, blob, cachedAt: Date.now(), fetchedFrom })
        })
    )
}

export async function dropCachedCover(mangaId: string): Promise<void> {
    await trackKeys("covers", [mangaId], () => db.covers.delete(mangaId))
}

// A placeholder a site served as the cover is worse than none: without it the library shows the title's initial.
export async function dropPlaceholderCover(mangaId: string): Promise<void> {
    await trackTitles(
        [mangaId],
        () =>
            db.transaction("rw", [db.manga, db.covers], async () => {
                await db.manga.update(mangaId, { coverUrl: undefined })
                await db.covers.delete(mangaId)
            }),
        ["covers"]
    )
}

// A capture re-reads the cover only when it may have changed: no cached image, one a week old, or one that came
// from another address. The title's own coverUrl says nothing about the image: a capture whose download failed,
// a sync pull, a restore or a relink can all change the one without the other.
export const COVER_REFRESH_MS = 7 * 86_400_000

export async function hasFreshCover(mangaId: string, coverUrl: string, now = Date.now()): Promise<boolean> {
    const cover = await db.covers.get(mangaId)
    if (cover?.fetchedFrom !== coverUrl) return false
    const age = now - cover.cachedAt
    return age >= 0 && age < COVER_REFRESH_MS
}

// What the series page of a title last said about its cover, so it is not asked again on every visit and pass.
// `failed` when it gave no answer; `url` when it named a cover, kept also when that cover was not taken, with
// `refused` when its picture turned out to be one other titles have and `gone` when its host no longer had it.
// `times` counts the answers in a row that named that cover, and `noPage` is a page that no longer exists. `took` is
// the last address this device gave the title from such an answer. `share` is the picture a chapter's own page shared,
// and which chapter that was. `refusedPage` is the picture of a page in the reader's tab that the title did not take,
// and `goneOnce` the cover it has, when that was first found gone at its host.
export type CoverAnswer = {
    at: number
    url?: string
    failed?: true
    refused?: true
    gone?: true
    times?: number
    noPage?: true
    took?: string
    limited?: true
    share?: { url: string; chapter: number }
    refusedPage?: { url: string; at: number }
    goneOnce?: { url: string; at: number }
}
// Failed requests in a row to a source, and until when it is left alone because of them. `limits`: how many times in a
// row it asked for that itself (429).
export type CoverSourceState = { failures: number; pausedUntil?: number; limits?: number }
export type CoverLookups = { answers: Record<string, CoverAnswer>; sources: Record<string, CoverSourceState> }

const COVER_LOOKUPS_KEY = "coverLookups"

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null

// Kept on this device only. Losing it costs one more request per title.
export async function readCoverLookups(): Promise<CoverLookups> {
    try {
        const stored: unknown = (await browser.storage.local.get(COVER_LOOKUPS_KEY))[COVER_LOOKUPS_KEY]
        if (isRecord(stored) && isRecord(stored["answers"]) && isRecord(stored["sources"])) {
            return stored as CoverLookups
        }
    } catch {
        // No storage: nothing is known yet.
    }
    return { answers: {}, sources: {} }
}

let lookupWrites: Promise<void> = Promise.resolve()

export function updateCoverLookups(change: (lookups: CoverLookups) => void): Promise<void> {
    lookupWrites = lookupWrites.then(async () => {
        const lookups = await readCoverLookups()
        change(lookups)
        try {
            await browser.storage.local.set({ [COVER_LOOKUPS_KEY]: lookups })
        } catch {
            // Asked again at the next look.
        }
    })
    return lookupWrites
}

// A source that was added, changed or removed may answer differently from now on.
export async function forgetCoverLookups(sourceId: string): Promise<void> {
    await updateCoverLookups(({ answers, sources }) => {
        delete sources[sourceId]
        for (const key of Object.keys(answers)) if (key.startsWith(`${sourceId}:`)) delete answers[key]
    })
}

const COVER_RECHECKS_KEY = "coverRechecks"

// For each title that was looked at again (see cover-recheck.ts), the entry its catalog cover is of, the one it is linked
// to, and when the look got no answer. `isAdult`: a better cover was left because the title is not marked adult. `adult`:
// the title has no cover for that reason, as found at that time for its name and link then. Kept on this device only.
export type CoverRecheck = {
    entry?: number | undefined
    link?: number | undefined
    failedAt?: number
    isAdult?: boolean
    adult?: { at: number; of: string } | undefined
}

export async function readCoverRechecks(): Promise<Record<string, CoverRecheck>> {
    try {
        const stored: unknown = (await browser.storage.local.get(COVER_RECHECKS_KEY))[COVER_RECHECKS_KEY]
        if (isRecord(stored)) return stored as Record<string, CoverRecheck>
    } catch {
        // No storage: nothing is known yet.
    }
    return {}
}

export function updateCoverRechecks(change: (rechecks: Record<string, CoverRecheck>) => void): Promise<void> {
    lookupWrites = lookupWrites.then(async () => {
        const rechecks = await readCoverRechecks()
        change(rechecks)
        try {
            await browser.storage.local.set({ [COVER_RECHECKS_KEY]: rechecks })
        } catch {
            // Looked at again at the next pass.
        }
    })
    return lookupWrites
}

export async function getCachedCover(mangaId: string): Promise<Blob | undefined> {
    return (await db.covers.get(mangaId))?.blob
}

// Batched lookup for loading a whole library's covers at once - one IndexedDB
// round-trip instead of one per manga, which matters once the library has
// hundreds of entries. Returns the full cover rows (blob + cachedAt) so the
// UI can tell a re-cached blob apart from an unchanged one (capture.ts
// re-caches the cover on every successful capture) without comparing bytes.
export async function getCachedCovers(mangaIds: readonly string[]): Promise<Map<string, CoverCacheRecord>> {
    const records = await db.covers.bulkGet([...mangaIds])
    const out = new Map<string, CoverCacheRecord>()
    records.forEach((record, i) => {
        if (record) out.set(mangaIds[i]!, record)
    })
    return out
}
