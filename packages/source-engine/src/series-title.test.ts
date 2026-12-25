import { describe, expect, it } from "vitest"
import { hasTitlePadding, isTitlePadding, tidySeriesTitle, titleForms } from "./series-title"

describe("tidySeriesTitle", () => {
    it("drops a leading bracketed type tag and the separator after it", () => {
        expect(tidySeriesTitle("[Manga]: Lantern Keeper")).toBe("Lantern Keeper")
        expect(tidySeriesTitle("[MANHWA] - Lantern Keeper")).toBe("Lantern Keeper")
        expect(tidySeriesTitle("(Manga) Lantern Keeper")).toBe("Lantern Keeper")
        expect(tidySeriesTitle("[Webtoon] | Lantern Keeper")).toBe("Lantern Keeper")
        expect(tidySeriesTitle("[novel] Lantern Keeper")).toBe("Lantern Keeper")
        expect(tidySeriesTitle("( Comic ): Lantern Keeper")).toBe("Lantern Keeper")
        expect(tidySeriesTitle("[Manhua]灯塔守望")).toBe("灯塔守望")
    })

    it("keeps brackets that belong to the name", () => {
        expect(tidySeriesTitle("[Lantern] Keeper")).toBe("[Lantern] Keeper")
        expect(tidySeriesTitle("Lantern Keeper [Remastered]")).toBe("Lantern Keeper [Remastered]")
        expect(tidySeriesTitle("Lantern Keeper (Manga)")).toBe("Lantern Keeper (Manga)")
        expect(tidySeriesTitle("[Manga]")).toBe("[Manga]")
        expect(tidySeriesTitle("[Mangaka] Lantern Keeper")).toBe("[Mangaka] Lantern Keeper")
    })

    it("takes the heading when the title only pads it with type words and reading words", () => {
        const heading = "The Shepherd Wizard"
        expect(tidySeriesTitle("[Manga]: Manga The Shepherd Wizard Read", { heading })).toBe(heading)
        expect(tidySeriesTitle("[Manga] Manga: The Shepherd Wizard Read", { heading })).toBe(heading)
        expect(tidySeriesTitle("Read The Shepherd Wizard Manga Online for Free", { heading })).toBe(heading)
        expect(tidySeriesTitle("Manga The Shepherd Wizard Read", { heading, slug: "48213" })).toBe(heading)
    })

    it("keeps a name that starts with a type word when the heading or slug says so", () => {
        const heading = "Manga Fair Trade"
        expect(tidySeriesTitle("Manga Fair Trade", { heading })).toBe("Manga Fair Trade")
        expect(tidySeriesTitle("[Manga] Manga Fair Trade Read", { heading })).toBe("Manga Fair Trade")
        expect(tidySeriesTitle("Read Manga Fair Trade Online", { heading })).toBe("Manga Fair Trade")
        expect(tidySeriesTitle("Manga Fair Trade Read", { slug: "manga-fair-trade" })).toBe("Manga Fair Trade")
        expect(tidySeriesTitle("Manga Fair Trade", { slug: "manga-fair-trade-3f9c2b71" })).toBe("Manga Fair Trade")
    })

    it("does not take a heading that leaves real words of the title out", () => {
        expect(tidySeriesTitle("Lantern Keeper: Embers", { heading: "Lantern Keeper" })).toBe("Lantern Keeper: Embers")
        expect(tidySeriesTitle("Lantern Keeper", { heading: "Reader Demo" })).toBe("Lantern Keeper")
        expect(tidySeriesTitle("Manga Lantern Keeper", { heading: "Manga" })).toBe("Manga Lantern Keeper")
        expect(tidySeriesTitle("Lantern Keepers Read", { heading: "Lantern Keeper" })).toBe("Lantern Keepers Read")
        expect(tidySeriesTitle("Manga Lantern Keeper", { heading: "Keeper" })).toBe("Manga Lantern Keeper")
    })

    it("does not let a heading or slug of only weak words shorten the name", () => {
        expect(tidySeriesTitle("The Comic", { heading: "The" })).toBe("The Comic")
        expect(tidySeriesTitle("Of the Manga", { heading: "Of the" })).toBe("Of the Manga")
        expect(tidySeriesTitle("The Comic", { slug: "the" })).toBe("The Comic")
        expect(tidySeriesTitle("The Comic Read", { slug: "the-3f9c2b71" })).toBe("The Comic Read")
        expect(tidySeriesTitle("The Comic Read", { slug: "the-comic" })).toBe("The Comic")
    })

    it("drops padding the slug shows is not part of the name", () => {
        expect(tidySeriesTitle("Manga The Shepherd Wizard Read", { slug: "the-shepherd-wizard-3f9c2b71" })).toBe(
            "The Shepherd Wizard"
        )
        expect(tidySeriesTitle("[Manga]: Manga The Shepherd Wizard Read", { slug: "the-shepherd-wizard" })).toBe(
            "The Shepherd Wizard"
        )
        expect(tidySeriesTitle("Lantern Keeper's Oath Manhwa", { slug: "lantern-keepers-oath" })).toBe(
            "Lantern Keeper's Oath"
        )
    })

    it("keeps type words and reading words that nothing shows are padding", () => {
        expect(tidySeriesTitle("Manga The Shepherd Wizard Read")).toBe("Manga The Shepherd Wizard Read")
        expect(tidySeriesTitle("Manga Fair Trade")).toBe("Manga Fair Trade")
        expect(tidySeriesTitle("Read or Dream", { slug: "read-or-dream" })).toBe("Read or Dream")
        expect(tidySeriesTitle("Comic Girls", { slug: "lantern-keeper" })).toBe("Comic Girls")
        expect(tidySeriesTitle("Born Free", { slug: "born-free" })).toBe("Born Free")
    })

    it("keeps names with inner punctuation and CJK names", () => {
        expect(tidySeriesTitle("Re:Monster", { slug: "re-monster" })).toBe("Re:Monster")
        expect(tidySeriesTitle("[Manga] Re:Monster", { heading: "Re:Monster" })).toBe("Re:Monster")
        expect(tidySeriesTitle("Spider-Man: Lantern Keeper", { slug: "spider-man-lantern-keeper" })).toBe(
            "Spider-Man: Lantern Keeper"
        )
        expect(tidySeriesTitle("Manga-ka Life Read", { slug: "manga-ka-life" })).toBe("Manga-ka Life")
        expect(tidySeriesTitle("灯塔守望", { slug: "dengtaishouwang" })).toBe("灯塔守望")
        expect(tidySeriesTitle("[Manhua] 灯塔守望", { heading: "灯塔守望" })).toBe("灯塔守望")
    })

    it("never trusts a long opaque slug or an id-shaped heading", () => {
        const title = "Manga Lantern Keeper Read"
        expect(tidySeriesTitle(title, { slug: "01HZX4N8Q2W6E9R3T7Y5U1I0PA" })).toBe(title)
        expect(tidySeriesTitle(title, { slug: "48213" })).toBe(title)
        expect(tidySeriesTitle(title, { slug: "3f9c2b71e4d0a8b6" })).toBe(title)
        expect(tidySeriesTitle("Manga 3f9c2b71e4d0", { slug: "manga-3f9c2b71e4d0" })).toBe("Manga 3f9c2b71e4d0")
        expect(
            tidySeriesTitle("Manga 01HZX4N8Q2W6E9R3T7Y5U1I0PA Read", { heading: "01HZX4N8Q2W6E9R3T7Y5U1I0PA" })
        ).toBe("Manga 01HZX4N8Q2W6E9R3T7Y5U1I0PA Read")
        expect(tidySeriesTitle("Manga 48213 Read", { slug: "48213" })).toBe("Manga 48213 Read")
    })
})

describe("isTitlePadding", () => {
    it("is true for a text made only of type words and reading words", () => {
        expect(isTitlePadding("[Manga]")).toBe(true)
        expect(isTitlePadding("Manga")).toBe(true)
        expect(isTitlePadding("Read Manhwa Online for Free")).toBe(true)
        expect(isTitlePadding("")).toBe(true)
    })

    it("is false for a text that names something", () => {
        expect(isTitlePadding("Lantern Keeper")).toBe(false)
        expect(isTitlePadding("Manga Fair Trade")).toBe(false)
        expect(isTitlePadding("灯塔守望")).toBe(false)
        expect(isTitlePadding("Re:Monster")).toBe(false)
        expect(isTitlePadding("Free!")).toBe(false)
        expect(isTitlePadding("Readers")).toBe(false)
    })
})

describe("hasTitlePadding", () => {
    it("is true for a name with a tag in front, or a type or reading word at either end", () => {
        expect(hasTitlePadding("[Manga]: Lantern Keeper")).toBe(true)
        expect(hasTitlePadding("Manga Lantern Keeper")).toBe(true)
        expect(hasTitlePadding("Lantern Keeper Light Novel")).toBe(true)
        expect(hasTitlePadding("Read Lantern Keeper for Free")).toBe(true)
    })

    it("is false for a name without them, and for one that is nothing else", () => {
        expect(hasTitlePadding("Lantern Keeper")).toBe(false)
        expect(hasTitlePadding("The Manga Shop")).toBe(false)
        expect(hasTitlePadding("Lantern Keeper (Manga)")).toBe(false)
        expect(hasTitlePadding("Mangaka of the North")).toBe(false)
        expect(hasTitlePadding("Manga")).toBe(false)
        expect(hasTitlePadding("[Manga]")).toBe(false)
    })
})

describe("titleForms", () => {
    it("gives the name whole first, then with ever more of the words around it taken off", () => {
        expect(titleForms("[Manga]: Read Blade Song Online Manga")).toEqual([
            "Read Blade Song Online Manga",
            "Read Blade Song Online",
            "Blade Song Online Manga",
            "Read Blade Song",
            "Blade Song Online",
            "Blade Song"
        ])
        expect(titleForms("Lantern Keeper")).toEqual(["Lantern Keeper"])
        expect(titleForms("[Manga]")).toEqual([])
    })

    it("takes the comma that sets such a word off along with it", () => {
        expect(titleForms("Lantern Keeper, Manga Online").at(-1)).toBe("Lantern Keeper")
        expect(tidySeriesTitle("Read Lantern Keeper, Manga Online", { slug: "lantern-keeper" })).toBe("Lantern Keeper")
        expect(tidySeriesTitle("Eat, Read, Dream Online")).toBe("Eat, Read, Dream Online")
    })
})
