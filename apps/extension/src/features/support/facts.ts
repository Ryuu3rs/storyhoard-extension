import type { CheckedSite, CheckedTitle } from "../../core/check-trace"
import type { LibraryManga, LogEntry } from "../../core/db/database"
import type { SourceLabelInfo } from "../../core/source-labels"

// What only the background can read, asked for when the reader copies a support log.
export type SupportRows = {
    logs: LogEntry[]
    // The stored chapter each title has as its latest.
    latest: Record<string, { url: string; sourceId: string; number: number; visit: boolean }>
    // What is stored of a site's list, for titles whose list no check of this version has read yet.
    stored: Record<string, { count: number; first: number; last: number; below?: number }>
    // When the rules of a site that is no built-in one were made, and whether the reader added it.
    rules: Record<string, { at: number; added: boolean }>
    // Titles that want a page in a background tab: the pages of their site or of the day are used up, or others go first.
    waits: Record<string, "site" | "day" | "turn">
    pages: { used: Record<string, number>; perSite: number; all: number; perDay: number }
    // Titles that checks on the schedule leave alone for a day, for a bad list of their own or of their site.
    rests: Record<string, "own" | "site">
}

type Counts = Record<string, number>
type TitleIds = Record<string, string[]>
export type CheckStatus = {
    checked: number
    updated: number
    failed: number
    checkedAt: number
    needsVerify?: { sourceId: string; count: number; titleIds?: TitleIds }[]
    listTitles?: { mangaId: string; kind: "visit" | "empty" | "short" }[]
    relinkTitles?: { mangaId: string; reason?: string }[]
    relinkTitleIds?: TitleIds
    failedTitleIds?: TitleIds
    skippedTitleIds?: TitleIds
    notReachedIds?: TitleIds
    causesBySource?: Record<string, Counts>
    skippedSources?: Counts
    needsRelink?: Counts
    trackingOnly?: Counts
    emptyLists?: Counts
    shortLists?: Counts
    pausedUntil?: Counts
}

export type Switch = { on: boolean; at?: number | undefined; result?: string | undefined }

export type SupportFacts = SupportRows & {
    at: number
    app: string
    updated?: { from?: string; to: string; at: number } | undefined
    started?: { at: number; why: string } | undefined
    browser: string
    system: string
    checkEvery?: number | undefined
    nextCheck?: number | undefined
    storageUsed?: number | undefined
    safetyCopy?: number | undefined
    account: Switch
    gist: Switch
    anilist: Switch
    library: LibraryManga[]
    status?: CheckStatus | undefined
    lastChecked: Counts
    backoff: Record<string, { until: number }>
    titles: Record<string, CheckedTitle>
    sites: Record<string, CheckedSite>
    labels: SourceLabelInfo[]
    // Hosts of sites whose checks use the reader's browser session.
    sessions: string[]
    // Whether the browser lets StoryHoard read the site, where that could be told.
    access: Record<string, boolean>
    secrets: string[]
}
