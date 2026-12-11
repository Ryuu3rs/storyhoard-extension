// Every store a change event can name: the Dexie tables plus the two stores kept outside Dexie
// (settings in storage.local, site session choices in the protected store).
export const CHANGE_TABLES = [
    "manga",
    "sourceLinks",
    "chapters",
    "progress",
    "historyEvents",
    "downloads",
    "covers",
    "pageBookmarks",
    "analyticsEvents",
    "backups",
    "logs",
    "archProfiles",
    "versions",
    "workOverrides",
    "sourcePrefs",
    "syncShadow",
    "settings",
    "siteSessions"
] as const

export type ChangeTable = (typeof CHANGE_TABLES)[number]

// One committed change to one store.
// - ids: primary keys of the rows that changed. Absent means broad: any row may have changed.
// - titleIds: the library titles those rows belong to, for stores keyed by something else
//   (a chapter id, a bookmark id). Absent means unknown, which subscribers treat as broad.
// - fields: the fields that changed. Absent means any field.
export type ChangeEvent = {
    table: ChangeTable
    ids?: readonly string[]
    titleIds?: readonly string[]
    fields?: readonly string[]
}

// What a subscriber receives: one merged event per store touched in the burst, in the order the
// stores were first touched.
export type ChangeBatch = readonly ChangeEvent[]
