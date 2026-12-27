import { MAX_REGEX_LENGTH, parseProfile, regexComplexityIssue, samplePathOf } from "@amr/source-engine"
import {
    db,
    trackTitles,
    type ArchProfileOrigin,
    trackKeys,
    type StoredArchProfile,
    type WorkOverride
} from "../db/database"
import { forgetCoverLookups } from "./covers"

// The next list each title of this source gets is its baseline, not new chapters. Runs inside the caller's
// transaction over archProfiles and manga.
async function holdBackFirstLists(sourceId: string): Promise<void> {
    const ids = await db.manga.where("sourceId").equals(sourceId).primaryKeys()
    await trackTitles(ids, () => db.manga.where("sourceId").equals(sourceId).modify({ listBaselinePending: true }))
}

// ARCH TRACK A (experimental): CRUD for user-imported source profiles. This one also runs inside its caller's
// transaction, so it must wait for nothing but the database. learnedChapters: the chapter address shapes worked
// out from addresses rather than written by the user or the seed (see StoredArchProfile).
export async function putArchProfile(
    id: string,
    profile: unknown,
    origin: ArchProfileOrigin = "user",
    learnedChapters: readonly string[] = []
): Promise<void> {
    await trackKeys("archProfiles", [id], () =>
        db.archProfiles.put({
            id,
            profile,
            importedAt: Date.now(),
            origin,
            ...(learnedChapters.length > 0 ? { learnedChapter: true, learnedChapters: [...learnedChapters] } : {})
        })
    )
}

export const MAX_LEARNED_CHAPTERS = 4

type ProfileParts = {
    match?: { chapter?: unknown; manga?: unknown }
    series?: { urlTemplate?: unknown }
    origin?: unknown
    list?: unknown
}
const partsOf = (row: StoredArchProfile): ProfileParts | undefined =>
    typeof row.profile === "object" && row.profile !== null ? (row.profile as ProfileParts) : undefined

// Several slugs of different kinds, so a shape that leaves out one name still meets another.
const SAMPLE_SLUGS = [
    "demo-title",
    "a",
    "alpha",
    "title-2",
    "12345",
    "x9y8",
    "Demo_Title",
    "demo-title-one",
    "the-demo-title-of-many-words-2"
]

// Series page paths of the row's site for sample titles: what its series template builds, and what its series
// pattern matches.
function seriesSamplePaths(parts: ProfileParts | undefined): string[] {
    const template = parts?.series?.urlTemplate
    const manga = parts?.match?.manga
    const base = typeof parts?.origin === "string" && URL.canParse(parts.origin) ? parts.origin : "https://site.invalid"
    const paths = new Set<string>()
    for (const slug of SAMPLE_SLUGS) {
        if (typeof template === "string") {
            const address = template.replace("{slug}", slug)
            if (URL.canParse(address, base)) paths.add(new URL(address, base).pathname)
        }
        const sample =
            typeof manga === "string" && regexComplexityIssue(manga) === undefined
                ? samplePathOf(manga, slug)
                : undefined
        if (sample !== undefined) paths.add(sample)
    }
    return [...paths]
}

// A chapter shape claims neither the site's root nor its series pages. A row that arrived by restore, import or sync
// pull can carry any pattern that compiles, and one that claims every page would file the whole site's pages as
// chapters. How many groups it has says nothing: a chapter address may name no series or no number at all
// ("/chapters/<id>": the chapter page's link to its series files it, the page names the number), and a merge lists
// such a written address among the learned ones. A row whose series pages cannot be sampled cannot show a shape
// leaves them alone, so none is trusted.
export function isSoundChapterShape(shape: string, row: StoredArchProfile): boolean {
    if (shape.length > MAX_REGEX_LENGTH || regexComplexityIssue(shape) !== undefined) return false
    let read: RegExp
    try {
        read = new RegExp(shape)
    } catch {
        return false
    }
    const samples = seriesSamplePaths(partsOf(row))
    return !read.test("/") && samples.length > 0 && samples.every(path => !read.test(path) && !read.test(`${path}/`))
}

// The chapter shapes a seed row learned, oldest first, its own chapter address last: a row an older build
// turned on holds one with no learned mark, and it counts the same. A shape that is not sound is left out.
export function seedRowShapes(row: StoredArchProfile): string[] {
    const own = chapterOf(row)
    const listed = Array.isArray(row.learnedChapters) ? row.learnedChapters.slice(-MAX_LEARNED_CHAPTERS) : []
    const shapes = listed.filter((shape): shape is string => typeof shape === "string" && shape !== own)
    return [...new Set(own === undefined ? shapes : [...shapes, own])]
        .filter(shape => isSoundChapterShape(shape, row))
        .slice(-MAX_LEARNED_CHAPTERS)
}

// An imported or pulled row must never replace a local one with less: a seed (recognition-only) row
// does not overwrite a source the user added, and a row without a chapter list does not overwrite one
// that has a list. Without this a pull from a device that only has the seed would silently downgrade
// a working added site to tracking-only.
export function wouldDowngradeArchProfile(
    current: StoredArchProfile | undefined,
    incoming: StoredArchProfile
): boolean {
    if (!current) return false
    if (current.origin === "user" && incoming.origin === "seed") return true
    const hasList = (row: StoredArchProfile): boolean => row.derivedList != null || partsOf(row)?.list != null
    return hasList(current) && !hasList(incoming)
}

// The row an imported or pulled site row leaves behind, or undefined to keep the local one. A seed row over a
// seed row merges, so two devices end up with the same site: the chapter shapes both learned (at most
// MAX_LEARNED_CHAPTERS: each side's own chapter address, then the newest others, this device's first), a derived
// list from either (the arriving one when both have one), and
// the arriving row for the rest, unless only the local profile carries a list. The same row arriving again
// changes nothing, and a merge that leaves a profile this build cannot read never replaces a local one it can. A
// chapter shape that is not sound (see isSoundChapterShape) is dropped, and the local one kept in its place.
export function incomingArchProfileRow(
    current: StoredArchProfile | undefined,
    incoming: StoredArchProfile
): StoredArchProfile | undefined {
    if (current?.origin !== "seed" || incoming.origin !== "seed") {
        return wouldDowngradeArchProfile(current, incoming) ? undefined : incoming
    }
    const keepProfile = partsOf(current)?.list != null && partsOf(incoming)?.list == null
    const base = keepProfile ? current : incoming
    const derivedList = incoming.derivedList ?? current.derivedList
    const merged: StoredArchProfile = { ...incoming, profile: base.profile, ...(derivedList ? { derivedList } : {}) }
    const active = [
        ...new Set([soundChapterOf(current), soundChapterOf(incoming)].filter(shape => shape !== undefined))
    ]
    const newestFirst = [...seedRowShapes(current).reverse(), ...seedRowShapes(incoming).reverse()]
    const others = [...new Set(newestFirst)].filter(shape => !active.includes(shape))
    const shapes = [...others.slice(0, MAX_LEARNED_CHAPTERS - active.length).reverse(), ...active]
    const parts = partsOf(base)
    const keepReadable = (row: StoredArchProfile) =>
        parseProfile(row.profile).ok || !parseProfile(current.profile).ok ? row : undefined
    if (!parts) return keepReadable(merged)
    if (shapes.length === 0) {
        const { learnedChapter: _mark, learnedChapters: _shapes, ...unlearned } = merged
        if (chapterOf(base) === undefined) return keepReadable(unlearned)
        const { chapter: _unsound, ...match } = parts.match ?? {}
        return keepReadable({ ...unlearned, profile: { ...parts, match } })
    }
    const kept = soundChapterOf(base)
    const own = kept ?? soundChapterOf(current) ?? shapes[shapes.length - 1]!
    const profile = own === kept ? base.profile : { ...parts, match: { ...parts.match, chapter: own } }
    const learnedChapters = [...shapes.filter(shape => shape !== own), own]
    return keepReadable({ ...merged, profile, learnedChapter: true, learnedChapters })
}

function chapterOf(row: StoredArchProfile): string | undefined {
    const chapter = partsOf(row)?.match?.chapter
    return typeof chapter === "string" ? chapter : undefined
}

function soundChapterOf(row: StoredArchProfile): string | undefined {
    const chapter = chapterOf(row)
    return chapter !== undefined && isSoundChapterShape(chapter, row) ? chapter : undefined
}

// Give a seed row the chapter list derived for it, and hold back the first list of each of its titles from
// counting as new chapters. The check that the row is still that seed shares the transaction with the write:
// an import or restore that landed since the probe began is the user's and is never overwritten. Returns
// whether the list was stored.
export async function storeDerivedSeedList(
    id: string,
    derivedList: unknown,
    isStillSeed: (row: StoredArchProfile) => boolean
): Promise<boolean> {
    const stored = await trackKeys("archProfiles", [id], () =>
        db.transaction("rw", db.archProfiles, db.manga, async () => {
            const row = await db.archProfiles.get(id)
            if (!row || !isStillSeed(row)) return false
            await db.archProfiles.put({ ...row, origin: "seed", derivedList })
            await holdBackFirstLists(id)
            return true
        })
    )
    if (stored) await forgetCoverLookups(id)
    return stored
}

// Replace a user-added site's profile with the one a re-read of its list produced, holding back each title's
// first list from counting as new chapters, in the same transaction as the check that the row is unchanged.
export async function storeReprobedSiteProfile(
    id: string,
    profile: unknown,
    isUnchanged: (row: StoredArchProfile) => boolean
): Promise<boolean> {
    const stored = await trackKeys("archProfiles", [id], () =>
        db.transaction("rw", db.archProfiles, db.manga, async () => {
            const row = await db.archProfiles.get(id)
            if (!row || !isUnchanged(row)) return false
            await db.archProfiles.put({ ...row, profile })
            await holdBackFirstLists(id)
            return true
        })
    )
    if (stored) await forgetCoverLookups(id)
    return stored
}

// Rewrite a profile row's chapter-list recipe, holding back each title's first list from counting as new
// chapters. `change` sees the row as it is inside the transaction and returns undefined to refuse, so a profile
// imported or restored since the caller began is never overwritten. A recipe that comes out as it was (`isSame`) lists
// what it always did, so whatever is new in it is news.
export async function replaceArchProfileRecipe(
    id: string,
    change: (row: StoredArchProfile) => StoredArchProfile | undefined,
    isSame: (before: StoredArchProfile, next: StoredArchProfile) => boolean = () => false
): Promise<boolean> {
    const stored = await trackKeys("archProfiles", [id], () =>
        db.transaction("rw", db.archProfiles, db.manga, async () => {
            const row = await db.archProfiles.get(id)
            const next = row ? change(row) : undefined
            if (!row || !next || next.id !== id) return false
            await db.archProfiles.put(next)
            if (!isSame(row, next)) await holdBackFirstLists(id)
            return true
        })
    )
    if (stored) await forgetCoverLookups(id)
    return stored
}

// Replace a recognition-only row's profile with the same site's profile plus the address patterns a visit
// taught it, and every chapter address shape learned for it so far. No list changes, so its titles' next lists
// are not held back. Refused when the row changed since the caller read it.
export async function storeLearnedSiteAddress(
    id: string,
    profile: unknown,
    learnedChapters: readonly string[],
    isUnchanged: (row: StoredArchProfile) => boolean
): Promise<StoredArchProfile | undefined> {
    return trackKeys("archProfiles", [id], () =>
        db.transaction("rw", db.archProfiles, async () => {
            const row = await db.archProfiles.get(id)
            if (!row || !isUnchanged(row)) return undefined
            const next = { ...row, profile, learnedChapter: true, learnedChapters: [...learnedChapters] }
            await db.archProfiles.put(next)
            return next
        })
    )
}

export async function listArchProfiles(): Promise<unknown[]> {
    return (await db.archProfiles.toArray()).map(row => row.profile)
}

export async function listArchProfileRows(): Promise<StoredArchProfile[]> {
    return db.archProfiles.toArray()
}

export async function deleteArchProfile(id: string): Promise<void> {
    await trackKeys("archProfiles", [id], () => db.archProfiles.delete(id))
    await forgetCoverLookups(id)
}

export async function putWorkOverride(override: WorkOverride): Promise<void> {
    await trackKeys("workOverrides", [override.id], () => db.workOverrides.put(override))
}

export async function listWorkOverrides(): Promise<WorkOverride[]> {
    return db.workOverrides.toArray()
}

export async function deleteWorkOverride(id: string): Promise<void> {
    await trackKeys("workOverrides", [id], () => db.workOverrides.delete(id))
}
