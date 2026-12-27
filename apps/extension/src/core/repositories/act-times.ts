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

export const VALUE_ACTS = Object.keys(ACT_FIELDS) as ValueAct[]

export const isEmptyValue = (value: unknown): boolean =>
    value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0)

// The value an act gave, as one that two copies can be compared by.
export function actValue(key: ValueAct, row: object): unknown {
    const values = ACT_FIELDS[key].map(field => {
        const value = (row as Values)[field]
        return isEmptyValue(value) ? null : value
    })
    return values.length === 1 ? values[0] : values
}

export const isEmptyAct = (key: ValueAct, row: object): boolean =>
    ACT_FIELDS[key].every(field => isEmptyValue((row as Values)[field]))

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

export function withTimes<T extends object>(row: T, times: ActTimes | undefined): T {
    const { actedAt: _was, ...rest } = row as T & { actedAt?: ActTimes }
    return { ...rest, ...(times ? { actedAt: times } : {}) } as T
}
