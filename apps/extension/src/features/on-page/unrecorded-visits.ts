import { seriesSlugKey } from "@amr/source-engine"
import { chapterUrlWithoutPage } from "../../core/chapter-urls"
import { db, type LibraryManga } from "../../core/db/database"
import { userSourcesReady } from "../../background/user-sources-ready"
import {
    detectedPageFor,
    DETECTED_SOURCE_PREFIX,
    findSource,
    isDetectedSourceId,
    onSourceDomain,
    readingSourceFor
} from "../sources"

// The chapter each tab is on, one visit for as long as the tab stays on that page: a page turn, a reload or a fragment
// the reader rewrites is the same visit. `recorded` is set once the library has it. When a site is added or turned on, a
// visit nothing recorded is recorded then.
//
// A visit may add its title until this device hears that the title was removed, here or on another device, which sets
// `titleRemoved`: from then on the visit can still move a title that is in the library forward, but never add it.
// `order` is where the visit came in what this worker heard, 0 for one from before it started. Only that order counts:
// a clock can be set back, and another device has its own.
//
// The worker stops long before a chapter is read, so visits are kept in storage.session, which stays in memory and goes
// with the browser, until the tab leaves the page or closes. A tab without a mark counts as recorded: a lost mark loses
// the visit and never adds a title. Callers keep nothing for private windows.
type Visit = { page: string; order: number; recorded: boolean; titleRemoved?: true }
const STORE_KEY = "openChapterPages"

// Whether a visit may add its title. It is asked again as the title is written, as a removal can still land until then.
type MayAdd = () => boolean
const mayAddOn =
    (visit: Visit): MayAdd =>
    () =>
        !visit.titleRemoved

let loaded: Promise<Map<number, Visit>> | undefined
let saving: Promise<unknown> = Promise.resolve()

// A tab changing page or closing, taken as it happens: a worker that starts slowly handles a page late, when the tab
// may have moved on. `since` is the change that brought the tab to this page. Without `page` the tab closed, is private
// or shows no chapter.
type TabChange = { order: number; since: number; page: string | undefined }
let changes = 0
let lastRemoval = 0
const lastChange = new Map<number, TabChange>()
export function tabChange(tabId: number, url?: string): TabChange {
    const page = url && isChapterPage(url) ? pageOf(url) : undefined
    const last = lastChange.get(tabId)
    const order = ++changes
    const change = { order, since: page && last?.page === page ? last.since : order, page }
    lastChange.set(tabId, change)
    return change
}
const isOutdated = (tabId: number, { order }: TabChange): boolean => order < (lastChange.get(tabId)?.order ?? 0)

// A page no visit is kept for cannot be told apart from others, so any removal since then counts.
const mayAddSince =
    ({ since }: TabChange): MayAdd =>
    () =>
        since > lastRemoval

// The source that records this page as a chapter, on its own address or its www twin.
export function chapterSourceOf(rawUrl: string): ReturnType<typeof readingSourceFor> {
    try {
        const url = new URL(rawUrl)
        const source = findSource(url)
        if (!source) return readingSourceFor(new URL(chapterUrlWithoutPage(rawUrl)))
        return source.match(url) === "chapter" ? source : undefined
    } catch {
        return undefined
    }
}

export const isChapterPage = (url: string): boolean => Boolean(detectedPageFor(url) ?? chapterSourceOf(url))

// The path says which chapter a page is, so the query and the fragment, which can carry a token, are never kept.
function pageOf(url: string): string {
    const { origin, pathname } = new URL(chapterUrlWithoutPage(url))
    return origin + pathname
}

function visits(): Promise<Map<number, Visit>> {
    loaded ??= load()
    return loaded
}

// Called as the worker starts, before it hears of any page.
export function startVisits(): Promise<unknown> {
    loaded = load(true)
    return loaded
}

// The first worker since the browser started finds the tabs the browser restored. Their chapters were opened before, and
// nothing says which titles were removed since, so they add none.
async function load(atStart = false): Promise<Map<number, Visit>> {
    try {
        const stored = (await browser.storage?.session?.get(STORE_KEY))?.[STORE_KEY]
        if (Array.isArray(stored)) {
            return new Map((stored as [number, Visit][]).map(([id, visit]) => [id, { ...visit, order: 0 }]))
        }
        if (atStart) {
            // The added sites say which pages are chapters.
            await userSourcesReady()
            const restored = new Map<number, Visit>()
            for (const [id, page] of (await listTabs())?.pages ?? []) {
                restored.set(id, { page, order: 0, recorded: true, titleRemoved: true })
            }
            void save(restored)
            return restored
        }
    } catch {
        // Nothing is kept.
    }
    return new Map()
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
): Promise<MayAdd> {
    if (isOutdated(tabId, change)) return mayAddSince(change)
    const held = await visits()
    const page = pageOf(url)
    let visit = held.get(tabId)
    if (visit?.page !== page) {
        visit = { page, order: change.since, recorded }
        held.set(tabId, visit)
    } else {
        if (visit.recorded || !recorded) return mayAddOn(visit)
        visit.recorded = true
    }
    void save(held)
    return mayAddOn(visit)
}

export async function forgetVisit(tabId: number, change = tabChange(tabId)): Promise<MayAdd> {
    if (!isOutdated(tabId, change)) {
        const held = await visits()
        if (held.delete(tabId)) void save(held)
    }
    return mayAddSince(change)
}

// The browser put another tab in the place of one, with the same visit until its page says otherwise.
export async function moveVisit(from: number, to: number): Promise<void> {
    const last = lastChange.get(from)
    if (last) lastChange.set(to, { ...last, order: ++changes })
    tabChange(from)
    const held = await visits()
    const visit = held.get(from)
    if (!visit) return
    held.delete(from)
    held.set(to, visit)
    void save(held)
}

// Hands this page's visit to the one caller that records it. Undefined when it is recorded already. A caller that has
// to wait gives its `turn`: until then the visit stays open, for another caller or for the next worker.
export async function takeVisit(tabId: number, url: string, turn?: Promise<void>): Promise<MayAdd | undefined> {
    const held = await visits()
    const visit = held.get(tabId)
    if (!visit || visit.recorded || visit.page !== pageOf(url)) return undefined
    if (turn) {
        await turn
        if (visit.recorded) return undefined
    }
    visit.recorded = true
    void save(held)
    return mayAddOn(visit)
}

// What the visit in this tab may do, whoever records it.
export async function visitMayAdd(tabId: number | undefined, url: string): Promise<MayAdd> {
    const visit = tabId === undefined ? undefined : (await visits()).get(tabId)
    return visit?.page === pageOf(url) ? mayAddOn(visit) : () => true
}

export type RemovedTitle = { id: string } & {
    [field in "sourceId" | "sourceMangaId" | "mangaUrl" | "sourceUrl" | "lastReadChapterUrl"]?:
        | LibraryManga[field]
        | null
        | undefined
}

// Titles leave the library: pages of them this device heard of before no longer add them. Settles once that is stored,
// so a worker stopped after the removal still knows. Removals that follow each other share one `listing`. `isEcho` says
// that this device made the removal itself and noted it then, and is asked only when a page would lose its right.
export async function noteTitlesRemoved(
    titles: readonly RemovedTitle[],
    listing = tabListing(),
    isEcho?: () => Promise<boolean>
): Promise<void> {
    if (titles.length === 0) return
    const heard = (lastRemoval = ++changes)
    const held = await visits()
    const pages = await openPages(listing)
    const before = new Map(held)
    const open = new Map(held)
    for (const [id, page] of pages) {
        if (held.get(id)?.page === page) continue
        // A page the browser listed before its change was heard counts as opened before.
        const change = lastChange.get(id)
        open.set(id, { page, order: change?.page === page ? change.since : 0, recorded: true })
    }
    let isOneOf: ReturnType<typeof matcherFor> | undefined
    let changed = false
    for (const [tabId, visit] of open) {
        if (visit.titleRemoved || visit.order > heard) continue
        isOneOf ??= matcherFor(titles)
        if (!(await isOneOf(visit.page, listing))) continue
        if (await isEcho?.()) break
        visit.titleRemoved = true
        // The tab may have been noted, moved on or closed since.
        const now = held.get(tabId)
        if (now?.page === visit.page) now.titleRemoved = true
        else if (now === before.get(tabId)) held.set(tabId, visit)
        changed = true
    }
    if (changed) await save(held)
}

// The chapter pages open in tabs, asked of the browser once. What tabs do after that is taken from `lastChange`, which
// has it as soon as the browser tells, also while a worker that starts slowly has not handled it yet.
type PageSeries = { slug: string; storedOn: string[] }
type TabListing = {
    tabs?: Promise<{ order: number; pages: Map<number, string> } | undefined> | undefined
    series: Map<string, PageSeries>
}
export const tabListing = (): TabListing => ({ series: new Map() })

async function openPages(listing: TabListing): Promise<Map<number, string>> {
    const listed = await (listing.tabs ??= listTabs())
    if (!listed) listing.tabs = undefined
    const pages = new Map(listed?.pages)
    for (const [tabId, { order, page }] of lastChange) {
        if (order <= (listed?.order ?? 0)) continue
        if (page) pages.set(tabId, page)
        else pages.delete(tabId)
    }
    return pages
}

async function listTabs() {
    try {
        const tabs = await browser.tabs.query({})
        const order = changes
        const pages = new Map<number, string>()
        for (const { id, url, incognito } of tabs) {
            if (id !== undefined && url && !incognito && isChapterPage(url)) pages.set(id, pageOf(url))
        }
        return { order, pages }
    } catch {
        return undefined
    }
}

// The series a page's address names, and the titles that hold the page as a chapter: some sites name only the chapter.
async function seriesOn(page: string, { series }: TabListing): Promise<PageSeries> {
    let found = series.get(page)
    if (!found) {
        const url = new URL(page)
        const slug = detectedPageFor(page)?.sourceMangaId ?? findSource(url)?.parseMangaUrl?.(url)?.sourceMangaId
        const rows = await db.chapters.where("url").equals(page).or("url").startsWith(`${page}?`).toArray()
        found = { slug: slug ? seriesSlugKey(slug) : "", storedOn: rows.map(row => row.mangaId) }
        series.set(page, found)
    }
    return found
}

function matcherFor(titles: readonly RemovedTitle[]): (page: string, listing: TabListing) => Promise<boolean> {
    const ids = new Set(titles.map(title => title.id))
    const bySlug = titlesBySlug(titles)
    return async (page, listing) => {
        const { slug, storedOn } = await seriesOn(page, listing)
        if (storedOn.some(id => ids.has(id))) return true
        for (const title of (slug && bySlug.get(slug)) || []) {
            if (await isOnSite(title, new URL(page).hostname)) return true
        }
        return false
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
