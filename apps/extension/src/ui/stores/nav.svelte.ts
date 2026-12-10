import { primedStartSection } from "../../start-page"

export const sections = ["Discover", "Library", "Activity", "Stats", "Sources", "Data", "Settings"] as const
export type Section = (typeof sections)[number]

type TitleOpener = (id: string) => void

class Nav {
    // Unset until the first move, so the page opens on the start section primed just before it mounts,
    // never on whatever was primed when this module first loaded.
    #section = $state<Section | null>(null)
    #titleOpener: TitleOpener | null = null

    get section(): Section {
        return this.#section ?? primedStartSection()
    }

    set section(next: Section) {
        this.#section = next
    }

    openTitle(id: string): void {
        this.#titleOpener?.(id)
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
