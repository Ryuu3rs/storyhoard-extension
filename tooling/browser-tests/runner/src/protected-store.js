import { extensionDb } from "./extension-db.js"

// The extension keeps its tokens and user-only stores in its own IndexedDB database, not storage.local
// (src/core/protected-store.ts). Tests seed and read them here, in the extension's worker or page.
const database = "storyhoard-protected"

export const protectedRows = entries => ({
    database,
    put: { kv: Object.entries(entries).map(([key, value]) => ({ key, value })) }
})

export const putProtected = (target, entries) => target.evaluate(extensionDb, protectedRows(entries))

export async function getProtected(target, key) {
    const { kv } = await target.evaluate(extensionDb, { database, read: ["kv"] })
    return kv.find(row => row.key === key)?.value
}
