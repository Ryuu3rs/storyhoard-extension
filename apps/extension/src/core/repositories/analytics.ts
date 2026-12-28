import { type AnalyticsEvent, db } from "../db/database"

// The flush and the Stats page read the whole window into memory, so the table is bounded by count as
// well as by age.
export const ANALYTICS_MAX = 20_000
export const ANALYTICS_MAX_AGE_MS = 90 * 86_400_000
// A table over the cap is cut this far below it, so a full one is not counted again on every event.
const ANALYTICS_TRIM_SLACK = 500

// How many events this worker may add before the table could pass its cap; undefined until the rows have been
// counted, which a new worker does on its first event.
let roomLeft: number | undefined

// Never rejects: hardly any caller waits for a count, and none can do anything about one that storage would not take.
export async function recordAnalyticsEvent(event: Omit<AnalyticsEvent, "id">): Promise<void> {
    try {
        await db.analyticsEvents.add(event)
        if (roomLeft !== undefined && roomLeft > 0) roomLeft -= 1
        else await trimAnalyticsEvents()
    } catch (error) {
        console.debug("[StoryHoard] A usage event was not counted", { event: event.event, error })
    }
}

// Drops the oldest events once the table holds more than ANALYTICS_MAX.
async function trimAnalyticsEvents(): Promise<void> {
    roomLeft = undefined
    const rows = await db.transaction("rw", db.analyticsEvents, async () => {
        const count = await db.analyticsEvents.count()
        if (count <= ANALYTICS_MAX) return count
        const keep = ANALYTICS_MAX - ANALYTICS_TRIM_SLACK
        const [oldestKept] = await db.analyticsEvents
            .orderBy("id")
            .offset(count - keep)
            .limit(1)
            .primaryKeys()
        await db.analyticsEvents.where("id").below(oldestKept!).delete()
        return keep
    })
    roomLeft = ANALYTICS_MAX - rows
}

// Runs on the 6 h analytics alarm, or at worker start when that is overdue, rather than on every event.
// Age counts back from the newest event, never from a later "now": a clock that jumped ahead would otherwise
// delete everything before the user did anything.
export async function pruneAnalyticsEvents(now = Date.now()): Promise<void> {
    const newest = await db.analyticsEvents.orderBy("ts").last()
    if (!newest) return
    await db.analyticsEvents
        .where("ts")
        .below(Math.min(now, newest.ts) - ANALYTICS_MAX_AGE_MS)
        .delete()
    await trimAnalyticsEvents()
}

// H34 onboarding funnel: emit `first_title_added` exactly once, the first time the user adds a
// title to their library through normal use. Guarded by a storage flag so the many add call sites
// (and repeat adds) never re-fire it; a sync pull of an existing library uses other paths and
// never reaches here.
const FIRST_TITLE_FLAG = "firstTitleEventSent"
// In-memory, synchronous guard. storage.local is an async cross-process read, so two near-
// simultaneous adds on a fresh install both see the flag unset before either writes it and both
// emit. The service worker is single-threaded, so claiming this flag synchronously (no await
// before it is set) lets only the first caller through within a worker lifetime; the persisted
// flag still covers the next worker. Reset on a storage error so a genuine failure can retry.
let firstTitleClaimed = false
export async function recordFirstTitleAdded(): Promise<void> {
    if (firstTitleClaimed) return
    firstTitleClaimed = true
    try {
        if ((await browser.storage.local.get(FIRST_TITLE_FLAG))[FIRST_TITLE_FLAG]) return
        await browser.storage.local.set({ [FIRST_TITLE_FLAG]: true })
        await recordAnalyticsEvent({ event: "first_title_added", ts: Date.now() })
    } catch {
        firstTitleClaimed = false
        // storage unavailable; the funnel event is best-effort
    }
}

// Test-only: clear the in-memory once-guard so a test can exercise the first-add emit without the
// module-scope flag leaking in from an earlier case.
export function _resetFirstTitleGuardForTests(): void {
    firstTitleClaimed = false
}

export async function getAnalyticsSummary(days = 30) {
    const since = Date.now() - days * 86_400_000
    const [events, allManga] = await Promise.all([
        db.analyticsEvents.where("ts").above(since).toArray(),
        db.manga.toArray()
    ])

    const sourceErrors = new Map<string, number>()
    const sourceCaptures = new Map<string, number>()
    const panelActions = new Map<string, number>()
    const errorTypeCount = new Map<string, number>()
    let captureOk = 0,
        captureErrors = 0,
        readerOpened = 0,
        onSiteTrack = 0,
        directResolves = 0,
        tabResolves = 0

    for (const ev of events) {
        if (ev.event === "capture_ok") {
            captureOk++
            if (ev.sourceId) sourceCaptures.set(ev.sourceId, (sourceCaptures.get(ev.sourceId) ?? 0) + 1)
        } else if (ev.event === "capture_error") {
            captureErrors++
            if (ev.sourceId) sourceErrors.set(ev.sourceId, (sourceErrors.get(ev.sourceId) ?? 0) + 1)
            try {
                const d = ev.detail ? (JSON.parse(ev.detail) as { errorType?: string }) : null
                const type = d?.errorType ?? "unknown"
                errorTypeCount.set(type, (errorTypeCount.get(type) ?? 0) + 1)
            } catch {
                errorTypeCount.set("unknown", (errorTypeCount.get("unknown") ?? 0) + 1)
            }
        } else if (ev.event === "reader_opened") {
            readerOpened++
        } else if (ev.event === "on_site_track") {
            onSiteTrack++
        } else if (ev.event === "resolve_direct") {
            directResolves++
        } else if (ev.event === "resolve_tab") {
            tabResolves++
        } else if (ev.event === "panel_action" && ev.detail) {
            try {
                const d = JSON.parse(ev.detail) as { action?: string }
                const a = d.action ?? "unknown"
                panelActions.set(a, (panelActions.get(a) ?? 0) + 1)
            } catch {
                // ignore malformed detail
            }
        }
    }

    const readerRate = captureOk > 0 ? Math.round((readerOpened / captureOk) * 100) : 0
    const errorRate =
        captureOk + captureErrors > 0 ? Math.round((captureErrors / (captureOk + captureErrors)) * 100) : 0

    // Aggregate genre, author, and status distributions from the full library.
    // Genres are only counted for manga that have had their genres fetched and cached.
    const genreCounts = new Map<string, number>()
    const authorCounts = new Map<string, number>()
    const statusCounts = new Map<string, number>()

    for (const m of allManga) {
        for (const g of m.genres ?? []) {
            genreCounts.set(g, (genreCounts.get(g) ?? 0) + 1)
        }
        for (const a of m.authors ?? []) {
            authorCounts.set(a, (authorCounts.get(a) ?? 0) + 1)
        }
        const st = m.status ?? "unknown"
        statusCounts.set(st, (statusCounts.get(st) ?? 0) + 1)
    }

    return {
        days,
        captureOk,
        captureErrors,
        readerOpened,
        onSiteTrack,
        directResolves,
        tabResolves,
        readerRate,
        errorRate,
        topSources: [...sourceCaptures.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, 5)
            .map(([sourceId, count]) => ({ sourceId, count })),
        topErrors: [...sourceErrors.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, 5)
            .map(([sourceId, count]) => ({ sourceId, count })),
        panelActions: [...panelActions.entries()]
            .sort((a, b) => b[1] - a[1])
            .map(([action, count]) => ({ action, count })),
        topGenres: [...genreCounts.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, 10)
            .map(([genre, count]) => ({ genre, count })),
        topAuthors: [...authorCounts.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, 5)
            .map(([author, count]) => ({ author, count })),
        statusBreakdown: [...statusCounts.entries()].map(([status, count]) => ({ status, count })),
        errorTypes: [...errorTypeCount.entries()].sort((a, b) => b[1] - a[1]).map(([type, count]) => ({ type, count }))
    }
}
