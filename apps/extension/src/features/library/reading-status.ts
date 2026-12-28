import type { LibraryManga } from "../../core/db/database"

export type LibraryStatus = "unread" | "reading" | "completed"

// A title the user has never opened at all (no read id AND no read number).
export function neverRead(manga: LibraryManga): boolean {
    return manga.lastReadChapterId === undefined && manga.lastReadChapterNumber === undefined
}

// True when the title has chapters newer than the last-read position. Prefer a
// chapter-NUMBER comparison: after an import or migration latestChapterId and
// lastReadChapterId legitimately differ - the backup's read id points at the old
// source's chapter, the latest id at the re-fetched one - even when the numbers
// match, which left a stale "Unread" badge on a fully caught-up title. Only when a
// number is genuinely unavailable (an unnumbered-only title, or the last chapter
// read was an unnumbered special) fall back to id inequality - there are no numbers
// to have desynced there, so the id signal is the correct one.
export function hasNewerChapters(manga: LibraryManga): boolean {
    if (manga.latestChapterNumber !== undefined && manga.lastReadChapterNumber !== undefined) {
        return manga.latestChapterNumber > manga.lastReadChapterNumber
    }
    return !!(manga.latestChapterId && manga.lastReadChapterId && manga.latestChapterId !== manga.lastReadChapterId)
}

// Updates-list / "Updated"-chip membership: newer chapters, OR a never-opened title
// that has any chapter to read. Kept distinct from hasNewerChapters so the badge and
// the Updates list can disagree on the never-read case exactly as they did before.
export function hasUpdates(manga: LibraryManga): boolean {
    return (
        hasNewerChapters(manga) ||
        (neverRead(manga) && (manga.latestChapterId !== undefined || manga.latestChapterNumber !== undefined))
    )
}

// How many chapters are out past the read one, for a "N new" count. Part chapters (61.3 past 61) count as
// one, so a title with a newer chapter never reads as up to date.
export function unreadChapterCount(manga: LibraryManga): number {
    if (!hasNewerChapters(manga)) return 0
    const { latestChapterNumber: latest, lastReadChapterNumber: read } = manga
    if (latest === undefined || read === undefined || !Number.isFinite(latest - read)) return 1
    return Math.max(1, Math.round(latest - read))
}

// The number a title's page calls next. Only the last chapter read and the newest one are known, so it is the next
// whole number, or the newest chapter when that comes before it: 10.5 after 10, never 11.5 of 11.
export function nextChapterNumber(read: number, latest: number): number {
    return Math.min(Math.floor(read) + 1, latest)
}

// Whether the latest available chapter is actually known. A title cannot be "caught
// up" (completed) against an unknown latest: an AniList-imported Dropped/Paused title
// carries read progress but no source yet, so latest is absent - reporting it as
// completed would erase the explicit dropped/paused. Only a finite latestChapterNumber
// or a non-empty latestChapterId counts as a known latest.
export function hasKnownLatest(m: LibraryManga): boolean {
    return (
        (typeof m.latestChapterNumber === "number" && Number.isFinite(m.latestChapterNumber)) ||
        (typeof m.latestChapterId === "string" && m.latestChapterId.length > 0)
    )
}

// A series is "finished" (no more chapters coming) only when its publication status
// says so. Being caught up on an ONGOING series means you're up to date and still
// actively reading it - not "completed". This is what keeps a just-mark-read title (or
// any caught-up ongoing series) in the default "Ongoing" view instead of vanishing
// into "Completed" the moment the chapter list is populated.
export function seriesFinished(m: LibraryManga): boolean {
    return m.status === "completed" || m.status === "cancelled"
}

export function statusOf(m: LibraryManga): LibraryStatus {
    if (neverRead(m)) return "unread"
    if (hasKnownLatest(m) && !hasNewerChapters(m) && seriesFinished(m)) return "completed"
    return "reading"
}

// The effective status shown in the library: the derived reading/completed/unread of
// statusOf, plus the three explicit overrides that read progress alone can't express
// (paused/dropped/planning). One day in milliseconds, used for the auto-pause window.
const DAY_MS = 86_400_000

// "on-hold" unifies what used to be two separate signals - the `onHold` boolean and a stored
// readingStatus of "paused" (incl. the inactivity auto-pause). Both surface as On Hold; the
// stored values are left untouched (so AniList sync of "paused" still works), only the derived
// status is unified.
export type ReadingStatus = "unread" | "reading" | "on-hold" | "dropped" | "completed" | "planning"

// Effective status with LOCAL ACTIVITY WINS precedence: a title the user has caught up
// on reads as "completed" even if it still carries a stored paused/dropped override, and
// reading a chapter is what clears that override (see saveProgress). autoPauseDays === 0
// disables the inactivity-based auto-pause entirely; when > 0 a title whose last real
// read is older than the window pauses on its own without an explicit override.
export function effectiveReadingStatus(m: LibraryManga, opts: { autoPauseDays: number; now: number }): ReadingStatus {
    const hasRead = !neverRead(m)
    // 1. Local completion overrides everything, including a stored paused/dropped - but
    // only when the latest is known AND the series itself is finished. Being caught up on
    // an ONGOING series is "up to date / reading", not "completed" (matches the requested
    // rule: completed = finished series AND read to the latest). A read title whose latest
    // is unknown, or an ongoing one, falls through so a stored dropped/paused is honoured
    // and the title stays in the Ongoing view.
    if (hasRead && hasKnownLatest(m) && !hasNewerChapters(m) && seriesFinished(m)) return "completed"
    // 2. Explicit dropped.
    if (m.readingStatus === "dropped") return "dropped"
    // 3. On hold: the explicit onHold flag, a stored "paused" override, or inactivity past the
    // auto-pause window - all now presented as a single On Hold state.
    const autoPaused =
        opts.autoPauseDays > 0 && m.lastReadAt !== undefined && opts.now - m.lastReadAt > opts.autoPauseDays * DAY_MS
    if (m.onHold || m.readingStatus === "paused" || autoPaused) return "on-hold"
    // 4. Planning only applies to a title not yet started.
    if (m.readingStatus === "planning" && !hasRead) return "planning"
    // 5. Started but not caught up.
    if (hasRead) return "reading"
    // 6. Never opened.
    return "unread"
}

// The default "Ongoing" library filter: everything the user is (or could be) actively
// working through - i.e. NOT paused, dropped, or completed.
export function isOngoing(status: ReadingStatus): boolean {
    return status === "unread" || status === "reading" || status === "planning"
}

// Whether the app points out new chapters of a title with this status. A title put aside or finished with keeps
// its chapters, and shows nothing new. The Updates tab, Activity and the popup all ask this.
export function wantsUpdates(status: ReadingStatus): boolean {
    return status !== "on-hold" && status !== "dropped" && status !== "completed"
}

// What a title's page says under its numbers when no newer chapter number is known and its checks work.
export function caughtUpLine(m: LibraryManga): string {
    if (!hasKnownLatest(m)) return "Latest chapter not known yet"
    if (neverRead(m)) return "Not started"
    return hasNewerChapters(m) ? "New chapter out" : "Up to date"
}

// Human read-progress text for a title. When a chapter number is known it reads
// "Ch 12" (or "Read ch 12" in the detail panel via the prefix). When no number
// exists it falls back to the id signal - a read-but-unnumbered title, such as a
// MangaDex oneshot whose single chapter has no number, has a lastReadChapterId
// but no lastReadChapterNumber, so a number-only check wrongly printed "Unread".
// This mirrors neverRead so the label always agrees with the unread filter and
// the poster badge.
export function readChapterLabel(m: LibraryManga, prefix = "Ch"): string {
    if (m.lastReadChapterNumber !== undefined) return `${prefix} ${m.lastReadChapterNumber}`
    return neverRead(m) ? "Unread" : "Read"
}
