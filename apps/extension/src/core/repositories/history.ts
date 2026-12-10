import { trackStores, db } from "../../database"

export async function clearHistory(): Promise<void> {
    await trackStores(["historyEvents", "progress"], () =>
        db.transaction("rw", [db.historyEvents, db.progress], async () => {
            await Promise.all([db.historyEvents.clear(), db.progress.clear()])
        })
    )
}
