// A read chapter's address, as a library row keeps it and the account syncs it. The account refuses the whole
// row over a link it would not store, so this takes exactly what it takes: a web address it can parse, no
// longer than it keeps.
export const MAX_CHAPTER_LINK = 2000

export function isChapterLink(v: unknown): v is string {
    if (typeof v !== "string" || v.length > MAX_CHAPTER_LINK || !/^https?:\/\//i.test(v)) return false
    if (/[\u0000-\u001f\u007f]/.test(v)) return false
    try {
        new URL(v)
        return true
    } catch {
        return false
    }
}
