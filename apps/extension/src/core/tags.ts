// What a reader changed about a title's tags. With both parts it is a rename.
export type TagChange = { add?: string[] | undefined; remove?: string[] | undefined }

// The account refuses a title with more.
export const MAX_TAGS = 100

// The tags a title has after a change to the ones it has now, trimmed and without blanks or repeats. A renamed tag
// keeps its place, and a title that no longer has the old one does not get the new one.
export function changedTags(tags: readonly string[] = [], { add = [], remove = [] }: TagChange): string[] {
    const gone = new Set(remove)
    const first = tags.findIndex(tag => gone.has(tag))
    const kept = tags.filter(tag => !gone.has(tag))
    const place = first < 0 ? kept.length : first
    const added = gone.size > 0 && first < 0 ? [] : add
    const next = [...kept.slice(0, place), ...added, ...kept.slice(place)]
    return [...new Set(next.map(tag => tag.trim()).filter(Boolean))]
}

export function withTags<T extends { categories?: string[] }>(row: T, change: TagChange): T {
    const { categories, ...rest } = row
    const next = changedTags(categories, change)
    return (next.length > 0 ? { ...rest, categories: next } : rest) as T
}
