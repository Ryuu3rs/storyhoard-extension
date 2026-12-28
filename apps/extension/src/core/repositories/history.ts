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

// The site a chapter's id begins with, which is all that is left of a chapter without a row. One recorded from a visit
// begins with the id of its title, which can have been on another site by then.
const siteInId = (chapterId: string): string | undefined =>
    chapterId.includes(":ext:") ? "ext" : /^(?:detected:)?[^:]+(?=:)/.exec(chapterId)?.[0]

const namesOfChapter = (chapterId: string, row: ChapterRecord | undefined): string[] =>
    [chapterId]
        .concat((row && chapterPage(row.url)) ?? [])
        .concat(isNumberedChapter(row?.sortKey) ? String(row!.sortKey) : [])

// The readings of a file of the old app that are news here. It names the chapter a title was read to and not when that
// was, so one that was read here at any time is the same reading.
export function neverReadHere(
    inFile: readonly Reading[],
    stored: readonly HistoryEvent[],
    rowInFile: RowOf,
    rowHere: RowOf
): Reading[] {
    const namesOf = ({ mangaId, chapterId }: Reading, row: ChapterRecord | undefined) =>
        namesOfChapter(chapterId, row).map(name => `${mangaId}|${name}`)
    const read = new Set(
        stored
            .filter(reading => reading.type === "completed")
            .flatMap(reading => namesOf(reading, rowHere(reading.chapterId)))
    )
    return inFile.filter(reading => !namesOf(reading, rowInFile(reading.chapterId)).some(name => read.has(name)))
}

// Which readings of a file the library does not have yet (`added`). History carries no stable natural key, so taking
// the same file or cloud copy again would otherwise multiply events and inflate stats.
//
// A reading of the file is a stored one of the same title, type and moment when it names the same chapter: by its id,
// or by its page or number, as the library can hold that chapter under another id by now. A chapter only one of the two
// lists has the page and number it has there. Two readings of the file are the same by id only, so a stored one stands
// for one of them, and for the one with its own id when the file has that.
//
// What was read before a change of source can name a chapter with no row left, while another device holds it under a
// chapter of the new site. So a reading without a row is one with another of its moment on the other side, preferably
// one with a row. Up to version 0.35.3 a library took it from there a second time: where one side has more readings of a
// moment than the other, two of them from different sites are one too, also when both have a row, if it is of the same
// number: that version could hold the lists of two sites. Of the library's readings the ones to drop are in `gone`, and
// `sameAs` gives the chapter to use for one that is another.
export function matchReadings(
    inFile: readonly Reading[],
    stored: readonly HistoryEvent[],
    rowInFile: RowOf,
    rowHere: RowOf
): { added: Reading[]; gone: HistoryEvent[]; sameAs: Map<string, string> } {
    const momentOf = (reading: Reading) => `${reading.mangaId}|${reading.type}|${reading.occurredAt}`
    const namesOf = (reading: Reading, row?: ChapterRecord) =>
        namesOfChapter(reading.chapterId, row).map(name => `${momentOf(reading)}|${name}`)
    const rowOf = (chapterId: string) => rowInFile(chapterId) ?? rowHere(chapterId)
    const heldRowOf = (chapterId: string) => rowHere(chapterId) ?? rowInFile(chapterId)

    const ownNames = new Set(inFile.flatMap(reading => namesOf(reading)))
    const known = new Map<string, { reading: HistoryEvent; names: string[] }>()
    for (const reading of stored) {
        const isInFile = ownNames.has(namesOf(reading)[0]!)
        const names = namesOf(reading, isInFile ? undefined : heldRowOf(reading.chapterId))
        for (const name of names) known.set(name, { reading, names })
    }
    const onlyHere = new Set<Reading>(stored)
    const unknown = inFile.filter(reading => {
        const names = namesOf(reading, rowOf(reading.chapterId))
        if (!ownNames.delete(names[0]!)) return false
        const same = names.map(name => known.get(name)).find(Boolean)
        for (const name of same?.names ?? []) known.delete(name)
        if (same) onlyHere.delete(same.reading)
        return !same
    })

    const onlyInFile = new Set<Reading>(unknown)
    const added: Reading[] = []
    const gone: HistoryEvent[] = []
    const others = new Map<string, string>()
    const idOf = (chapterId: string): string => {
        let id = chapterId
        for (let next = others.get(id); next !== undefined; next = others.get(id)) id = next
        return id
    }
    const moments = new Set(inFile.map(momentOf))
    const here = stored.filter(reading => moments.has(momentOf(reading)))
    for (const readings of Map.groupBy([...here, ...unknown], momentOf).values()) {
        const countHere = readings.filter(reading => !onlyInFile.has(reading)).length
        const countInFile = readings.filter(reading => !onlyHere.has(reading)).length
        const isOneTwice = countHere !== countInFile && countHere > 0 && countInFile > 0
        // Two readings that share one of these are two.
        const sidesOf = (reading: Reading): string[] => {
            const { chapterId } = reading
            const site = isOneTwice ? (heldRowOf(chapterId)?.sourceId ?? siteInId(chapterId)) : ""
            return [
                ...(onlyInFile.has(reading) ? [] : [`here|${site}`]),
                ...(onlyHere.has(reading) ? [] : [`file|${site}`])
            ]
        }
        type Kept = { reading: Reading; sides: Set<string> }
        const join = (same: Kept, { reading, sides }: { reading: Reading; sides: Iterable<string> }) => {
            for (const side of sides) same.sides.add(side)
            if (same.reading === reading) return
            if (!onlyInFile.has(reading)) gone.push(reading)
            const id = idOf(same.reading.chapterId)
            if (id !== reading.chapterId && !others.has(reading.chapterId)) others.set(reading.chapterId, id)
        }
        const listed = readings.filter(reading => heldRowOf(reading.chapterId))
        const withRow = listed.map((reading): Kept => ({ reading, sides: new Set(sidesOf(reading)) }))
        const byNumber = new Map<number, Kept>()
        const joined = new Set<Kept>()
        for (const one of isOneTwice ? withRow.toSorted((a, b) => b.sides.size - a.sides.size) : []) {
            const number = heldRowOf(one.reading.chapterId)!.sortKey
            const same = byNumber.get(number)
            if (!same) byNumber.set(number, one)
            else if (isNumberedChapter(number) && ![...one.sides].some(side => same.sides.has(side))) {
                join(same, one)
                joined.add(one)
            }
        }
        const kept = withRow.filter(one => !joined.has(one))
        const from = new Map<string, number>()
        // One that both sides have stands for itself, so it comes after those that need another.
        const unlisted = readings
            .filter(reading => !heldRowOf(reading.chapterId))
            .map(reading => ({ reading, sides: sidesOf(reading) }))
            .sort((a, b) => a.sides.length - b.sides.length)
        for (const { reading, sides } of unlisted) {
            let at = Math.max(...sides.map(side => from.get(side) ?? 0))
            while (sides.some(side => kept[at]?.sides.has(side))) at += 1
            const same = kept[at] ?? { reading, sides: new Set<string>() }
            kept[at] = same
            for (const side of sides) from.set(side, at + 1)
            join(same, { reading, sides })
        }
        for (const { reading } of kept) if (onlyInFile.has(reading)) added.push(reading)
    }
    return {
        added: added.map(reading => ({ ...reading, chapterId: idOf(reading.chapterId) })),
        gone,
        sameAs: new Map([...others.keys()].map(id => [id, idOf(id)]))
    }
}
