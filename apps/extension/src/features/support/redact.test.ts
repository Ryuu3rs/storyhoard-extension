import { describe, expect, it } from "vitest"
import { redactor } from "./redact"

const { line, title } = redactor({
    sources: new Map([
        ["reader.example", "Source 1"],
        ["detected:other.example", "Source 2"],
        ["blue", "Source 3"]
    ]),
    sites: ["reader.example", "cdn.reader.example", "Blue Reader", "Reader"],
    secrets: ["acc-991", "samreads"]
})

describe("what is taken out of a line of the program", () => {
    it.each([
        ["failed for detected:other.example", "failed for Source 2"],
        ["failed for blue", "failed for Source 3"],
        ["run reader.example,blue: checked 4", "run Source 1,Source 3: checked 4"],
        ["bluebird is no site", "bluebird is no site"],
        ["could not reach https://x.example/a?b=1 today", "could not reach [address] today"],
        ["went to mirror.unknown-site.to", "went to [site]"],
        ["went to 192.0.2.44:8080", "went to [site]"],
        ["title merged: Moon - Reader, into: Moon", "title merged: Moon - [site], into: Moon"],
        ["title added: Reader - Moon", "title added: [site] - Moon"],
        ["latest number jumped: Reader", "latest number jumped: Reader"],
        ["updated from 0.35.3 to 0.35.4", "updated from 0.35.3 to 0.35.4"],
        ["no file C:\\Users\\sam\\Documents\\list.json", "no file [folder]"],
        ["no file /home/sam/list.json", "no file [folder]"],
        ["sent by sam.s@mail.example", "sent by [email]"],
        ["token: abc", "[hidden]"],
        ["key 9f8a7b6c5d4e3f2a1b0c", "key [hidden]"],
        ["user samreads, account acc-991", "user [hidden], account [hidden]"]
    ])("%s", (text, clean) => expect(line(text)).toBe(clean))

    it("cannot be split into two lines", () => expect(line("one\n- two")).toBe("one - two"))
})

describe("what is taken out of a title", () => {
    it.each([
        ["Dr.Stone", "Dr.Stone"],
        ["The Token of 1000 Swords", "The Token of 1000 Swords"],
        ["Solo Chapter 12 - Blue Reader", "Solo Chapter 12 - [site]"],
        ["The Omniscient Reader", "The Omniscient Reader"],
        ["Moon | Reader", "Moon | [site]"],
        ["Moon at READER.example", "Moon at [site]"],
        ["Moon https://x.example/m/1", "Moon [address]"],
        ["Moon sam@mail.example", "Moon [email]"]
    ])("%s", (text, clean) => expect(title(text)).toBe(clean))

    // What a site is called is never in the text, wherever a page puts it beside the title.
    it.each([
        ["Reader - Moon", "[site] - Moon"],
        ["Moon (Reader)", "Moon ([site])"],
        ["Moon [Reader] 12", "Moon [[site]] 12"],
        ["Moon - Reader - Chapter 12", "Moon - [site] - Chapter 12"],
        ["Read Moon online at Reader", "Read Moon online at [site]"],
        ["Moon - MangaCorner", "Moon - [site]"],
        ["Moon | Manga Corner", "Moon | [site]"],
        ["Moon on mangacorner.example", "Moon on [site]"],
        ["Moon - 漫画.example", "Moon - [site]"],
        ["Moon - bücher.example", "Moon - [site]"],
        ["Moon - Grey Reader", "Moon - [site]"],
        ["Moon - 192.0.2.7:8080", "Moon - [site]:8080"]
    ])("%s, with a site it knows", (text, clean) => {
        const sites = [
            "Reader",
            "beta.mangacorner.example",
            "xn--qex62k.example",
            "xn--bcher-kva.example",
            "Grey\u00a0Reader",
            "192.0.2.7"
        ]
        expect(redactor({ sources: new Map(), sites, secrets: [] }).title(text)).toBe(clean)
    })

    it.each(["Reader", "The Omniscient Reader", "Reader of Moons", "Moon - Reader's Cut", "Corner of the Manga"])(
        "nothing, where the name of a site is a word of the title: %s",
        text => {
            const sites = ["Reader", "mangacorner.example"]
            expect(redactor({ sources: new Map(), sites, secrets: [] }).title(text)).toBe(text)
        }
    )

    it("is cut when it is very long", () => expect(title("word ".repeat(40)).length).toBeLessThanOrEqual(82))
})
