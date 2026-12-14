// The note being typed on a title's page. `base` is the text the typing started from, so a note that arrived
// from another device or tab is told apart from one the reader changed here.
export type NoteDraft = { mangaId: string; base: string; stored: string; text: string }

export function openNote(mangaId: string, stored: string | undefined): NoteDraft {
    const note = stored ?? ""
    return { mangaId, base: note, stored: note, text: note }
}

export function changedNote(draft: NoteDraft): string | undefined {
    const note = draft.text.trim()
    return note === draft.base.trim() ? undefined : note
}

// A note stored elsewhere is shown, unless the reader is in the middle of changing this one.
export function followStoredNote(draft: NoteDraft, stored: string | undefined): NoteDraft {
    const note = stored ?? ""
    if (note === draft.stored) return draft
    return changedNote(draft) === undefined ? openNote(draft.mangaId, note) : { ...draft, stored: note }
}
