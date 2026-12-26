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

// How long after an edit its title is read once more. A change notice for it has long been answered by then.
const EDIT_READ_MS = 1_000

// What the reader changed in one title on this page: the changed fields, or none when it was removed.
type Edit = { at: number; id: string; fields?: Partial<LibraryManga> }

function changedFields(before: LibraryManga, after: LibraryManga): Partial<LibraryManga> {
    const keys = Object.keys({ ...before, ...after }) as Array<keyof LibraryManga>
    return Object.fromEntries(keys.filter(key => before[key] !== after[key]).map(key => [key, after[key]]))
}

class LibraryStore {
    // Rows are replaced whole, never edited in place, so a raw array is enough and much cheaper to track.
    #rows = $state.raw<LibraryManga[]>([])
    // Set once the first list has answered, so nothing that depends on the library's size paints a guess first.
    loaded = $state(false)
    // The last full read failed, or a changed title could not be read: the rows are not known to be the library,
    // so an empty list then is not an empty library.
    failed = $state(false)
    #generation = 0
    // Puts reads and edits in the order they were made. A read's ticket is its time.
    #clock = 0
    #edits: Edit[] = []
    // The ticket of the newest full read whose rows are shown.
    #landed = 0
    // Full reads started, and the ones still waiting for an answer.
    #fullReads = 0
    #fullReadsWaiting = 0
    // The latest row request per title, so an older answer for a title never lands over a newer one.
    readonly #latestRowRequest = new Map<string, number>()
    // Titles edited here that no read was asked for since. An edit is shown when its save is answered, and a late
    // answer may put it over something newer, so they are read once more unless a change notice does it first.
    readonly #unread = new Set<string>()
    #readSoon: ReturnType<typeof setTimeout> | undefined
    #onChange: ((batch?: ChangeBatch) => void) | undefined

    get rows(): LibraryManga[] {
        return this.#rows
    }

    // Pages set the rows only to show an edit they saved, so what differs is what the reader changed.
    set rows(next: LibraryManga[]) {
        const byId = new Map(next.map(row => [row.id, row]))
        for (const row of this.#rows) {
            const edited = byId.get(row.id)
            if (edited !== row) this.edited(row, edited)
        }
        this.#rows = next
    }

    // Notes one edit, or a removal without an `after`. A page calls it only for a title that has no row here yet.
    edited(before: LibraryManga, after?: LibraryManga): void {
        const fields = after && ($state.snapshot(changedFields(before, after)) as Partial<LibraryManga>)
        this.#edits.push({ at: ++this.#clock, id: before.id, ...(fields && { fields }) })
        this.#unread.add(before.id)
        this.#readSoon ??= setTimeout(() => {
            this.#readSoon = undefined
            const ids = [...this.#unread]
            this.#unread.clear()
            if (ids.length > 0) this.#onChange?.([{ table: "manga", ids }])
        }, EDIT_READ_MS)
    }

    // An answer asked for before an edit does not have it, so the edit is laid over it again.
    #withEdits(rows: LibraryManga[], asked: number): LibraryManga[] {
        const edits = this.#edits.filter(edit => edit.at > asked)
        if (edits.length === 0) return rows
        const byId = new Map(rows.map(row => [row.id, row]))
        for (const { id, fields } of edits) {
            const row = byId.get(id)
            if (row && fields) byId.set(id, { ...row, ...fields })
            else byId.delete(id)
        }
        return [...byId.values()]
    }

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
        this.#unread.clear()
        this.#generation = ++this.#clock
        return this.#generation
    }

    isCurrent(ticket: number): boolean {
        return ticket === this.#generation
    }

    // Shows a full read's rows, unless a newer read has already landed. One that has only started does not count:
    // the answer is shown until then, so an action finds its own change in the rows it asked for. The reader's
    // edits since it was asked for stay. An older answer says nothing about a newer read that failed.
    set(rows: LibraryManga[], ticket = this.#generation): boolean {
        if (ticket < this.#landed) return false
        this.#landed = ticket
        this.#rows = this.#withEdits(rows, ticket)
        this.#edits = this.#edits.filter(edit => edit.at > ticket)
        this.loaded = true
        if (this.isCurrent(ticket)) this.failed = false
        return true
    }

    // Reads every row. Once rows are on screen, the answer is dropped when a newer read has started: that one
    // answers with these rows as fresh or fresher. Resolves false then.
    async reload(): Promise<boolean> {
        const ticket = this.ticket()
        const rows = await this.list()
        if (this.loaded && !this.isCurrent(ticket)) return false
        return this.set(rows, ticket)
    }

    // Brings the rows up to date after a change batch (none: after an unknown change). A batch that changed no
    // title asks for nothing, one that names its titles asks for just those rows, anything else reads every
    // row. So does any change while the rows on screen are not the whole library: before the first read answered,
    // or after a read failed. Resolves false when a newer read made this one's answer stale.
    async update(batch?: ChangeBatch): Promise<boolean> {
        const changed = changedRows(batch)
        if (changed === "none") return true
        // A full read already on its way may have read before this change; reading again settles it.
        if (changed === "all" || this.reading || !this.whole) return this.reload()
        return this.#patch(changed)
    }

    async #patch(ids: readonly string[]): Promise<boolean> {
        const fullReads = this.#fullReads
        const request = ++this.#clock
        for (const id of ids) {
            this.#latestRowRequest.set(id, request)
            this.#unread.delete(id)
        }
        const found = await sendRuntimeMessage<LibraryManga[]>({ type: "library:rows", ids: [...ids] }).catch(error => {
            if (fullReads === this.#fullReads) this.failed = true
            throw error
        })
        const mine = ids.filter(id => this.#latestRowRequest.get(id) === request)
        for (const id of mine) this.#latestRowRequest.delete(id)
        // A full read started since then answers with these rows as fresh or fresher.
        if (fullReads !== this.#fullReads || mine.length === 0) return false
        const patched = new Set(mine)
        const byId = new Map(this.#withEdits(found, request).map(row => [row.id, row]))
        const next = this.#rows.filter(row => !patched.has(row.id))
        for (const id of mine) {
            const row = byId.get(id)
            if (row && listed(row)) next.push(row)
        }
        this.#rows = next.sort(listOrder)
        return true
    }

    // Change events for anything the library shows, only while this tab is visible, plus once on every return
    // to it (with no batch: anything may have changed).
    listen(onChange: (batch?: ChangeBatch) => void): () => void {
        this.#onChange = onChange
        const stop = subscribeChangesWhenVisible(
            LIBRARY_TABLES,
            batch => {
                if (!batch) onChange()
                else if (wakesLibrary(batch)) onChange(batch)
            },
            { debounceMs: PAGE_DEBOUNCE_MS, everyShow: true }
        )
        return () => {
            this.#onChange = undefined
            stop()
        }
    }
}

export const libraryStore = new LibraryStore()
