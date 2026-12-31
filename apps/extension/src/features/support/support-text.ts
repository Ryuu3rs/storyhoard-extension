import { DETECTED_SOURCE_PREFIX } from "../../core/config"
import type { CheckedTitle } from "../../core/check-trace"
import type { LibraryManga, LogEntry } from "../../core/db/database"
import { orPlaceholder } from "../../core/one-line"
import { siteOf } from "../../core/repositories/former-ids"
import { numberedLabel, UNLISTED_SOURCE_LABEL } from "../../core/source-labels"
import { addressShape } from "./address-shape"
import type { SupportFacts, Switch } from "./facts"
import { redactor } from "./redact"

// The two texts a reader pastes into a public chat: the support log and the info on one title. One value per name, always
// under the same name, so a script can read them. They name titles, but no site, address, account or note.

const VERSION = 2
const MAX_LINES = 60
const MAX_TITLES = 6
const MAX_SITES = 4
const MIN_EVENTS = 5
const TITLE_EVENTS = 30
const FAR_ABOVE = 5
// How far a number stands above the chapter below it when the site must have written another number into that address:
// further than a series gets while the site lists only its newest chapters, or those and the first.
const STRAY_STEP = 2000
const STRAY_TIMES = 10
const STORAGE_NEARLY_FULL = 0.9
const ASKED_TOGETHER_MS = 10 * 60 * 1000

const GAVE_UP: Record<string, string> = {
    challenge: "the site asks to prove you are human",
    blocked: "the site refused",
    timeout: "no answer in time",
    network: "no answer",
    parse: "the answer could not be read",
    "disallowed-origin": "the link leads to another site",
    "request-limit": "too many pages for one title",
    empty: "the page showed no list",
    "no-tab": "the browser opened no tab",
    other: "another error"
}
const RELINK: Record<string, string> = {
    "no-link": "no link saved",
    "bad-link": "the link cannot be read",
    "site-off": "its site is off"
}
const RESTS = {
    own: "left alone for a day, its own list was bad",
    site: "left alone for a day, the lists of its site were bad"
}
// What a line of the event log may say beside its text. Everything else in it stays out.
const DETAILS = new Set(["prev", "latest", "was", "now", "by", "why", "added", "removed", "aborted", "until"])
const EVENT_SCOPES = new Set(["library", "background", "sites", "jobs"])

// The lines about one site end on its id, which can be a plain word. One that is gone has no label to put there.
const ABOUT_SITE = new Set(["update-check", "cover-backfill", "chapters", "add-site", "sites"])
const SITE_AT_END = /^((?:[^:]* (?:for|from)|paused) )(\S+)$/

const minute = (at: number | undefined) => {
    const date = new Date(at ?? NaN)
    return Number.isNaN(date.getTime()) ? "unknown" : date.toISOString().slice(0, 16).replace("T", " ")
}
const day = (at: number | undefined) => minute(at).split(" ")[0]!
const reasonOf = (cause: string) => {
    const code = /^http-(\d{3})$/.exec(cause)?.[1]
    return code ? `answered ${code}` : `${GAVE_UP[cause] ?? GAVE_UP["other"]}`
}
const idsOf = (map: Record<string, string[]> | undefined) => Object.values(map ?? {}).flat()
const sum = (counts: Record<string, number> | undefined) =>
    Object.values(counts ?? {}).reduce((total, count) => total + (Number.isFinite(count) ? count : 0), 0)
const parsed = (detail: string | undefined): Record<string, unknown> => {
    try {
        const value: unknown = JSON.parse(detail ?? "")
        return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {}
    } catch {
        return {}
    }
}
// The sites a title was on before, which no label may be left of. An id can also begin with where its catalog entry is.
const formerSitesOf = ({ id, formerIds = [] }: LibraryManga) =>
    [id, ...formerIds].flatMap(place => /^(?!(?:anilist|import|weeb):)(.+?):manga:/.exec(place)?.[1] ?? [])
const hostOf = (address: string | undefined) => {
    try {
        return new URL(address ?? "").hostname.replace(/^www\./, "")
    } catch {
        return ""
    }
}

function readerOf(facts: SupportFacts) {
    const { status, titles, sites, latest, stored, logs, waits, pages, rests } = facts
    const labelOf = new Map(facts.labels.map(({ id, position }) => [id, numberedLabel(position)]))
    const source = (id: string) => labelOf.get(id) ?? UNLISTED_SOURCE_LABEL
    const known = new Map(labelOf)
    const hosts = new Set<string>()
    for (const title of facts.library) {
        const { sourceId, sourceUrl, mangaUrl, lastReadChapterUrl } = title
        for (const site of [sourceId, ...formerSitesOf(title)]) {
            const bare = siteOf(site)
            for (const id of [site, bare]) if (!known.has(id)) known.set(id, labelOf.get(site) ?? UNLISTED_SOURCE_LABEL)
            hosts.add(bare.replace(/^www\./, ""))
        }
        for (const address of [sourceUrl, mangaUrl, lastReadChapterUrl]) hosts.add(hostOf(address))
    }
    for (const { host, domains, name, suggestion } of facts.labels)
        for (const site of [host, name, suggestion, ...domains]) if (site) hosts.add(site.replace(/^\*\.|^www\./, ""))
    const clean = redactor({ sources: known, sites: hosts, secrets: facts.secrets })
    const nameOf = (title: LibraryManga) => `"${orPlaceholder(clean.title(title.title), "(untitled)")}"`

    const listOf = (id: string) => {
        const { listAt, count, first, last, below } = titles[id] ?? ({} as Partial<CheckedTitle>)
        if (count !== undefined) return { count, first, last, below, at: listAt }
        return stored[id] && { ...stored[id], at: undefined }
    }
    const verified = (status?.needsVerify ?? []).flatMap(row => idsOf(row.titleIds))
    const stopped = new Set([...verified, ...idsOf(status?.skippedTitleIds), ...idsOf(status?.notReachedIds)])
    const refused = (id: string) => titles[id]?.why !== undefined
    // The titles of a site nobody asked it for, because it had just turned another one away.
    const isHeld = ({ id, sourceId }: LibraryManga) =>
        stopped.has(id) &&
        sites[sourceId]?.mangaId !== id &&
        !(refused(id) && titles[id]!.at >= (sites[sourceId]?.at ?? 0) - ASKED_TOGETHER_MS)
    const heldAt = (sourceId: string) =>
        facts.library.filter(title => title.sourceId === sourceId && isHeld(title)).length
    const waitText = (id: string) => {
        const wait = waits[id]
        if (wait === "site") return `waits for a page, the ${pages.perSite} a day of its site are used up`
        if (wait === "day") return `waits for a page, the ${pages.perDay} a day of all sites are used up`
        return wait && "waits for a page, other titles go first"
    }
    const listRow = new Map((status?.listTitles ?? []).map(row => [row.mangaId, row.kind]))
    const relink = new Map(idsOf(status?.relinkTitleIds).map(id => [id, undefined as string | undefined]))
    for (const { mangaId, reason } of status?.relinkTitles ?? []) relink.set(mangaId, reason)

    // Newest first, so the first one found is the last time the number jumped.
    const moves = new Map<string, { at: number; to: unknown; by: string }>()
    for (const { ts, scope, detail } of logs) {
        if (scope !== "library" || !detail?.includes('"was"')) continue
        const { mangaId, was, now, by } = parsed(detail)
        if (typeof mangaId !== "string" || moves.has(mangaId) || was === now) continue
        moves.set(mangaId, { at: ts, to: now, by: String(by) })
    }

    // Where the latest number came from, and the address it was read from.
    const origin = (title: LibraryManga) => {
        const { id, latestChapterNumber: shown, latestWas, latestChapterAt } = title
        const row = latest[id]
        const move = moves.get(id)
        const readHere = title.lastReadChapterNumber === shown ? title.lastReadChapterUrl : undefined
        const address = row?.number === shown ? row?.url : readHere
        const last = listOf(id)?.last
        const from = () => {
            if (move && move.to === shown && move.by !== "unknown") return move.by
            if (latestWas && latestWas.at === undefined && latestWas.left === shown)
                return latestWas.given ? "account" : "typed"
            if (!row || row.number !== shown) return readHere ? "reading" : "unknown"
            if (row.visit) return "visit"
            if (row.sourceId !== title.sourceId) return "earlier source"
            if (last === undefined || row.number <= last) return "list"
            return title.lastReadChapterNumber === shown ? "visit" : "earlier list or visit"
        }
        return { from: from(), at: (move?.to === shown ? move?.at : undefined) ?? latestChapterAt, address }
    }

    // A list read by an older version tells only where it starts, not the chapter below the last.
    const isStray = (shown: number, list: ReturnType<typeof listOf>, read: number) => {
        const below = list?.below ?? list?.first
        if (!list || below === undefined || read > below + FAR_ABOVE) return false
        return shown - below >= STRAY_STEP && shown >= STRAY_TIMES * Math.max(below, list.count)
    }

    const oddness = (title: LibraryManga): { rank: number; why: string[] } => {
        const { id, latestChapterNumber: shown = -1, lastReadChapterNumber: read = -1 } = title
        const list = listOf(id)
        const last = list?.last ?? title.latestWas?.number
        const found: [number, string][] = []
        if (last !== undefined && shown > last + FAR_ABOVE) found.push([0, "latest is far above the end of the list"])
        else if (isStray(shown, list, read)) found.push([1, "latest is far above the chapter below it"])
        if (list?.count === 0 || listRow.get(id) === "empty") found.push([2, "empty list"])
        if (last !== undefined && read > last) found.push([2, "list ends below the chapter read"])
        else if (listRow.get(id) === "short") found.push([2, "list ends below a chapter known before"])
        if (refused(id) && !relink.has(id)) found.push([3, "last check gave up"])
        if (latest[id] && origin(title).from === "earlier source") found.push([4, "latest is from an earlier source"])
        if (relink.has(id)) found.push([5, RELINK[relink.get(id) ?? ""] ?? "needs a new link"])
        if (isHeld(title)) found.push([6, "held back, its site is paused"])
        if (waits[id]) found.push([6, waitText(id)!])
        if (rests[id]) found.push([6, RESTS[rests[id]]])
        found.sort((a, b) => a[0] - b[0])
        return { rank: found[0]?.[0] ?? Infinity, why: found.map(([, text]) => text) }
    }

    const titleLines = (title: LibraryManga): string[] => {
        const { id, latestChapterNumber: shown, lastReadChapterNumber: read } = title
        const list = listOf(id)
        const { from, at, address } = origin(title)
        const checked = titles[id]
        const ends = title.latestWas?.at === undefined ? title.latestWas?.number : undefined
        const span = list?.last === undefined ? "" : `, ${list.first} to ${list.last}`
        const outcome = () => {
            if (isHeld(title)) return "held back, its site is paused"
            if (checked?.why) return `gave up, ${reasonOf(checked.why)}`
            if (relink.has(id)) return "not checked, needs a link"
            if (title.manualTracking || title.onHold) return "not checked, turned off by the reader"
            if (listRow.get(id) === "visit") return "not checked, updates on a visit"
            if (waits[id]) return waitText(id)!
            if (!checked) return "unknown"
            return checked.listAt === checked.at ? "list read" : "no list read this time"
        }
        const when = Math.max(facts.lastChecked[id] ?? -Infinity, checked?.at ?? -Infinity)
        const { why } = oddness(title)
        return [
            `- ${nameOf(title)} (${source(title.sourceId)})`,
            `  read: ${read ?? "none"} | latest: ${shown ?? "none"}` +
                (shown === undefined ? "" : ` (from: ${from}, ${day(at)})`) +
                (address && shown !== undefined ? ` | address: ${addressShape(address, shown)}` : ""),
            `  list: ${list ? `${list.count} chapters${span}` : ends === undefined ? "unknown" : `ends at ${ends}`}` +
                (list?.at ? ` (${day(list.at)})` : list ? " (saved here)" : "") +
                ` | last check: ${Number.isFinite(when) ? minute(when) : "never"}, ${outcome()}`,
            ...(why.length > 0 ? [`  odd: ${why.join("; ")}`] : [])
        ]
    }

    const hostsOf = (sourceId: string) =>
        new Set([
            ...(facts.labels.find(({ id }) => id === sourceId)?.domains ?? []).map(domain =>
                domain.replace(/^\*\.|^www\./, "")
            ),
            ...facts.library.filter(title => title.sourceId === sourceId).map(({ sourceUrl }) => hostOf(sourceUrl))
        ])
    const siteLines = (sourceId: string): string[] => {
        const site = sites[sourceId]
        const rules = facts.rules[sourceId]
        const own = facts.library.filter(title => title.sourceId === sourceId)
        const isAsked = (status?.needsVerify ?? []).some(row =>
            idsOf(row.titleIds).some(id => own.some(t => t.id === id))
        )
        const stoppedHere = own.filter(({ id }) => stopped.has(id)).length
        const until = Math.max(
            status?.pausedUntil?.[sourceId] ?? 0,
            ...[`source:${sourceId}`, ...hostsOf(sourceId)].map(key => facts.backoff[key]?.until ?? 0)
        )
        const kind = sourceId.startsWith(DETECTED_SOURCE_PREFIX) ? "detected" : rules?.added ? "added" : "built in"
        const access = facts.access[sourceId]
        const isIn = [...hostsOf(sourceId)].some(host => facts.sessions.includes(host))
        const hint = isAsked
            ? `: ${stoppedHere} title(s) - open the site once, then check again`
            : `: ${own.length} title(s)`
        const waiting = own.filter(({ id }) => waits[id]).length
        const used = pages.used[sourceId]
        const goesOn = site?.why && own.length > 1 && heldAt(sourceId) === 0 && until <= facts.at
        const why = site?.why ?? (own.some(({ id }) => stopped.has(id)) ? "blocked" : undefined)
        return [
            `- ${source(sourceId)}${hint}`,
            ...(site ? [`  asked ${minute(site.at)}: ${site.steps.join(", ")}`] : []),
            `  gave up: ${why ? reasonOf(why) : "no"}${site ? ` | waited: ${site.seconds} s` : ""}` +
                ` | held back: ${heldAt(sourceId)}${goesOn ? ", its other titles go on" : ""}${until > facts.at ? ` | paused until: ${minute(until)}` : ""}`,
            ...(waiting > 0 || used
                ? [
                      `  pages used today: ${used ?? 0} of ${pages.perSite} here, ${pages.all} of ${pages.perDay} in all` +
                          ` | titles waiting for one: ${waiting}`
                  ]
                : []),
            `  titles: ${own.length} | kind: ${kind}${rules ? `, rules from ${day(rules.at)}` : ""}` +
                ` | access: ${access === undefined ? "unknown" : access ? "given" : "not given"}` +
                ` | browser session: ${isIn ? "on" : "off"}`
        ]
    }

    const eventLine = ({ ts, level, scope, message, detail }: LogEntry) => {
        const said = Object.entries(parsed(detail)).filter(
            ([name, value]) =>
                DETAILS.has(name) &&
                ["number", "boolean", ...(EVENT_SCOPES.has(scope) ? ["string"] : [])].includes(typeof value)
        )
        const valueOf = (value: unknown) => (typeof value === "string" ? clean.line(value) : value)
        const more = said.map(
            ([name, value]) => `${name}: ${name === "until" ? minute(Number(value)) : valueOf(value)}`
        )
        const text = ABOUT_SITE.has(scope)
            ? message.replace(
                  SITE_AT_END,
                  (_, start: string, id: string) => start + (known.get(id) ?? UNLISTED_SOURCE_LABEL)
              )
            : message
        const start = `${minute(ts)} ${level === "info" ? "" : `${level} `}${clean.line(scope)}`
        return `${start}: ${clean.line(text)}${more.length > 0 ? ` (${more.join(", ")})` : ""}`
    }
    return { source, oddness, titleLines, siteLines, eventLine, heldAt, isHeld, stopped }
}

const syncText = ({ on, at, result }: Switch) =>
    on ? `on, last ${at ? minute(at) : "never"}${result ? `, ${result}` : ""}` : "off"

function settingLines(facts: SupportFacts): string[] {
    const { updated, started, status, checkEvery, nextCheck, storageUsed, library } = facts
    const lastCheck = Math.max(status?.checkedAt ?? 0, ...Object.values(facts.lastChecked).filter(Number.isFinite))
    const since = updated ? ` (updated${updated.from ? ` from ${updated.from}` : ""}, ${minute(updated.at)})` : ""
    const used = storageUsed === undefined ? "unknown" : `${Math.round(storageUsed * 100)}% used`
    return [
        `made: ${minute(facts.at)} (all times UTC)`,
        `app: ${facts.app}${since}`,
        `browser: ${facts.browser} | system: ${facts.system}`,
        `library: ${library.length} title(s) on ${new Set(library.map(({ sourceId }) => sourceId)).size} site(s)`,
        `checks: ${checkEvery === undefined ? "unknown" : checkEvery ? `every ${checkEvery} min` : "off"}` +
            ` | last: ${lastCheck ? minute(lastCheck) : "never"} | next: ${nextCheck ? minute(nextCheck) : "none"}`,
        `background started: ${started ? `${minute(started.at)} (${started.why})` : "unknown"}`,
        `account sync: ${syncText(facts.account)} | gist: ${syncText(facts.gist)} | AniList: ${syncText(facts.anilist)}`,
        `storage: ${used}${(storageUsed ?? 0) > STORAGE_NEARLY_FULL ? ", nearly full" : ""}` +
            ` | last safety copy: ${facts.safetyCopy ? minute(facts.safetyCopy) : "none"}`
    ]
}

// Lines that say the same are one, the newest, with how many there are and since when: a title without a cover tells so at every look,
// and would leave no room for what happened to the library. A site is paused until another time each time.
// How a latest number went up and down is told by the order of its lines.
function eventLines(logs: readonly LogEntry[], room: number, eventLine: (entry: LogEntry) => string): string[] {
    const told = new Map<string, { line: string; times: number; since: string }>()
    for (const entry of logs) {
        const line = eventLine(entry)
        const since = minute(entry.ts)
        const isOwn = entry.message.startsWith("latest number jumped")
        const said = isOwn ? `${told.size}` : line.slice(since.length).replace(/until: [\d-]{10} [\d:]{5}\)$/, "")
        const { line: newest = line, times = 0 } = told.get(said) ?? {}
        told.set(said, { line: newest, times: times + 1, since })
    }
    const lines = [...told.values()].slice(0, room)
    if (lines.length === 0) return ["- none"]
    return lines.map(({ line, times, since }) => `- ${line}${times > 1 ? ` x${times} since ${since}` : ""}`)
}

const andMore = (all: readonly unknown[], shown: number, what: string) =>
    all.length > shown ? [`- and ${all.length - shown} more ${what}`] : []

export function supportLog(facts: SupportFacts): string {
    const { status, library } = facts
    const { oddness, titleLines, siteLines, eventLine, stopped } = readerOf(facts)
    const head = [`StoryHoard support log (format ${VERSION})`, ...settingLines(facts)]
    if (status) {
        const counts: [string, number][] = [
            ["failed", status.failed],
            ["needs verify", sum(Object.fromEntries((status.needsVerify ?? []).map(({ count }, row) => [row, count])))],
            ["skipped", sum(status.skippedSources)],
            ["needs relink", sum(status.needsRelink)],
            ["updates on a visit", sum(status.trackingOnly)],
            ["empty list", sum(status.emptyLists)],
            ["short list", sum(status.shortLists)]
        ]
        const wrong = counts.filter(([, count]) => count > 0).map(([name, count]) => `${name}: ${count}`)
        head.push(
            `last check of all: ${minute(status.checkedAt)} | checked: ${status.checked} | updated: ${status.updated}`,
            `problems: ${wrong.join(" | ") || "none"}`
        )
    }

    const odd = library
        .map(title => ({ title, ...oddness(title) }))
        .filter(({ rank }) => Number.isFinite(rank))
        .sort((a, b) => a.rank - b.rank || (b.title.latestChapterNumber ?? 0) - (a.title.latestChapterNumber ?? 0))
    const held = odd.filter(({ rank, why }) => rank === 6 && why.every(text => text !== RESTS.own))
    // The titles that wait for their site are all alike and counted there.
    const shownTitles = odd.filter(row => !held.includes(row)).slice(0, MAX_TITLES)
    const titles = shownTitles.flatMap(({ title }) => titleLines(title))

    const bad = new Map<string, number>()
    for (const { id, sourceId } of library)
        if (
            stopped.has(id) ||
            facts.waits[id] ||
            facts.rests[id] ||
            facts.titles[id]?.why ||
            facts.titles[id]?.count === 0
        )
            bad.set(sourceId, (bad.get(sourceId) ?? 0) + 1)
    const badSites = [...bad].sort((a, b) => b[1] - a[1]).map(([sourceId]) => sourceId)
    const sites = badSites.slice(0, MAX_SITES).flatMap(siteLines)

    const body = [
        "",
        `titles with something odd: ${odd.length}`,
        ...titles,
        ...andMore(odd, shownTitles.length, "title(s)"),
        "",
        `sites with a problem: ${badSites.length}`,
        ...sites,
        ...andMore(badSites, MAX_SITES, "site(s)"),
        "",
        "last events:"
    ]
    const events = facts.logs.filter(({ level, scope }) => level !== "info" || EVENT_SCOPES.has(scope))
    const room = Math.max(MIN_EVENTS, MAX_LINES - head.length - body.length - 1)
    return [...head, ...body, ...eventLines(events, room, eventLine)].join("\n")
}

export function titleInfo(facts: SupportFacts, id: string): string | undefined {
    const title = facts.library.find(row => row.id === id)
    if (!title) return undefined
    const { titleLines, siteLines, eventLine } = readerOf(facts)
    const events = facts.logs.filter(({ detail }) => parsed(detail)["mangaId"] === id)
    return [
        `StoryHoard title info (format ${VERSION})`,
        `made: ${minute(facts.at)} (all times UTC) | app: ${facts.app} | browser: ${facts.browser} | system: ${facts.system}`,
        "",
        ...titleLines(title),
        "",
        "its site:",
        ...siteLines(title.sourceId),
        "",
        "its last events:",
        ...eventLines(events, TITLE_EVENTS, eventLine)
    ].join("\n")
}
