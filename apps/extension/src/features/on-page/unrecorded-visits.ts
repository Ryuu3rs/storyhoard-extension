import { seriesSlugKey } from "@amr/source-engine"
import { chapterUrlWithoutPage } from "../../core/chapter-urls"
import { db, type LibraryManga } from "../../core/db/database"
import { detectedPageFor, DETECTED_SOURCE_PREFIX, isDetectedSourceId, onSourceDomain } from "../sources"

// The chapter each tab is on, one visit for as long as the tab stays on that page: a page turn or a fragment the
// reader rewrites is the same visit. `recorded` is set once the library has it. When a site is added or turned on, a
// visit nothing recorded is recorded then. A removal of its title since the page was opened, here or on another
// device, sets `titleRemoved`: the visit can still move a title that is in the library forward, but never add it.
//
// The worker stops long before a chapter is read, so visits are kept in storage.session, which stays in memory and goes
// with the browser, until the tab leaves the page or closes. A tab without a mark counts as recorded: a lost mark loses
// the visit and never adds a title. Callers keep nothing for private windows.
type Visit = { page: string; at: number; recorded: boolean; titleRemoved?: true }
const STORE_KEY = "openChapterPages"

let loaded: Promise<Map<number, Visit>> | undefined
let saving: Promise<unknown> = Promise.resolve()

// A tab changing page or closing, taken as it happens: a worker that starts slowly handles a page late, when the tab
// may have moved on. The order is counted, as the clock can be set back.
type TabChange = { at: number; order: number }
let changes = 0
export const tabChange = (): TabChange => ({ at: Date.now(), order: ++changes })
const lastChange = new Map<number, number>()
function isOutdated(tabId: number, { order }: TabChange): boolean {
    if (order < (lastChange.get(tabId) ?? 0)) return true
    lastChange.set(tabId, order)
    return false
}

// Only the path says which chapter a page is (detectedPageFor reads nothing else), so the query and the fragment,
// which can carry a token, are never kept.
function pageOf(url: string): string {
    const { origin, pathname } = new URL(chapterUrlWithoutPage(url))
    return origin + pathname
}

function visits(): Promise<Map<number, Visit>> {
    loaded ??= load()
    return loaded
}

async function load(): Promise<Map<number, Visit>> {
    try {
        const stored = (await browser.storage?.session?.get(STORE_KEY))?.[STORE_KEY]
        return new Map(Array.isArray(stored) ? (stored as [number, Visit][]) : [])
    } catch {
        return new Map()
    }
}

// A record that cannot be brought up to date is dropped: an old one could still let a removed title be added.
function save(held: Map<number, Visit>): Promise<unknown> {
    saving = saving
        .then(() => browser.storage?.session?.set({ [STORE_KEY]: [...held] }))
        .catch(() => browser.storage?.session?.remove(STORE_KEY))
        .catch(() => undefined)
    return saving
}

export async function noteVisit(tabId: number, url: string, recorded: boolean, change = tabChange()): Promise<void> {
    if (isOutdated(tabId, change)) return
    const held = await visits()
    const page = pageOf(url)
    const visit = held.get(tabId)
    if (visit?.page === page) {
        if (visit.recorded || !recorded) return
        visit.recorded = true
    } else held.set(tabId, { page, at: change.at, recorded })
    void save(held)
}

export async function forgetVisit(tabId: number, change = tabChange()): Promise<void> {
    if (isOutdated(tabId, change)) return
    const held = await visits()
    if (held.delete(tabId)) void save(held)
}

// Hands this page's visit to the one caller that records it. What it returns says, whenever it is asked, whether the
// visit may add its title: a removal can still land before the visit is written. Undefined when it is recorded
// already.
export async function takeVisit(tabId: number, url: string): Promise<(() => boolean) | undefined> {
    const held = await visits()
    const visit = held.get(tabId)
    if (!visit || visit.recorded || visit.page !== pageOf(url)) return undefined
    visit.recorded = true
    void save(held)
    return () => !visit.titleRemoved
}

export type RemovedTitle = { id: string } & {
    [field in "sourceId" | "sourceMangaId" | "mangaUrl" | "sourceUrl" | "lastReadChapterUrl"]?:
        | LibraryManga[field]
        | null
        | undefined
}

// Titles leave the library, at `at`: pages of them opened before then no longer add them. An open page without a mark
// of its own counts as opened before. Settles once that is stored, so a worker stopped after the removal still knows.
export async function noteTitlesRemoved(titles: readonly RemovedTitle[], at = Date.now()): Promise<void> {
    if (titles.length === 0) return
    const held = await visits()
    const before = new Map(held)
    const open = new Map(held)
    for (const { id, url, incognito } of await openTabs()) {
        if (id === undefined || !url || incognito || !detectedPageFor(url)) continue
        if (held.get(id)?.page !== pageOf(url)) open.set(id, { page: pageOf(url), at: 0, recorded: true })
    }
    let bySlug: Map<string, RemovedTitle[]> | undefined
    let changed = false
    for (const [tabId, visit] of open) {
        const page = visit.titleRemoved || visit.at > at ? undefined : detectedPageFor(visit.page)
        if (!page) continue
        bySlug ??= titlesBySlug(titles)
        for (const title of bySlug.get(seriesSlugKey(page.sourceMangaId)) ?? []) {
            if (!(await isOnSite(title, new URL(visit.page).hostname))) continue
            visit.titleRemoved = true
            // The tab may have been noted, moved on or closed since.
            const now = held.get(tabId)
            if (now?.page === visit.page) now.titleRemoved = true
            else if (now === before.get(tabId)) held.set(tabId, visit)
            changed = true
            break
        }
    }
    if (changed) await save(held)
}

async function openTabs() {
    try {
        return await browser.tabs.query({})
    } catch {
        return []
    }
}

const addressesOf = (title: RemovedTitle): URL[] =>
    [title.mangaUrl, title.sourceUrl, title.lastReadChapterUrl].flatMap(address =>
        address && URL.canParse(address) ? [new URL(address)] : []
    )

// Whatever the title's id says, any address it had can name the series: a site can change the id it gives one.
function titlesBySlug(titles: readonly RemovedTitle[]): Map<string, RemovedTitle[]> {
    const bySlug = new Map<string, RemovedTitle[]>()
    for (const title of titles) {
        const names = [
            title.id.split(":manga:")[1],
            title.sourceMangaId,
            ...addressesOf(title).flatMap(address => address.pathname.split("/"))
        ]
        for (const slug of new Set(names.flatMap(name => (name ? [seriesSlugKey(name)] : [])))) {
            const named = bySlug.get(slug)
            if (named) named.push(title)
            else bySlug.set(slug, [title])
        }
    }
    return bySlug
}

// A site the user added has its host as its id, and a detected one "detected:" and its host. A title that names no
// site at all counts as on this one: losing a visit is better than bringing a removed title back.
async function isOnSite(title: RemovedTitle, host: string): Promise<boolean> {
    const hosts = addressesOf(title).map(address => address.hostname)
    for (const sourceId of new Set([title.id.split(":manga:")[0]!, title.sourceId ?? ""])) {
        const named = isDetectedSourceId(sourceId) ? sourceId.slice(DETECTED_SOURCE_PREFIX.length) : sourceId
        if (named.includes(".")) hosts.push(named)
        const profile = (await db.archProfiles.get(sourceId))?.profile as { domains?: unknown } | undefined
        if (Array.isArray(profile?.domains)) hosts.push(...profile.domains.filter(domain => typeof domain === "string"))
    }
    return hosts.length === 0 || onSourceDomain(host, hosts)
}
