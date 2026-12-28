import { whenText } from "../data-sync"
import type { ProfileHeal, ProfileHealth } from "./profile-health"
import type { RelinkReason } from "../updates"

// Sorts what an update check could not do by the action that fixes it, so the page shows one button per
// group instead of one row per error.

export type FixTitle = { mangaId: string; title: string; sourceId: string; detail: string }

export type FixGroups = {
    // Titles whose site has no working source behind it, one row per site. Turning the site back on (or
    // finding the titles elsewhere) fixes every title on it at once.
    sites: Array<{ sourceId: string; titles: FixTitle[] }>
    // Sites that asked for a browser check, as the update check reported them.
    // titleIds names the counted titles by source; a status of an older version has none.
    visit: Array<{
        origin: string
        sourceId: string
        count: number
        openUrl: string
        sampleTitle: string
        titleIds?: Record<string, string[]>
    }>
    // Titles whose page is gone or whose link is missing or unreadable: found again on the user's sites.
    lost: FixTitle[]
    // Temporary trouble (offline, busy, rate limited). The next check retries by itself.
    retry: FixTitle[]
    // Titles the last check left out because their site asked for a pause, one row per site, with the pause's end.
    waiting: Array<{ sourceId: string; mangaIds: string[]; until: number }>
    // A chapter list longer than one check may read. Waiting does not help: every check stops at the same place.
    tooLong: FixTitle[]
    // Sites whose chapter list ends below a chapter their titles already have, worst first.
    short: SiteTitles[]
    // Added sites whose list has stopped working over several checks, one row per site, with the last try to
    // repair it from a visit. A site listed here is not listed again under short.
    broken: Array<
        SiteTitles & {
            state: "degraded" | "broken"
            heal?: ProfileHeal
            healedAt?: number
        }
    >
    // Anything else, shown with its message.
    other: FixTitle[]
    // The titles in a short or broken row that wait for their site: not reached by the last check, or refused in it.
    inRows?: Array<{ sourceId: string; mangaIds: string[]; until: number; refused: FixTitle[] }>
}

// One site's row on a card about its chapter list.
export type SiteTitles = {
    sourceId: string
    // How many titles the last checks counted for the site: 0 when they counted none, so the number is unknown.
    count: number
    // The titles the last checks named for the site, in the order they were checked.
    mangaIds: string[]
    // Set when the site's rate limit kept some of them from being read again: the end of its pause, or 0.
    until?: number
}

type ErrorRow = { mangaId: string; title: string; message: string; sourceId?: string; cause?: string }
export type RelinkRow = { mangaId: string; title: string; sourceId: string; reason?: RelinkReason }
// "visit": this device opens no tab on schedule to read the list, so the title updates when the reader visits.
// "short": the chapter the list ended at, and the higher one the title is saved with, unless it was read past the list.
export type ListRow = {
    mangaId: string
    sourceId: string
    kind: "empty" | "short" | "visit"
    listed?: number
    saved?: number
}

export type UpdateStatusLike = {
    errors?: ErrorRow[]
    relinkTitles?: RelinkRow[]
    needsVerify?: FixGroups["visit"]
    shortLists?: Record<string, number>
    emptyLists?: Record<string, number>
    listTitles?: ListRow[]
    failedTitleIds?: Record<string, string[]>
    causesBySource?: Record<string, Record<string, number>>
    relinkTitleIds?: Record<string, string[]>
    notReachedIds?: Record<string, string[]>
    pausedUntil?: Record<string, number>
}

const LOST_CAUSES = new Set(["http-404", "http-410", "parse"])
const RETRY_CAUSES = new Set(["network", "timeout", "blocked", "http-429"])
// Trouble that ends by itself: the next check tries again.
export const isRetryCause = (cause: string): boolean => RETRY_CAUSES.has(cause) || /^http-5\d\d$/.test(cause)

// Older stored statuses have no cause on their rows, so the message is read as a fallback.
function causeOf(row: ErrorRow): string {
    if (row.cause) return row.cause
    const status = /status (\d{3})/.exec(row.message)?.[1]
    if (status) return `http-${status}`
    if (/request limit/i.test(row.message)) return "request-limit"
    if (/timed out/i.test(row.message)) return "timeout"
    if (/^request failed$/i.test(row.message.trim())) return "network"
    return "other"
}

const RELINK_DETAIL: Record<RelinkReason, string> = {
    "no-link": "No link saved",
    "site-off": "Site not connected",
    "bad-link": "Link can't be read"
}

const ERROR_DETAIL: Record<string, string> = {
    "http-404": "Page gone",
    "http-410": "Page gone",
    parse: "Page changed",
    network: "Site didn't answer",
    timeout: "Site too slow",
    "request-limit": "List too long to read",
    blocked: "Site busy",
    "http-429": "Too many requests"
}

export const errorDetail = (row: ErrorRow): string => ERROR_DETAIL[causeOf(row)] ?? row.message
// The detail as a page says it. A row the reader hid is remembered by the stored one.
export const plainDetail = (detail: string): string => (/\bstatus \d{3}\b/.test(detail) ? "Site had a problem" : detail)
export const relinkDetail = (row: RelinkRow): string => RELINK_DETAIL[row.reason ?? "no-link"]

// Every title to relink. The stored rows are capped and the ids are not, so a title that has no row is taken to need
// what the others of its site need, and has no name here.
export function relinkRows(status: UpdateStatusLike | null | undefined): RelinkRow[] {
    const rows = status?.relinkTitles ?? []
    const named = new Set(rows.map(row => row.mangaId))
    const reasons = new Map<string, RelinkReason>()
    for (const { sourceId, reason = "no-link" } of rows) {
        if (reason === "site-off" || !reasons.has(sourceId)) reasons.set(sourceId, reason)
    }
    const unnamed = Object.entries(status?.relinkTitleIds ?? {}).flatMap(([sourceId, ids]) => {
        const reason = reasons.get(sourceId) ?? "site-off"
        return ids.filter(id => !named.has(id)).map(mangaId => ({ mangaId, title: "", sourceId, reason }))
    })
    return [...rows, ...unnamed]
}

// Every title that failed, those past the stored rows included. A title without a row is taken to have failed like the
// others of its site: for a moment if any of them did, as the other kinds keep their rows first.
export function errorRows(status: UpdateStatusLike | null | undefined): ErrorRow[] {
    const rows = status?.errors ?? []
    const named = new Set(rows.map(row => row.mangaId))
    const unnamed = Object.entries(status?.failedTitleIds ?? {}).flatMap(([sourceId, ids]) => {
        const missing = ids.filter(id => !named.has(id))
        if (missing.length === 0) return []
        const siteRows = rows.filter(row => row.sourceId === sourceId)
        const counted = Object.entries(status?.causesBySource?.[sourceId] ?? {}).sort((a, b) => b[1] - a[1])
        const causes = [...siteRows.map(causeOf), ...counted.map(([cause]) => cause)]
        const cause = causes.find(isRetryCause) ?? causes[0] ?? "network"
        const code = /^http-(\d{3})$/.exec(cause)?.[1]
        const message =
            siteRows.find(row => causeOf(row) === cause)?.message ??
            (code ? `Request failed with status ${code}` : "Last check failed")
        return missing.map(mangaId => ({ mangaId, title: "", message, sourceId, cause }))
    })
    return [...rows, ...unnamed]
}

const titleCount = (counts: Record<string, number> | undefined, sourceId: string): number => {
    const n = counts?.[sourceId]
    return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0
}

export function groupUpdateProblems(
    status: UpdateStatusLike | null | undefined,
    health: Readonly<Record<string, ProfileHealth>> = {}
): FixGroups {
    const groups: FixGroups = {
        sites: [],
        visit: status?.needsVerify ?? [],
        lost: [],
        retry: [],
        waiting: [],
        tooLong: [],
        short: [],
        broken: [],
        other: []
    }
    const bySite = new Map<string, FixTitle[]>()
    const endOf = (sourceId: string) => status?.pausedUntil?.[sourceId] ?? 0
    // Titles their site's rate limit kept from being read.
    const paused = new Set(Object.values(status?.notReachedIds ?? {}).flat())
    const seen = new Set(paused)
    for (const row of relinkRows(status)) {
        if (seen.has(row.mangaId)) continue
        seen.add(row.mangaId)
        const reason = row.reason ?? "no-link"
        const title: FixTitle = {
            mangaId: row.mangaId,
            title: row.title,
            sourceId: row.sourceId,
            detail: relinkDetail(row)
        }
        if (reason === "site-off") {
            const list = bySite.get(row.sourceId) ?? []
            list.push(title)
            bySite.set(row.sourceId, list)
        } else {
            groups.lost.push(title)
        }
    }
    groups.sites = [...bySite]
        .map(([sourceId, titles]) => ({ sourceId, titles }))
        .sort((a, b) => b.titles.length - a.titles.length)
    for (const row of errorRows(status)) {
        if (seen.has(row.mangaId)) continue
        seen.add(row.mangaId)
        const cause = causeOf(row)
        if (cause === "http-429") paused.add(row.mangaId)
        const title: FixTitle = {
            mangaId: row.mangaId,
            title: row.title,
            sourceId: row.sourceId ?? "",
            detail: errorDetail(row)
        }
        if (LOST_CAUSES.has(cause)) groups.lost.push(title)
        else if (cause === "request-limit") groups.tooLong.push(title)
        else if (isRetryCause(cause)) groups.retry.push(title)
        else groups.other.push(title)
    }
    // A list that was read before is still short while its title waits to be read again. Any other trouble with a
    // title is newer than that, and the title is listed there only.
    const elsewhere = new Set(
        [
            ...groups.sites.flatMap(site => site.titles),
            ...groups.lost,
            ...groups.retry,
            ...groups.tooLong,
            ...groups.other
        ]
            .map(title => title.mangaId)
            .filter(mangaId => !paused.has(mangaId))
    )
    const siteTitles = (sourceId: string, kinds: ReadonlyArray<"empty" | "short">): SiteTitles => {
        const listed = [
            ...new Set(
                (status?.listTitles ?? [])
                    .filter(row => row.sourceId === sourceId && kinds.some(kind => kind === row.kind))
                    .map(row => row.mangaId)
            )
        ]
        const mangaIds = listed.filter(mangaId => !elsewhere.has(mangaId))
        const counted = kinds.reduce((n, kind) => n + titleCount(status?.[`${kind}Lists`], sourceId), 0)
        return {
            sourceId,
            count: Math.max(counted, listed.length) - (listed.length - mangaIds.length),
            mangaIds,
            ...(mangaIds.some(mangaId => paused.has(mangaId)) ? { until: endOf(sourceId) } : {})
        }
    }
    groups.broken = Object.entries(health)
        .filter(([, record]) => record.state === "degraded" || record.state === "broken")
        .map(([sourceId, record]) => ({
            ...siteTitles(sourceId, ["empty", "short"]),
            state: record.state as "degraded" | "broken",
            ...(record.heal ? { heal: record.heal } : {}),
            ...(record.healedAt !== undefined ? { healedAt: record.healedAt } : {})
        }))
        .sort((a, b) => b.count - a.count || (a.sourceId < b.sourceId ? -1 : 1))
    // A site that wants a browser check says nothing about its lists until it has had one.
    const listedOnce = new Set([...groups.broken, ...groups.visit].map(row => row.sourceId))
    groups.short = Object.keys(status?.shortLists ?? {})
        .filter(sourceId => !listedOnce.has(sourceId))
        .map(sourceId => siteTitles(sourceId, ["short"]))
        .filter(row => row.count > 0)
        .sort((a, b) => b.count - a.count)
    const rows = [...groups.broken, ...groups.short]
    const shown = new Set(rows.flatMap(row => row.mangaIds))
    const inRows = rows
        .filter(row => row.until !== undefined)
        .map(({ sourceId, mangaIds, until = 0 }) => ({
            sourceId,
            mangaIds: mangaIds.filter(id => status?.notReachedIds?.[sourceId]?.includes(id)),
            until,
            refused: groups.retry.filter(title => mangaIds.includes(title.mangaId))
        }))
    if (inRows.length > 0) groups.inRows = inRows
    groups.retry = groups.retry.filter(title => !shown.has(title.mangaId))
    groups.waiting = Object.entries(status?.notReachedIds ?? {})
        .map(([sourceId, ids]) => ({ sourceId, mangaIds: ids.filter(id => !shown.has(id)), until: endOf(sourceId) }))
        .filter(row => row.mangaIds.length > 0)
    return groups
}

// The groups without the chapter-list rows the reader closed. Titles that wait for their site in such a row are listed
// by themselves then.
export function openGroups(groups: FixGroups, hidden: Readonly<Record<string, true>>): FixGroups {
    const short = groups.short.filter(row => !hidden[fixShortKey(row.sourceId)])
    const broken = groups.broken.filter(row => !hidden[fixBrokenKey(row.sourceId)])
    const open = new Set([...short, ...broken].map(row => row.sourceId))
    const closed = (groups.inRows ?? []).filter(row => !open.has(row.sourceId))
    const waiting = new Map(groups.waiting.map(row => [row.sourceId, row]))
    for (const { sourceId, mangaIds, until } of closed) {
        if (mangaIds.length === 0) continue
        const listed = waiting.get(sourceId)?.mangaIds ?? []
        waiting.set(sourceId, { sourceId, mangaIds: [...listed, ...mangaIds], until })
    }
    return {
        ...groups,
        retry: [...groups.retry, ...closed.flatMap(row => row.refused)],
        waiting: [...waiting.values()],
        short,
        broken
    }
}
// What "Retry now" checks: the titles that were not reached, and every failed one except those a check cannot help.
// The rows are only the first failures of a check, so the ids it kept are what counts.
export function retryTitleIds(status: UpdateStatusLike, groups: FixGroups): string[] {
    const elsewhere = new Set([...groups.lost, ...groups.tooLong, ...groups.other].map(title => title.mangaId))
    return [
        ...new Set([
            ...Object.values(status.notReachedIds ?? {}).flat(),
            ...groups.retry.map(title => title.mangaId),
            ...Object.values(status.failedTitleIds ?? {}).flat()
        ])
    ].filter(mangaId => !elsewhere.has(mangaId))
}

// The titles listed as waiting by themselves, and all that wait, those in a row about their chapter list included.
export const listedWaiting = (groups: FixGroups): number =>
    groups.waiting.reduce((n, row) => n + row.mangaIds.length, 0)
export const waitingCount = (groups: FixGroups): number =>
    (groups.inRows ?? []).reduce((n, row) => n + row.mangaIds.length, listedWaiting(groups))

const clockText = (at: number) => new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })

export function waitingLine(until: number, now: number, readBefore = false): string {
    const pause = `Not checked ${readBefore ? "again" : "yet"}: the site asked for a pause.`
    if (until > now) return `${pause} Nothing is sent to it before ${clockText(until)}.`
    return `${pause} The next check ${readBefore ? "tries again" : "starts with these titles"}.`
}

// A site row counts in the page's totals by its titles, and as one problem when how many is unknown.
export const siteProblemCount = (row: SiteTitles): number => Math.max(1, row.count)

// The line under a site that stopped listing chapters: what the last repair from a visit came to.
export function brokenHealLine(row: FixGroups["broken"][number], now: number): string {
    if (row.heal?.rolledBack) return "Went back to the earlier list."
    if (row.heal && !row.heal.ok) return row.heal.message ? `Last try: ${row.heal.message}` : ""
    return row.healedAt !== undefined ? `Repaired ${whenText(row.healedAt, now)}.` : ""
}

export const SITE_TITLE_PREVIEW = 3

export type SiteTitleNames = {
    names: Array<{ mangaId: string; name: string }>
    // Titles not named above: the rest of the library's titles, and any the check counted without naming.
    more: number
    // Some of the "more" are library titles, so the list can be opened in full.
    canShowAll: boolean
    // The check named titles, and none of them is in the library any more.
    allRemoved: boolean
}

// The titles a site's chapter-list warning is about, by the name the library shows now (undefined from titleOf
// means the title is no longer in the library). Until the library has loaded nothing is named or
// called gone, since every title would look missing.
export function siteTitleNames(
    row: Pick<SiteTitles, "count" | "mangaIds">,
    titleOf: (mangaId: string) => string | undefined,
    libraryLoaded: boolean,
    limit = SITE_TITLE_PREVIEW
): SiteTitleNames {
    if (!libraryLoaded) return { names: [], more: 0, canShowAll: false, allRemoved: false }
    const kept = row.mangaIds.flatMap(mangaId => {
        const title = titleOf(mangaId)
        return title === undefined ? [] : [{ mangaId, name: title.trim() || "Untitled" }]
    })
    const names = kept.slice(0, limit)
    const unnamed = Math.max(0, row.count - row.mangaIds.length)
    return {
        names,
        more: kept.length - names.length + unnamed,
        canShowAll: kept.length > names.length,
        allRemoved: row.mangaIds.length > 0 && kept.length === 0
    }
}

// An update check as its progress record shows it. How many titles it checked is only there once it has finished.
export type CheckRun = { running: boolean; startedAt: number; at?: number; checked?: number }

// What a re-check came to, for a problem that is still listed after it. Undefined when no check ran.
export function recheckNote(run: CheckRun | undefined): string {
    if (run?.checked === undefined) return "The check stopped before it finished. Try again."
    if (run.checked === 0) return "Nothing could be read this time. Try again later."
    return `Checked again at ${clockText(run.startedAt)}, but this is not fixed yet.`
}

// The same for a site whose browser check was opened first. sent is whether the check sent the reader's browser session,
// undefined for a site that has no such choice, and ticked is how the box stands now.
export function visitNote(run: CheckRun | undefined, sent: boolean | undefined, ticked = sent): string {
    if (run?.checked === undefined) return recheckNote(run)
    const again = "The site asked for a browser check again"
    if (sent === false)
        return `${again}. ${ticked ? "Open" : "Tick 'Use my browser session' and open"} it once more to let update checks use the one you passed.`
    return `${again}${sent ? ", even with your browser session" : ""}. A chapter you open there is still recorded, and newer ones too if its page lists them.`
}

// The Fix updates page keeps the rows a user closed under this storage key, by these row keys.
export const FIXIT_HIDDEN_KEY = "fixitHidden"
export const fixRowKey = (title: FixTitle) => `${title.mangaId}|${title.detail}`
export const fixVisitKey = (origin: string) => `visit|${origin}`
export const fixShortKey = (sourceId: string) => `short|${sourceId}`
export const fixBrokenKey = (sourceId: string) => `broken|${sourceId}`

// How many titles the Fix updates page still shows, leaving out the rows the user closed there.
export function countFixProblems(all: FixGroups, hidden: Readonly<Record<string, true>> = {}): number {
    const groups = openGroups(all, hidden)
    const shown = (titles: FixTitle[]) => titles.filter(title => !hidden[fixRowKey(title)]).length
    return (
        groups.sites.reduce((n, site) => n + shown(site.titles), 0) +
        groups.visit.filter(row => !hidden[fixVisitKey(row.origin)]).reduce((n, row) => n + row.count, 0) +
        shown(groups.lost) +
        shown(groups.retry) +
        listedWaiting(groups) +
        shown(groups.tooLong) +
        [...groups.short, ...groups.broken].reduce((n, row) => n + siteProblemCount(row), 0) +
        shown(groups.other)
    )
}

// Titles whose link to a site is missing, broken or on a site that is off: the ones the Relink page lists.
export function relinkCandidates(groups: FixGroups): FixTitle[] {
    return [...groups.sites.flatMap(site => site.titles), ...groups.lost]
}

export function hasFixItWork(groups: FixGroups): boolean {
    return (
        groups.sites.length > 0 ||
        groups.visit.length > 0 ||
        groups.lost.length > 0 ||
        groups.retry.length > 0 ||
        groups.waiting.length > 0 ||
        groups.tooLong.length > 0 ||
        groups.short.length > 0 ||
        groups.broken.length > 0 ||
        groups.other.length > 0
    )
}

// A title that is only a site's hostname ("mangadex.org"), left by an older capture. That capture took
// the URL's hostname, which is always lowercase, so a dotted name with capitals ("Dr.STONE") is a title.
export function isHostnameTitle(title: string): boolean {
    return /^(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(title.trim())
}
