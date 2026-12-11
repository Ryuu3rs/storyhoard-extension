// The Library page's state that other parts of the app page reach into: the tag and source filters a title
// or the Sources page sends the user to, and the selection that a title click, the palette and Surprise Me
// respect. The rest of the Library page's state stays inside the page.

const BULK_REMOVE_ARM_MS = 5000

class LibraryPageStore {
    categoryFilter = $state("")
    sourceFilter = $state("")
    selectMode = $state(false)
    selectedIds = $state<Set<string>>(new Set())
    bulkMessage = $state("")
    // Remove is irreversible and acts on a whole selection, so it takes two clicks: the first arms it
    // against the exact id set on screen, the second runs it only if that set is unchanged. Arming lapses
    // on a timer, on Cancel, and whenever the selection changes.
    bulkRemoveArmed = $state(false)
    #armedKey = ""
    #armTimer: ReturnType<typeof setTimeout> | undefined

    toggleSelect = (id: string): void => {
        const next = new Set(this.selectedIds)
        if (next.has(id)) next.delete(id)
        else next.add(id)
        this.selectedIds = next
        this.disarmBulkRemove()
    }

    clearSelection = (): void => {
        this.selectedIds = new Set()
        this.selectMode = false
        this.bulkMessage = ""
        this.disarmBulkRemove()
    }

    disarmBulkRemove = (): void => {
        this.bulkRemoveArmed = false
        this.#armedKey = ""
        if (this.#armTimer) clearTimeout(this.#armTimer)
        this.#armTimer = undefined
    }

    armBulkRemove(key: string): void {
        this.bulkRemoveArmed = true
        this.#armedKey = key
        if (this.#armTimer) clearTimeout(this.#armTimer)
        this.#armTimer = setTimeout(this.disarmBulkRemove, BULK_REMOVE_ARM_MS)
    }

    isArmedFor(key: string): boolean {
        return this.bulkRemoveArmed && key === this.#armedKey
    }
}

export const libraryPage = new LibraryPageStore()
