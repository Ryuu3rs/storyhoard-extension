import { afterEach, expect, it, vi } from "vitest"
import { fakeBrowser } from "wxt/testing"
import { linksOf as linksAt, withTitlesLike } from "../test-support/script-lists"
import { databaseQuiet, moveClockTo } from "../test-support/skip-pauses"
import { rowsOf, startWorker, type SavedDevice, type Web, type WholeWorker } from "../test-support/whole-worker"

// What holds for the queue of titles to check, whatever happens: rings of the schedule, checks by hand, a browser that
// stops the background between two requests, sites that ask for a pause, and chapters that come out meanwhile. Run on the
// whole background with three sites: one that lists everything, one that answers a few requests and then asks for a pause,
// and one whose list only an opened page shows, of which a day has fewer than the site has titles.

const load = () => import("../../entrypoints/background")
const SEEDS = Number(process.env["TURN_SEEDS"] ?? 6)
const FIRST_SEED = Number(process.env["TURN_FIRST_SEED"] ?? 1)
// How many milliseconds longer every request takes, as on a busy computer.
const SLOW = Number(process.env["TURN_SLOW"] ?? 0)
const SECOND = 1000
const MIN = 60 * SECOND
const HOUR = 60 * MIN
const PAGES_A_DAY = 24
const SITES = { open: 14, strict: 9, pages: 27 }
type Site = keyof typeof SITES
type Title = {
    name: string
    site: Site
    out: number
    // When its list last came, and when a page was last opened for it.
    read: number
    opened: number[]
    // When the last page was opened that was read to its end. One that was cut off leaves the title the place it had.
    shown: number
    // The background was stopped before it can have written down that it was read or opened.
    isUnsure?: boolean
}

function rng(seed: number) {
    let t = (seed * 0x9e3779b1) >>> 0
    return () => {
        t = (t + 0x6d2b79f5) >>> 0
        let r = Math.imul(t ^ (t >>> 15), 1 | t)
        r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r
        return ((r ^ (r >>> 14)) >>> 0) / 4294967296
    }
}
const letters = (n: number) => String.fromCharCode(97 + Math.floor(n / 26), 97 + (n % 26))
const seriesAt = (name: string) => `https://${name.split("-")[0]}.example/manga/${name}`
const linksOf = (name: string, to: number) =>
    linksAt(
        name,
        Array.from({ length: to }, (_, i) => i + 1)
    ).map(({ text }) => ({ href: `${seriesAt(name)}/${text.toLowerCase().replace(" ", "-")}`, text }))
const toldIn = (notice: string) => {
    const [names, more] = notice.split(/, and (?=\d+ more$)/)
    return names!.split(", ").length + Number.parseInt(more ?? "0")
}

afterEach(() => vi.restoreAllMocks())

// `pageToCut`: instead of what the seed makes of it, the background is stopped while the page of this title is open.
async function goThrough(seed: number, pageToCut?: string): Promise<string[]> {
    const random = rng(seed)
    const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)]!
    const wrong = new Set<string>()
    const log: string[] = []
    const note = (what: string) => void wrong.add(`seed ${seed}: ${what} (${log.slice(-6).join(" > ")})`)

    const titles = new Map<string, Title>()
    let asked: string[] = []
    let opened: string[] = []
    const refused = new Set<Site>()
    // The soonest the site that asks for a pause may be asked again, and the latest: it is left alone for longer each time
    // it names no time.
    let pausedUntil = 0
    let mayPauseUntil = 0
    let isStrict = false
    let recent: number[] = []
    let perTenMinutes = 1 + Math.floor(random() * 8)
    // The number of the request the background is stopped at.
    let stopAt = Infinity
    let stopOnPageOf: string | undefined
    let hung: (() => void) | undefined
    let hungAt = ""
    const pass = () => moveClockTo(Date.now() + 1 * SECOND + Math.floor(random() * 8 * SECOND))
    const titleAt = (url: string) => titles.get(/\/manga\/([a-z-]+)\/?$/.exec(url)?.[1] ?? "")

    const web: Web = {
        hangs: url => {
            if (SLOW && isStrict) moveClockTo(Date.now() + SLOW)
            // Its list was asked for just before its page is opened.
            const isPageToStopOn = stopOnPageOf !== undefined && asked.at(-1) === stopOnPageOf && titleAt(url)
            if (stopAt > 1 && !isPageToStopOn) {
                stopAt -= 1
                return false
            }
            hungAt = url
            hung?.()
            return true
        },
        page: url => {
            const title = titleAt(url)
            if (!title) {
                const [, name = "", n] = /\/manga\/([a-z-]+)\/chapter-(\d+)$/.exec(url) ?? []
                return n ? { title: `${name} Chapter ${n}`, links: [], reader: true } : undefined
            }
            const { name, site, out } = title
            if (!isStrict) return { title: name, links: site === "pages" ? [] : linksOf(name, out) }
            asked.push(name)
            if (site === "strict") {
                if (Date.now() < pausedUntil)
                    note(`${name} was asked ${(pausedUntil - Date.now()) / MIN} minutes early`)
                recent = [...recent.filter(at => Date.now() - at < 10 * MIN), Date.now()]
                if (recent.length > perTenMinutes) {
                    const seconds = pick([undefined, 5, 20 * 60, 90 * 60])
                    const wait = seconds === undefined ? 30 * MIN : Math.max(seconds * SECOND, MIN)
                    pausedUntil = Date.now() + wait
                    mayPauseUntil = Math.max(mayPauseUntil, seconds === undefined ? Date.now() + 6 * HOUR : pausedUntil)
                    refused.add(site)
                    pass()
                    const headers = seconds === undefined ? {} : { "retry-after": String(seconds) }
                    return { title: "", links: [], status: 429, headers }
                }
            }
            pass()
            title.read = Date.now()
            delete title.isUnsure
            return { title: name, links: site === "pages" ? [] : linksOf(name, out) }
        },
        rendered: url => {
            const title = titleAt(url)
            if (!title) return undefined
            if (isStrict && opened.at(-1) !== title.name) {
                opened.push(title.name)
                title.opened.push((title.shown = Date.now()))
                pass()
            }
            return { title: title.name, links: linksOf(title.name, title.out) }
        }
    }

    // One title of each site is added by the reader, and the others are like it.
    let device: SavedDevice | undefined
    let worker = await startWorker(load, web)
    for (const [site, count] of Object.entries(SITES) as [Site, number][]) {
        for (let i = 0; i < count; i++) {
            const name = `${site}-${letters(i)}`
            titles.set(name, { name, site, out: 3, read: 0, opened: [], shown: 0 })
        }
        const first = `${seriesAt(`${site}-aa`)}/chapter-2`
        await worker.visit(first)
        expect(await worker.add(first)).toMatchObject({ ok: true })
    }
    const minutes = pageToCut ? 720 : pick([5, 5, 60, 720])
    await worker.ask({ type: "settings:update", settings: { updateIntervalMinutes: minutes } })
    await worker.check()
    device = await worker.save()
    for (const [site, count] of Object.entries(SITES))
        device = withTitlesLike(
            device,
            `${site}-aa`,
            Array.from({ length: count - 1 }, (_, i) => `${site}-${letters(i + 1)}`)
        )
    delete device.storage["tabListRenderedAt"]
    delete device.storage["updateLastChecked"]
    const latestIn = (saved: SavedDevice) =>
        new Map(
            rowsOf<{ sourceMangaId: string; latestChapterNumber?: number }>(saved, "manga").map(row => [
                row.sourceMangaId,
                row.latestChapterNumber
            ])
        )
    let latest = latestIn(device)
    expect([...latest.values()]).toEqual(Array.from(titles, () => 3))
    log.push(`every ${minutes}m, ${perTenMinutes} requests`)
    isStrict = true

    let toTell = 0
    let told = 0
    const start = async (saved: SavedDevice, after: number): Promise<WholeWorker> => {
        const next = await startWorker(load, web, { ...saved, at: saved.at + after - HOUR })
        return next
    }
    const look = async () => {
        const saved = await worker.copy()
        const now = latestIn(saved)
        for (const [name, n] of now) if (n !== latest.get(name)) toTell += 1
        latest = now
        return saved
    }
    worker = await start(device, HOUR)

    // Whatever was asked in one run, and who was not.
    const judge = (isWhole: boolean, before: Map<string, Title>) => {
        for (const [what, names] of [["asked", asked] as const, ["opened", opened] as const])
            if (new Set(names).size !== names.length) note(`a title was ${what} twice in one run`)
        const isLast = (name: string, what: "asked" | "opened", others: string[], site: Site) => {
            const own = before.get(name)!
            if (own.isUnsure) return
            const since = what === "asked" ? own.read : own.shown
            const last = (title: Title) => (what === "asked" ? title.read : (title.opened.at(-1) ?? 0))
            for (const other of before.values())
                if (other.site === site && others.includes(other.name) && last(other) < since)
                    return note(`${name} was ${what} before ${other.name}, which waits longer`)
        }
        if (!isWhole) return
        const notAsked = [...titles.keys()].filter(name => !asked.includes(name))
        for (const name of new Set(asked)) {
            const { site } = titles.get(name)!
            // One the site refused may go behind the others for a round (see ask-order.test.ts).
            if (site !== "strict") isLast(name, "asked", notAsked, site)
        }
        // Only a title whose own list was asked for in this run can have a page opened.
        const notOpened = asked.filter(name => !opened.includes(name))
        for (const name of new Set(opened)) isLast(name, "opened", notOpened, "pages")
        for (const { name, opened: times } of titles.values())
            if (times.length > 1 && times.at(-1)! - times.at(-2)! < 25 * MIN) note(`${name} was opened again too soon`)
        const lately = [...titles.values()].flatMap(title => title.opened).filter(at => Date.now() - at < 23 * HOUR)
        if (lately.length > PAGES_A_DAY) note(`${lately.length} pages were opened in a day`)
    }
    const run = async (name: string, begin: () => Promise<unknown>, all: boolean) => {
        log.push(name)
        asked = []
        opened = []
        refused.clear()
        const wasPaused = Date.now() < mayPauseUntil
        const before = new Map([...titles].map(([key, title]) => [key, structuredClone(title)]))
        const isStopped = stopAt !== Infinity || stopOnPageOf !== undefined
        const openedBefore = worker.openedPages.length
        // One that waits for its page is not counted as read in a check by hand, so the next one begins with it.
        const settle = () => {
            for (const title of titles.values())
                if (all && title.site === "pages" && !opened.includes(title.name))
                    title.read = before.get(title.name)!.read
        }
        const stops = new Promise<"stopped">(resolve => (hung = () => resolve("stopped")))
        const ended = isStopped ? await Promise.race([begin().then(() => "ended" as const), stops]) : await begin()
        if (ended === "stopped") {
            await databaseQuiet()
            const saved = await look()
            // The page that was open then counts as opened, but was not read to its end.
            const cutOff = titleAt(worker.openedPages.slice(openedBefore).at(-1) ?? "")
            if (cutOff && !opened.includes(cutOff.name)) cutOff.opened.push(saved.at)
            const halfway = titleAt(hungAt)
            if (halfway) halfway.shown = before.get(halfway.name)!.shown
            judge(false, before)
            settle()
            // What was read last may not be written down, and is asked for once more.
            for (const title of titles.values())
                if (saved.at - title.read < 90 * SECOND || saved.at - (title.opened.at(-1) ?? 0) < 90 * SECOND)
                    title.isUnsure = true
            stopAt = Infinity
            stopOnPageOf = undefined
            log.push(`stopped at ${asked.length}`)
            worker.notices.forEach(notice => (told += toldIn(notice)))
            worker = await start(saved, pageToCut ? 24 * MIN : pick([MIN, 10 * MIN, 9 * HOUR]))
        } else {
            stopAt = Infinity
            await look()
            judge(true, before)
            settle()
            if (all)
                for (const { name, site } of titles.values())
                    if (!asked.includes(name) && !(site === "strict" && (wasPaused || refused.has(site))))
                        note(`a check of everything left ${name} out`)
        }
        worker.notices.splice(0).forEach(notice => (told += toldIn(notice)))
        if (told !== toTell) note(`${toTell} titles had a new chapter and the reader was told of ${told}`)
        told = toTell
    }
    const goOn = async () => {
        for (let times = 0; await fakeBrowser.alarms.get("check-manga-updates-continue"); times++) {
            if (times > 20) return note("the rest of a check never ends")
            await fakeBrowser.alarms.clear("check-manga-updates-continue")
            moveClockTo(Date.now() + MIN)
            await run("rest", () => worker.checkOnSchedule(Date.now(), "check-manga-updates-continue"), false)
        }
    }
    const ring = async (after = minutes * MIN) => {
        await run("ring", () => worker.checkOnSchedule(Date.now() + after), false)
        await goOn()
    }

    if (pageToCut) {
        perTenMinutes = Infinity
        await ring()
        await ring(24 * HOUR)
        // The rest of this check asks for the title again, too soon for another page.
        stopOnPageOf = pageToCut
        await ring(24 * HOUR)
        // The pages opened before the stop count no longer, and those of the rest still do: some go again, not all.
        await ring(titles.get(pageToCut)!.opened.at(-1)! + 23 * HOUR + 40 * MIN - Date.now())
        if (titles.get(pageToCut)!.shown < Date.now() - HOUR) note(`${pageToCut} lost its place`)
    }
    for (let step = 0; step < 14 && !pageToCut; step++) {
        for (const title of titles.values()) if (random() < 0.06) title.out += 1
        if (random() < 0.3) stopAt = 1 + Math.floor(random() * 30)
        if (random() < 0.7) await ring(pick([1, 1, 2]) * minutes * MIN)
        else {
            await run("check all", () => worker.check(pick([1, 40, 500])), true)
            await goOn()
        }
    }

    // The sites answer again. Two days and a half are enough for every title, those that need a page too.
    perTenMinutes = Infinity
    log.push("the end")
    for (let hour = 0; hour < 60; hour += 6) await ring(6 * HOUR)
    for (const { name, out } of titles.values())
        if (latest.get(name) !== out) note(`${name} was left at ${latest.get(name)} of ${out}`)
    return [...wrong]
}

it.each(Array.from({ length: SEEDS }, (_, i) => FIRST_SEED + i))(
    "every title keeps its turn, whatever stops or refuses a check: %s",
    async seed => {
        vi.spyOn(console, "error").mockImplementation(() => {})
        expect(await goThrough(seed)).toEqual([])
    },
    300_000
)

it("a title whose page was cut off keeps the place it had, not one behind those opened before the stop", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    expect(await goThrough(1, "pages-ag")).toEqual([])
}, 300_000)
