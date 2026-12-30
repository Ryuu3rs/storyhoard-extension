import { titleKey } from "../../core/work-identity"

// Labels and small keyboard helpers for the Library toolbar: status tabs, the More menu,
// active-filter tokens and menu arrow-key movement.

export const LIBRARY_STATUSES = [
    "all",
    "ongoing",
    "updates",
    "unread",
    "reading",
    "completed",
    "already-read",
    "on-hold",
    "dropped",
    "manual",
    "no-site"
] as const
export type LibraryStatus = (typeof LIBRARY_STATUSES)[number]

// The four statuses people switch between most sit as tabs; the rest live behind More.
export const TAB_STATUSES: readonly LibraryStatus[] = ["updates", "reading", "ongoing", "all"]
export const MORE_STATUSES: readonly LibraryStatus[] = LIBRARY_STATUSES.filter(s => !TAB_STATUSES.includes(s))

const STATUS_LABELS: Record<LibraryStatus, string> = {
    all: "All",
    ongoing: "Ongoing",
    updates: "Updates",
    unread: "Never opened",
    reading: "Reading",
    completed: "Completed",
    "already-read": "Already read",
    "on-hold": "On Hold",
    dropped: "Dropped",
    manual: "Manual",
    "no-site": "No site yet"
}
export function statusLabel(s: LibraryStatus): string {
    return STATUS_LABELS[s]
}

// The Library search box: the typed text as it stands, or with punctuation ignored on both sides, so "re zero"
// finds "Re:Zero".
export function titleSearch(query: string): (title: { title: string; normalizedTitle: string }) => boolean {
    const text = query.trim().toLowerCase()
    const key = titleKey(text)
    return m => m.normalizedTitle.includes(text) || (key !== "" && titleKey(m.title).includes(key))
}

// The button under the tabs when the search also matches titles the open tab or the filters hide.
export function hiddenMatchesLabel(hidden: number, shown: number, status: LibraryStatus, filtered: boolean): string {
    const count = shown > 0 ? `${hidden} more` : hidden === 1 ? "1 match" : `${hidden} matches`
    if (status === "all") return `${count} without filters`
    return filtered ? `${count} in All, without filters` : `${count} in All`
}

export const LIBRARY_SORTS = [
    ["updates-first", "Updates first"],
    ["recent-read", "Recently read"],
    ["recently-updated", "Recently updated"],
    ["recent-added", "Recently added"],
    ["title", "Title (A-Z)"],
    ["latest-chapter", "Latest chapter"]
] as const
export type LibrarySort = (typeof LIBRARY_SORTS)[number][0]
export function sortLabel(s: string): string {
    return LIBRARY_SORTS.find(([v]) => v === s)?.[1] ?? s
}

export type FilterTokenKey = "tag" | "genre" | "source" | "rating" | "updated"
export interface FilterToken {
    key: FilterTokenKey
    label: string
}
export interface FilterState {
    tag: string
    genre: string
    source: string
    sourceLabel: string
    rating: number
    updatedDays: number
}
// One removable token per active filter in the Filter sheet. Status is not a token: the tabs show it.
export function filterTokens(f: FilterState): FilterToken[] {
    const out: FilterToken[] = []
    if (f.tag) out.push({ key: "tag", label: `Tag: ${f.tag}` })
    if (f.genre) out.push({ key: "genre", label: `Genre: ${f.genre}` })
    if (f.source) out.push({ key: "source", label: `Source: ${f.sourceLabel || f.source}` })
    if (f.rating > 0) out.push({ key: "rating", label: f.rating >= 5 ? "Rating 5" : `Rating ${f.rating}+` })
    if (f.updatedDays > 0) out.push({ key: "updated", label: `Updated in ${f.updatedDays} days` })
    return out
}

// The Filter sheet's tabs, one per group of options, in sheet order.
export const FILTER_TABS = [
    ["status", "Status"],
    ["tags", "Tags"],
    ["genre", "Genre"],
    ["rating", "Rating"],
    ["source", "Source"],
    ["display", "Display"]
] as const
export type FilterTab = (typeof FILTER_TABS)[number][0]
export function isFilterTab(v: unknown): v is FilterTab {
    return FILTER_TABS.some(([tab]) => tab === v)
}
export function filterTabLabel(tab: FilterTab): string {
    return FILTER_TABS.find(([t]) => t === tab)?.[1] ?? tab
}

// A group with nothing to choose from gets no tab.
export function availableFilterTabs(has: { tags: boolean; genre: boolean; source: boolean }): FilterTab[] {
    const empty = new Set<FilterTab>()
    if (!has.tags) empty.add("tags")
    if (!has.genre) empty.add("genre")
    if (!has.source) empty.add("source")
    return FILTER_TABS.map(([tab]) => tab).filter(tab => !empty.has(tab))
}

export function shownFilterTab(tabs: readonly FilterTab[], remembered: FilterTab): FilterTab {
    return tabs.includes(remembered) ? remembered : (tabs[0] ?? "status")
}

const TOKEN_TABS: Record<FilterTokenKey, FilterTab> = {
    tag: "tags",
    genre: "genre",
    source: "source",
    rating: "rating",
    updated: "rating"
}
// Active filters per tab. Status is left out, as in the Filter button's number: the Library always has one picked.
export function filterTabCounts(tokens: readonly Pick<FilterToken, "key">[]): Record<FilterTab, number> {
    const counts = { status: 0, tags: 0, genre: 0, rating: 0, source: 0, display: 0 }
    for (const { key } of tokens) counts[TOKEN_TABS[key]] += 1
    return counts
}

// Arrow keys, Home and End move focus between the enabled items of a menu. Returns true when the key was used.
export function moveMenuFocus(menu: HTMLElement, key: string): boolean {
    const items = [...menu.querySelectorAll<HTMLElement>('[role="menuitem"], [role="menuitemradio"]')].filter(
        el => !(el as HTMLButtonElement).disabled
    )
    if (items.length === 0) return false
    const at = items.indexOf(document.activeElement as HTMLElement)
    let next: number
    if (key === "ArrowDown") next = at < 0 ? 0 : (at + 1) % items.length
    else if (key === "ArrowUp") next = at < 0 ? items.length - 1 : (at - 1 + items.length) % items.length
    else if (key === "Home") next = 0
    else if (key === "End") next = items.length - 1
    else return false
    items[next]?.focus()
    return true
}

// Left and Right (plus Home and End) step through a row of tabs, wrapping at the ends.
export function nextTabIndex(current: number, count: number, key: string): number | null {
    if (count <= 0) return null
    if (key === "ArrowRight") return (current + 1) % count
    if (key === "ArrowLeft") return (current - 1 + count) % count
    if (key === "Home") return 0
    if (key === "End") return count - 1
    return null
}
