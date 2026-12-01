// Parse an old Tachiyomi `.json` backup (backup version 2, the format before `.proto.gz`) into
// normalized ImportedManga[]. Keys are from Tachiyomi's legacy serializers: each entry is
// { manga: [url, title, source, viewerFlags, chapterFlags], chapters: [{u, r, b, l}],
// categories: [name], track: [{s, r, ml, t, l, u}], history: [[url, lastRead]] }.
// Legacy chapters carry no chapter number, so read progress comes only from a tracker's last
// chapter read (`l`); guessing a number out of a chapter url is how false progress gets in.

import type { ImportedManga } from "./types"

const TRACKER_MYANIMELIST = 1
const TRACKER_ANILIST = 2

type LegacyTrack = { s?: unknown; r?: unknown; l?: unknown }
type LegacyEntry = { manga?: unknown; categories?: unknown; track?: unknown; history?: unknown }

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

function positiveInt(v: unknown): number | undefined {
    return typeof v === "number" && Number.isInteger(v) && v > 0 ? v : undefined
}

function readTracks(track: unknown): Pick<ImportedManga, "anilistId" | "malId" | "maxReadChapter"> {
    const out: Pick<ImportedManga, "anilistId" | "malId" | "maxReadChapter"> = {}
    if (!Array.isArray(track)) return out
    for (const raw of track as LegacyTrack[]) {
        if (!isRecord(raw)) continue
        const id = positiveInt(raw.r)
        if (raw.s === TRACKER_ANILIST && id && out.anilistId === undefined) out.anilistId = id
        if (raw.s === TRACKER_MYANIMELIST && id && out.malId === undefined) out.malId = id
        const read = raw.l
        if (typeof read === "number" && Number.isFinite(read) && read > 0) {
            out.maxReadChapter = Math.max(out.maxReadChapter ?? 0, read)
        }
    }
    return out
}

function readLastReadAt(history: unknown): number | undefined {
    if (!Array.isArray(history)) return undefined
    let max: number | undefined
    for (const h of history) {
        const at = Array.isArray(h) ? h[1] : undefined
        if (typeof at === "number" && Number.isFinite(at) && at > 0 && (max === undefined || at > max)) max = at
    }
    return max
}

export function parseTachiyomiJsonBackup(text: string): ImportedManga[] {
    let root: unknown
    try {
        root = JSON.parse(text)
    } catch {
        throw new Error("That file is not valid JSON, or it was cut off. Is it a whole Tachiyomi .json backup?")
    }
    if (!isRecord(root) || !Array.isArray(root.mangas)) {
        throw new Error("That JSON is not a Tachiyomi backup (no manga list in it).")
    }
    if (root.version !== undefined && root.version !== 2) {
        throw new Error(`Unsupported Tachiyomi backup version ${String(root.version)}.`)
    }

    const out: ImportedManga[] = []
    for (const raw of root.mangas as LegacyEntry[]) {
        if (!isRecord(raw) || !Array.isArray(raw.manga)) continue
        const title = typeof raw.manga[1] === "string" ? raw.manga[1].trim() : ""
        if (!title) continue
        const url = typeof raw.manga[0] === "string" ? raw.manga[0] : undefined
        const source = raw.manga[2]
        const categories = Array.isArray(raw.categories)
            ? raw.categories.filter((c): c is string => typeof c === "string" && c.trim().length > 0)
            : []
        const lastReadAt = readLastReadAt(raw.history)
        out.push({
            title,
            ...(url ? { url } : {}),
            ...(typeof source === "number" || typeof source === "string" ? { sourceId: String(source) } : {}),
            genres: [],
            status: "unknown",
            categories,
            ...readTracks(raw.track),
            ...(lastReadAt !== undefined ? { lastReadAt } : {})
        })
    }
    return out
}
