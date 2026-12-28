import { describe, expect, it } from "vitest"
import { nameAsOnceCut, seriesNameFromPage, seriesNameFromTitle, withoutPageWords } from "./series-name"

const HOST = "reader-demo.net"
const SLUG = "lantern-keeper-3f9c2b71"
const at = { slug: SLUG, host: HOST }

describe("withoutPageWords", () => {
    it.each([
        ["Read Lantern Keeper Manga Online for Free", SLUG, "Lantern Keeper"],
        ["Read Lantern Keeper Manga Online for Free", "48213", "Lantern Keeper"],
        ["Lantern Keeper Manhwa Online Free", "48213", "Lantern Keeper"],
        ["Read Lantern Keeper Online", "48213", "Lantern Keeper"],
        ["Read Sword World Online Manga Online Free", "48213", "Sword World Online"],
        ["Read Lantern Keeper Manga Online for Free", "the-lamp-story", "Lantern Keeper"],
        ["Read Lantern Keeper Manga Online for Free | Paper Lamp", "48213", "Lantern Keeper"]
    ])("takes %s at %s for %s", (shown, slug, name) => {
        expect(withoutPageWords(shown, { slug, host: HOST })).toBe(name)
    })

    it.each([
        ["Sword World Online - Second Song", "48213"],
        ["Sword World Online", "sword-world-online"],
        ["Read or Dream", "48213"],
        ["Read Me Later", "48213"],
        ["Free Lantern", "48213"],
        ["Lantern Keeper: The Long Night - Part 2", "lantern-keeper-the-long-night-part-2"],
        ["Manga Fair Trade", "48213"]
    ])("leaves %s at %s", (shown, slug) => {
        expect(withoutPageWords(shown, { slug, host: HOST })).toBe(shown)
    })
})

describe("seriesNameFromTitle", () => {
    it("takes the chapter label off", () => {
        expect(seriesNameFromTitle("Lantern Keeper Chapter 3", at)).toBe("Lantern Keeper")
        expect(seriesNameFromTitle("Lantern Keeper Ch. 3", at)).toBe("Lantern Keeper")
        expect(seriesNameFromTitle("Lantern Keeper, Episode 12", at)).toBe("Lantern Keeper")
        expect(seriesNameFromTitle("Lantern Keeper #12", at)).toBe("Lantern Keeper")
        expect(seriesNameFromTitle("Chapter 3 - Lantern Keeper", at)).toBe("Lantern Keeper")
        expect(seriesNameFromTitle("Read Lantern Keeper Chapter 3 Online", at)).toBe("Lantern Keeper")
    })

    it("takes the site's name off, from og:site_name or the host", () => {
        expect(seriesNameFromTitle("Lantern Keeper Chapter 3 - Reader Demo", at)).toBe("Lantern Keeper")
        expect(seriesNameFromTitle("Lantern Keeper Chapter 3 | reader-demo.net", at)).toBe("Lantern Keeper")
        expect(seriesNameFromTitle("Reader Demo | Lantern Keeper - Chapter 3", at)).toBe("Lantern Keeper")
        expect(
            seriesNameFromTitle(`Paper Lamp Comics ${String.fromCharCode(0x2013)} Lantern Keeper Chapter 3`, {
                ...at,
                siteName: "Paper Lamp Comics"
            })
        ).toBe("Lantern Keeper")
    })

    it("keeps punctuation that is part of the name", () => {
        expect(seriesNameFromTitle("The Lantern Keeper's Oath: Rekindled Chapter 3 - Reader Demo", at)).toBe(
            "The Lantern Keeper's Oath: Rekindled"
        )
        expect(seriesNameFromTitle("Re:Lantern Keeper Chapter 3", at)).toBe("Re:Lantern Keeper")
        expect(seriesNameFromTitle("Lantern-Keeper No. 8 Chapter 3", at)).toBe("Lantern-Keeper No. 8")
    })

    it("refuses a title that does not name this series", () => {
        expect(seriesNameFromTitle("Just a moment...", at)).toBeUndefined()
        expect(seriesNameFromTitle("Reader Demo - Read comics online", at)).toBeUndefined()
        expect(seriesNameFromTitle("Harbor Lights Chapter 3 - Reader Demo", at)).toBeUndefined()
        expect(seriesNameFromTitle("Chapter 3", at)).toBeUndefined()
        expect(seriesNameFromTitle("", at)).toBeUndefined()
        expect(seriesNameFromTitle(undefined, at)).toBeUndefined()
    })

    it("does not take a weak shared word or the hash as proof", () => {
        const slug = "the-lantern-keeper-3f9c2b71"
        expect(seriesNameFromTitle("The Best Comics Chapter 3", { slug, host: HOST })).toBeUndefined()
        expect(seriesNameFromTitle("3f9c2b71 Chapter 3", { slug, host: HOST })).toBeUndefined()
    })

    it("accepts the page's name for a slug that is only an id", () => {
        expect(seriesNameFromTitle("Lantern Keeper Chapter 3 - Reader Demo", { slug: "48213", host: HOST })).toBe(
            "Lantern Keeper"
        )
    })

    describe("a CJK name with a romanized slug", () => {
        const cjk = { slug: "dengtaishouwang-7a1e40c2", host: "comic-lamp.example" }

        it("takes the part in front of a whole CJK chapter label", () => {
            expect(seriesNameFromTitle("灯塔守望 - 第01話 - 漫画灯", cjk)).toBe("灯塔守望")
            expect(seriesNameFromTitle("灯塔守望/第01話", cjk)).toBe("灯塔守望")
            expect(seriesNameFromTitle("灯塔守望 第12话", cjk)).toBe("灯塔守望")
            expect(seriesNameFromTitle("灯塔守望 第2季 第5话", cjk)).toBe("灯塔守望")
            expect(seriesNameFromTitle("ランタン・キーパー！ 第３話", { ...cjk, slug: "rantan-kiipaa" })).toBe(
                "ランタン・キーパー！"
            )
            expect(seriesNameFromTitle("등대지기 - 제12화", { ...cjk, slug: "deunggaejigi" })).toBe("등대지기")
        })

        it("still takes the site's name off", () => {
            expect(seriesNameFromTitle("漫画灯 - 第01話", { ...cjk, siteName: "漫画灯" })).toBeUndefined()
            expect(seriesNameFromTitle("漫画灯 | 灯塔守望 - 第01話", { ...cjk, siteName: "漫画灯" })).toBe("灯塔守望")
        })

        it("refuses a title with no whole chapter label after the name", () => {
            expect(seriesNameFromTitle("Just a moment...", cjk)).toBeUndefined()
            expect(seriesNameFromTitle("漫画灯", cjk)).toBeUndefined()
            expect(seriesNameFromTitle("漫画灯 - 在线漫画", cjk)).toBeUndefined()
            expect(seriesNameFromTitle("灯塔守望 第2季", cjk)).toBeUndefined()
            expect(seriesNameFromTitle("灯塔守望 第3卷", cjk)).toBeUndefined()
            expect(seriesNameFromTitle("第01話 - 灯塔守望", cjk)).toBeUndefined()
            expect(seriesNameFromTitle("灯塔守望 - 漫画灯 - 第01話", { ...cjk, siteName: "漫画灯" })).toBeUndefined()
        })

        it("refuses a non-CJK part in front of the label", () => {
            expect(seriesNameFromTitle("Just a moment... - 第01話", cjk)).toBeUndefined()
            expect(seriesNameFromTitle("Harbor Lights - 第01話", cjk)).toBeUndefined()
            expect(seriesNameFromTitle("Harbor 灯塔 第01話", cjk)).toBeUndefined()
        })

        it("keeps the shared-word rule for a slug that is not romanized", () => {
            const slug = encodeURIComponent("港口之光")
            expect(seriesNameFromTitle("灯塔守望 - 第01話", { slug, host: cjk.host })).toBeUndefined()
            expect(seriesNameFromTitle("港口之光 - 第01話", { slug, host: cjk.host })).toBe("港口之光")
        })

        it("does not take a CJK name for an English slug", () => {
            const english = { slug: "lantern-keeper-7a1e40c2", host: "comic-lamp.example" }
            expect(seriesNameFromTitle("등대지기 - 제12화", english)).toBeUndefined()
            expect(seriesNameFromTitle("灯塔守望 - 第01話", english)).toBeUndefined()
            expect(seriesNameFromTitle("등대지기 - 제12화 | Lantern Keeper Chapter 12", english)).toBe("Lantern Keeper")
            expect(
                seriesNameFromPage({ ogTitle: "등대지기 - 제12화", docTitle: "Lantern Keeper Chapter 12" }, english)
            ).toBe("Lantern Keeper")
        })

        it("matches the romanization to the name's script", () => {
            const korean = { slug: "deunggaejigi", host: "comic-lamp.example" }
            expect(seriesNameFromTitle("등대지기 - 제12화", korean)).toBe("등대지기")
            expect(seriesNameFromTitle("灯塔守望 - 第01話", korean)).toBeUndefined()
            const japanese = { slug: "rantan-kiipaa", host: "comic-lamp.example" }
            expect(seriesNameFromTitle("ランタン・キーパー 第３話", japanese)).toBe("ランタン・キーパー")
        })

        it("refuses generic words as a name and takes them off its end", () => {
            expect(seriesNameFromTitle("漫画 - 第01話", cjk)).toBeUndefined()
            expect(seriesNameFromTitle("在线阅读 第01话", cjk)).toBeUndefined()
            expect(seriesNameFromTitle("免费漫画在线阅读 - 第01話", cjk)).toBeUndefined()
            expect(seriesNameFromTitle("灯塔守望漫画 第01话", cjk)).toBe("灯塔守望")
            expect(seriesNameFromTitle("灯塔守望 - 在线阅读 - 第01話", cjk)).toBeUndefined()
        })

        it("prefers a part sharing a word with the slug over the CJK name", () => {
            const both = { slug: "dengtai-shouwang", host: "comic-lamp.example" }
            expect(seriesNameFromTitle("灯塔守望 - 第01話 | Dengtai Shouwang", both)).toBe("Dengtai Shouwang")
            expect(
                seriesNameFromPage({ ogTitle: "灯塔守望 - 第01話", docTitle: "Dengtai Shouwang Chapter 1" }, both)
            ).toBe("Dengtai Shouwang")
        })

        it("reads the heading when the titles are the site's", () => {
            expect(
                seriesNameFromPage(
                    { ogTitle: "漫画灯", docTitle: "Just a moment...", heading: "灯塔守望/第01話", siteName: "漫画灯" },
                    cjk
                )
            ).toBe("灯塔守望")
        })
    })

    it("strips invisible and direction characters and caps the length", () => {
        const hidden = `Lantern${String.fromCharCode(0x200b)} Keeper${String.fromCharCode(0x202e)} Chapter 3`
        expect(seriesNameFromTitle(hidden, at)).toBe("Lantern Keeper")
        const long = `Lantern Keeper ${"and more ".repeat(40)}Chapter 3`
        expect(seriesNameFromTitle(long, at)!.length).toBeLessThanOrEqual(120)
    })
})

describe("seriesNameFromPage", () => {
    it("prefers og:title, then the document title, then the heading", () => {
        expect(
            seriesNameFromPage(
                {
                    ogTitle: "Lantern Keeper: Embers Chapter 3",
                    docTitle: "Lantern Keeper Chapter 3 - Reader Demo",
                    heading: "Lantern Keeper"
                },
                at
            )
        ).toBe("Lantern Keeper: Embers")
        expect(
            seriesNameFromPage(
                { ogTitle: "Reader Demo", docTitle: "Lantern Keeper Chapter 3 - Reader Demo", heading: "x" },
                at
            )
        ).toBe("Lantern Keeper")
        expect(seriesNameFromPage({ docTitle: "Just a moment...", heading: "Lantern Keeper Chapter 3" }, at)).toBe(
            "Lantern Keeper"
        )
    })

    it("uses og:site_name to drop the site's own part", () => {
        expect(
            seriesNameFromPage({ ogTitle: "Night Lamp Scans | Lantern Keeper", siteName: "Night Lamp Scans" }, at)
        ).toBe("Lantern Keeper")
    })

    it("gives nothing when no text names the series", () => {
        expect(seriesNameFromPage({ ogTitle: "Reader Demo", docTitle: "Just a moment..." }, at)).toBeUndefined()
        expect(seriesNameFromPage({}, at)).toBeUndefined()
    })

    describe("an 'Online' or 'For Free' at the end of a new title's name", () => {
        const named = (slug: string, ogTitle: string, heading = "") =>
            seriesNameFromPage({ ogTitle, heading }, { slug, host: "reader.example" })

        it.each([
            ["blade-song-online-4821", "Blade Song Online"],
            ["4821-blade-song-online", "Blade Song Online"],
            ["blade-song-online-3f9c2b71", "Blade Song Online"],
            ["harbor-of-glass-online-novel", "Harbor of Glass Online"],
            ["harbor-of-glass-online-manga-4821", "Harbor of Glass Online"],
            ["dream-for-free-4821", "Dream For Free"],
            ["dream-for-free-manga", "Dream For Free"]
        ])("stays at %s, which has it", (slug, name) => {
            expect(named(slug, `${name} Chapter 2`)).toBe(name)
            expect(named(slug, `${name} Chapter 2`, `${name} Chapter 2`)).toBe(name)
            expect(named(slug, `Read ${name} Manga Online for Free`, name)).toBe(name)
        })

        it.each([
            ["lantern-keeper-4821", "Lantern Keeper Online"],
            ["lantern-keeper-novel", "Lantern Keeper Online"],
            ["read-lantern-keeper-online-4821", "Read Lantern Keeper Online"],
            ["read-lantern-keeper-online-novel", "Read Lantern Keeper Online"],
            ["lantern-keeper-online-free-4821", "Lantern Keeper Online Free"]
        ])("goes at %s from '%s', where it is the site's", (slug, title) => {
            expect(named(slug, `${title} Chapter 2`)).toBe("Lantern Keeper")
        })

        it("goes when the heading leaves it out, whatever the address has", () => {
            expect(named("lantern-keeper-online-4821", "Lantern Keeper Online", "Lantern Keeper")).toBe(
                "Lantern Keeper"
            )
        })
    })

    describe("a share title padded with a type tag and reading words", () => {
        const padded = {
            ogTitle: "[Manga]: Manga The Shepherd Wizard Read",
            docTitle: "Read The Shepherd Wizard Manga Online for Free",
            heading: "The Shepherd Wizard",
            siteName: "Paper Lamp Comics"
        }
        const reader = { slug: "the-shepherd-wizard", host: "reader.example" }

        it("takes the heading the padded titles wrap", () => {
            expect(seriesNameFromPage(padded, reader)).toBe("The Shepherd Wizard")
            expect(seriesNameFromPage({ ...padded, ogTitle: "[Manga] Manga: The Shepherd Wizard Read" }, reader)).toBe(
                "The Shepherd Wizard"
            )
            expect(seriesNameFromPage({ ...padded, ogTitle: undefined }, reader)).toBe("The Shepherd Wizard")
        })

        it("takes the heading for a slug that is only an id or carries a long hash", () => {
            expect(seriesNameFromPage(padded, { ...reader, slug: "48213" })).toBe("The Shepherd Wizard")
            expect(seriesNameFromPage(padded, { ...reader, slug: "the-shepherd-wizard-3f9c2b71e4d0a8b6" })).toBe(
                "The Shepherd Wizard"
            )
        })

        it("does not let a long opaque slug confirm or name anything", () => {
            expect(seriesNameFromPage(padded, { ...reader, slug: "01HZX4N8Q2W6E9R3T7Y5U1I0PA" })).toBeUndefined()
            expect(
                seriesNameFromTitle("Manga 3f9c2b71e4d0 Read", { slug: "manga-3f9c2b71e4d0", host: "reader.example" })
            ).toBe("Manga 3f9c2b71e4d0 Read")
        })

        it("reads the series name out of a chapter page heading", () => {
            expect(seriesNameFromPage({ ...padded, heading: "The Shepherd Wizard Chapter 3" }, reader)).toBe(
                "The Shepherd Wizard"
            )
        })

        it("drops the padding the slug shows is not part of the name when there is no heading", () => {
            expect(seriesNameFromPage({ ...padded, heading: undefined }, reader)).toBe("The Shepherd Wizard")
            expect(seriesNameFromTitle(padded.ogTitle, reader)).toBe("The Shepherd Wizard")
        })

        it("keeps the padding when neither the heading nor the slug shows it is padding", () => {
            expect(seriesNameFromPage({ ...padded, heading: undefined }, { ...reader, slug: "48213" })).toBe(
                "Manga The Shepherd Wizard Read"
            )
        })

        it("does not take a tag alone as the name", () => {
            expect(
                seriesNameFromPage(
                    {
                        ogTitle: "[Manga] | Paper Lamp Comics",
                        docTitle: "The Shepherd Wizard Chapter 3",
                        siteName: "Paper Lamp Comics"
                    },
                    { ...reader, slug: "48213" }
                )
            ).toBe("The Shepherd Wizard")
        })

        it("keeps a name that starts with a type word when the heading says so", () => {
            const fair = { slug: "manga-fair-trade", host: "reader.example" }
            expect(
                seriesNameFromPage(
                    { ogTitle: "Manga Fair Trade Chapter 3 - Paper Lamp Comics", heading: "Manga Fair Trade" },
                    fair
                )
            ).toBe("Manga Fair Trade")
            expect(
                seriesNameFromPage({ ogTitle: "[Manga] Manga Fair Trade Read", heading: "Manga Fair Trade" }, fair)
            ).toBe("Manga Fair Trade")
            expect(
                seriesNameFromPage(
                    { ogTitle: "[Manga] Manga Fair Trade Read", heading: "Manga Fair Trade" },
                    { ...fair, slug: "48213" }
                )
            ).toBe("Manga Fair Trade")
            expect(seriesNameFromTitle("Manga Fair Trade Chapter 3", fair)).toBe("Manga Fair Trade")
        })

        it("drops a leading type tag from any title", () => {
            expect(seriesNameFromTitle("[Manhwa] Lantern Keeper Chapter 3 - Reader Demo", at)).toBe("Lantern Keeper")
            expect(seriesNameFromTitle("(Webtoon) Re:Lantern Keeper Chapter 3", at)).toBe("Re:Lantern Keeper")
        })
    })

    describe("a series name that starts with Read or ends with Online", () => {
        it.each([
            ["Read or Dream", "read-or-dream"],
            ["Lantern Online", "lantern-online"],
            ["Hearth for Free", "hearth-for-free"]
        ])("keeps %s whole when the heading and the slug both spell it", (name, slug) => {
            const signals = { ogTitle: `${name} Chapter 3 - Demo`, heading: name }
            expect(seriesNameFromPage(signals, { slug, host: "demo.example" })).toBe(name)
        })

        it("keeps the whole name when the slug spells it, with or without a heading", () => {
            const host = "demo.example"
            expect(seriesNameFromTitle("Read or Dream Chapter 3 - Demo", { slug: "read-or-dream", host })).toBe(
                "Read or Dream"
            )
            expect(seriesNameFromTitle("Lantern Online Chapter 3", { slug: "lantern-online-3f9c2b71", host })).toBe(
                "Lantern Online"
            )
            expect(
                seriesNameFromPage(
                    { ogTitle: "Read or Dream Chapter 3", heading: "Read or Dream" },
                    { slug: "read-or-dream-3f9c2b71", host }
                )
            ).toBe("Read or Dream")
            expect(seriesNameFromPage({ heading: "Lantern Online Chapter 3" }, { slug: "lantern-online", host })).toBe(
                "Lantern Online"
            )
            expect(seriesNameFromTitle("Read Lantern Online Chapter 3", { slug: "lantern-online", host })).toBe(
                "Lantern Online"
            )
            expect(seriesNameFromPage({ heading: "Read Lantern Online" }, { slug: "lantern-online", host })).toBe(
                "Lantern Online"
            )
        })

        const at = (slug: string) => ({ slug, host: "demo.example" })

        it.each([
            ["12345", "Sword World Online"],
            ["4821-sword-world-online", "Sword World Online"],
            ["12345", "Read or Dream"],
            ["4821-read-or-dream", "Read or Dream"],
            ["12345", "Read and Weep"],
            ["4821-read-me-a-story", "Read Me a Story"]
        ])("keeps the name the heading shows when the address %s does not spell it: %s", (slug, name) => {
            const share = `${name} Chapter 5 - Demo`
            expect(seriesNameFromPage({ ogTitle: share, heading: name }, at(slug))).toBe(name)
            expect(seriesNameFromPage({ docTitle: share, heading: name }, at(slug))).toBe(name)
            expect(seriesNameFromPage({ heading: name }, at(slug))).toBe(name)
        })

        it("keeps it from a heading that names the chapter too, and from the name inside a padded title", () => {
            const heading = "Sword World Online Chapter 5"
            expect(seriesNameFromPage({ ogTitle: heading, heading }, at("12345"))).toBe("Sword World Online")
            expect(seriesNameFromPage({ ogTitle: "Read or Dream Chapter 5" }, at("12345"))).toBe("Read or Dream")
            expect(
                seriesNameFromPage(
                    { ogTitle: "Read Sword World Online Chapter 5 for Free", heading: "Sword World Online" },
                    at("12345")
                )
            ).toBe("Sword World Online")
        })

        it("keeps it without a heading when the address spells it behind a number", () => {
            expect(seriesNameFromTitle("Sword World Online Chapter 5", at("4821-sword-world-online"))).toBe(
                "Sword World Online"
            )
        })

        it.each([
            ["12345", "Read Lantern Keeper"],
            ["12345", "Read Lantern Keeper Online"],
            ["12345", "Read Lantern Keeper Chapter 5"],
            ["12345", "Read Lantern Keeper Chapter 5 Online"],
            ["12345", "Lantern Keeper Online Free"],
            ["12345", "Lantern Keeper for Free"],
            ["lantern-keeper", "Lantern Keeper Online"],
            ["lantern-keeper", "Read Lantern Keeper"],
            ["4821-lantern-keeper", "Lantern Keeper Online"],
            ["4821-lantern-keeper", "Read Lantern Keeper"],
            ["the-lantern-keeper", "Lantern Keeper Online"]
        ])("still takes a site's wording off for the address %s and heading %s", (slug, heading) => {
            expect(seriesNameFromPage({ ogTitle: heading, heading }, at(slug))).toBe("Lantern Keeper")
        })

        it.each(["lantern-keeper", "4821-lantern-keeper", "lantern-keeper-3f9c2b71"])(
            "an address that spells the name decides before the heading: %s",
            slug => {
                for (const word of ["English", "Raw", "HD"]) {
                    const heading = `Lantern Keeper ${word} Online`
                    expect(seriesNameFromPage({ ogTitle: heading, heading }, at(slug))).toBe(`Lantern Keeper ${word}`)
                }
            }
        )

        it("still takes the word Online off behind the kind of work", () => {
            const heading = "Lantern Keeper Manga Online"
            expect(seriesNameFromPage({ heading }, at("12345"))).toBe("Lantern Keeper Manga")
        })

        it("takes the name the address spells out of a padded title", () => {
            const signals = {
                ogTitle: "Read or Dream Manga Online",
                heading: "Read Read or Dream Manga Online for Free"
            }
            expect(seriesNameFromPage(signals, at("read-or-dream"))).toBe("Read or Dream")
        })

        it("does not take a site called by a reading word for a series", () => {
            const signals = { ogTitle: "Paper Lamp Online", heading: "Paper Lamp Online" }
            expect(seriesNameFromPage(signals, { slug: "12345", host: "paperlamp.example" })).toBeUndefined()
        })

        it.each([
            ["Sword World Online", "12345", "Sword World"],
            ["Sword World Online", "4821-sword-world-online", "Sword World"],
            ["Read or Dream", "12345", "or Dream"],
            ["Sword World Online", "sword-world-online", undefined],
            ["Read or Dream", "read-or-dream", undefined],
            ["Sword World", "12345", undefined]
        ])("knows the name an older release gave %s at %s", (name, slug, cut) => {
            expect(nameAsOnceCut(name, slug)).toBe(cut)
        })

        it("takes reading words off when neither the heading nor the slug spells them", () => {
            const demo = { slug: "demo-title", host: "demo.example" }
            expect(seriesNameFromTitle("Read Demo Title Online Free", demo)).toBe("Demo Title")
            expect(seriesNameFromTitle("Read Demo Title Online for Free - Chapter 3", demo)).toBe("Demo Title")
            expect(seriesNameFromTitle("Demo Title Chapter 3 Read Online", demo)).toBe("Demo Title")
            expect(
                seriesNameFromPage({ ogTitle: "Read Demo Title Online Free", heading: "Read Demo Title Online" }, demo)
            ).toBe("Demo Title")
            expect(seriesNameFromTitle("Read Demo Title Online", { ...demo, slug: "48213" })).toBe("Demo Title")
            expect(seriesNameFromPage({ heading: "Read Demo Title Online" }, { ...demo, slug: "48213" })).toBe(
                "Demo Title"
            )
        })
    })

    it("does not let a heading of only a weak word shorten the name", () => {
        expect(
            seriesNameFromPage({ ogTitle: "The Comic Chapter 3", heading: "The" }, { slug: "48213", host: HOST })
        ).toBe("The Comic")
    })

    describe("a part, issue or number label that belongs to the series name", () => {
        it.each([
            ["Lantern Keeper Part 2", "lantern-keeper-part-2"],
            ["Lantern Keeper Issue 7", "lantern-keeper-issue-7"],
            ["Lantern Keeper #1", "lantern-keeper-1"]
        ])("keeps %s when the heading and the slug carry it", (name, slug) => {
            const signals = { ogTitle: `${name} Chapter 3 - Demo`, heading: name }
            expect(seriesNameFromPage(signals, { slug, host: "demo.example" })).toBe(name)
        })

        it("still cuts the label when nothing shows it is part of the name", () => {
            expect(seriesNameFromTitle("Lantern Keeper Part 2", at)).toBe("Lantern Keeper")
            expect(seriesNameFromTitle("Lantern Keeper Issue 7 - Reader Demo", at)).toBe("Lantern Keeper")
            expect(
                seriesNameFromPage(
                    { ogTitle: "Lantern Keeper #12 - Reader Demo", heading: "Lantern Keeper" },
                    { slug: "48213", host: HOST }
                )
            ).toBe("Lantern Keeper")
            expect(seriesNameFromTitle("Lantern Keeper Part 2 Chapter 3", at)).toBe("Lantern Keeper")
            expect(
                seriesNameFromPage(
                    { ogTitle: "Lantern Keeper Part 2 Chapter 3", heading: "Lantern Keeper Part 2" },
                    { slug: "48213", host: HOST }
                )
            ).toBe("Lantern Keeper")
            expect(
                seriesNameFromTitle("Lantern Keeper #3 - Reader Demo", {
                    slug: "lantern-keeper-01HZX4N8Q2W6E9R3T7Y5U1I0PA",
                    host: HOST
                })
            ).toBe("Lantern Keeper")
        })
    })
})
