import { beforeEach, expect, it, vi } from "vitest"
import { createGenreLookup } from "./genre-lookup"

const opened = { id: "anilist:manga:5", sourceId: "anilist.co" }
const onSource = { ...opened, sourceId: "other", sourceMangaId: "o-1" }
let ask: ReturnType<typeof vi.fn<(mangaId: string) => Promise<string[]>>>
let shown: { genres: string[]; loading: boolean }
const show = (genres: string[], loading: boolean) => void (shown = { genres, loading })

beforeEach(() => {
    ask = vi.fn<(mangaId: string) => Promise<string[]>>(async () => [])
    shown = { genres: [], loading: false }
})

it("asks once per title, and again when the open title gets a source", async () => {
    const lookUp = createGenreLookup(ask)
    await lookUp(opened, show)
    await lookUp({ ...opened }, show)
    expect(ask).toHaveBeenCalledTimes(1)
    ask.mockResolvedValue(["Drama"])
    await lookUp(onSource, show)
    expect(ask).toHaveBeenCalledTimes(2)
    expect(shown).toEqual({ genres: ["Drama"], loading: false })
})

it("never lets a slow answer for the source it left land over the new one's", async () => {
    let answerOld!: (genres: string[]) => void
    ask.mockReturnValueOnce(new Promise(resolve => (answerOld = resolve))).mockResolvedValue(["Drama"])
    const lookUp = createGenreLookup(ask)
    const old = lookUp(opened, show)
    expect(shown).toEqual({ genres: [], loading: true })
    await lookUp(onSource, show)
    answerOld(["Stale"])
    await old
    expect(shown).toEqual({ genres: ["Drama"], loading: false })
})

it("shows none when the lookup fails", async () => {
    ask.mockRejectedValue(new Error("offline"))
    await createGenreLookup(ask)(opened, show)
    expect(shown).toEqual({ genres: [], loading: false })
})
