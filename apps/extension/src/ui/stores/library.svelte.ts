import { subscribeChangesWhenVisible } from "../../core/events/pages"
import type { LibraryManga } from "../../database"
import { LIBRARY_TABLES, PAGE_DEBOUNCE_MS, wakesLibrary } from "../../page-refresh"
import { sendRuntimeMessage } from "../../runtime"

class LibraryStore {
    // Rows are replaced whole, never edited in place, so a raw array is enough and much cheaper to track.
    rows = $state.raw<LibraryManga[]>([])
    // Set once the first list has answered, so nothing that depends on the library's size paints a guess first.
    loaded = $state(false)
    #generation = 0

    // A full read of every row. Callers that apply the answer later take a ticket first and check it is still
    // current, so a slower older answer never lands over a newer one.
    list(): Promise<LibraryManga[]> {
        return sendRuntimeMessage<LibraryManga[]>({ type: "library:list" })
    }

    ticket(): number {
        this.#generation += 1
        return this.#generation
    }

    isCurrent(ticket: number): boolean {
        return ticket === this.#generation
    }

    set(rows: LibraryManga[]): void {
        this.rows = rows
        this.loaded = true
    }

    async reload(): Promise<void> {
        const ticket = this.ticket()
        const next = await this.list()
        if (this.isCurrent(ticket)) this.set(next)
    }

    // Change events for anything the library shows, only while this tab is visible, plus once on every return
    // to it. Every event is a full reload for now. Patching just the rows an event names by id (and keeping the
    // full reload for bulk events) belongs here when that lands.
    listen(reload: () => void): () => void {
        return subscribeChangesWhenVisible(
            LIBRARY_TABLES,
            batch => {
                if (!batch || wakesLibrary(batch)) reload()
            },
            { debounceMs: PAGE_DEBOUNCE_MS, everyShow: true }
        )
    }
}

export const libraryStore = new LibraryStore()
