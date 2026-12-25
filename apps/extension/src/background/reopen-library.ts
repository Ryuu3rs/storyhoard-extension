import { db } from "../core/db/database"
import { configureAccountAlarms } from "./alarms"
import { restartUserSourcesInit } from "./user-sources-ready"

// The tables Dexie starts with. An update of the library that stops half way leaves it on those of an older version,
// and if a page then finished the update, the newer tables would stay unknown to this worker.
const dexie = db as unknown as { _dbSchema: unknown }
const tables = dexie._dbSchema

// Dexie keeps a failed open and answers every later read with it until the worker ends. One new open, and only when
// the reader asks for it: never on a timer. A library that is open or being opened is left alone. The added sites are
// read from it, so they are registered again before any other request is answered.
export async function reopenLibrary(): Promise<void> {
    // The accounts are in a database of their own that opens anew with the next read of it, which is this one. The
    // alarms of a browser start or an update that found it closed were never set.
    void configureAccountAlarms()
    if (!db.hasFailed()) return
    dexie._dbSchema = tables
    const opened = db.open()
    void restartUserSourcesInit()
    await opened
}
