import {
    chapterOfPage,
    deriveChapterShape,
    firstPagesOf,
    isBehindSeries,
    isPieceOfSeries,
    seriesSlugKey
} from "@amr/source-engine"
import { chapterBehindPath, chapterUrlWithoutPage, isVisitRow } from "../../core/chapter-urls"
import { db, type LibraryManga } from "../../core/db/database"
import { doing } from "../../core/doing"
import { userSourcesReady } from "../../background/user-sources-ready"
import {
    detectedPageFor,
    DETECTED_SOURCE_PREFIX,
    findSource,
    isDetectedSourceId,
    MAX_PATH_LENGTH,
    onSourceDomain,
    readingSourceFor,
    sourceAddressFor
} from "../sources"

// The chapter each tab is on, one visit for as long as the tab stays on that page: a page turn, a reload or a fragment
// the reader rewrites is the same visit. `recorded` is set once the library has it. When a site is added or turned on, a
// visit nothing recorded is recorded then.
//
// A visit may add its title until this device hears that the title was removed, here or on another device, which sets
// `titleRemoved`: from then on the visit can still move a title that is in the library forward, but never add it.
// Nothing else takes that right: a page nobody knows the history of is recorded. `order` is where the visit came in what
// this worker heard, 0 for one from before it started. Only that order counts: a clock can be set back, and another
// device has its own. The next page of the same chapter is a visit of its own with no more rights than the one before. By
// some addresses only the page or its site can tell whether it is one: `titleRemoved` is "if a page" then.
//
// The worker stops long before a chapter is read, so visits are kept in storage.session, which stays in memory and goes
// with the browser, until the tab leaves the page or closes. A tab without a mark counts as recorded.
//
// Which of the pages open now lost their title is also kept in storage.local: a browser that starts again, or an update
// of the extension, finds the same tabs open and session storage empty.
export type Visit = { page: string; order: number; recorded: boolean; titleRemoved?: true | "if a page" }
const STORE_KEY = "openChapterPages"
const REMOVED_KEY = "openPagesOfRemovedTitles"

// Whether a visit may add its title. It is asked again as the title is written, as a removal can still land until then.
// `isPage`: whether the page shown is one of a chapter, from a caller that has read it.
export type MayAdd = { (isPage?: boolean): boolean; visit: Visit }
const mayAddOn = (visit: Visit): MayAdd => {
    const mayAdd = (isPage?: boolean) => {
        const lost = titleRemovedOf(visit)
        return !lost || (lost !== true && !(isPage ?? isPageOnItsSite(visit.page)))
    }
    return Object.assign(mayAdd, { visit })
}

// The visits stored for each tab, once they are read.
let held: Map<number, Visit> | undefined
let loaded: Promise<Map<number, Visit>> | undefined
let saving: Promise<unknown> = Promise.resolve()
let savedRemoved: string | undefined

// A tab changing page or closing, taken as it happens: a worker that starts slowly handles a page late, when the tab
// may have moved on. Without `visit` the tab closed, is private or shows no chapter of a site.
export type TabChange = { order: number; visit: Visit | undefined }
let changes = 0
// `listed` is the page a list of the open tabs has for it, when the browser told of the change while it made that list:
// either can be the newer one, so the tab counts as open on both.
const lastChange = new Map<number, TabChange & { listed?: Visit }>()
// The first page this worker heard of in each tab, which can be the one the tab was on before.
const firstHeard = new Map<number, Visit>()
// The page of the same chapter that a visit was turned from, whose title can still be found removed.
const turnedFrom = new WeakMap<Visit, Visit>()

// Nothing is kept of a tab in a private window: only the caller has its visit.
export function tabChange(tabId: number, url?: string, isPrivate = false): TabChange {
    const order = ++changes
    const last = lastChange.get(tabId)
    const from = last ? last.visit : held?.get(tabId)
    const page = url && /^https?:/.test(url) ? pageOf(url) : undefined
    let visit = page === undefined ? undefined : [from, last?.listed].find(known => known?.page === page)
    if (page !== undefined && !visit) {
        visit = turnedTo(from, turnedTo(last?.listed, { page, order, recorded: false }))
        if (!last && !isPrivate) firstHeard.set(tabId, visit)
    }
    lastChange.set(tabId, { order, visit: isPrivate ? undefined : visit })
    return { order, visit }
}
const isOutdated = (tabId: number, { order }: TabChange): boolean => order < (lastChange.get(tabId)?.order ?? 0)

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

// The path says which chapter a page is, on some sites together with the query. That one can carry a token, so only a
// digest of what tells chapters apart is kept, and nothing of the fragment, which readers rewrite as the user scrolls.
function pageOf(url: string): string {
    const page = new URL(chapterUrlWithoutPage(url))
    page.hash = ""
    const chapter = chapterBehindPath(page)
    return page.origin + page.pathname + (chapter && `?${digestOf(chapter)}`)
}

// The chapter a page is in, by its address, and the addresses of its first page when it can be a later one. `isSure` is
// false for one that can also be a chapter of a series with a number as its name (see chapterOfPage).
function chapterOf(page: string): { chapter: string; first: string[]; isSure: boolean } {
    const { origin, pathname, search } = new URL(page)
    const path = pathname.replace(/\/+$/, "")
    const pages = path.length > MAX_PATH_LENGTH ? [] : firstPagesOf(path)
    const series = deriveChapterShape(pages[1] ?? "")?.slug
    const isSure = !series || !chapterOfPage(path)
    const isPage = series && (!isSure || [undefined, series].includes(deriveChapterShape(path)?.slug))
    const first = isPage ? pages.map(at => origin + at) : []
    return { chapter: (first[1] ?? origin + path) + search, first, isSure }
}

// The visit to the page a tab shows after `from`.
function turnedTo(from: Visit | undefined, visit: Visit): Visit {
    if (from && chapterOf(from.page).chapter === chapterOf(visit.page).chapter) turnedFrom.set(visit, from)
    return visit
}

function titleRemovedOf(visit: Visit): Visit["titleRemoved"] {
    for (let from = turnedFrom.get(visit); from && !visit.titleRemoved; from = turnedFrom.get(from)) {
        if (from.titleRemoved) visit.titleRemoved = chapterOf(visit.page).isSure || "if a page"
    }
    return visit.titleRemoved
}

// The site of an address with two numbers says which of them is the chapter.
function isPageOnItsSite(page: string): boolean {
    const url = new URL(sourceAddressFor(page))
    const chapter = chapterOfPage(new URL(page).pathname)?.chapter.split("/").at(-1)
    return Number(chapter?.replace(/[_-]/, ".")) === findSource(url)?.chapterNumberOf?.(url)
}

function digestOf(text: string): string {
    let digest = 0
    for (let i = 0; i < text.length; i++) digest = (Math.imul(31, digest) + text.charCodeAt(i)) | 0
    return (digest >>> 0).toString(36)
}

const visits = (): Promise<Map<number, Visit>> => (loaded ??= start())

// Called as the worker starts, before it hears of any page.
export const startVisits = (): Promise<unknown> => (loaded = start(true))

async function start(findsTabs = false): Promise<Map<number, Visit>> {
    const found = new Map<number, Visit>()
    try {
        const stored = (await browser.storage?.session?.get(STORE_KEY))?.[STORE_KEY]
        const isFirst = !Array.isArray(stored)
        const earlier = isFirst ? (findsTabs ? await findTabs() : []) : (stored as [number, Visit][])
        for (const [tabId, visit] of earlier) found.set(tabId, adopt(tabId, { ...visit, order: 0 }))
        if (isFirst && findsTabs) void save(found)
    } catch {
        // Pages opened before count as recorded.
    }
    return (held = found)
}

// A visit from before this worker heard of its tab. When the tab was still on that page then, the two are one.
function adopt(tabId: number, earlier: Visit): Visit {
    const first = firstHeard.get(tabId)
    if (first?.page === earlier.page) {
        const recorded = first.recorded || earlier.recorded
        return turnedTo(turnedFrom.get(earlier), Object.assign(first, earlier, { recorded }))
    }
    if (first) turnedTo(earlier, first)
    return earlier
}

// The first worker since the browser started, or since the extension was installed or updated, finds chapters open that
// it never heard of. Asks for the tabs before it waits for the added sites, which say what a chapter is: a page opened
// meanwhile is a visit of its own.
async function findTabs(): Promise<[number, Visit][]> {
    const tabs = await browser.tabs.query({})
    const removed = (await browser.storage.local.get(REMOVED_KEY))[REMOVED_KEY]
    await userSourcesReady()
    const found: [number, Visit][] = []
    for (const { id, url } of chapterTabs(tabs)) {
        const page = pageOf(url)
        const recorded = chapterSourceOf(url) !== undefined || (await isRecorded(page))
        const isRemoved = (address: string) => Array.isArray(removed) && removed.includes(digestOf(address))
        const { chapter, isSure } = chapterOf(page)
        const titleRemoved = isRemoved(page) || (isRemoved(chapter) && (isSure || "if a page"))
        found.push([id, { page, order: 0, recorded, ...(titleRemoved ? { titleRemoved } : {}) }])
    }
    return found
}

// A record that cannot be brought up to date is dropped: an old one could still let a removed title be added.
// A closing window can be the browser closing, which opens the same tabs again: what is kept for that stays.
function save(visitsByTab: Map<number, Visit>, windowCloses = false): Promise<unknown> {
    const removed = [...visitsByTab.values()].flatMap(visit => {
        const lost = titleRemovedOf(visit)
        return lost ? [lost === true ? visit.page : [], chapterOf(visit.page).chapter].flat() : []
    })
    saving = saving
        .then(() => browser.storage?.session?.set({ [STORE_KEY]: [...visitsByTab] }))
        .catch(() => browser.storage?.session?.remove(STORE_KEY))
        .then(() => (windowCloses ? undefined : saveRemoved([...new Set(removed.map(digestOf))])))
        .catch(() => undefined)
    return saving
}

async function saveRemoved(pages: string[]): Promise<void> {
    savedRemoved ??= JSON.stringify((await browser.storage.local.get(REMOVED_KEY))[REMOVED_KEY] ?? [])
    const list = JSON.stringify(pages)
    if (list === savedRemoved) return
    await browser.storage.local.set({ [REMOVED_KEY]: pages })
    savedRemoved = list
}

export async function noteVisit(
    tabId: number,
    url: string,
    recorded: boolean,
    change = tabChange(tabId, url)
): Promise<MayAdd> {
    const held = await visits()
    const visit = change.visit!
    if (!isOutdated(tabId, change) && (held.get(tabId) !== visit || (recorded && !visit.recorded))) {
        visit.recorded ||= recorded
        held.set(tabId, visit)
        void save(held)
    }
    return mayAddOn(visit)
}

export async function forgetVisit(tabId: number, change = tabChange(tabId), windowCloses = false): Promise<void> {
    const held = await visits()
    if (isOutdated(tabId, change)) return
    lastChange.set(tabId, { order: change.order, visit: undefined })
    if (held.delete(tabId)) void save(held, windowCloses)
}

// The browser put another tab in the place of one, with the same visit until its page says otherwise.
export async function moveVisit(from: number, to: number): Promise<void> {
    const last = lastChange.get(from)
    if (last) lastChange.set(to, { ...last, order: ++changes })
    tabChange(from)
    const held = await visits()
    const visit = held.get(from)
    firstHeard.delete(from)
    if (!visit) return
    held.delete(from)
    const moved = adopt(to, visit)
    const now = lastChange.get(to)
    if (!now || now.visit === moved) held.set(to, moved)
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

// Storage would not take it after all, so the next caller may record it.
export async function visitLost(visit: Visit): Promise<void> {
    visit.recorded = false
    await save(await visits())
}

async function visitIn(tabId: number): Promise<Visit | undefined> {
    const held = await visits()
    const last = lastChange.get(tabId)
    return last ? last.visit : held.get(tabId)
}

export const isOnVisit = async (tabId: number, url: string): Promise<boolean> =>
    (await visitIn(tabId))?.page === pageOf(url)

// What the visit in this tab may do, whoever records it. A page nothing is known of is a visit of its own.
export async function visitMayAdd(tabId: number | undefined, url: string): Promise<MayAdd> {
    const visit = tabId === undefined ? undefined : await visitIn(tabId)
    const page = pageOf(url)
    return mayAddOn(visit?.page === page ? visit : turnedTo(visit, { page, order: ++changes, recorded: true }))
}

// The visits being handled or recorded. The tab can leave the page before that is done, and a title removed meanwhile
// counts all the same.
const underWay = new Set<{ visit: Visit }>()
export async function whileRecording<T>(visit: Visit, record: (mayAdd: MayAdd) => Promise<T>): Promise<T> {
    const entry = { visit }
    underWay.add(entry)
    try {
        return await doing("visit", () => record(mayAddOn(visit)))
    } finally {
        underWay.delete(entry)
    }
}
export const onVisit = async <T>(
    tabId: number | undefined,
    url: string,
    record: (mayAdd: MayAdd) => Promise<T>
): Promise<T> => whileRecording((await visitMayAdd(tabId, url)).visit, record)

export type RemovedTitle = { id: string } & {
    [field in "sourceId" | "sourceMangaId" | "mangaUrl" | "sourceUrl" | "lastReadChapterUrl" | "formerIds"]?:
        | LibraryManga[field]
        | null
        | undefined
}

let removals = 0
export const removalsHeard = (): number => removals
// Where a removal is in what this worker heard, for one that is noted only later.
export const removalHeard = (): number => ++changes

// Titles leave the library: visits to them this device heard of before no longer add them. Settles once that is stored,
// so a worker stopped after the removal still knows. Removals that follow each other share one `listing`. `isEcho` says
// that this device made the removal itself and noted it then, and is asked only when a page would lose its right.
export async function noteTitlesRemoved(
    titles: readonly RemovedTitle[],
    listing = tabListing(),
    isEcho?: () => Promise<boolean>,
    heard = removalHeard()
): Promise<void> {
    if (titles.length === 0) return
    removals++
    const held = await visits()
    await hearListedTabs(listing, held)
    const told = [...lastChange.values()].flatMap(({ visit, listed }) => [visit, listed])
    const before = [...held.values(), ...told, ...[...underWay].map(({ visit }) => visit)]
    let isOneOf: ReturnType<typeof matcherFor> | undefined
    let changed = false
    for (const visit of new Set(before)) {
        if (!visit || visit.titleRemoved === true || visit.order > heard) continue
        isOneOf ??= matcherFor(titles)
        if (!(await isOneOf(visit.page, listing))) continue
        if (await isEcho?.()) break
        visit.titleRemoved = true
        changed = true
    }
    if (!changed) return
    // Also of a page that is only noted later. The tab may have moved on or closed since.
    for (const [tabId, { visit }] of lastChange) if (visit && titleRemovedOf(visit)) held.set(tabId, visit)
    await save(held)
}

// The chapter pages open in tabs, asked of the browser once. What tabs do after that is taken from `lastChange`, which
// has it as soon as the browser tells, also while a worker that starts slowly has not handled it yet.
type PageSeries = { slugs: string[]; folder?: { slug: string; path: string } | undefined; storedOn: string[] }
type TabListing = {
    tabs?: Promise<{ asked: number; answered: number; pages: Map<number, string> } | undefined> | undefined
    series: Map<string, PageSeries>
}
export const tabListing = (): TabListing => ({ series: new Map() })

// A page the browser lists before it tells of it counts as opened before.
async function hearListedTabs(listing: TabListing, held: Map<number, Visit>): Promise<void> {
    const listed = await (listing.tabs ??= listTabs())
    if (!listed) listing.tabs = undefined
    for (const [tabId, page] of listed?.pages ?? []) {
        const last = lastChange.get(tabId)
        const known = last ? last.visit : held.get(tabId)
        if (known?.page === page || (last && last.order > listed!.answered)) continue
        const visit: Visit = { page, order: 0, recorded: false }
        if (!last || last.order <= listed!.asked) {
            lastChange.set(tabId, { order: ++changes, visit: turnedTo(known, visit) })
        } else if (!last.listed) {
            last.listed = visit
            if (last.visit) turnedTo(turnedTo(turnedFrom.get(last.visit), visit), last.visit)
        }
    }
}

async function listTabs() {
    const asked = changes
    try {
        const tabs = await browser.tabs.query({})
        const answered = changes
        return { asked, answered, pages: new Map(chapterTabs(tabs).map(({ id, url }) => [id, pageOf(url)])) }
    } catch {
        return undefined
    }
}

type Tab = { id?: number | undefined; url?: string | undefined; incognito: boolean }
const chapterTabs = (tabs: readonly Tab[]): { id: number; url: string }[] =>
    tabs.flatMap(({ id, url, incognito }) =>
        id !== undefined && url && !incognito && isChapterPage(url) ? [{ id, url }] : []
    )

// The stored chapters a page shows; a later page is stored as its chapter. An address that says less, or more, than the
// page's can still be the same chapter.
async function chaptersAt(page: string) {
    const [path, chapter] = page.split("?") as [string, string?]
    const paths = [path, ...chapterOf(page).first]
    const withQuery = paths.map(at => `${at}?`)
    const rows = await db.chapters.where("url").anyOf(paths).or("url").startsWithAnyOf(withQuery).toArray()
    return rows.filter(row => {
        const other = pageOf(row.url).split("?")[1]
        return !chapter || !other || other === chapter
    })
}

// The library has a visit to this page, or the reader marked it read.
async function isRecorded(page: string): Promise<boolean> {
    const ids = (await chaptersAt(page)).map(row => row.id)
    return ids.some(isVisitRow) || (await db.progress.bulkGet(ids)).some(progress => progress?.completed)
}

// The series a page can be of, by each of their names, and the titles that hold the page as a chapter: some sites name
// only the chapter. Releases up to 0.35.3 named one after the folder of its chapters, the season or language behind its
// name. Every series of the site can have such a `folder`, so a title named after it is this one only by its address.
async function seriesOn(page: string, { series }: TabListing): Promise<PageSeries> {
    let found = series.get(page)
    if (!found) {
        const url = new URL(page)
        const detected = detectedPageFor(page)
        const path = detected ? new URL(detected.mangaUrl).pathname : ""
        const last = path.split("/").at(-1)!
        const folder = detected && last !== detected.sourceMangaId ? { slug: seriesSlugKey(last), path } : undefined
        const names = [
            detected?.sourceMangaId,
            chapterOfPage(url.pathname)?.series.split("/").at(-1),
            findSource(url)?.parseMangaUrl?.(url)?.sourceMangaId
        ]
        found = {
            slugs: slugsOf(names).filter(slug => slug !== folder?.slug),
            folder,
            storedOn: (await chaptersAt(page)).map(row => row.mangaId)
        }
        series.set(page, found)
    }
    return found
}

const slugsOf = (names: readonly (string | null | undefined)[]): string[] => [
    ...new Set(names.flatMap(name => (name ? [seriesSlugKey(name)] : [])))
]

function matcherFor(titles: readonly RemovedTitle[]): (page: string, listing: TabListing) => Promise<boolean> {
    const ids = new Set(titles.map(title => title.id))
    const bySlug = titlesBySlug(titles)
    return async (page, listing) => {
        const { slugs, folder, storedOn } = await seriesOn(page, listing)
        if (storedOn.some(id => ids.has(id))) return true
        const named = slugs.flatMap(slug => bySlug.get(slug) ?? [])
        const inFolder = (folder && bySlug.get(folder.slug))?.filter(title => {
            const addresses = addressesOf(title)
            return addresses.length === 0 || addresses.some(at => `${at.pathname}/`.startsWith(`${folder!.path}/`))
        })
        for (const title of named.concat(inFolder ?? [])) {
            if (await isOnSite(title, new URL(page).hostname)) return true
        }
        return false
    }
}

const isPieceBesideSeries = (folder: string): boolean => isPieceOfSeries(folder) && !isBehindSeries(folder)

const addressesOf = (title: RemovedTitle): URL[] =>
    [title.mangaUrl, title.sourceUrl, title.lastReadChapterUrl].flatMap(address =>
        address && URL.canParse(address) ? [new URL(address)] : []
    )

// Where the title was read, by its id and by the sites it has moved from since.
const placesOf = ({ id, formerIds }: RemovedTitle): string[] => [id, ...(formerIds ?? [])]

// Whatever the title's id says, any address it had can name the series: a site can change the id it gives one. The
// address of a season or part does not name the series in front of it, which is a title of its own.
function titlesBySlug(titles: readonly RemovedTitle[]): Map<string, RemovedTitle[]> {
    const bySlug = new Map<string, RemovedTitle[]>()
    for (const title of titles) {
        const names = [
            ...placesOf(title).map(place => place.split(":manga:")[1]),
            title.sourceMangaId,
            ...addressesOf(title).flatMap(address => {
                const folders = address.pathname.split("/")
                return folders.slice(Math.max(0, folders.findLastIndex(isPieceBesideSeries)))
            })
        ]
        for (const slug of slugsOf(names)) {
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
    for (const sourceId of new Set([
        ...placesOf(title).map(place => place.split(":manga:")[0]!),
        title.sourceId ?? ""
    ])) {
        const named = isDetectedSourceId(sourceId) ? sourceId.slice(DETECTED_SOURCE_PREFIX.length) : sourceId
        if (named.includes(".")) hosts.push(named)
        const profile = (await db.archProfiles.get(sourceId))?.profile as { domains?: unknown } | undefined
        if (Array.isArray(profile?.domains)) hosts.push(...profile.domains.filter(domain => typeof domain === "string"))
    }
    return hosts.length === 0 || onSourceDomain(host, hosts)
}
