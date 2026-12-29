import type { LibraryManga } from "../db/database"

// When the reader last gave a title each of its values, kept from now on for an account that asks for it: there the
// later act wins, whichever device was synced first. A value found or filled in without the reader has no time. The
// status and the chapters have times of their own.
export const ACT_FIELDS = {
    rating: ["rating"],
    notes: ["notes"],
    categories: ["categories"],
    onHold: ["onHold"],
    manualTracking: ["manualTracking"],
    nsfw: ["nsfw"],
    pageWidthPct: ["pageWidthPct"],
    readingDirection: ["readingDirection"],
    pageFit: ["pageFit"],
    noGapContinuous: ["noGapContinuous"],
    continuousScroll: ["continuousScroll"],
    readerTheme: ["readerTheme"],
    source: ["sourceId", "sourceMangaId", "mangaUrl"]
} as const satisfies Record<string, readonly (keyof LibraryManga)[]>

export type ValueAct = keyof typeof ACT_FIELDS
// `read`: any chapter was read, an earlier one too. `joined`: the reader merged another title into this one, or moved it
// to another site.
export type ActKey = ValueAct | "read" | "joined"
export type ActTimes = { [key in ActKey]?: number }

type Values = { readonly [field: string]: unknown }

// When a chapter number was set back here: after the last time this device knows of, which a clock ahead of its own may
// have given. An earlier time would count for nothing on the account and on every other device.
export const resetAfter = (last: number | undefined, now = Date.now()): number => Math.max(now, (last ?? 0) + 1)

// When a title was last placed, as far as the account was told (see KnownAccount).
export const latestPlaced = (known: { placed?: number; at?: { placed?: number } } | undefined): number =>
    Math.max(known?.placed ?? -1, known?.at?.placed ?? -1)

// When a value was last taken off a title, here or on another device: by its act ("rating"), and for one of the tags by
// "tag:" and its name. A file from before still has it (see givenByFile).
export type TakenOff = { [name: string]: number }

// The values a library file or a restore point gave a title, by their act: the latest the reader can have given each. Such
// a value is no act of theirs, so a clear dated after that stands. Losing a value is worse than a cleared one coming
// back: where nothing tells how old one is, it is not among them.
export type PutBack = { [key in ValueAct]?: number }

export const VALUE_ACTS = Object.keys(ACT_FIELDS) as ValueAct[]
// The site of a title and its checks are not taken off but changed.
const TAKEN_OFF = VALUE_ACTS.filter(key => key !== "source" && key !== "manualTracking")
const tagName = (tag: string) => `tag:${tag}`

export const isEmptyValue = (value: unknown): boolean =>
    value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0)

export const isEmptyAct = (key: ValueAct, row: object): boolean =>
    ACT_FIELDS[key].every(field => isEmptyValue((row as Values)[field]))

// The value an act gave, as one that two copies can be compared by.
export function actValue(key: ValueAct, row: object): unknown {
    const values = ACT_FIELDS[key].map(field => {
        const value = (row as Values)[field]
        return isEmptyValue(value) ? null : value
    })
    return values.length === 1 ? values[0] : values
}

const isSame = (key: ValueAct, a: object, b: object) =>
    JSON.stringify(actValue(key, a)) === JSON.stringify(actValue(key, b))

// The times as key paths of an update, so each is written with its value and leaves the others as they are. Without
// `at` the values were not given by the reader.
export const actedAt = (keys: readonly ActKey[], at: number | undefined): Record<string, number | undefined> =>
    Object.fromEntries(keys.map(key => [`actedAt.${key}`, at]))

export const actsIn = (patch: object): ValueAct[] =>
    VALUE_ACTS.filter(key => ACT_FIELDS[key].some(field => field in patch))

const latest = (times: readonly (number | undefined)[]): number | undefined => {
    const known = times.filter(time => time !== undefined)
    return known.length > 0 ? Math.max(...known) : undefined
}

// The times that go with the values of `row`, made of `copies` of the title. A value that is none of theirs (two notes
// joined) is later than both; `at` is when the reader joined the copies.
export function standingTimes(row: object, copies: readonly LibraryManga[], at?: number): ActTimes | undefined {
    const times: { [key in ActKey]?: number | undefined } = {}
    for (const key of VALUE_ACTS) {
        const holders = copies.filter(copy => isSame(key, copy, row))
        const time = latest((holders.length > 0 ? holders : copies).map(copy => copy.actedAt?.[key]))
        if (holders.length > 0) times[key] = time
        else if (copies.length > 1 && key !== "source") times[key] = at ?? (time === undefined ? undefined : time + 1)
    }
    for (const key of ["read", "joined"] as const) times[key] = latest(copies.map(copy => copy.actedAt?.[key]))
    const known = Object.entries(times).filter(([, time]) => time !== undefined)
    return known.length > 0 ? (Object.fromEntries(known) as ActTimes) : undefined
}

const unlessEmpty = <T extends object>(held: T): T | undefined => (Object.keys(held).length > 0 ? held : undefined)

// The values of a title in a file or restore point as ones put back, each with the time the reader had given it by. One
// that `givenBy` knows no time of is not among them.
export function allPutBack(row: object, givenBy: (key: ValueAct) => number | undefined): PutBack | undefined {
    const back: PutBack = {}
    for (const key of VALUE_ACTS) {
        const at = key === "source" || isEmptyAct(key, row) ? undefined : givenBy(key)
        if (at !== undefined) back[key] = at
    }
    return unlessEmpty(back)
}

// `putBack` of a title made of `copies`, as `standingTimes` gives its times: by those that have the value, or by all a
// joined one is made of. None when one of them does not say how old its value is. A joined one says so then, because the
// time it gets is that of the reader's own part, which a restore point must not take for that of the whole.
export function standingPutBack(row: object, copies: readonly LibraryManga[]): PutBack | undefined {
    const back: PutBack = {}
    for (const key of VALUE_ACTS) {
        const given = copies.filter(copy => !isEmptyAct(key, copy))
        const holders = given.filter(copy => isSame(key, copy, row))
        const from = holders.length > 0 || copies.length === 1 ? holders : given
        const isJoined = holders.length === 0
        const times = from.map(({ putBack, actedAt }) => putBack?.[key] ?? (isJoined ? actedAt?.[key] : undefined))
        const isNoted = isJoined ? times.length > 0 : times.includes(Infinity) || !times.includes(undefined)
        if (isNoted) back[key] = Math.max(...times.map(time => time ?? Infinity))
    }
    return unlessEmpty(back)
}

// `takenOff` of a title whose values go from those of `was` to those of `row`. `timeOf` answers when an act was done.
export function takenOffAfter(
    was: LibraryManga,
    row: Partial<LibraryManga>,
    timeOf: (key: ValueAct) => number
): TakenOff | undefined {
    const off: TakenOff = { ...was.takenOff }
    for (const key of TAKEN_OFF) if (!isEmptyAct(key, was) && isEmptyAct(key, row)) off[key] = timeOf(key)
    const tags = new Set(row.categories)
    for (const tag of was.categories ?? []) if (!tags.has(tag)) off[tagName(tag)] = timeOf("categories")
    return unlessEmpty(off)
}

// The later time of each, as of two copies of a title that become one.
export function laterOfEach<T extends { [name: string]: number }>(a: T | undefined, b: T | undefined): T | undefined {
    if (!a || !b) return a ?? b
    const both: { [name: string]: number } = { ...a }
    for (const [name, at] of Object.entries(b)) both[name] = Math.max(at, both[name] ?? 0)
    return both as T
}

// The same with the values the title does not have now and the reader took off here, or on a device that was synced.
export function timesTakenOff(row: LibraryManga): TakenOff | undefined {
    const off: TakenOff = { ...row.takenOff }
    for (const key of TAKEN_OFF) {
        const at = row.actedAt?.[key]
        if (at !== undefined && isEmptyAct(key, row)) off[key] = Math.max(at, off[key] ?? 0)
    }
    return unlessEmpty(off)
}

// The times of a title that a restore point made at `since` puts back over `was`. A value that is another one now, but was
// not given since the point, got that from the import that is undone: the one put back is what the last act gave. Not one
// that came from the account since, as it last showed: that is later than what is put back.
export function timesPutBack(
    row: LibraryManga,
    was: LibraryManga,
    since: number,
    shown: { readonly at?: { readonly [key in ActKey]?: number } } | undefined
): ActTimes | undefined {
    const times: { [key in ActKey]?: number } = { ...standingTimes(row, [was]) }
    for (const key of TAKEN_OFF) {
        const last = was.actedAt?.[key]
        if (last === undefined || last > since || isSame(key, row, was)) continue
        if (shown?.at?.[key] === last && isSame(key, shown, was)) continue
        times[key] = isEmptyAct(key, row) ? (was.takenOff?.[key] ?? last) : last
    }
    return unlessEmpty(times)
}

// What the copy of a title in a file gives the one that is `here`. A value taken off here since the file was made stays
// off. `givenAt` is the latest the values in the file can have been given. The acts whose values were taken off before
// that are `back`.
export function givenByFile(
    here: LibraryManga,
    copy: LibraryManga,
    givenAt: number
): { copy: LibraryManga; back: ValueAct[] } {
    const off = timesTakenOff(here)
    if (!off) return { copy, back: [] }
    const given = { ...copy }
    const back = new Set<ValueAct>()
    const isGiven = (name: string, key: ValueAct): boolean => {
        const at = off[name]
        if (at === undefined) return true
        if (givenAt <= at) return false
        back.add(key)
        return true
    }
    for (const key of TAKEN_OFF) {
        if (!isEmptyAct(key, here) || isEmptyAct(key, copy) || isGiven(key, key)) continue
        for (const field of ACT_FIELDS[key]) delete given[field as "rating"]
    }
    if (given.categories) {
        given.categories = given.categories.filter(
            tag => here.categories?.includes(tag) || isGiven(tagName(tag), "categories")
        )
    }
    return { copy: given, back: [...back] }
}

export function withTimes<T extends object>(row: T, times: ActTimes | undefined): T {
    const { actedAt: _was, ...rest } = row as T & { actedAt?: ActTimes }
    return { ...rest, ...(times ? { actedAt: times } : {}) } as T
}
