import { changeBus, type ChangeBatch, type ChangeBus, type ChangeTable } from "../core/events"
import { publishLive, type LiveScope } from "../live"

// The live scopes a change to each store wakes, matching what the mutation-scope table and the hand
// publishes send for the writes that touch that store today. An empty list wakes nothing: no live
// subscriber reads that store (settings pages watch their own storage key instead).
export const TABLE_SCOPES: Record<ChangeTable, readonly LiveScope[]> = {
    manga: ["library"],
    sourceLinks: ["library"],
    workOverrides: ["library"],
    downloads: ["library"],
    chapters: ["chapters"],
    progress: ["progress"],
    pageBookmarks: ["progress"],
    historyEvents: ["progress"],
    siteSessions: ["siteSessions"],
    covers: [],
    analyticsEvents: [],
    backups: [],
    logs: [],
    archProfiles: [],
    versions: [],
    sourcePrefs: [],
    syncShadow: [],
    settings: []
}

export type LivePublish = { scopes: LiveScope[]; mangaIds?: string[] }

// The single live publish a batch maps to, or null when it wakes nothing. Title ids come from the
// manga row ids or the other stores' titleIds; one broad part makes the whole publish broad, since a
// live event carries one id list for all its scopes.
export function liveFromBatch(batch: ChangeBatch): LivePublish | null {
    const scopes = new Set<LiveScope>()
    const mangaIds = new Set<string>()
    let broad = false
    for (const event of batch) {
        const tableScopes = TABLE_SCOPES[event.table]
        if (tableScopes.length === 0) continue
        for (const scope of tableScopes) scopes.add(scope)
        const titles = event.table === "manga" ? event.ids : event.titleIds
        if (titles === undefined) broad = true
        else for (const id of titles) mangaIds.add(id)
    }
    if (scopes.size === 0) return null
    return broad || mangaIds.size === 0 ? { scopes: [...scopes] } : { scopes: [...scopes], mangaIds: [...mangaIds] }
}

// Feeds committed change events into the existing live bus so every subscribeLive() page keeps working.
export function bridgeChangesToLive(
    bus: ChangeBus = changeBus,
    publish: (scopes: LiveScope[], mangaIds?: string[]) => void = publishLive
): () => void {
    return bus.subscribe(batch => {
        const live = liveFromBatch(batch)
        if (live) publish(live.scopes, live.mangaIds)
    })
}
