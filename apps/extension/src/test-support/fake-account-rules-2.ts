import {
    counted,
    differing,
    mergeFullRow,
    mergeLatest,
    mergePatchRow,
    mergeProgress,
    mergeReadingStatus,
    notTaken,
    num,
    WIPED,
    type Item,
    type Merged,
    type Row
} from "./fake-account"

// The account's second set of rules: every value the reader sets has its own time, and a removal says when and why.
// Written from the contract, not from the extension's code, so the two can disagree.

export type Times = Record<string, number>
export type Removed = {
    at: number
    why: "reader" | "clear" | "moved"
    to?: string
    seen?: number
    seenJoined?: number
}
// Beside each reset the time it counts as, and which reset that belongs to.
type Counts = Record<string, { reset: number; as: number }>
type Stored = Row & { at?: Times; removed?: Removed | null; updatedAt?: number; counts?: Counts }
export type Outcome =
    | { kind: "accept"; row?: Row; adjusted: string[]; moved?: boolean }
    | { kind: "reject"; reason: "stale" | "deleted" | "held"; target?: Row }
    | { kind: "unknown" }

const VALUES: Record<string, string[]> = {
    title: ["title", "normalizedTitle"],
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
}
const ALONE = ["read", "placed", "joined"]
const UNDATED = ["coverUrl", "genres", "status", "anilistId"]
const KEPT = ["lastReadChapterNumber", "lastReadAt", "progressResetAt"]
const CLOCKS = ["clientUpdatedAt", "lastReadAt", "readingStatusUpdatedAt", "progressResetAt", "latestResetAt"]
const RESET_OF: Record<string, string> = {
    progressResetAt: "lastReadChapterNumber",
    latestResetAt: "latestChapterNumber"
}
const RESETS = Object.keys(RESET_OF)
const LATEST_TIME = 253402300799999
const SOON = 60_000
const text = (value: unknown) => JSON.stringify(value ?? null)
const isEmpty = (value: unknown) =>
    value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0)
const isTime = (value: unknown): value is number =>
    typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= LATEST_TIME
const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value)

// Of two values given at the same moment, whether the first one stands.
export function outranks(a: unknown, b: unknown): boolean {
    const empty = (value: unknown) => (Array.isArray(value) && value.length > 0 ? value.every(isEmpty) : isEmpty(value))
    if (empty(a) !== empty(b)) return empty(b)
    return text(a) > text(b)
}

const groupOf = (key: string, row: Record<string, unknown>) =>
    VALUES[key]!.length === 1 ? (row[VALUES[key]![0]!] ?? null) : VALUES[key]!.map(field => row[field] ?? null)

// Written since by code that does not know the times, everything counts as done at the row clock, but not a clear that
// nobody is known to have made.
export function storedTimes(row: Row | null): Times {
    const { at } = (row ?? {}) as Partial<Stored>
    if (!row || !at) return {}
    const { clock, ...times } = at
    if (clock === row.clientUpdatedAt) return times
    const isDated = (key: string) => key in times || VALUES[key]?.some(field => !isEmpty(row[field]))
    return Object.fromEntries([...Object.keys(VALUES), ...ALONE].filter(isDated).map(key => [key, row.clientUpdatedAt]))
}

const writtenAt = (row: Row | null): number => (row as Stored | null)?.updatedAt ?? Infinity

// The times of a stored row as they count when another value or a removal is held against them, and as the next write
// saves them. Only the last join stays as it was sent: a removal says which one its device had seen.
function timesOf(row: Row | null): Times {
    const times = Object.entries(storedTimes(row))
    return Object.fromEntries(
        times.map(([key, time]) => [key, key === "joined" ? time : Math.min(time, writtenAt(row))])
    )
}

// A stored time later than the last write of its row counts as that write, and is saved so with the next one.
function inItsTime(row: Stored | null): Stored | null {
    if (row?.updatedAt === undefined) return row
    const late = CLOCKS.slice(1).filter(key => (num(row[key]) ?? 0) > row.updatedAt!)
    return {
        ...row,
        ...Object.fromEntries(late.map(key => [key, row.updatedAt])),
        ...(row.removed ? { removed: { ...row.removed, at: Math.min(row.removed.at, row.updatedAt) } } : {})
    } as Stored
}

// The time a stored reset counts as. One written by code that does not know of it counts as itself.
function countOf(row: Stored, key: string): number {
    const known = row.counts?.[key]
    return Math.min(known?.reset === row[key] ? known!.as : (row[key] as number), writtenAt(row))
}

// The same for a message to be merged into it. One with exactly a stored time is no later than that.
function heldAgainst(row: Stored | null, item: Item): Stored | null {
    const same = CLOCKS.slice(1).filter(key => row && num(item[key]) !== null && item[key] === row[key])
    return row && ({ ...inItsTime(row), ...Object.fromEntries(same.map(key => [key, row[key]])) } as Stored)
}

// What of the changes the row does not say already. Only a later time is news without another value.
const newsTo = (held: Row | null, changes: Record<string, unknown>) =>
    Object.fromEntries(
        Object.entries(differing(held, changes)).filter(
            ([key, value]) => !held || !CLOCKS.includes(key) || (num(value) ?? -1) > (num(held[key]) ?? -1)
        )
    )

function readTimes(item: Item): Times {
    if (!isRecord(item["at"])) return {}
    return Object.fromEntries(
        Object.entries(item["at"]).filter(
            ([key, time]) =>
                isTime(time) && (ALONE.includes(key) || VALUES[key]?.every(field => item[field] !== undefined))
        )
    ) as Times
}

function readRemoved(item: Item): Removed | null {
    const raw = item["removed"]
    if (item["deleted"] !== true || !isRecord(raw) || !isTime(raw["at"])) return null
    const seenJoined = isTime(raw["seenJoined"]) ? { seenJoined: raw["seenJoined"] } : {}
    if (raw["why"] === "reader" || raw["why"] === "clear") return { at: raw["at"], why: raw["why"], ...seenJoined }
    if (raw["why"] !== "moved" || typeof raw["to"] !== "string" || !isTime(raw["seen"])) return null
    if (raw["to"].length < 1 || raw["to"].length > 500) return null
    return { at: raw["at"], why: "moved", to: raw["to"], seen: raw["seen"], ...seenJoined }
}

// What the reader did, for a removal by hand. That goes by which join its device had seen, not by when it was.
const actsOf = (row: Record<string, unknown>, { joined: _joined, ...times }: Times, latest = Infinity) => [
    ...Object.values(times),
    ...["lastReadAt", "readingStatusUpdatedAt", "progressResetAt"].map(key => Math.min(num(row[key]) ?? -1, latest))
]

const placedOrJoined = (times: Times, latest = Infinity) =>
    Math.max(times["placed"] ?? -1, Math.min(times["joined"] ?? -1, latest))

function mergeValues(stored: Row | null, item: Item, sent: Times) {
    const [times, asStored] = [timesOf(stored), storedTimes(stored)]
    const columns: Record<string, unknown> = {}
    const newer = !stored || item.clientUpdatedAt > stored.clientUpdatedAt
    for (const [key, fields] of Object.entries(VALUES)) {
        const stated = fields.filter(
            field => item[field] !== undefined && !(key === "source" && item[field] === null && !(key in sent))
        )
        if (stated.length === 0) continue
        const [mine, theirs] = [times[key], sent[key]]
        const [now, then] = [groupOf(key, { ...stored, ...item }), groupOf(key, stored ?? {})]
        if (text(now) === text(then)) {
            if (theirs !== undefined) times[key] = Math.max(mine ?? 0, theirs)
            continue
        }
        const taken =
            mine === undefined
                ? theirs !== undefined || newer
                : theirs === undefined
                  ? !outranks(then, null)
                  : theirs === mine || theirs === asStored[key]
                    ? outranks(now, then)
                    : theirs > mine
        if (!taken) continue
        for (const field of stated) columns[field] = item[field]
        if (theirs !== undefined) times[key] = theirs
    }
    for (const field of UNDATED) if (newer && item[field] !== undefined) columns[field] = item[field]
    for (const key of ALONE) if (sent[key] !== undefined) times[key] = Math.max(times[key] ?? 0, sent[key])
    return { columns, times }
}

export class RulesTwo {
    constructor(
        private readonly rows: Map<string, Row>,
        private readonly now: () => number,
        private readonly save: (row: Row) => Row
    ) {}

    // A reset the write leaves as it was keeps the time it was sent with, beside the one it counts as.
    private write(row: Row): Row {
        const held = this.rows.get(row.clientId) as Stored | undefined
        if (!held) return this.save({ ...row, counts: undefined } as Row)
        const kept = RESETS.filter(
            key => num(held[key]) !== null && (row[key] === held[key] || row[key] === countOf(held, key))
        )
        const asSent = Object.fromEntries(kept.map(key => [key, held[key]]))
        const counts = Object.fromEntries(
            kept.map(key => [key, { reset: held[key] as number, as: countOf(held, key) }])
        )
        return this.save({ ...row, ...asSent, counts } as Row)
    }

    // A message as it is merged. The reset the row has already is no new one, whatever it counts as, and neither is an
    // earlier one to the same chapter: two devices that sent both would write the row again and again.
    private asMerged(held: Stored | null, item: Item): [held: Stored | null, item: Item] {
        const limited = item["deleted"] === true ? inItsTime(held) : heldAgainst(held, item)
        if (!held) return [limited, item]
        const isSaid = (key: string, time: number | null, stored: number | null) =>
            time !== null &&
            stored !== null &&
            (time === stored || (time < stored && item[RESET_OF[key]!] === held[RESET_OF[key]!]))
        const again = RESETS.filter(key => isSaid(key, num(item[key]), num(held[key])))
        const counted = Object.fromEntries(
            RESETS.filter(key => num(held[key]) !== null).map(key => [key, countOf(held, key)])
        )
        const rest = { ...item, ...Object.fromEntries(again.map(key => [key, undefined])) } as Item
        return [{ ...limited!, ...counted } as Stored, rest]
    }

    take(sent: Item, client: string): Outcome {
        const version = Number(/^ext\/(\d+)$/.exec(client)?.[1] ?? 0)
        return version >= 2 ? this.takeDated(sent) : this.takeOlder(sent)
    }

    // The row under a new row clock, which its times belong to.
    private put(cur: Row | null, row: Record<string, unknown>, times: Times, clock: number): Row {
        const next = Math.max(cur ? cur.clientUpdatedAt + 1 : 0, clock, ...Object.values(times))
        return this.write({
            ...row,
            clientUpdatedAt: next,
            at: { ...times, clock: next },
            updatedAt: this.now()
        } as unknown as Row)
    }

    private takeDated(sent: Item): Outcome {
        const held = (this.rows.get(sent.clientId) ?? null) as Stored | null
        const { item: taken, at, removed, changed } = this.inTime(sent, held)
        const [cur, item] = this.asMerged(held, taken)
        const answer = (outcome: Outcome): Outcome =>
            outcome.kind === "accept" ? { ...outcome, adjusted: [...changed, ...outcome.adjusted] } : outcome
        if (item["deleted"] === true) return answer(this.remove(cur, item, removed))
        if (item["patch"] === true && !cur) return { kind: "unknown" }
        if (cur?.deleted) return answer(this.meetMarker(cur, item, at))
        if (cur && item["patch"] !== true && item["deleted"] !== false) {
            if (notTaken(item, held, {}).length > 0) return { kind: "reject", reason: "stale" }
        }
        return answer(this.merge(cur, item, at))
    }

    private merge(cur: Row | null, sent: Item, at: Times): Outcome {
        const item = counted(sent, Infinity)
        const status = item["patch"]
            ? { ...item, readingStatusUpdatedAt: item["readingStatusUpdatedAt"] ?? item.clientUpdatedAt }
            : item
        const { columns, times } = mergeValues(cur, item, at)
        Object.assign(columns, mergeProgress(cur, item), mergeLatest(cur, item), mergeReadingStatus(cur, status))
        const changes = differing(cur, columns)
        const held = this.rows.get(item.clientId) ?? null
        const was = storedTimes(held)
        const isDatedAnew = Object.entries(times).some(([key, time]) => time > (was[key] ?? -1))
        const asCounted = held ? ({ ...held, ...pick(cur!, RESETS) } as Row) : held
        if (held && Object.keys(newsTo(asCounted, changes)).length === 0 && !isDatedAnew) {
            const left = notTaken(sent, held, {})
            return left.length === 0
                ? { kind: "accept", row: held, adjusted: [] }
                : { kind: "reject", reason: left.some(field => field in WIPED_BY_PROGRESS) ? "held" : "stale" }
        }
        const row = this.put(
            cur,
            { ...cur, ...changes, clientId: item.clientId, deleted: false, removed: null },
            times,
            item.clientUpdatedAt
        )
        return { kind: "accept", row, adjusted: notTaken(sent, cur, columns) }
    }

    private remove(cur: Stored | null, item: Item, removed: Removed | null): Outcome {
        const clock = item.clientUpdatedAt
        const done = (): Outcome => ({ kind: "accept", row: cur!, adjusted: [] })
        const mark = (): Outcome => ({ kind: "accept", row: this.mark(cur, item, removed), adjusted: [] })
        const stale: Outcome = { kind: "reject", reason: "stale" }
        if (!cur) return mark()
        if (!removed) {
            if (cur.removed?.why === "moved") return done()
            if (clock === cur.clientUpdatedAt && cur.deleted) return done()
            return clock > cur.clientUpdatedAt ? mark() : stale
        }
        if (removed.why === "moved") {
            const back = this.leadsBack(removed.to!, cur.clientId)
            if (back && !cur.deleted) return { ...stale, target: back }
        }
        if (!cur.deleted) {
            const times = timesOf(cur)
            const joinedSince = (storedTimes(cur)["joined"] ?? 0) > (removed.seenJoined ?? 0)
            const refused =
                removed.why === "reader"
                    ? joinedSince || actsOf(cur, times, cur.updatedAt).some(time => time >= removed.at)
                    : removed.why === "clear"
                      ? placedOrJoined(times, writtenAt(cur)) >= removed.at
                      : cur.clientUpdatedAt > removed.seen!
            return refused ? stale : mark()
        }
        const was = cur.removed
        if (!was) return mark()
        if (was.why === "moved" || removed.why === "moved")
            return was.why === removed.why && was.to === removed.to ? done() : stale
        const asStored = (this.rows.get(cur.clientId) as Stored).removed!.at
        const isSaid = removed.why === was.why && removed.at <= asStored
        const isClear = removed.why === "clear" && was.why !== "clear"
        const isLater = removed.at === asStored || removed.at === was.at ? isClear : removed.at > was.at
        if (!isSaid && isLater) return mark()
        this.raise(item)
        return done()
    }

    private mark(cur: Row | null, item: Item, removed: Removed | null): Row {
        const kept = mergeProgress(cur, counted(item, Infinity))
        return this.put(
            cur,
            {
                ...WIPED,
                ...Object.fromEntries(
                    KEPT.map(key => [key, kept[key] ?? (key === "progressResetAt" ? (cur?.[key] ?? null) : null)])
                ),
                clientId: item.clientId,
                title: item.clientId,
                normalizedTitle: item.clientId,
                deleted: true,
                removed
            },
            {},
            item.clientUpdatedAt
        )
    }

    // The marker of the title a move goes to, when following it comes back to the title that moves.
    private leadsBack(to: string, id: string): Row | undefined {
        const target = this.rows.get(to)
        let next: string | undefined = to
        for (let steps = 0; steps < 8 && next !== undefined; steps++) {
            const row = this.rows.get(next) as Stored | undefined
            next = row?.deleted ? row.removed?.to : undefined
            if (next === id) return target
        }
        return undefined
    }

    // A refused message still gives the marker the furthest chapter, and the title it became.
    private raise(sent: Item): void {
        const held = this.rows.get(sent.clientId) as Stored
        const [cur, item] = this.asMerged(held, counted(sent, Infinity))
        const marker = cur!
        if ((num(item["progressResetAt"]) ?? 0) > (num(marker["progressResetAt"]) ?? 0)) return
        const raised = newsTo(held, differing(marker, mergeProgress(marker, item)))
        delete raised["lastReadChapterUrl"]
        if (Object.keys(raised).length > 0) this.rows.set(held.clientId, { ...held, ...raised } as Row)
        const live = (this.rows.get(marker.removed?.to ?? "") ?? null) as Stored | null
        const [target, forTarget] = this.asMerged(live, item)
        if (!target || target.deleted) return
        const changes = differing(target, mergeProgress(target, forTarget))
        if (Object.keys(newsTo(live, changes)).length > 0)
            this.put(target, { ...target, ...changes }, timesOf(target), 0)
    }

    private meetMarker(marker: Stored, item: Item, at: Times): Outcome {
        const refused: Outcome = { kind: "reject", reason: "deleted" }
        const was = marker.removed
        const allowed = () => {
            if (!was) return item.clientUpdatedAt > marker.clientUpdatedAt
            if (was.why === "clear") return placedOrJoined(at) >= was.at
            if (was.why === "moved") return placedOrJoined(at) > was.at
            return (at["joined"] ?? 0) > (was.seenJoined ?? 0) || actsOf(item, at).some(time => time >= was.at)
        }
        if (item["patch"] !== true && item["deleted"] === false && allowed()) return this.revive(marker, item, at)
        this.raise(item)
        return refused
    }

    private revive(marker: Row, sent: Item, at: Times): Outcome {
        const item = counted(sent, Infinity)
        const { columns, times } = mergeValues(null, item, at)
        Object.assign(columns, mergeProgress(marker, item), mergeLatest(null, item), mergeReadingStatus(null, item))
        const row = this.put(
            marker,
            { ...marker, ...WIPED, ...pick(marker, KEPT), ...columns, deleted: false, removed: null },
            times,
            item.clientUpdatedAt
        )
        return { kind: "accept", row, adjusted: notTaken(sent, row, {}) }
    }

    // Extension 0.35.x: its rows are merged as before, and what they change is dated for it.
    private takeOlder(sent: Item): Outcome {
        const latest = this.now() + 24 * 3_600_000
        const inDay: Item = { ...sent, clientUpdatedAt: Math.min(sent.clientUpdatedAt, latest) }
        const held = (this.rows.get(sent.clientId) ?? null) as Stored | null
        const isNewer = held && sent.clientUpdatedAt > held.clientUpdatedAt
        const [cur, item] = isNewer ? this.asMerged(held, inDay) : [held, inDay]
        const was = held?.deleted ? inItsTime(held)!.removed : undefined
        const dated = Math.min(item.clientUpdatedAt, this.now())
        if (was?.why === "moved" && item["deleted"] === true) return { kind: "accept", row: cur!, adjusted: [] }
        if (cur && was && item["deleted"] !== true) {
            if (was.why !== "moved" && item["patch"] !== true && item["deleted"] === false) {
                if (item.clientUpdatedAt > was.at)
                    return this.revive(cur, item, { ...dates(item, dated), placed: dated })
                return { kind: "reject", reason: "stale" }
            }
            this.raise(item)
            return { kind: "reject", reason: "deleted" }
        }
        const merged: Merged =
            item["patch"] === true ? mergePatchRow(cur, item, latest) : mergeFullRow(cur, item, latest)
        if (merged.kind === "unknown") return merged
        if (merged.kind === "reject") {
            if (merged.reason === "deleted" && cur) this.raise(item)
            return merged
        }
        if (merged.kind === "noop") return { kind: "accept", row: cur!, adjusted: merged.adjusted }
        if (merged.columns["deleted"] === true)
            return { kind: "accept", row: this.mark(cur, item, null), adjusted: merged.adjusted }
        const times = cur?.deleted ? {} : timesOf(cur)
        for (const [key, fields] of Object.entries(VALUES))
            if (fields.some(field => field in merged.columns && text(merged.columns[field]) !== text(cur?.[field])))
                times[key] = dated
        const row = {
            ...(cur ?? {}),
            ...merged.columns,
            clientId: item.clientId,
            clientUpdatedAt: item.clientUpdatedAt,
            deleted: false,
            removed: null,
            at: { ...times, clock: item.clientUpdatedAt },
            updatedAt: this.now()
        } as unknown as Row
        return { kind: "accept", row: this.write(row), adjusted: merged.adjusted }
    }

    // Times more than a minute ahead of the account are its own time, but not a reset the row has already.
    private inTime(sent: Item, held: Stored | null) {
        const now = this.now()
        const changed: string[] = []
        const back = (key: string, time: number) => {
            if (time <= now + SOON) return time
            if (!changed.includes(key)) changed.push(key)
            return now
        }
        const { at: _at, removed: _removed, ...rest } = sent
        const item = { ...rest } as Item
        const isHeld = (key: string) => RESETS.includes(key) && item[key] === held?.[key]
        for (const key of CLOCKS)
            if (typeof item[key] === "number" && !isHeld(key)) item[key] = back(key, item[key] as number)
        const at = Object.fromEntries(Object.entries(readTimes(sent)).map(([key, time]) => [key, back("at", time)]))
        const removed = readRemoved(sent)
        if (removed) removed.at = back("removed", removed.at)
        return { item, at, removed, changed }
    }
}

const WIPED_BY_PROGRESS: Record<string, true> = {
    lastReadChapterNumber: true,
    lastReadChapterUrl: true,
    lastReadAt: true,
    latestChapterNumber: true,
    readingStatus: true,
    progressResetAt: true,
    latestResetAt: true,
    readingStatusUpdatedAt: true
}

const pick = (row: Row, keys: string[]) => Object.fromEntries(keys.map(key => [key, row[key] ?? null]))

const dates = (item: Item, at: number): Times =>
    Object.fromEntries(
        Object.entries(VALUES)
            .filter(([, fields]) => fields.some(field => !isEmpty(item[field])))
            .map(([key]) => [key, at])
    )
