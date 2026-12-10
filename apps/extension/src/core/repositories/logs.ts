import { type LogEntry, db } from "../../database"

// Bounded diagnostic-log ring buffer. Appends then count-trims to the newest LOG_MAX
// entries (by insertion id) - same append-then-prune shape as recordAnalyticsEvent but
// count- rather than age-bounded. Backs the user-exportable log (log:export).
export const LOG_MAX = 1000

export async function recordLog(entry: Omit<LogEntry, "id">): Promise<void> {
    await db.logs.add(entry)
    const count = await db.logs.count()
    if (count > LOG_MAX) {
        const excess = await db.logs
            .orderBy("id")
            .limit(count - LOG_MAX)
            .primaryKeys()
        if (excess.length > 0) await db.logs.bulkDelete(excess)
    }
}

// All log entries, newest-first, for the export.
export async function getLogs(): Promise<LogEntry[]> {
    return (await db.logs.orderBy("id").toArray()).reverse()
}
