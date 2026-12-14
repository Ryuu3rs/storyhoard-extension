import type { LibraryManga } from "./row-types"

type ReadCovers = (titles: readonly LibraryManga[]) => Promise<ReadonlyMap<string, { blob: Blob }>>

// Object URLs for the cached covers of the popup rows on screen. Each title's cover is read once,
// and every URL minted here is revoked when the list reloads or the popup closes.
export class PopupCovers {
    private urls: Record<string, string> = {}
    private asked = new Set<string>()
    private generation = 0

    constructor(
        private readonly read: ReadCovers,
        private readonly mint: (blob: Blob) => string = blob => URL.createObjectURL(blob),
        private readonly revoke: (url: string) => void = url => URL.revokeObjectURL(url)
    ) {}

    async load(rows: readonly LibraryManga[]): Promise<Record<string, string>> {
        const titles = rows.filter(m => !m.displayCoverUrl && !this.asked.has(m.id))
        if (titles.length === 0) return { ...this.urls }
        for (const m of titles) this.asked.add(m.id)
        const generation = this.generation
        let covers: ReadonlyMap<string, { blob: Blob }>
        try {
            covers = await this.read(titles)
        } catch {
            // No covers is fine - rows fall back to their cover address or a title initial.
            return { ...this.urls }
        }
        if (generation !== this.generation) return { ...this.urls }
        for (const [id, record] of covers) {
            const previous = this.urls[id]
            this.urls[id] = this.mint(record.blob)
            if (previous) this.revoke(previous)
        }
        return { ...this.urls }
    }

    // The saved image of a title whose cover on the account did not load, which load() leaves out.
    loadSaved(m: LibraryManga): Promise<Record<string, string>> {
        const { displayCoverUrl: _dead, ...row } = m
        return this.load([row])
    }

    // A fresh read for a reloaded list: the old URLs are revoked once the new ones are minted.
    async reload(rows: readonly LibraryManga[]): Promise<Record<string, string>> {
        const old = Object.values(this.urls)
        this.reset()
        const next = await this.load(rows)
        for (const url of old) this.revoke(url)
        return next
    }

    revokeAll(): void {
        for (const url of Object.values(this.urls)) this.revoke(url)
        this.reset()
    }

    private reset(): void {
        this.urls = {}
        this.asked = new Set()
        this.generation++
    }
}
