// What the last check of each title and site went through, in fixed words and numbers, for the support log. Only the
// running update check notes anything here, one title at a time. No address, no site name and no error text goes in.
// Local to this device: no backup, export or sync reads it.

export type CheckedTitle = {
    at: number
    // Why the last check gave up, one of the fixed causes. The list below is then the one read before, at `listAt`.
    why?: string
    listAt?: number
    count?: number
    first?: number
    last?: number
    // The chapter next below the last.
    below?: number
}
export type CheckedSite = { at: number; mangaId: string; steps: string[]; seconds: number; why?: string }

export const CHECKED_TITLES_KEY = "supportCheckedTitles"
export const CHECKED_SITES_KEY = "supportCheckedSites"

const HOUR_MS = 60 * 60 * 1000
const KEEP_MS = 60 * 24 * HOUR_MS
const MAX_STEPS = 14

type Step = { text: string; times: number; seconds: number }
// What an opened page is at one look at it: a bot check, just being replaced, without what it was opened for, or done.
export type Look = "check" | "gone" | "bare" | "shown"
const LOOKS = { check: "bot check on the page", gone: "the page was being replaced", bare: "list not there yet" }

type Trace = {
    mangaId: string
    sourceId: string
    began: number
    steps: Step[]
    tab?: string
    wasChecked?: boolean
    wasBare?: boolean
} & Omit<CheckedTitle, "at">

let running: Trace | undefined
let titles: Record<string, CheckedTitle> = {}
let sites: Record<string, CheckedSite> = {}

export function beginTrace(mangaId: string, sourceId: string): void {
    running = { mangaId, sourceId, began: Date.now(), steps: [] }
}

// The title being checked right now.
export const tracedTitle = (): string | undefined => running?.mangaId

// `tab` is the address a tab was opened for: a tab of another job, opened meanwhile, is not part of this check.
export function traceStep(text: string, tab?: string): void {
    if (!running || (tab !== undefined && tab !== running.tab)) return
    const seconds = Math.max(0, Math.round((Date.now() - running.began) / 1000))
    const last = running.steps.at(-1)
    if (last?.text === text) Object.assign(last, { times: last.times + 1, seconds })
    else if (running.steps.length < MAX_STEPS) running.steps.push({ text, times: 1, seconds })
}

export function traceAnswer<T extends { status: number }>(answer: Promise<T>): Promise<T> {
    void answer.then(
        ({ status }) => traceStep(`answered ${status}`),
        () => traceStep("no answer")
    )
    return answer
}

export function traceTab(address: string): void {
    if (running) running.tab = address
    traceStep("opened in a tab")
}

export function traceLook(saw: Look, tab: string): void {
    if (!running || tab !== running.tab) return
    if (saw === "check") running.wasChecked = true
    else if (saw !== "gone" && running.wasChecked) {
        running.wasChecked = false
        traceStep("bot check passed by itself")
    }
    if (saw === "bare") running.wasBare = true
    if (saw !== "shown") traceStep(LOOKS[saw])
    else if (running.wasBare) traceStep("the list came late")
}

export const traceLinks = (html: string): void => traceStep(`${html.match(/<a\s/gi)?.length ?? 0} links on the page`)

export function traceTabFailure(error: unknown): void {
    const message = error instanceof Error ? error.message : ""
    if (message.includes("timed out")) traceStep("the page never finished loading")
    else traceStep(message.includes("redirected") ? "the page led to another site" : "the page could not be read")
}

export function traceList(chapters: readonly { sortKey: number }[]): void {
    if (!running) return
    const numbers = chapters.map(({ sortKey }) => sortKey).filter(Number.isFinite)
    running.count = chapters.length
    delete running.first
    delete running.last
    delete running.below
    if (numbers.length === 0) return
    running.first = numbers.reduce((a, b) => Math.min(a, b))
    const last = numbers.reduce((a, b) => Math.max(a, b))
    running.last = last
    const below = numbers.reduce((a, b) => (b < last ? Math.max(a, b) : a), -Infinity)
    if (below > -Infinity) running.below = below
}

export function traceGaveUp(cause: string): void {
    if (running) running.why = cause
}

// Told when the check is through with a title, and without one when its run has ended.
let tellEnd: ((mangaId?: string) => void) | undefined
export const onTraceEnd = (tell: typeof tellEnd): void => void (tellEnd = tell)
export const endTraceRun = (): void => tellEnd?.()

// Closes the trace of the title and answers why its check gave up, if it did.
export function endTrace(): string | undefined {
    if (!running) return undefined
    const { mangaId, sourceId, began, steps, count, first, last, below, why } = running
    running = undefined
    tellEnd?.(mangaId)
    const at = Date.now()
    if (count !== undefined)
        steps.push({ text: `${count} chapters read`, times: 1, seconds: Math.round((at - began) / 1000) })
    titles[mangaId] = {
        at,
        ...(why ? { why } : {}),
        ...(count !== undefined && !why ? { listAt: at, count } : {}),
        ...(first !== undefined && last !== undefined && !why
            ? { first, last, ...(below === undefined ? {} : { below }) }
            : {})
    }
    // A title that only waits for its turn says nothing of the site. The one its site gave up on says more than the next
    // one that went well. An empty list is no reason to give up on a site, but worth telling.
    if (count === undefined && !why) return undefined
    const trouble = why ?? (count === 0 ? "empty" : undefined)
    if (!trouble && sites[sourceId]?.why) return undefined
    sites[sourceId] = {
        at,
        mangaId,
        steps: steps.map(({ text, times, seconds }) => `${text}${times > 1 ? ` x${times}` : ""} (${seconds} s)`),
        seconds: Math.round((at - began) / 1000),
        ...(trouble ? { why: trouble } : {})
    }
    return why
}

export async function savedTraces(): Promise<{
    titles: Record<string, CheckedTitle>
    sites: Record<string, CheckedSite>
}> {
    const stored = await browser.storage.local.get([CHECKED_TITLES_KEY, CHECKED_SITES_KEY])
    return {
        titles: (stored[CHECKED_TITLES_KEY] as Record<string, CheckedTitle> | undefined) ?? {},
        sites: (stored[CHECKED_SITES_KEY] as Record<string, CheckedSite> | undefined) ?? {}
    }
}

// Written together with the schedule of the check, never per title.
export async function saveTraces(): Promise<void> {
    const fresh = { titles, sites }
    if (Object.keys(fresh.titles).length === 0) return
    titles = {}
    sites = {}
    const stored = await savedTraces()
    for (const [id, checked] of Object.entries(fresh.titles)) {
        const { at: _at, why: _why, ...list } = stored.titles[id] ?? { at: 0 }
        stored.titles[id] = checked.count === undefined ? { ...list, ...checked } : checked
    }
    for (const [id, site] of Object.entries(fresh.sites)) {
        const before = stored.sites[id]
        // The title a site gave up on says more than the next one that went well right after it.
        if (!before?.why || site.why || site.at - before.at > HOUR_MS) stored.sites[id] = site
    }
    for (const rows of [stored.titles, stored.sites])
        for (const [id, { at }] of Object.entries(rows)) if (Date.now() - at > KEEP_MS) delete rows[id]
    await browser.storage.local.set({ [CHECKED_TITLES_KEY]: stored.titles, [CHECKED_SITES_KEY]: stored.sites })
}
