import { expect, it } from "vitest"
import type { AniListConfig } from "./anilist"
import { aniListStatusOf } from "./round"

const round = { startedAt: 1000, done: 3, total: 9, missed: 0, tries: 0, switches: [], added: [] }
const config: AniListConfig = { token: "secret", autoSync: false, syncMembership: false }

it.each(["autoSync", "syncMembership", "statusPush", "statusPull"] as const)("the page is told that %s is on", name => {
    const off = { autoSync: false, syncMembership: false, statusPush: false, statusPull: false }
    expect(aniListStatusOf(config)).toEqual({ hasToken: true, ...off })
    expect(aniListStatusOf({ ...config, [name]: true })).toEqual({ hasToken: true, ...off, [name]: true })
})

it("the page is told when the last title of a sync was done, and before the first when it began", () => {
    expect(aniListStatusOf({ ...config, round }).round).toEqual({ done: 3, total: 9, at: 1000 })
    expect(aniListStatusOf({ ...config, round: { ...round, at: 5000 } }).round).toEqual({ done: 3, total: 9, at: 5000 })
})
