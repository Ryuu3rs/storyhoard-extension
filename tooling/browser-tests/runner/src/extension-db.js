// Puts rows into the extension's database and reads whole stores back, as `{ store: rows }`. Opening it before
// the extension has created it would leave an empty database in its place, so that open is called off and tried
// again until the extension's own is there. Every failure rejects, and so does waiting longer than `deadlineMs`.
// Self-contained: it runs inside the extension's page or worker, passed as a function to Playwright or as source
// text to WebDriver.
export const extensionDb = ({ database = "all-mangas-reader", put = {}, read = [], deadlineMs = 15_000 }) =>
    new Promise((resolve, reject) => {
        let db
        let settled = false
        let problem = "the extension never created it"
        const settle = (finish, value) => {
            settled = true
            clearTimeout(deadline)
            db?.close()
            finish(value)
        }
        const deadline = setTimeout(
            () => settle(reject, new Error(`No answer from database "${database}" in ${deadlineMs} ms: ${problem}`)),
            deadlineMs
        )
        const attempt = () => {
            if (settled) return
            const open = indexedDB.open(database)
            open.onupgradeneeded = () => open.transaction.abort()
            open.onerror = () => {
                if (open.error?.name === "AbortError") setTimeout(attempt, 100)
                else settle(reject, open.error)
            }
            open.onsuccess = () => {
                if (settled) return open.result.close()
                db = open.result
                problem = "its transaction never finished"
                try {
                    const writes = Object.entries(put)
                    const tx = db.transaction(
                        [...new Set([...Object.keys(put), ...read])],
                        writes.length > 0 ? "readwrite" : "readonly"
                    )
                    for (const [store, rows] of writes) for (const row of rows) tx.objectStore(store).put(row)
                    const results = read.map(store => [store, tx.objectStore(store).getAll()])
                    tx.oncomplete = () =>
                        settle(resolve, Object.fromEntries(results.map(([store, request]) => [store, request.result])))
                    tx.onabort = () => settle(reject, tx.error)
                } catch (error) {
                    settle(reject, error)
                }
            }
        }
        attempt()
    })

// The same, in the extension page a WebDriver session is on.
export async function driverExtensionDb(driver, request) {
    const { stores, error } = await driver.executeAsyncScript(
        `const [request, done] = arguments
        ;(${extensionDb})(request).then(stores => done({ stores }), error => done({ error: String(error) }))`,
        request
    )
    if (error) throw new Error(error)
    return stores
}
