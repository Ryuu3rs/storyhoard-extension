import { describe, it } from "vitest"
import { readsCountOnce } from "../../test-support/files-on-two-devices"

// Orders 1 to 64 are in files-two-devices.test.ts.
describe("files, moves and adds on two devices of one account", { timeout: 30_000 }, () => {
    it.each(Array.from({ length: 96 }, (_, i) => i + 65))(
        "what was read counts once and keeps its number, however often they move it and take copies (%i)",
        readsCountOnce
    )
})
