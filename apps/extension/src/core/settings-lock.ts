// Serialises settings writes. Each write reads the stored settings, merges its patch and writes the whole
// object back, so two writes running together would otherwise drop whichever patch landed first.
let tail: Promise<void> = Promise.resolve()

export function holdSettings<T>(work: () => Promise<T>): Promise<T> {
    const run = tail.then(work)
    tail = run.then(
        () => undefined,
        () => undefined
    )
    return run
}
