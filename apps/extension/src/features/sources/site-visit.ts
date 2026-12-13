import type { SourceAdapter } from "@amr/source-sdk"
import { sourceRegistry } from "@amr/sources"

export const isReadSource = (sourceId: string): boolean => sourceRegistry.get(sourceId) !== undefined

// A visit to an address of this source, as isOnAnotherSite and trackExternalChapter take it.
export function visitTo(source: SourceAdapter, url: string) {
    return { sourceId: source.manifest.id, url, domains: source.manifest.domains, isSource: isReadSource }
}
