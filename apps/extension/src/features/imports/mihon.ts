// Parse a Mihon / Tachiyomi `.tachibk` backup (already gunzipped to bytes) into a normalized,
// reader-agnostic ImportedManga[]. Field numbers are from Mihon's own @ProtoNumber models
// (Backup / BackupManga / BackupChapter / BackupTracking / BackupCategory) and are shared by the
// Mihon-family forks (TachiyomiSY, J2K, Aniyomi, Neko, Komikku). We extract only what tracking
// needs; unknown fields are ignored so a newer backup still parses.

import {
    decodeMessage,
    fieldBool,
    fieldFloat,
    fieldInt,
    fieldMessage,
    fieldString,
    repeatedStrings,
    repeatedVarints,
    type Fields
} from "./protobuf"
import type { ImportedManga, ReaderStatus } from "./types"

// Tachiyomi/Mihon tracker sync ids (TrackerManager). We only care about the two that map to our
// metadata: AniList (its remote id IS our anilistId) and MyAnimeList.
const TRACKER_ANILIST = 2
const TRACKER_MYANIMELIST = 1

// Tachiyomi/Mihon SManga status enum -> our status. 0 unknown, 3 licensed fall through.
function mihonStatus(n: number): ReaderStatus {
    return n === 1
        ? "ongoing"
        : n === 2 || n === 4
          ? "completed"
          : n === 5
            ? "cancelled"
            : n === 6
              ? "hiatus"
              : "unknown"
}

type TrackingInfo = {
    anilistId?: number
    malId?: number
    lastChapterRead?: number
    readingStatus?: "paused" | "dropped" | "planning"
}

// Tracker list statuses (Anilist.kt / MyAnimeList.kt): both use 3 on hold and 4 dropped; plan to
// read is 5 on AniList and 6 on MyAnimeList. Reading / completed / rereading come from progress.
function trackerStatus(syncId: number | undefined, status: number | undefined): TrackingInfo["readingStatus"] {
    // Other trackers number their statuses differently (3 means completed on some), so only these two
    // are read.
    if (syncId !== TRACKER_ANILIST && syncId !== TRACKER_MYANIMELIST) return undefined
    if (status === 3) return "paused"
    if (status === 4) return "dropped"
    if (syncId === TRACKER_ANILIST && status === 5) return "planning"
    if (syncId === TRACKER_MYANIMELIST && status === 6) return "planning"
    return undefined
}

function readTracking(fields: Fields): TrackingInfo {
    const out: TrackingInfo = {}
    for (const e of fields.get(18) ?? []) {
        const t = fieldMessage(e)
        if (!t) continue
        const syncId = fieldInt(t.get(1))
        const lastRead = fieldFloat(t.get(6))
        if (typeof lastRead === "number" && Number.isFinite(lastRead) && lastRead > 0) {
            out.lastChapterRead = Math.max(out.lastChapterRead ?? 0, lastRead)
        }
        const listStatus = out.readingStatus ?? trackerStatus(syncId, fieldInt(t.get(9)))
        if (listStatus) out.readingStatus = listStatus
        // mediaId (100) is the modern field; mediaIdInt (3) is the legacy 1.x fallback.
        const remoteId = fieldInt(t.get(100)) || fieldInt(t.get(3))
        if (!remoteId) continue
        if (syncId === TRACKER_ANILIST && out.anilistId === undefined) out.anilistId = remoteId
        else if (syncId === TRACKER_MYANIMELIST && out.malId === undefined) out.malId = remoteId
    }
    return out
}

// BackupHistory (104): lastRead (2) per chapter read; the latest one is when the title was last read.
function readLastReadAt(fields: Fields): number | undefined {
    let max: number | undefined
    for (const e of fields.get(104) ?? []) {
        const h = fieldMessage(e)
        const at = h ? fieldInt(h.get(2)) : undefined
        if (at !== undefined && at > 0 && (max === undefined || at > max)) max = at
    }
    return max
}

function readMaxReadChapter(fields: Fields): number | undefined {
    let max: number | undefined
    for (const e of fields.get(16) ?? []) {
        const c = fieldMessage(e)
        if (!c) continue
        if (!fieldBool(c.get(4))) continue // read flag
        const n = fieldFloat(c.get(9)) // chapterNumber
        if (typeof n === "number" && Number.isFinite(n) && n >= 0 && (max === undefined || n > max)) max = n
    }
    return max
}

export function parseMihonBackup(bytes: Uint8Array): ImportedManga[] {
    const root = decodeMessage(bytes)

    // backupCategories (2): map the value stored on a manga's categories list to a name. Tachiyomi
    // 0.x stored the category ORDER on the manga; Mihon also carries an id. Index by both so either
    // convention resolves.
    const categoryByRef = new Map<number, string>()
    for (const e of root.get(2) ?? []) {
        const c = fieldMessage(e)
        if (!c) continue
        const name = fieldString(c.get(1))
        if (!name) continue
        const order = fieldInt(c.get(2))
        const id = fieldInt(c.get(3))
        if (order !== undefined) categoryByRef.set(order, name)
        if (id !== undefined && id !== 0) categoryByRef.set(id, name)
    }

    const out: ImportedManga[] = []
    for (const e of root.get(1) ?? []) {
        const m = fieldMessage(e)
        if (!m) continue
        const title = fieldString(m.get(3))?.trim()
        if (!title) continue // a title is the minimum we need to track something

        const tracking = readTracking(m)
        const { anilistId, malId } = tracking
        const categoryNames = repeatedVarints(m.get(17))
            .map(ref => categoryByRef.get(ref))
            .filter((n): n is string => Boolean(n))
        const source = m.get(1)?.[0]?.num
        const url = fieldString(m.get(2))
        const coverUrl = fieldString(m.get(9))
        const notes = fieldString(m.get(110))
        // A chapter flagged read with a real number wins; a tracker's last chapter read covers the
        // sources whose chapters carry no number.
        const maxReadChapter = readMaxReadChapter(m) ?? tracking.lastChapterRead
        const addedAt = fieldInt(m.get(13))
        const lastReadAt = readLastReadAt(m)
        // favorite (100) defaults to true, so it is only on the wire when false: a title kept for
        // its read history that was taken out of the library.
        const notInLibrary = m.has(100) && !fieldBool(m.get(100))
        const readingStatus =
            tracking.readingStatus === "planning" && maxReadChapter !== undefined && maxReadChapter > 0
                ? undefined
                : tracking.readingStatus

        out.push({
            title,
            ...(url ? { url } : {}),
            ...(source !== undefined ? { sourceId: source.toString() } : {}),
            ...(coverUrl ? { coverUrl } : {}),
            genres: repeatedStrings(m.get(7)),
            status: mihonStatus(fieldInt(m.get(8)) ?? 0),
            categories: categoryNames,
            ...(maxReadChapter !== undefined ? { maxReadChapter } : {}),
            ...(anilistId ? { anilistId } : {}),
            ...(malId ? { malId } : {}),
            ...(notes ? { notes } : {}),
            ...(addedAt !== undefined && addedAt > 0 ? { addedAt } : {}),
            ...(lastReadAt !== undefined ? { lastReadAt } : {}),
            ...(readingStatus ? { readingStatus } : {}),
            ...(notInLibrary ? { notInLibrary: true as const } : {})
        })
    }
    return out
}
