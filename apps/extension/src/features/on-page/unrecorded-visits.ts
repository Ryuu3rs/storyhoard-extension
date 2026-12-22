import { seriesSlugKey } from "@amr/source-engine"
import { chapterUrlWithoutPage } from "../../core/chapter-urls"
import { db, type LibraryManga } from "../../core/db/database"
import { detectedPageFor, isDetectedSourceId, onSourceDomain, DETECTED_SOURCE_PREFIX } from "../sources"

// The chapter each tab is on, one visit for as long as the tab stays on that page: a page turn or a fragment the
// reader rewrites is the same visit. `recorded` is set once the library has it. When a site is added or turned on, a
// visit nothing recorded is recorded then. A removal of its title since the page was opened, here or on another
// device, sets `titleRemoved`: the visit can still move a title that is in the library forward, but never add it.
// Held in storage.session too, because the worker is often stopped between opening the page and adding the site.
type Visit = { page: string; at: number; recorded: boolean; titleRemoved?: true }
const STORE_KEY = "unrecordedVisits"

let loaded: Promise<Map<number, Visit>> | undefined
let saving: Promise<unknown> = Promise.resolve()

// Which page an address is: origin, path and query. The #fragment only counts for "#/..." routing, so a
// reader that rewrites the fragment as the user scrolls is still one page, while ?ch=5 and ?ch=6 are two.
export function pageKey(url: URL): string {
    return url.origin + url.pathname + url.search + (url.hash.startsWith("#/") ? url.hash : "")
}

const pageOf = (url: string): string => pageKey(new URL(chapterUrlWithoutPage(url)))

function visits(): Promise<Map<number, Visit>> {
    loaded ??= load()
    return loaded
}

async function load(): Promise<Map<number, Visit>> {
    try {
        const stored = (await browser.storage?.session?.get(STORE_KEY))?.[STORE_KEY]
        return new Map(Array.isArray(stored) ? stored : [])
    } catch {
        return new Map()
    }
}

function save(held: Map<number, Visit>): void {
    const entries = [...held]
    saving = saving.then(() => browser.storage?.session?.set({ [STORE_KEY]: entries })).catch(() => undefined)
}

export async function noteVisit(tabId: number, url: string, recorded: boolean): Promise<void> {
    const held = await visits()
    const page = pageOf(url)
    const visit = held.get(tabId)
    if (visit?.page === page) {
        if (!recorded || visit.recorded) return
        held.set(tabId, { ...visit, recorded })
    } else {
        held.set(tabId, { page, at: Date.now(), recorded })
    }
    save(held)
}

export async function forgetVisit(tabId: number): Promise<void> {
    const held = await visits()
    if (held.delete(tabId)) save(held)
}

// Hands this page's visit to the one caller that records it, and says whether it may add its title. Undefined when
// it is recorded already.
export async function takeVisit(tabId: number, url: string): Promise<{ mayAdd: boolean } | undefined> {
    const held = await visits()
    const visit = held.get(tabId)
    if (!visit || visit.recorded || visit.page !== pageOf(url)) return undefined
    held.set(tabId, { ...visit, recorded: true })
    save(held)
    return { mayAdd: !visit.titleRemoved }
}

export type RemovedTitle = { id: string } & {
    [field in "sourceId" | "sourceMangaId" | "mangaUrl" | "sourceUrl" | "lastReadChapterUrl"]?:
        | LibraryManga[field]
        | null
        | undefined
}

// Titles left the library, at `at`: pages of them opened before then no longer add them.
export async function noteTitlesRemoved(titles: readonly RemovedTitle[], at = Date.now()): Promise<void> {
    const held = await visits()
    let changed = false
    for (const [tabId, { page, at: openedAt, titleRemoved }] of [...held]) {
        const open = titleRemoved || openedAt > at ? undefined : detectedPageFor(page)
        if (!open) continue
        const slug = seriesSlugKey(open.sourceMangaId)
        for (const title of titles) {
            if (!namesSeries(title, slug) || !(await isOnSite(title, new URL(page).hostname, open.sourceId))) continue
            const visit = held.get(tabId)
            if (visit?.page === page) held.set(tabId, { ...visit, titleRemoved: true })
            changed = true
            break
        }
    }
    if (changed) save(held)
}

const addressesOf = (title: RemovedTitle): URL[] =>
    [title.mangaUrl, title.sourceUrl, title.lastReadChapterUrl].flatMap(address =>
        address && URL.canParse(address) ? [new URL(address)] : []
    )

// Whatever the title's id says, any address it had can name the series: a site can change the id it gives one.
function namesSeries(title: RemovedTitle, slug: string): boolean {
    const names = [
        title.id.split(":manga:")[1],
        title.sourceMangaId,
        ...addressesOf(title).flatMap(address => address.pathname.split("/"))
    ]
    return names.some(name => !!name && seriesSlugKey(name) === slug)
}

// A title that names no site counts as on this one: losing a visit is better than bringing a removed title back.
async function isOnSite(title: RemovedTitle, host: string, detectedSourceId: string): Promise<boolean> {
    const sourceId = title.sourceId ?? title.id.split(":manga:")[0]!
    if ((isDetectedSourceId(sourceId) ? sourceId : DETECTED_SOURCE_PREFIX + sourceId) === detectedSourceId) return true
    const profile = (await db.archProfiles.get(sourceId))?.profile as { domains?: unknown } | undefined
    const domains = Array.isArray(profile?.domains) ? profile.domains.filter(domain => typeof domain === "string") : []
    const hosts = [...addressesOf(title).map(address => address.hostname), ...domains]
    return hosts.length === 0 || onSourceDomain(host, hosts)
}
