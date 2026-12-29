import { isDefaultStatus } from "../../core/repositories/title-fields"
import { ACT_FIELDS, latestPlaced, VALUE_ACTS, type ValueAct } from "../../core/repositories/act-times"
import type { AccountClocks, SentTimes, SyncItem } from "./account"
import { actOf, laterSide, timesToSend } from "./act-rules"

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

// Fields the extension looks up by itself. The reader sets none of them alone, and a lookup never moves the row
// clock while an edit of the reader's does (a merge fills them too). So a patch of only these, on a row not edited
// since the account last showed it, is no reason to keep a title the reader removed on another device. It counts as
// the moment after what the account last showed: a removal made since is newer. If the account moved on instead,
// the patch is refused and sent again after its row.
const FOUND_FIELDS: ReadonlySet<MergedField> = new Set<MergedField>(["coverUrl", "genres", "status", "anilistId"])

// A single-row patch for those changes: absent keeps, null clears. Lowering a number needs its reset
// stamp, and a status change carries its own clock. The row clock must beat the server's or the whole
// row is refused, so it is never older than the shadow's.
// `joinedName`: the name was cut here to match another title of the series (see joinCutNames), which counts as found.
// `acts`: when the reader gave each value, for an account that keeps those times. It gets the time of a value it shows
// already too, when that was given here again since. `isBehind`: the clock here is, by more than a minute.
export function buildPatch(
    current: SyncItem,
    shadow: KnownAccount,
    now: number,
    {
        joinedName = false,
        acts,
        isBehind = false
    }: { joinedName?: boolean; acts?: SentTimes | undefined; isBehind?: boolean } = {}
): SyncItem | null {
    const fields = dirtyFields(current, shadow)
    // Set again to what the account shows, also after another one that it never heard of: only the time is new, and that
    // decides which device's change is the last one.
    const isSetAgain = isNewerStamp(current.readingStatusUpdatedAt, shadow.readingStatusUpdatedAt)
    if (isSetAgain && !fields.includes("readingStatus")) fields.push("readingStatus")
    const changed = new Set(fields.map(actOf).filter(key => key !== undefined))
    const states = (key: ValueAct) => changed.has(key) || (acts?.[key] ?? -1) > (shadow.at?.[key] ?? -1)
    const at = acts && timesToSend(acts, { ...shadow.at, placed: latestPlaced(shadow) }, changed, states)
    if (fields.length === 0 && !at) return null
    // Later than what the account holds for that clock, or it counts for nothing there.
    const after = (at: number, clock: keyof AccountClocks) =>
        Math.max(at, (shadow[clock] ?? 0) + 1, (shadow.accountClocks?.[clock] ?? 0) + 1)
    // An account that keeps those times takes any reset later than when it got the one it holds, and that a clock here that
    // is not behind gives. A time that has not come yet it would cut to its own, to a new one each time it is sent.
    const resetSince = (at: number, clock: (typeof STAMPS)["lastReadChapterNumber" | "latestChapterNumber"]) =>
        acts && !isBehind ? at : after(at, clock)
    const shown = shadow.clientUpdatedAt ?? 0
    const isFound = (field: MergedField): boolean =>
        FOUND_FIELDS.has(field) || (joinedName && (field === "title" || field === "normalizedTitle"))
    const found = current.clientUpdatedAt <= shown && fields.every(isFound)
    const patch: Record<string, unknown> = {
        clientId: current.clientId,
        patch: true,
        clientUpdatedAt: after(found ? 0 : now, "clientUpdatedAt")
    }
    for (const field of fields) patch[field] = current[field] ?? null
    if (at) {
        patch["at"] = at
        const dated = VALUE_ACTS.filter(key => at[key] !== undefined)
        for (const field of dated.flatMap(key => [...ACT_FIELDS[key]])) patch[field] = current[field] ?? null
    }
    // The account takes a name only together with its plain form, which a change of capitals leaves as it was.
    if (fields.includes("title") || fields.includes("normalizedTitle")) {
        patch["title"] = current.title
        patch["normalizedTitle"] = current.normalizedTitle
    }
    // The account takes a chapter link only with the number it belongs to, and a new link for the same number
    // only with a newer read time, so the three go together.
    if (fields.includes("lastReadChapterNumber") || fields.includes("lastReadChapterUrl")) {
        patch["lastReadChapterNumber"] = current.lastReadChapterNumber ?? null
        patch["lastReadChapterUrl"] = current.lastReadChapterUrl ?? null
        // Read since the reset the account shows, so the time says so even where that reset has not come yet.
        if (typeof current.lastReadAt === "number") {
            patch["lastReadAt"] = shadow.accountClocks?.progressResetAt
                ? after(current.lastReadAt, "progressResetAt")
                : current.lastReadAt
        }
    }
    // A status change must carry a stamp newer than the account's, or the account keeps its own. Reading a
    // title clears a paused or dropped status without stamping it, so such a change is stamped now. A default
    // status says it has no stamp (0): without one the account would take the patch's own clock for it.
    if (fields.includes("readingStatus")) {
        const stamp = current.readingStatusUpdatedAt
        const changedAt = after(
            isNewerStamp(stamp, shadow.readingStatusUpdatedAt) ? stamp! : now,
            "readingStatusUpdatedAt"
        )
        patch["readingStatusUpdatedAt"] = isDefaultStatus(current) ? 0 : changedAt
    }
    if (fields.includes("lastReadChapterNumber") && isNewerStamp(current.progressResetAt, shadow.progressResetAt)) {
        patch["progressResetAt"] = resetSince(current.progressResetAt!, "progressResetAt")
    }
    if (fields.includes("latestChapterNumber") && isNewerStamp(current.latestResetAt, shadow.latestResetAt)) {
        patch["latestResetAt"] = resetSince(current.latestResetAt!, "latestResetAt")
    }
    return patch as unknown as SyncItem
}

export const isNewerStamp = (mine: number | null | undefined, theirs: number | null | undefined): boolean =>
    typeof mine === "number" && mine > (theirs ?? 0)

// Notes from two copies of a title, written apart. A paragraph the first already holds is not repeated: a copy often
// carries what the other took from it before.
export function joinNotes(first: string, second: string): string {
    if (`\n\n${second}\n\n`.includes(`\n\n${first}\n\n`)) return second
    const held = first.split("\n\n")
    return [first, ...second.split("\n\n").filter(part => !held.includes(part))].join("\n\n")
}

// The longest note and tag the account takes, and how many tags of one title. One that keeps the time of every value
// takes a longer note.
const NOTE_LIMIT = 5000
const DATED_NOTE_LIMIT = 20_000
const noteLimit = (values: SyncValues | undefined): number => (values?.at ? DATED_NOTE_LIMIT : NOTE_LIMIT)
const TAG_LIMIT = 100

// The account refuses such a note, or all the tags, so the reader has them on this device only: whatever it shows
// instead is no later version of them.
function isOnlyHere(field: MergedField, value: unknown, known: KnownAccount | undefined): boolean {
    const isTooLong =
        field === "notes"
            ? typeof value === "string" && value.length > noteLimit(known)
            : field === "categories" &&
              Array.isArray(value) &&
              (value.length > TAG_LIMIT || value.some(tag => tag.length > TAG_LIMIT))
    return isTooLong && !same(value, known?.[field])
}

// The notes of a title that got one on two devices before either saw the other's, so none is an edit of another. In
// one order whichever device joins them. Nothing when an earlier note is known, and nothing longer than the account
// takes: then the later one stands.
function notesWrittenApart(
    { notes: mine }: SyncValues,
    known: KnownAccount | undefined,
    { notes: theirs }: SyncValues,
    limit = noteLimit(known)
): string | undefined {
    if (!mine || !theirs || mine === theirs || known?.notes || known?.sent?.notes) return undefined
    const [first, second] = [mine, theirs].sort() as [string, string]
    const joined = joinNotes(first, second)
    return joined.length <= limit ? joined : undefined
}

// The note of a title that moved to another id here, once the account shows its old id again, or the new one from a
// device that moved it too: a change on either side since the account last showed the old one (`was`) stands, and of two
// changes neither is lost. Of two that are too long together `mine` stands while the account holds the other. When both
// are only `here`, the account may hold neither, so they are joined all the same and stay on this device.
export function noteAfterMove(
    mine: string | null = null,
    was: KnownAccount | undefined,
    theirs: string | null = null,
    { here = false } = {}
): string | null {
    if (same(theirs, was?.notes) || wasSent(was, "notes", theirs)) return mine
    if (same(mine, was?.notes)) return theirs
    if (here && mine && theirs) return joinNotes(...([mine, theirs].sort() as [string, string]))
    return notesWrittenApart({ notes: mine }, undefined, { notes: theirs }, noteLimit(was)) ?? (mine || theirs)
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
        if (same(mine, theirs)) continue
        const side = copy.at && field !== "readingStatus" ? laterSide(field, here, undefined, copy) : undefined
        if (side) {
            out[field] = (side === "mine" ? mine : theirs) ?? undefined
            continue
        }
        if (blank(theirs) === null) continue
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

// The tags of two copies of a title, told apart one by one: one put on either copy since both had the `known` ones stays,
// and one taken off either goes. The order is the account's.
function joinTags(
    { categories: mine }: SyncValues,
    { categories: theirs }: SyncValues,
    known: readonly string[]
): string[] {
    const [here, there, before] = [new Set(mine), new Set(theirs), new Set(known)]
    return [...new Set([...there, ...here])].filter(tag => (here.has(tag) && there.has(tag)) || !before.has(tag))
}

// A title the account shows under another id now: `moved` is the copy left here under the old one, `known` what the
// account last showed of it, `here` the copy under the new id and `shown` what the account showed of that one. Answers
// the reader's values that stand. An edit of `moved` the account has not seen counts, a value the account knew already
// does not, and an unsent edit of `here` stays. On `nowhere` a title has no manual tracking of its own to give.
export function movedCopyValues(
    moved: { values: SyncValues; known: KnownAccount | undefined; updatedAt: number; fromFile: boolean },
    here: { values: SyncValues; shown: SyncValues | undefined; updatedAt: number },
    { nowhere }: { nowhere: boolean }
): SyncValues {
    // A stored row leaves out what it does not hold; the account's says it is empty.
    const pulled: SyncValues = Object.assign(
        Object.fromEntries(MERGED_FIELDS.map(field => [field, null])),
        here.values,
        { clientUpdatedAt: here.shown?.clientUpdatedAt ?? here.updatedAt }
    )
    const { changes, kept } = mergePulled(moved.values, moved.known, pulled, moved.updatedAt, {
        fromFile: moved.fromFile,
        apart: true
    })
    const out: Record<string, unknown> = {}
    for (const field of [...READER_FIELDS, "categories"] as const) {
        const [theirs, mine] = [moved.values[field], here.values[field]]
        // A status has its own clock, and tags and notes are told apart by more, which has decided already.
        const isDecided = field === "readingStatus" || field === "categories" || field === "notes" || !!pulled.at
        const editedHere = !isDecided && here.shown !== undefined && !same(mine, here.shown[field])
        const gives = kept.includes(field) && !(nowhere && field === "manualTracking")
        if (editedHere) out[field] = mine
        else if (gives) out[field] = theirs
        else out[field] = field in changes ? changes[field] : mine
    }
    if (!moved.fromFile) {
        out["notes"] = noteAfterMove(moved.values.notes, moved.known, here.values.notes, { here: true })
    }
    const { readingStatusUpdatedAt } = kept.includes("readingStatus") ? moved.values : here.values
    return { ...out, readingStatusUpdatedAt } as SyncValues
}

export type PullMerge = {
    // Fields to write locally. null means clear.
    changes: SyncValues
    // Fields kept as local edits, which the next push sends.
    kept: MergedField[]
}

// What this device knows the account to hold for a title: the values it last showed, and those of a push it has not
// answered, which it may or may not have taken. `outdated` until the account shows the title again, and why:
// "relinked" when the link is new, so the title may be gone from the account; "rewritten" when the library here was
// replaced since (a restore or import), or the title has only been sent, so the values no longer say what was
// changed here, only what the account held. They still do for the `intact` fields, which the rewrite left as they were.
// `relinked` when the link is new as well. `restoredNote` is the note a restore put back in place of a later one.
export type KnownAccount = SyncValues & {
    sent?: SyncValues
    outdated?: "relinked" | "rewritten"
    intact?: readonly MergedField[]
    relinked?: true
    restoredNote?: string | null
    // When the title was placed, as far as the account was told: it may show an earlier time than that.
    placed?: number
}

// The note here as the reader left it. One a restore put back is no change of theirs until they write in it, so it
// counts as the one the account last showed.
export function ownNote(notes: string | null | undefined, known: KnownAccount | undefined): string | null {
    const isPutBack = known?.restoredNote !== undefined && same(notes, known.restoredNote)
    return (isPutBack && !isOnlyHere("notes", notes, known) ? known.notes : notes) || null
}

// Whether the account shows what a push of this device held whose answer never came.
const wasSent = (known: KnownAccount | undefined, field: MergedField, value: unknown): boolean =>
    !!known?.sent && field in known.sent && same(value, known.sent[field])

// Whether a difference in a field is this device's edit rather than the account's. The side that still holds what
// the account is known to hold did not change, so the other one's value stands: an account showing what was last
// sent to it has no edit of its own, and a value here that the account once showed is no edit here. Known to hold
// nothing, or not known at all, counts as empty, so an empty field never erases a value unless the account is known
// to have held one. Where the known values cannot tell the two sides apart, the newer row wins.
function isLocalEdit(
    field: MergedField,
    local: SyncValues,
    known: KnownAccount | undefined,
    remote: SyncValues,
    localUpdatedAt: number,
    remoteIsNewer: boolean
): boolean {
    if (isOnlyHere(field, local[field], known) || wasSent(known, field, remote[field])) return true
    if (known && (known.outdated !== "rewritten" || known.intact?.includes(field))) {
        const editedHere = !same(local[field], known[field])
        // Edits made while signed out are pushed late, so one made since on another device may be the newer.
        const editedThere = (known.relinked || known.outdated === "relinked") && !same(remote[field], known[field])
        return editedHere && !(editedThere && remoteIsNewer)
    }
    // A row put back from before the account last showed the title was not edited since: what differs is the old
    // value, also where the account is now empty because it was cleared.
    if (known?.clientUpdatedAt !== undefined && localUpdatedAt <= known.clientUpdatedAt) {
        return !same(local[field], known[field]) && !remoteIsNewer
    }
    // Manual tracking says a title has no site to check. On a title that has one, no flag is the answer, so between
    // two sources an empty flag stays a value like any other.
    const decidedBySource = field === "manualTracking" && !!remote.sourceId && !same(local.sourceId, remote.sourceId)
    if (!decidedBySource) {
        const empty = unset(field, known?.[field])
        if (empty ? unset(field, local[field]) : same(local[field], known?.[field])) return false
        if (empty && unset(field, remote[field])) return true
    }
    return !remoteIsNewer
}

const STAMPS = {
    readingStatus: "readingStatusUpdatedAt",
    lastReadChapterNumber: "progressResetAt",
    latestChapterNumber: "latestResetAt"
} as const

// What else tells where the values here come from. `fromFile`: a library file or restore point gave the note, so it may be
// an earlier version of the account's. `before`: the account's note under the id this title moved from here. `apart`: the
// two are copies of one title that had different ids, and `known` is what the account last showed of the one that moved.
// Where both changed after that, the later value stands. `isBack`: a file or restore point brought the title. `isOlder`: it
// came here from another id, so its tags may be earlier ones of the account's too.
export type ValueHistory = {
    fromFile?: boolean
    before?: string | null | undefined
    apart?: boolean
    isBack?: boolean
    isOlder?: boolean
}

// Merges a pulled row into the local one.
export function mergePulled(
    local: SyncValues,
    shown: KnownAccount | undefined,
    pulled: SyncValues,
    localUpdatedAt: number,
    { fromFile = false, before, apart = false, isBack = false, isOlder = false }: ValueHistory = {}
): PullMerge {
    const known = apart && shown ? { ...shown, outdated: shown.outdated ?? ("relinked" as const) } : shown
    // A stamp that has not come yet would beat every edit made here until it has. For a value the account showed
    // before, the stamp is the one known from then.
    const remote = { ...pulled }
    if (known && !known.outdated) {
        for (const field of ["readingStatus", "lastReadChapterNumber", "latestChapterNumber"] as const) {
            const stamp = STAMPS[field]
            if (pulled.accountClocks?.[stamp] && same(known[field], pulled[field])) remote[stamp] = known[stamp] ?? null
        }
    }
    const changes: Record<string, unknown> = {}
    const kept: MergedField[] = []
    const remoteIsNewer = (remote.clientUpdatedAt ?? 0) > localUpdatedAt
    const movedNote: KnownAccount | undefined =
        apart || (before && known?.notes === undefined)
            ? { ...known, notes: known?.notes ?? before ?? null, outdated: "relinked" }
            : undefined

    for (const field of MERGED_FIELDS) {
        if (!(field in remote) || same(local[field], remote[field])) continue
        const held = field === "notes" ? (movedNote ?? known) : known
        const key = remote.at && !isOnlyHere(field, local[field], { ...held, at: remote.at }) ? actOf(field) : undefined
        const side = key && laterSide(key, local, held, remote)
        if (side === "mine") kept.push(field)
        else if (side === "theirs") changes[field] = remote[field] ?? null
        else if (isLocalEdit(field, local, held, remote, localUpdatedAt, remoteIsNewer)) kept.push(field)
        else changes[field] = remote[field] ?? null
    }

    const notes = fromFile
        ? undefined
        : movedNote
          ? noteAfterMove(local.notes, movedNote, remote.notes)
          : notesWrittenApart(local, known, remote, noteLimit(remote))
    if (notes === local.notes && notes !== undefined) keep(changes, kept, "notes")
    else if (notes !== undefined) take(changes, kept, "notes", notes)
    // Tags put on before either device saw the other's are no change of them, as with notes. Those put back here, or sent
    // without an answer, can be earlier ones of the account's: where it has only some of them, the others were taken off.
    // Where it has others, a tag taken off cannot be told from one it never had, so it comes back beside them.
    const isUntagged = blank(known?.categories) === null
    const sent = known?.sent?.categories
    const isPutBack = fromFile || isBack || known?.outdated === "rewritten" || !!sent
    const hasOthers =
        !!local.categories?.length &&
        !!remote.categories?.some(tag => !local.categories!.includes(tag) && !sent?.includes(tag)) &&
        !isOnlyHere("categories", local.categories, known)
    if (apart || (isUntagged && !isOlder && (!isPutBack || hasOthers))) {
        applyTagRule(local, known, remote, changes, kept)
    }
    applyProgressRule(local, remote, changes, kept)
    applyChapterLinkRule(local, remote, changes, kept)
    applyLatestRule(local, remote, changes, kept)
    applyStatusRule(local, known, remote, changes, kept)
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

// Of two copies of a title each may have got tags of its own. What a restore put back does not say which tags changed
// here: then those of the later copy count as added.
function applyTagRule(
    local: SyncValues,
    known: KnownAccount | undefined,
    remote: SyncValues,
    changes: Record<string, unknown>,
    kept: MergedField[]
): void {
    const field = "categories"
    if (same(local[field], remote[field])) return
    const isTold = !known?.[field]?.length || known.outdated !== "rewritten" || known.intact?.includes(field)
    if (!isTold && !kept.includes(field)) return
    // One sent without an answer that the account has now did arrive, so where it is missing here it was taken off since.
    const arrived = known?.sent?.[field]?.filter(tag => remote[field]?.includes(tag)) ?? []
    const tags = joinTags(local, remote, [...((isTold && known?.[field]) || []), ...arrived])
    if (same(tags, local[field])) keep(changes, kept, field)
    else take(changes, kept, field, tags.length > 0 ? tags : null)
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
