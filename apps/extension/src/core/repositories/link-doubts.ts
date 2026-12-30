// AniList links an old lookup may have put on the wrong series, and what the reader said about them. Kept on this device
// only: the account has no place for them.
export type LinkedSeries = { id: number; title: string }

// `name`: the title's name then, which is one of the names of the series `to`. `changedAt`: when the reader took that
// one, and `coverUrl` the cover the title had then. `isAdded`: that put it on their AniList list.
export type LinkDoubt = {
    name: string
    from: LinkedSeries
    to: LinkedSeries
    changedAt?: number | undefined
    coverUrl?: string | undefined
    isAdded?: boolean | undefined
}

// `titles` by title id. `kept`: the pairs the reader wants left as they are, also for another copy of the title.
type LinkDoubts = { titles: Record<string, LinkDoubt>; kept: string[] }

const KEY = "linkDoubts"

export const pairOf = ({ from, to }: Pick<LinkDoubt, "from" | "to">): string => `${from.id}:${to.id}`

export async function readLinkDoubts(): Promise<LinkDoubts> {
    const stored = (await browser.storage.local.get(KEY))[KEY] as Partial<LinkDoubts> | undefined
    return { titles: stored?.titles ?? {}, kept: stored?.kept ?? [] }
}

let writes: Promise<unknown> = Promise.resolve()

export function updateLinkDoubts(change: (doubts: LinkDoubts) => void): Promise<void> {
    const write = writes.then(async () => {
        const doubts = await readLinkDoubts()
        change(doubts)
        await browser.storage.local.set({ [KEY]: doubts })
    })
    writes = write.catch(() => undefined)
    return write
}

// Notes what a lookup found. The reader can take their last change back, so what they changed stays noted as it is.
export const noteLinkDoubt = (mangaId: string, doubt: LinkDoubt): Promise<void> =>
    updateLinkDoubts(({ titles }) => {
        const { from, to, changedAt } = titles[mangaId] ?? {}
        const isChanged = changedAt !== undefined && [from?.id, to?.id].includes(doubt.from.id)
        if (!isChanged) titles[mangaId] = doubt
    })
