import { primedStartSection } from "../start-page"

export const sections = ["Discover", "Library", "Activity", "Stats", "Sources", "Data", "Settings"] as const
export type Section = (typeof sections)[number]

type TitleOpener = (id: string) => void

class Nav {
    // Unset until the first move, so the page opens on the start section primed just before it mounts,
    // never on whatever was primed when this module first loaded.
    #section = $state<Section | null>(null)
    #titleOpener: TitleOpener | null = null
    #findSiteFor = $state<string | null>(null)

    get section(): Section {
        return this.#section ?? primedStartSection()
    }

    set section(next: Section) {
        this.#section = next
    }

    openTitle(id: string): void {
        this.#titleOpener?.(id)
    }

    // Opens a title's drawer at its find-a-site flow. The ask waits until that flow shows, since the drawer
    // may still be loading, and the flow takes it once.
    findSite(id: string): void {
        this.#findSiteFor = id
        this.openTitle(id)
    }

    get findSiteFor(): string | null {
        return this.#findSiteFor
    }

    takeFindSite(id: string): boolean {
        if (this.#findSiteFor !== id) return false
        this.#findSiteFor = null
        return true
    }

    // A drawer closed before its find flow showed must not start it on a later open.
    dropFindSite(): void {
        this.#findSiteFor = null
    }

    // The page that shows the title drawer says how a title opens; the newest one wins.
    handleOpenTitle(opener: TitleOpener): () => void {
        this.#titleOpener = opener
        return () => {
            if (this.#titleOpener === opener) this.#titleOpener = null
        }
    }
}

export const nav = new Nav()
