import Dexie from "dexie"
import { DETECTED_SOURCE_PREFIX } from "../config"
import { db, trackTitles, type LibraryManga } from "../db/database"
import { allPlacesOf, formerIdsWhenBack, placesWhenRemoved, removedTitlesLike, siteOf } from "./former-ids"

// The places of titles that were removed here, by the id each had, so that one read again at any of them is one title at
// all of them. Only for this device: the account is never told.
export const REMOVED_PLACES_KEY = "removedTitlePlaces"
const MAX = 1000
type Notes = Map<string, string[]>

let lock: Promise<unknown> = Promise.resolve()

async function notes(): Promise<Notes> {
    const stored: unknown = (await browser.storage.local.get(REMOVED_PLACES_KEY))[REMOVED_PLACES_KEY]
    if (typeof stored !== "object" || stored === null || Array.isArray(stored)) return new Map()
    return new Map(
        Object.entries(stored).filter(
            (note): note is [string, string[]] =>
                Array.isArray(note[1]) && note[1].every(place => typeof place === "string")
        )
    )
}

function change(edit: (held: Notes) => void): Promise<void> {
    const next = lock.then(async () => {
        const held = await notes()
        edit(held)
        if (held.size === 0) await browser.storage.local.remove(REMOVED_PLACES_KEY)
        else await browser.storage.local.set({ [REMOVED_PLACES_KEY]: Object.fromEntries([...held].slice(-MAX)) })
    })
    lock = next.catch(() => undefined)
    return next
}

// Titles the reader or the account removes. Without the note such a title only comes back as more than one.
export async function noteRemovedPlaces(titles: readonly LibraryManga[]): Promise<void> {
    const removed = titles.flatMap(title => {
        const places = placesWhenRemoved(title)
        return places ? [[title.id, places] as const] : []
    })
    if (removed.length === 0) return
    await change(held => {
        for (const [id, places] of removed) {
            // One that is still there from an earlier removal of the same title, as when the browser was closed before
            // it went, would make that look like two titles.
            const own = new Set([id, ...places].map(siteOf))
            for (const earlier of [...own].flatMap(place => [place, DETECTED_SOURCE_PREFIX + place]))
                if (held.get(earlier)?.every(place => own.has(siteOf(place)))) held.delete(earlier)
            held.delete(id)
            held.set(id, places)
        }
    }).catch(() => undefined)
}

// These titles are in the library.
export async function forgetRemovedPlaces(ids: Iterable<string>): Promise<void> {
    if ((await notes()).size > 0) await change(held => new Set(ids).forEach(id => held.delete(id)))
}

// What was removed here, for a write that adds titles. It is read before the transaction, as a wait for the browser's
// storage would end it. `giveTo` gives the added titles that were removed their places back, in the transaction and after
// they are stored; `settled` drops their notes after it. Inside a transaction already, as when a restore point is put back
// whole, titles are left as they are. With `only`, it is about the removed title that had this id.
export async function removedPlaces(only?: string) {
    const held: Notes = Dexie.currentTransaction ? new Map() : await notes().catch(() => new Map())
    if (only !== undefined) for (const id of [...held.keys()]) if (id !== only) held.delete(id)
    const used = new Set<string>()
    return {
        async giveTo(added: readonly string[]): Promise<void> {
            if (held.size === 0 || added.length === 0) return
            const removedLike = removedTitlesLike(held)
            const back = (await db.manga.bulkGet([...added])).flatMap(title => {
                const like = title ? removedLike(title) : []
                return title && like.length > 0 ? [{ title, like }] : []
            })
            if (back.length === 0) return
            const library = await db.manga.toArray()
            const ids = new Set(library.map(title => title.id))
            const owners = new Map<string, Set<string>>()
            const owns = (title: LibraryManga) => {
                for (const place of allPlacesOf(title))
                    owners.set(place, (owners.get(place) ?? new Set()).add(title.id))
            }
            library.forEach(owns)
            // The one that has its id again is it, before one that is where it was.
            for (const { title, like } of back.sort(
                (a, b) => Number(held.has(b.title.id)) - Number(held.has(a.title.id))
            )) {
                const isLeft = (id: string) => id === title.id || (!used.has(id) && !ids.has(id))
                const [id, another] = like.map(those => those.filter(isLeft)).find(those => those.length > 0) ?? []
                // Of two nothing says which one it is.
                if (id === undefined || another !== undefined) continue
                used.add(id)
                const isTaken = (place: string) => [...(owners.get(place) ?? [])].some(owner => owner !== title.id)
                const formerIds = formerIdsWhenBack(title, id, held.get(id)!, isTaken)
                owns({ ...title, formerIds } as LibraryManga)
                await trackTitles([title.id], () => db.manga.update(title.id, { formerIds }))
            }
            for (const id of held.keys()) if (ids.has(id)) used.add(id)
        },
        async settled(): Promise<void> {
            if (used.size > 0) await forgetRemovedPlaces(used).catch(() => undefined)
        }
    }
}

// The account can tell of a title that was read again elsewhere before it tells that the old one was removed.
export async function givePlacesToLaterTitle(gone: LibraryManga, removedAt: number): Promise<void> {
    const places = placesWhenRemoved(gone)
    if (!places) return
    const sites = new Set([gone.id, ...places].map(place => siteOf(place).replace(/:manga:.*$/s, "")))
    const sourceIds = [...sites].flatMap(site => [site, DETECTED_SOURCE_PREFIX + site])
    const isLater = ({ addedAt, placedAt = 0 }: LibraryManga) => Math.max(addedAt, placedAt) >= removedAt
    const removed = await removedPlaces(gone.id)
    await db.transaction("rw", db.manga, async () => {
        const onItsSites = await Promise.all(sourceIds.map(id => db.manga.where("sourceId").equals(id).toArray()))
        const later = onItsSites.flat().filter(isLater)
        await removed.giveTo(later.map(title => title.id))
    })
    await removed.settled()
}
