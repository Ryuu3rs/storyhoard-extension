import { diag } from "../../core/log"

// What this device knows about sites whose pages hold only a part of a chapter list, and the budget of the pages opened
// in background tabs to read the rest. Nothing here is synced: another device finds out for itself.

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
// How long a page counts. Less than a day by more than a check takes, so that one at the same time every day finds them
// all free again and not only those that were opened first.
const COUNTS_FOR = DAY - HOUR / 2
// Pages opened a day, for one site and for all of them. Titles whose page brought nothing get at most four of a site's
// pages a day after that, and the first page of one that never loaded takes up a quarter of the site's day, so titles
// that cannot be read this way leave the others their turn.
export const PAGES_PER_SITE = 24
export const PAGES_PER_DAY = 48
const REPEATS_PER_SITE = 4
const SHORTEST_WAIT = 4 * HOUR
// A title that asked for a page and did not get one keeps its place before one that last asked up to this much later.
const KEEPS_PLACE_FOR = 2 * DAY
const SITE_IS_SHORT_FOR = 30 * DAY
const NAMES_COUNT_FOR = 30 * DAY
const MAX_LOOKS = 2000

// The key once held one time per title. Those still count, as a page that worked.
const STORAGE_KEY = "tabListRenderedAt"

// `misses`: how often in a row it brought nothing. -1 for a title that wants a page and has had none.
// `since`: when it last brought something, once a later one did not. The first that did not is no miss yet.
// `failed`: an address that did not answer, which says nothing of what is there.
// `isOpen`: a page that is not read to its end. Once its half hour is over the browser was closed meanwhile.
export type Tries = { at: number; misses: number; since?: number; failed?: boolean; isOpen?: boolean }
export type Look = {
    page?: Tries
    address?: Tries
    // When it last wanted a page that others were before it for.
    asked?: number
    // Its list was once looked for past the links of its page, so a chapter found past them now is new.
    seen?: boolean
    // The chapters its page named by the way when an opened page last showed no list beside them (see list-reach).
    // `isSure`: two in a row showed none, as one can be of a list that did not load. Forgotten after a month.
    named?: { names: string; at: number; isSure: boolean }
}
// Where the list of a page that links only a part of it goes on, in the order they are read.
export const STEPS = ["data", "address", "page"] as const
export type Step = (typeof STEPS)[number]
export type State = {
    looks: Record<string, Look>
    pages: { key: string; at: number; cost: number }[]
    // When each step was last the one that led furthest past the links of a site.
    short: Record<string, Partial<Record<Step, number>>>
}

export const titleKey = (sourceId: string, sourceMangaId: string): string => `${sourceId}:${sourceMangaId}`
const siteOf = (key: string): string => key.slice(0, key.indexOf(":"))

// Whether what brought nothing before may be asked again: after 1, 2, 4, 8 and then every 16 days, or every day when it
// once brought something. An hour less, for a check at the same time every day. An address that did not answer is asked
// once more before that, after a few hours: the site can have been away for a moment.
export function hasRested({ at, misses, since, failed }: Tries): boolean {
    const times = failed ? misses - 1 : misses
    if (misses < 1) return true
    return Date.now() - at >= (times < 1 ? SHORTEST_WAIT : DAY * 2 ** Math.min(times - 1, since ? 0 : 4) - HOUR)
}

// Something of a site works again after it brought nothing at least twice in a row, so the site was at fault: the
// others there that worked before, or that only did not answer, get their usual turn back.
export function siteWorks({ looks }: State, key: string, step: "page" | "address"): void {
    for (const [other, { [step]: tries }] of Object.entries(looks))
        if ((tries?.since || tries?.failed) && siteOf(other) === siteOf(key)) tries.misses = 0
}

export async function readState(): Promise<State> {
    const stored = (await browser.storage.local.get(STORAGE_KEY))[STORAGE_KEY] as
        | State
        | Record<string, number>
        | undefined
    const { looks, pages, short } =
        stored && typeof stored["looks"] === "object"
            ? (stored as State)
            : { looks: (stored ?? {}) as Record<string, number>, pages: [], short: {} }
    // A time ahead of the clock was written while the clock was wrong and says nothing.
    const now = Date.now()
    const isPast = (at: number | undefined, within = Infinity) => at !== undefined && at <= now && at > now - within
    const kept: State = { looks: {}, pages: pages.filter(page => isPast(page.at, COUNTS_FOR)), short: {} }
    for (const [key, look] of Object.entries(looks)) {
        const { page, address, asked, seen, named } =
            typeof look === "number" ? ({ page: { at: look, misses: 0 } } as Look) : (look as Look)
        kept.looks[key] = {
            ...(page && isPast(page.at) ? { page } : {}),
            ...(address && isPast(address.at) ? { address } : {}),
            ...(isPast(asked) ? { asked: asked! } : {}),
            ...(seen ? { seen } : {}),
            ...(named && isPast(named.at, NAMES_COUNT_FOR) ? { named } : {})
        }
    }
    for (const [site, steps] of Object.entries(short)) {
        const recent = Object.entries(steps).filter(([, at]) => isPast(at, SITE_IS_SHORT_FOR))
        if (recent.length > 0) kept.short[site] = Object.fromEntries(recent)
    }
    return kept
}

const lastTry = ({ page, address }: Look): number => Math.max(page?.at ?? 0, address?.at ?? 0)

// One change at a time: a check and a title that is opened can both want a page.
let turn: Promise<unknown> = Promise.resolve()
// `edit` answers whether there is something to store.
export function changeState(edit: (state: State) => boolean): Promise<void> {
    const next = turn.then(async () => {
        const state = await readState()
        if (!edit(state)) return
        const looks = Object.entries(state.looks)
        if (looks.length > MAX_LOOKS) looks.sort(([, a], [, b]) => lastTry(b) - lastTry(a)).length = MAX_LOOKS
        await browser.storage.local.set({ [STORAGE_KEY]: { ...state, looks: Object.fromEntries(looks) } })
    })
    turn = next.catch(() => {})
    return next
}

export type PageTurn = {
    // The titles of the library that are checked. Only they share the budget, so one that was removed or put on hold
    // keeps nobody waiting. Without them a title waits for no other.
    sharing?: ReadonlySet<string>
    // The reader opened a title that has no chapters at all. Its page is counted, but the others do not hold it back.
    isFirstList?: boolean
    // The site answered with a bot check, so nothing can be read there but with a page that gets past it.
    isBlocked?: boolean
    // The reader asked for this title or its site by itself, so one whose last page brought nothing waits no longer.
    isAskedFor?: boolean
    // The chapters the plain page named by the way, when the page is opened to look for a list beside them.
    named?: string | undefined
}

const hasWaited = (page: Tries, isAskedFor = false): boolean =>
    page.misses < 0 ||
    (!!page.isOpen && Date.now() - page.at >= HOUR / 2) ||
    (isAskedFor && (page.misses > 0 || !!page.since)) ||
    (hasRested(page) && Date.now() - page.at >= SHORTEST_WAIT)
const readAt = ({ at, misses, since }: Tries): number => (misses < 0 ? 0 : (misses < 1 && since) || at)

// A title goes when it has waited long enough and fewer of the titles that also want a page were read longer ago than
// there is room for, on its site and in the whole day.
function hasTurn({ looks, pages }: State, key: string, page: Tries, turn: PageTurn): boolean {
    const { sharing, isFirstList, isBlocked, isAskedFor } = turn
    const now = Date.now()
    const site = siteOf(key)
    const roomOn = (site: string) =>
        pages.reduce((room, page) => (siteOf(page.key) === site ? room - page.cost : room), PAGES_PER_SITE)
    const dayRoom = PAGES_PER_DAY - pages.length
    // One that met a bot check may ask again soon, but not at once.
    if (pages.some(page => page.key === key && page.at > now - HOUR / 2)) return false
    if (isFirstList) return hasWaited(page)
    // One page every few hours, whoever's it is, shows whether the bot check still stands.
    if (isBlocked && dayRoom > 0 && !pages.some(page => siteOf(page.key) === site && page.at > now - SHORTEST_WAIT))
        return true
    if (!hasWaited(page, isAskedFor) || roomOn(site) < 1 || dayRoom < 1) return false
    // Counted from when this title last asked, however long ago that is, or the others would lose their place whenever
    // nothing was checked for some days.
    const placesFrom = (looks[key]?.asked ?? now) - KEEPS_PLACE_FOR
    const repeats: Record<string, number> = {}
    const before: Record<string, { read: number; missed: number }> = { [site]: { read: 0, missed: 0 } }
    for (const [other, { page: its, asked }] of Object.entries(looks)) {
        if (!its) continue
        const on = siteOf(other)
        if (its.misses > 1 && its.at > now - COUNTS_FOR) repeats[on] = (repeats[on] ?? 0) + 1
        if (other === key || !sharing?.has(other) || !asked || asked <= placesFrom) continue
        if (!hasWaited(its) || readAt(its) >= readAt(page)) continue
        before[on] ??= { read: 0, missed: 0 }
        before[on][its.misses > 0 ? "missed" : "read"]++
    }
    const repeatsOn = (site: string) => Math.max(0, REPEATS_PER_SITE - (repeats[site] ?? 0))
    if (page.misses > 0 && !isAskedFor && before[site]!.missed >= repeatsOn(site)) return false
    let ahead = 0
    for (const [on, { read, missed }] of Object.entries(before)) {
        const room = roomOn(on)
        const wanting = read + Math.min(missed, repeatsOn(on))
        if (on === site && wanting >= room) return false
        ahead += Math.min(wanting, Math.max(room, 0))
    }
    return ahead < dayRoom
}

// "blocked": a bot check stood in the way of a title that has no list at all. "unopened": the browser opened no page.
// Neither says anything of the title, so it does not wait longer the next time.
export type PageBrought = "more" | "nothing" | "failed" | "blocked" | "unopened"

// Takes a page for a title from the budget and answers what to call with what it brought, or undefined when the title's
// turn has not come. It is written down as one that brought nothing before it is opened, so a worker that is stopped
// meanwhile does not open it over and over.
export async function takePage(
    key: string,
    pageTurn: PageTurn
): Promise<((brought: PageBrought) => Promise<void>) | undefined> {
    const at = Date.now()
    let before: Tries | undefined
    try {
        await changeState(state => {
            const look = (state.looks[key] ??= {})
            const isNew = !look.page
            const page = (look.page ??= { at, misses: -1 })
            if (!hasTurn(state, key, page, pageTurn)) {
                // Written once a day, so a title that waits costs no writing at every check.
                const { asked = 0 } = look
                if (!isNew && (!hasWaited(page) || (asked > page.at && at - asked < DAY))) return false
                look.asked = at
                return true
            }
            const { isOpen: wasCutOff, ...tries } = page
            before = tries
            look.page = {
                ...(page.misses === 0 && !page.since
                    ? { misses: 0, since: page.at }
                    : { ...tries, misses: wasCutOff ? page.misses : Math.max(page.misses, 0) + 1 }),
                at,
                // The second in a row that is cut off waits like one that brought nothing.
                ...(wasCutOff ? {} : { isOpen: true })
            }
            look.asked = at
            state.pages.push({ key, at, cost: 1 })
            return true
        })
    } catch (error) {
        // A page that cannot be counted is opened only for the reader who is waiting for it.
        diag.warn("update-check", "a page for a chapter list could not be written down", { error })
        return pageTurn.isFirstList ? async () => {} : undefined
    }
    if (!before) return undefined
    const earlier = before
    return brought =>
        changeState(state => {
            const look = state.looks[key]
            const opened = state.pages.find(page => page.key === key && page.at === at)
            if (look?.page?.at === at) {
                delete look.page.isOpen
                if (brought === "more") {
                    look.page = { at, misses: 0 }
                    if (earlier.misses > 0 && earlier.since) siteWorks(state, key, "page")
                }
                if (brought === "blocked" || brought === "unopened") look.page = earlier
            }
            const names = pageTurn.named
            if (look && brought === "nothing" && names) look.named = { names, at, isSure: look.named?.names === names }
            if (opened && brought === "failed" && earlier.misses < 0) opened.cost = PAGES_PER_SITE / 4
            if (brought === "unopened") state.pages = state.pages.filter(page => page !== opened)
            return true
        }).catch(() => {})
}

export const namesShown = ({ named }: Look = {}): string | undefined => (named?.isSure ? named.names : undefined)

// The list of a site is read another way from now on, so what its opened pages did not show before says nothing.
export const forgetNames = (sourceId: string): Promise<void> =>
    changeState(({ looks }) => {
        for (const [key, look] of Object.entries(looks)) if (siteOf(key) === sourceId) delete look.named
        return true
    })

// Whether a title still waits for a page it asked for.
export const isWaiting = ({ page, asked = 0 }: Look = {}): boolean =>
    page !== undefined && asked > (page.misses < 0 ? 0 : page.at)
