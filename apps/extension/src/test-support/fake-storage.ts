import { fakeBrowser } from "wxt/testing"

let wrapped = false

// A real browser hands back a copy from storage.local.get. The fake hands back the object it stores, so a value
// read before a later write would change under its reader and a snapshot comparison could pass for the wrong
// reason. Tests that read a stored value and compare it later call this once. storage.session also stores a copy, so
// a value changed in memory and never written again is not found there.
export function storageReturnsCopies(): void {
    if (wrapped) return
    wrapped = true
    const local = fakeBrowser.storage.local
    const get = local.get.bind(local)
    local.get = (async (keys?: Parameters<typeof get>[0]) => structuredClone(await get(keys))) as typeof local.get
    const session = fakeBrowser.storage.session
    const getSession = session.get.bind(session)
    const setSession = session.set.bind(session)
    session.get = (async (keys?: Parameters<typeof getSession>[0]) =>
        structuredClone(await getSession(keys))) as typeof session.get
    session.set = async items => setSession(structuredClone(items))
}
