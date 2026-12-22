import type { ChangeBatch } from "../../core/events"
import { subscribeChangesWhenVisible } from "../../core/events/pages"
import { LIBRARY_TABLES, PAGE_DEBOUNCE_MS, changedRows, wakesLibrary } from "../page-refresh"
import { sendRuntimeMessage } from "../../runtime"
import type { LibraryManga } from "../row-types"

// The order the full list comes in: newest change first, and for the same time the larger id first, as the
// updatedAt index reads backwards. A row without a time is not in that index, so not in the list.
function listOrder(a: LibraryManga, b: LibraryManga): number {
    return b.updatedAt - a.updatedAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)
}

const listed = (row: LibraryManga) => typeof row.updatedAt === "number" && !Number.isNaN(row.updatedAt)

class LibraryStore {
    // Rows are replaced whole, never edited in place, so a raw array is enough and much cheaper to track.
    rows = $state.raw<LibraryManga[]>([])
    // Set once the first list has answered, so nothing that depends on the library's size paints a guess first.
    loaded = $state(false)
    // The last full read failed, or a changed title could not be read: the rows are not known to be the library,
    // so an empty list then is not an empty library.
    failed = $state(false)
    #generation = 0
    // The ticket of the newest full read whose rows are shown.
    #landed = 0
    // Full reads started, and the ones still waiting for an answer.
    #fullReads = 0
    #fullReadsWaiting = 0
    // The latest row request per title, so an older answer for a title never lands over a newer one.
    #rowRequest = 0
    readonly #latestRowRequest = new Map<string, number>()

    // The rows on screen are the whole library.
    get whole(): boolean {
        return this.loaded && !this.failed
    }

    get reading(): boolean {
        return this.#fullReadsWaiting > 0
    }

    // A full read of every row. Callers that apply the answer later take a ticket first and hand it to set, so a
    // slower older answer never lands over a newer one.
    async list(): Promise<LibraryManga[]> {
        const generation = this.#generation
        this.#fullReads += 1
        this.#fullReadsWaiting += 1
        try {
            return await sendRuntimeMessage<LibraryManga[]>({ type: "library:list" })
        } catch (error) {
            // A read that a newer one replaced says nothing about the rows the newer one brought.
            if (generation === this.#generation) this.failed = true
            throw error
        } finally {
            this.#fullReadsWaiting -= 1
        }
    }

    ticket(): number {
        this.#generation += 1
        return this.#generation
    }

    isCurrent(ticket: number): boolean {
        return ticket === this.#generation
    }

    // Shows a full read's rows, unless a newer read has already landed. One that has only started does not count:
    // the answer is shown until then, so an action finds its own change in the rows it asked for. An older answer
    // says nothing about a newer read that failed.
    set(rows: LibraryManga[], ticket = this.#generation): boolean {
        if (ticket < this.#landed) return false
        this.#landed = ticket
        this.rows = rows
        this.loaded = true
        if (this.isCurrent(ticket)) this.failed = false
        return true
    }

    async reload(): Promise<void> {
        const ticket = this.ticket()
        this.set(await this.list(), ticket)
    }

    // Brings the rows up to date after a change batch (none: after an unknown change). A batch that changed no
    // title asks for nothing, one that names its titles asks for just those rows, anything else reads every
    // row. So does any change while the rows on screen are not the whole library: before the first read answered,
    // or after a read failed. Resolves false when a newer full read landed first.
    async update(batch?: ChangeBatch): Promise<boolean> {
        const changed = changedRows(batch)
        if (changed === "none") return true
        // A full read already on its way may have read before this change; reading again settles it.
        if (changed === "all" || this.reading || !this.whole) {
            const ticket = this.ticket()
            return this.set(await this.list(), ticket)
        }
        await this.#patch(changed)
        return true
    }

    async #patch(ids: readonly string[]): Promise<void> {
        const fullReads = this.#fullReads
        const request = ++this.#rowRequest
        for (const id of ids) this.#latestRowRequest.set(id, request)
        const found = await sendRuntimeMessage<LibraryManga[]>({ type: "library:rows", ids: [...ids] }).catch(error => {
            if (fullReads === this.#fullReads) this.failed = true
            throw error
        })
        const mine = ids.filter(id => this.#latestRowRequest.get(id) === request)
        for (const id of mine) this.#latestRowRequest.delete(id)
        // A full read started since then answers with these rows as fresh or fresher.
        if (fullReads !== this.#fullReads || mine.length === 0) return
        const patched = new Set(mine)
        const byId = new Map(found.map(row => [row.id, row]))
        const next = this.rows.filter(row => !patched.has(row.id))
        for (const id of mine) {
            const row = byId.get(id)
            if (row && listed(row)) next.push(row)
        }
        this.rows = next.sort(listOrder)
    }

    // Change events for anything the library shows, only while this tab is visible, plus once on every return
    // to it (with no batch: anything may have changed).
    listen(onChange: (batch?: ChangeBatch) => void): () => void {
        return subscribeChangesWhenVisible(
            LIBRARY_TABLES,
            batch => {
                if (!batch) onChange()
                else if (wakesLibrary(batch)) onChange(batch)
            },
            { debounceMs: PAGE_DEBOUNCE_MS, everyShow: true }
        )
    }
}

export const libraryStore = new LibraryStore()
