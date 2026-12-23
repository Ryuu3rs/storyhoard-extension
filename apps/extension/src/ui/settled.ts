// How long other work waits for a save the background does not answer.
export const SAVE_WAIT_MS = 10_000

// Done when the work is over, however it ended, or when it has taken too long to keep others waiting.
export async function settledOrLate(work: Promise<unknown>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<void>(resolve => (timer = setTimeout(resolve, SAVE_WAIT_MS)))
    await Promise.race([work.catch(() => undefined), late])
    clearTimeout(timer)
}
