import "fake-indexeddb/auto"
import Dexie from "dexie"
import { setImmediate as turn } from "node:timers"
import { vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import { accountAnswer, FakeAccount } from "./fake-account"
import { keptOf, page as releasedPage, SITES, type Kept } from "./released-library"
import { rowsOf, startWorker, type SavedDevice, type Web, type WebPage, type WholeWorker } from "./whole-worker"

// A made-up reader who uses the real background for months: what a person does and what sites do, drawn from a seed, on
// one or two devices of an account, with a simple record beside it of what the reader did. After every session the
// device is compared with that record. The acts are plain data with two numbers each that pick the title and the chapter
// out of those there are by then, so a list of them can be shortened and still makes sense.

const MINUTE = 60_000
const HOUR = 60 * MINUTE
export const DAY = 24 * HOUR
const ALL_SITES = "https://*/*"
const SYNC = { type: "account:sync" }
type Row = Record<string, any>

// --- the sites ----------------------------------------------------------------------------------------------------

// `was` is the number the site gave it at first.
export type Chapter = { path: string; number: number; isOut: boolean; was?: number }
export type Series = { site: Site; slug: string; title: string; page: string; chapters: Chapter[]; twin?: Series }
export type Site = {
    host: string
    series: Series[]
    path: (slug: string, n: number) => string
    // Its series pages show their list only once a script has run.
    onlyOpened?: true
    // Every chapter page has the list too.
    onChapters?: true
    // The number is only in the text of the links.
    byText?: true
    hidesHalves?: true
    state: "up" | "down" | "limited" | "guarded" | "gone"
    until: number
}

const dash = (n: number) => String(n).replace(".", "-")
const zeros = (n: number) => dash(n).padStart(3, "0")
type Shape = Pick<Site, "path" | "onlyOpened" | "onChapters" | "byText" | "hidesHalves"> & {
    page: (slug: string) => string
}
const SHAPES: Record<string, Shape> = {
    plain: { page: s => `/manga/${s}`, path: (s, n) => `/manga/${s}/chapter-${dash(n)}`, onChapters: true },
    dot: { page: s => `/series/${s}`, path: (s, n) => `/series/${s}/chapter-${n}` },
    flat: { page: s => `/${s}`, path: (s, n) => `/${s}-chapter-${dash(n)}` },
    numbered: {
        page: s => `/series/${s.length}07/${s}`,
        path: (s, n) => `/series/${s.length}07/${s}/chapter-${dash(n)}`
    },
    ids: { page: s => `/manga/${s}`, path: (s, n) => `/manga/${s}/chapter/${9_475_000 + n * 10}`, byText: true },
    ending: { page: s => `/manga/${s}`, path: (s, n) => `/manga/${s}/chapter-${dash(n)}-vf`, onChapters: true },
    episode: { page: s => `/webtoon/${s}`, path: (s, n) => `/webtoon/${s}/episode_${dash(n)}` },
    padded: { page: s => `/manga/${s}`, path: (s, n) => `/manga/${s}/chapter-${zeros(n)}` },
    folder: { page: s => `/comic/${s}`, path: (s, n) => `/comic/${s}/chapter/${dash(n)}` },
    opened: { page: s => `/manga/${s}`, path: (s, n) => `/manga/${s}/chapter-${dash(n)}`, onlyOpened: true }
}
const NAMES = [
    ...["Lantern Keeper", "Iron Harbor", "Quiet Garden", "New Moon", "Paper Crown", "Salt Road", "Glass Tower"],
    ...["Hollow Bell", "Amber Coast", "Winter Clerk", "River Thief", "Copper Saint", "Blue Orchard", "Stone Choir"],
    ...["Velvet Storm", "Last Ferry", "Silver Oath", "Broken Compass", "Night Market", "Golden Ash"]
]

export type Act = { day: number; on: number; do: ActName; a: number; b: number }
export type Life = {
    seed: number
    days: number
    devices: 1 | 2
    rules: 1 | 2
    allSites: boolean
    released?: SavedDevice
}

// --- what the reader did ------------------------------------------------------------------------------------------

// `at` is where the title is read to: more than one number while an act was cut off and either is right.
type Title = {
    series: Series
    at: Set<number | undefined>
    rating?: number
    tags: Set<string>
    note?: string
    status?: string | undefined
    onHold: boolean
    // The last chapter there is, as the reader typed it.
    typed?: number
    // When it was read on or given a number, and when it was last set back.
    readAt?: number | undefined
    setBackAt?: number | undefined
    // The site it was moved away from: a chapter read there counts in this title, as on every device that knows of it.
    leftSite?: Series | undefined
}
// What only one device knows. `news` are chapters that came out and that it must still tell of, `maybe` those it may.
type Local = { read: Set<number>; news: Set<Chapter>; maybe: Set<Chapter>; isListed: boolean }
type Device = {
    saved: SavedDevice | undefined
    held: Set<string>
    added: Set<Site>
    chosen: Set<Site>
    local: Map<Series, Local>
    file?: { envelope: unknown; titles: Series[] }
}
type Request = {
    host: string
    url: string
    at: number
    kind: "fetch" | "page"
    day: number
    device: number
    status: number
}

export class Wrong extends Error {}
// The day the sites of a library of 0.35.3 have new chapters.
const OLD_PUBLISH = 9

export function randomFrom(seed: number): () => number {
    let state = (seed * 2_654_435_761) >>> 0 || 1
    return () => {
        state ^= state << 13
        state >>>= 0
        state ^= state >>> 17
        state ^= state << 5
        state >>>= 0
        return state / 4_294_967_296
    }
}

// How often each act comes, of the acts of a day. Those of the sites happen in the night before it.
const WORLD = {
    publish: 30,
    half: 4,
    takeDown: 2,
    putBack: 2,
    renumber: 1,
    down: 2,
    limited: 2,
    guarded: 1,
    moves: 0.4
}
const READER = {
    ...{ next: 40, start: 8, again: 6, jump: 4, turnFast: 4, readDuringCheck: 3, markRead: 3, caughtUp: 2 },
    ...{ setBack: 2, setAhead: 1, unread: 1, latest: 1, rate: 3, tag: 3, untag: 1, note: 2, status: 3, hold: 1 },
    ...{ remove: 1.5, change: 1.5, merge: 1.5, addSite: 5, check: 4, restart: 3, stopped: 5 },
    ...{ exportFile: 1, importFile: 1, restore: 0.7, takeAccess: 1, giveAccess: 2, removeSite: 0.3 }
}
export type ActName = keyof typeof WORLD | keyof typeof READER | "open"
const isOfSites = (name: string): name is keyof typeof WORLD => name in WORLD

function pickBy<T extends string>(weights: Record<T, number>, at: number): T {
    const all = Object.entries<number>(weights)
    let left = at * all.reduce((sum, [, weight]) => sum + weight, 0)
    for (const [name, weight] of all) if ((left -= weight) < 0) return name as T
    return all[0]![0] as T
}

export function drawActs({ seed, days, devices }: Life): Act[] {
    const random = randomFrom(seed)
    const acts: Act[] = []
    for (let day = 0; day < days; day++) {
        const act = (name: ActName, on: number) => acts.push({ day, on, do: name, a: random(), b: random() })
        for (let i = 0; i < 2; i++) if (random() < 0.45) act(pickBy(WORLD, random()), 0)
        // Some days the browser stays closed.
        for (let on = 0; on < devices; on++) {
            if (day > 0 && random() < (on === 0 ? 0.15 : 0.5)) continue
            act("open", on)
            const many = Math.floor(random() * 5) + (day === 0 ? 4 : 0)
            for (let i = 0; i < many; i++)
                act(day === 0 ? pickBy({ start: 3, addSite: 1 }, random()) : pickBy(READER, random()), on)
        }
    }
    return acts
}

// --- one life -----------------------------------------------------------------------------------------------------

export type Report = {
    wrong?: string
    acts: number
    requests: Request[]
    devices: Device[]
    errors: string[]
    sizes: Record<string, number>[]
}

export async function live(
    entry: () => Promise<unknown>,
    life: Life,
    acts: Act[],
    log: (line: string) => void = () => {}
): Promise<Report> {
    const sites = makeSites(life.seed)
    const account = new FakeAccount()
    account.rules = life.rules
    account.pageSize = 50
    const library = new Map<Series, Title>()
    const mergedAway = new Set<Series>()
    const requests: Request[] = []
    const errors: string[] = []
    const sizes: Record<string, number>[] = []
    // The first device can have a library of 0.35.3, whose sites publish once.
    const oldPage = releasedPage(site => (day < OLD_PUBLISH ? site.before : [...site.before, ...site.after]))
    let before: Map<string, Kept> | undefined
    const toldOfOld = new Set<string>()
    let settledFrom = 3
    const devices = Array.from(
        { length: life.devices },
        (_, at): Device => ({
            saved: at === 0 ? life.released : undefined,
            held: new Set(life.allSites || life.released ? [ALL_SITES] : []),
            added: new Set(),
            chosen: new Set(),
            local: new Map()
        })
    )
    let day = 0
    let on = 0
    let now = Math.max(Date.UTC(2026, 11, 1, 8), (life.released?.at ?? 0) + DAY)
    const firstDay = now
    // The background was stopped: what is left of it reaches nobody.
    let isStopped = false
    let worker: WholeWorker
    const seen = { notices: 0, runs: 0 }

    const siteAt = (url: string) => sites.find(site => site.host === new URL(url).hostname)
    const stateOf = (site: Site) => (site.state !== "gone" && Date.now() >= site.until ? "up" : site.state)
    const device = () => devices[on]!
    const titleOfName = (name: string) => [...library.keys()].filter(series => series.title === name)
    const localOf = (series: Series, of = device()): Local => {
        const held = of.local.get(series) ?? { read: new Set(), news: new Set(), maybe: new Set(), isListed: false }
        of.local.set(series, held)
        return held
    }

    // --- the web ---

    const listOf = ({ chapters }: Series) =>
        chapters
            .filter(chapter => chapter.isOut)
            .toSorted((a, b) => b.number - a.number)
            .map(({ path, number }) => ({ href: path, text: `Chapter ${number}` }))
    function pageAt(url: string, isRendered: boolean): WebPage | undefined {
        const site = siteAt(url)
        if (!site) return life.released && oldPage(url)
        const state = stateOf(site)
        if (state === "limited") return { title: "", links: [], status: 429 }
        if (state === "guarded") return { title: "Just a moment...", links: [], status: 403 }
        if (state !== "up") return { title: "", links: [], status: 503 }
        const path = new URL(url).pathname.replace(/\/$/, "")
        for (const series of site.series) {
            if (path === series.page)
                return { title: series.title, links: site.onlyOpened && !isRendered ? [] : listOf(series) }
            const chapter = series.chapters.find(chapter => chapter.isOut && chapter.path === path)
            if (!chapter) continue
            const up = { href: series.page, text: series.title }
            const links = [up, ...(site.onChapters ? listOf(series) : [])]
            const title = `${series.title} Chapter ${chapter.number}`
            return { title, label: title, links, reader: true }
        }
        return undefined
    }
    // A request is asked for with `hangs` first, and an opened page is looked at until it has settled.
    let asked: string | undefined
    const unasked: string[] = []
    const removed = new Set<Series>()
    function note(url: string, kind: Request["kind"]) {
        const site = siteAt(url)
        const at = Date.now()
        if (kind === "fetch" && site && !covered(`${new URL(url).origin}/*`)) unasked.push(`${day}: ${url}`)
        if (!site && !life.released) return
        const status = site ? (pageAt(url, true)?.status ?? 200) : 200
        if (kind === "page" && requests.some(r => r.kind === kind && r.url === url && at - r.at < 2 * MINUTE)) return
        requests.push({ host: new URL(url).host, url, at, kind, day, device: on, status })
    }
    const web: Web = {
        page: url => {
            if (isStopped) return undefined
            if (asked === url) note(url, "fetch")
            asked = undefined
            return pageAt(url, false)
        },
        rendered: url => {
            if (isStopped) return undefined
            note(url, "page")
            return pageAt(url, true)
        },
        hangs: url => {
            asked = url
            return false
        },
        api: (url, init) => (isStopped ? undefined : accountAnswer(account, url, init))
    }
    const covered = (origin: string) => device().held.has(ALL_SITES) || device().held.has(origin)
    const apis = {
        "permissions.contains": async ({ origins = [] }: { origins?: string[] }) => origins.every(covered),
        "permissions.request": async () => false,
        "permissions.remove": async ({ origins = [] }: { origins?: string[] }) => {
            for (const origin of origins) device().held.delete(origin)
            return true
        },
        "permissions.getAll": async () => ({ origins: [...device().held], permissions: [] })
    }

    // --- the background ---

    async function start(event = "runtime.onStartup") {
        now += MINUTE
        seen.runs = runsOfChecks().length
        const saved = device().saved
        worker = await startWorker(
            entry,
            web,
            saved ? { ...saved, at: now - HOUR } : { at: now - HOUR, databases: [], storage: {} },
            apis
        )
        vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
            if (!isStopped) errors.push(`day ${day}: ${args.map(String).join(" ")}`)
        })
        seen.notices = 0
        isStopped = false
        if (saved && saved === life.released) {
            await worker.updated()
            before = oldTitles(await worker.save())
            if (life.devices === 2) await worker.ask({ type: "account:link", token: "made-up-token" })
        } else if (saved) await worker.tell(event)
        else {
            await worker.tell("runtime.onInstalled", { reason: "install" })
            if (life.devices === 2) await worker.ask({ type: "account:link", token: "made-up-token" })
        }
    }
    const save = async () => {
        device().saved = await worker.save()
        now = Date.now()
        return device().saved!
    }
    // What is stored at one moment: no write can end while the one transaction over all tables lasts.
    async function atThisMoment(): Promise<SavedDevice> {
        const factory = Dexie.dependencies.indexedDB as IDBFactory
        const databases: SavedDevice["databases"] = []
        let storage: Record<string, unknown> | undefined
        const answer = <T>(request: IDBRequest<T>) =>
            new Promise<T>((resolve, reject) => {
                request.onsuccess = () => resolve(request.result)
                request.onerror = () => reject(request.error)
            })
        for (const { name } of await factory.databases()) {
            const db = await answer(factory.open(name!))
            const names = [...db.objectStoreNames]
            const transaction = db.transaction(names)
            await answer(transaction.objectStore(names[0]!).count())
            const stored = fakeBrowser.storage.local.get().then(all => (storage ??= structuredClone(all)))
            const stores = names.map(storeName => {
                const store = transaction.objectStore(storeName)
                const indexes = [...store.indexNames].map(index => {
                    const { name, keyPath, unique, multiEntry } = store.index(index)
                    return { name, keyPath, unique, multiEntry }
                })
                const { keyPath, autoIncrement } = store
                return { rows: answer(store.getAll()), kept: { name: storeName, keyPath, autoIncrement, indexes } }
            })
            const kept = []
            for (const { rows, kept: store } of stores) kept.push({ ...store, rows: structuredClone(await rows) })
            await stored
            databases.push({ name: name!, version: db.version, stores: kept })
            db.close()
        }
        return { at: Date.now(), databases, storage: storage ?? {} }
    }

    // --- what was told ---

    const isRead = (series: Series, chapter: Chapter) => localOf(series).read.has(chapter.number)
    // Whether this device can hear of new chapters of the title by itself.
    const isWatched = (series: Series) => {
        const title = library.get(series)
        const { site } = series
        return !!title && !title.onHold && device().added.has(site) && hasAccess(site) && stateOf(site) === "up"
    }
    const hasAccess = (site: Site) => covered(`https://${site.host}/*`)
    const forgetNews = (series: Series) => {
        const local = localOf(series)
        local.news.clear()
        local.maybe.clear()
        for (const other of devices) {
            if (other === device()) continue
            const theirs = localOf(series, other)
            for (const chapter of theirs.news) theirs.maybe.add(chapter)
            theirs.news.clear()
        }
    }
    const mayTell = (series: Series, of = device()) => {
        const local = localOf(series, of)
        for (const chapter of local.news) local.maybe.add(chapter)
        local.news.clear()
    }
    const isOld = (name: string) => [...(before?.values() ?? [])].some(({ kept }) => (kept as Row)["title"] === name)
    function hear(name: string, during: string) {
        const told = titleOfName(name)
        if (told.length === 0 && isOld(name)) {
            // Once for what 0.35.3 had not looked for yet, and once for what comes out.
            const news = `${on} ${name} ${day < OLD_PUBLISH}`
            if (toldOfOld.has(news)) throw new Wrong(`${during}: told of ${name} twice`)
            return void toldOfOld.add(news)
        }
        if (told.length === 0) throw new Wrong(`${during}: told of ${name}, which is not in the library`)
        if (told.every(series => localOf(series).news.size + localOf(series).maybe.size === 0))
            throw new Wrong(`${during}: told of ${name} without a new chapter`)
        for (const series of told) forgetNews(series)
    }
    const runsOfChecks = () =>
        (vi.isMockFunction(console.debug) ? vi.mocked(console.debug).mock.calls : []).filter(([line]) =>
            String(line).startsWith("[StoryHoard:update-check] run ")
        )
    // The titles named since the last look. A check logs all of them, its notice at most five.
    function told(during: string) {
        const runs = runsOfChecks()
        const names = runs
            .slice(seen.runs)
            .flatMap(([, detail]) => (detail as { updatedTitles: string[] }).updatedTitles)
        seen.runs = runs.length
        const notices = worker.notices.slice(seen.notices)
        seen.notices = worker.notices.length
        if (names.length + notices.length > 0)
            log(`  ${during}: found ${names.join(", ")}; told ${notices.join(" | ")}`)
        for (const name of new Set(names)) hear(name, during)
        const others = notices.flatMap(notice => notice.replace(/, and \d+ more$/, "").split(", "))
        for (const name of others) if (!names.includes(name)) hear(name, during)
        const count = notices.reduce((sum, notice) => {
            const more = /, and (\d+) more$/.exec(notice)?.[1]
            return sum + notice.replace(/, and \d+ more$/, "").split(", ").length + Number(more ?? 0)
        }, 0)
        if (count < new Set(names).size)
            throw new Wrong(`${during}: found ${names.join()} but told ${notices.join(" | ")}`)
    }
    function checked(during: string, isDue: (series: Series) => boolean = () => true) {
        const isHere = (series: Series) => !device().saved || rowsAt(device().saved!, series).length > 0
        const before = [...library.keys()].filter(series => isWatched(series) && isDue(series) && isHere(series))
        told(during)
        for (const series of before) {
            const local = localOf(series)
            const missed = [...local.news].filter(chapter => chapter.isOut && !isRead(series, chapter))
            if (missed.length > 0 && local.isListed)
                throw new Wrong(
                    `${during}: ${series.title} ${missed.map(c => c.number).join()} came out and was not told`
                )
            mayTell(series)
            local.isListed = true
        }
    }

    // --- acts of the sites ---

    const everySeries = () => sites.flatMap(site => site.series)
    const pick = <T>(of: readonly T[], at: number): T | undefined => of[Math.floor(at * of.length)]
    const outOf = (series: Series) => series.chapters.filter(c => c.isOut).toSorted((a, b) => a.number - b.number)
    function comesOut(series: Series, chapter: Chapter) {
        chapter.isOut = true
        for (const of of devices) {
            const local = localOf(series, of)
            const title = library.get(series)
            const isPast = title && [...title.at].some(at => at !== undefined && at >= chapter.number)
            const isNews = title && local.isListed && !isPast && !(title.typed! >= chapter.number)
            // The title can still be at the other site on this device.
            if (series.twin && library.has(series.twin)) localOf(series.twin, of).maybe.add(chapter)
            if (title) (isNews ? local.news : local.maybe).add(chapter)
        }
    }
    const world: Record<keyof typeof WORLD, (a: number, b: number) => string | undefined> = {
        publish: a => {
            const series = pick(
                everySeries().filter(series => series.site.state !== "gone"),
                a
            )!
            const last = Math.max(0, ...series.chapters.map(chapter => chapter.number))
            const number = Math.floor(last) + 1
            const chapter = { path: series.site.path(series.slug, number), number, isOut: true }
            series.chapters.push(chapter)
            comesOut(series, chapter)
            return `${series.title} ${number}`
        },
        half: a => {
            const series = pick(
                everySeries().filter(series => series.site.state !== "gone"),
                a
            )!
            const last = Math.max(0, ...series.chapters.map(chapter => chapter.number))
            if (!Number.isInteger(last) || last === 0) return undefined
            const number = last + 0.5
            // Without a list "chapter-10-5-vf" is chapter 10, until the ones beside it are known.
            const was = series.site.hidesHalves ? { was: last } : {}
            const chapter = { path: series.site.path(series.slug, number), number, isOut: true, ...was }
            series.chapters.push(chapter)
            comesOut(series, chapter)
            return `${series.title} ${number}`
        },
        takeDown: a => {
            const series = pick(everySeries(), a)!
            const last = outOf(series).at(-1)
            if (!last || last.number < 3) return undefined
            last.isOut = false
            for (const of of devices) mayTell(series, of)
            return `${series.title} ${last.number}`
        },
        putBack: a => {
            const down = everySeries().flatMap(series =>
                series.chapters.filter(c => !c.isOut).map(c => [series, c] as const)
            )
            const back = pick(down, a)
            if (!back) return undefined
            const [series, chapter] = back
            chapter.isOut = true
            for (const of of devices) localOf(series, of).maybe.add(chapter)
            return `${series.title} ${chapter.number}`
        },
        renumber: a => {
            const series = pick(
                everySeries().filter(series => series.site.byText),
                a
            )
            const last = series && outOf(series).at(-1)
            if (!series || !last || !Number.isInteger(last.number)) return undefined
            const was = last.number
            last.was = was
            last.number = was + 0.5
            for (const of of devices) {
                const local = localOf(series, of)
                local.maybe.add(last)
                local.read.delete(was)
            }
            const title = library.get(series)
            if (title?.at.has(was)) title.at.add(last.number)
            return `${series.title} ${was} is ${last.number}`
        },
        down: a => trouble(a, "down"),
        limited: a => trouble(a, "limited"),
        guarded: a => trouble(a, "guarded"),
        // Its series go on at the site of their twins.
        moves: a => {
            const site = pick(
                sites.filter(site => site.state !== "gone" && site.series.every(series => series.twin)),
                a
            )
            if (!site) return undefined
            site.state = "gone"
            return site.host
        }
    }
    function trouble(a: number, state: Site["state"]) {
        const site = pick(
            sites.filter(site => site.state !== "gone"),
            a
        )
        if (!site) return undefined
        site.state = state
        site.until = firstDay + day * DAY + 20 * HOUR
        for (const of of devices) for (const series of site.series) void localOf(series, of)
        return site.host
    }

    // --- acts of the reader ---

    const address = (series: Series, { path }: Chapter) => `https://${series.site.host}${path}`
    const isOf = (row: Row, series: Series) => {
        const url = new URL(row["mangaUrl"] ?? row["sourceUrl"])
        return url.hostname === series.site.host && url.pathname.includes(series.slug)
    }
    const rowsAt = (saved: SavedDevice, series: Series) => rowsOf<Row>(saved, "manga").filter(row => isOf(row, series))
    // A title that was moved to another site on one device can stay on its own on the other.
    const rowsOfTitle = (saved: SavedDevice, series: Series) => {
        const rows = rowsAt(saved, series)
        const { twin } = series
        return rows.length > 0 || !twin || library.has(twin) ? rows : rowsAt(saved, twin)
    }
    const idOf = async (series: Series) => rowsOfTitle(await save(), series)[0]?.["id"] as string | undefined
    // A chapter that got another number is under the old one until the list is read again.
    const isAt = ({ at, series }: Title, number: number | undefined) =>
        at.has(number) ||
        series.chapters.some(
            ({ was, number: now }) =>
                was !== undefined &&
                ((now === number && at.has(was)) || (series.site.hidesHalves && was === number && at.has(now)))
        )
    const titles = () => [...library.values()]
    const readable = (series: Series) => stateOf(series.site) === "up" && hasAccess(series.site)
    // Without a number in the address nothing says that a page is a chapter, until its site is added.
    const isSeen = (site: Site) => device().added.has(site) || (device().held.has(ALL_SITES) && !site.byText)

    // "Mark read" on the page sends along what the page calls the chapter.
    const markOf = (series: Series, chapter: Chapter) => ({
        type: "chapter:track" as const,
        url: address(series, chapter),
        label: `${series.title} Chapter ${chapter.number}`
    })
    const titleAt = (series: Series) => {
        const twin = series.twin && library.get(series.twin)
        return library.get(series) ?? (twin?.leftSite === series ? twin : undefined)
    }
    function hasRead(at: Series, chapter: Chapter, { cutOff = false } = {}) {
        let title = titleAt(at)
        const series = title?.series ?? at
        if (!title) {
            title = { series, at: new Set(), tags: new Set(), onHold: false }
            if (cutOff) return
            library.set(series, title)
            title.at.add(undefined)
            for (const of of devices) {
                of.local.delete(series)
                // A device that has not heard of the removal goes on with the title it had.
                if (of !== device() && removed.has(series))
                    for (const chapter of outOf(series)) localOf(series, of).maybe.add(chapter)
            }
        }
        if ([...title.at].some(at => at === undefined || at <= chapter.number)) title.readAt = Date.now()
        const raised = new Set([...title.at].map(at => (at === undefined || at < chapter.number ? chapter.number : at)))
        title.at = cutOff ? new Set([...title.at, ...raised]) : raised
        if (cutOff) return void mayTell(series)
        const local = localOf(series)
        if (!series.site.hidesHalves || Number.isInteger(chapter.number)) local.read.add(chapter.number)
        if (title.status === "paused" || title.status === "dropped") delete title.status
        // The chapters before it are no news any more, and the page may show the ones after it.
        for (const of of devices) mayTell(series, of)
    }
    async function visit(series: Series, chapter: Chapter) {
        if (!readable(series) || !isSeen(series.site)) return `not read: ${series.site.host}`
        await worker.visit(address(series, chapter))
        hasRead(series, chapter)
        told(`reading ${series.title} ${chapter.number}`)
        return `${series.title} on ${series.site.host} ${chapter.number}`
    }
    const nextOf = (title: Title) => {
        const at = Math.max(...[...title.at].map(at => at ?? 0))
        return outOf(title.series).find(chapter => chapter.number > at)
    }
    const onTitle =
        (act: (title: Title, id: string, b: number) => Promise<string | undefined | void>) =>
        async (a: number, b: number) => {
            const title = pick(titles(), a)
            const id = title && (await idOf(title.series))
            if (!title || !id) return undefined
            return `${title.series.title} on ${title.series.site.host} ${(await act(title, id, b)) ?? ""}`
        }
    const setTo = (title: Title, number: number | undefined) => {
        const isBack = [...title.at].some(at => at !== undefined && (number === undefined || number < at))
        if (isBack) title.setBackAt = Date.now()
        title.readAt = number === undefined ? undefined : Date.now()
        title.at = new Set([number])
        if (number !== undefined && (title.status === "paused" || title.status === "dropped")) delete title.status
        for (const of of devices) mayTell(title.series, of)
    }

    const reader: Record<keyof typeof READER, (a: number, b: number) => Promise<string | undefined | void>> = {
        next: async a => {
            const waiting = titles().filter(title => nextOf(title) && readable(title.series))
            const title = pick(waiting, a)
            return title && visit(title.series, nextOf(title)!)
        },
        start: async (a, b) => {
            const series = pick(
                everySeries().filter(series => !library.has(series) && !series.twin && readable(series)),
                a
            )
            const chapter = series && pick(outOf(series).slice(0, 4), b)
            return series && chapter && visit(series, chapter)
        },
        again: async (a, b) => {
            const title = pick(
                titles().filter(title => readable(title.series)),
                a
            )
            const at = title && Math.max(...[...title.at].map(at => at ?? 0))
            const chapter =
                title &&
                pick(
                    outOf(title.series).filter(chapter => chapter.number <= at!),
                    b
                )
            return chapter && visit(title!.series, chapter)
        },
        jump: async (a, b) => {
            const title = pick(
                titles().filter(title => readable(title.series)),
                a
            )
            const chapter = title && pick(outOf(title.series), b)
            return chapter && visit(title!.series, chapter)
        },
        // Two pages in one tab, the second before the first is done.
        turnFast: async a => {
            const title = pick(
                titles().filter(title => readable(title.series) && isSeen(title.series.site)),
                a
            )
            const [first, second] = title
                ? outOf(title.series).filter(c => c.number > Math.max(...[...title.at].map(at => at ?? 0)))
                : []
            if (!title || !first || !second) return undefined
            const [one, two] = [first, second].map(chapter => address(title.series, chapter)) as [string, string]
            await Promise.all([worker.visit(one), worker.visit(two)])
            await worker.save()
            hasRead(title.series, second)
            told("turning pages fast")
            return `${title.series.title} ${first.number} and ${second.number}`
        },
        readDuringCheck: async a => {
            const title = pick(
                titles().filter(title => nextOf(title) && readable(title.series) && isSeen(title.series.site)),
                a
            )
            if (!title) return undefined
            const chapter = nextOf(title)!
            await Promise.all([worker.check(5), worker.visit(address(title.series, chapter))])
            hasRead(title.series, chapter)
            told("reading during a check")
            return `${title.series.title} ${chapter.number}`
        },
        markRead: async (a, b) => {
            const title = pick(
                titles().filter(title => device().added.has(title.series.site)),
                a
            )
            const chapter = title && pick(outOf(title.series), b)
            if (!title || !chapter || !readable(title.series)) return undefined
            await worker.ask(markOf(title.series, chapter))
            hasRead(title.series, chapter)
            return `${title.series.title} ${chapter.number}`
        },
        caughtUp: onTitle(async (title, id) => {
            const [row] = rowsOfTitle(device().saved!, title.series)
            const latest = row!["latestChapterNumber"] as number | undefined
            if (latest === undefined) return
            await worker.ask({
                type: "library:numbers",
                mangaId: id,
                lastReadChapterNumber: latest,
                ...(row!["latestChapterId"] ? { lastReadChapterId: row!["latestChapterId"] } : {}),
                forwardOnly: true
            })
            const [at] = title.at
            if (at === undefined || at < latest) setTo(title, latest)
            if (title.status === "paused" || title.status === "dropped") delete title.status
            return `to ${latest}`
        }),
        setBack: onTitle(async (title, id, b) => {
            const at = Math.max(...[...title.at].map(at => at ?? 0))
            const number = Math.floor(at * b)
            await worker.ask({ type: "library:numbers", mangaId: id, lastReadChapterNumber: number })
            setTo(title, number)
            return `to ${number}`
        }),
        setAhead: onTitle(async (title, id, b) => {
            const number = (outOf(title.series).at(-1)?.number ?? 1) + Math.floor(b * 4)
            await worker.ask({ type: "library:numbers", mangaId: id, lastReadChapterNumber: number })
            setTo(title, number)
            return `to ${number}`
        }),
        unread: onTitle(async (title, id) => {
            await worker.ask({
                type: "library:numbers",
                mangaId: id,
                lastReadChapterNumber: null,
                lastReadChapterId: null
            })
            setTo(title, undefined)
        }),
        latest: onTitle(async (title, id, b) => {
            const last = outOf(title.series).at(-1)?.number ?? 1
            const number = b < 0.3 ? null : Math.max(1, Math.floor(last + (b - 0.6) * 10))
            await worker.ask({ type: "library:numbers", mangaId: id, latestChapterNumber: number })
            for (const of of devices) {
                mayTell(title.series, of)
                // Without a number the reader was told of nothing.
                if (number === null)
                    for (const chapter of outOf(title.series)) localOf(title.series, of).maybe.add(chapter)
            }
            if (number !== null) title.typed = Math.max(number, title.typed ?? 0)
            return `is ${number}`
        }),
        rate: onTitle(async (title, id, b) => {
            title.rating = 1 + Math.floor(b * 5)
            await worker.ask({ type: "library:rate", mangaId: id, rating: title.rating })
            return `${title.rating}`
        }),
        tag: onTitle(async (title, id, b) => {
            const tag = ["fun", "sad", "later", "best"][Math.floor(b * 4)]!
            await worker.ask({ type: "library:categories", mangaId: id, add: [tag] })
            title.tags.add(tag)
            return tag
        }),
        untag: onTitle(async (title, id, b) => {
            const tag = pick([...title.tags], b)
            if (!tag) return
            await worker.ask({ type: "library:categories", mangaId: id, remove: [tag] })
            title.tags.delete(tag)
            return `no longer ${tag}`
        }),
        note: onTitle(async (title, id, b) => {
            title.note = `note ${Math.floor(b * 1000)}`
            await worker.ask({ type: "library:note", mangaId: id, note: title.note })
            return title.note
        }),
        status: onTitle(async (title, id, b) => {
            const status = [null, "paused", "dropped", "planning"][Math.floor(b * 4)]!
            await worker.ask({ type: "library:status", mangaId: id, status })
            title.status = status ?? undefined
            return String(status)
        }),
        hold: onTitle(async (title, id) => {
            title.onHold = !title.onHold
            await worker.ask({ type: "library:hold", mangaId: id, onHold: title.onHold })
            for (const of of devices) mayTell(title.series, of)
            return String(title.onHold)
        }),
        remove: onTitle(async (title, id) => {
            await worker.ask({ type: "library:remove", mangaId: id })
            library.delete(title.series)
            removed.add(title.series)
            for (const of of devices) of.local.delete(title.series)
        }),
        change: async a => {
            const movable = titles().filter(({ series }) => series.twin && !library.has(series.twin))
            const title = pick(movable, a)
            const to = title?.series.twin
            if (!title || !to || !readable(to) || !device().added.has(to.site)) return undefined
            const id = await idOf(title.series)
            const url = `https://${to.site.host}${to.page}`
            const preview = await worker.ask<{ candidate: Row }>({ type: "title:source-preview", mangaId: id, url })
            const { sourceId, sourceMangaId, mangaUrl } = preview.candidate
            await worker.ask({
                ...{ type: "title:source-change", mangaId: id, allowTabFallback: true },
                ...{ sourceId, sourceMangaId, mangaUrl }
            })
            moveTitle(title, to)
            return `${title.series.title} to ${to.site.host}`
        },
        merge: async a => {
            const twice = titles().filter(({ series }) => series.twin && library.has(series.twin))
            const title = pick(twice, a)
            if (!title) return undefined
            const other = library.get(title.series.twin!)!
            const [primary, loser] = [await idOf(title.series), await idOf(other.series)]
            if (!primary || !loser) return undefined
            await worker.ask({ type: "library:merge", primaryId: primary, loserIds: [loser] })
            // Two sites can number a series each in their own way: the one kept decides, and the other only fills a
            // title without a position. What was read before the reader set the other copy back stays out.
            const isUndone = !isUndoneBy(other, title) && isUndoneBy(title, other)
            if (!isUndoneBy(other, title)) {
                const laterRead = (title.readAt ?? 0) >= (other.readAt ?? 0) ? title.readAt : other.readAt
                const readAt = isUndone ? other.readAt : laterRead
                if (isUndone || title.at.has(undefined))
                    Object.assign(title, { at: new Set(other.at), setBackAt: other.setBackAt })
                title.readAt = readAt
            }
            library.delete(other.series)
            mergedAway.add(other.series)
            for (const of of devices) {
                const mine = localOf(title.series, of)
                for (const chapter of outOf(title.series)) mine.maybe.add(chapter)
                mayTell(title.series, of)
                of.local.delete(other.series)
            }
            if (title.rating === undefined && other.rating !== undefined) title.rating = other.rating
            for (const tag of other.tags) title.tags.add(tag)
            mergedNotes(title, other)
            const [row] = rowsAt(await save(), title.series)
            if ([title.status, other.status].includes(row?.["readingStatus"])) title.status = row?.["readingStatus"]
            if ([title.onHold, other.onHold].includes(row?.["onHold"] === true)) title.onHold = row?.["onHold"] === true
            return `${title.series.title}: ${other.series.site.host} into ${title.series.site.host}`
        },
        addSite: async (a, b) => {
            const site = pick(
                sites.filter(site => !device().added.has(site) && stateOf(site) === "up"),
                a
            )
            // What is read at the address of a title merged into another goes on in that one.
            const series =
                site &&
                pick(
                    site.series.filter(series => !mergedAway.has(series)),
                    b
                )
            const chapter =
                series && (nextOf({ series, at: library.get(series)?.at ?? new Set() } as Title) ?? outOf(series)[0])
            if (!site || !series || !chapter) return undefined
            const origin = `https://${site.host}/*`
            if (!covered(origin)) {
                device().held.add(origin)
                await worker.tell("permissions.onAdded", { origins: [origin] })
            }
            const url = address(series, chapter)
            await worker.visit(url)
            // A site that came back with a file or a restore point is there and off: the popup then turns it on.
            const isOff = rowsOf<Row>(await save(), "archProfiles").some(row => row["id"] === site.host)
            const answer = isOff ? await worker.turnOn(url) : await worker.add(url)
            if (answer["ok"] !== true) throw new Wrong(`${url} was not added: ${JSON.stringify(answer)}`)
            // As the popup does after an add.
            if (!answer["carriedOver"]) await worker.ask({ type: "page:capture", url })
            device().added.add(site)
            device().chosen.add(site)
            hasRead(series, chapter)
            told(`adding ${site.host}`)
            return `${site.host} at ${series.title} ${chapter.number}`
        },
        check: async () => {
            await worker.check(5)
            checked("a check by hand", ({ site }) => !wasRefused(site))
        },
        restart: async () => {
            await save()
            await start()
        },
        stopped: async (a, b) => {
            const names = ["next", "next", "check", "rate", "note", "setBack", "remove", "markRead"] as const
            const name = names[Math.floor(a * names.length)]!
            return stoppedDuring(name, (a * names.length) % 1, b)
        },
        exportFile: async () => {
            const envelope = await worker.ask({ type: "data:export" })
            device().file = { envelope: structuredClone(envelope), titles: [...library.keys()] }
        },
        importFile: async () => {
            const { file } = device()
            if (!file) return undefined
            const before = await save()
            await worker.ask({ type: "data:import", envelope: file.envelope })
            const after = await save()
            const ids = new Set(rowsOf<Row>(after, "manga").map(row => row["id"]))
            const lost = rowsOf<Row>(before, "manga").filter(row => !ids.has(row["id"]))
            if (lost.length > 0) throw new Wrong(`importing a file lost ${lost.map(row => row["id"]).join()}`)
            for (const row of rowsOf<Row>(before, "manga")) {
                const now = rowsOf<Row>(after, "manga").find(({ id }) => id === row["id"])!
                if ((now["lastReadChapterNumber"] ?? 0) < (row["lastReadChapterNumber"] ?? 0))
                    throw new Wrong(`importing a file set ${row["id"]} back`)
            }
            // A title that was removed since comes back with what the account last had of it.
            await sync()
            adopt(await save(), "after an import")
            return `${file.titles.length} titles`
        },
        restore: async a => {
            const saved = await save()
            const points = rowsOf<Row>(saved, "backups")
            const point = pick(points, a)
            if (!point) return undefined
            await worker.ask({ type: "data:backup:restore", id: point["id"] })
            const held = point["envelope"].data.manga as Row[]
            const kept = everySeries().filter(series => held.some(row => isOf(row, series)))
            const back = await save()
            const missing = kept.find(series => rowsAt(back, series).length === 0)
            if (missing) throw new Wrong(`a restore did not bring ${missing.title} back`)
            // What the account has newer comes back with the next sync.
            await sync()
            const after = await save()
            // A title that moved on the account since is there under its new address.
            const lost = everySeries().filter(series => {
                const isThere = (of: Series | undefined) => of && rowsAt(after, of).length > 0
                return kept.includes(series) && !isThere(series) && !isThere(series.twin)
            })
            if (lost.length > 0) throw new Wrong(`a restore point lost ${lost.map(({ title }) => title).join()}`)
            adopt(after, "after a restore")
            // A site the reader removed since comes back as good as new: off, until it is turned on again. Only one
            // chosen on this device, or allowed by itself, is read.
            const isOn = (site: Site) => device().chosen.has(site) || device().held.has(`https://${site.host}/*`)
            device().added = new Set(
                sites.filter(
                    site => isOn(site) && rowsOf<Row>(after, "archProfiles").some(row => row["id"] === site.host)
                )
            )
            return `${point["reason"]}, ${point["envelope"].data.manga.length} titles`
        },
        takeAccess: async a => {
            const site = pick(
                [...device().added].filter(site => device().held.has(`https://${site.host}/*`)),
                a
            )
            if (!site) return undefined
            const origin = `https://${site.host}/*`
            device().held.delete(origin)
            await worker.tell("permissions.onRemoved", { origins: [origin] })
            return site.host
        },
        giveAccess: async a => {
            const site = pick(
                [...device().added].filter(site => !hasAccess(site)),
                a
            )
            if (!site) return undefined
            const origin = `https://${site.host}/*`
            device().held.add(origin)
            await worker.tell("permissions.onAdded", { origins: [origin] })
            for (const series of site.series) mayTell(series)
            return site.host
        },
        removeSite: async a => {
            const site = pick([...device().added], a)
            if (!site) return undefined
            const saved = await save()
            const id = rowsOf<Row>(saved, "archProfiles").find(row => row["id"] === site.host)?.["id"]
            if (!id) return undefined
            await worker.ask({ type: "source:remove", id })
            device().added.delete(site)
            device().chosen.delete(site)
            for (const series of site.series) mayTell(series)
            return site.host
        }
    }
    const wasRefused = (site: Site) =>
        requests.some(r => r.host === site.host && r.device === on && r.status !== 200 && Date.now() - r.at < 7 * HOUR)

    const isUndoneBy = (title: Title, other: Title) =>
        other.setBackAt !== undefined &&
        other.setBackAt > (title.setBackAt ?? 0) &&
        (title.readAt ?? 0) <= other.setBackAt
    function mergedNotes(title: Title, other: Title) {
        const notes = [title.note, other.note].filter(note => note !== undefined)
        if (notes.length > 0) title.note = notes.join("\n\n")
    }
    function moveTitle(title: Title, to: Series) {
        const from = title.series
        library.delete(from)
        title.series = to
        title.leftSite = from
        library.set(to, title)
        for (const of of devices) {
            const local = localOf(from, of)
            of.local.set(to, local)
            of.local.delete(from)
            local.news.clear()
            for (const chapter of outOf(to)) local.maybe.add(chapter)
        }
    }
    // Takes what the device holds for what the reader did, after an act that puts many titles as they were.
    function adopt(saved: SavedDevice, during: string) {
        const done = new Set(
            rowsOf<Row>(saved, "progress").flatMap(row => (row["completed"] ? [row["chapterId"]] : []))
        )
        const kept = new Map<Series, Title>()
        for (const series of everySeries()) {
            const [row, second] = rowsAt(saved, series)
            if (second) throw new Wrong(`${during}: ${series.title} is there twice`)
            if (!row) {
                for (const of of devices) of.local.delete(series)
                continue
            }
            const { typed } = library.get(series) ?? {}
            const leftSite = library.get(series)?.leftSite ?? (series.twin && library.get(series.twin) && series.twin)
            kept.set(series, {
                series,
                leftSite,
                ...(typed === undefined ? {} : { typed }),
                at: new Set([row["lastReadChapterNumber"]]),
                readAt: row["lastReadAt"],
                setBackAt: row["progressResetAt"],
                tags: new Set(row["categories"] ?? []),
                onHold: row["onHold"] === true,
                ...(row["rating"] ? { rating: row["rating"] } : {}),
                ...(row["notes"] ? { note: row["notes"] } : {}),
                ...(row["readingStatus"] ? { status: row["readingStatus"] } : {})
            })
            const chapters = rowsOf<Row>(saved, "chapters").filter(chapter => chapter["mangaId"] === row["id"])
            const local = localOf(series)
            local.read = new Set(chapters.filter(chapter => done.has(chapter["id"])).map(chapter => chapter["sortKey"]))
            for (const of of devices) {
                for (const chapter of outOf(series)) localOf(series, of).maybe.add(chapter)
                mayTell(series, of)
                // The first list after it is what was there before.
                localOf(series, of).isListed = false
            }
        }
        settledFrom = day + 3
        toldOfOld.clear()
        library.clear()
        for (const [series, title] of kept) library.set(series, title)
    }

    // The browser stops the background in the middle of an act, and starts it again.
    async function stoppedDuring(
        name: "next" | "check" | "rate" | "note" | "setBack" | "remove" | "markRead",
        a: number,
        b: number
    ) {
        const title = pick(titles(), a)
        if (!title) return undefined
        const { series } = title
        const id = await idOf(series)
        if (!id) return undefined
        const chapter = nextOf(title)
        const turns = Math.floor(b ** 2 * 1500)
        const begin = (): Promise<unknown> | undefined => {
            if (name === "check") return worker.check(5)
            if (name === "rate") return worker.ask({ type: "library:rate", mangaId: id, rating: 5 })
            if (name === "note") return worker.ask({ type: "library:note", mangaId: id, note: "cut off" })
            if (name === "setBack")
                return worker.ask({ type: "library:numbers", mangaId: id, lastReadChapterNumber: 1 })
            if (name === "remove") return worker.ask({ type: "library:remove", mangaId: id })
            if (!chapter || !readable(series) || !isSeen(series.site)) return undefined
            if (name === "next") return worker.visit(address(series, chapter))
            return device().added.has(series.site) ? worker.ask(markOf(series, chapter)) : undefined
        }
        const running = begin()
        if (!running) return undefined
        const ended = running.then(
            () => undefined,
            () => undefined
        )
        for (let i = 0; i < turns; i++) await new Promise(resolve => turn(resolve))
        const cut = await atThisMoment()
        told(`, cut off`)
        if (name === "check") for (const series of library.keys()) mayTell(series)
        isStopped = true
        await ended
        await worker.save()
        device().saved = cut
        now = Date.now()
        await start()
        const saved = await save()
        const [row] = rowsOfTitle(saved, series)
        const what = `${name} of ${series.title} after ${turns} turns`
        if (name === "remove") {
            if (row) return `${what}: it stayed`
            library.delete(series)
            removed.add(series)
            for (const of of devices) of.local.delete(series)
        } else if (!row) throw new Wrong(`${what}: the title is gone`)
        else if (name === "rate" && row["rating"] === 5) title.rating = 5
        else if (name === "note" && row["notes"] === "cut off") title.note = "cut off"
        else if (name === "setBack" && row["lastReadChapterNumber"] === 1) setTo(title, 1)
        else if ((name === "next" || name === "markRead") && chapter) {
            if (row["lastReadChapterNumber"] === chapter.number) hasRead(series, chapter)
            else hasRead(series, chapter, { cutOff: true })
            if (title.status && row["readingStatus"] === undefined) delete title.status
        }
        told(what)
        return what
    }

    // --- what must hold ---

    // The titles the update found stay as they were: this reader does not touch them.
    const oldTitles = (saved: SavedDevice) =>
        new Map(SITES.map(site => [`${site.host} ${site.name}`, keptOf(saved, site)]))
    function verifyOld(saved: SavedDevice): string[] {
        if (!before) return []
        const kept = oldTitles(saved)
        const counts = [...kept].filter(([name, { titles }]) => titles !== before!.get(name)!.titles)
        // The first lists put right the numbers 0.35.3 read wrong, also those a restore brings back.
        if (day < settledFrom) {
            if (on === 0) before = kept
            return counts.map(([name, { titles }]) => `${name} of 0.35.3 is there ${titles} times`)
        }
        return [...before].flatMap(([name, was]) => {
            const is = kept.get(name)!
            const wrong = is.titles === was.titles ? [] : [`${name} of 0.35.3 is there ${is.titles} times`]
            if (is.position !== was.position) wrong.push(`${name} of 0.35.3 is at ${is.position}, not ${was.position}`)
            if (JSON.stringify(is.kept) !== JSON.stringify(was.kept))
                wrong.push(`${name} of 0.35.3 has ${JSON.stringify(is.kept)}, not ${JSON.stringify(was.kept)}`)
            if (on > 0) return wrong
            const read = new Set(is.chapters.flatMap(([, number, isRead]) => (isRead ? [number] : [])))
            const lost = was.chapters.filter(([, number, isRead]) => isRead && !read.has(number))
            return lost.length > 0 ? [...wrong, `${name} of 0.35.3 lost ${lost.map(([, n]) => n).join()}`] : wrong
        })
    }
    function verify(saved: SavedDevice) {
        const rows = rowsOf<Row>(saved, "manga").filter(row => siteAt(row["mangaUrl"] ?? row["sourceUrl"]))
        const chapters = Map.groupBy(rowsOf<Row>(saved, "chapters"), chapter => chapter["mangaId"] as string)
        const done = new Set(
            rowsOf<Row>(saved, "progress").flatMap(row => (row["completed"] ? [row["chapterId"]] : []))
        )
        const events = new Set(rowsOf<Row>(saved, "historyEvents").map(event => event["chapterId"]))
        const wrong = verifyOld(saved)
        for (const title of titles()) {
            const { series } = title
            const name = `${series.title} on ${series.site.host}`
            const [row, second] = rowsOfTitle(saved, series)
            if (second) wrong.push(`${name} is there twice: ${row!["id"]} and ${second["id"]}`)
            if (!row) {
                wrong.push(`${name} is lost`)
                continue
            }
            if (!isAt(title, row["lastReadChapterNumber"]))
                wrong.push(`${name} is at ${row["lastReadChapterNumber"]}, not ${[...title.at].join(" or ")}`)
            title.at = new Set([row["lastReadChapterNumber"]])
            const held = {
                rating: row["rating"] || undefined,
                note: row["notes"] || undefined,
                tags: [...(row["categories"] ?? [])].sort().join(),
                status: row["readingStatus"],
                onHold: row["onHold"] === true
            }
            const given = {
                rating: title.rating,
                note: title.note,
                tags: [...title.tags].sort().join(),
                status: title.status,
                onHold: title.onHold
            }
            for (const key of Object.keys(held) as (keyof typeof held)[])
                if (held[key] !== given[key]) wrong.push(`${name}: ${key} is ${held[key]}, not ${given[key]}`)
            const own = chapters.get(row["id"]) ?? []
            for (const number of localOf(series).read) {
                const of = own.filter(chapter => chapter["sortKey"] === number)
                if (!of.some(chapter => done.has(chapter["id"]))) wrong.push(`${name}: ${number} is not marked read`)
                if (!of.some(chapter => events.has(chapter["id"])))
                    wrong.push(`${name}: ${number} is not in the history`)
            }
            const urls = own.map(chapter => chapter["url"].replace(/\/$/, ""))
            const twice = urls.filter((url, i) => urls.indexOf(url) !== i)
            if (twice.length > 0) wrong.push(`${name}: two rows for ${twice.join()}`)
        }
        const strays = rows.filter(row => !titles().some(({ series }) => rowsOfTitle(saved, series).includes(row)))
        for (const row of strays)
            wrong.push(`${row["id"]} (${row["title"]}) is there, and the reader has no such title`)
        if ((saved.storage["updateProgress"] as { running?: boolean } | undefined)?.running)
            wrong.push("a check never ended")
        if (worker.stillOpen() > 0) wrong.push(`${worker.stillOpen()} tabs were left open`)
        if (errors.length > 0) wrong.push(...errors)
        if (wrong.length > 0) {
            for (const row of rows)
                log(`  has ${row["id"]} ${row["mangaUrl"]} ${row["sourceUrl"]} at ${row["lastReadChapterNumber"]}`)
            for (const row of [...chapters.values()].flat())
                if (wrong.join().includes(new URL(row["url"]).hostname) && done.has(row["id"]))
                    log(`    ${row["mangaId"]} ${row["url"]} ${row["sortKey"]} read`)
            throw new Wrong(wrong.join("\n"))
        }
    }
    function verifyRequests() {
        if (unasked.length > 0) throw new Wrong(`asked without access: ${unasked.join()}`)
        const limits = requests.filter(r => r.status === 429)
        for (const limit of limits.filter(limit => limit.device === on && limit.day === day)) {
            const after = ({ host, at, device }: Request) => (host === limit.host && device === on ? at - limit.at : 0)
            const early = requests.find(r => after(r) > 2 * MINUTE && after(r) < 30 * MINUTE)
            if (early)
                throw new Wrong(`${limit.host} said too many requests and was asked again after ${after(early)} ms`)
        }
        const mine = requests.filter(request => request.device === on && Date.now() - request.at < 23.5 * HOUR)
        for (const [host, asked] of Map.groupBy(mine, request => request.host)) {
            const pages = asked.filter(({ kind }) => kind === "page").length
            if (pages > 24) throw new Wrong(`${host} had ${pages} pages opened in a day`)
            if (asked.length > 80) throw new Wrong(`${host} was asked ${asked.length} times in a day`)
        }
    }

    async function schedule() {
        const alarms = fakeBrowser.alarms
        const refused = new Set(sites.filter(wasRefused))
        await worker.checkOnSchedule(Date.now() + MINUTE)
        for (let part = 0; ; part++) {
            const more = await alarms.get("check-manga-updates-continue")
            if (!more) break
            if (part === 10) throw new Wrong("the check on the schedule goes on and on")
            await alarms.clear("check-manga-updates-continue")
            await worker.tell("alarms.onAlarm", { name: "check-manga-updates-continue" })
        }
        checked("the check on the schedule", ({ site }) => !refused.has(site))
    }
    async function sync() {
        if (life.devices === 1) return
        const answer = await worker.ask<{ syncProblem?: unknown }>(SYNC)
        if (answer.syncProblem) throw new Wrong(`sync: ${JSON.stringify(answer.syncProblem)}`)
        told("a sync")
    }
    async function endSession() {
        await sync()
        await worker.tell("alarms.onAlarm", { name: "amr-daily-backup" })
        const saved = await save()
        verify(saved)
        verifyRequests()
        const bytes = (value: unknown) => JSON.stringify(value)?.length ?? 0
        const stores = saved.databases.flatMap(({ stores }) => stores)
        sizes.push({
            day,
            on,
            ...Object.fromEntries(Object.entries(saved.storage).map(([key, value]) => [key, bytes(value)])),
            ...Object.fromEntries(stores.map(({ name, rows }) => [`rows of ${name}`, rows.length]))
        })
    }

    let wrong: string | undefined
    let count = 0
    try {
        let isOpen = false
        const close = async () => {
            if (isOpen) await endSession()
            isOpen = false
        }
        for (const act of acts) {
            if (act.day !== day || act.do === "open") await close()
            day = act.day
            count++
            if (isOfSites(act.do)) {
                now = Math.max(now, firstDay + day * DAY)
                const what = world[act.do](act.a, act.b)
                if (what) log(`${day} site ${act.do}: ${what}`)
                continue
            }
            if (act.do === "open" || !isOpen) {
                on = act.on
                now = Math.max(now, firstDay + day * DAY + on * 6 * HOUR)
                await start()
                isOpen = true
                log(`${day} device ${on} opens`)
                await sync()
                await schedule()
                if (act.do === "open") continue
            }
            const what = await reader[act.do](act.a, act.b)
            if (what) log(`${day} device ${on} ${act.do}: ${what}`)
        }
        await close()
    } catch (error) {
        wrong = `day ${day}, device ${on}: ${error instanceof Wrong ? error.message : error instanceof Error ? error.stack : String(error)}`
        log(`WRONG ${wrong}`)
    }
    return { ...(wrong ? { wrong } : {}), acts: count, requests, devices, errors, sizes }
}

function makeSites(seed: number): Site[] {
    const random = randomFrom(seed + 7919)
    const kinds = Object.keys(SHAPES)
        .toSorted(() => random() - 0.5)
        .slice(0, 5 + Math.floor(random() * 3))
    let name = Math.floor(random() * NAMES.length)
    const make = (kind: string, host: string, titles: string[]): Site => {
        const { page, ...shape } = SHAPES[kind]!
        const site: Site = { ...shape, host, series: [], state: "up", until: 0 }
        site.series = titles.map(title => {
            const slug = title.toLowerCase().replaceAll(" ", "-")
            const last = 4 + Math.floor(random() * 12)
            const chapters = Array.from({ length: last }, (_, i) => ({
                path: site.path(slug, i + 1),
                number: i + 1,
                isOut: true
            }))
            return { site, slug, title, page: page(slug), chapters }
        })
        return site
    }
    const sites = kinds.map(kind => make(kind, `${kind}.example`, [NAMES[name++ % 20]!, NAMES[name++ % 20]!]))
    // One site's series are on a second one too, and go on there when the first one closes.
    const [first] = sites
    const kind = kinds[1]!
    const second = make(
        kind,
        `${kind}-two.example`,
        first!.series.map(series => series.title)
    )
    first!.series.forEach((series, i) => {
        series.twin = second.series[i]!
        second.series[i]!.twin = series
    })
    return [...sites, second]
}

// The shortest list of these acts that still goes wrong the same way.
export async function shortest(acts: Act[], isWrong: (acts: Act[]) => Promise<boolean>): Promise<Act[]> {
    let kept = acts
    for (let size = Math.ceil(kept.length / 2); size >= 1; size = size === 1 ? 0 : Math.ceil(size / 2)) {
        for (let from = Math.max(0, kept.length - size); ; from = Math.max(0, from - size)) {
            const fewer = kept.toSpliced(from, size)
            if (fewer.length < kept.length && (await isWrong(fewer))) kept = fewer
            if (from === 0) break
        }
    }
    return kept
}
