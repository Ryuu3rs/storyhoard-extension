import { vi } from "vitest"
import { resetsFolderSites } from "../test-support/folder-background"
import { testsTwoOldTitles } from "../test-support/old-folder-titles"

// As in a store build, which has no seeds of its own.
vi.mock("../features/sources/seed-profiles", async original => ({
    ...(await original<typeof import("../features/sources/seed-profiles")>()),
    seedIsBundled: () => false
}))

resetsFolderSites()
testsTwoOldTitles(["volume-in-word", "issue"])
