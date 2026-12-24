// eslint-disable-next-line no-restricted-imports -- pages load this module; the library index would pull background code into them
import { effectiveReadingStatus } from "../library/reading-status"
import type { LibraryManga } from "../../core/db/database"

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

export type LastChecked = Record<string, number>

// A stamp in the future was written while the device clock ran ahead. Trusting it would keep the title
// out of every run until the clock caught up, so it counts as never checked.
function checkedAt(lastChecked: LastChecked, id: string, now: number): number | undefined {
    const last = lastChecked[id]
    return last === undefined || last > now ? undefined : last
}

// Never-checked titles come first, then the longest-unchecked. A title its site refused counts from that moment, so
// one that is refused every time does not keep the others of its site from their turn.
export function oldestCheckFirst(
    titles: LibraryManga[],
    lastChecked: LastChecked,
    now: number,
    refusedAt: LastChecked = {}
): LibraryManga[] {
    const turn = (id: string) => Math.max(checkedAt(lastChecked, id, now) ?? 0, checkedAt(refusedAt, id, now) ?? 0)
    return [...titles].sort((a, b) => turn(a.id) - turn(b.id))
}

export function selectDueTitles(
    titles: LibraryManga[],
    lastChecked: LastChecked,
    intervalMinutes: number,
    autoPauseDays: number,
    now: number,
    refusedAt?: LastChecked
): LibraryManga[] {
    const due = titles.filter(item => {
        const last = checkedAt(lastChecked, item.id, now)
        return last === undefined || now - last >= effectiveIntervalMs(item, intervalMinutes, autoPauseDays, now)
    })
    return oldestCheckFirst(due, lastChecked, now, refusedAt)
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

type Slot<T> = { item: T; order: number; source: string }

// Hands titles out in their given order, but never one whose host was asked less than minGapMs ago:
// a ready host with the oldest-checked title goes first, and when every host is cooling down the
// caller is told how long to wait. A refused title ends its source's turn on every host, so it also waits for the
// source's earlier titles on the others.
export class HostQueue<T> {
    private readonly queues = new Map<string, Slot<T>[]>()
    private readonly lastAt = new Map<string, number>()

    constructor(
        items: T[],
        hostFor: (item: T) => string,
        private readonly minGapMs = HOST_MIN_GAP_MS,
        sourceFor: (item: T) => string = hostFor,
        private readonly wasRefused: (item: T) => boolean = () => false
    ) {
        items.forEach((item, order) => {
            const host = hostFor(item)
            const queue = this.queues.get(host) ?? []
            queue.push({ item, order, source: sourceFor(item) })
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
            if (!head || (this.wasRefused(head.item) && this.hasEarlier(head))) continue
            // A stamp ahead of the clock means the clock moved back, and costs one full gap at most.
            const last = Math.min(this.lastAt.get(host) ?? -Infinity, now)
            this.lastAt.set(host, last)
            const readyAt = last + this.minGapMs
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

    private hasEarlier({ order, source }: Slot<T>): boolean {
        return [...this.queues.values()].some(queue => queue.some(slot => slot.source === source && slot.order < order))
    }

    markRequested(host: string, at: number): void {
        this.lastAt.set(host, at)
    }

    // Drops everything still queued for a host that refused us; returns how many titles that was.
    skipHost(host: string): number {
        const dropped = this.queues.get(host)?.length ?? 0
        this.queues.delete(host)
        return dropped
    }
}
