import Dexie from "dexie"
import { changeBus, type ChangeBus } from "./bus"
import type { ChangeEvent } from "./types"

export type RecordChange = (event: ChangeEvent) => void

// Runs a write and emits what it recorded once the write has committed. A write that throws (its
// transaction rolled back) emits nothing, and so does one that recorded nothing. Called inside an
// outer transaction, it waits for the outermost one to commit, so a later rollback also emits nothing.
// No Dexie hooks: a second subscriber on a table hook gets null in the minified build.
// Chained on Dexie's promise, not an async function: inside a transaction, a write that awaits a nested
// afterCommit and then touches the database again would otherwise find its transaction committed.
export function afterCommit<T>(run: (record: RecordChange) => Promise<T>, bus: ChangeBus = changeBus): Promise<T> {
    const recorded: ChangeEvent[] = []
    const outer = Dexie.currentTransaction
    return Dexie.Promise.resolve(
        run(event => {
            recorded.push(event)
        })
    ).then(result => {
        if (recorded.length === 0) return result
        if (outer) {
            let root = outer
            while (root.parent) root = root.parent
            root.on("complete", () => bus.emit(recorded))
        } else {
            bus.emit(recorded)
        }
        return result
    }) as unknown as Promise<T>
}
