import { HOST, libraryEnvelope } from "./gated-site.js"

// A title that an old lookup linked to an AniList series which is only named alike.
export const TITLE = "Quiet Baker"
export const OLD = { id: 7, title: "Loud Butcher" }
export const RIGHT = { id: 8, title: TITLE }
export const ID = `${HOST}:manga:quiet-baker`

export function doubtfulLibrary() {
    const envelope = libraryEnvelope([{ slug: "quiet-baker", title: TITLE }])
    Object.assign(envelope.data.manga[0], { anilistId: OLD.id, lastReadChapterNumber: 9, lastReadAt: 1000 })
    return envelope
}

// The reader's list, and what it was asked about links. Firefox runs it in the browser's own window, from its source, so
// it uses nothing around it.
export function fakeAniList(old, right) {
    const media = ({ id, title }) => ({
        id,
        title: { romaji: title, english: title, native: null, userPreferred: title },
        synonyms: [],
        format: "MANGA",
        status: "RELEASING",
        popularity: 10,
        countryOfOrigin: "JP",
        genres: [],
        tags: [],
        staff: { edges: [] },
        siteUrl: `https://anilist.co/manga/${id}`,
        coverImage: {}
    })
    const list = new Map([[old.id, { id: 70, progress: 9, status: "CURRENT", updatedAt: 1 }]])
    const looks = []
    const answer = ({ query, variables = {} }) => {
        if (query.includes("$search")) {
            // The title has no cover either, and that is searched for apart.
            if (variables.ids) looks.push([variables.search, variables.ids])
            return { Page: { media: [old, right].map(media) }, held: { media: [media(old)] } }
        }
        if (query.includes("MediaListCollection")) {
            const entries = [...list].map(([mediaId, entry]) => ({
                mediaId,
                ...entry,
                media: media({ id: mediaId, title: "" })
            }))
            return { MediaListCollection: { lists: [{ entries }] } }
        }
        if (query.includes("SaveMediaListEntry")) {
            const held = list.get(variables.mediaId) ?? { id: variables.mediaId * 10, progress: 0, status: "CURRENT" }
            const { progress = held.progress, status = held.status } = variables
            const entry = { ...held, progress, status, updatedAt: 2 }
            list.set(variables.mediaId, entry)
            return { SaveMediaListEntry: entry }
        }
        if (query.includes("Viewer")) return { Viewer: { id: 1, name: "reader" } }
        const id = variables.mediaId ?? variables.id
        return { Media: { id, chapters: null, mediaListEntry: list.get(id) ?? null } }
    }
    return { list, looks, answer }
}
