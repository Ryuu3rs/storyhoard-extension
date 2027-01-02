import type { SourceLinkRecord } from "@amr/contracts"
import { sourceRegistry } from "@amr/sources"
import { isNumberedChapter, latestNumberedChapter, SourceChallengeError, SourceRequestError } from "@amr/source-sdk"
import { normalizeTitle } from "@amr/normalize"
import { db, type LibraryManga } from "../../core/db/database"
import { seriesMatchers } from "../../core/chapter-urls"
import { applyUpdateCheckResult, useListedLatest } from "../../core/repositories/library"
import { recordMetadataLookup, setGenres, type MetadataFound } from "../../core/repositories/titles"
import {
    chaptersForUpdateCheck,
    listedBefore,
    clampIdSizedChapterNumbers,
    repairMangahubChapters
} from "../../core/repositories/chapters"
import { restoreSourceLink } from "../../core/repositories/shadows"
import {
    chaptersForLanguage,
    chaptersOfOwnSite,
    checkSourcePermission,
    detectedTitleLinks,
    followMovedSeries,
    getMangaChapters,
    hiddenTabOpen,
    inSlowLane,
    isDetectedSourceId,
    isProfileSource,
    isSeriesGone,
    isTabListSource,
    isTrackingOnlySource,
    lacksSiteAccess,
    listChaptersForSource,
    listMangaChapters,
    listPageOf,
    listSourceLabels,
    listSourcePingTargets,
    onSiteApprovalsChanged,
    onSourceDomain,
    readProfileHealth,
    recordChallengedSites,
    recordProfileRuns,
    resolveGenresFor,
    rollBackHealedRecipe,
    searchManga,
    type ListRow,
    type ProfileRunObservation,
    type UpdateCheckRequest
} from "../sources"
import { abortCoverRecheck, findMissingCover, mayFillCover, saveCoverImage } from "../library"
import { abortAniListSync, answerStatus } from "../anilist"
import { isAdultCoverFor, resolveMetadata } from "../metadata"
import { beginTrace, endTrace, endTraceRun, saveTraces, traceGaveUp, traceList } from "../../core/check-trace"
import { diag } from "../../core/log"
import { onAndroid } from "../../core/platform"
import { getSettings } from "../../settings"
import { updateCheckCause, type RelinkReason } from "./update-check-cause"
import {
    capErrorRows,
    capRelinkRows,
    dropSettledTitles,
    keepUnreadLists,
    countIds,
    mergeRetryStatus,
    mergeSiteOffTitles,
    mergeSourceStatus,
    mergeTitleStatus,
    type CheckedLibrary,
    type MergeableStatus
} from "./update-status-merge"
import {
    AMO_ADDON_API_URL,
    amoListingUrl,
    installNow,
    isNewerVersion,
    parseAmoAddon,
    selfUpdateAllowed,
    whileBusy,
    type FirefoxStoreUpdate
} from "../self-update"
import {
    beginRound,
    HOST_MIN_GAP_MS,
    HostQueue,
    hostOf,
    isBackedOff,
    isCheckDead,
    pauseEnd,
    pruneBackoff,
    recordHostBlock,
    recordHostSuccess,
    ROUNDS_KEY,
    runBudget,
    runningRound,
    selectDueTitles,
    siteLookup,
    sourceKey,
    type HostBackoff,
    type Rounds,
    type RunBudget
} from "./update-schedule"
import { SiteTurns } from "./site-turns"
import { answersInARow, askOrder, checkedAt, noteRefusal, type LastChecked, type Refused } from "./ask-order"
import {
    EXTENSION_UPDATE_INTERVAL_HOURS,
    GITHUB_RELEASES_URL,
    scheduleUpdateContinuation
} from "../../background/alarms"
import { isBotBlocked } from "../on-page"
import { ID_SIZED_CHAPTER_MIN, purgeStaleMangahubChapterRows } from "./chapter-cache"
import {
    linksEndAt,
    listRenderedChapters,
    lookFurther,
    noteLook,
    silenceOf,
    titlesBehind,
    titlesSharing,
    waitsForPage,
    wantsPage,
    type ListAddresses
} from "./further-lists"
import { delay, type HandlerMap } from "../../background/handler-types"
import { userSourcesReady } from "../../background/user-sources-ready"
import { KeyedView, ViewSummary, titleKeys } from "../../core/views/keyed-view"
import { titleRows } from "../../core/views/title-rows"
import { changeBus } from "../../core/events"
import { UNLISTED_SOURCE_LABEL } from "../../core/source-labels"
import { keepNotice, notifyNewChapters } from "./notifications"

// Failed titles kept in the stored status, enough for the fix-it page to list each one.
const ERROR_ROWS_CAP = 200
// Titles to relink kept in the stored status, and one of each site beyond that. A whole retired site behind a library
// must not make it unbounded.
const RELINK_TITLES_CAP = 200
// Titles with an empty or short list kept in the stored status, so each title's page can say so.
const LIST_TITLES_CAP = 200
// The rows of titles that update on a visit are not capped: that row is all that says a title was not checked.
const capListRows = <T extends Record<string, unknown>>(rows: T[]): T[] => {
    let listed = 0
    return rows.filter(row => row["kind"] === "visit" || ++listed <= LIST_TITLES_CAP)
}

let updateCheckRunning = false
let updateCheckAborted = false
// When the update alarm rang during a check that still runs.
let rangAt: number | undefined
let genreBackfillRunning = false
let genreBackfillAborted = false

// How long to wait before the metadata pass re-tries a title it already checked, so a
// permanent no-match (or a source with no genres) isn't re-queried every startup.
const META_RETRY_MS = 7 * 24 * 60 * 60 * 1000

// Signal any running long, rate-limited background loop to stop at its next
// between-items boundary. Both the update check AND the genre backfill are per-item
// loops with a ~350ms delay each, so both must yield. Answers whether one still runs.
export function abortLongRunningTasks(): boolean {
    if (updateCheckRunning) updateCheckAborted = true
    if (genreBackfillRunning) genreBackfillAborted = true
    installAskedAt = Date.now()
    return updateCheckRunning || genreBackfillRunning
}

// A crashed check (service worker killed mid-loop - browser closed, SW
// terminated/evicted) leaves updateProgress.running: true in storage forever:
// nothing but a fresh check's writeProgress() call ever flips it back, and the
// in-memory updateCheckRunning guard resets to false on every SW restart, so it
// can't tell a genuinely running check apart from a dead one. Treat a stored
// running: true that isCheckDead calls silent as dead rather than trusting it forever.
type UpdateProgress = {
    running: boolean
    done: number
    total: number
    currentTitle?: string
    sourceId?: string
    startedAt: number
    // When this was written.
    at?: number
    // How many titles the check got a chapter list for, once it has finished. Missing for one that was stopped.
    checked?: number
    // Of those, how many had a list that was empty or too short, and how many titles only update on a visit.
    cut?: number
    onVisit?: number
}

const sumOf = (...counts: Map<string, number>[]) =>
    counts.flatMap(map => [...map.values()]).reduce((sum, n) => sum + n, 0)

// Proactively clear a stale "running" progress record left by a check whose
// service worker was killed mid-loop (browser closed, SW evicted, or - the case
// that bricked installs - an extension update landing while a check ran). Called
// each time the background starts: the in-memory updateCheckRunning
// guard is definitionally false in a freshly-started worker, so any persisted
// running: true at that point belongs to a dead check and nothing else will ever
// flip it back. Without this the check UI showed "running" forever until the next
// user-triggered check happened to hit the reactive stale-recovery in the
// updates:check handler. Leaves done/total/startedAt intact for display.
export async function clearStaleUpdateProgress(): Promise<void> {
    const stored = (await browser.storage.local.get("updateProgress"))["updateProgress"] as UpdateProgress | undefined
    // What the check found before it was stopped is told now, as at the end of every check.
    // An update that waits must not go in between the note that it was told and the telling.
    await whileBusy(announceFound).catch(() => {})
    // Re-check the in-memory guard AFTER the async get: a start fires this unawaited
    // while an overdue alarm can start a real check in the same fresh worker moments
    // later. If that check is now running, its progress record is live - clearing it
    // would flip the UI to "not running" mid-check until the next per-title write. The
    // guard is same-worker-accurate, so this reliably distinguishes a dead record from
    // a freshly-started one.
    if (!stored?.running || updateCheckRunning) return
    // Re-read immediately before writing: a full check can start AND finish between the
    // first get() above and here (an overdue alarm firing checkUpdates in the same fresh
    // worker), writing its own fresh progress. Writing {...stored} would then resurrect
    // the dead run's done/total over the real one. Only clear if the record is still the
    // exact stale one we read - same startedAt, still running.
    const current = (await browser.storage.local.get("updateProgress"))["updateProgress"] as UpdateProgress | undefined
    if (current?.running && current.startedAt === stored.startedAt && !updateCheckRunning) {
        await browser.storage.local.set({
            updateProgress: { ...current, running: false } satisfies UpdateProgress
        })
        // The titles it did not get to would wait for the next ring, up to a day later. One that was stopped at its first
        // title may be stopped there each time, so it is not begun again at once.
        if (current.done > 0) await goOnWithStoppedCheck().catch(() => {})
    }
}

const LAST_CHECKED_KEY = "updateLastChecked"
const WENT_ON_KEY = "updateWentOnAt"

// Once for each state of the saved check times. A check stopped before it saved any would ask for the same titles again,
// every minute if it is stopped there each time.
async function goOnWithStoppedCheck(): Promise<void> {
    const stored = await browser.storage.local.get([LAST_CHECKED_KEY, WENT_ON_KEY])
    const times = Object.values((stored[LAST_CHECKED_KEY] ?? {}) as LastChecked)
    const newest = times.reduce((latest, at) => Math.max(latest, at), 0)
    if (stored[WENT_ON_KEY] === newest) return
    await browser.storage.local.set({ [WENT_ON_KEY]: newest })
    await scheduleUpdateContinuation()
}

const HOST_BACKOFF_KEY = "updateHostBackoff"
const REFUSED_KEY = "updateRefused"
// Mid-run saves of the per-title check times, after this many titles or this long, whichever comes first, so
// a worker killed mid-run loses little. The run also saves them when it ends, aborts or throws.
const SCHEDULE_FLUSH_EVERY = 20
const SCHEDULE_FLUSH_EVERY_MS = 60_000
// Sooner in a run on the schedule: one begins a minute after every start of the browser, and what a short session read
// but did not save would be asked for again in the next one, before all others.
const SCHEDULED_RUN_FLUSH_EVERY_MS = 10_000
const TITLE_PAUSE_MS = 400
// When each source and host was last asked, kept between runs so one started right after another still leaves the
// pause.
const listTurns = new SiteTurns()
// The turns taken for something else than a list, so that a check leaves its pause after those too.
const asideTurns = new SiteTurns()
const LET_GO_FIRST_MS = 250
// Whether the running check has more titles on a host.
let hasMoreToCheck: (host: string) => boolean = () => false
// What asks a site aside stops for this long when the reader installs an update, which waits for it.
const INSTALL_WAIT_MS = 30_000
let installAskedAt = -Infinity
// The back-offs of the running check, which writes them over the stored ones as it goes.
let runBackoff: HostBackoff | undefined

type Schedule = {
    lastChecked: LastChecked
    backoff: HostBackoff
    refused: Refused
    rounds: Rounds
}

async function readSchedule(): Promise<Schedule> {
    const stored = await browser.storage.local.get([LAST_CHECKED_KEY, HOST_BACKOFF_KEY, REFUSED_KEY, ROUNDS_KEY])
    const read = <T extends object>(key: string) => {
        const value = stored[key]
        return (value !== null && typeof value === "object" ? { ...value } : {}) as T
    }
    const rounds = stored[ROUNDS_KEY]
    return {
        lastChecked: read(LAST_CHECKED_KEY),
        backoff: read(HOST_BACKOFF_KEY),
        refused: read(REFUSED_KEY),
        rounds: Array.isArray(rounds) ? [...rounds] : []
    }
}

// The titles a check found a new chapter of and the reader was not told about yet, with the new-chapter time and the
// read number each had before. Kept from just before the chapter is stored, because the browser can stop the background
// at any time.
const TO_ANNOUNCE_KEY = "updateToAnnounce"
type FoundTitles = Record<string, { at: number; read?: number | undefined }>

const titlesToAnnounce = async () =>
    ((await browser.storage.local.get(TO_ANNOUNCE_KEY))[TO_ANNOUNCE_KEY] as FoundTitles | undefined) ?? {}

// Tells the reader once, and not of a chapter that was read by then or never stored. A read number that was past the
// chapter before it came out follows another count, so it does not say that the chapter was read. A check that is under
// way does this at its end.
async function announceFound(): Promise<void> {
    const found = await titlesToAnnounce()
    const titles = await db.manga.bulkGet(Object.keys(found))
    if (updateCheckRunning || titles.length === 0) return
    await browser.storage.local.set({ [TO_ANNOUNCE_KEY]: {} })
    const isNews = ({ id, latestChapterAt = 0, latestChapterNumber = Infinity, lastReadChapterNumber }: LibraryManga) =>
        latestChapterAt !== found[id]!.at &&
        (lastReadChapterNumber === found[id]!.read || latestChapterNumber > (lastReadChapterNumber ?? -1))
    await notifyNewChapters(titles.flatMap(title => (title && isNews(title) ? [title.title] : [])))
}

async function writeSchedule({ lastChecked, backoff, refused, rounds }: Schedule): Promise<void> {
    await browser.storage.local.set({
        [LAST_CHECKED_KEY]: lastChecked,
        [HOST_BACKOFF_KEY]: pruneBackoff(backoff, Date.now()),
        [REFUSED_KEY]: refused,
        [ROUNDS_KEY]: rounds
    })
}

// The back-off keys of a request: its host, its source, and every other source with titles on that host.
async function siteKeys(host: string, sourceId: string): Promise<string[]> {
    const sources = new Set([sourceId])
    for (const link of (await linkRows.read().catch(() => new Map<string, SourceLinkRecord>())).values()) {
        if (hostOf(link.url) === host) sources.add(link.sourceId)
    }
    return [host, ...[...sources].map(sourceKey)]
}

// A site's rate limit holds for each source that uses the host, on every host that source has. Returns its keys.
async function pauseSite(
    backoff: HostBackoff,
    host: string,
    sourceId: string,
    limit: SourceRequestError
): Promise<string[]> {
    const keys = await siteKeys(host, sourceId)
    const now = Date.now()
    recordHostBlock(backoff, host, now, { retryAfterMs: limit.details?.["retryAfterMs"] as number | undefined })
    const retryAfterMs = backoff[host]!.until - now
    for (const key of keys.slice(1)) recordHostBlock(backoff, key, now, { retryAfterMs })
    return keys
}

type AskedTitle = { sourceId: string; mangaUrl?: string }
const siteOf = ({ sourceId, mangaUrl }: AskedTitle) => [hostOf(mangaUrl ?? "") ?? sourceId, sourceId] as const
const backoffNow = async () => runBackoff ?? (await readSchedule()).backoff

async function isSitePaused(title: AskedTitle): Promise<boolean> {
    const [host, sourceId] = siteOf(title)
    const backoff = await backoffNow()
    return isBackedOff(backoff, host, Date.now()) || isBackedOff(backoff, sourceKey(sourceId), Date.now())
}

// Until when a title's site is left alone because it asked for that, and how many times in a row it did.
export async function siteLimit(title: AskedTitle): Promise<{ until: number; times: number } | undefined> {
    const [host, sourceId] = siteOf(title)
    const keys = [host, sourceKey(sourceId)]
    const backoff = await backoffNow()
    const until = pauseEnd(backoff, keys, Date.now())
    return until === undefined ? undefined : { until, times: Math.max(...keys.map(key => backoff[key]?.step ?? 0)) + 1 }
}

let pausing: Promise<void> = Promise.resolve()

// One at a time, or two sites that ask for a pause together would save over each other. A check that begins meanwhile
// may have read the back-offs before they were saved.
function leaveSiteAlone(title: AskedTitle, limit: SourceRequestError): Promise<void> {
    const pause = async () => {
        const backoff = await backoffNow()
        await pauseSite(backoff, ...siteOf(title), limit)
        await browser.storage.local.set({ [HOST_BACKOFF_KEY]: pruneBackoff(backoff, Date.now()) })
        if (runBackoff && runBackoff !== backoff) await pauseSite(runBackoff, ...siteOf(title), limit)
    }
    return (pausing = pausing.catch(() => {}).then(pause))
}

const waiting = new Map<string, Promise<unknown>>()

// While both a check and something else have more to ask a site, they take turns: the one that had the last turn waits a
// little longer. This is how long the check waits.
const asideLeft = (host: string) =>
    waiting.has(host) && listTurns.isLaterThan(asideTurns, host)
        ? listTurns.left(host, HOST_MIN_GAP_MS + LET_GO_FIRST_MS)
        : asideTurns.left(host, HOST_MIN_GAP_MS)

// Asks a site about a title outside of an update check, but by its rules: one request after another, each no sooner
// after the last than a check would, and none while the site asked for a pause or an update is to be installed, which
// "paused" says. `isUrgent` is for a reader who waits on it.
export async function askSite<T>(
    title: AskedTitle,
    ask: (check: UpdateCheckRequest) => Promise<T>,
    isUrgent = false
): Promise<T | "paused"> {
    const [host, sourceId] = siteOf(title)
    const source = sourceKey(sourceId)
    const take = () => {
        const giveBack = [listTurns.take(host, source), asideTurns.take(host)]
        return () => giveBack.forEach(run => run())
    }
    const askNow = async (giveBack: () => void) => {
        let limit: SourceRequestError | undefined
        let isSent = false
        const onSend = () => {
            isSent = true
            take()
        }
        try {
            return await ask({ onRateLimit: error => (limit = error), onSend })
        } finally {
            if (!isSent) giveBack()
            if (limit) await leaveSiteAlone(title, limit)
        }
    }
    if (isUrgent) return askNow(take())

    const before = waiting.get(host)
    const mine = (async () => {
        await before?.catch(() => {})
        const left = () => {
            const isListNext = hasMoreToCheck(host) && !listTurns.isLaterThan(asideTurns, host)
            return Math.max(
                listTurns.left(source, TITLE_PAUSE_MS),
                listTurns.left(host, HOST_MIN_GAP_MS + (isListNext ? LET_GO_FIRST_MS : 0))
            )
        }
        for (let ms = left(); ms > 0; ms = left()) await delay(ms)
        const giveBack = take()
        const isPaused =
            Math.abs(Date.now() - installAskedAt) < INSTALL_WAIT_MS || (await siteLimit(title)) !== undefined
        if (!isPaused) return askNow(giveBack)
        giveBack()
        return "paused"
    })()
    waiting.set(host, mine)
    try {
        return await mine
    } finally {
        if (waiting.get(host) === mine) waiting.delete(host)
    }
}

// The host a title's request goes to, or a private key for a title that never touches the network
// (no link, retired source, tracking-only) so the per-site spacing does not hold those back.
function queueHost(item: LibraryManga, link: SourceLinkRecord | undefined): string {
    if (!link || !sourceRegistry.get(link.sourceId) || isTrackingOnlySource(link.sourceId)) return `local:${item.id}`
    return hostOf(link.url) ?? `source:${link.sourceId}`
}

// A detected title is a local record of a page the user's own tab showed. It is checked only when an added site reads
// its series (see detectedTitleLinks), and then as a title of that site.
const isCheckable = (item: LibraryManga) => !item.manualTracking && !item.onHold && !isDetectedSourceId(item.sourceId)
type CheckLinks = ReadonlyMap<string, SourceLinkRecord>
const asChecked = (item: LibraryManga, detected: CheckLinks): LibraryManga => {
    const link = detected.get(item.id)
    return link ? { ...item, sourceId: link.sourceId } : item
}

// A site with no adapter behind it, or a seeded one the user has not turned back on, is not read. Its
// titles wait for the site to be reconnected. Asked once per site per caller.
function siteOffCheck(): (sourceId: string) => Promise<boolean> {
    const answers = new Map<string, boolean>()
    return async sourceId => {
        let off = answers.get(sourceId)
        if (off === undefined) {
            off = !sourceRegistry.get(sourceId) || (await lacksSiteAccess(sourceId))
            answers.set(sourceId, off)
        }
        return off
    }
}

type SiteOffRow = { mangaId: string; title: string; sourceId: string; reason: RelinkReason }

// Every title's source link by title id, kept current by change events.
const linkRows = new KeyedView<SourceLinkRecord>({
    tables: ["sourceLinks"],
    keysOf: event => titleKeys(event),
    loadAll: async () => new Map((await db.sourceLinks.toArray()).map(link => [link.mangaId, link])),
    load: async ids => {
        const links = await db.sourceLinks.bulkGet([...ids])
        return new Map(links.flatMap(link => (link ? [[link.mangaId, link] as const] : [])))
    }
})

const detectedLinks = new ViewSummary([titleRows], async () => detectedTitleLinks((await titleRows.read()).values()))

const linkOfItsSite = (title: LibraryManga, link: SourceLinkRecord | undefined) =>
    link?.sourceId === title.sourceId ? link : undefined

// The checkable titles whose site is off, in title id order. Worked out again only when a title or a link
// changed (reading just those again), when site access is added or removed, or when the registry's adapters
// change.
const siteOffTitles = new ViewSummary([titleRows, linkRows], async (): Promise<SiteOffRow[]> => {
    const [titles, links, detected] = await Promise.all([titleRows.read(), linkRows.read(), detectedLinks.read()])
    const siteIsOff = siteOffCheck()
    const rows: SiteOffRow[] = []
    for (const id of [...titles.keys()].sort()) {
        const item = asChecked(titles.get(id)!, detected)
        if (!isCheckable(item)) continue
        const link = detected.get(id) ?? linkOfItsSite(item, links.get(id)) ?? (await restoreSourceLink(id))
        if (link && (await siteIsOff(link.sourceId))) {
            rows.push({ mangaId: id, title: item.title, sourceId: link.sourceId, reason: "site-off" })
        }
    }
    return rows
})
let seenRegistry: readonly unknown[] = []
let watchingApprovals = false

// Site access was added or removed, so any site's off answer may have changed.
export function siteAccessChanged(): void {
    siteOffTitles.invalidate()
}

async function siteOffRows(): Promise<SiteOffRow[]> {
    // Whether a site counts as on also depends on the sites the user approved in this browser. Hooked on the
    // first read rather than at load: the list holds nothing before it, and the sources feature sits on an
    // import cycle with this module, so a load-time call could run before site-approvals is set up.
    if (!watchingApprovals) {
        watchingApprovals = true
        onSiteApprovalsChanged(siteAccessChanged)
    }
    noteRegistry()
    return siteOffTitles.read()
}

function noteRegistry(): void {
    const registry = sourceRegistry.list()
    if (registry.length !== seenRegistry.length || registry.some((adapter, i) => adapter !== seenRegistry[i])) {
        detectedLinks.invalidate()
        siteOffTitles.invalidate()
        seenRegistry = registry
    }
}

function readDetectedLinks(): Promise<CheckLinks> {
    noteRegistry()
    return detectedLinks.read()
}

// Titles moved to another page on the same site since the last look at the status. Their stored problem is about
// the old page, which the site's id alone cannot tell.
const movedTitles = new Set<string>()

async function checkedLibrary(moved: ReadonlySet<string> = new Set()): Promise<CheckedLibrary> {
    const [titles, links, detected] = await Promise.all([titleRows.read(), linkRows.read(), readDetectedLinks()])
    const sitesOf = (id: string) => {
        const row = titles.get(id)
        const item = row && asChecked(row, detected)
        if (!item || !isCheckable(item)) return undefined
        const linked = (detected.get(id) ?? links.get(id))?.sourceId
        return linked && linked !== item.sourceId ? [item.sourceId, linked] : [item.sourceId]
    }
    let perSite: Map<string, number> | undefined
    return {
        sitesOf: id => (moved.has(id) ? undefined : sitesOf(id)),
        titlesOn: sourceId => {
            if (!perSite) {
                perSite = new Map()
                for (const id of titles.keys()) {
                    for (const site of sitesOf(id) ?? []) perSite.set(site, (perSite.get(site) ?? 0) + 1)
                }
            }
            return perSite.get(sourceId) ?? 0
        },
        loweredTo: id => {
            const { latestResetAt, latestChapterNumber = 0, lastReadChapterNumber = 0 } = titles.get(id) ?? {}
            return latestResetAt === undefined ? undefined : Math.max(latestChapterNumber, lastReadChapterNumber)
        },
        sampleOf: (id, origin) => {
            const title = titles.get(id)
            const link = detected.get(id) ?? links.get(id)
            return title && link && verifySample(title, link, String(origin))
        }
    }
}

const verifySample = (title: LibraryManga, link: SourceLinkRecord, origin: string) => {
    const slug = link.sourceMangaId ?? title.sourceMangaId
    const url = listPageOf(sourceRegistry.get(link.sourceId), slug, link.url)
    return { openUrl: /^https?:\/\//i.test(url) ? url : origin, sampleTitle: title.title }
}

const SETTLING_FIELDS = ["sourceId", "sourceMangaId", "manualTracking", "onHold", "latestResetAt"]
const SETTLE_DELAY_MS = 250

// Keeps the stored problems to titles that are still checked, while the app is open on them.
export function watchSettledTitles(): () => void {
    let timer: ReturnType<typeof setTimeout> | undefined
    return changeBus.subscribe(
        batch => {
            const touching = batch.filter(
                event => !event.fields || event.fields.some(field => SETTLING_FIELDS.includes(field))
            )
            if (touching.length === 0) return
            for (const { ids, fields } of touching) {
                if (ids?.length === 1 && fields?.includes("sourceMangaId")) movedTitles.add(ids[0]!)
            }
            clearTimeout(timer)
            timer = setTimeout(() => {
                void statusWithSiteOffTitles().catch(error =>
                    diag.warn("update-check", "clearing settled titles failed", { error })
                )
            }, SETTLE_DELAY_MS)
        },
        ["manga"]
    )
}

// The stored status with its site-off titles worked out from the library, without a request, so the app shows
// which sites to turn back on the first time it opens after an update instead of after the next check. Problems of
// titles that are no longer checked are taken out at the same time.
export async function statusWithSiteOffTitles(): Promise<MergeableStatus | null> {
    await userSourcesReady()
    const read = async () =>
        (await browser.storage.local.get("updateStatus"))["updateStatus"] as MergeableStatus | undefined
    if (updateCheckRunning) {
        const stored = await read()
        return stored ? dropSettledTitles(stored, await checkedLibrary()) : null
    }
    const rows = await siteOffRows()
    const moved = new Set(movedTitles)
    const library = await checkedLibrary(moved)
    const libraryNow = await checkedLibrary()
    // Nothing is awaited between this read and the write, or a status written meanwhile would be lost.
    const previous = await read()
    if (updateCheckRunning || (!previous && rows.length === 0)) return previous ?? null
    const merged = dropSettledTitles(
        mergeSiteOffTitles(previous && dropSettledTitles(previous, library), rows),
        libraryNow
    )
    const next = { ...merged, relinkTitles: capRelinkRows(merged.relinkTitles ?? [], RELINK_TITLES_CAP) }
    if (JSON.stringify(next) !== JSON.stringify(previous)) await browser.storage.local.set({ updateStatus: next })
    for (const id of moved) movedTitles.delete(id)
    return next
}

// When the rate limits end that still hold back titles named in the status, by their site.
async function pauseEnds(
    status: MergeableStatus,
    backoff: HostBackoff,
    detected: CheckLinks
): Promise<Record<string, number>> {
    const links = await linkRows.read()
    const now = Date.now()
    const ends: Record<string, number> = {}
    for (const ids of [status.notReachedIds, status.failedTitleIds]) {
        for (const [sourceId, list] of Object.entries(ids ?? {})) {
            for (const id of list) {
                const link = detected.get(id) ?? links.get(id)
                const keys = [hostOf(link?.url ?? "") ?? "", sourceKey(link?.sourceId ?? sourceId)]
                ends[sourceId] = Math.max(ends[sourceId] ?? 0, pauseEnd(backoff, keys, now) ?? 0)
            }
        }
    }
    return Object.fromEntries(Object.entries(ends).filter(([, end]) => end > 0))
}

// Manual "Check now" and the per-site re-checks: every eligible title, on the given sites or all of them. "Retry now"
// names the titles instead.
export function checkUpdates(sourceIds?: readonly string[], mangaIds?: readonly string[]) {
    return whileBusy(goesOn =>
        runUpdateCheck(
            goesOn,
            !mangaIds && sourceIds && sourceIds.length > 0 ? [...new Set(sourceIds)] : undefined,
            false,
            mangaIds && new Set(mangaIds)
        )
    )
}

// The alarm: only titles that are due on the user's schedule, within a budget that ends before the next run. `goOn`:
// not a ring of its own, but the rest of what the last one began.
export function checkScheduledUpdates(goOn = false) {
    return whileBusy(goesOn => runUpdateCheck(goesOn, undefined, goOn ? "rest" : "ring"))
}

const logPause = (sourceId: string, why?: string, until?: number) =>
    diag.warn("sites", `paused ${sourceId}`, { why, until })

async function runUpdateCheck(
    goesOn: () => void,
    sourceIds: string[] | undefined,
    scheduled: false | "ring" | "rest",
    retryIds?: ReadonlySet<string>
) {
    const sourceId = sourceIds?.length === 1 ? sourceIds[0] : undefined
    // Claimed before the first await: two alarms firing together, or an alarm and "Check now", would
    // otherwise both pass the test and run the whole loop twice.
    if (updateCheckRunning) {
        // What is due now gets its turn once the running check is through, not an interval later.
        if (scheduled === "ring") rangAt = Date.now()
        if (scheduled === "ring") diag.info("jobs", "scheduled check waits: another check still runs")
        if (scheduled) await scheduleUpdateContinuation().catch(() => {})
        return
    }
    updateCheckRunning = true
    updateCheckAborted = false
    const startedAt = Date.now()
    // Hoisted out of the try so the catch below can still write an accurate terminal
    // progress record after an unexpected mid-loop throw (Bug 8).
    let done = 0
    let total = 0
    let schedule: Schedule = { lastChecked: {}, backoff: {}, refused: {}, rounds: [] }
    let intervalMinutes = 0
    // From the next ring on, a run that is still busy reads for the round that ring began.
    const followRing = () => {
        const now = Date.now()
        const begun = schedule.rounds.at(-1)?.start
        const isOver = begun !== undefined && now - begun >= intervalMinutes * 60_000
        if (rangAt !== undefined || isOver) beginRound(schedule.rounds, now, intervalMinutes, rangAt ?? now)
        rangAt = undefined
    }
    const stampRead = (id: string) => {
        followRing()
        schedule.lastChecked[id] = Date.now()
    }
    const saveSchedule = () => {
        followRing()
        void saveTraces().catch(() => {})
        return writeSchedule(schedule).catch(() => {})
    }
    let scheduleLoaded = false
    let eligibleCount = 0
    let budget: RunBudget | undefined
    let capped = false
    let budgetStopped = false
    const links = new Map<string, SourceLinkRecord>()
    let detected: CheckLinks = new Map()
    const localIds = new Set<string>()
    const siteIsOff = siteOffCheck()
    let sharing: ReadonlySet<string> | undefined
    const addresses = new Map<string, ListAddresses>()
    const isAskedFor = !!(sourceIds ?? retryIds)
    // What this run actually looked at, so a scheduled run only replaces those titles' part of the status.
    const checkedIds = new Set<string>()
    const reachedSources = new Set<string>()
    // The titles whose chapter list it got, whatever was in it.
    const readIds = new Set<string>()
    // Every title this run set out to check, those left out because their site was already paused, and the back-off
    // keys of the sites that asked for a pause during the run.
    let wanted: LibraryManga[] = []
    const leftOut = new Set<string>()
    const paused = new Set<string>()
    const sourceOf = (item: LibraryManga) => links.get(item.id)?.sourceId ?? item.sourceId
    // One title the reader asks for by itself goes through. More of them wait for the pause to end.
    const isPaused = (host: string, sourceId: string) =>
        (scheduled || wanted.length > 1) &&
        pauseEnd(schedule.backoff, [host, sourceKey(sourceId)], Date.now()) !== undefined
    const hostFor = (item: LibraryManga) =>
        localIds.has(item.id) ? `local:${item.id}` : queueHost(item, links.get(item.id))
    let library: LibraryManga[] = []
    let checkedBefore: LastChecked = {}
    let siteFor = sourceOf
    // The links of the library's titles that can be checked now.
    const checkedLinks = async () => {
        const rows = await linkRows.read().catch(() => links)
        const checked: SourceLinkRecord[] = []
        for (const { id } of library.filter(isCheckable)) {
            const link = detected.get(id) ?? rows.get(id)
            if (link && !(await siteIsOff(link.sourceId))) checked.push(link)
        }
        return checked
    }
    const readSites = async () => {
        const rows = await linkRows.read().catch(() => links)
        const siteOf = siteLookup(library, item => {
            const link = detected.get(item.id) ?? rows.get(item.id) ?? links.get(item.id)
            const host = queueHost(item, link)
            return link && !host.startsWith("local:") ? [host, sourceKey(link.sourceId)] : [host]
        })
        const site = (item: LibraryManga) => {
            const ids = library.filter(title => siteOf(title) === siteOf(item)).map(title => title.id)
            const stamps = (from: LastChecked) => ids.flatMap(id => checkedAt(from, id, Date.now()) ?? [])
            return {
                steady: answersInARow(stamps(schedule.lastChecked)),
                lastAnswer: Math.max(-Infinity, ...stamps(checkedBefore)),
                answered: ids.filter(id => schedule.lastChecked[id] !== checkedBefore[id]).length
            }
        }
        return { siteOf, site }
    }
    try {
        // An alarm can cold-start the worker; bucket library rows only once added sources are registered.
        await userSourcesReady()
        let manga: LibraryManga[]
        let language: string
        try {
            const settings = await getSettings()
            intervalMinutes = settings.updateIntervalMinutes
            if (scheduled && intervalMinutes === 0) return
            let all = await db.manga.toArray()
            // A count holding a site's chapter id is healed here too, so "Check now" fixes it without waiting
            // for the one-time sweep, which only runs when the library page opens.
            const poisoned = all.filter(
                item =>
                    (item.latestChapterNumber ?? 0) >= ID_SIZED_CHAPTER_MIN ||
                    (item.lastReadChapterNumber ?? 0) >= ID_SIZED_CHAPTER_MIN
            )
            if (poisoned.length > 0) {
                for (const item of poisoned) await clampIdSizedChapterNumbers(item.id).catch(() => false)
                all = await db.manga.toArray()
            }
            detected = await detectedTitleLinks(all)
            all = all.map(item => asChecked(item, detected))
            const scope = sourceIds ? new Set(sourceIds) : undefined
            const scoped = scope
                ? all.filter(item => scope.has(item.sourceId))
                : retryIds
                  ? all.filter(item => retryIds.has(item.id))
                  : all
            manga = scoped.filter(isCheckable)
            language = settings.language
            eligibleCount = manga.length
            schedule = await readSchedule()
            const { lastChecked, refused } = schedule
            runBackoff = schedule.backoff
            scheduleLoaded = true
            const libraryIds = new Set(all.map(item => item.id))
            for (const stamps of [lastChecked, refused])
                for (const id of Object.keys(stamps)) if (!libraryIds.has(id)) delete stamps[id]
            const now = Date.now()
            const goesOnFrom = scheduled === "rest" ? runningRound(schedule.rounds, now, intervalMinutes) : undefined
            beginRound(schedule.rounds, now, intervalMinutes, scheduled ? (goesOnFrom ?? startedAt) : undefined)
            // Titles an earlier run left out because their site asked for a pause are due, whenever they were read before.
            // One read since then was in a run that did not get to its end, where the status is written.
            const before = { ...lastChecked }
            const lastStatus = (await browser.storage.local.get("updateStatus"))["updateStatus"] as
                | MergeableStatus
                | undefined
            for (const id of Object.values(lastStatus?.notReachedIds ?? {}).flat())
                if (!(before[id]! > lastStatus!.checkedAt)) delete before[id]
            wanted = scheduled
                ? selectDueTitles(manga, before, intervalMinutes, settings.autoPauseDays, now, schedule.rounds)
                : manga
            for (const link of await db.sourceLinks.bulkGet(wanted.map(item => item.id))) {
                if (link) links.set(link.mangaId, link)
            }
            for (const [id, link] of detected) links.set(id, link)
            // A title without the link of its own site gets it here, before it is sorted, so the request it will
            // make counts against the budget and waits its turn on its real host.
            for (const item of wanted) {
                if (detected.has(item.id) || linkOfItsSite(item, links.get(item.id))) continue
                const restored = await restoreSourceLink(item.id)
                if (restored) links.set(item.id, restored)
            }
            library = all
            checkedBefore = { ...lastChecked }
            const sites = Object.keys(refused).length > 0 ? await readSites() : undefined
            if (sites) siteFor = sites.siteOf
            wanted = askOrder(wanted, { lastChecked, now, refused, ...sites })
            // The budget is network time. A title that is settled without a request (no link, a retired or
            // tracking-only source, a site the user has not turned on) is always taken and costs none of it;
            // counting those let a large turned-off site fill every run and starve the rest.
            const settledLocally: LibraryManga[] = []
            const reachable: LibraryManga[] = []
            const health = scheduled ? await readProfileHealth() : {}
            for (const item of wanted) {
                const link = links.get(item.id)
                const host = queueHost(item, link)
                if (host.startsWith("local:") || (link && (await siteIsOff(link.sourceId)))) {
                    settledLocally.push(item)
                    localIds.add(item.id)
                    continue
                }
                if (isPaused(host, sourceOf(item))) {
                    leftOut.add(item.id)
                    continue
                }
                if (
                    scheduled &&
                    (isBackedOff(schedule.backoff, host, now) ||
                        inSlowLane(health[sourceOf(item)], now, item.id, lastChecked[item.id]))
                ) {
                    continue
                }
                reachable.push(item)
            }
            if (scheduled) {
                budget = runBudget(intervalMinutes)
                capped = reachable.length > budget.maxTitles
            }
            manga = [...settledLocally, ...reachable.slice(0, budget?.maxTitles)]
            if (scheduled && manga.length === 0) {
                await saveSchedule()
                return
            }
        } catch (error) {
            // Loading settings/the library itself failed before the loop could even
            // start - record a failure state instead of leaving an unhandled rejection
            // (which the old request/response contract would also have surfaced badly)
            // and a progress indicator stuck showing "running" forever.
            const message = error instanceof Error ? error.message : "Update check failed to start"
            console.error("[StoryHoard] Update check failed to start", error)
            const failure: Record<string, unknown> = {
                updateProgress: { running: false, done: 0, total: 0, startedAt } satisfies UpdateProgress
            }
            if (!sourceIds && !retryIds) {
                failure["updateStatus"] = {
                    checked: 0,
                    updated: 0,
                    failed: 0,
                    checkedAt: Date.now(),
                    errors: [{ mangaId: "", title: "Update check", message }]
                }
            }
            await browser.storage.local.set(failure)
            return
        }

        let checked = 0
        let updated = 0
        let failed = 0
        total = scheduled ? manga.length : wanted.length
        const errors: Array<{ mangaId: string; title: string; message: string; sourceId: string; cause: string }> = []
        // Titles that gained a new chapter this run, for the end-of-run notification.
        const updatedTitles: string[] = []
        // Per sourceId the titles skipped this run because the source's own
        // listChapters call threw a bot-block-shaped error (e.g. a Cloudflare 403) -
        // see the per-title catch block below. Kept separate from `failed` since this
        // routine background loop has no tab-fallback to recover with, so a persistent
        // per-title "failed to update" row here is noisy and unactionable; one
        // aggregate notice per source is added to `errors` after the loop instead.
        const botBlockedIds = new Map<string, string[]>()
        // Per-sourceId count of titles that hard-failed this run, so the exported
        // failure log can show which adapters carry the failures instead of only a
        // 20-row sample. Distinct from botBlockedIds (a skip, not a failure).
        const failuresBySource = new Map<string, number>()
        // Per-sourceId count of titles that can't be checked because the source has no
        // registered adapter (retired/removed, e.g. manganato), has no source link at all,
        // or its link can't be parsed to a series. These aren't transient failures - they
        // need the user to relink to a live mirror - so they get their own actionable bucket
        // instead of hard-failing every check forever with a generic error (or, for a missing
        // link, being silently skipped and counted nowhere).
        const needsRelinkCounts = new Map<string, number>()
        // The actual titles that need relinking, so the activity summary and the exported log can
        // name them (and link each into its relink flow) instead of showing only a per-source count.
        const relinkTitles: Array<{ mangaId: string; title: string; sourceId: string; reason: RelinkReason }> = []
        // Uncapped, unlike the rows: a scheduled run's merge takes each re-checked title out of the counts.
        const relinkTitleIds = new Map<string, string[]>()
        const failedTitleIds = new Map<string, string[]>()
        const noteTitle = (ids: Map<string, string[]>, sourceId: string, mangaId: string) => {
            const list = ids.get(sourceId)
            if (list) list.push(mangaId)
            else ids.set(sourceId, [mangaId])
        }
        const bumpRelink = (sourceId: string, candidate: { id: string; title: string }, reason: RelinkReason) => {
            needsRelinkCounts.set(sourceId, (needsRelinkCounts.get(sourceId) ?? 0) + 1)
            noteTitle(relinkTitleIds, sourceId, candidate.id)
            relinkTitles.push({ mangaId: candidate.id, title: candidate.title, sourceId, reason })
        }
        // Per-sourceId count of titles on a profile source that has no chapter list at all
        // (recognition-only). They stay tracked, but new chapters can never be detected for them, so
        // they get their own notice instead of counting as "checked, nothing new".
        const trackingOnlyCounts = new Map<string, number>()
        // Per-sourceId count of titles on a profile source whose chapter list came back EMPTY. That is a
        // profile that stopped matching its site (a redesign, a changed address pattern, a challenge page),
        // or one that never matched this title, not "no new chapters", so it is surfaced, not swallowed.
        const emptyListCounts = new Map<string, number>()
        // Per-sourceId count of titles on a profile source whose list stops below a chapter the title
        // already has (a list that only shows its first page, say). New chapters past that point cannot be
        // seen from it, so it is surfaced too, and the title keeps the latest chapter it knew.
        const shortListCounts = new Map<string, number>()
        const listTitles: ListRow[] = []
        // Per profile source: titles whose list was read this run, and how many came back empty or short.
        const profileRuns = new Map<string, ProfileRunObservation>()
        const noteProfileRun = (sourceId: string, mangaId: string, outcome: "ok" | "empty" | "short") => {
            const run = profileRuns.get(sourceId) ?? { checked: 0, empty: 0, short: 0 }
            run.checked += 1
            ;(run.isBad ??= {})[mangaId] = outcome !== "ok"
            if (outcome === "empty") run.empty += 1
            if (outcome === "short") run.short += 1
            profileRuns.set(sourceId, run)
        }
        // Titles stopped by a bot challenge, keyed by the origin that challenged. The user can do
        // something about these: the link is taken from the first affected title, so the prompt can open
        // the right site without ever naming it.
        const needsVerify = new Map<
            string,
            {
                origin: string
                sourceId: string
                count: number
                openUrl: string
                sampleTitle: string
                titleIds: Record<string, string[]>
            }
        >()
        const bumpVerify = (error: SourceChallengeError, candidate: LibraryManga, link: SourceLinkRecord) => {
            const row = needsVerify.get(error.origin)
            if (row) {
                row.count += 1
                ;(row.titleIds[candidate.sourceId] ??= []).push(candidate.id)
                return
            }
            needsVerify.set(error.origin, {
                origin: error.origin,
                sourceId: candidate.sourceId,
                count: 1,
                ...verifySample(candidate, link, error.origin),
                titleIds: { [candidate.sourceId]: [candidate.id] }
            })
        }
        // A site that challenged once will challenge the rest of this run too. Its other titles are counted
        // without asking again, so a large library does not hit a site that is already refusing it.
        const challengedSources = new Map<string, SourceChallengeError>()
        // The same for a source refusing with 403/502/503: one refusal stands for the rest of the run.
        const botBlockedSources = new Map<string, unknown>()
        // A bot check on the page of a title that waits for an opened one. The site's others are not asked for either:
        // the next page that opens lists chapters or shows the bot check to the reader.
        const checkedByBots = new Map<string, SourceChallengeError>()
        // By site that refuses requests with a bot check: how many opened pages in a row showed no list, nor the check. One
        // says nothing of the site, so its other titles are still read.
        const pagesWithoutList = new Map<string, number>()
        // sourceId -> cause -> titles, covering every title that did not get a usable chapter list, so
        // the exported log answers "what failed and why" past the 20 sampled error rows.
        const causes = new Map<string, Map<string, number>>()
        const bumpCause = (sourceId: string, cause: string) => {
            const counts = causes.get(sourceId) ?? new Map<string, number>()
            counts.set(cause, (counts.get(cause) ?? 0) + 1)
            causes.set(sourceId, counts)
        }

        const writeProgress = async (currentTitle?: string) => {
            goesOn()
            const progress: UpdateProgress = {
                running: true,
                done,
                total,
                ...(currentTitle ? { currentTitle } : {}),
                ...(sourceId ? { sourceId } : {}),
                startedAt,
                at: Date.now()
            }
            await browser.storage.local.set({ updateProgress: progress })
        }

        await writeProgress()

        const inOrder = new Set(manga.filter(item => schedule.refused[item.id]).map(siteFor))
        const queue = new HostQueue(manga, hostFor, HOST_MIN_GAP_MS, siteFor, site => inOrder.has(site), asideLeft)
        hasMoreToCheck = host => queue.waitingOn(host).length > 0
        let sinceFlush = 0
        let scheduleFlushedAt = Date.now()
        for (;;) {
            if (budget && Date.now() - startedAt >= budget.wallMs) {
                budgetStopped = true
                break
            }
            const pulled = queue.next(Date.now())
            if (!pulled) break
            if ("waitMs" in pulled) {
                if (budget && Date.now() + pulled.waitMs - startedAt >= budget.wallMs) {
                    budgetStopped = true
                    break
                }
                await delay(pulled.waitMs)
                continue
            }
            listTurns.take(pulled.host)
            const listed = pulled.item
            let item = listed
            // Between-titles abort point: the reader installs a waiting extension update, which
            // ends the worker. Stop cleanly here (never mid-transaction) and let the finally
            // below mark progress not-running so the UI doesn't show a wedged check.
            if (updateCheckAborted) break
            checkedIds.add(item.id)
            reachedSources.add(item.sourceId)
            let link =
                detected.get(item.id) ??
                (scheduled ? links.get(item.id) : undefined) ??
                (await db.sourceLinks.get(item.id)) ??
                (await restoreSourceLink(item.id))
            if (link) reachedSources.add(link.sourceId)
            if (!link) {
                // No source link at all - the title can't be checked. Surface it as a relink
                // candidate rather than silently incrementing done and moving on (which left
                // these titles updating nowhere and appearing in no count).
                bumpRelink(item.sourceId, item, "no-link")
                diag.warn("update-check", `no source link for ${item.sourceId}`, { mangaId: item.id })
                stampRead(item.id)
                done += 1
                continue
            }
            // A retired adapter would hard-fail every check, so it is bucketed as needs-relink without a fetch.
            // One prompt from the fix-it page grants a switched-off site, then its titles check again. Stamped
            // like the other titles settled without a request, so they wait their turn instead of staying due.
            if (await siteIsOff(link.sourceId)) {
                bumpRelink(link.sourceId, item, "site-off")
                stampRead(item.id)
                done += 1
                continue
            }
            if (isTrackingOnlySource(link.sourceId)) {
                trackingOnlyCounts.set(link.sourceId, (trackingOnlyCounts.get(link.sourceId) ?? 0) + 1)
                stampRead(item.id)
                done += 1
                continue
            }
            const challenged = challengedSources.get(link.sourceId)
            // Not asked for, so a problem of its own stays until it is.
            if (scheduled && (challenged || botBlockedSources.has(link.sourceId))) checkedIds.delete(item.id)
            if (challenged) {
                bumpVerify(challenged, item, link)
                bumpCause(item.sourceId, updateCheckCause(challenged))
                done += 1
                continue
            }
            if (botBlockedSources.has(link.sourceId)) {
                noteTitle(botBlockedIds, item.sourceId, item.id)
                bumpCause(item.sourceId, updateCheckCause(botBlockedSources.get(link.sourceId)))
                done += 1
                continue
            }
            const { sourceId: askedSource } = link
            const host = hostOf(link.url) ?? pulled.host
            const isLeftAlone = () =>
                paused.has(sourceKey(askedSource)) || paused.has(pulled.host) || isPaused(pulled.host, askedSource)
            // The queue spaces its own requests per host, but one source's titles can be saved under several hosts, and
            // the site may have been asked for a cover or genres since the title was pulled.
            const left = () =>
                isLeftAlone()
                    ? 0
                    : Math.max(
                          listTurns.left(sourceKey(askedSource), TITLE_PAUSE_MS),
                          asideTurns.left(host, HOST_MIN_GAP_MS)
                      )
            for (let ms = left(); ms > 0 && !updateCheckAborted; ms = left()) await delay(ms)
            if (updateCheckAborted) break
            if (isLeftAlone()) {
                leftOut.add(item.id)
                checkedIds.delete(item.id)
                if (scheduled) total -= 1
                continue
            }
            listTurns.take(host, sourceKey(link.sourceId))
            // Its turn for a page in a background tab has not come, or the address of its list did not answer, so it is
            // not checked yet.
            let isWaiting = false
            {
                await writeProgress(item.title)
                beginTrace(item.id, link.sourceId)
                let stampChecked = true
                let isLeftOut = false
                let newlyBlocked = false
                const held = { ...schedule.backoff }
                const noteBlocked = async (limit?: SourceRequestError) => {
                    const { backoff } = schedule
                    newlyBlocked ||= !!limit || !isBackedOff(backoff, host, Date.now())
                    if (limit) for (const key of await pauseSite(backoff, host, link!.sourceId, limit)) paused.add(key)
                    else recordHostBlock(backoff, host, Date.now())
                    if (scheduled) total -= queue.skipHost(host)
                    else if (limit) queue.skipHost(host)
                }
                const noteAnswered = async () => {
                    const { backoff } = schedule
                    const limited = pauseEnd(backoff, [host, sourceKey(link!.sourceId)], Date.now())
                    // A refusal of another lookup that came in meanwhile is newer than this answer.
                    for (const key of limited ? await siteKeys(host, link!.sourceId) : [host])
                        if (backoff[key] === held[key]) recordHostSuccess(backoff, key)
                }
                // Set by the request client even when an adapter catches the error and returns nothing.
                let seenChallenge = checkedByBots.get(link.sourceId)
                let seenLimit: SourceRequestError | undefined
                const onRateLimit = (error: SourceRequestError) => {
                    seenLimit = error
                }
                try {
                    const listedLink = link
                    const isDetected = detected.has(item.id)
                    const storedLink = isDetected ? await db.sourceLinks.get(item.id) : undefined
                    let look = await lookFurther(item, listedLink, addresses, isAskedFor)
                    const listPlainly: typeof listMangaChapters = seenChallenge ? async () => [] : listMangaChapters
                    let chapters = await listPlainly(item, listedLink, language, {
                        onChallenge: error => {
                            seenChallenge = error
                        },
                        onRateLimit,
                        known: look?.known,
                        further: look?.further
                    }).catch(async error => {
                        // A tab may clear a challenge the plain fetch cannot, so the tab tier below gets its turn.
                        if (error instanceof SourceChallengeError && isTabListSource(listedLink.sourceId)) {
                            seenChallenge = error
                            return []
                        }
                        // Moving a detected title is left to the add and the sync.
                        if (isSeriesGone(error) && !isDetected) {
                            const moved = await followMovedSeries(listed, listedLink, language, {
                                onRateLimit
                            }).catch(() => undefined)
                            if (moved) {
                                item = moved.item
                                link = moved.link
                                look = undefined
                                checkedIds.add(item.id)
                                return moved.chapters
                            }
                        }
                        throw seenLimit ?? error
                    })
                    if (chapters.length === 0 && seenLimit) throw seenLimit
                    if (seenLimit) await noteBlocked(seenLimit)
                    // A list the site builds in the browser comes back empty or short from a plain fetch. Such a
                    // source is read by rendering its page in a background tab, which is expensive, so it comes
                    // out of a budget (undefined: the turn of this title has not come).
                    if (seenLimit) isWaiting = wantsPage(link, look, chapters)
                    else if (wantsPage(link, look, chapters)) {
                        // On Android a page is opened when the reader asks for a title, not for a whole library.
                        const isLeftToVisits =
                            (scheduled || (chapters.length > 0 && wanted.length > 1)) && (await onAndroid())
                        if (isLeftToVisits && chapters.length === 0) {
                            if (seenChallenge) throw seenChallenge
                            await noteAnswered()
                            trackingOnlyCounts.set(item.sourceId, (trackingOnlyCounts.get(item.sourceId) ?? 0) + 1)
                            listTitles.push({ mangaId: item.id, sourceId: item.sourceId, kind: "visit" })
                            done += 1
                            continue
                        }
                        if (!isLeftToVisits) {
                            sharing ??= titlesSharing(await checkedLinks())
                            const isBlocked = seenChallenge !== undefined
                            const turn = { sharing, isBlocked, isAskedFor }
                            const rendered = await listRenderedChapters(item, link, chapters, look, turn)
                            isWaiting = rendered === undefined && !look?.hasMissed
                            if (rendered === undefined && chapters.length === 0) {
                                if (seenChallenge) checkedByBots.set(link.sourceId, seenChallenge)
                                checkedIds.delete(item.id)
                                if (!isWaiting) done += 1
                                continue
                            }
                            chapters = rendered ?? chapters
                            if (seenChallenge) {
                                const inARow = chapters.length > 0 ? 0 : (pagesWithoutList.get(link.sourceId) ?? 0) + 1
                                pagesWithoutList.set(link.sourceId, inARow)
                                if (inARow === 1 && look) {
                                    if (look.isOpened) seenChallenge = undefined
                                    else {
                                        traceGaveUp(updateCheckCause(seenChallenge))
                                        bumpVerify(seenChallenge, item, link)
                                        bumpCause(item.sourceId, updateCheckCause(seenChallenge))
                                        noteRefusal(
                                            schedule.refused,
                                            item.id,
                                            Date.now(),
                                            (await readSites()).site(listed)
                                        )
                                        stampChecked = false
                                        done += 1
                                        continue
                                    }
                                }
                            }
                        }
                    }
                    if (chapters.length === 0 && seenChallenge) throw seenChallenge
                    traceList(chapters)
                    const profileListed = isProfileSource(link.sourceId)
                    if (chapters.length === 0 && profileListed) {
                        readIds.add(item.id)
                        emptyListCounts.set(item.sourceId, (emptyListCounts.get(item.sourceId) ?? 0) + 1)
                        bumpCause(item.sourceId, "empty")
                        listTitles.push({ mangaId: item.id, sourceId: item.sourceId, kind: "empty" })
                        noteProfileRun(link.sourceId, item.id, "empty")
                        diag.warn("update-check", `empty chapter list from ${item.sourceId}`, { mangaId: item.id })
                        done += 1
                        continue
                    }
                    // Detect updates within the user's preferred language only. A multi-language
                    // source that tags each chapter's language (e.g. MangaDex) but returns all of
                    // them would otherwise let a chapter in another language advance the badge and
                    // fire a "new chapter" notification. chaptersForLanguage keeps untagged
                    // chapters and falls back to the full list when nothing matches (the same rule
                    // the reader's prev/next uses in library.ts), so a single-language source is
                    // unaffected. The full `chapters` list is still persisted below, so switching
                    // the preferred language later re-exposes the other languages.
                    const localized = await chaptersForUpdateCheck(item.id, chapters, language, profileListed)
                    traceList(localized)
                    // Prefer the highest NUMBERED chapter - an unguarded reduce over every
                    // sortKey lets a single unnumbered chapter (Infinity) win the "latest"
                    // contest and become latestChapterId/sourceUrl, pointing the manga at a
                    // chapter with no real number. Only fall back to picking among whatever
                    // was fetched (the old reduce) when NOTHING fetched is numbered - that
                    // keeps applyUpdateCheckResult's documented "non-finite means advanced"
                    // id-change self-heal working for a manga with no numbered chapters at all.
                    const latest =
                        latestNumberedChapter(
                            localized,
                            item.lastReadChapterNumber,
                            await listedBefore(item.id, localized, item.lastReadChapterNumber)
                        ) ??
                        localized.reduce(
                            (current, chapter) => (chapter.sortKey > (current?.sortKey ?? -1) ? chapter : current),
                            localized[0]
                        )
                    // Always re-point on an id change - this is the self-heal path merges
                    // and relinks rely on (a carried/dangling latestChapterId gets
                    // replaced by the source's real latest row, and a merge-inflated
                    // latestChapterNumber drops back to the source's true count - see
                    // mergeMangaRecords's cross-source policy). But only COUNT it as an
                    // update when the chapter number actually
                    // advanced: an id change with a same-or-lower number is a re-slug or
                    // a post-merge correction, not a new chapter, and reporting it
                    // inflated the "N updated" status and pushed phantom entries onto
                    // the Updates page. Chapters without a finite sortKey can't be
                    // compared, so they keep the old id-change-means-updated behavior.
                    const listedFrom = isDetected ? storedLink : link
                    const source = sourceRegistry.get(link.sourceId)
                    // Not in a check of one site: the reader who asked for it is looking at it.
                    // The id its latest had can be the new chapter's, once that one is known by its own number.
                    const known =
                        latest?.id === item.latestChapterId ? latest && (await db.chapters.get(latest.id)) : undefined
                    const mayBeNews = !sourceIds && latest?.url !== known?.url
                    const told = mayBeNews ? await titlesToAnnounce() : undefined
                    const note = (titles: FoundTitles) =>
                        browser.storage.local.set({ [TO_ANNOUNCE_KEY]: titles }).catch(() => {})
                    if (told)
                        await note({
                            ...told,
                            [item.id]: told[item.id] ?? {
                                at: item.latestChapterAt ?? 0,
                                read: item.lastReadChapterNumber
                            }
                        })
                    const { advanced, superseded, ...applied } = await applyUpdateCheckResult({
                        mangaId: item.id,
                        ...(listedFrom ? { listedFrom } : {}),
                        ...(source ? { matchers: seriesMatchers(source) } : {}),
                        chapters,
                        latest,
                        previousLatestChapterId: item.latestChapterId,
                        previousLatestChapterNumber: item.latestChapterNumber,
                        ...(profileListed ? { profileListed, linksEndAt: linksEndAt(look, chapters) } : {}),
                        ...(link.sourceId === "mangahub"
                            ? { purgeStaleMangahub: (ids: Set<string>) => purgeStaleMangahubChapterRows(item.id, ids) }
                            : {})
                    })
                    if (told && !advanced) await note(told)
                    if (superseded) {
                        // The title moved to another source while its old one was being read. Nothing from
                        // the old list was kept, so the title is due again and will be read from the new one.
                        stampChecked = isWaiting = false
                        checkedIds.delete(item.id)
                        done += 1
                        continue
                    }
                    await noteLook(link, look, chapters)
                    const stoppedShort = applied.stoppedShort || look?.read?.goesOn === true
                    const silence = look && !look.page && !isWaiting ? silenceOf(look) : undefined
                    const address = look?.read?.address
                    const isBehind = stoppedShort && (!!silence || (!isWaiting && address === "gone"))
                    if (look && !seenLimit) look.site.ends.set(item.id, isBehind)
                    if (look && !seenLimit && isBehind && address !== "unasked") look.site.isAsked = true
                    // A list that is whole without that address was read well, whatever became of it.
                    if (profileListed && (silence ? !stoppedShort : !isWaiting))
                        noteProfileRun(link.sourceId, item.id, stoppedShort ? "short" : "ok")
                    // As good as not checked, so it is asked for first in the next check, whoever starts that.
                    if (silence === "new") isLeftOut = isWaiting = true
                    if (stoppedShort && isWaiting) {
                        // Its list ends early until it is read whole: what was said of it before stays.
                        checkedIds.delete(item.id)
                    } else if (stoppedShort) {
                        shortListCounts.set(item.sourceId, (shortListCounts.get(item.sourceId) ?? 0) + 1)
                        const listed = latest!.sortKey
                        const { latestChapterNumber: saved = 0, lastReadChapterNumber: read = 0 } =
                            (await db.manga.get(item.id)) ?? item
                        listTitles.push({
                            mangaId: item.id,
                            sourceId: item.sourceId,
                            kind: "short",
                            listed,
                            ...(saved > listed && read <= listed ? { saved } : {})
                        })
                        diag.warn("update-check", `chapter list stops short for ${item.sourceId}`, {
                            mangaId: item.id
                        })
                    }
                    if (advanced) {
                        updated += 1
                        updatedTitles.push(item.title)

                        diag.info("update-check", `new chapter: ${item.title}`, {
                            sourceId: item.sourceId,
                            prev: item.latestChapterNumber ?? null,
                            latest: latest?.sortKey ?? null
                        })
                    }
                    checked += 1
                    if (!(stoppedShort && isWaiting)) readIds.add(item.id)
                    if (!seenLimit) await noteAnswered()
                } catch (error) {
                    isWaiting = false
                    const challenge = error instanceof SourceChallengeError ? error : seenChallenge
                    traceGaveUp(updateCheckCause(challenge ?? error))
                    const limit = error instanceof SourceRequestError && error.status === 429 ? error : undefined
                    // A scheduled run drops the other titles of the host without asking for them. They were stopped too.
                    const stopped = [item]
                    if (challenge || limit || isBotBlocked(error)) {
                        if (scheduled && (challenge || !limit)) stopped.push(...queue.waitingOn(host))
                        for (const title of stopped) reachedSources.add(title.sourceId)
                        stampChecked = false
                        noteRefusal(schedule.refused, item.id, Date.now(), (await readSites()).site(listed))
                        await noteBlocked(challenge ? undefined : limit)
                    }
                    if (challenge) {
                        // Not a failure either, and unlike the plain block below the user can act on it.
                        for (const title of stopped) {
                            bumpVerify(challenge, title, link)
                            bumpCause(title.sourceId, updateCheckCause(challenge))
                        }
                        challengedSources.set(link.sourceId, challenge)
                    } else if (isBotBlocked(error)) {
                        botBlockedSources.set(link.sourceId, error)
                        for (const title of stopped) {
                            noteTitle(botBlockedIds, title.sourceId, title.id)
                            bumpCause(title.sourceId, updateCheckCause(error))
                        }
                        console.debug("[StoryHoard] Update check skipped (bot-blocked)", {
                            mangaId: item.id,
                            sourceId: item.sourceId
                        })
                        // Fall through WITHOUT failed+=1, WITHOUT errors.push, WITHOUT the
                        // console.warn below - this is a known, currently-unactionable-via-
                        // this-path condition (no tab-fallback in this routine background
                        // loop), not a real per-title failure.
                    } else if (error instanceof Error && error.message === "The source link cannot be refreshed") {
                        // The adapter exists but can't parse this link into a series (e.g. an
                        // externally-tracked title minted from an unparseable chapter URL). That
                        // won't fix itself on retry, so it's a relink candidate, not a hard
                        // failure that regenerates every check.
                        bumpRelink(item.sourceId, item, "bad-link")
                    } else {
                        failed += 1
                        // Count a hard failure toward `checked` too, so `checked` means
                        // "titles attempted" (successes + failures), not "titles that
                        // succeeded". Before this, a throw skipped the success-path
                        // increment and checked+failed didn't add up to the real total
                        // (checked 331 | failed 450 looked like broken math). Bot-block
                        // skips stay out of both counts - they're a skip, not an attempt.
                        checked += 1
                        failuresBySource.set(item.sourceId, (failuresBySource.get(item.sourceId) ?? 0) + 1)
                        noteTitle(failedTitleIds, item.sourceId, item.id)
                        const cause = updateCheckCause(error)
                        bumpCause(item.sourceId, cause)
                        const message = error instanceof Error ? error.message : "Update failed"
                        errors.push({ mangaId: item.id, title: item.title, message, sourceId: item.sourceId, cause })
                        diag.warn("update-check", `failed for ${item.sourceId}`, { mangaId: item.id, message })
                    }
                } finally {
                    const why = endTrace()
                    if (newlyBlocked) logPause(link.sourceId, why, schedule.backoff[host]?.until)
                    // The next check the reader starts asks for it first, one on the schedule in its usual turn. One left
                    // out there goes before those that were read, but not in the run that goes on with the rest soon.
                    if (isWaiting && scheduled) total -= 1
                    else if (isWaiting) stampChecked = false
                    if (stampChecked && !updateCheckAborted) {
                        stampRead(item.id)
                        // Not before its round began, or that run would take it for a title of the round before.
                        if (isLeftOut)
                            schedule.lastChecked[item.id] = Math.max(startedAt, schedule.rounds.at(-1)?.from ?? 0)
                        delete schedule.refused[item.id]
                    }
                    queue.markRequested(host, Date.now())
                    listTurns.take(host, sourceKey(link.sourceId))
                    sinceFlush += 1
                    const sinceFlushMs = Date.now() - scheduleFlushedAt
                    if (
                        newlyBlocked ||
                        sinceFlush >= SCHEDULE_FLUSH_EVERY ||
                        sinceFlushMs >= (scheduled ? SCHEDULED_RUN_FLUSH_EVERY_MS : SCHEDULE_FLUSH_EVERY_MS) ||
                        sinceFlushMs < 0
                    ) {
                        sinceFlush = 0
                        scheduleFlushedAt = Date.now()
                        await saveSchedule()
                    }
                }
            }
            if (!isWaiting) done += 1
        }

        await saveSchedule()
        endTraceRun()
        // A run stopped for an update goes on soon too, should that update not go in after all.
        if (updateCheckAborted || (scheduled && (capped || (budgetStopped && queue.size > 0)))) {
            await scheduleUpdateContinuation().catch(() => {})
        }

        const skippedTitleIds = Object.fromEntries(botBlockedIds)
        const skippedSources = countIds(skippedTitleIds)

        // Written before the status, so the session choice a prompt offers is usable the moment it shows.
        const verifyRows = [...needsVerify.values()].sort((a, b) => b.count - a.count)
        await recordChallengedSites(verifyRows)

        const notReached = new Map<string, string[]>()
        const stopped = [skippedTitleIds, ...verifyRows.map(row => row.titleIds)]
        const stoppedIds = new Set(stopped.flatMap(ids => Object.values(ids).flat()))
        for (const item of wanted) {
            if (checkedIds.has(item.id) || stoppedIds.has(item.id)) continue
            if (leftOut.has(item.id) || paused.has(hostFor(item)) || paused.has(sourceKey(sourceOf(item))))
                noteTitle(notReached, item.sourceId, item.id)
        }

        // Keep only the most recent handful of errors so the status stays small.
        const status = {
            checked,
            updated,
            failed,
            checkedAt: Date.now(),
            ...(scheduled ? { scheduled: true, eligible: eligibleCount } : {}),
            errors: capErrorRows(errors, ERROR_ROWS_CAP),
            // Bot-block skips are NOT failures (failed stays 0) - a whole source refusing
            // automated checks while its chapters still load in the reader. Kept in their
            // own field, sorted worst-first, so the UI can render them as an expected
            // "skipped" notice instead of burying them in the failure list where they read
            // as something broken that should clear.
            skippedSources,
            skippedTitleIds,
            // Sites that showed a bot challenge. Each row carries a link for the prompt's button and
            // never reaches any text the user or a support chat sees.
            needsVerify: verifyRows,
            causesBySource: Object.fromEntries(
                [...causes].map(([source, counts]) => [source, Object.fromEntries(counts)])
            ),
            // Sorted worst-first, serialised as a plain object (storage.local can't hold a
            // Map) so the failure log can render a "failures by source" tally over all 450,
            // not just the 20 sampled rows above.
            failuresBySource: Object.fromEntries([...failuresBySource].sort((a, b) => b[1] - a[1])),
            // Titles that need relinking (retired/removed adapter, no source link, or an
            // unparseable link) - shown as an actionable "relink these" bucket, not a failure.
            needsRelink: Object.fromEntries([...needsRelinkCounts].sort((a, b) => b[1] - a[1])),
            // The specific titles behind the needs-relink counts, so the UI can list them and link
            // each into its relink flow, and the exported log can name them (title only, no host).
            relinkTitles: capRelinkRows(relinkTitles, RELINK_TITLES_CAP),
            listTitles: capListRows(listTitles),
            failedTitleIds: Object.fromEntries(failedTitleIds),
            relinkTitleIds: Object.fromEntries(relinkTitleIds),
            // Titles left out because their site asked for a pause: not checked, and first in the next run.
            notReachedIds: Object.fromEntries(notReached),
            // Profile sources that cannot list chapters at all: tracked, but new chapters are never
            // auto-detected. Shown as a notice, never counted as "checked".
            trackingOnly: Object.fromEntries([...trackingOnlyCounts].sort((a, b) => b[1] - a[1])),
            // Profile sources that returned no chapters for a title: the profile has probably stopped
            // matching its site.
            emptyLists: Object.fromEntries([...emptyListCounts].sort((a, b) => b[1] - a[1])),
            // Profile sources whose list stops below a chapter the title already has.
            shortLists: Object.fromEntries([...shortListCounts].sort((a, b) => b[1] - a[1]))
        }
        const finalWrite: Record<string, unknown> = {
            updateProgress: {
                running: false,
                done,
                total,
                startedAt,
                ...(updateCheckAborted
                    ? {}
                    : {
                          checked: readIds.size,
                          cut: sumOf(emptyListCounts, shortListCounts),
                          onVisit: sumOf(trackingOnlyCounts)
                      })
            } satisfies UpdateProgress
        }
        // Only a full, all-sources check represents the library-wide status the Updates
        // page displays - a single-source "refresh this source" run would otherwise
        // clobber that global status with counts computed from just one source's manga.
        // An aborted check (extension update pending) also must not publish its partial
        // counts as a completed library-wide status: 3/500 titles checked would show on
        // the Updates page as a fresh, finished check. Leave the previous status intact.
        if (!updateCheckAborted) {
            const moved = new Set(movedTitles)
            const library = await checkedLibrary()
            const stored = (await browser.storage.local.get("updateStatus"))["updateStatus"] as
                | MergeableStatus
                | undefined
            const previous = stored && dropSettledTitles(stored, await checkedLibrary(moved))
            // A check of some sites only refreshes their part of the last full check, never stands in for it.
            let next: MergeableStatus | undefined = status
            if (sourceIds) next = previous && mergeSourceStatus(previous, status, sourceIds, checkedIds)
            else if (retryIds) next = mergeRetryStatus(previous, status, checkedIds)
            else if (scheduled) next = mergeTitleStatus(previous, status, checkedIds, reachedSources)
            if (next && previous) {
                const unread = wanted.filter(item => !readIds.has(item.id) && !localIds.has(item.id))
                const readSites = new Set(wanted.filter(item => readIds.has(item.id)).map(item => item.sourceId))
                next = keepUnreadLists(
                    next,
                    previous,
                    new Set(unread.map(item => item.id)),
                    new Set(unread.map(item => item.sourceId).filter(id => !readSites.has(id))),
                    checkedIds
                )
            }
            if (next) {
                const merged = dropSettledTitles(next, library)
                finalWrite["updateStatus"] = {
                    ...merged,
                    errors: capErrorRows(merged.errors ?? [], ERROR_ROWS_CAP),
                    relinkTitles: capRelinkRows(merged.relinkTitles ?? [], RELINK_TITLES_CAP),
                    listTitles: merged.listTitles && capListRows(merged.listTitles),
                    pausedUntil: await pauseEnds(merged, schedule.backoff, detected)
                }
            }
            for (const id of moved) movedTitles.delete(id)
        }
        await browser.storage.local.set(finalWrite)
        // Lists that end early for want of an answer are judged with those of the site's other titles, read now or not. A
        // site read in opened pages is judged by those, so there only what this run asked for counts.
        const records = await readProfileHealth()
        let titles: SourceLinkRecord[] | undefined
        for (const [id, site] of addresses) {
            const isTab = isTabListSource(id)
            const before = isTab ? undefined : records[id]?.behind
            if (isTab ? !site.isAsked : !before && ![...site.ends.values()].includes(true)) continue
            titles ??= await checkedLinks()
            const ids = titles.filter(link => link.sourceId === id).map(link => link.mangaId)
            const run = profileRuns.get(id) ?? { checked: 0, empty: 0, short: 0 }
            const { isAsked = false } = site
            const behind = { ids: titlesBehind(site, ids, before), of: ids.length, isAsked }
            profileRuns.set(id, { ...run, behind })
        }
        await recordProfileRuns(profileRuns, Date.now(), rollBackHealedRecipe).catch(error =>
            diag.warn("update-check", "recording source health failed", { error })
        )
        // Record the run in the diagnostic log so an export actually shows update-check
        // activity (previously only per-title FAILURES were logged, so a clean run left the
        // log unchanged between checks). Bounded detail: the advanced titles + per-source
        // block/failure tallies, not every checked title.
        diag.info(
            "update-check",
            `run ${sourceIds?.join(",") ?? (scheduled ? "scheduled" : retryIds ? "retry" : "all")}: checked ${checked}, updated ${updated}, failed ${failed}`,
            {
                aborted: updateCheckAborted,
                updatedTitles: updatedTitles.slice(0, 50),
                botBlocked: skippedSources,
                needsVerify: verifyRows.map(row => ({ sourceId: row.sourceId, count: row.count })),
                causes: Object.fromEntries([...causes].map(([source, counts]) => [source, Object.fromEntries(counts)])),
                failuresBySource: Object.fromEntries(failuresBySource),
                needsRelink: Object.fromEntries(needsRelinkCounts),
                trackingOnly: Object.fromEntries(trackingOnlyCounts),
                emptyLists: Object.fromEntries(emptyListCounts),
                shortLists: Object.fromEntries(shortListCounts)
            }
        )
        return status
    } catch (error) {
        // A throw escaped the per-title try/catch - e.g. db.sourceLinks.get(item.id) or
        // writeProgress() rejecting on a transient IndexedDB failure, both of which sit
        // outside the per-title try. Without this, the persisted updateProgress stays
        // { running: true } forever (only a fresh check's writeProgress flips it back),
        // blocking every future updates:check with alreadyRunning until the 15-minute
        // stale timeout. Persist a terminal not-running record on this exit path too, and
        // swallow the error so an alarm-driven `void checkUpdates()` is not an unhandled
        // rejection (Bug 8).
        console.error("[StoryHoard] Update check aborted by an unexpected error", error)
        if (scheduleLoaded) await saveSchedule()
        await browser.storage.local
            .set({ updateProgress: { running: false, done, total, startedAt } satisfies UpdateProgress })
            .catch(() => {})
        return
    } finally {
        updateCheckRunning = false
        updateCheckAborted = false
        rangAt = undefined
        runBackoff = undefined
        hasMoreToCheck = () => false
        // The clear at the background's start leaves the record alone while a check runs, also one that finds
        // nothing due and writes no progress of its own.
        await clearStaleUpdateProgress().catch(() => {})
    }
}

// Bumped to v2: the original sweep only healed a poisoned latestChapterNumber. v2 also
// heals a poisoned lastReadChapterNumber (set by the pre-fix trackExternalChapter from a
// MangaHub internal-id URL), so it must re-run once for users the v1 sweep already marked done.
// Bumped to v3 so the sweep re-runs once with the new purely-local clamp, which heals
// existing poisoned titles even when MangaHub's Cloudflare gate blocks the fetch.
// Bumped for 0.33.x: a user-added source numbered visits from the internal id in the address, so titles of
// any source id can hold the poison. Bumped again for 0.34.0: the heal now keeps the read chapter's history
// and position instead of jumping to the newest chapter.
const MANGAHUB_CHAPTER_REPAIR_FLAG = "chapterIdRepairDone5"

// One-time repair sweep for libraries poisoned by the pre-fix extractChapters bug
// (MangaHub's id-slug "alternate version" chapter anchors getting ingested as real
// chapters, inflating latestChapterNumber into the hundreds-of-thousands/millions range
// - see INTERNAL_ID_MIN in the mangahub adapter, now in the site lab). latestChapterNumber only
// self-heals through a normal checkUpdates pass, but checkUpdates explicitly skips
// manualTracking/onHold titles and never runs at all if the user has disabled automatic
// update checking - some poisoned titles would otherwise never self-heal. This
// intentionally does NOT apply those exclusions: a poisoned badge on a manually-tracked
// or on-hold title needs the same one-time correction as everything else. Runs once per
// install, guarded by a persisted (not session-scoped) storage flag so it survives a
// service-worker restart. Best-effort: a failure on one title doesn't stop the sweep or
// block the completion flag from being set.
export async function repairMangahubChapterNumbers(): Promise<void> {
    const stored = await browser.storage.local.get(MANGAHUB_CHAPTER_REPAIR_FLAG)
    if (stored[MANGAHUB_CHAPTER_REPAIR_FLAG]) return

    // The initial query is pulled into its own try, separate from the completion
    // flag's finally below: a transient failure here (before any title was even
    // examined) must not permanently mark the one-shot sweep "done" with no retry
    // path - only a genuine run of the per-title loop (even one where every title
    // individually fails) earns that flag.
    let poisoned: LibraryManga[]
    try {
        poisoned = await db.manga
            .filter(
                m =>
                    (m.latestChapterNumber ?? 0) >= ID_SIZED_CHAPTER_MIN ||
                    (m.lastReadChapterNumber ?? 0) >= ID_SIZED_CHAPTER_MIN
            )
            .toArray()
    } catch (error) {
        console.error("[StoryHoard] MangaHub chapter repair sweep failed to run", error)
        return
    }

    try {
        for (const manga of poisoned) {
            try {
                // Local heal FIRST (no network): delete the internal-id rows and recompute the
                // badge from the remaining real chapters, so a Cloudflare-blocked fetch still
                // fixes the Updates number instead of leaving the poison and burning the flag.
                // The network fetch below then restores the true upstream latest when it works.
                await clampIdSizedChapterNumbers(manga.id)

                if (manga.sourceId !== "mangahub") continue
                const link = await db.sourceLinks.get(manga.id)
                const sourceMangaId = link?.sourceMangaId ?? manga.sourceMangaId
                const mangaUrl = link?.url ?? manga.mangaUrl
                if (!sourceMangaId || !mangaUrl) continue

                const chapters = await listChaptersForSource(manga, "mangahub", sourceMangaId, mangaUrl)
                if (chapters.length === 0) continue

                // Same unnumbered-chapter guard as checkUpdates above: pick the highest
                // NUMBERED chapter first, only falling back to the unfiltered reduce when
                // nothing fetched is numbered.
                const latest =
                    latestNumberedChapter(chapters) ??
                    chapters.reduce(
                        (current, chapter) => (chapter.sortKey > (current?.sortKey ?? -1) ? chapter : current),
                        chapters[0]
                    )

                // Guard against writing back to a manga a concurrent remove/merge
                // deleted while the chapter-list fetch above was in flight - the
                // existence check is the first statement inside the transaction so
                // the writes are gated on it.
                await repairMangahubChapters({
                    mangaId: manga.id,
                    chapters,
                    latest,
                    purgeStaleMangahub: (ids: Set<string>) => purgeStaleMangahubChapterRows(manga.id, ids)
                })
            } catch (error) {
                console.warn("[StoryHoard] MangaHub chapter repair failed for one title", { mangaId: manga.id, error })
            }
        }
    } finally {
        await browser.storage.local.set({ [MANGAHUB_CHAPTER_REPAIR_FLAG]: true })
    }
}

// The app asks for this on every load, so a failed check (GitHub rate limit, offline) has to hold off
// too, or every refresh hits api.github.com again. Kept apart from extensionUpdate so a failure never
// clears a banner an earlier check found.
const EXTENSION_UPDATE_FAILED_KEY = "extensionUpdateFailedAt"
const EXTENSION_UPDATE_RETRY_MS = 60 * 60 * 1000
const EXTENSION_UPDATE_TIMEOUT_MS = 15_000

// Firefox: AMO updates every install, but holds back an update that needs approval. Ask AMO which
// version is public so the app can point a copy that stays behind at the listing, where Firefox
// shows the approval prompt. AMO's API allows cross-origin reads, so no host permission is needed.
async function checkFirefoxStoreUpdate(recordFailure: () => Promise<void>): Promise<void> {
    const response = await fetch(AMO_ADDON_API_URL, {
        headers: { Accept: "application/json" },
        credentials: "omit",
        signal: AbortSignal.timeout(EXTENSION_UPDATE_TIMEOUT_MS)
    })
    if (!response.ok) {
        await recordFailure()
        return
    }
    const latest = parseAmoAddon(await response.json())
    if (!latest) {
        await recordFailure()
        return
    }
    let os: string | undefined
    try {
        os = (await browser.runtime.getPlatformInfo())?.os
    } catch {
        os = undefined
    }
    const update: FirefoxStoreUpdate & { checkedAt: number } = {
        store: "amo",
        available: isNewerVersion(latest.version, browser.runtime.getManifest().version),
        latestVersion: latest.version,
        publishedAt: latest.publishedAt,
        releaseUrl: amoListingUrl(os),
        checkedAt: Date.now()
    }
    await browser.storage.local.set({ extensionUpdate: update })
    await browser.storage.local.remove(EXTENSION_UPDATE_FAILED_KEY)
}

export async function checkExtensionUpdate(force = false): Promise<void> {
    const firefox = import.meta.env.BROWSER === "firefox"
    if (!firefox && !selfUpdateAllowed()) {
        await browser.storage.local.remove(["extensionUpdate", EXTENSION_UPDATE_FAILED_KEY])
        return
    }
    const kept = await browser.storage.local.get(["extensionUpdate", EXTENSION_UPDATE_FAILED_KEY])
    const stored = kept["extensionUpdate"] as { checkedAt: number } | undefined
    const failedAt = kept[EXTENSION_UPDATE_FAILED_KEY]
    // An hour less than the alarm waits: the last look was noted a little after the alarm that began it.
    if (!force && stored && Date.now() - stored.checkedAt < (EXTENSION_UPDATE_INTERVAL_HOURS - 1) * 3_600_000) return
    if (!force && typeof failedAt === "number" && Date.now() - failedAt < EXTENSION_UPDATE_RETRY_MS) return
    // Clear stale result before fetch so the UI never shows an outdated banner
    // while the fresh check is in-flight.
    if (force) await browser.storage.local.remove("extensionUpdate")
    const recordFailure = () => browser.storage.local.set({ [EXTENSION_UPDATE_FAILED_KEY]: Date.now() }).catch(() => {})
    try {
        if (firefox) {
            await checkFirefoxStoreUpdate(recordFailure)
            return
        }
        const response = await fetch(GITHUB_RELEASES_URL, {
            headers: { Accept: "application/vnd.github.v3+json" },
            credentials: "omit",
            signal: AbortSignal.timeout(EXTENSION_UPDATE_TIMEOUT_MS)
        })
        if (!response.ok) {
            await recordFailure()
            return
        }
        const json = (await response.json()) as {
            tag_name?: string
            html_url?: string
            assets?: { name?: string; browser_download_url?: string }[]
        }
        const latestVersion = (json.tag_name ?? "").replace(/^v/, "")
        const releaseUrl = typeof json.html_url === "string" && /^https?:\/\//i.test(json.html_url) ? json.html_url : ""
        if (!latestVersion) return
        const currentVersion = browser.runtime.getManifest().version
        // A sideloaded Chromium copy is a load-unpacked of the `-chrome.zip` attached at release time.
        // An update counts as available only when that zip is there.
        const asset = (json.assets ?? []).find(a => typeof a.name === "string" && a.name.endsWith("-chrome.zip"))
        const available = isNewerVersion(latestVersion, currentVersion) && Boolean(asset)
        await browser.storage.local.set({
            extensionUpdate: {
                available,
                latestVersion,
                releaseUrl,
                downloadUrl: asset?.browser_download_url ?? "",
                downloadName: asset?.name ?? "",
                checkedAt: Date.now()
            }
        })
        await browser.storage.local.remove(EXTENSION_UPDATE_FAILED_KEY)
    } catch {
        await recordFailure()
    }
}

// The stored URL comes from a GitHub API answer; only a release asset on GitHub's own download hosts
// is handed to the downloads API.
const RELEASE_DOWNLOAD_HOSTS = new Set(["github.com", "objects.githubusercontent.com"])

function isReleaseDownloadUrl(value: string): boolean {
    try {
        const url = new URL(value)
        return url.protocol === "https:" && RELEASE_DOWNLOAD_HOSTS.has(url.hostname) && !url.username
    } catch {
        return false
    }
}

// downloads.download treats a filename with separators as a path under Downloads, so keep only the
// last segment.
function downloadFileName(name: string | undefined, url: string): string {
    const base = (value: string | undefined) => (value ?? "").split(/[/\\]/).pop()?.replace(/^\.+/, "").trim() ?? ""
    return base(name) || base(new URL(url).pathname) || "storyhoard.zip"
}

export function backfillMangaGenres(): Promise<void> {
    return whileBusy(fillMissingMetadata)
}

async function fillMissingMetadata(goesOn: () => void): Promise<void> {
    if (genreBackfillRunning) return
    genreBackfillRunning = true
    genreBackfillAborted = false
    installAskedAt = -Infinity
    try {
        // Process titles missing genres, a cover, OR a publication status. The
        // source-based genre/cover resolvers expect a series page (need mangaUrl or
        // sourceMangaId) and self-guard below; the metadata provider needs only the
        // title, so a title with no series URL is still eligible for status/cover from
        // the catalog. A missing cover is common on titles first added from an on-site
        // chapter whose one-shot cover fetch failed (e.g. dynasty-scans); status is
        // "unknown" for every mirror except MangaDex/Kagane - both healed here in one
        // rate-limited pass. metadataUpdatedAt gates the re-try window so a permanent
        // no-match isn't queried every startup.
        const now = Date.now()
        const toFetch = await db.manga
            .filter(m => {
                // Also re-check "ongoing" titles: a series that finished upstream after being
                // added keeps its stale "ongoing" status forever otherwise, so it can never
                // reach Completed even when caught up (the 0.19 "everything went unread"
                // regression). The 7-day window keeps this from hammering the catalog.
                const missing =
                    !m.genres ||
                    m.genres.length === 0 ||
                    !m.coverUrl ||
                    m.status === "unknown" ||
                    m.status === "ongoing"
                if (!missing) return false
                return m.metadataUpdatedAt === undefined || now - m.metadataUpdatedAt >= META_RETRY_MS
            })
            .toArray()
        if (toFetch.length === 0) return
        for (const manga of toFetch) {
            // Yield to a pending extension update - same between-items abort as checkUpdates.
            if (genreBackfillAborted) break
            goesOn()
            const source = {
                sourceId: manga.sourceId,
                ...(manga.sourceMangaId ? { sourceMangaId: manga.sourceMangaId } : {}),
                ...(manga.mangaUrl ? { mangaUrl: manga.mangaUrl } : {})
            }
            if (!manga.genres?.length && !(await isSitePaused(source))) {
                try {
                    const genres = await askSite(source, check => resolveGenresFor(source, check))
                    if (genres !== "paused" && genres.length > 0) await setGenres(manga.id, genres)
                } catch {
                    // Skip - source may not support genres or fetch failed transiently
                }
            }
            // Re-check the abort between the two network branches: a pending extension
            // update flipped mid-genre-fetch must not still cost this title a full cover
            // fetch + 350ms delay before the loop-top break yields.
            if (genreBackfillAborted) break
            let waitsForSite = false
            if (!manga.coverUrl && (!(await isSitePaused(source)) || (await siteLimit(source)))) {
                try {
                    waitsForSite = await findMissingCover(manga.id, source)
                } catch {
                    // Skip - the cover pass tries again
                }
            }
            // Metadata catalog: fill the publication status (and any genres/cover the
            // mirror still didn't provide) from the provider chain (AniList). This is the
            // robust fix for the ~18 adapters that never expose a status - one title
            // lookup instead of scraping each site. Re-read the record so a cover/genres
            // just written above isn't re-fetched. metadataUpdatedAt is stamped either
            // way so a no-match falls into the retry window rather than re-querying.
            if (genreBackfillAborted) break
            const fresh = await db.manga.get(manga.id)
            if (
                fresh &&
                (fresh.status === "unknown" || fresh.status === "ongoing" || !fresh.genres?.length || !fresh.coverUrl)
            ) {
                const lookedUpAt = Date.now()
                const found: MetadataFound = {}
                let refused = false
                try {
                    const meta = await resolveMetadata(fresh, error => (refused ||= answerStatus(error) === 429))
                    if (meta) {
                        // resolveMetadata is a FUZZY AniList search that always returns a
                        // best guess for any string, with no title verification. Before it
                        // can flip a title to finished or (re)bind its anilistId - both of
                        // which mis-file the title or push the user's progress to the wrong
                        // AniList entry - require the matched title to be consistent with ours.
                        const titleMatchesMeta =
                            typeof meta.title === "string" &&
                            (() => {
                                const a = normalizeTitle(fresh.title)
                                const b = normalizeTitle(meta.title as string)
                                if (!a || !b) return false
                                return a === b || a.startsWith(b) || b.startsWith(a)
                            })()

                        // Fill an unknown status, OR upgrade an "ongoing" title to the catalog's
                        // finished/cancelled/hiatus status so a series that ended upstream can
                        // reach Completed. Never downgrade a known status back to ongoing (a
                        // fuzzy title match must not un-finish a title), never write unknown, and
                        // never flip a title to FINISHED off a title-inconsistent match.
                        if (meta.status && meta.status !== "unknown") {
                            const upgradesToFinished = meta.status !== "ongoing"
                            const allowed =
                                fresh.status === "unknown"
                                    ? !upgradesToFinished || titleMatchesMeta
                                    : fresh.status === "ongoing" && upgradesToFinished && titleMatchesMeta
                            if (allowed) found.status = meta.status
                        }
                        if ((!fresh.genres || fresh.genres.length === 0) && meta.genres?.length) {
                            found.genres = meta.genres
                        }
                        // Only bind anilistId from a title-consistent match, and never clobber
                        // an id we already have with a fresh fuzzy guess.
                        if (meta.anilistId && titleMatchesMeta && fresh.anilistId === undefined) {
                            found.anilistId = meta.anilistId
                        }
                        if (
                            meta.coverUrl &&
                            !waitsForSite &&
                            !isAdultCoverFor(fresh, meta) &&
                            (await mayFillCover(manga.id, meta.coverUrl))
                        ) {
                            found.coverUrl = meta.coverUrl
                        }
                    }
                } catch {
                    // Provider unavailable - keep the stamped metadataUpdatedAt so the
                    // title retries after the window instead of every run.
                }
                // Too many requests, for instance because an AniList sync runs too, says nothing about the title: the
                // next start asks again.
                if (!refused) await recordMetadataLookup(manga.id, found, lookedUpAt)
                if (found.coverUrl) {
                    try {
                        await saveCoverImage(manga.id, found.coverUrl)
                    } catch {
                        // Non-fatal - the remote coverUrl still renders via hotlink
                    }
                }
            }
            await delay(350)
        }
    } finally {
        genreBackfillRunning = false
        genreBackfillAborted = false
    }
}

// Chapters with a sortKey newer than the manga's last-read position, falling back
// to the last 3 chapters (by sortKey) when nothing is newer - e.g. a freshly added
// title with no read progress yet still gets a short preview list.
async function newChaptersFor(mangaId: string) {
    const manga = await db.manga.get(mangaId)
    if (!manga) return []
    // Same preferred-language gate as the update check: don't list a chapter in another
    // language as "new". chaptersForLanguage keeps untagged chapters and falls back to the
    // full list when nothing matches, so single-language sources are unaffected.
    const { language } = await getSettings()
    const rows = await db.chapters.where("mangaId").equals(mangaId).sortBy("sortKey")
    const all = chaptersForLanguage(chaptersOfOwnSite(manga, rows), language)
    const sinceKey = manga.lastReadChapterNumber ?? -1
    // isNumberedChapter first - Infinity > sinceKey is always true, so an unguarded
    // filter reports every unnumbered chapter as "new" on every single check, forever.
    const fresh = all.filter(c => isNumberedChapter(c.sortKey) && c.sortKey > sinceKey)
    return (fresh.length > 0 ? fresh : all.slice(-3)).map(c => ({
        id: c.id,
        title: c.title,
        sortKey: c.sortKey,
        url: c.url
    }))
}

type SourceReach =
    | { alive: boolean; status: "live" | "gated" | "dead" | "unknown" }
    | { alive: true; status: "moved"; finalHost: string }

// Reachability of one source's home page. Background fetches are privileged for origins the extension
// holds access to; for any other origin a CORS refusal looks the same as a dead host, so a failed fetch is
// retried as an opaque no-cors request, which still tells "answered" from "did not answer".
//   live  - answered normally (2xx/3xx) on a domain the source uses
//   moved - answered normally, but after redirects on a domain the source does not use (a parked or
//           repurposed domain still returning 200s)
//   gated - bot-blocked (403/429); chapter reads still work via the tab fallback
//   dead  - unreachable (timeout, DNS, 4xx/5xx)
//   unknown - no public address to check
async function checkSourceReachable(target: { origin: string | undefined; domains: string[] }): Promise<SourceReach> {
    const address = publicAddress(target.origin)
    if (!address) return { alive: false, status: "unknown" }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 10000)
    const request = (method: "HEAD" | "GET", mode?: RequestMode) =>
        fetch(address, { method, signal: controller.signal, credentials: "omit", ...(mode ? { mode } : {}) })
    try {
        let res: Response
        try {
            res = await request("HEAD")
        } catch (error) {
            if (controller.signal.aborted) throw error
            await request("HEAD", "no-cors")
            return { alive: true, status: "live" }
        }
        // Some live sites reject HEAD outright (404/405) even though a normal GET succeeds.
        if (res.status === 404 || res.status === 405) {
            res = await request("GET")
            void res.body?.cancel().catch(() => undefined)
        }
        if (res.status === 403 || res.status === 429) return { alive: true, status: "gated" }
        if (res.status >= 400) return { alive: false, status: "dead" }
        let finalHost: string | undefined
        try {
            finalHost = res.url ? new URL(res.url).hostname : undefined
        } catch {
            finalHost = undefined
        }
        if (finalHost && target.domains.length > 0 && !onSourceDomain(finalHost, target.domains)) {
            return { alive: true, status: "moved", finalHost }
        }
        return { alive: true, status: "live" }
    } catch {
        return { alive: false, status: "dead" }
    } finally {
        clearTimeout(timer)
    }
}

// Only a public web address is checked: never an IP literal, localhost or a single-label intranet name,
// whatever a saved title link says.
function publicAddress(address: string | undefined): string | undefined {
    if (!address) return undefined
    try {
        const url = new URL(address)
        if (url.protocol !== "https:" && url.protocol !== "http:") return undefined
        const host = url.hostname.toLowerCase()
        if (host.startsWith("[") || /^\d+(\.\d+){3}$/.test(host) || /\.\d+$/.test(host)) return undefined
        if (!host.includes(".") || host.endsWith(".")) return undefined
        if (host === "localhost" || host.endsWith(".localhost")) return undefined
        return address
    } catch {
        return undefined
    }
}

const PING_CONCURRENCY = 4

async function mapLimited<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
    const results = new Array<R>(items.length)
    let next = 0
    const worker = async () => {
        while (next < items.length) {
            const index = next++
            results[index] = await run(items[index]!)
        }
    }
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
    return results
}

export const updatesSourcesHandlers: HandlerMap = {
    "updates:check": async request => {
        // Fire-and-forget: a full library check can take several minutes (rate-limited
        // network calls per title), far longer than an MV3 message channel/service-worker
        // lifetime reliably survives. Awaiting checkUpdates() here caused "message channel
        // closed before a response was received" once the channel died mid-loop. Callers
        // now track progress via the updateProgress/updateStatus storage keys instead.
        if (updateCheckRunning) {
            return { started: false, alreadyRunning: true }
        }
        // updateCheckRunning only tracks this service-worker instance's lifetime, so a
        // check that crashed a previous instance mid-loop leaves no in-memory trace of
        // itself - only the persisted updateProgress record. Consult it before starting
        // a new check: a recent running: true means a check is plausibly still active
        // (report alreadyRunning as before), while a stale one means the previous run's
        // service worker died without ever getting to clear it - self-heal so the next
        // triggered check (this one) isn't blocked by a state nothing will ever clear.
        const storedProgress = (await browser.storage.local.get("updateProgress"))["updateProgress"] as
            | UpdateProgress
            | undefined
        if (storedProgress?.running) {
            if (!isCheckDead(storedProgress, Date.now())) {
                return { started: false, alreadyRunning: true }
            }
            console.warn("[StoryHoard] Clearing stale updateProgress from a crashed check", storedProgress)
            await browser.storage.local.set({
                updateProgress: { ...storedProgress, running: false } satisfies UpdateProgress
            })
        }
        // Another run may have claimed the guard while the stored state was read.
        if (updateCheckRunning) return { started: false, alreadyRunning: true }
        const sourceIds = request.sourceIds ?? (request.sourceId ? [request.sourceId] : undefined)
        void checkUpdates(sourceIds, request.mangaIds).catch(error => {
            console.error("[StoryHoard] Update check crashed unexpectedly", error)
        })
        return { started: true }
    },
    "updates:get": async () => await statusWithSiteOffTitles(),
    // The app asks on every load once sites are allowed; the sweep's own flag keeps it to one run.
    "updates:repair-chapter-numbers": async () => await repairMangahubChapterNumbers(),
    "updates:new-chapters": async request => {
        return await newChaptersFor(request.mangaId)
    },
    // The reader takes the number the site's list ended at in the last check over a higher one the title is saved with.
    "updates:use-listed-number": async ({ mangaId }) => {
        const row = (await statusWithSiteOffTitles())?.listTitles?.find(title => title.mangaId === mangaId)
        const isUsed = typeof row?.["listed"] === "number" && (await useListedLatest(mangaId, row["listed"]))
        if (isUsed) await statusWithSiteOffTitles()
        return isUsed
    },
    // When a title was last checked, or null for one that never was or that no site reads any more.
    "updates:last-checked": async request => {
        const title = await db.manga.get(request.mangaId)
        if (isDetectedSourceId(title?.sourceId ?? "") && !(await readDetectedLinks()).has(request.mangaId)) return null
        const link = await db.sourceLinks.get(request.mangaId)
        if (link && (await waitsForPage(link))) return null
        const at = (await readSchedule()).lastChecked[request.mangaId]
        return at !== undefined && at <= Date.now() ? at : null
    },
    "extension-update:check": async request => {
        await checkExtensionUpdate(request.force ?? false)
        const stored = await browser.storage.local.get("extensionUpdate")
        return (
            (stored["extensionUpdate"] as
                | {
                      available: boolean
                      latestVersion: string
                      releaseUrl: string
                      downloadUrl?: string
                      downloadName?: string
                  }
                | undefined) ?? null
        )
    },
    "extension-update:install": async () =>
        await installNow(
            () => [abortLongRunningTasks(), abortAniListSync(), abortCoverRecheck(), hiddenTabOpen()].some(Boolean),
            keepNotice
        ),
    "extension-update:download": async () => {
        // Download the release zip (resolved during the update check) into the user's Downloads
        // folder. This is the closest MV3 gets to a self-update: an extension cannot install a
        // package into itself, so the final "load unpacked" step stays manual. The app asks for
        // the optional downloads permission in the click before sending this.
        if (!selfUpdateAllowed()) return { started: false as const, filename: "" }
        const stored = (await browser.storage.local.get("extensionUpdate"))["extensionUpdate"] as
            | { available?: boolean; downloadUrl?: string; downloadName?: string }
            | undefined
        const url = stored?.downloadUrl
        if (stored?.available !== true || !url || !isReleaseDownloadUrl(url)) {
            return { started: false as const, filename: "" }
        }
        const filename = downloadFileName(stored.downloadName, url)
        await browser.downloads.download({ url, filename })
        return { started: true as const, filename }
    },
    "sources:list": async () => {
        await userSourcesReady()
        const labels = new Map((await listSourceLabels()).map(info => [info.id, info]))
        return sourceRegistry.list().map(adapter => ({
            id: adapter.manifest.id,
            label: labels.get(adapter.manifest.id)?.label ?? UNLISTED_SOURCE_LABEL,
            position: labels.get(adapter.manifest.id)?.position ?? 0,
            official: labels.get(adapter.manifest.id)?.official ?? false,
            domains: adapter.manifest.domains,
            capabilities: adapter.manifest.capabilities,
            canSearch: Boolean(adapter.search),
            homepage: adapter.manifest.homepage
        }))
    },
    "sources:ping": async () => {
        await userSourcesReady()
        const known = new Map((await listSourcePingTargets()).map(target => [target.id, target]))
        const targets = new Map<string, { origin: string | undefined; domains: string[] }>()
        for (const adapter of sourceRegistry.list()) {
            const { id, homepage, domains } = adapter.manifest
            const origin = known.get(id)?.origin ?? homepage ?? (domains[0] ? `https://${domains[0]}` : undefined)
            targets.set(id, { origin, domains })
        }
        for (const target of known.values()) {
            if (!target.used || targets.has(target.id)) continue
            const origin = target.origin ?? (target.domains[0] ? `https://${target.domains[0]}` : undefined)
            targets.set(target.id, { origin, domains: target.domains })
        }
        return await mapLimited([...targets], PING_CONCURRENCY, async ([id, target]) => ({
            id,
            ...(await checkSourceReachable(target))
        }))
    },
    "source:permission:check": async () => {
        return await checkSourcePermission()
    },
    "manga:search": async request => {
        const settings = await getSettings()
        const excluded = new Set(settings.searchDisabledSourceIds)
        return await searchManga(request.query, excluded)
    },
    "manga:chapters": async request => {
        const settings = await getSettings()
        return await getMangaChapters(request.mangaId, settings.language)
    },
    "manga:genres": async request => {
        const manga = await db.manga.get(request.mangaId)
        if (!manga) return [] as string[]
        // Return cached genres immediately if available, skip the network call.
        if (manga.genres && manga.genres.length > 0) return manga.genres
        const genres = await resolveGenresFor({
            sourceId: manga.sourceId,
            ...(manga.sourceMangaId ? { sourceMangaId: manga.sourceMangaId } : {}),
            ...(manga.mangaUrl ? { mangaUrl: manga.mangaUrl } : {})
        })
        if (genres.length > 0) {
            void setGenres(request.mangaId, genres)
        }
        return genres
    }
}
