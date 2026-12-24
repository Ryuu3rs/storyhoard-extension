const MINUTE_MS = 60_000
// No site is taken to count requests over a longer time than this.
const QUIET_MS = 6 * 60 * MINUTE_MS
// How many refusals next to an answer put a title behind the others: one, but every fourth time more, since a site
// that frees its requests one by one can refuse a good title once in every round.
const triesNeeded = (givenUp: number) => (givenUp % 4 === 3 ? 5 : 1)

export type LastChecked = Record<string, number>

// A stamp in the future was written while the device clock ran ahead. Trusting it would keep the title
// out of every run until the clock caught up, so it counts as never checked.
export function checkedAt(lastChecked: LastChecked, id: string, now: number): number | undefined {
    const last = lastChecked[id]
    return last === undefined || last > now ? undefined : last
}

// Titles refused since they were last read, where the title itself may be to blame and not only the site's limit.
// at: the last refusal. tries: how often the site answered another title around it. own: when it was given up for now.
export type Refused = Record<string, { at: number; tries: number; givenUp: number; own?: number }>

// steady: the site answered two requests in a row lately. lastAnswer: when it last answered before this run.
export type Site = { steady: boolean; lastAnswer: number }

export type AskOrder<T> = {
    lastChecked: LastChecked
    now: number
    refused?: Refused
    siteOf?: (item: T) => string
    site?: (item: T) => Site
}

// The order in which a run asks for titles: the one read longest ago first, whatever happened since. Only a title
// refused as the first of its site in a run goes second next time, behind one that shows whether the site answers,
// and once a refusal there shows that it is the title (see noteRefusal) it goes behind all others for one round.
// A site that answers one request at a time can show nothing that way, so there the title stays first until it is read
// or the site was quiet for QUIET_MS.
export function askOrder<T extends { id: string }>(items: readonly T[], order: AskOrder<T>): T[] {
    const { lastChecked, now, refused = {}, siteOf = () => "", site } = order
    const read = ({ id }: T) => checkedAt(lastChecked, id, now) ?? 0
    const turn = (item: T) => Math.max(read(item), Math.min(refused[item.id]?.own ?? 0, now))
    const oldestFirst = [...items].sort((a, b) => turn(a) - turn(b))
    const sites = new Map<string, T[]>()
    for (const item of oldestFirst) {
        const titles = sites.get(siteOf(item))
        if (titles) titles.push(item)
        else sites.set(siteOf(item), [item])
    }
    for (const titles of sites.values()) {
        const oldest = titles[0]!
        const mark = refused[oldest.id]
        if (!mark || mark.own || mark.tries % 2) continue
        const { steady, lastAnswer } = site?.(oldest) ?? { steady: false, lastAnswer: 0 }
        if (!steady) continue
        const given = ({ id }: T) => refused[id]?.own !== undefined
        // Not one refused since the site last answered. Failing that, the one read last is the likeliest to be answered.
        const lead =
            titles.find(t => t !== oldest && !given(t) && (refused[t.id]?.at ?? 0) <= lastAnswer) ??
            titles.reduce((a, b) => (!given(b) && (given(a) || read(b) > read(a)) ? b : a))
        titles.splice(titles.indexOf(lead), 1)
        titles.unshift(lead)
    }
    // Each site keeps the places its titles have among those of the other sites.
    return oldestFirst.map(item => sites.get(siteOf(item))!.shift()!)
}

// Notes a refusal, given how many requests the title's site had answered in this run before it.
export function noteRefusal(refused: Refused, id: string, now: number, site: Site & { answered: number }): void {
    const { answered, steady, lastAnswer } = site
    const before = refused[id]
    // Behind other titles it was only unlucky.
    if (answered > 0 && !(before && answered === 1)) return
    let tries = before && !before.own ? before.tries : 0
    // A refusal before the site's last answer may be from the time that answer used up, so it is no try.
    if (steady && (tries % 2 ? answered === 0 : answered === 1 && before!.at > lastAnswer)) tries += 1
    const givenUp = before?.givenUp ?? 0
    const own = tries >= triesNeeded(givenUp) || (answered === 0 && now - lastAnswer >= QUIET_MS)
    refused[id] = own ? { at: now, tries: 0, givenUp: givenUp + 1, own: now } : { at: now, tries, givenUp }
}

// A pause lasts a minute at least, so two answers closer together had no refusal between them.
export function answersInARow(stamps: readonly number[]): boolean {
    const latest = [...stamps].sort((a, b) => a - b).slice(-4)
    return latest.some((at, i) => i > 0 && at - latest[i - 1]! < MINUTE_MS)
}
