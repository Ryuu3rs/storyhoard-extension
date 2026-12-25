import type { ChapterRecord } from "@amr/contracts"
import { isNumberedChapter } from "@amr/source-sdk"
import { chapterPage } from "../chapter-urls"
import { type HistoryEvent, trackStores, db } from "../db/database"

export async function clearHistory(): Promise<void> {
    await trackStores(["historyEvents", "progress"], () =>
        db.transaction("rw", [db.historyEvents, db.progress], async () => {
            await Promise.all([db.historyEvents.clear(), db.progress.clear()])
        })
    )
}

type Reading = Omit<HistoryEvent, "id">
type RowOf = (chapterId: string) => ChapterRecord | undefined

// Which readings of a file the library does not have yet (`added`). History carries no stable natural key, so taking
// the same file or cloud copy again would otherwise multiply events and inflate stats.
//
// A reading of the file is a stored one of the same title, type and moment when it names the same chapter: by its id,
// or by its page or number, as the library can hold that chapter under another id by now. A chapter only one of the two
// lists has the page and number it has there. Two readings of the file are the same by id only, so a stored one stands
// for one of them, and for the one with its own id when the file has that.
//
// What was read before a change of source names a chapter with no row left on the device that made the change, while
// others hold it under a chapter of the new site. So when one of two readings of a moment has no row anywhere and
// nothing else stands for them, they are the same one; several of one moment are counted off. The chapter with a row is
// the one to keep: `renamed` are the stored readings that name it from now on, and `sameAs` gives the chapter to use
// for one without a row.
export function matchReadings(
    inFile: readonly Reading[],
    stored: readonly HistoryEvent[],
    rowInFile: RowOf,
    rowHere: RowOf
): { added: Reading[]; renamed: HistoryEvent[]; sameAs: Map<string, string> } {
    const momentOf = (reading: Reading) => `${reading.mangaId}|${reading.type}|${reading.occurredAt}`
    const namesOf = (reading: Reading, row?: ChapterRecord) =>
        [reading.chapterId]
            .concat((row && chapterPage(row.url)) ?? [])
            .concat(isNumberedChapter(row?.sortKey) ? String(row!.sortKey) : [])
            .map(name => `${momentOf(reading)}|${name}`)
    const rowOf = (chapterId: string) => rowInFile(chapterId) ?? rowHere(chapterId)
    const heldRowOf = (chapterId: string) => rowHere(chapterId) ?? rowInFile(chapterId)

    const ownNames = new Set(inFile.flatMap(reading => namesOf(reading)))
    const known = new Map<string, { reading: HistoryEvent; names: string[] }>()
    for (const reading of stored) {
        const isInFile = ownNames.has(namesOf(reading)[0]!)
        const names = namesOf(reading, isInFile ? undefined : heldRowOf(reading.chapterId))
        for (const name of names) known.set(name, { reading, names })
    }
    const left = new Set(stored)
    const unknown = inFile.filter(reading => {
        const names = namesOf(reading, rowOf(reading.chapterId))
        if (!ownNames.delete(names[0]!)) return false
        const same = names.map(name => known.get(name)).find(Boolean)
        for (const name of same?.names ?? []) known.delete(name)
        if (same) left.delete(same.reading)
        return !same
    })

    const free = new Map<string, { withRow: HistoryEvent[]; without: HistoryEvent[] }>()
    for (const reading of [...left].reverse()) {
        const at = free.get(momentOf(reading)) ?? { withRow: [], without: [] }
        at[heldRowOf(reading.chapterId) ? "withRow" : "without"].push(reading)
        free.set(momentOf(reading), at)
    }
    const added: Reading[] = []
    const renamed: HistoryEvent[] = []
    const others = new Map<string, string>()
    const idOf = (chapterId: string): string => {
        let id = chapterId
        for (let next = others.get(id); next !== undefined; next = others.get(id)) id = next
        return id
    }
    const replace = (chapterId: string, by: string) => {
        const id = idOf(by)
        if (id !== chapterId && !others.has(chapterId)) others.set(chapterId, id)
    }
    for (const reading of unknown) {
        const { chapterId } = reading
        const at = free.get(momentOf(reading))
        const isListed = rowOf(chapterId) !== undefined
        const same = (isListed ? undefined : at?.withRow.pop()) ?? at?.without.pop()
        if (!same) added.push(reading)
        else if (isListed) {
            renamed.push({ ...same, chapterId })
            replace(same.chapterId, chapterId)
        } else replace(chapterId, same.chapterId)
    }
    return { added, renamed, sameAs: new Map([...others.keys()].map(id => [id, idOf(id)])) }
}
