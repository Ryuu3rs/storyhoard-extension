import { db } from "../../core/db/database"
import { heldNameKeys, nameKey, offeredNameKeys } from "../../core/name-key"
import { getHiddenTitles } from "./hidden-titles"
import type { WeebDiscover } from "./weeb-discover"

type Offered = {
    anilistId?: number | null
    workId?: string | null
    title: string
    altTitles?: readonly string[] | undefined
    searchTitles?: readonly string[] | undefined
}

// The one rule for every Discover list: whether the reader has a title already, under any name one of its sites
// gives it, or marked it "Not interested". Read afresh each time, so a title added on a site or synced from another
// device leaves Discover at once.
export async function knownTitles(): Promise<(offered: Offered) => boolean> {
    const [library, links, hidden] = await Promise.all([
        db.manga.toArray(),
        db.sourceLinks.toArray(),
        getHiddenTitles()
    ])
    const anilistIds = new Set<number>()
    const workIds = new Set<string>()
    const names = new Set<string>()
    // Two works can share a name, so sending one away does not send away the other.
    const hiddenNames = new Map<string, Set<number | undefined>>()
    for (const entry of [...library, ...hidden]) {
        if (entry.anilistId !== undefined) anilistIds.add(entry.anilistId)
        if (entry.workId !== undefined) workIds.add(entry.workId)
    }
    for (const entry of library) for (const key of heldNameKeys(entry)) names.add(key)
    for (const entry of hidden) {
        for (const name of [entry.title, ...(entry.altTitles ?? [])]) {
            const key = name ? nameKey(name) : ""
            if (key) hiddenNames.set(key, (hiddenNames.get(key) ?? new Set()).add(entry.anilistId))
        }
    }
    for (const link of links) if (link.title) names.add(nameKey(link.title))
    names.delete("")
    const hiddenByName = (key: string, anilistId: number | null | undefined) => {
        const of = hiddenNames.get(key)
        return of !== undefined && (typeof anilistId !== "number" || of.has(undefined))
    }
    return offered =>
        (typeof offered.anilistId === "number" && anilistIds.has(offered.anilistId)) ||
        (typeof offered.workId === "string" && workIds.has(offered.workId)) ||
        offeredNameKeys(
            offered.title,
            [...(offered.altTitles ?? []), ...(offered.searchTitles ?? [])],
            offered.anilistId
        ).some(key => names.has(key) || hiddenByName(key, offered.anilistId))
}

export async function withoutKnown(discover: WeebDiscover): Promise<WeebDiscover> {
    const isKnown = await knownTitles()
    return {
        ...discover,
        rails: discover.rails
            .map(rail => ({ ...rail, items: rail.items.filter(item => !isKnown(item)) }))
            .filter(rail => rail.items.length > 0)
    }
}
