import { seriesSlugKey } from "@amr/source-engine"
import { chapterUrlWithoutPage } from "../../core/chapter-urls"
import { db, type LibraryManga } from "../../core/db/database"
import { detectedPageFor, DETECTED_SOURCE_PREFIX, isDetectedSourceId, onSourceDomain } from "../sources"

// The chapter each tab is on, one visit for as long as the tab stays on that page: a page turn or a fragment the
// reader rewrites is the same visit. `recorded` is set once the library has it. When a site is added or turned on, a
// visit nothing recorded is recorded then. A removal of its title since the page was opened, here or on another
// device, sets `titleRemoved`: the visit can still move a title that is in the library forward, but never add it.
//
// Visits are held in memory only, and one lost when the worker stops is not recorded. What must outlast the worker is
// a removal, or the page's next fragment would count as a new visit: storage.session holds the tab and page of those,
// until the tab leaves the page or closes. Callers keep nothing for private windows.
type Visit = { page: string; at: number; recorded: boolean; titleRemoved?: true }
const STORE_KEY = "removedTitlePages"

let loaded: Promise<Map<number, Visit>> | undefined
let saving: Promise<unknown> = Promise.resolve()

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
        const pages = Array.isArray(stored) ? (stored as [number, string][]) : []
        return new Map(pages.map(([tabId, page]) => [tabId, { page, at: 0, recorded: true, titleRemoved: true }]))
    } catch {
        return new Map()
    }
}

function save(held: Map<number, Visit>): void {
    const pages = [...held].flatMap(([tabId, { page, titleRemoved }]) => (titleRemoved ? [[tabId, page]] : []))
    saving = saving.then(() => browser.storage?.session?.set({ [STORE_KEY]: pages })).catch(() => undefined)
}

export async function noteVisit(tabId: number, url: string, recorded: boolean): Promise<void> {
    const held = await visits()
    const page = pageOf(url)
    const visit = held.get(tabId)
    if (visit?.page === page) {
        visit.recorded ||= recorded
        return
    }
    held.set(tabId, { page, at: Date.now(), recorded })
    if (visit?.titleRemoved) save(held)
}

export async function forgetVisit(tabId: number): Promise<void> {
    const held = await visits()
    const visit = held.get(tabId)
    held.delete(tabId)
    if (visit?.titleRemoved) save(held)
}

// Hands this page's visit to the one caller that records it. What it returns says, whenever it is asked, whether the
// visit may add its title: a removal can still land before the visit is written. Undefined when it is recorded
// already.
export async function takeVisit(tabId: number, url: string): Promise<(() => boolean) | undefined> {
    const visit = (await visits()).get(tabId)
    if (!visit || visit.recorded || visit.page !== pageOf(url)) return undefined
    visit.recorded = true
    return () => !visit.titleRemoved
}

export type RemovedTitle = { id: string } & {
    [field in "sourceId" | "sourceMangaId" | "mangaUrl" | "sourceUrl" | "lastReadChapterUrl"]?:
        | LibraryManga[field]
        | null
        | undefined
}

// Titles leave the library, at `at`: pages of them opened before then no longer add them. An open page whose visit
// was lost with the worker counts as opened before.
export async function noteTitlesRemoved(titles: readonly RemovedTitle[], at = Date.now()): Promise<void> {
    if (titles.length === 0) return
    const held = await visits()
    const open = new Map(held)
    for (const { id, url, incognito } of await openTabs()) {
        if (id === undefined || !url || incognito || held.has(id) || !detectedPageFor(url)) continue
        open.set(id, { page: pageOf(url), at: 0, recorded: true })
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
            if (!held.has(tabId)) held.set(tabId, visit)
            changed = true
            break
        }
    }
    if (changed) save(held)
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
