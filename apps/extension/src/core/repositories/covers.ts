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

// Cover addresses found out to be a picture their site shows for any title. Kept on this device only: every device
// finds out for itself, and the list only stops a look from saving one, so two devices never undo each other.
const STAND_IN_COVERS_KEY = "standInCovers"
const STAND_IN_COVERS_MAX = 300

async function readStandInCovers(): Promise<string[]> {
    try {
        const stored = (await browser.storage.local.get(STAND_IN_COVERS_KEY))[STAND_IN_COVERS_KEY]
        return Array.isArray(stored) ? stored.filter(url => typeof url === "string") : []
    } catch {
        return []
    }
}

export async function standInCovers(): Promise<ReadonlySet<string>> {
    return new Set(await readStandInCovers())
}

let standInWrites: Promise<void> = Promise.resolve()

export function rememberStandInCover(coverUrl: string): Promise<void> {
    standInWrites = standInWrites.then(async () => {
        const known = await readStandInCovers()
        if (known.includes(coverUrl)) return
        const kept = [...known, coverUrl].slice(-STAND_IN_COVERS_MAX)
        try {
            await browser.storage.local.set({ [STAND_IN_COVERS_KEY]: kept })
        } catch {
            // Found out again at the next look.
        }
    })
    return standInWrites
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
