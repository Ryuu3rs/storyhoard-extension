// eslint-disable-next-line no-restricted-imports -- pages load this module; the library index would pull background code into them
import { effectiveReadingStatus } from "../library/reading-status"
import type { LibraryManga } from "../../core/db/database"
import { askOrder, checkedAt, type LastChecked } from "./ask-order"

export const UPDATE_INTERVAL_MINUTES = [0, 5, 10, 15, 30, 60, 180, 360, 720, 1440] as const
export type UpdateIntervalMinutes = (typeof UPDATE_INTERVAL_MINUTES)[number]

export const DEFAULT_UPDATE_INTERVAL_MINUTES: UpdateIntervalMinutes = 720

export function isUpdateIntervalMinutes(value: unknown): value is UpdateIntervalMinutes {
    return typeof value === "number" && (UPDATE_INTERVAL_MINUTES as readonly number[]).includes(value)
}

// Settings saved before the schedule was in minutes carry updateIntervalHours (0, 6, 12 or 24).
export function updateIntervalFromStored(stored: {
    updateIntervalMinutes?: unknown
    updateIntervalHours?: unknown
}): UpdateIntervalMinutes {
    if (isUpdateIntervalMinutes(stored.updateIntervalMinutes)) return stored.updateIntervalMinutes
    const hours = stored.updateIntervalHours
    if (hours === 0 || hours === 6 || hours === 12 || hours === 24) return (hours * 60) as UpdateIntervalMinutes
    return DEFAULT_UPDATE_INTERVAL_MINUTES
}

const MINUTE_MS = 60_000

// Paused, planned and dropped titles are not what the user is reading, so a fast schedule skips them.
export const SLOW_TITLE_INTERVAL_MINUTES = 360
export const HOST_MIN_GAP_MS = 2000

export function effectiveIntervalMs(item: LibraryManga, intervalMinutes: number, autoPauseDays: number, now: number) {
    const status = effectiveReadingStatus(item, { autoPauseDays, now })
    const slow = status === "on-hold" || status === "dropped" || status === "planning"
    return Math.max(intervalMinutes, slow ? SLOW_TITLE_INTERVAL_MINUTES : 0) * MINUTE_MS
}

// Every ring of the update alarm begins a round, in which each title that is due is read once, however many runs that
// takes. What counts is when the round began: a title is read some time after the ring, so by the time of its own read
// it would always be a little too young at the next ring and wait for the one after.
// Reads from `from` on belong to the round that began at `start`. Those of a check by hand belong to none and count
// from when they were made.
export type Rounds = { from: number; start?: number }[]
export const ROUNDS_KEY = "updateRounds"

// Two rings lie a little less than the interval apart when the background took longer to start for the first one. In
// Firefox the first round of a session begins a minute after the alarm is set.
const RING_SLACK_MS = 2 * MINUTE_MS

export function beginRound(rounds: Rounds, now: number, intervalMinutes: number, start?: number): void {
    const oldest = now - 2 * Math.max(intervalMinutes, SLOW_TITLE_INTERVAL_MINUTES) * MINUTE_MS
    const kept = rounds.filter(({ from }, i) => from <= now && (rounds[i + 1]?.from ?? now) > oldest)
    const last = kept.at(-1)
    if (!last || last.start !== start) kept.push({ from: now, ...(start === undefined ? {} : { start }) })
    rounds.splice(0, rounds.length, ...kept)
}

// When the round began that still lasts, or undefined when the next one is due.
export function runningRound(rounds: Rounds, now: number, intervalMinutes: number): number | undefined {
    const start = rounds.findLast(round => round.start !== undefined)?.start
    return start !== undefined && start <= now && now - start < intervalMinutes * MINUTE_MS ? start : undefined
}

export function selectDueTitles(
    titles: LibraryManga[],
    lastChecked: LastChecked,
    intervalMinutes: number,
    autoPauseDays: number,
    now: number,
    rounds: Rounds = []
): LibraryManga[] {
    const round = rounds.at(-1)?.start
    const due = titles.filter(item => {
        const last = checkedAt(lastChecked, item.id, now)
        if (last === undefined) return true
        const every = effectiveIntervalMs(item, intervalMinutes, autoPauseDays, now)
        const start = rounds.findLast(({ from }) => from <= last)?.start
        if (start === undefined || round === undefined) return now - last >= every
        return now - start >= every || round - start >= every - RING_SLACK_MS
    })
    return askOrder(due, { lastChecked, now })
}

export type RunBudget = { wallMs: number; maxTitles: number }

// A scheduled run has to finish before the next alarm: about half the interval, never under 90 s and
// never past the point where the stale-progress recovery would call the run dead.
export function runBudget(intervalMinutes: number): RunBudget {
    const wallMs = Math.min(Math.max((intervalMinutes * MINUTE_MS) / 2, 90_000), 14 * MINUTE_MS)
    return { wallMs, maxTitles: Math.floor(wallMs / 1000) }
}

export function hostOf(url: string): string | undefined {
    try {
        return new URL(url).host.toLowerCase() || undefined
    } catch {
        return undefined
    }
}

// A check writes its progress before every title, so one silent for this long was stopped, however long it has run.
const CHECK_SILENT_MS = 15 * 60_000
export const isCheckDead = (run: { startedAt: number; at?: number }, now: number) =>
    now - (run.at ?? run.startedAt) > CHECK_SILENT_MS

// By host, and by sourceKey for a source whose site answered 429 on any of its hosts.
// limited: the site answered 429. A manual check waits for these too, but not for other refusals.
export type HostBackoff = Record<string, { until: number; step: number; limited?: true }>

const BACKOFF_BASE_MS = 30 * MINUTE_MS
const BACKOFF_MAX_MS = 6 * 60 * MINUTE_MS

// No backoff is ever recorded past the maximum, so a longer one came from a clock that ran ahead and says
// nothing about when the host refused us. It counts as over: the next request either works or records a
// real one.
function backoffUntil(entry: { until: number }, now: number): number {
    return entry.until > now + BACKOFF_MAX_MS ? now : entry.until
}

export function isBackedOff(backoff: HostBackoff, host: string, now: number): boolean {
    const entry = backoff[host]
    return entry !== undefined && backoffUntil(entry, now) > now
}

export function isRateLimited(backoff: HostBackoff, host: string, now: number): boolean {
    return backoff[host]?.limited === true && isBackedOff(backoff, host, now)
}

export const sourceKey = (sourceId: string) => `source:${sourceId}`

// When the rate limit on any of these keys ends, or undefined when none is running.
export function pauseEnd(backoff: HostBackoff, keys: readonly string[], now: number): number | undefined {
    const ends = keys.filter(key => isRateLimited(backoff, key, now)).map(key => backoff[key]!.until)
    return ends.length > 0 ? Math.max(...ends) : undefined
}

// A site's own Retry-After replaces the usual wait, but is never less than a minute or more than the maximum. No
// other refusal ends a running rate limit early.
export function recordHostBlock(
    backoff: HostBackoff,
    host: string,
    now: number,
    limit?: { retryAfterMs?: number | undefined }
): void {
    const held = pauseEnd(backoff, [host], now)
    if (held && !limit) return
    const step = (backoff[host]?.step ?? -1) + 1
    const wait =
        limit?.retryAfterMs === undefined ? BACKOFF_BASE_MS * 2 ** step : Math.max(limit.retryAfterMs, MINUTE_MS)
    const until = Math.max(held ?? 0, now + Math.min(wait, BACKOFF_MAX_MS))
    backoff[host] = { until, step, ...(limit ? { limited: true } : {}) }
}

export function recordHostSuccess(backoff: HostBackoff, host: string): void {
    delete backoff[host]
}

export function pruneBackoff(backoff: HostBackoff, now: number): HostBackoff {
    const kept: HostBackoff = {}
    for (const [host, entry] of Object.entries(backoff)) {
        const until = backoffUntil(entry, now)
        if (until > now || entry.step > 0) kept[host] = { ...entry, until }
    }
    return kept
}

type Slot<T> = { item: T; order: number; site: string }

// Hands titles out in their given order, but never one whose host was asked less than minGapMs ago:
// a ready host with the oldest-checked title goes first, and when every host is cooling down the
// caller is told how long to wait. The titles of a site
// that refused one before keep their order across its hosts too: askOrder counts on it.
export class HostQueue<T> {
    private readonly queues = new Map<string, Slot<T>[]>()
    private readonly lastAt = new Map<string, number>()

    constructor(
        items: T[],
        hostFor: (item: T) => string,
        private readonly minGapMs = HOST_MIN_GAP_MS,
        siteFor: (item: T) => string = hostFor,
        private readonly inOrder: (site: string) => boolean = () => false,
        // How long others still keep a host.
        private readonly leftFor: (host: string) => number = () => 0
    ) {
        items.forEach((item, order) => {
            const host = hostFor(item)
            const queue = this.queues.get(host) ?? []
            queue.push({ item, order, site: siteFor(item) })
            this.queues.set(host, queue)
        })
    }

    get size(): number {
        let count = 0
        for (const queue of this.queues.values()) count += queue.length
        return count
    }

    next(now: number): { item: T; host: string } | { waitMs: number } | undefined {
        let best: { host: string; order: number } | undefined
        let soonest = Infinity
        for (const [host, queue] of this.queues) {
            const head = queue[0]
            if (!head || (this.inOrder(head.site) && this.hasEarlier(head))) continue
            // A stamp ahead of the clock means the clock moved back, and costs one full gap at most.
            const last = Math.min(this.lastAt.get(host) ?? -Infinity, now)
            this.lastAt.set(host, last)
            if (best && best.order < head.order && last + this.minGapMs <= now) continue
            const readyAt = Math.max(last + this.minGapMs, now + this.leftFor(host))
            if (readyAt <= now) {
                if (!best || head.order < best.order) best = { host, order: head.order }
            } else {
                soonest = Math.min(soonest, readyAt)
            }
        }
        if (best) {
            const queue = this.queues.get(best.host)!
            const slot = queue.shift()!
            if (queue.length === 0) this.queues.delete(best.host)
            return { item: slot.item, host: best.host }
        }
        return soonest === Infinity ? undefined : { waitMs: soonest - now }
    }

    private hasEarlier({ order, site }: Slot<T>): boolean {
        return [...this.queues.values()].some(queue => queue.some(slot => slot.site === site && slot.order < order))
    }

    markRequested(host: string, at: number): void {
        this.lastAt.set(host, at)
    }

    waitingOn(host: string): T[] {
        return (this.queues.get(host) ?? []).map(slot => slot.item)
    }

    // Drops everything still queued for a host that refused us; returns how many titles that was.
    skipHost(host: string): number {
        const dropped = this.queues.get(host)?.length ?? 0
        this.queues.delete(host)
        return dropped
    }
}

// The site of a title: all its source's hosts, and every other source that uses one of them.
export function siteLookup<T>(items: readonly T[], keysOf: (item: T) => readonly string[]): (item: T) => string {
    const parent = new Map<string, string>()
    const root = (key: string): string => {
        const up = parent.get(key)
        return up === undefined ? key : root(up)
    }
    for (const item of items) {
        const [first = "", ...rest] = keysOf(item).map(root)
        for (const key of rest) if (root(key) !== root(first)) parent.set(root(key), root(first))
    }
    return item => root(keysOf(item)[0] ?? "")
}
