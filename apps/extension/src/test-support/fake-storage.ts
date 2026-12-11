import { fakeBrowser } from "wxt/testing"

let wrapped = false

// A real browser hands back a copy from storage.local.get. The fake hands back the object it stores, so a value
// read before a later write would change under its reader and a snapshot comparison could pass for the wrong
// reason. Tests that read a stored value and compare it later call this once.
export function storageReturnsCopies(): void {
    if (wrapped) return
    wrapped = true
    const local = fakeBrowser.storage.local
    const get = local.get.bind(local)
    local.get = (async (keys?: Parameters<typeof get>[0]) => structuredClone(await get(keys))) as typeof local.get
}
