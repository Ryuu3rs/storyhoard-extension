import { matchesSourceDomain } from "@amr/source-sdk"
import { sourceRegistry } from "@amr/sources"
import { isDetectedSourceId, DETECTED_SOURCE_PREFIX } from "./detected-site"
import { rowOrigin } from "./arch-sources"
import {
    db,
    trackKeys,
    trackStores,
    type LibraryManga,
    type StoredArchProfile,
    type VersionRecord
} from "../../core/db/database"
import { listArchProfileRows } from "../../core/repositories/sources"
import { KeyedView, ViewSummary, rowKeys } from "../../core/views/keyed-view"
import { titleRows } from "../../core/views/title-rows"
import { getCachedOfficialSites, isOfficialHost, isVerifiedOfficialHost, type OfficialSite } from "./official-sources"
import {
    appendNewSources,
    buildLabelMap,
    moveInOrder,
    numberedLabel,
    orderedSourceIds,
    sanitizeSourceName,
    sortSourcePrefs,
    type SourceLabelInfo,
    type SourcePref
} from "../../core/source-labels"

type KnownSource = {
    id: string
    domains: string[]
    // How often each address (scheme, host and port) on one of the source's own domains appears in the
    // user's saved links for it.
    origins: Map<string, number>
    suggestion?: string
    registered: boolean
    addedSite: boolean
    usage: number
}

function profileFields(profile: unknown): { id?: string; name?: string; domains: string[] } {
    const raw = (profile ?? {}) as { id?: unknown; name?: unknown; domains?: unknown }
    return {
        ...(typeof raw.id === "string" ? { id: raw.id } : {}),
        ...(typeof raw.name === "string" && raw.name.trim() ? { name: raw.name.trim() } : {}),
        domains: Array.isArray(raw.domains) ? raw.domains.filter((d): d is string => typeof d === "string") : []
    }
}

// Every title row by id, every ranking row and every added-site profile, kept current by change events.
const versionRows = new KeyedView<VersionRecord>({
    tables: ["versions"],
    keysOf: rowKeys,
    loadAll: async () => new Map((await db.versions.toArray()).map(row => [row.id, row])),
    load: async ids =>
        new Map((await db.versions.bulkGet([...ids])).flatMap(row => (row ? [[row.id, row] as const] : [])))
})
const profileRows = new KeyedView<StoredArchProfile>({
    tables: ["archProfiles"],
    keysOf: rowKeys,
    loadAll: async () => new Map((await listArchProfileRows()).map(row => [row.id, row])),
    load: async ids =>
        new Map((await db.archProfiles.bulkGet([...ids])).flatMap(row => (row ? [[row.id, row] as const] : [])))
})

type TitleLink = { sourceId?: string; urls: URL[] }

// A title's source and its parsed links, worked out once per stored row: a row a change replaced is a new object.
const titleLinks = new WeakMap<LibraryManga, TitleLink>()
function linksOf(title: LibraryManga): TitleLink {
    let entry = titleLinks.get(title)
    if (!entry) {
        entry = {
            ...(typeof title.sourceId === "string" && title.sourceId !== "" ? { sourceId: title.sourceId } : {}),
            urls: [webUrl(title.mangaUrl), webUrl(title.sourceUrl)].filter((u): u is URL => u !== undefined)
        }
        titleLinks.set(title, entry)
    }
    return entry
}

const sortedValues = <T>(rows: ReadonlyMap<string, T>): T[] => [...rows.keys()].sort().map(key => rows.get(key)!)

// Built again only when a title, ranking row or added site changed, or the registry's adapters did.
const knownSources = new ViewSummary([titleRows, versionRows, profileRows], async () =>
    gatherKnownSources(
        sortedValues(await titleRows.read()),
        sortedValues(await versionRows.read()),
        sortedValues(await profileRows.read())
    )
)
let knownRegistry: readonly unknown[] = []

async function readKnownSources(): Promise<ReadonlyMap<string, Readonly<KnownSource>>> {
    const registry = sourceRegistry.list()
    if (registry.length !== knownRegistry.length || registry.some((adapter, i) => adapter !== knownRegistry[i])) {
        knownSources.invalidate()
        knownRegistry = registry
    }
    return knownSources.read()
}

// Every source the user has or could see: titles filed under it, ranked versions, added sites, and the
// bundled registry. The registry is last in line when numbers are first handed out. Each list is in id order,
// the order the stores keep them in.
function gatherKnownSources(
    titles: readonly LibraryManga[],
    versions: readonly VersionRecord[],
    profiles: readonly StoredArchProfile[]
): Map<string, KnownSource> {
    const known = new Map<string, KnownSource>()
    const touch = (id: string): KnownSource => {
        let entry = known.get(id)
        if (!entry) {
            entry = { id, domains: [], origins: new Map(), registered: false, addedSite: false, usage: 0 }
            known.set(id, entry)
        }
        return entry
    }

    const titleCounts = new Map<string, number>()
    for (const title of titles) {
        const { sourceId } = linksOf(title)
        if (sourceId !== undefined) titleCounts.set(sourceId, (titleCounts.get(sourceId) ?? 0) + 1)
    }
    // Sorted as the sourceId index orders its keys, so numbers are handed out exactly as before.
    for (const id of [...titleCounts.keys()].sort()) touch(id).usage += titleCounts.get(id)!
    // A title's own ranking row only repeats the title counted above, so one left behind after the title
    // moved or was removed does not keep its source listed. Neither does any ranking row of a detected site,
    // which only ever ranks its own titles.
    const ranked = new Set<string>()
    for (const v of versions) {
        if (v.observedVia !== "own-source" && !isDetectedSourceId(v.sourceId)) ranked.add(v.sourceId)
    }
    for (const id of ranked) {
        if (typeof id === "string" && id !== "") touch(id).usage += 1
    }
    for (const row of profiles) {
        if (rowOrigin(row) !== "user") continue
        const fields = profileFields(row.profile)
        const entry = touch(fields.id ?? row.id)
        entry.usage += 1
        entry.addedSite = true
        entry.domains = fields.domains
        if (fields.name) entry.suggestion = fields.name
    }
    for (const adapter of sourceRegistry.list()) {
        const entry = touch(adapter.manifest.id)
        entry.registered = true
        entry.domains = adapter.manifest.domains.length > 0 ? [...adapter.manifest.domains] : entry.domains
        if (adapter.manifest.name) entry.suggestion = adapter.manifest.name
    }
    for (const entry of known.values()) {
        if (isDetectedSourceId(entry.id) && entry.domains.length === 0) {
            entry.domains = [entry.id.slice(DETECTED_SOURCE_PREFIX.length)]
        }
    }
    const links = new Map<string, URL[][]>()
    for (const title of titles) {
        const { sourceId, urls } = linksOf(title)
        if (sourceId === undefined || !known.has(sourceId) || urls.length === 0) continue
        const list = links.get(sourceId) ?? []
        list.push(urls)
        links.set(sourceId, list)
    }
    for (const entry of known.values()) {
        const titles = links.get(entry.id) ?? []
        // A source with no domain of its own answers wherever its titles point.
        if (entry.domains.length === 0) entry.domains = [...new Set(titles.map(urls => bareHost(urls[0]!.hostname)))]
        // A title link outside the source's own domains never names or addresses the source.
        for (const urls of titles) {
            const url = urls.find(u => onSourceDomain(u.hostname, entry.domains))
            if (url) entry.origins.set(url.origin, (entry.origins.get(url.origin) ?? 0) + 1)
        }
    }
    return known
}

function webUrl(url: unknown): URL | undefined {
    if (typeof url !== "string") return undefined
    try {
        const parsed = new URL(url)
        return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed : undefined
    } catch {
        return undefined
    }
}

function bareHost(host: string): string {
    return host
        .toLowerCase()
        .replace(/\.$/, "")
        .replace(/^www\./, "")
}

// True when a host is one of the domains, counting www.<domain> and <domain> as the same site.
export function onSourceDomain(host: string, domains: readonly string[]): boolean {
    if (matchesSourceDomain(host, domains)) return true
    return matchesSourceDomain(
        bareHost(host),
        domains.map(domain => (domain.startsWith("*.") ? domain : bareHost(domain)))
    )
}

function mostUsed(counts: Map<string, number>): string | undefined {
    let best: string | undefined
    let bestCount = 0
    for (const [key, count] of counts) {
        if (count > bestCount || (count === bestCount && best !== undefined && key < best)) {
            best = key
            bestCount = count
        }
    }
    return best
}

// The site the user's own saved titles on this source point at most, www and bare counted together.
function usedHost(source: Readonly<KnownSource>): string | undefined {
    const counts = new Map<string, number>()
    for (const [origin, count] of source.origins) {
        const host = bareHost(new URL(origin).hostname)
        counts.set(host, (counts.get(host) ?? 0) + count)
    }
    return mostUsed(counts)
}

// The exact address (scheme, host and port) the user's titles use most on that site.
function usedOrigin(source: Readonly<KnownSource>): string | undefined {
    const host = usedHost(source)
    if (!host) return undefined
    return mostUsed(new Map([...source.origins].filter(([origin]) => bareHost(new URL(origin).hostname) === host)))
}

// The address shown beside a source: the host the user's own saved titles point at most, else the
// first domain the source answers on.
function shownHost(source: Readonly<KnownSource>): string | undefined {
    return usedHost(source) ?? source.domains[0]?.replace(/^www\./, "")
}

function firstSeenOrder(known: ReadonlyMap<string, Readonly<KnownSource>>, ids: string[]): string[] {
    return [...ids].sort((a, b) => known.get(b)!.usage - known.get(a)!.usage || (a < b ? -1 : a > b ? 1 : 0))
}

// Only sources the user actually has take a stored place, so a site they add next is numbered right
// after their own, not after the bundled ones they never touch. `also` forces one more id in.
function newRows(
    known: ReadonlyMap<string, Readonly<KnownSource>>,
    stored: readonly SourcePref[],
    also?: string
): SourcePref[] {
    const have = new Set(stored.map(p => p.sourceId))
    const fresh = firstSeenOrder(
        known,
        [...known.keys()].filter(id => !have.has(id) && (known.get(id)!.usage > 0 || id === also))
    )
    return appendNewSources(stored, fresh, Date.now())
}

// Hands a place in the order to every source seen for the first time, after all existing ones, and
// returns the rows for the sources that exist now. Rows for sources that no longer exist stay stored
// (so their place returns with them) but take no number.
// The write lock is taken only when there is a new row to store; the rows are read again under it.
async function syncPrefs(known: ReadonlyMap<string, Readonly<KnownSource>>, also?: string): Promise<SourcePref[]> {
    const current = await db.sourcePrefs.toArray()
    if (newRows(known, current, also).length === 0) {
        return sortSourcePrefs(current).filter(p => known.has(p.sourceId))
    }
    return db.transaction("rw", db.sourcePrefs, async () => {
        const stored = await db.sourcePrefs.toArray()
        const added = newRows(known, stored, also)
        if (added.length > 0) {
            await trackKeys(
                "sourcePrefs",
                added.map(p => p.sourceId),
                () => db.sourcePrefs.bulkPut(added)
            )
        }
        return sortSourcePrefs([...stored, ...added]).filter(p => known.has(p.sourceId))
    })
}

// Callers that ask while a list is being built share it. A rename or move drops it, so the list they return
// after their write is built fresh.
let labelsInFlight: Promise<SourceLabelInfo[]> | undefined

export function listSourceLabels(): Promise<SourceLabelInfo[]> {
    if (!labelsInFlight) {
        const run = buildSourceLabels().finally(() => {
            if (labelsInFlight === run) labelsInFlight = undefined
        })
        labelsInFlight = run
    }
    return labelsInFlight
}

async function buildSourceLabels(): Promise<SourceLabelInfo[]> {
    const known = await readKnownSources()
    const stored = await syncPrefs(known)
    const placed = new Set(stored.map(p => p.sourceId))
    const unplaced = [...known.keys()].filter(id => !placed.has(id)).sort()
    // Stored places can have gaps (a source the user no longer has keeps its row), so unplaced sources go
    // after the highest stored place, never into a gap where they would tie with and jump a stored one.
    const after = stored.reduce((max, p) => Math.max(max, p.position), -1) + 1
    const prefs: SourcePref[] = [
        ...stored,
        ...unplaced.map((sourceId, index) => ({ sourceId, position: after + index, updatedAt: 0 }))
    ]
    const sites = await getCachedOfficialSites()
    const labels = buildLabelMap(prefs)
    return prefs.map((pref, index) => {
        const source = known.get(pref.sourceId)!
        const candidate = shownHost(source)
        // A site on the official list is never named in the app (D6), so it shows no address and suggests no
        // name. Any match counts, a site the weeb.ltd feed added included: hiding is the safe side. Only a
        // verified one is labelled Official.
        const listedHost = (test: (host: string, list: readonly OfficialSite[]) => boolean) =>
            source.domains.some(domain => test(domain, sites)) || (candidate !== undefined && test(candidate, sites))
        const hidden = listedHost(isOfficialHost)
        const official = listedHost(isVerifiedOfficialHost)
        const host = hidden ? undefined : candidate
        const suggestion = hidden ? undefined : (source.suggestion ?? host)
        return {
            id: pref.sourceId,
            position: index + 1,
            label: labels.get(pref.sourceId) ?? numberedLabel(index + 1),
            ...(pref.name !== undefined ? { name: pref.name } : {}),
            used: source.usage > 0,
            official,
            ...(suggestion ? { suggestion } : {}),
            ...(host ? { host } : {}),
            domains: [...source.domains],
            registered: source.registered || !source.addedSite
        }
    })
}

export type SourcePingTarget = { id: string; used: boolean; origin?: string; domains: string[] }

// What the reachability check may knock on for each source: its own domains, and the address on one of them
// the user's titles use most. Never an address from a title link outside those domains.
export async function listSourcePingTargets(): Promise<SourcePingTarget[]> {
    const known = await readKnownSources()
    return [...known.values()].map(source => {
        const origin = usedOrigin(source)
        return { id: source.id, used: source.usage > 0, ...(origin ? { origin } : {}), domains: [...source.domains] }
    })
}

export async function labelForSource(sourceId: string): Promise<string> {
    const infos = await listSourceLabels()
    return infos.find(info => info.id === sourceId)?.label ?? numberedLabel(infos.length + 1)
}

export async function setSourceName(sourceId: string, rawName: string | null): Promise<void> {
    const known = await readKnownSources()
    if (!known.has(sourceId)) throw new Error("Unknown source")
    await syncPrefs(known, sourceId)
    const name = rawName === null ? undefined : sanitizeSourceName(rawName)
    await trackKeys("sourcePrefs", [sourceId], () =>
        db.transaction("rw", db.sourcePrefs, async () => {
            const row = await db.sourcePrefs.get(sourceId)
            if (!row) return
            const { name: _drop, ...rest } = row
            await db.sourcePrefs.put({ ...rest, ...(name !== undefined ? { name } : {}), updatedAt: Date.now() })
        })
    )
    labelsInFlight = undefined
}

// Moves one source to a one-based place. Every source is then marked as ordered by the user.
export async function moveSource(sourceId: string, to: number): Promise<void> {
    const known = await readKnownSources()
    if (!known.has(sourceId)) throw new Error("Unknown source")
    await trackStores(["sourcePrefs"], () => moveSourceRows(known, sourceId, to))
    labelsInFlight = undefined
}

async function moveSourceRows(
    known: ReadonlyMap<string, Readonly<KnownSource>>,
    sourceId: string,
    to: number
): Promise<void> {
    await db.transaction("rw", db.sourcePrefs, async () => {
        const stored = await db.sourcePrefs.toArray()
        const all = sortSourcePrefs([...stored, ...newRows(known, stored, sourceId)])
        const live = all.filter(p => known.has(p.sourceId))
        const stale = all.filter(p => !known.has(p.sourceId))
        const nextIds = moveInOrder(
            live.map(p => p.sourceId),
            sourceId,
            to
        )
        const byId = new Map(all.map(p => [p.sourceId, p]))
        const now = Date.now()
        const rows: SourcePref[] = [
            ...nextIds.map(id => ({ ...byId.get(id)!, ranked: true as const, updatedAt: now })),
            ...stale
        ].map((row, position) => ({ ...row, position }))
        await db.sourcePrefs.bulkPut(rows)
    })
}

// The sources the user has put in an order, best first. Empty until they reorder, so the ranker keeps
// its own judgement for anyone who never has.
export async function getRankedSourceOrder(): Promise<string[]> {
    return orderedSourceIds((await db.sourcePrefs.toArray()).filter(p => p.ranked === true))
}
