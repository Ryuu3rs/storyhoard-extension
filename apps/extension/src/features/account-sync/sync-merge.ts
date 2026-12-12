import { isDefaultStatus } from "../../core/repositories/title-fields"
import type { SyncItem } from "./account"

// Three-way sync: `shadow` is the row as the server last showed it. A field that differs from the shadow
// is a local edit, so it needs no tracking at each write, a pull never overwrites it, and an empty value
// that matches the shadow can safely be cleared by a pull. Pure, so the rules can be tested alone.

export type SyncValues = Partial<SyncItem>

// Fields a member or this device can change. Series facts the server may override stay in here as
// hints; display values are separate and read-only.
export const MERGED_FIELDS = [
    "title",
    "normalizedTitle",
    "anilistId",
    "sourceId",
    "sourceMangaId",
    "mangaUrl",
    "coverUrl",
    "genres",
    "status",
    "readingStatus",
    "rating",
    "lastReadChapterNumber",
    "lastReadChapterUrl",
    "latestChapterNumber",
    "lastReadAt",
    "notes",
    "categories",
    "onHold",
    "manualTracking",
    "nsfw",
    "pageWidthPct",
    "readingDirection",
    "pageFit",
    "noGapContinuous",
    "continuousScroll",
    "readerTheme"
] as const satisfies ReadonlyArray<keyof SyncItem>

export type MergedField = (typeof MERGED_FIELDS)[number]

// A pulled row stores an empty list or text as null while the local row keeps it as is, so without this
// an empty value would count as a local edit forever and block the server's value from ever arriving.
const blank = (v: unknown): unknown => (v === "" || (Array.isArray(v) && v.length === 0) ? null : (v ?? null))
export const same = (a: unknown, b: unknown): boolean => JSON.stringify(blank(a)) === JSON.stringify(blank(b))

// A field nobody has given a value yet. A series status of "unknown" is what a new title starts with, not a choice.
const unset = (field: MergedField, v: unknown): boolean => blank(v) === null || (field === "status" && v === "unknown")

// What this device changed since the server last showed the row.
export function dirtyFields(current: SyncValues, shadow: SyncValues): MergedField[] {
    return MERGED_FIELDS.filter(field => !same(current[field], shadow[field]))
}

// A single-row patch for those changes: absent keeps, null clears. Lowering a number needs its reset
// stamp, and a status change carries its own clock. The row clock must beat the server's or the whole
// row is refused, so it is never older than the shadow's.
export function buildPatch(current: SyncItem, shadow: SyncValues, now: number): SyncItem | null {
    const fields = dirtyFields(current, shadow)
    if (fields.length === 0) return null
    const patch: Record<string, unknown> = {
        clientId: current.clientId,
        patch: true,
        clientUpdatedAt: Math.max(now, (shadow.clientUpdatedAt ?? 0) + 1)
    }
    for (const field of fields) patch[field] = current[field] ?? null
    // The account takes a chapter link only with the number it belongs to, and a new link for the same number
    // only with a newer read time, so the three go together.
    if (fields.includes("lastReadChapterNumber") || fields.includes("lastReadChapterUrl")) {
        patch["lastReadChapterNumber"] = current.lastReadChapterNumber ?? null
        patch["lastReadChapterUrl"] = current.lastReadChapterUrl ?? null
        if (typeof current.lastReadAt === "number") patch["lastReadAt"] = current.lastReadAt
    }
    // A status change must carry a stamp newer than the account's, or the account keeps its own. Reading a
    // title clears a paused or dropped status without stamping it, so such a change is stamped now. A default
    // status says it has no stamp (0): without one the account would take the patch's own clock for it.
    if (fields.includes("readingStatus")) {
        const stamp = current.readingStatusUpdatedAt
        const changedAt = isNewerStamp(stamp, shadow.readingStatusUpdatedAt) ? stamp : now
        patch["readingStatusUpdatedAt"] = isDefaultStatus(current) ? 0 : changedAt
    }
    if (fields.includes("lastReadChapterNumber") && isNewerStamp(current.progressResetAt, shadow.progressResetAt)) {
        patch["progressResetAt"] = current.progressResetAt
    }
    if (fields.includes("latestChapterNumber") && isNewerStamp(current.latestResetAt, shadow.latestResetAt)) {
        patch["latestResetAt"] = current.latestResetAt
    }
    return patch as unknown as SyncItem
}

// What the account holds once it takes this row, added to what it was last known to hold: a push whose answer never
// arrives may still have been taken, and a value cleared here after it is then a real clear.
export function withSentValues(lastSeen: SyncValues | undefined, sent: SyncItem): SyncValues {
    const values = Object.entries(sent).filter(([field, value]) => !unset(field as MergedField, value))
    return { ...lastSeen, ...Object.fromEntries(values) }
}

export const isNewerStamp = (mine: number | null | undefined, theirs: number | null | undefined): boolean =>
    typeof mine === "number" && mine > (theirs ?? 0)

// Notes from two copies of a title, written apart. Text one already holds is not repeated: a copy often carries
// what the other took from it before.
export function joinNotes(first: string, second: string): string {
    const holds = (note: string, part: string) => `\n\n${note}\n\n`.includes(`\n\n${part}\n\n`)
    if (holds(first, second)) return first
    if (holds(second, first)) return second
    return `${first}\n\n${second}`
}

// Fields a reader sets by hand on a title.
export const READER_FIELDS = [
    "readingStatus",
    "rating",
    "notes",
    "onHold",
    "manualTracking",
    "nsfw",
    "pageWidthPct",
    "readingDirection",
    "pageFit",
    "noGapContinuous",
    "continuousScroll",
    "readerTheme"
] as const satisfies ReadonlyArray<MergedField>

// A second copy of a title, pulled under another id, folds into the row here: a site read before it was added
// comes back under its detected id on a device that has added it. Where both hold a value, the copy changed
// later keeps it, as the newer row would in a pull, and a value changed or cleared here since the account last
// showed the row stays. Reading status compares its own clocks. Notes are not decided here: the merge joins
// them, since the copy is removed from the account once it folds in and its text would be lost everywhere.
// Returns the value each field should end with where it differs from what the merge keeps; undefined clears.
export function laterCopyValues(
    here: SyncValues,
    shadow: SyncValues | undefined,
    copy: SyncValues,
    hereUpdatedAt: number
): SyncValues {
    const out: Record<string, unknown> = {}
    const hereClock = shadow ? (shadow.clientUpdatedAt ?? 0) : hereUpdatedAt
    const copyLater = (copy.clientUpdatedAt ?? 0) > hereClock
    for (const field of READER_FIELDS) {
        if (field === "notes") continue
        const mine = here[field]
        const theirs = copy[field]
        if (blank(theirs) === null || same(mine, theirs)) continue
        if (field === "readingStatus") {
            const myStamp = here.readingStatusUpdatedAt ?? 0
            const theirStamp = copy.readingStatusUpdatedAt ?? 0
            if (myStamp !== theirStamp) {
                out[field] = theirStamp > myStamp ? theirs : (mine ?? undefined)
                if (theirStamp > myStamp) out["readingStatusUpdatedAt"] = theirStamp
                continue
            }
            if (isDefaultStatus(here) || (isDefaultStatus(copy) && blank(mine) !== null)) {
                out[field] = isDefaultStatus(copy) ? mine : theirs
                continue
            }
        }
        const editedHere = shadow !== undefined && !same(mine, shadow[field])
        if (blank(mine) === null) {
            // The merge fills an empty field from the copy; a clear made here since the last sync stays.
            if (editedHere) out[field] = undefined
            continue
        }
        out[field] = copyLater && !editedHere ? theirs : mine
    }
    return out as SyncValues
}

export type PullMerge = {
    // Fields to write locally. null means clear.
    changes: SyncValues
    // Fields kept as local edits, which the next push sends.
    kept: MergedField[]
}

// What is known about a title that has no shadow.
export type FirstMeeting = {
    // What the account was last known to hold, from a shadow that no longer tells edits apart.
    lastSeen?: SyncValues | undefined
    // The title was added here after the last sync, and the account has neither shown it nor been sent it.
    addedHere?: boolean
}

// Whether a field of a title without a shadow counts as a local edit. Between two values the newer row wins. An
// empty field is a clear only where a value is known to have been: a device that just added the title, or the one
// that added it elsewhere, never set the field, so its emptiness must not erase what the other one holds.
function firstMeetingEdit(
    field: MergedField,
    local: SyncValues,
    remote: SyncValues,
    remoteIsNewer: boolean,
    { lastSeen, addedHere = false }: FirstMeeting
): boolean {
    // Manual tracking says a title has no site to check. On a title that has one, no flag is the answer, so between
    // two sources an empty flag stays a value like any other.
    const decidedBySource = field === "manualTracking" && !!remote.sourceId && !same(local.sourceId, remote.sourceId)
    if (!decidedBySource) {
        if (unset(field, local[field])) return !remoteIsNewer && !unset(field, lastSeen?.[field])
        if (addedHere && unset(field, remote[field])) return true
    }
    return !remoteIsNewer
}

// Merges a pulled row into the local one. With no shadow (first sync on this version, or a row this
// device has never seen from the server) there is no telling edits apart, so `met` decides each field.
export function mergePulled(
    local: SyncValues,
    shadow: SyncValues | undefined,
    remote: SyncValues,
    localUpdatedAt: number,
    met: FirstMeeting = {}
): PullMerge {
    const changes: Record<string, unknown> = {}
    const kept: MergedField[] = []
    const remoteIsNewer = (remote.clientUpdatedAt ?? 0) > localUpdatedAt

    for (const field of MERGED_FIELDS) {
        if (!(field in remote) || same(local[field], remote[field])) continue
        const isLocalEdit = shadow
            ? !same(local[field], shadow[field])
            : firstMeetingEdit(field, local, remote, remoteIsNewer, met)
        if (isLocalEdit) kept.push(field)
        else changes[field] = remote[field] ?? null
    }

    applyProgressRule(local, remote, changes, kept)
    applyChapterLinkRule(local, remote, changes, kept)
    applyLatestRule(local, remote, changes, kept)
    applyStatusRule(local, shadow, remote, changes, kept)
    return { changes: changes as SyncValues, kept }
}

function take(changes: Record<string, unknown>, kept: MergedField[], field: MergedField, value: unknown): void {
    changes[field] = value ?? null
    const at = kept.indexOf(field)
    if (at >= 0) kept.splice(at, 1)
}

function keep(changes: Record<string, unknown>, kept: MergedField[], field: MergedField): void {
    delete changes[field]
    if (!kept.includes(field)) kept.push(field)
}

// Progress only rises, unless one side carries a reset newer than the other's. A reset wins only over reading
// done before it: a chapter read after the reset, on either side, is kept and rises as usual.
function applyProgressRule(
    local: SyncValues,
    remote: SyncValues,
    changes: Record<string, unknown>,
    kept: MergedField[]
): void {
    const field = "lastReadChapterNumber"
    const mine = local[field]
    const theirs = remote[field]
    const readSince = (side: SyncValues, resetAt: number | null | undefined) =>
        typeof side.lastReadAt === "number" && side.lastReadAt > (resetAt ?? 0)
    if (isNewerStamp(remote.progressResetAt, local.progressResetAt) && !readSince(local, remote.progressResetAt)) {
        take(changes, kept, field, theirs)
        take(changes, kept, "lastReadAt", remote.lastReadAt)
        return
    }
    if (isNewerStamp(local.progressResetAt, remote.progressResetAt) && !readSince(remote, local.progressResetAt)) {
        keep(changes, kept, field)
        keep(changes, kept, "lastReadAt")
        return
    }
    if (typeof mine === "number" && (typeof theirs !== "number" || theirs < mine)) {
        keep(changes, kept, field)
    } else if (typeof theirs === "number" && (typeof mine !== "number" || theirs > mine)) {
        take(changes, kept, field, theirs)
    }
    const myTime = local.lastReadAt
    const theirTime = remote.lastReadAt
    if (typeof myTime === "number" && (typeof theirTime !== "number" || theirTime < myTime)) {
        keep(changes, kept, "lastReadAt")
    } else if (typeof theirTime === "number" && (typeof myTime !== "number" || theirTime > myTime)) {
        take(changes, kept, "lastReadAt", theirTime)
    }
}

// The chapter link follows the number it belongs to: a number taken from the account brings its link (or none),
// and a number kept here keeps this device's. For the same number, a link fills a missing one, and between two
// links (two sites of one series) the later read wins.
function applyChapterLinkRule(
    local: SyncValues,
    remote: SyncValues,
    changes: Record<string, unknown>,
    kept: MergedField[]
): void {
    const field = "lastReadChapterUrl"
    if (!(field in remote)) {
        delete changes[field]
        return
    }
    const mine = local[field] ?? null
    const theirs = remote[field] ?? null
    if ("lastReadChapterNumber" in changes) {
        if (!same(mine, theirs)) take(changes, kept, field, theirs)
        else delete changes[field]
        return
    }
    if (same(mine, theirs)) return
    if (kept.includes("lastReadChapterNumber") || theirs === null) {
        keep(changes, kept, field)
    } else if (mine === null) {
        take(changes, kept, field, theirs)
    } else {
        const myTime = local.lastReadAt ?? 0
        const theirTime = remote.lastReadAt ?? 0
        if (theirTime > myTime) take(changes, kept, field, theirs)
        else if (myTime > theirTime) keep(changes, kept, field)
    }
}

// Which side's newest known chapter wins by the rule below: "remote", "local", or undefined when they agree.
// Merges of two copies of a title use it too, so a merge and a pull never disagree.
type LatestValues = { latestChapterNumber?: number | null | undefined; latestResetAt?: number | null | undefined }

export function latestRuleSide(local: LatestValues, remote: LatestValues): "local" | "remote" | undefined {
    const changes: Record<string, unknown> = {}
    const kept: MergedField[] = []
    const values = (side: LatestValues) =>
        ({ latestChapterNumber: side.latestChapterNumber, latestResetAt: side.latestResetAt }) as SyncValues
    applyLatestRule(values(local), values(remote), changes, kept)
    if ("latestChapterNumber" in changes) return "remote"
    return kept.includes("latestChapterNumber") ? "local" : undefined
}

// Same shape for the newest known chapter, with its own reset stamp for repairs and update checks.
function applyLatestRule(
    local: SyncValues,
    remote: SyncValues,
    changes: Record<string, unknown>,
    kept: MergedField[]
): void {
    const field = "latestChapterNumber"
    const mine = local[field]
    const theirs = remote[field]
    if (isNewerStamp(remote.latestResetAt, local.latestResetAt)) {
        take(changes, kept, field, theirs)
    } else if (isNewerStamp(local.latestResetAt, remote.latestResetAt)) {
        keep(changes, kept, field)
    } else if (typeof mine === "number" && (typeof theirs !== "number" || theirs < mine)) {
        keep(changes, kept, field)
    } else if (typeof theirs === "number" && (typeof mine !== "number" || theirs > mine)) {
        take(changes, kept, field, theirs)
    }
}

// Reading status has its own clock, so the newest change wins whichever way the row clocks fall. Between two
// without one, a default status yields to the other's, whichever row is newer. The account gives up a status with a
// clock only when the title was removed and added again, so a default status coming after one replaces it here too,
// clock and all, unless the reader set the status here since.
function applyStatusRule(
    local: SyncValues,
    shadow: SyncValues | undefined,
    remote: SyncValues,
    changes: Record<string, unknown>,
    kept: MergedField[]
): void {
    const mine = local.readingStatusUpdatedAt ?? 0
    const theirs = remote.readingStatusUpdatedAt ?? 0
    if (same(local.readingStatus, remote.readingStatus)) return
    if (mine > 0 && mine === shadow?.readingStatusUpdatedAt && isDefaultStatus(remote)) {
        take(changes, kept, "readingStatus", remote.readingStatus)
        changes["readingStatusUpdatedAt"] = null
        return
    }
    const bothSet = blank(local.readingStatus) !== null && blank(remote.readingStatus) !== null
    if (theirs > mine || (bothSet && mine === theirs && isDefaultStatus(local))) {
        take(changes, kept, "readingStatus", remote.readingStatus)
    } else if (mine > theirs || (bothSet && isDefaultStatus(remote))) {
        keep(changes, kept, "readingStatus")
    }
}
