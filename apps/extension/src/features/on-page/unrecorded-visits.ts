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
// Without `url` the tab closed or is private.
type TabChange = { at: number; order: number }
let changes = 0
// The last change of each tab, and the page it is on. `arrived` is when it came there from another page this worker
// knows of. `removedOn` is a page a removal found it on, maybe before the browser told of the tab going there. `was` is
// its number in an older list, for a tab whose page is known only from that.
type LastChange = {
    order: number
    page?: string | undefined
    arrived?: number | undefined
    removedOn?: string | undefined
    was?: number | undefined
}
const lastChange = new Map<number, LastChange>()
export function tabChange(tabId: number, url?: string): TabChange {
    const change = { at: Date.now(), order: ++changes }
    const page = url && detectedPageFor(url) ? pageOf(url) : undefined
    const { was, removedOn, ...last }: Partial<LastChange> = lastChange.get(tabId) ?? { page }
    const known = was === undefined && removedOn !== page
    const arrived = last.page === page ? last.arrived : known ? change.at : undefined
    lastChange.set(tabId, { order: change.order, page, arrived, removedOn })
    return change
}
const isOutdated = (tabId: number, { order }: TabChange): boolean => order < (lastChange.get(tabId)?.order ?? 0)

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

export async function noteVisit(
    tabId: number,
    url: string,
    recorded: boolean,
    change = tabChange(tabId, url)
): Promise<void> {
    if (isOutdated(tabId, change)) return
    const held = await visits()
    const page = pageOf(url)
    const visit = held.get(tabId)
    if (visit?.page === page && !cameBackSince(tabId, visit)) {
        if (visit.recorded || !recorded) return
        visit.recorded = true
    } else held.set(tabId, { page, at: lastChange.get(tabId)?.arrived ?? change.at, recorded })
    void save(held)
}

// The tab left the visit's page and came back, or went on, before the worker handled either.
const cameBackSince = (tabId: number, { at }: Visit): boolean => (lastChange.get(tabId)?.arrived ?? 0) > at

// The browser gave a tab another number: what is known of it goes along.
export async function moveVisit(tabId: number, was: number): Promise<void> {
    const last = lastChange.get(was)
    const { order } = tabChange(was)
    lastChange.set(tabId, { ...last, order, was: last?.page ? undefined : (last?.was ?? was) })
    const held = await visits()
    const visit = held.get(was)
    if (!visit) return
    held.delete(was)
    if (!held.has(tabId)) held.set(tabId, visit)
    void save(held)
}

export async function forgetVisit(tabId: number, change = tabChange(tabId)): Promise<void> {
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
// Removals that follow each other share one `listing`.
export async function noteTitlesRemoved(
    titles: readonly RemovedTitle[],
    at = Date.now(),
    listing = tabListing()
): Promise<void> {
    if (titles.length === 0) return
    const held = await visits()
    const pages = await openPages(listing)
    const before = new Map(held)
    const open = [...held]
    for (const [id, page] of pages) {
        if (held.get(id)?.page !== page) open.push([id, { page, at: 0, recorded: true }])
    }
    let bySlug: Map<string, RemovedTitle[]> | undefined
    let changed = false
    for (const [tabId, visit] of open) {
        if (visit.at > at || (visit.titleRemoved && !cameBackSince(tabId, visit))) continue
        bySlug ??= titlesBySlug(titles)
        for (const title of bySlug.get(seriesOn(visit.page, listing)) ?? []) {
            if (!(await isOnSite(title, new URL(visit.page).hostname))) continue
            visit.titleRemoved = true
            const last = lastChange.get(tabId) ?? { order: 0 }
            const arrived = (last.arrived ?? 0) > at ? last.arrived : undefined
            lastChange.set(tabId, { ...last, arrived, removedOn: visit.page })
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

// The chapter pages open in tabs, asked of the browser once. What tabs do after that is taken from `lastChange`, which
// has it as soon as the browser tells, also while a worker that starts slowly has not handled it yet. Told while the
// browser answers, a change may be older or newer than the list, so the tab counts as open on both pages.
type TabListing = {
    tabs?: Promise<{ asked: number; answered: number; pages: Map<number, string> } | undefined> | undefined
    series: Map<string, string>
}
export const tabListing = (): TabListing => ({ series: new Map() })

async function openPages(listing: TabListing): Promise<[number, string][]> {
    const listed = await (listing.tabs ??= listTabs())
    if (!listed) listing.tabs = undefined
    const { asked, answered, pages } = listed ?? { asked: 0, answered: 0, pages: new Map<number, string>() }
    const open = [...pages].filter(([tabId]) => (lastChange.get(tabId)?.order ?? 0) <= answered)
    for (const [tabId, { order, page, was }] of lastChange) {
        const now = page ?? (was === undefined ? undefined : pages.get(was))
        if (order > asked && now) open.push([tabId, now])
    }
    return open
}

async function listTabs() {
    const asked = changes
    try {
        const tabs = await browser.tabs.query({})
        const answered = changes
        const pages = new Map<number, string>()
        for (const { id, url, incognito } of tabs) {
            if (id !== undefined && url && !incognito && detectedPageFor(url)) pages.set(id, pageOf(url))
        }
        return { asked, answered, pages }
    } catch {
        return undefined
    }
}

function seriesOn(page: string, { series }: TabListing): string {
    let slug = series.get(page)
    if (slug === undefined) {
        slug = seriesSlugKey(detectedPageFor(page)?.sourceMangaId ?? "")
        series.set(page, slug)
    }
    return slug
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
