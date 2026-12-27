// What the background is busy with, in fixed words, so the event log can say what wrote a change. Several things can run
// at once, and a browser cannot tell which of them a write belongs to: then all of them are named.

const active: string[] = []

export async function doing<T>(what: string | undefined, run: () => Promise<T>): Promise<T> {
    if (what === undefined) return run()
    active.push(what)
    try {
        return await run()
    } finally {
        active.splice(active.indexOf(what), 1)
    }
}

export const nowDoing = (): string[] => [...new Set(active)]
