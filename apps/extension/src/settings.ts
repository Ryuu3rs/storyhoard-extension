import { afterCommit } from "./core/events"
import { holdSettings } from "./core/settings-lock"
import { restartUsageWindow } from "./core/usage-window"
import {
    DEFAULT_UPDATE_INTERVAL_MINUTES,
    updateIntervalFromStored,
    type UpdateIntervalMinutes
} from "./features/updates/update-schedule"

export type ReadingDirection = "ltr" | "rtl" | "vertical"
export type PageFit = "width" | "height" | "contain" | "original" | "actual"

export type OpenChapterIn = "reader" | "browser"

export type AppSettings = {
    autoAdd: boolean
    // Mark a chapter read as soon as you open it on the source site (not just in the AMR reader).
    // On by default so reading next-next-next on a site keeps your progress up to date; turn it off
    // to only record progress from the AMR reader or the on-page "Mark read" button. Only ever
    // ratchets progress forward, never backwards.
    markReadOnVisit: boolean
    // Follow a recognised reader site on its own, without waiting for the user to add it from the toolbar
    // popup, when its page is detected on a site the extension already has access to. OFF by default and in
    // every build: a detected page is only ever offered the popup's Add until the user opts in here.
    autoFollowDetected: boolean
    readingMode: "continuous" | "single"
    // Default pages-per-view for the paged reader: 1 (single) or 2 (double spread). Combined with
    // readingMode this expresses the reader's 3-way default view (Strip = continuous+1, Single =
    // single+1, Double = single+2). Applied on the FIRST open of a title; a per-title choice made
    // in the reader afterwards is remembered and wins.
    readingSpread: 1 | 2
    readingDirection: ReadingDirection
    pageFit: PageFit
    showPageNumber: boolean
    noGapContinuous: boolean
    // Gap in px between the two pages of a Double-page spread (0-40). Seamless mode forces 0.
    spreadGapPx: number
    // How much of the viewport width the "Fit width" fit fills, as a percent (30-100). 100
    // fills edge to edge; lower it for comfortable long-strip reading. Upscales small pages.
    pageWidthPct: number
    preloadPages: number
    openChapterIn: OpenChapterIn
    theme: "dark" | "light" | "system"
    language: string
    dailyGoal: number
    blurNsfw: boolean
    // Minutes between scheduled update checks; 0 = manual only.
    updateIntervalMinutes: UpdateIntervalMinutes
    notifyNewChapters: boolean
    showChangesAfterUpdate: boolean
    autoBackup: boolean
    // Auto-pause a title whose most recent read is older than this many days (0 = off).
    // Consumed by effectiveReadingStatus (reading-status.ts).
    autoPauseDays: number
    // When importing an AniList list, include entries the user has PAUSED / DROPPED
    // there (default true). When false, those entries are skipped on import.
    anilistImportPaused: boolean
    anilistImportDropped: boolean
    // Include PLANNING entries on import (default false - a first import stays focused on
    // what you actually read; enable to pull your plan-to-read list in too).
    anilistImportPlanning: boolean
    // Source ids the user toggled OFF for search on the Sources tab. Aggregate search
    // (manga:search + the streaming Home search) skips these so a big library isn't
    // querying every adapter every time. Empty = search all (default).
    searchDisabledSourceIds: string[]
    // Discover "mix it up": re-order suggestions to break up runs of the same genre so the
    // grid isn't dominated by whatever the biggest slice of the library is. On by default;
    // turn off for a pure highest-score-first ordering.
    discoverDiversify: boolean
    // How Discover lays out its picks. Every layout shows the same titles.
    discoverLayout: "picks" | "spotlight" | "mixer" | "shelf"
    // Which page the app opens to. Discover (default) or the Library.
    startPage: "discover" | "library"
    // Show the weeb.ltd Community link (sidebar nav + footer). On by default; the links also
    // hide automatically whenever the site is unreachable, so a dead/retired site never leaves
    // a broken button behind.
    showCommunity: boolean
    // Anonymous usage analytics (which screens/features are used, capture success, app version).
    // On by default on a legitimate-interest basis (see ECO_ANALYTICS_LIA.md); never carries
    // titles, genres, URLs, or any content. Quiet opt-out - turning it off stops sending
    // immediately. Also suppressed when a linked account has opted out.
    usageAnalytics: boolean
    // H34 Phase A: the weeb.ltd welcome-tab + link-handoff first run (open the welcome flow on
    // install, accept a device token from the welcome page instead of a manual paste). OFF until the
    // site-hosted /welcome + handoff endpoints are live; the handoff message handler refuses while
    // this is off, so declaring externally_connectable has no effect until it is turned on.
    linkHandoff: boolean
    // Default state of the on-site panel's reading-view controls, remembered across chapters and
    // sites. A per-title choice (library:reading-prefs) still overrides these for a tracked title;
    // these are what a page with no stored per-title choice (a new or untracked title) starts in, so
    // turning a control on in the sidebar sticks everywhere instead of resetting each chapter.
    readerContinuousScroll: boolean
    readerFitWidth: boolean
    readerNoGap: boolean
    readerTheme: "auto" | "light" | "dark"
}

export const settingsKey = "settings"

export const defaultSettings: AppSettings = {
    autoAdd: true,
    markReadOnVisit: true,
    autoFollowDetected: false,
    readingMode: "continuous",
    readingSpread: 1,
    readingDirection: "ltr",
    pageFit: "width",
    showPageNumber: true,
    noGapContinuous: false,
    spreadGapPx: 8,
    pageWidthPct: 100,
    preloadPages: 3,
    openChapterIn: "reader",
    theme: "dark",
    language: "en",
    dailyGoal: 0,
    blurNsfw: true,
    updateIntervalMinutes: DEFAULT_UPDATE_INTERVAL_MINUTES,
    notifyNewChapters: true,
    showChangesAfterUpdate: false,
    autoBackup: true,
    autoPauseDays: 0,
    anilistImportPaused: true,
    anilistImportDropped: true,
    anilistImportPlanning: false,
    searchDisabledSourceIds: [],
    discoverDiversify: true,
    discoverLayout: "picks",
    startPage: "discover",
    showCommunity: true,
    usageAnalytics: true,
    linkHandoff: false,
    readerContinuousScroll: false,
    readerFitWidth: false,
    readerNoGap: false,
    readerTheme: "auto"
}

export async function getSettings(): Promise<AppSettings> {
    const stored = await browser.storage.local.get(settingsKey)
    return settingsFromStored(stored[settingsKey])
}

export function settingsFromStored(stored: unknown): AppSettings {
    const { updateIntervalHours: _legacy, ...saved } = (stored ?? {}) as Partial<AppSettings> & {
        updateIntervalHours?: unknown
    }
    return {
        ...defaultSettings,
        ...saved,
        updateIntervalMinutes: updateIntervalFromStored({
            updateIntervalMinutes: saved.updateIntervalMinutes,
            updateIntervalHours: _legacy
        })
    }
}

// The settings with search turned on or off for these sites and left as it is for every other one.
export function withSearch(settings: AppSettings, ids: readonly string[], on: boolean): AppSettings {
    const named = new Set(ids)
    const off = (settings.searchDisabledSourceIds ?? []).filter(id => !named.has(id))
    return { ...settings, searchDisabledSourceIds: on ? off : [...off, ...named] }
}

// Locked read-modify-write. Reports the fields whose value changed once the write is stored, and nothing
// when the change left them all as they were.
export function updateSettings(
    change: Partial<AppSettings> | ((now: AppSettings) => AppSettings)
): Promise<AppSettings> {
    return holdSettings(() =>
        afterCommit(async record => {
            const before = await getSettings()
            const settings = typeof change === "function" ? change(before) : { ...before, ...change }
            await browser.storage.local.set({ [settingsKey]: settings })
            const fields = (Object.keys(settings) as (keyof AppSettings)[]).filter(
                key => JSON.stringify(settings[key]) !== JSON.stringify(before[key])
            )
            if (fields.length > 0) record({ table: "settings", fields })
            // Turning usage analytics back on starts a new window: nothing recorded while it was off is sent.
            if (settings.usageAnalytics && !before.usageAnalytics) await restartUsageWindow()
            return settings
        })
    )
}
