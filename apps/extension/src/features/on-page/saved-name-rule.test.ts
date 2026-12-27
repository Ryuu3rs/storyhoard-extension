import { describe, expect, it } from "vitest"
import { nameInSiteWords, type PageNameSignals } from "./series-name"

// Which saved names have a site's words around them. Every kind of name is tried at every kind of address and on every
// kind of page: a real name stays as it is on all of them, and a name with a site's words ends as the real one or stays.

const HOST = "reader-demo.net"
const cleaned = (saved: string, slug: string, page?: PageNameSignals) =>
    nameInSiteWords(saved, { slug, host: HOST }, page)

const pageOf = (shareTitle: string, heading: string): PageNameSignals => ({
    ogTitle: `${shareTitle} Chapter 5 - Reader Demo`,
    docTitle: `${shareTitle} Chapter 5 - Reader Demo`,
    heading,
    siteName: "Reader Demo"
})
const CHALLENGE: PageNameSignals = { ogTitle: "", docTitle: "Just a moment...", heading: "Just a moment..." }

const slugOf = (name: string) =>
    name
        .normalize("NFKD")
        .replace(/\p{M}/gu, "")
        .toLowerCase()
        .replace(/'/g, "")
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "")
const ADDRESSES: Record<string, (slug: string) => string> = {
    whole: slug => slug,
    "with a hash": slug => `${slug}-3f9c2b71`,
    encoded: slug => slug.replace(/-/g, "%2D"),
    "a number": () => "48213",
    "an id": () => "01HZX4N8Q2W6E9R3T7Y5U1I0PA",
    "another id": () => "3f9c2b71-e4d0-48b6-9a11-0c5d7e8f9a1b",
    "a number in front": slug => `4821-${slug}`,
    "a number behind": slug => `${slug}-4821`,
    "with site words": slug => `read-${slug}-online-4821`,
    "a code in front": slug => `7kqz-${slug}`,
    "a second copy": slug => `${slug}-2`,
    "without its last word": slug => slug.split("-").slice(0, -1).join("-"),
    "without its first word": slug => slug.split("-").slice(1).join("-"),
    "in a folder": slug => `drama/${slug}`,
    "in a folder of its kind": slug => `manga/${slug}`
}

const REAL_NAMES = [
    "Blade Song Online",
    "Manga Fair Trade",
    "Read or Dream",
    "Comic Girls Club",
    "Set Her Free",
    "Extra of a Romance Novel",
    "The Webtoon Artist",
    "My Lantern Novel",
    "Novel Keeper",
    "Light Novel Club",
    "Born Free",
    "Only Dreams Online",
    "Free Lantern Comic",
    "Read Me Twice",
    "Comic of the Keeper",
    "Keeper's Manga",
    "Web Novel Heroine",
    "Blade Song Light Novel",
    "Read Me Online",
    "Manga Girls Online",
    "Only Dreams Online Free",
    "[Oshi] Lantern",
    "100 Lanterns Online",
    "Pok\u00e9 Lantern Online"
]
const PAGES_OF_A_REAL_NAME: Record<string, (name: string) => PageNameSignals | undefined> = {
    "no page": () => undefined,
    "heading whole": name => pageOf(name, name),
    "heading with the chapter": name => pageOf(name, `${name} Chapter 5`),
    "heading only the chapter": name => pageOf(name, "Chapter 5"),
    "heading the site": name => pageOf(name, "Reader Demo"),
    "no heading": name => pageOf(name, ""),
    "a challenge": () => CHALLENGE
}

const NAMES = [
    "Lantern Keeper",
    "Keeper's Oath",
    "The Lantern (Remake)",
    "Re:Lantern",
    "Lantern Keeper!",
    "Lantern 2",
    "Keeper of ABC",
    "Pok\u00e9 Lantern"
]
const WITH_SITE_WORDS: ((name: string) => string)[] = [
    name => `[Manga]: Manga ${name} Read`,
    name => `[Manga] ${name}`,
    name => `(Manhwa) ${name}`,
    name => `[Webtoon] | ${name} Webtoon`,
    name => `Manga ${name} Read`,
    name => `Read ${name} Online`,
    name => `Read ${name} Manga Online for Free`,
    name => `${name} Manga Online`,
    name => `${name} Manga Online for Free`,
    name => `${name}, Manga Online`,
    name => `Read Manga ${name}`,
    name => `${name} Online Manga`,
    name => `${name} Manga`
]
const untagged = (saved: string) => saved.replace(/^[[(]\w+[\])]:?\s*\|?\s*/, "")
const PAGES_OF_A_SITE_TITLE: Record<string, (saved: string, name: string) => PageNameSignals | undefined> = {
    "no page": () => undefined,
    "heading the name": (saved, name) => pageOf(untagged(saved), name),
    "heading the name in capitals": (saved, name) => pageOf(untagged(saved), name.toUpperCase()),
    "heading with the chapter": (saved, name) => pageOf(untagged(saved), `${name} Chapter 5`),
    "heading as the share title": saved => pageOf(untagged(saved), untagged(saved)),
    "heading only the chapter": saved => pageOf(untagged(saved), "Chapter 5"),
    "no heading": saved => pageOf(untagged(saved), ""),
    "a challenge": () => CHALLENGE
}

describe("a saved name with a site's words around it", () => {
    it("a real name with such a word in it stays, at every address and on every page", () => {
        const cut: string[] = []
        for (const name of REAL_NAMES)
            for (const [address, slug] of Object.entries(ADDRESSES))
                for (const [shown, page] of Object.entries(PAGES_OF_A_REAL_NAME)) {
                    const got = cleaned(name, slug(slugOf(name)), page(name))
                    if (got !== undefined) cut.push(`${name}, address ${address}, ${shown}: ${got}`)
                }
        expect(cut).toEqual([])
    })

    it("a type tag in front of a real name goes and the name stays whole", () => {
        const wrong: string[] = []
        for (const name of REAL_NAMES.filter(name => !name.startsWith("[")))
            for (const [address, slug] of Object.entries(ADDRESSES)) {
                if (address.startsWith("without")) continue
                const got = cleaned(`[Manga] ${name}`, slug(slugOf(name)), pageOf(name, `${name} Chapter 5`))
                if (got !== name) wrong.push(`${name}, address ${address}: ${got}`)
            }
        expect(wrong).toEqual([])
    })

    // Where the heading writes the site's words too, nothing tells them from the name and only a tag goes.
    it("ends as the name its page shows or stays, and is not touched a second time", () => {
        const wrong: string[] = []
        for (const name of NAMES)
            for (const around of WITH_SITE_WORDS)
                for (const [address, slug] of Object.entries(ADDRESSES))
                    for (const [shown, page] of Object.entries(PAGES_OF_A_SITE_TITLE)) {
                        const saved = around(name)
                        const own = slug(slugOf(name))
                        const got = cleaned(saved, own, page(saved, name))
                        if (got === undefined) continue
                        const again = cleaned(got, own, page(saved, name))
                        const isShown =
                            got === name || (shown === "heading as the share title" && got === untagged(saved))
                        if (!isShown || again !== undefined)
                            wrong.push(`${saved}, address ${address}, ${shown}: ${got}, then ${again}`)
                    }
        expect(wrong).toEqual([])
    })

    it("keeps every such word that is the name's own where the main heading or the address writes it", () => {
        const cut: string[] = []
        for (const name of REAL_NAMES.filter(name => !name.startsWith("[")))
            for (const around of WITH_SITE_WORDS)
                for (const [address, slug] of Object.entries(ADDRESSES)) {
                    if (address.startsWith("without")) continue
                    const saved = around(name)
                    for (const heading of [name, `${name} Chapter 5`]) {
                        const got = cleaned(saved, slug(slugOf(name)), pageOf(untagged(saved), heading))
                        const isWhole = got === undefined || got.includes(name)
                        if (!isWhole) cut.push(`${saved}, address ${address}, heading ${heading}: ${got}`)
                    }
                }
        expect(cut).toEqual([])
    })

    // A word the address writes as well is never taken off.
    it("ends as the real name wherever the address spells it or the page's heading does", () => {
        const left: string[] = []
        for (const name of NAMES.filter(name => name !== "Lantern 2"))
            for (const around of WITH_SITE_WORDS)
                for (const [address, slug] of Object.entries(ADDRESSES)) {
                    if (address.startsWith("without")) continue
                    const saved = around(name)
                    if (slug(slugOf(name)).includes(slugOf(untagged(saved)))) continue
                    const page = pageOf(untagged(saved), `${name} Chapter 5`)
                    const got = cleaned(saved, slug(slugOf(name)), page)
                    if (got !== name) left.push(`${saved}, address ${address}: ${got}`)
                }
        expect(left).toEqual([])
    })

    it.each([
        ["[Manga]: Manga Lantern Keeper Read", "lantern-keeper", "Lantern Keeper"],
        ["[Manga]: Manga Lantern Keeper Read", "lantern-keeper-3f9c2b71", "Lantern Keeper"],
        ["[Manga]: Manga Lantern Keeper Read", "4821-lantern-keeper", "Lantern Keeper"],
        ["[Manga]: Manga Lantern Keeper Read", "7kqz-lantern-keeper", "Lantern Keeper"],
        ["[Manga]: Manga Lantern Keeper Read", "drama/lantern-keeper", "Lantern Keeper"],
        ["[Manga]: Manga Lantern Keeper Read", "lantern-keeper-4821", "Lantern Keeper"],
        ["[Manga]: Manga Lantern Keeper Read", "manga/lantern-keeper", "Lantern Keeper"],
        ["[Manga]: Manga Lantern Keeper Read", "48213", undefined],
        ["[Manga]: Manga 100 Lanterns 2 Read", "100-lanterns-2", "100 Lanterns 2"],
        ["[Manga]: Manga Blade Song Online Read", "blade-song-online-4821", "Blade Song Online"],
        ["[Manga] 100 Lanterns", "100-lanterns", "100 Lanterns"],
        ["[Manga]: Manga 100 Lanterns Read", "100-lanterns", "100 Lanterns"],
        ["[Manga] Lantern Keeper", "manga-lantern-keeper", "Lantern Keeper"],
        ["[Manga] Lantern Keeper", "48213", "Lantern Keeper"],
        ["[Manga] Manga Fair Trade", "manga-fair-trade", "Manga Fair Trade"],
        ["[Manga] Manga Fair Trade", "48213", undefined],
        ["[Manhua] \u706f\u5854\u5b88\u671b", "%E7%81%AF%E5%A1%94%E5%AE%88%E6%9C%9B", "\u706f\u5854\u5b88\u671b"],
        ["[Manga]: Manga Lantern Keeper (Remake) Read", "lantern-keeper-remake", "Lantern Keeper (Remake)"],
        ["Manga Lantern Keeper Read", "lantern-keeper", "Lantern Keeper"],
        ["Read Lantern Keeper Manga Online", "lantern-keeper", "Lantern Keeper"],
        ["Silent Harbor Manga Online", "silent-harbor", "Silent Harbor"],
        ["Silent Harbor Manga Online for Free", "silent-harbor", "Silent Harbor"],
        ["Read Manga Silent Harbor", "silent-harbor", "Silent Harbor"],
        ["Silent Harbor Manga Online", "silent-harbor-manga", undefined],
        ["Silent Harbor Online Manga", "silent-harbor", undefined],
        ["Silent Harbor Light Novel", "silent-harbor", undefined],
        ["Read Lantern Keeper, Manga Online", "lantern-keeper", "Lantern Keeper"],
        ["[Manga] Lantern Keeper, Read Online", "lantern-keeper", "Lantern Keeper"],
        ["Read Lantern Keeper!, Online", "lantern-keeper", "Lantern Keeper!"],
        ["Lantern Keeper Manga", "lantern-keeper", undefined],
        ["[Manga]", "lantern-keeper", undefined]
    ])("without its page: %s at %s", (saved, slug, name) => {
        expect(cleaned(saved, slug)).toBe(name)
    })

    // [saved name, address, main heading, name]
    it.each([
        ["Blade Song Online Manga", "blade-song-online-4821", "Blade Song Online Chapter 2", "Blade Song Online"],
        ["Blade Song Online Manga", "read-blade-song-online", "Blade Song Online Chapter 2", "Blade Song Online"],
        ["[Manga]: Manga Blade Song Online Read", "blade-song-online-manga", "Blade Song Online", "Blade Song Online"],
        ["Blade Song Online Manga", "48213", "Blade Song Online Chapter 2", "Blade Song Online"],
        ["Blade Song Online Manga", "blade-song", "Blade Song Online Chapter 2", "Blade Song Online"],
        ["Dream For Free Manga", "dream-for-free-4821", "Dream For Free Chapter 2", "Dream For Free"],
        ["Dream For Free Manga", "48213", "Dream For Free Chapter 2", "Dream For Free"],
        ["Read Me Twice Manga", "read-me-twice-4821", "Read Me Twice Chapter 2", "Read Me Twice"],
        ["Read Me Twice Manga", "48213", "Read Me Twice Chapter 2", "Read Me Twice"],
        ["Lantern Keeper, Manga", "lantern-keeper", "Lantern Keeper", "Lantern Keeper"],
        // The heading has the site's words too, in a site's order, and the address names the series without them.
        ["Read Lantern Keeper Online Manga", "lantern-keeper-of-7", "Read Lantern Keeper Online", "Lantern Keeper"],
        ["Read Lantern Keeper Manga Online", "48213", "Lantern Keeper Manga Online", "Lantern Keeper Manga"],
        ["Read Manga Lantern Keeper Online", "48213", "Read Lantern Keeper Online", "Lantern Keeper"],
        ["Read Manga Lantern Keeper Online", "48213", "Read Lantern Keeper Chapter 2 Online", "Lantern Keeper"],
        ["Read Manga Blade Song Online Online", "48213", "Read Blade Song Online", "Blade Song Online"],
        ["Read Manga Blade Song Online Online", "48213", "Read Blade Song Online Online", "Blade Song Online"],
        ["[Manga]: Manga Blade Song Online Read", "48213", "Read Blade Song Online", "Blade Song Online"],
        ["Read Manga Read or Dream", "48213", "Read Read or Dream", "Read or Dream"],
        // Nothing but the address could tell this "Read" from the one of "Read Me Twice".
        ["Read Lantern Keeper Manga", "48213", "Read Lantern Keeper", "Read Lantern Keeper"]
    ])("on its page: %s at %s, main heading %s", (saved, slug, heading, name) => {
        expect(cleaned(saved, slug, pageOf(untagged(saved), heading))).toBe(name)
    })

    it("a name whose words a share title has, but not in a row, is not one of that page", () => {
        const page = pageOf("Read Blade Song Manga Online Free", "Blade Song")
        expect(cleaned("Blade Song Online", "blade-song", page)).toBeUndefined()
        expect(cleaned("Blade Song Manga", "blade-song", page)).toBe("Blade Song")
    })

    it("needs a share title of the page that writes the words when only the heading leaves them out", () => {
        expect(cleaned("Lantern Keeper Manga", "48213", pageOf("Lantern Keeper", "Lantern Keeper"))).toBeUndefined()
        expect(cleaned("Lantern Keeper Manga", "48213", pageOf("Lantern Keeper Manga", "Lantern Keeper"))).toBe(
            "Lantern Keeper"
        )
    })
})
