import { getAccountProfile } from "../account-sync"
import {
    analyticsConfigured,
    apiSendUsage,
    buildUsageBatch,
    getUsageNoticeState,
    firefoxDataGranted,
    usageAnalyticsEnabled,
    usageRequests,
    usageWatermarkFor,
    type UsagePlatform
} from "./analytics-usage"
import { advanceUsageWatermark, getUsageWatermarks, setUsageWatermark } from "../../core/usage-window"
import { db } from "../../core/db/database"
import { pruneAnalyticsEvents } from "../../core/repositories/analytics"
import { getSettings } from "../../settings"

const platform: UsagePlatform = import.meta.env.BROWSER === "firefox" ? "firefox" : "chrome"

// "waiting" until the one-time notice has been on screen; "off" when the user turned it off (local toggle,
// Firefox's data permission, or a linked account's opt-out, which also covers the account's age rule).
async function usageState(): Promise<"waiting" | "off" | "on"> {
    const settings = await getSettings()
    const account = await getAccountProfile()
    const linked = Boolean(account.token && !account.invalid)
    const granted = platform === "firefox" && (await firefoxDataGranted())
    const accountOptOut = linked && account.analyticsOptOut === true
    if ((await getUsageNoticeState()).shownAt === undefined) return "waiting"
    return usageAnalyticsEnabled(settings, platform, accountOptOut, granted) ? "on" : "off"
}

// Whether this install's usage may be counted at all, by the batches below or by weeb.ltd's search counts.
export async function usageStatsAllowed(): Promise<boolean> {
    return (await usageState()) === "on"
}

// Read the local usage events recorded since the last flush, aggregate to allowlisted
// name+count, and send. Gated on the endpoint being configured, the one-time notice having been shown, and
// the user not having opted out. buildUsageBatch drops anything not on the allowlist so no new local event
// leaks by default. While it is off the watermark keeps moving, and turning it back on moves it to that
// moment, so what came before is never sent.
export async function flushUsageAnalytics(): Promise<void> {
    if (!analyticsConfigured) return
    const state = await usageState()
    // Until the notice has been on screen nothing is sent; what is recorded meanwhile waits for it, and is
    // dropped instead if the user answers it with Off.
    if (state === "waiting") return
    if (state === "off") {
        await setUsageWatermark(Date.now())
        return
    }

    const marks = await getUsageWatermarks()
    const rows = (
        await db.analyticsEvents
            .where("ts")
            .above(Math.min(marks.main, marks.separate ?? marks.main))
            .toArray()
    ).filter(row => row.ts > usageWatermarkFor(row.event, marks))
    if (rows.length === 0) return

    const upTo = rows.reduce((m, r) => (r.ts > m ? r.ts : m), 0)
    const appVersion = browser.runtime.getManifest().version
    // A refused (400) request is dropped: resending it would be refused again and hold the window forever. No
    // answer, a 429 or a 5xx throws and keeps the window for the next flush.
    for (const events of usageRequests(buildUsageBatch(rows))) {
        await apiSendUsage({ client: "extension", platform, appVersion, events })
    }
    await advanceUsageWatermark(upTo)
}

const PRUNED_AT_KEY = "analyticsPrunedAt"
const PRUNE_OVERDUE_MS = 24 * 3_600_000

async function pruneAndStamp(now: number): Promise<void> {
    try {
        await pruneAnalyticsEvents(now)
        await browser.storage.local.set({ [PRUNED_AT_KEY]: now })
    } catch (error) {
        console.warn("[StoryHoard] Analytics prune failed", error)
    }
}

// Firefox drops alarms when the browser closes, and Chrome before 150 only usually keeps them, so a user whose
// sessions are shorter than the alarm's 6 h might never see it fire. Every worker start asks this instead.
// A stamp in the future came from a clock that ran ahead and counts as overdue.
export async function pruneAnalyticsIfOverdue(now = Date.now()): Promise<void> {
    const prunedAt = (await browser.storage.local.get(PRUNED_AT_KEY))[PRUNED_AT_KEY]
    if (typeof prunedAt === "number" && prunedAt <= now && now - prunedAt < PRUNE_OVERDUE_MS) return
    await pruneAndStamp(now)
}

// The 6 h alarm: bound the local events table (the Stats page reads it too), then send what is due.
export async function runAnalyticsAlarm(): Promise<void> {
    await pruneAndStamp(Date.now())
    await flushUsageAnalytics()
}
