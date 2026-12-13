// Covers a site served in place of the real one: a lazy-load spinner, a 1x1 spacer, an inline SVG
// loader. A site sends the same placeholder for every title it has no art for, so one image shared by
// different works is a placeholder even when its address looks ordinary.

import { normalizeTitle } from "@amr/normalize"
import { SITE_BASE } from "../../core/config"
import { isPlaceholderCoverUrl } from "../../core/cover-url"
import { isAnimatedBlob } from "./animated-image"
import { isHostnameTitle } from "../sources"

export { isPlaceholderCoverUrl } from "../../core/cover-url"

export type CoverRow = {
    id: string
    title: string
    coverUrl?: string | undefined
    anilistId?: number | undefined
    workId?: string | undefined
}

// The metadata catalogs and weeb.ltd serve one cover per work, never a site's stand-in image, so a
// cover from them that several entries share is the same work's art.
function catalogCoverHosts(): string[] {
    const hosts = ["anilist.co", "myanimelist.net", "weeb.ltd"]
    try {
        hosts.push(new URL(SITE_BASE).hostname)
    } catch {
        // A malformed dev override leaves the built-in hosts.
    }
    return hosts
}

export function isCatalogCoverUrl(url: string | undefined): boolean {
    if (!url) return false
    let host: string
    try {
        host = new URL(url).hostname.toLowerCase()
    } catch {
        return false
    }
    return catalogCoverHosts().some(known => host === known || host.endsWith(`.${known}`))
}

function idKeys(row: CoverRow): string[] {
    const keys: string[] = []
    if (row.anilistId !== undefined) keys.push(`anilist:${row.anilistId}`)
    if (row.workId) keys.push(`work:${row.workId}`)
    return keys
}

// A title left as the site's hostname says which site, not which work.
function titleKey(row: CoverRow): string | undefined {
    if (isHostnameTitle(row.title)) return undefined
    const normalized = normalizeTitle(row.title)
    return normalized ? `title:${normalized}` : undefined
}

// Words that name an edition or a part of one series, which often share its art.
const EDITION =
    /[\s:,~([-]+(?:(?:full[\s-])?colou?r(?:ed)?|official|digital|uncensored|(?:season|part)\s\d{1,2}|\d{1,2}(?:st|nd|rd|th)\sseason)(?:\s(?:edition|version|ver))?[\s\])~-]*$/

// "night walker (colored)" and "night walker season 2" are both "night walker". Any other longer name is another
// series: "dragon slayer" is not "dragon".
function seriesKey(row: CoverRow): string | undefined {
    const key = titleKey(row)
    if (key === undefined) return undefined
    const series = key.replace(EDITION, "")
    return series.length > "title:".length ? series : key
}

type Ids = { anilist: Set<number>; work: Set<string> }

const disagree = <T>(a: Set<T>, b: Set<T>) => a.size > 0 && b.size > 0 && ![...a].some(value => b.has(value))

// How many works the rows stand for. One work is often tracked under two names (an English and a
// romaji title on different sites), so rows sharing an AniList id or a work id, directly or through
// another row, count once. A shared name joins them too, editions and seasons included, unless their ids say
// they are different works.
function distinctWorks(rows: readonly CoverRow[]): number {
    const parent = rows.map((_, i) => i)
    const ids: Ids[] = rows.map(row => ({
        anilist: new Set(row.anilistId !== undefined ? [row.anilistId] : []),
        work: new Set(row.workId ? [row.workId] : [])
    }))
    const find = (i: number): number => {
        let root = i
        while (parent[root] !== root) root = parent[root]!
        return root
    }
    const join = (i: number, j: number) => {
        const a = find(i)
        const b = find(j)
        if (a === b) return
        parent[a] = b
        for (const id of ids[a]!.anilist) ids[b]!.anilist.add(id)
        for (const id of ids[a]!.work) ids[b]!.work.add(id)
    }
    const joinOn = (keyOf: (row: CoverRow) => string[], allowed: (i: number, j: number) => boolean) => {
        const owner = new Map<string, number>()
        rows.forEach((row, i) => {
            for (const key of keyOf(row)) {
                const first = owner.get(key)
                if (first === undefined) owner.set(key, i)
                else if (allowed(find(i), find(first))) join(i, first)
            }
        })
    }
    joinOn(idKeys, () => true)
    joinOn(
        row => {
            const key = seriesKey(row)
            return key ? [key] : []
        },
        (a, b) => !disagree(ids[a]!.anilist, ids[b]!.anilist) && !disagree(ids[a]!.work, ids[b]!.work)
    )
    return new Set(rows.map((_, i) => find(i))).size
}

// Ids whose key is shared by more than one work. Entries of one work share art legitimately and keep it.
function sharedAcrossWorks<T extends CoverRow>(rows: readonly T[], keyOf: (row: T) => string | undefined): Set<string> {
    const groups = new Map<string, T[]>()
    for (const row of rows) {
        const key = keyOf(row)
        if (key === undefined) continue
        const group = groups.get(key)
        if (group) group.push(row)
        else groups.set(key, [row])
    }
    const out = new Set<string>()
    for (const group of groups.values()) {
        if (distinctWorks(group) < 2) continue
        for (const row of group) out.add(row.id)
    }
    return out
}

// Whether any of `others` is another work than `title`.
export function includesAnotherWork(title: CoverRow, others: readonly CoverRow[]): boolean {
    return others.length > 0 && distinctWorks([title, ...others]) > 1
}

export function placeholderCoverIds(rows: readonly CoverRow[]): Set<string> {
    const out = sharedAcrossWorks(rows, row =>
        row.coverUrl && !isCatalogCoverUrl(row.coverUrl) ? row.coverUrl : undefined
    )
    for (const row of rows) if (isPlaceholderCoverUrl(row.coverUrl)) out.add(row.id)
    return out
}

// The titles among `rows` whose image has the same bytes. Only images of equal size are read.
export async function holdersOfImage<T extends { blob: Blob }>(blob: Blob, rows: readonly T[]): Promise<T[]> {
    const sameSize = rows.filter(row => row.blob.size === blob.size)
    if (sameSize.length === 0) return []
    const digest = await digestOf(blob)
    const digests = await Promise.all(sameSize.map(row => digestOf(row.blob)))
    return sameSize.filter((_, i) => digests[i] === digest)
}

async function digestOf(blob: Blob): Promise<string> {
    const hash = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer())
    return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("")
}

// The same check over cached images, for a placeholder whose address differed per title. Only blobs
// of equal size are hashed. An animated image is a loading animation on its own (see animated-image.ts).
export async function placeholderBlobIds(rows: ReadonlyArray<CoverRow & { blob: Blob }>): Promise<Set<string>> {
    const bySize = new Map<number, Array<CoverRow & { blob: Blob }>>()
    for (const row of rows) {
        if (isCatalogCoverUrl(row.coverUrl)) continue
        const group = bySize.get(row.blob.size)
        if (group) group.push(row)
        else bySize.set(row.blob.size, [row])
    }
    const hashed: Array<CoverRow & { digest: string }> = []
    for (const group of bySize.values()) {
        if (group.length < 2 || distinctWorks(group) < 2) continue
        for (const { blob, ...row } of group) hashed.push({ ...row, digest: await digestOf(blob) })
    }
    const out = sharedAcrossWorks(hashed, row => row.digest)
    for (const row of rows) if (!out.has(row.id) && (await isAnimatedBlob(row.blob))) out.add(row.id)
    return out
}
