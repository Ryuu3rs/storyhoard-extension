// Strips (Official)/[Official]/«Official»-style decoration groups from a title before
// matching. \b word boundaries reject "Unofficial"/"Officially" (which legitimately
// contain "official" as a substring but aren't the marker) - only a bracketed group
// whose content is exactly/contains the standalone word "official" is stripped.
export function cleanQuery(title: string): string {
    return title.replace(/\s*[(\[«][^)\]»]*\bofficial\b[^)\]»]*[)\]»]/gi, "").trim()
}

// The minimal shape the title-matching helpers below need from a search result:
// a display title, its owning source (so per-source dedupe never merges mirrors),
// and an optional chapter-count label used purely as a sort tiebreak.
export type MatchableResult = { title: string; sourceId: string; latestChapter?: string }

// Normalizes a title to a lowercase, alphanumeric-only, single-spaced form so
// punctuation, casing and separator differences between two mirrors' titles don't
// defeat an equality/substring/overlap comparison.
export function normTitle(s: string): string {
    return s
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .trim()
}

// Short, structurally meaningless words that would inflate word-overlap scores
// (every title shares "the"/"of") - excluded before overlap is measured.
const STOP_WORDS = new Set(["a", "an", "the", "of", "in", "to", "and", "or", "for", "on"])

// Jaccard-style overlap of the significant words of two already-normalized titles,
// measured against the SHORTER title's word set so a long official title still
// scores 1.0 against its own short form. Returns 0 when the shorter set is empty.
export function wordOverlap(a: string, b: string): number {
    const words = (s: string) => new Set(s.split(" ").filter(w => w.length > 2 && !STOP_WORDS.has(w)))
    const wa = words(a)
    const wb = words(b)
    const [shorter, longer] = wa.size <= wb.size ? [wa, wb] : [wb, wa]
    if (shorter.size === 0) return 0
    let shared = 0
    for (const w of shorter) if (longer.has(w)) shared++
    return shared / shorter.size
}

// Descending by parsed chapter count; a "?"/missing/non-numeric label sorts as 0.
export function candidateSortByChapter(a: MatchableResult, b: MatchableResult): number {
    return (parseFloat(b.latestChapter ?? "0") || 0) - (parseFloat(a.latestChapter ?? "0") || 0)
}

// Same-source search endpoints can return duplicate/near-duplicate entries for one
// underlying series - different sourceMangaIds under slightly different title
// variants or translations (a catalog-data issue on the source's end). Collapse
// those per-source so a candidate list doesn't show the same series twice; entries
// from DIFFERENT sources are never merged even when titles match closely, since
// that's a legitimate multi-mirror scenario. When a pair differs on chapter count,
// keep whichever result has a real (non-"?"/non-missing) number.
export function dedupeCandidates<T extends MatchableResult>(results: T[]): T[] {
    const kept: T[] = []
    for (const result of results) {
        const norm = normTitle(result.title)
        const dupIdx = kept.findIndex(k => {
            if (k.sourceId !== result.sourceId) return false
            const kNorm = normTitle(k.title)
            return kNorm === norm || kNorm.includes(norm) || norm.includes(kNorm) || wordOverlap(kNorm, norm) >= 0.6
        })
        if (dupIdx === -1) {
            kept.push(result)
            continue
        }
        const existing = kept[dupIdx]!
        const existingHasChapter = !!existing.latestChapter
        const candidateHasChapter = !!result.latestChapter
        if (!existingHasChapter && candidateHasChapter) {
            kept[dupIdx] = result
        } else if (existingHasChapter && candidateHasChapter) {
            const existingNum = parseFloat(existing.latestChapter ?? "0") || 0
            const candidateNum = parseFloat(result.latestChapter ?? "0") || 0
            if (candidateNum > existingNum) kept[dupIdx] = result
        }
    }
    return kept
}

// The results whose normalized title exactly equals the wanted title.
export function selectExactMatches<T extends MatchableResult>(results: T[], want: string): T[] {
    return results.filter(r => normTitle(cleanQuery(r.title)) === want)
}

// Results that plausibly name the wanted series: exact, substring either way, or a
// >= 0.6 word overlap. The stricter exact/eligibility gates run downstream on this
// pre-narrowed set.
export function selectCloseMatches<T extends MatchableResult>(all: T[], want: string): T[] {
    return all.filter(r => {
        const t = normTitle(cleanQuery(r.title))
        return t === want || t.includes(want) || want.includes(t) || wordOverlap(t, want) >= 0.6
    })
}

// Fallback ranking used when nothing clears the close-match bar: score every result
// by word overlap with the wanted title, drop zero-overlap results, order by score
// (chapter count breaking ties), dedupe per source, and cap at 10 for a manual pick.
export function scoreOverlapFallback<T extends MatchableResult>(all: T[], want: string): T[] {
    return dedupeCandidates(
        all
            .map(r => ({ r, score: wordOverlap(normTitle(cleanQuery(r.title)), want) }))
            .filter(({ score }) => score > 0)
            .sort((a, b) => b.score - a.score || candidateSortByChapter(a.r, b.r))
            .map(({ r }) => r)
    ).slice(0, 10)
}

// The query params that carry a query-keyed source's stable chapter identity.
// Webtoons chapter URLs are all .../viewer?title_no=..&episode_no=N, so the path
// segment ("viewer") is identical for every chapter and useless as a token; the
// distinguishing id lives in the query string instead.
const QUERY_ID_KEYS = ["episode_no", "chapter", "ch", "id"]

// Path segments that are a shared route name rather than a chapter id. On a
// query-keyed source these are the same for every chapter, so tokenizing on them
// would make an unrelated chapter (typically the first) falsely match.
const GENERIC_SEGMENTS = new Set(["viewer", "reader", "read", "chapter", "chapters"])

// Fallback for when the read NUMBER is unknown (a numberless import that only
// preserved the last-read chapter URL). Finds the fetched chapter that is the same
// physical chapter by URL: exact URL first, then the trailing stable id token.
// For path-keyed sources that token is the last path segment - the chapter's uuid
// (MangaDex), ulid (Weeb Central) or numeric id (bato), stable across domain/path
// changes. For query-keyed sources (Webtoons) whose path segment is a shared route
// name, the token is built from the distinguishing query param(s) instead, so every
// chapter no longer collapses to the same "viewer" token and matches the first one.
// Requires a token of >= 4 chars to avoid matching on a short/empty segment.
function chapterIdToken(url: string): string | undefined {
    const hashless = url.split("#")[0] ?? url
    const queryIndex = hashless.indexOf("?")
    const path = queryIndex >= 0 ? hashless.slice(0, queryIndex) : hashless
    const query = queryIndex >= 0 ? hashless.slice(queryIndex + 1) : ""

    const params = new URLSearchParams(query)
    const queryId = QUERY_ID_KEYS.map(key => {
        const value = params.get(key)
        return value ? `${key}=${value.toLowerCase()}` : ""
    })
        .filter(Boolean)
        .join("&")
    if (queryId) return queryId

    const segment = path.replace(/\/+$/, "").split("/").pop()?.toLowerCase()
    if (!segment || segment.length < 4 || GENERIC_SEGMENTS.has(segment)) return undefined
    return segment
}

export function matchReadChapterByUrl<T extends { url: string }>(
    chapters: ReadonlyArray<T>,
    url: string | undefined
): T | undefined {
    if (!url) return undefined
    const exact = chapters.find(c => c.url === url)
    if (exact) return exact
    const token = chapterIdToken(url)
    if (!token) return undefined
    return chapters.find(c => chapterIdToken(c.url) === token)
}

export type RankableCandidate = {
    sourceId: string
    latestChapter?: string // may be "?" or a numeric string
}

// Ranks eligible auto-link candidates: sources with the "pages" capability first,
// "mangahub" pushed last among otherwise-equal candidates, then by chapter count
// descending. A single bad pick here (e.g. kagane, which can silently return an
// empty chapter list from a background-context Cloudflare 403) is recovered from
// by the caller retrying the next-ranked candidate, not by this ordering itself.
export function rankCandidates<T extends RankableCandidate>(
    candidates: T[],
    pagesCapableSourceIds: ReadonlySet<string>
): T[] {
    return [...candidates].sort((a, b) => {
        const aPages = pagesCapableSourceIds.has(a.sourceId)
        const bPages = pagesCapableSourceIds.has(b.sourceId)
        if (aPages !== bPages) return aPages ? -1 : 1
        const aMangahub = a.sourceId === "mangahub"
        const bMangahub = b.sourceId === "mangahub"
        if (aMangahub !== bMangahub) return aMangahub ? 1 : -1
        return (parseFloat(b.latestChapter ?? "") || 0) - (parseFloat(a.latestChapter ?? "") || 0)
    })
}

// Splits ranked auto-link candidates into what's eligible to attempt at all, and
// (for a library scan) what additionally clears the strictly-better bar. A
// candidate with a numeric latestChapter is eligible whenever there's no read
// position to regress behind, or its chapter count is at/above the floor set by
// that read position. A candidate with an unknown ("?" or missing) chapter count
// is only eligible for an exact-title match (never the overlap-fallback set),
// only when there's no read position (an unverifiable count can't be checked
// against a floor that doesn't exist), and never during a library scan - that
// mode can repoint a WORKING title's source, and "strictly better" can't be
// verified for an unknown count. library:switch still fetches the real chapter
// list and fails cleanly ("No chapters on that mirror") if the mirror turns out
// to be empty/dead, so admitting it here is a bounded risk, not a silent one.
export function filterEligibleCandidates<T extends RankableCandidate>(
    candidates: T[],
    manga: { lastReadChapterNumber?: number | null; latestChapterNumber?: number | null },
    isLibraryScan: boolean,
    exactMatchSet: ReadonlySet<T>
): { eligible: T[]; filtered: T[] } {
    const eligible = candidates.filter(r => {
        const n = parseFloat(r.latestChapter ?? "")
        if (Number.isFinite(n)) {
            return manga.lastReadChapterNumber == null || n >= Math.floor(manga.lastReadChapterNumber)
        }
        return !isLibraryScan && manga.lastReadChapterNumber == null && exactMatchSet.has(r)
    })
    const filtered = isLibraryScan
        ? eligible.filter(r => (manga.latestChapterNumber ?? 0) < parseFloat(r.latestChapter ?? ""))
        : eligible
    return { eligible, filtered }
}

// One attempt to link a manga to a candidate result, from either the auto-link
// retry loop ("auto") or the panel's manual per-result Link button ("manual").
// Tagging the trigger keeps a manual click on a card that already went through
// an auto-link sweep from being mislabeled as part of that sweep.
export type LinkAttempt = {
    sourceId: string
    resultTitle: string
    latestChapter: string | null
    outcome: "linked" | "failed"
    // Raw cause.message, captured BEFORE describeError() sanitizes it for display.
    failureReason?: string
    trigger: "auto" | "manual"
}

// Per-manga record of what happened while reconciling a dead (or, in a library
// scan, merely improvable) source, for a "copy/download debug log" button - a
// structured alternative to a free-hand terminal copy of the panel.
export type TitleLogEntry = {
    mangaId: string
    title: string
    deadSource: string
    lastReadChapterNumber: number | null
    latestChapterNumber: number | null
    cleanedQuery: string
    officialMarkerStripped: boolean
    rawTitleFallbackUsed: boolean
    searchErrors: string[]
    // Unset (rather than 0) when the outer search catch fired before this could
    // be computed - lets the log distinguish "found nothing" from "never got far
    // enough to count".
    rawResultCount?: number
    closeMatchCount?: number
    displayedResultCount?: number
    autoLink: null | {
        exactMatchCount: number
        overlapFallbackUsed: boolean
        eligibleCount: number
        filteredCount: number
        // The FINAL order actually attempted, after both rankCandidates() and the
        // switchFailures reorder/filter - i.e. exactly what the retry loop iterated.
        rankedSourceIds: string[]
        // Ranked-and-eligible candidates dropped entirely by the switchFailures
        // >=3-failures exclusion, before any attempt was made on them.
        benchedSourceIds: string[]
        attempts: LinkAttempt[]
    }
    finalOutcome:
        | "auto-linked"
        | "manually-linked"
        | "manual-candidates"
        | "no-results"
        | "search-failed"
        | "auto-link-exhausted"
    finalMessage: string
}

export type SweepMeta = {
    startedAt: number
    finishedAt: number | null
    stopped: boolean
    autoLinkEnabled: boolean
    isLibraryScan: boolean
    total: number
}

// Every interpolated free-text field gets flattened to a single line before
// insertion, so an embedded newline in a title or a multi-line error message
// can't break the line-oriented format or masquerade as a section heading.
function flatten(s: string): string {
    return s.replace(/\s+/g, " ").trim()
}

function formatAttempt(a: LinkAttempt): string {
    const reason = a.failureReason ? ` - reason: ${flatten(a.failureReason)}` : ""
    return `  [${a.trigger}] ${a.sourceId} (${flatten(a.resultTitle)}, ch ${a.latestChapter ?? "?"}) -> ${a.outcome}${reason}`
}

function formatTitleBlock(entry: TitleLogEntry): string {
    const lines: string[] = []
    lines.push(`--- ${flatten(entry.title)} ---`)
    lines.push(`manga id: ${entry.mangaId}`)
    lines.push(`dead source: ${flatten(entry.deadSource)}`)
    lines.push(`read ch: ${entry.lastReadChapterNumber ?? "none"} | latest ch: ${entry.latestChapterNumber ?? "none"}`)
    lines.push(
        `query: "${flatten(entry.title)}" -> "${flatten(entry.cleanedQuery)}" ` +
            `(official marker stripped: ${entry.officialMarkerStripped ? "yes" : "no"}, ` +
            `raw-title fallback used: ${entry.rawTitleFallbackUsed ? "yes" : "no"})`
    )
    lines.push(
        `search funnel: raw=${entry.rawResultCount ?? "n/a"} close=${entry.closeMatchCount ?? "n/a"} ` +
            `displayed=${entry.displayedResultCount ?? "n/a"}`
    )
    if (entry.searchErrors.length > 0) {
        lines.push(`search errors: ${entry.searchErrors.map(flatten).join(" | ")}`)
    }
    if (entry.autoLink) {
        const al = entry.autoLink
        lines.push(
            `auto-link: exact=${al.exactMatchCount} overlapFallback=${al.overlapFallbackUsed ? "yes" : "no"} ` +
                `eligible=${al.eligibleCount} filtered=${al.filteredCount}`
        )
        lines.push(
            `ranked order (actually attempted): ${al.rankedSourceIds.length > 0 ? al.rankedSourceIds.join(", ") : "(none)"}`
        )
        lines.push(
            `benched (dropped by repeat-failure threshold): ${al.benchedSourceIds.length > 0 ? al.benchedSourceIds.join(", ") : "(none)"}`
        )
        if (al.attempts.length > 0) {
            lines.push("attempts:")
            for (const attempt of al.attempts) lines.push(formatAttempt(attempt))
        }
    }
    lines.push(`outcome: ${entry.finalOutcome} - ${flatten(entry.finalMessage)}`)
    return lines.join("\n")
}

function formatSection(title: string, entries: TitleLogEntry[]): string {
    const heading = `=== ${title} (${entries.length}) ===`
    const body = entries.length > 0 ? entries.map(formatTitleBlock).join("\n\n") : "(none)"
    return `${heading}\n${body}`
}

// Plain text built entirely via explicit join()/template-literal construction -
// never DOM-copied - so it's immune to the panel's flex-column card layout
// dropping line breaks between cards on a plain-text clipboard copy.
export function formatReconcileLog(entries: TitleLogEntry[], meta: SweepMeta | null, version: string): string {
    const generatedAt = new Date().toISOString()
    const metaLine = meta
        ? `auto-link: ${meta.autoLinkEnabled ? "on" : "off"} | library scan: ${meta.isLibraryScan ? "on" : "off"} | ` +
          `started: ${new Date(meta.startedAt).toISOString()} | ` +
          `finished: ${meta.finishedAt != null ? new Date(meta.finishedAt).toISOString() : "in progress"} | ` +
          `stopped early: ${meta.stopped ? "yes" : "no"} | total in sweep: ${meta.total}`
        : "sweep meta: none (these entries came from standalone searches, not a Search all sweep)"
    const header = [
        `StoryHoard reconcile debug log`,
        `generated: ${generatedAt}`,
        `extension version: ${version}`,
        metaLine
    ].join("\n")

    const failed = entries.filter(
        e =>
            e.finalOutcome === "no-results" ||
            e.finalOutcome === "search-failed" ||
            e.finalOutcome === "auto-link-exhausted"
    )
    const manualCandidates = entries.filter(e => e.finalOutcome === "manual-candidates")
    const successes = entries.filter(e => e.finalOutcome === "auto-linked" || e.finalOutcome === "manually-linked")

    const summary =
        `summary: ${entries.length} title(s) recorded - ${failed.length} failed/exhausted, ` +
        `${manualCandidates.length} awaiting manual pick, ${successes.length} linked`

    return [
        header,
        summary,
        formatSection("Failures / exhausted", failed),
        formatSection("Manual candidates pending", manualCandidates),
        formatSection("Successes", successes)
    ].join("\n\n")
}
