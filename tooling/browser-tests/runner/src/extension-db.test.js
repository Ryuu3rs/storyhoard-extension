import { expect, test } from "@playwright/test"
import { chromium } from "./chromium.js"
import { chromiumExtension } from "../../src/paths.js"
import { extensionDb } from "./extension-db.js"

// Tests seed the library right after a launch, when the extension may not have created its database yet. The
// helper has to wait for it, never make an empty one in its place, and say why when it cannot answer.

const createDatabase = database =>
    new Promise((resolve, reject) => {
        const open = indexedDB.open(database, 2)
        open.onupgradeneeded = () => open.result.createObjectStore("rows", { keyPath: "id" })
        open.onerror = () => reject(open.error)
        open.onsuccess = () => {
            open.result.close()
            resolve()
        }
    })

const databaseNames = () => indexedDB.databases().then(databases => databases.map(({ name }) => name))

let context
let targets

test.beforeAll(async () => {
    context = await chromium.launchPersistentContext("", {
        channel: "chromium",
        headless: true,
        args: [`--disable-extensions-except=${chromiumExtension}`, `--load-extension=${chromiumExtension}`]
    })
    let [worker] = context.serviceWorkers()
    worker ??= await context.waitForEvent("serviceworker")
    const page = await context.newPage()
    await page.goto(`chrome-extension://${new URL(worker.url()).host}/app.html`, { waitUntil: "domcontentloaded" })
    targets = { page, worker }
})

test.afterAll(() => context?.close())

for (const where of ["page", "worker"]) {
    test(`a seed sent before the database exists lands in it once it is created, from the ${where}`, async () => {
        const target = targets[where]
        const database = `late-${where}`
        // Both run in order in the same place, so the seed's first open always comes before the database is made.
        const [stores] = await Promise.all([
            target.evaluate(extensionDb, { database, put: { rows: [{ id: "a", n: 1 }] }, read: ["rows"] }),
            target.evaluate(createDatabase, database)
        ])
        expect(stores).toEqual({ rows: [{ id: "a", n: 1 }] })
    })
}

test("a failed seed rejects with the database's own error", async () => {
    const { worker } = targets
    await worker.evaluate(createDatabase, "failing")
    await expect(worker.evaluate(extensionDb, { database: "failing", read: ["missing"] })).rejects.toThrow(
        /NotFoundError|object stores was not found/
    )
    await expect(worker.evaluate(extensionDb, { database: "failing", put: { rows: [{ n: 1 }] } })).rejects.toThrow(
        /DataError|key path/
    )
})

test("a database nobody creates is reported at the deadline, and none is left behind", async () => {
    const { worker } = targets
    await expect(worker.evaluate(extensionDb, { database: "never", read: ["rows"], deadlineMs: 500 })).rejects.toThrow(
        'No answer from database "never" in 500 ms: the extension never created it'
    )
    expect(await worker.evaluate(databaseNames)).not.toContain("never")
})
