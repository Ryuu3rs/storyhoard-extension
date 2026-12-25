import { sourceRegistry } from "@amr/sources"
import { getCachedOfficialSites, isVerifiedOfficialHost, type OfficialSite } from "../sources"
import { hasNoSite } from "./find-source"
import { workKeyOf } from "../../core/work-identity"
import {
    db,
    isHttpUrl,
    trackKeys,
    type LibraryManga,
    type VersionRecord,
    type WorkOverride
} from "../../core/db/database"
import { listWorkOverrides, putWorkOverride } from "../../core/repositories/sources"
import { listAllVersions, putVersions } from "../../core/repositories/versions"
import { holdersOfFormerKeys } from "./stored-sites"

// ARCH TRACK A: write-through helpers that populate the best-version pool. Own-source rows come from
// the library (ensureOwnSourceVersions); cross-source rows come from an explicit mirror-check of a
// tracked title (recordMirrorVersions) so the ranker and the on-site "better version" hint have
// real alternatives to compare, without recording every random search hit (which would bloat the
// pool with titles the user does not track). The pool is a device-local cache the ranker reads.

// Stable version id. Matches the manga-id convention so a title's own source maps to one row.
export function versionIdFor(sourceId: string, sourceMangaId: string | undefined, mangaId: string): string {
    return sourceMangaId ? `${sourceId}:${sourceMangaId}` : mangaId
}

function hostOf(url: string): string {
    try {
        return new URL(url).hostname
    } catch {
        return ""
    }
}

// Build the own-source VersionRecord for a library row. Language comes from the registered source
// adapter's manifest (a user-added profile carries its own languages too). Officialness is keyed
// off the real host of the stored source URL, never a profile's self-declared domain (R3).
export function ownSourceVersion(m: LibraryManga, officialSites: readonly OfficialSite[], now: number): VersionRecord {
    const languages = sourceRegistry.get(m.sourceId)?.manifest.languages ?? []
    const latest =
        m.latestChapterNumber !== undefined && Number.isFinite(m.latestChapterNumber)
            ? m.latestChapterNumber
            : undefined
    return {
        id: versionIdFor(m.sourceId, m.sourceMangaId, m.id),
        workKey: workKeyOf(m, m.id),
        sourceId: m.sourceId,
        sourceMangaId: m.sourceMangaId ?? m.id,
        url: m.sourceUrl,
        languages: [...languages],
        ...(latest !== undefined ? { latestChapterNumber: latest } : {}),
        ...(m.latestChapterAt !== undefined ? { latestChapterAt: m.latestChapterAt } : {}),
        isOfficialAtObservation: isVerifiedOfficialHost(hostOf(m.sourceUrl), officialSites),
        health: "unknown",
        numberingKind: m.chapterNumberingUnreliable ? "unreliable" : "chapter",
        lastSeenAt: now,
        observedVia: "own-source"
    }
}

// A source the title is leaving, kept as one of its other sources. It is not marked own-source: that mark
// means "only here because it is the main source", and ensureOwnSourceVersions drops such a row once no
// title has it as its main. A title on no site, on a site the extension cannot read, or with no web
// address has nothing worth keeping.
export function keptSourceVersion(
    m: LibraryManga,
    officialSites: readonly OfficialSite[],
    now: number
): VersionRecord | undefined {
    if (hasNoSite(m) || !sourceRegistry.get(m.sourceId) || !isHttpUrl(m.sourceUrl)) return undefined
    return { ...ownSourceVersion(m, officialSites, now), observedVia: "mirror-check" }
}

// A pin written before its title's key changed names only the old key; it gets the title itself as well.
async function tiePinsToTheirTitles(holders: ReadonlyMap<string, LibraryManga>): Promise<void> {
    if (holders.size === 0) return
    const tied = (pin: WorkOverride): WorkOverride[] => {
        const holder = pin.preferredSourceId ? holders.get(pin.members[0] ?? "") : undefined
        return holder && !pin.members.includes(holder.id) ? [{ ...pin, members: [...pin.members, holder.id] }] : []
    }
    if ((await listWorkOverrides()).flatMap(tied).length === 0) return
    // Read again where it is written, so a pin the reader cleared meanwhile stays cleared.
    await db.transaction("rw", db.workOverrides, async () => {
        for (const pin of (await listWorkOverrides()).flatMap(tied)) await putWorkOverride(pin)
    })
}

// Keep every library row's own-source version row present AND current, and none for a title that has
// left the library (removed, relinked, merged or synced away), so it neither ranks nor keeps its source
// listed. `rows` must be the whole library. Reads the pool once and writes only rows that are new or
// whose tracked fields changed (latest chapter, release time, officialness, numbering, languages), so a
// title that advances from ch 100 to ch 300 updates its pool row instead of ranking forever against a
// stale count. Cheap (writes only on change) and safe to call fire-and-forget from library:list. In
// cross-source pool rows it only corrects the officialness and the key they are filed under.
export async function ensureOwnSourceVersions(rows: LibraryManga[]): Promise<void> {
    const existing = new Map((await listAllVersions()).map(v => [v.id, v]))
    const officialSites = rows.length > 0 || existing.size > 0 ? await getCachedOfficialSites() : []
    const officialNow = (v: VersionRecord) => isVerifiedOfficialHost(hostOf(v.url), officialSites)
    const holders = holdersOfFormerKeys(rows)
    const keyNow = ({ workKey }: VersionRecord) => {
        const holder = holders.get(workKey)
        return holder ? workKeyOf(holder, holder.id) : workKey
    }
    // Another source's row keeps the officialness it was recorded with until its next mirror check, so a
    // site that stopped being official would go on ranking as official. It also keeps the key its title had
    // before its AniList number or Work id was known. Those rows are corrected here.
    const isOutdated = (v: VersionRecord) =>
        v.observedVia !== "own-source" &&
        ((v.isOfficialAtObservation === true) !== officialNow(v) || keyNow(v) !== v.workKey)
    const outdated = [...existing.values()].filter(isOutdated)
    await tiePinsToTheirTitles(holders)
    const now = Date.now()
    const toWrite: { mangaId: string; version: VersionRecord }[] = []
    const ownIds = new Set<string>()
    for (const m of rows) {
        const desired = ownSourceVersion(m, officialSites, now)
        ownIds.add(desired.id)
        const prev = existing.get(desired.id)
        const changed =
            !prev ||
            prev.observedVia !== "own-source" ||
            prev.workKey !== desired.workKey ||
            prev.latestChapterNumber !== desired.latestChapterNumber ||
            prev.latestChapterAt !== desired.latestChapterAt ||
            prev.isOfficialAtObservation !== desired.isOfficialAtObservation ||
            prev.numberingKind !== desired.numberingKind ||
            prev.languages.join("\u0000") !== desired.languages.join("\u0000")
        if (changed) toWrite.push({ mangaId: m.id, version: desired })
    }
    const orphans = [...existing.values()].filter(v => v.observedVia === "own-source" && !ownIds.has(v.id))
    if (toWrite.length === 0 && orphans.length === 0 && outdated.length === 0) return
    // `rows` and the pool were read a moment before this ran, so both are checked again where it matters: a
    // title removed or moved to another source since then gets no row back, a title added since then keeps
    // the row another call wrote, and a row kept as one of a title's other sources since then stays.
    await db.transaction("rw", [db.manga, db.versions], async () => {
        const live = await db.manga.bulkGet(toWrite.map(w => w.mangaId))
        await putVersions(
            toWrite
                .filter(({ version }, i) => {
                    const m = live[i]
                    return m !== undefined && versionIdFor(m.sourceId, m.sourceMangaId, m.id) === version.id
                })
                .map(w => w.version)
        )
        for (const orphan of orphans) {
            if ((await db.versions.get(orphan.id))?.observedVia !== "own-source") continue
            const owners = await db.manga.where("sourceId").equals(orphan.sourceId).toArray()
            if (owners.some(m => versionIdFor(m.sourceId, m.sourceMangaId, m.id) === orphan.id)) continue
            await trackKeys("versions", [orphan.id], () => db.versions.delete(orphan.id))
        }
        const current = (await db.versions.bulkGet(outdated.map(row => row.id))).flatMap(row => row ?? [])
        await putVersions(
            current
                .filter(isOutdated)
                .map(row => ({ ...row, workKey: keyNow(row), isOfficialAtObservation: officialNow(row) }))
        )
    })
}

// A mirror-finder result: another source that carries the same title.
export type MirrorInput = {
    sourceId: string
    sourceMangaId?: string | undefined
    url: string
    latestChapter?: string | undefined
}

// Record cross-source versions for a tracked title, from a mirror check. Each mirror becomes a
// VersionRecord under the tracked work's key so the ranker/hint can compare it against the user's
// own source. http(s) urls only; the tracked source itself is skipped (its own-source row is
// authoritative and already maintained by ensureOwnSourceVersions).
export async function recordMirrorVersions(mangaId: string, mirrors: readonly MirrorInput[]): Promise<void> {
    const manga = await db.manga.get(mangaId)
    if (!manga) return
    const workKey = workKeyOf(manga, manga.id)
    const officialSites = await getCachedOfficialSites()
    const now = Date.now()
    const rows: VersionRecord[] = []
    for (const m of mirrors) {
        if (m.sourceId === manga.sourceId || !isHttpUrl(m.url)) continue
        const sourceMangaId = m.sourceMangaId ?? m.url
        const languages = sourceRegistry.get(m.sourceId)?.manifest.languages ?? []
        const n = m.latestChapter ? parseFloat(m.latestChapter) : NaN
        rows.push({
            id: versionIdFor(m.sourceId, sourceMangaId, m.url),
            workKey,
            sourceId: m.sourceId,
            sourceMangaId,
            url: m.url,
            languages: [...languages],
            ...(Number.isFinite(n) ? { latestChapterNumber: n } : {}),
            isOfficialAtObservation: isVerifiedOfficialHost(hostOf(m.url), officialSites),
            health: "unknown",
            numberingKind: "chapter",
            lastSeenAt: now,
            observedVia: "mirror-check"
        })
    }
    if (rows.length > 0) await putVersions(rows)
}
