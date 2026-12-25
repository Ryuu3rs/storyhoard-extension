import { type VersionRecord, trackKeys, db, trackStores } from "../db/database"

// ARCH TRACK A: version-pool CRUD. latestChapterNumber is sanitized to finite-or-absent on write,
// so a non-finite value can never poison a comparison or a JSON round-trip (same discipline the
// db.manga tripwire enforces for that table).
export function sanitizeVersion(v: VersionRecord): VersionRecord {
    if (v.latestChapterNumber !== undefined && !Number.isFinite(v.latestChapterNumber)) {
        const { latestChapterNumber: _drop, ...rest } = v
        return rest
    }
    return v
}

export async function putVersion(version: VersionRecord): Promise<void> {
    await trackKeys("versions", [version.id], () => db.versions.put(sanitizeVersion(version)))
}

export async function putVersions(versions: VersionRecord[]): Promise<void> {
    if (versions.length === 0) return
    await trackKeys(
        "versions",
        versions.map(v => v.id),
        () => db.versions.bulkPut(versions.map(sanitizeVersion))
    )
}

export async function listVersionsByWork(workKeys: readonly string[]): Promise<VersionRecord[]> {
    return db.versions.where("workKey").anyOf(workKeys).toArray()
}

export async function listAllVersions(): Promise<VersionRecord[]> {
    return db.versions.toArray()
}

export async function deleteVersion(id: string): Promise<void> {
    await trackKeys("versions", [id], () => db.versions.delete(id))
}

// Drop every version row for a source - used when a user-imported source/profile is removed so the
// ranker stops surfacing a version that can no longer be opened.
export async function deleteVersionsForSource(sourceId: string): Promise<void> {
    await trackStores(["versions"], () => db.versions.where("sourceId").equals(sourceId).delete())
}
