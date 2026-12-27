import { ACT_FIELDS, actValue, isEmptyValue, VALUE_ACTS, type ValueAct } from "../../core/repositories/act-times"
import type { LibraryManga } from "../../core/db/database"
import type { Removed, SentTimes, SyncItem } from "./account"
import type { KnownAccount, SyncValues } from "./sync-merge"

// With an account that keeps a time for every value: which of two values stands, and whether a title outlives its
// removal. The last thing the reader did decides, not the device that was synced last. Pure, as sync-merge is.

const ACT_OF: ReadonlyMap<string, ValueAct> = new Map(
    VALUE_ACTS.flatMap(key => ACT_FIELDS[key].map(field => [field, key] as const))
)
export const actOf = (field: string): ValueAct | undefined => ACT_OF.get(field)

const text = (key: ValueAct, row: object): string => JSON.stringify(actValue(key, row))
const isEmptyAct = (key: ValueAct, row: object): boolean =>
    ACT_FIELDS[key].every(field => isEmptyValue((row as Values)[field]))
type Values = { readonly [field: string]: unknown }

// Of two values given at the same moment, whether the first stands, as the account has it.
function outranks(key: ValueAct, a: object, b: object): boolean {
    const [isEmpty, isOtherEmpty] = [isEmptyAct(key, a), isEmptyAct(key, b)]
    return isEmpty === isOtherEmpty ? text(key, a) > text(key, b) : isOtherEmpty
}

export function isLaterAct(key: ValueAct, a: object, at: number, b: object, other: number): boolean {
    return at === other ? outranks(key, a, b) : at > other
}

const latest = (...times: (number | undefined)[]): number | undefined => {
    const known = times.filter(time => time !== undefined)
    return known.length > 0 ? Math.max(...known) : undefined
}

// Whether a value is another one than the account last showed, or was given again since.
function isNews(key: ValueAct, row: object, at: number | undefined, known: KnownAccount | undefined): boolean {
    if (!known || !ACT_FIELDS[key].some(field => field in known)) return true
    return text(key, row) !== text(key, known) || (at !== undefined && at > (known.at?.[key] ?? 0))
}

// Which side's value of an act stands where the two differ, or undefined when no time tells. A side that still has what
// the account last showed changed nothing. A value without a time gives way to one with. Whether a clear takes one away
// is told by what the account showed before, as for two values without a time.
export function laterSide(
    key: ValueAct,
    mine: SyncValues,
    known: KnownAccount | undefined,
    theirs: SyncValues
): "mine" | "theirs" | undefined {
    const [at, other] = [mine.at?.[key], theirs.at?.[key]]
    if (!isNews(key, mine, at, known)) return "theirs"
    if (at === undefined) return other === undefined || isEmptyAct(key, theirs) ? undefined : "theirs"
    if (other === undefined || (known && !known.outdated && !isNews(key, theirs, other, known))) return "mine"
    return isLaterAct(key, mine, at, theirs, other) ? "mine" : "theirs"
}

// The times that go with the values after a merge, for the row here, as key paths. A value made of both is later than
// both.
export function timesAfter(
    mine: SyncValues,
    theirs: SyncValues,
    after: SyncValues
): Record<string, number | undefined> {
    const times: Record<string, number | undefined> = {}
    for (const key of VALUE_ACTS) {
        const [at, other] = [mine.at?.[key], theirs.at?.[key]]
        const [isMine, isTheirs] = [text(key, after) === text(key, mine), text(key, after) === text(key, theirs)]
        const both = latest(at, other)
        const time = isMine ? (isTheirs ? both : at) : isTheirs ? other : both === undefined ? undefined : both + 1
        if (time !== at) times[`actedAt.${key}`] = time
    }
    return times
}

const defined = (times: { readonly [key: string]: number | undefined }): SentTimes =>
    Object.fromEntries(Object.entries(times).filter(([, time]) => time !== undefined))

// When the reader did what this title holds. One the account never showed was placed here when it was added.
export function actsOn(manga: LibraryManga, wasShown: boolean): SentTimes {
    return defined({
        ...manga.actedAt,
        source: latest(manga.actedAt?.source, manga.sourceRestoredAt),
        placed: manga.placedAt ?? (wasShown ? undefined : manga.addedAt)
    })
}

export const latestActs = (a: SentTimes, b: SentTimes = {}): SentTimes =>
    defined(
        Object.fromEntries(
            [...new Set([...Object.keys(a), ...Object.keys(b)])].map(key => [
                key,
                latest(a[key as keyof SentTimes], b[key as keyof SentTimes])
            ])
        )
    )

// A value that was changed here before its time was kept, and that the account has not seen, was given by the last change
// of the title at the latest.
export function unsentActs(row: SyncItem, acts: SentTimes, shown: SyncValues): SentTimes {
    const undated = VALUE_ACTS.filter(key => acts[key] === undefined && text(key, row) !== text(key, shown))
    return { ...acts, ...Object.fromEntries(undated.map(key => [key, row.clientUpdatedAt])) }
}

type ReadTimes = Pick<SyncItem, "lastReadAt" | "readingStatusUpdatedAt" | "progressResetAt">

// Whether a title stays although it was removed. Any act since the removal keeps it, and so does a title joined into it
// that the remover did not know of. A cleared library, and an id a title moved from, only keep what was put there after.
export function outlives(acts: SentTimes, row: ReadTimes, { at, why, seenJoined = 0 }: Removed): boolean {
    const placed = Math.max(acts.placed ?? 0, acts.joined ?? 0)
    if (why === "clear") return placed >= at
    if (why === "moved") return placed > at
    const since = [...Object.values(acts), row.lastReadAt, row.readingStatusUpdatedAt, row.progressResetAt]
    return (acts.joined ?? 0) > seenJoined || since.some(time => typeof time === "number" && time >= at)
}

// The times that go with a changed row. `states` answers whether the row gives a value: a time never goes without it.
// One given here since the account showed another is later than that one, whatever this device's clock says.
export function timesToSend(
    acts: SentTimes,
    shown: SentTimes | undefined,
    changed: ReadonlySet<ValueAct>,
    states: (key: ValueAct) => boolean
): SentTimes | undefined {
    const at: Record<string, number> = {}
    for (const key of VALUE_ACTS) {
        const time = acts[key]
        if (time !== undefined && states(key))
            at[key] = changed.has(key) ? Math.max(time, (shown?.[key] ?? -1) + 1) : time
    }
    for (const key of ["read", "joined", "placed"] as const) {
        if (acts[key] !== undefined && acts[key] > (shown?.[key] ?? -1)) at[key] = acts[key]
    }
    return Object.keys(at).length > 0 ? at : undefined
}

export function parseTimes(raw: unknown): SentTimes {
    if (!raw || typeof raw !== "object") return {}
    return Object.fromEntries(Object.entries(raw).filter(([, time]) => isTime(time)))
}

const isTime = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0

export function parseRemoved(raw: unknown): Removed | undefined {
    const { at, why, to, seen, seenJoined } = (raw ?? {}) as { readonly [key in keyof Removed]?: unknown }
    if (!isTime(at) || (why !== "reader" && why !== "clear" && why !== "moved")) return undefined
    if (why === "moved" && (typeof to !== "string" || to === "")) return undefined
    return {
        at,
        why,
        ...(typeof to === "string" ? { to } : {}),
        ...(isTime(seen) ? { seen } : {}),
        ...(isTime(seenJoined) ? { seenJoined } : {})
    }
}
