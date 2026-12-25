import type { ReadingProgress } from "@amr/contracts"
import type { AmrDatabase, HistoryEvent } from "../core/db/database"

// What version 0.35.3 did with the link, the chapters and the readings of a copy it took by "Merge". It knew a reading by
// its chapter alone, and left the title on the site it was on.
export async function importAs0353(db: AmrDatabase, envelope: unknown): Promise<void> {
    const { data } = structuredClone(envelope) as {
        data: { sourceLinks: never[]; chapters: never[]; progress: ReadingProgress[]; historyEvents: HistoryEvent[] }
    }
    await db.sourceLinks.bulkPut(data.sourceLinks)
    await db.chapters.bulkPut(data.chapters)
    for (const mark of data.progress) {
        const held = await db.progress.get(mark.chapterId)
        const newer = held && held.updatedAt > mark.updatedAt ? held : mark
        await db.progress.put({ ...newer, completed: mark.completed || held?.completed === true })
    }
    const nameOf = (event: HistoryEvent) => `${event.mangaId}|${event.chapterId}|${event.type}|${event.occurredAt}`
    const seen = new Set((await db.historyEvents.toArray()).map(nameOf))
    for (const { id: _id, ...event } of data.historyEvents) {
        if (!seen.has(nameOf(event))) await db.historyEvents.add(event)
        seen.add(nameOf(event))
    }
}
