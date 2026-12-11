import { changeBus, mergeChanges, type ChangeBatch, type ChangeEvent, type ChangeTable } from "../core/events"

// Collects what the change bus emits, so a test can check what a write reported once it committed.
export function recordChanges() {
    changeBus.flush()
    const batches: ChangeBatch[] = []
    const stop = changeBus.subscribe(batch => batches.push(batch))
    return {
        // Every event emitted so far, merged per store.
        events(): ChangeEvent[] {
            changeBus.flush()
            return mergeChanges(batches.flat())
        },
        // The event for one store, or undefined when the store was not reported.
        of(table: ChangeTable): ChangeEvent | undefined {
            return this.events().find(event => event.table === table)
        },
        clear(): void {
            changeBus.flush()
            batches.length = 0
        },
        stop
    }
}
