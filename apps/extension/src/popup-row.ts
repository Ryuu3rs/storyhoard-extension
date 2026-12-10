import type { LibraryManga } from "./database"
import { isCatalogAdd } from "./find-source"
import { hasNewerChapters, neverRead, readChapterLabel } from "./reading-status"

// Rows the popup renders before "Show all". Counts and totals still cover the whole overview.
export const POPUP_ROW_CAP = 40

// Unread-first overview: titles with new chapters float to the top (the review's core ask),
// then everything else by most-recently-updated. Seed/demo rows and the "already read"
// synthetic catalog adds are dropped - they aren't things you open to read next.
export function popupOverview(library: readonly LibraryManga[]): LibraryManga[] {
    return library
        .filter(m => !(isCatalogAdd(m) && !neverRead(m)))
        .sort(
            (a, b) =>
                Number(hasNewerChapters(b)) - Number(hasNewerChapters(a)) ||
                (b.latestChapterAt ?? b.updatedAt ?? 0) - (a.latestChapterAt ?? a.updatedAt ?? 0)
        )
}

export function visibleRows(overview: readonly LibraryManga[], showAll: boolean): readonly LibraryManga[] {
    return showAll ? overview : overview.slice(0, POPUP_ROW_CAP)
}

export function timeAgo(ts: number | undefined, now: number): string {
    if (!ts) return ""
    const s = Math.floor((now - ts) / 1000)
    if (s < 60) return "just now"
    const m = Math.floor(s / 60)
    if (m < 60) return `${m}m ago`
    const h = Math.floor(m / 60)
    if (h < 24) return `${h}h ago`
    const d = Math.floor(h / 24)
    if (d < 30) return `${d}d ago`
    const mo = Math.floor(d / 30)
    if (mo < 12) return `${mo}mo ago`
    return `${Math.floor(mo / 12)}y ago`
}

export function chapterLine(m: LibraryManga): string {
    const read = readChapterLabel(m)
    const latest = m.latestChapterNumber
    if (typeof latest === "number") return `${read} of ${latest}`
    return read
}

export function rowSubtitle(m: LibraryManga, now: number): string {
    const line = chapterLine(m)
    const when = timeAgo(m.latestChapterAt ?? m.updatedAt, now)
    return when ? `${line} · ${when}` : line
}
