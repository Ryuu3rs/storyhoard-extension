// The usage-analytics window: everything at or before a watermark has been sent or dropped. Plain storage,
// so settings and account changes can restart the window without loading the analytics client.

const ANALYTICS_WATERMARK_KEY = "analyticsUsageWatermark"
const SEPARATE_WATERMARK_KEY = "analyticsUnconfirmedWatermark"

// main covers every name; separate is an old build's watermark for the names it sent on their own, kept
// until a flush has caught it up.
export type UsageWatermarks = { main: number; separate?: number }

export async function getUsageWatermarks(): Promise<UsageWatermarks> {
    const stored = await browser.storage.local.get([ANALYTICS_WATERMARK_KEY, SEPARATE_WATERMARK_KEY])
    const main = (stored[ANALYTICS_WATERMARK_KEY] as number | undefined) ?? 0
    const separate = stored[SEPARATE_WATERMARK_KEY]
    return typeof separate === "number" ? { main, separate } : { main }
}

// Nothing at or before this is still to send.
export async function getUsageWatermark(): Promise<number> {
    const { main, separate } = await getUsageWatermarks()
    return Math.min(main, separate ?? main)
}

// Both marks are written in one call, and the separate one is removed only once it equals main, so a worker
// stopped between the two calls leaves a state that still sends each row exactly once.
async function setUsageWatermarks({ main, separate }: UsageWatermarks): Promise<void> {
    if (separate === undefined) {
        await browser.storage.local.set({ [ANALYTICS_WATERMARK_KEY]: main })
        return
    }
    await browser.storage.local.set({
        [ANALYTICS_WATERMARK_KEY]: main,
        [SEPARATE_WATERMARK_KEY]: Math.max(separate, main)
    })
    if (separate <= main) await browser.storage.local.remove(SEPARATE_WATERMARK_KEY)
}

export async function setUsageWatermark(ts: number): Promise<void> {
    const { separate } = await getUsageWatermarks()
    await setUsageWatermarks(separate === undefined ? { main: ts } : { main: ts, separate: ts })
}

// Only moves forward, so a window restart made while a flush was sending is never undone.
export async function advanceUsageWatermark(ts: number): Promise<void> {
    const { main, separate } = await getUsageWatermarks()
    if (separate === undefined) {
        if (ts > main) await setUsageWatermarks({ main: ts })
        return
    }
    await setUsageWatermarks({ main: Math.max(main, ts), separate: Math.max(separate, ts) })
}

// Analytics starts (or starts again) now: nothing recorded before this moment is ever sent.
export async function restartUsageWindow(now = Date.now()): Promise<void> {
    await setUsageWatermark(now)
}
