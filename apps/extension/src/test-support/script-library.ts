import {
    addedFrom,
    HOUR,
    latestOf,
    range,
    siteOf,
    withTitlesLike,
    type Shelf,
    type Shown,
    type Title
} from "./script-lists"
import { rowsOf, startWorker, type SavedDevice } from "./whole-worker"

// Libraries of many titles on the sites of script-lists.ts, for the real background.

export const ENTRY = () => import("../../entrypoints/background")
export const SITE = "reader.example"
const ONLY_OPENED: Shown = { out: 10, linked: 0, rest: "page" }

export const more = (site: string, count: number) => range(1, count - 1).map(i => `${site}-title-${i}x`)

// A library with so many titles on each site, every one of them read in a page five hours ago. It is stored the way
// 0.35.3 did: one time for each title.
export async function library(sites: Record<string, number>, shown: Shown = ONLY_OPENED, from = 10) {
    const all = Object.entries(sites).flatMap(([site, count]) => [`${site}-first`, ...more(site, count)])
    const shelf: Shelf = Object.fromEntries(all.map(name => [name, { ...shown }]))
    const site = siteOf(shelf)
    const worker = await startWorker(ENTRY, site.web)
    for (const name of Object.keys(sites)) await addedFrom(worker, `${name}-first`, from)
    let device = await worker.save()
    for (const [name, count] of Object.entries(sites))
        device = withTitlesLike(device, `${name}-first`, more(name, count))
    device.storage["tabListRenderedAt"] = Object.fromEntries(
        rowsOf<Title>(device, "manga").map(title => [`${title.sourceId}:${title.sourceMangaId}`, device.at - 4 * HOUR])
    )
    return { ...site, shelf, device, all }
}

export const upToDate = async (worker: { save(): Promise<SavedDevice> }, of: string[], out = 11) => {
    const latest = latestOf(await worker.save())
    return of.filter(name => latest[name] === out).length
}

export const healthOf = async (worker: { save(): Promise<SavedDevice> }) =>
    ((await worker.save()).storage["profileHealth"] as Record<string, { state: string }>)[SITE]!.state
