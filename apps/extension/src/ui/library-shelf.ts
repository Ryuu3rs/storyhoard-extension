export const LIBRARY_READ_FAILED =
    "StoryHoard could not read your library. Your library is safe - do not remove the extension. Close and reopen the browser. If this keeps happening, report it."

export type LibraryShelf = "loading" | "unread" | "empty" | "titles"

// What a page says about its list of titles. A read that failed knows nothing, so with no titles in hand it is
// never an empty library.
export function libraryShelf(state: { loaded: boolean; failed: boolean; count: number }): LibraryShelf {
    if (state.count > 0) return "titles"
    if (state.failed) return "unread"
    return state.loaded ? "empty" : "loading"
}
