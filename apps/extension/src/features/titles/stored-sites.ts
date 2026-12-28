import { db, type LibraryManga, type VersionRecord, type WorkOverride } from "../../core/db/database"
import { isDistinctiveName } from "../../core/name-key"
import { listWorkOverrides } from "../../core/repositories/sources"
import { listVersionsByWork } from "../../core/repositories/versions"
import { workKeyOf, workKeysOf } from "../../core/work-identity"

// A title's other sites and its preferred one are stored under its work key, and that key changes when the title's
// AniList number or Work id becomes known. They are found again under the keys the title had before.

// Which keys speak for a title of this library. Its name alone does not when another title of that name is, or by a
// name this short may be, another work.
export function storedKeysIn(library: readonly LibraryManga[]): (title: LibraryManga) => string[] {
    const nameOf = (title: LibraryManga) => workKeyOf({ title: title.title }, title.id)
    const byName = new Map<string, { titles: number; anilistIds: Set<unknown>; workIds: Set<unknown> }>()
    for (const title of library) {
        const same = byName.get(nameOf(title)) ?? { titles: 0, anilistIds: new Set(), workIds: new Set() }
        same.titles += 1
        if (title.anilistId !== undefined) same.anilistIds.add(title.anilistId)
        if (title.workId !== undefined) same.workIds.add(title.workId)
        byName.set(nameOf(title), same)
    }
    return title => {
        const keys = workKeysOf(title, title.id)
        const same = byName.get(nameOf(title))
        if (keys.length === 1 || !same) return keys
        const { titles, anilistIds, workIds } = same
        const isAnotherWork =
            (titles > 1 && !isDistinctiveName(title.title)) ||
            (title.anilistId !== undefined && anilistIds.size > 1) ||
            (title.workId !== undefined && workIds.size > 1)
        return isAnotherWork ? keys.slice(0, -1) : keys
    }
}

// The titles that alone speak for a key they had before, by that key. What is stored under it can be filed under the
// title as it is now, so another title of that name that comes later does not take it away.
export function holdersOfFormerKeys(library: readonly LibraryManga[]): Map<string, LibraryManga> {
    const keysOf = storedKeysIn(library)
    const holders = new Map<string, LibraryManga | undefined>()
    for (const title of library) for (const key of keysOf(title)) holders.set(key, holders.has(key) ? undefined : title)
    return new Map(
        [...holders].flatMap(([key, title]) => (title && workKeyOf(title, title.id) !== key ? [[key, title]] : []))
    )
}

// The sites stored for a title, and the pins of its preferred site, the one that counts first.
export async function storedSitesOf(title: LibraryManga): Promise<{ versions: VersionRecord[]; pins: WorkOverride[] }> {
    const known = workKeysOf(title, title.id)
    const [versions, overrides] = await Promise.all([listVersionsByWork(known), listWorkOverrides()])
    const pinned = overrides.filter(override => override.preferredSourceId)
    const name = known.at(-1)!
    // Another title's word only matters when something is stored under the name.
    const isNameUsed =
        known.length > 1 && (versions.some(v => v.workKey === name) || pinned.some(o => o.members.includes(name)))
    const keys = isNameUsed ? storedKeysIn(await db.manga.toArray())(title) : known
    return {
        versions: versions.filter(version => keys.includes(version.workKey)),
        pins: [...new Set([...keys, title.id].flatMap(key => pinned.filter(o => o.members.includes(key))))]
    }
}
