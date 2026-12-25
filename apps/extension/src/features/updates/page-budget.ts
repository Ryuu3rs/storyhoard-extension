import { diag } from "../../core/log"

// What this device knows about sites whose pages hold only a part of a chapter list, and the budget of the pages opened
// in background tabs to read the rest. Nothing here is synced: another device finds out for itself.

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
// Pages opened in any 24 hours, for one site and for all of them. Titles whose page brought nothing get at most two of
// a site's pages a day after that, and the first page of one that does not load takes up a quarter of the site's day, so
// titles that cannot be read this way leave the others their turn.
export const PAGES_PER_SITE = 24
export const PAGES_PER_DAY = 48
const REPEATS_PER_SITE = 2
const SHORTEST_WAIT = 4 * HOUR
const SITE_IS_SHORT_FOR = 30 * DAY
const MAX_LOOKS = 2000

// The key once held one time per title. Those still count, as a page that worked.
const STORAGE_KEY = "tabListRenderedAt"

// `misses`: how often in a row it brought nothing. -1 for a title that wants a page and has had none.
export type Tries = { at: number; misses: number }
export type Look = {
    page?: Tries
    address?: Tries
    // Its list was once looked for past the links of its page, so a chapter found past them now is new.
    seen?: boolean
}
export type State = {
    looks: Record<string, Look>
    pages: { site: string; at: number; cost: number }[]
    // When a site's links were last found to end below a chapter the site has.
    short: Record<string, number>
}

export const titleKey = (sourceId: string, sourceMangaId: string): string => `${sourceId}:${sourceMangaId}`
const siteOf = (key: string): string => key.slice(0, key.indexOf(":"))

// Whether what brought nothing before may be asked again: after 1, 2, 4, 8 and then every 16 days.
export const hasRested = ({ at, misses }: Tries): boolean =>
    misses < 1 || Date.now() - at >= DAY * 2 ** Math.min(misses - 1, 4)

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
    const kept: State = { looks: {}, pages: pages.filter(page => isPast(page.at, DAY)), short: {} }
    for (const [key, look] of Object.entries(looks)) {
        const { page, address, seen } = typeof look === "number" ? { page: { at: look, misses: 0 } } : (look as Look)
        kept.looks[key] = {
            ...(page && isPast(page.at) ? { page } : {}),
            ...(address && isPast(address.at) ? { address } : {}),
            ...(seen ? { seen } : {})
        }
    }
    for (const [site, at] of Object.entries(short)) if (isPast(at, SITE_IS_SHORT_FOR)) kept.short[site] = at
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
    // The titles of the library now. Only they share the budget, so one that was removed keeps nobody waiting.
    // Without them a title waits for no other.
    sharing?: ReadonlySet<string>
    // The reader opened a title that has no chapters at all. Its page is counted, but the others do not hold it back.
    isFirstList?: boolean
}

function hasTurn({ looks, pages }: State, key: string, page: Tries, { sharing, isFirstList }: PageTurn): boolean {
    const site = siteOf(key)
    const spent = pages.reduce((sum, page) => sum + (page.site === site ? page.cost : 0), 0)
    if (!isFirstList && (spent >= PAGES_PER_SITE || pages.length >= PAGES_PER_DAY)) return false
    if (page.misses < 0) return true
    const all = Object.entries(looks).filter(([other, look]) => look.page && (other === key || sharing?.has(other)))
    const own = all.filter(([other]) => siteOf(other) === site)
    if (page.misses > 0) {
        const repeats = own.filter(([, { page }]) => page!.misses > 1 && page!.at > Date.now() - DAY)
        return repeats.length < REPEATS_PER_SITE && hasRested(page)
    }
    const wanting = (some: [string, Look][]) => some.filter(([, { page }]) => page!.misses < 1).length
    const share = DAY * Math.max(wanting(own) / PAGES_PER_SITE, wanting(all) / PAGES_PER_DAY)
    return Date.now() - page.at >= Math.max(SHORTEST_WAIT, share)
}

// "blocked": a bot check stood in the way of a title that has no list at all. That says nothing of the title, and the
// reader is asked to open the site, so it does not wait longer the next time.
export type PageBrought = "more" | "nothing" | "failed" | "blocked"

// Takes a page for a title from the budget and answers what to call with what it brought, or undefined when the title's
// turn has not come. It is written down as one that brought nothing before it is opened, so a worker that is stopped
// meanwhile does not open it over and over.
export async function takePage(
    key: string,
    pageTurn: PageTurn
): Promise<((brought: PageBrought) => Promise<void>) | undefined> {
    const at = Date.now()
    const site = siteOf(key)
    let before: number | undefined
    try {
        await changeState(state => {
            const look = (state.looks[key] ??= {})
            const isFirst = !look.page
            const page = (look.page ??= { at, misses: -1 })
            if (!hasTurn(state, key, page, pageTurn)) return isFirst
            before = Math.max(page.misses, 0)
            look.page = { at, misses: before + 1 }
            state.pages.push({ site, at, cost: 1 })
            return true
        })
    } catch (error) {
        // A page that cannot be counted is opened only for the reader who is waiting for it.
        diag.warn("update-check", "a page for a chapter list could not be written down", { error })
        return pageTurn.isFirstList ? async () => {} : undefined
    }
    if (before === undefined) return undefined
    const misses = before
    return brought =>
        changeState(state => {
            const page = state.looks[key]?.page
            if (page?.at === at && brought === "more") page.misses = 0
            if (page?.at === at && brought === "blocked") page.misses = misses
            const opened = state.pages.find(page => page.at === at && page.site === site)
            if (opened && brought === "failed" && misses < 1) opened.cost = PAGES_PER_SITE / 4
            return true
        }).catch(() => {})
}
