import { sendRuntimeMessage } from "../../runtime"
import { labelFromMap, type SourceLabelInfo } from "../../core/source-labels"

export type SourceListEntry = {
    id: string
    label: string
    position: number
    official: boolean
    domains: string[]
    capabilities: string[]
    canSearch: boolean
    homepage?: string
}

// Sites added from a reader page via the toolbar popup's "Add this site".
export type AddedSource = { id: string; name: string; domains: string[] }

class SourcesStore {
    // The user's own source order and names. A source is only ever shown by this label.
    infos = $state<SourceLabelInfo[]>([])
    list = $state<SourceListEntry[]>([])
    added = $state<AddedSource[]>([])

    readonly labels = $derived(new Map(this.infos.map(info => [info.id, info.label])))
    readonly officialIds = $derived(new Set(this.infos.filter(info => info.official).map(info => info.id)))
    readonly ordered = $derived(this.infos.filter(info => info.used))

    name = (sourceId: string): string => labelFromMap(this.labels, sourceId)

    async loadLabels(): Promise<void> {
        try {
            this.infos = await sendRuntimeMessage<SourceLabelInfo[]>({ type: "source:labels" })
        } catch {
            // labels are cosmetic; keep the last known set
        }
    }

    async loadList(): Promise<void> {
        try {
            this.list = await sendRuntimeMessage<SourceListEntry[]>({ type: "sources:list" })
        } catch {
            // keep the last known list
        }
    }

    async loadAdded(): Promise<void> {
        try {
            this.added = await sendRuntimeMessage<AddedSource[]>({ type: "source:list" })
        } catch {
            this.added = []
        }
    }
}

export const sources = new SourcesStore()
