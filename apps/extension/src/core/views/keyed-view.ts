import { changeBus, type ChangeBus, type ChangeEvent, type ChangeTable } from "../events"

// The keys of a view one change touches: a list (empty when it touches nothing the view holds), or "all"
// when any key may have changed.
export type ViewKeys = readonly string[] | "all"

export type KeyedViewSource<Entry> = {
    // The stores the view is built from.
    tables: readonly ChangeTable[]
    keysOf(event: ChangeEvent): ViewKeys
    loadAll(): Promise<Map<string, Entry>>
    // The entries for these keys. A key missing from the answer has no entry any more.
    load(keys: readonly string[]): Promise<Map<string, Entry>>
}

type Invalidatable = { invalidate(): void }

// Every view alive in this context, so all of them can be read again from scratch at once.
const everyView = new Set<Invalidatable>()

// Drops what every view holds. For a full read a page makes when it opens: anything written without an event
// (a schema upgrade, a test seeding the store) is then picked up by the views too.
export function invalidateAllViews(): void {
    for (const view of everyView) view.invalidate()
}

// Entries kept by key in the background, built once and then kept current by change events: an event for
// some keys reads just those keys again, a broad event reads everything again. Nothing is read until someone
// asks, and a read only does the work the events since the last read call for.
export class KeyedView<Entry> {
    readonly #source: KeyedViewSource<Entry>
    readonly #bus: ChangeBus
    readonly #stop: () => void
    #entries: Map<string, Entry> | undefined
    #stale = false
    readonly #dirty = new Set<string>()
    #running: Promise<void> | undefined
    #version = 0

    constructor(source: KeyedViewSource<Entry>, bus: ChangeBus = changeBus) {
        this.#source = source
        this.#bus = bus
        this.#stop = bus.subscribe(batch => {
            // Before the first build there is nothing to keep current: that build reads everything anyway.
            if (!this.#entries && !this.#running) return
            for (const event of batch) {
                const keys = source.keysOf(event)
                if (keys === "all") this.#stale = true
                else for (const key of keys) this.#dirty.add(key)
            }
        }, source.tables)
        everyView.add(this)
    }

    // Goes up by one each time the entries change, so a summary built from them knows when to build again.
    get version(): number {
        return this.#version
    }

    // Drops everything held, for a change no event reports.
    invalidate(): void {
        if (this.#entries || this.#running) this.#stale = true
    }

    dispose(): void {
        this.#stop()
        everyView.delete(this)
    }

    async read(): Promise<ReadonlyMap<string, Entry>> {
        for (;;) {
            // A write that committed just before this read has its event waiting for the end of the bus window.
            this.#bus.flush()
            if (this.#running) {
                await this.#running
                continue
            }
            if (this.#entries && !this.#stale && this.#dirty.size === 0) return this.#entries
            const run = this.#update().finally(() => {
                if (this.#running === run) this.#running = undefined
            })
            this.#running = run
        }
    }

    async #update(): Promise<void> {
        if (!this.#entries || this.#stale) {
            this.#stale = false
            this.#dirty.clear()
            try {
                this.#entries = await this.#source.loadAll()
            } catch (error) {
                this.#stale = Boolean(this.#entries)
                throw error
            }
            this.#version += 1
            return
        }
        const keys = [...this.#dirty]
        this.#dirty.clear()
        let loaded: Map<string, Entry>
        try {
            loaded = await this.#source.load(keys)
        } catch (error) {
            for (const key of keys) this.#dirty.add(key)
            throw error
        }
        const entries = this.#entries
        for (const key of keys) {
            const entry = loaded.get(key)
            if (entry === undefined) entries.delete(key)
            else entries.set(key, entry)
        }
        this.#version += 1
    }
}

// The keys a title-keyed store's event touches. `fields`, when given, are the only fields the view reads: an
// event that changed none of them touches nothing. A title-keyed event without ids, or a store event without
// the titles it belongs to, may touch any title.
export function titleKeys(event: ChangeEvent, fields?: ReadonlySet<string>): ViewKeys {
    if (fields && event.fields && !event.fields.some(field => fields.has(field))) return []
    const keys = event.table === "manga" || event.table === "sourceLinks" ? event.ids : event.titleIds
    return keys ?? "all"
}

// The keys of a store keyed by its own primary key: the ids the event names, or all of them.
export function rowKeys(event: ChangeEvent): ViewKeys {
    return event.ids ?? "all"
}

// A value built from keyed views, built again only when one of them changed since the last build.
export class ViewSummary<T> {
    readonly #views: readonly KeyedView<unknown>[]
    readonly #build: () => T | Promise<T>
    #built: { versions: string; value: T } | undefined
    // Goes up with each invalidate(), so a build that was running when one landed is not kept.
    #invalidations = 0

    constructor(views: readonly KeyedView<any>[], build: () => T | Promise<T>) {
        this.#views = views
        this.#build = build
        everyView.add(this)
    }

    async read(): Promise<T> {
        await Promise.all(this.#views.map(view => view.read()))
        const versions = this.#views.map(view => view.version).join(":")
        if (this.#built?.versions === versions) return this.#built.value
        const invalidations = this.#invalidations
        const value = await this.#build()
        // An outside input changed while this build ran and may not be in it: the next read builds again.
        if (this.#invalidations === invalidations) this.#built = { versions, value }
        return value
    }

    // Drops the built value, for an input outside the views that changed.
    invalidate(): void {
        this.#invalidations += 1
        this.#built = undefined
    }
}
