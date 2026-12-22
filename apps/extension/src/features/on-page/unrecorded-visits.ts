import { chapterUrlWithoutPage } from "../../core/chapter-urls"
import { detectedPageFor } from "../sources"

// The chapter each tab opened while nothing read its site, and whether the visit was kept since (as a detected
// title). When the site is added or turned on, only a visit not kept yet is recorded: a kept one may belong to a title
// the reader has removed since. Held in storage.session too, because the worker is often stopped between opening the
// page and adding the site.
type Visit = { page: string; kept: boolean }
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

export async function noteUnrecordedVisit(tabId: number, url: string): Promise<void> {
    const held = await visits()
    const page = pageOf(url)
    if (held.get(tabId)?.page === page) return
    held.set(tabId, { page, kept: false })
    save(held)
}

export async function forgetVisit(tabId: number): Promise<void> {
    const held = await visits()
    if (held.delete(tabId)) save(held)
}

// The reader removed these titles: a chapter of one that was opened before is not a reason to add it again.
export async function forgetVisitsOf(mangaIds: readonly string[]): Promise<void> {
    const held = await visits()
    const removed = mangaIds.map(id => id.toLowerCase())
    const gone = [...held].filter(([, { page }]) => {
        const slug = detectedPageFor(page)?.sourceMangaId.toLowerCase()
        return slug !== undefined && removed.some(id => id.endsWith(`:manga:${slug}`))
    })
    for (const [tabId] of gone) held.delete(tabId)
    if (gone.length > 0) save(held)
}

// Marks this page of the tab as kept. True only for the call that did, so a visit is recorded once.
export async function keepVisit(tabId: number, url: string): Promise<boolean> {
    const held = await visits()
    const visit = held.get(tabId)
    if (!visit || visit.kept || visit.page !== pageOf(url)) return false
    held.set(tabId, { ...visit, kept: true })
    save(held)
    return true
}
