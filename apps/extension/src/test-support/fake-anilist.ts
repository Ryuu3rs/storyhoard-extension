// AniList as the extension meets it on the network: accounts by token, each with its own list. It answers the requests
// features/anilist/anilist.ts sends, stamps an entry with its own clock on every change, and a test can make it slow,
// busy or unreachable through `before`.

export type Entry = { id: number; progress: number; status: string; updatedAt: number; score?: number }
type Kind = "viewer" | "list" | "search" | "progress" | "entryId" | "entry" | "save" | "delete"
export type AniListRequest = { kind: Kind; token: string; mediaId?: number; at: number }

const kindOf = (query: string): Kind => {
    if (query.includes("MediaListCollection")) return "list"
    if (query.includes("DeleteMediaListEntry")) return "delete"
    if (query.includes("SaveMediaListEntry")) return "save"
    if (query.includes("Viewer")) return "viewer"
    if (query.includes("$search")) return "search"
    if (query.includes("chapters")) return "entry"
    return /mediaListEntry\s*{\s*id\s*}/.test(query) ? "entryId" : "progress"
}

const answer = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } })

export const refused = (status: number, message: string, headers?: Record<string, string>) =>
    answer({ errors: [{ message, status }] }, status, headers)

export class FakeAniList {
    readonly accounts = new Map<string, { name: string; list: Map<number, Entry> }>()
    // The chapter total of a finished series. Any other media is an ongoing one.
    readonly totals = new Map<number, number>()
    // What a series is called besides "Title <id>".
    readonly otherNames = new Map<number, string>()
    readonly requests: AniListRequest[] = []
    // The media id of every change it took, in order.
    readonly saved: number[] = []
    // Runs before a request is answered. What it returns is the answer instead.
    before: ((request: AniListRequest) => Promise<Response | void> | Response | void) | undefined
    private nextId = 1

    account(token: string, name = token): Map<number, Entry> {
        const known = this.accounts.get(token)
        if (known) return known.list
        // One account can have several tokens, a new one for every time it is connected.
        const list = [...this.accounts.values()].find(a => a.name === name)?.list ?? new Map<number, Entry>()
        this.accounts.set(token, { name, list })
        return list
    }

    // The reader's own change on the AniList site, or the extension's.
    change(
        list: Map<number, Entry>,
        mediaId: number,
        change: Partial<Pick<Entry, "progress" | "status" | "score">>
    ): Entry {
        const held = list.get(mediaId) ?? { id: this.nextId++, progress: 0, status: "CURRENT" }
        const entry = { ...held, ...change, updatedAt: Math.floor(Date.now() / 1000) }
        list.set(mediaId, entry)
        return entry
    }

    async answer(init: RequestInit | undefined): Promise<Response> {
        const token = new Headers(init?.headers).get("Authorization")?.replace("Bearer ", "") ?? ""
        const { query, variables } = JSON.parse(String(init?.body)) as {
            query: string
            variables: { mediaId?: number; progress?: number; status?: string; id?: number; search?: string }
        }
        const { mediaId, progress, status, search } = variables
        const request = {
            kind: kindOf(query),
            token,
            at: Date.now(),
            ...(mediaId === undefined ? {} : { mediaId })
        }
        this.requests.push(request)
        const instead = await this.before?.(request)
        if (instead) return instead
        const named = (id: number) => ({
            title: { romaji: `Title ${id}` },
            synonyms: [this.otherNames.get(id) ?? null]
        })
        if (request.kind === "search") {
            const ids = [Number(/^Title (\d+)$/.exec(search!)?.[1]), ...this.otherNames.keys()]
            const media = ids.filter(id => id > 0).map(id => ({ id, ...named(id), status: "RELEASING", genres: [] }))
            return answer({ data: { Page: { media } } })
        }
        const account = this.accounts.get(token)
        if (!account) return refused(400, "Invalid token")
        const { name, list } = account
        const entry = mediaId === undefined ? undefined : list.get(mediaId)
        switch (request.kind) {
            case "viewer":
                return answer({ data: { Viewer: { id: 1, name } } })
            case "list": {
                const entries = [...list].map(([id, held]) => {
                    const chapters = this.totals.get(id) ?? null
                    const status = chapters === null ? "RELEASING" : "FINISHED"
                    return { ...held, media: { id, title: { romaji: `Title ${id}` }, status, chapters, genres: [] } }
                })
                return answer({ data: { MediaListCollection: { lists: [{ entries }] } } })
            }
            case "delete": {
                for (const [id, held] of list) if (held.id === variables.id) list.delete(id)
                return answer({ data: { DeleteMediaListEntry: { deleted: true } } })
            }
            case "save": {
                this.saved.push(mediaId!)
                const saved = this.change(list, mediaId!, {
                    ...(progress === undefined ? {} : { progress }),
                    ...(status === undefined ? {} : { status })
                })
                return answer({ data: { SaveMediaListEntry: saved } })
            }
            default: {
                const chapters = this.totals.get(mediaId!) ?? null
                const media = { chapters, status: chapters === null ? "RELEASING" : "FINISHED" }
                return answer({ data: { Media: { ...media, ...named(mediaId!), mediaListEntry: entry ?? null } } })
            }
        }
    }
}
