import type { SourceChapter, SourceContext, SourceManga } from "@amr/source-sdk"
import { describe, expect, it } from "vitest"
import { addressNumberText } from "./address-number"
import { createAdapterFromProfile } from "./create-adapter-from-profile"
import { deriveChapterShape, draftProfileFromChapterPage, type CaptureSignals } from "./draft"
import { withEveryChapterForm } from "./every-chapter-form"
import { MAX_REGEX_LENGTH, parseProfile, regexComplexityIssue, type SiteProfile } from "./profile-schema"

const HOST = "https://reader.example"
const TITLE = "lantern-keeper"
const OTHER = "river-of-glass"

// How a chapter address can end, and the number it says.
const FORMS = {
    whole: ["3", 3],
    half: ["4-5", 4.5],
    dot: ["5.5", 5.5],
    part: ["6-part-2", 6.2],
    title: ["7-the-storm", 7],
    counted: ["14-2-years-later", 14],
    end: ["9-end", 9],
    zero: ["010", 10]
} as const
type Form = keyof typeof FORMS
const ALL = Object.keys(FORMS) as Form[]
const TITLED: Form[] = ["title", "counted", "end"]
const UNTITLED = ALL.filter(form => !TITLED.includes(form))

const PLAIN = ALL.filter(form => !["title", "counted"].includes(form))

// The ways a site writes the address around it, the forms it can be added from, and the forms read whatever that was.
// Without a series folder or a chapter word a title cannot be told from a news post or another series, unless the site
// was added from a chapter with one.
type Address = (series: string, ending: string) => string
type Site = [string, Address, Form[], Form[]]
const FLAT: [string, Address][] = [
    ["no series folder", (s, n) => `/${s}-chapter-${n}`],
    ["no series folder, a file", (s, n) => `/${s}-chapter-${n}.html`],
    ["no series folder, the first page", (s, n) => `/${s}-chapter-${n}/1`],
    ["the name in the folder of the site", (s, n) => `/manga/${s}-episode-${n}`],
    ["the name behind a language", (s, n) => `/read/en/${s}-chapter-${n}`],
    ["the name behind a language in a folder of its own", (s, n) => `/webcomics/en/${s}-chapter-${n}`]
]
const SITES: Site[] = [
    ["chapter-", (s, n) => `/manga/${s}/chapter-${n}`, ALL, ALL],
    ["ch-", (s, n) => `/${s}/ch-${n}`, ALL, ALL],
    ["episode_", (s, n) => `/webtoon/${s}/episode_${n}`, ALL, ALL],
    ["the name before the word", (s, n) => `/manga/${s}/${s}-chapter-${n}`, ALL, ALL],
    ["a file", (s, n) => `/manga/${s}/chapter-${n}.html`, ALL, ALL],
    ["the first page", (s, n) => `/manga/${s}/chapter-${n}/1`, ALL, ALL],
    ["the first page by name", (s, n) => `/manga/${s}/chapter-${n}/page-1`, ALL, ALL],
    ["a language", (s, n) => `/en/manga/${s}/chapter-${n}`, ALL, ALL],
    ["a volume", (s, n) => `/manga/${s}/volume-2/chapter-${n}`, ALL, ALL],
    ["a language behind the series", (s, n) => `/read/${s}/en/chapter-${n}`, ALL, ALL],
    ["a volume behind that language", (s, n) => `/read/${s}/en/volume-2/chapter-${n}`, ALL, ALL],
    ["a volume in front of it", (s, n) => `/read/${s}/volume-2/en/chapter-${n}`, ALL, ALL],
    ["chapter/", (s, n) => `/manga/${s}/chapter/${n}`, ["whole", "half", "dot", "zero"], ALL],
    ["only the number", (s, n) => `/manga/${s}/${n}`, ["whole", "half", "dot", "zero"], UNTITLED],
    ...FLAT.flatMap(([name, make]): Site[] => [
        [name, make, PLAIN, UNTITLED],
        [`${name}, with titles`, make, ["title", "counted"], ALL]
    ])
]

const signals = (path: string) =>
    ({ url: HOST + path, ogTitle: "Lantern Keeper", links: [], images: [] }) as unknown as CaptureSignals

function drafted(path: string): SiteProfile {
    const parsed = parseProfile(draftProfileFromChapterPage(signals(path))!.profile)
    if (!parsed.ok) throw new Error(`${path} drafts no valid site`)
    return parsed.profile
}

async function chaptersOf(site: SiteProfile, paths: string[]): Promise<SourceChapter[]> {
    const html = paths.map(path => `<a href="${path}">read</a>`).join("")
    const context = { request: { getText: async () => html }, logger: { debug() {}, warn() {} } }
    const manga = { manga: { id: "m" }, sourceId: site.id, sourceMangaId: TITLE, url: `${HOST}/manga/${TITLE}` }
    return createAdapterFromProfile(site).listChapters!(
        { manga: manga as unknown as SourceManga },
        context as unknown as SourceContext
    )
}
const listed = async (site: SiteProfile, paths: string[]) =>
    (await chaptersOf(site, paths)).map(chapter => chapter.sortKey)
const addresses = async (site: SiteProfile, paths: string[]) =>
    (await chaptersOf(site, paths)).map(chapter => chapter.url)

function visited(site: SiteProfile, path: string): [string, number] | undefined {
    const adapter = createAdapterFromProfile(site)
    const url = new URL(HOST + path)
    if (adapter.match(url) !== "chapter") return undefined
    return [adapter.parseMangaUrl!(url)!.sourceMangaId, adapter.chapterNumberOf!(url)!]
}

// The patterns 0.35.3 stored for a site added from an address: `folder` holds the series, `rest` follows the number.
const NUMBER_0353 = "[0-9]{1,6}(?:[._-][0-9]{1,6})?"
const VOLUME_0353 = "(?:[vV](?:ol|olume)?[-_.]?[0-9]{1,4}/)?"
function stored(path: string, chapter: string): SiteProfile {
    const item = chapter.replace(/\(\[\^\/[^\]]*\]\+\??\)/, "{slug}").replace("([0-9]", "(?<chapterNumber>[0-9]")
    const site = drafted(path)
    return {
        ...site,
        match: { ...site.match, chapter: `^${chapter}/?$` },
        list: { itemPattern: `href=["'](?<chapterUrl>(?:(?:https?:)?//[^"'/]+)?${item}/?)["']` }
    }
}
const inFolder = (rest: string) => `/manga/([^/]+)/${VOLUME_0353}chapter-(${NUMBER_0353})${rest}`
const STORED: [string, SiteProfile][] = [
    ["chapter-12", inFolder("")],
    ["chapter-7-the-storm", inFolder("-the-storm")],
    ["chapter-14-2-years-later", inFolder("-years-later")],
    ["chapter-6-part-2", inFolder("-part-2")],
    ["chapter-5/3", inFolder("/3")],
    ["chapter-5/page/3", inFolder("/page/3")],
    ["chapter/12", `/manga/([^/]+)/chapter/(${NUMBER_0353})`]
].map(([ending, chapter]) => [ending!, stored(`/manga/${TITLE}/${ending}`, chapter!)])

describe("a site reads its chapters whatever form the one it was added from had", () => {
    const PAIRS = SITES.flatMap(([name, make, from, reads]) => from.map(form => ({ name, make, form, reads })))

    it.each(PAIRS)("$name, added from the $form form", async ({ make, form, reads }) => {
        const site = drafted(make(TITLE, FORMS[form][0]))
        const readable = ALL.filter(other => reads.includes(other) || other === form)
        for (const other of ALL) {
            const [ending, number] = FORMS[other]
            const expected = readable.includes(other)
            for (const series of [TITLE, OTHER]) {
                const read = visited(site, make(series, ending))
                expect(read, make(series, ending)).toEqual(expected ? [series, number] : undefined)
            }
        }
        const paths = ALL.flatMap(other => [TITLE, OTHER].map(series => make(series, FORMS[other][0])))
        expect(await listed(site, paths)).toEqual(readable.map(other => FORMS[other][1]))
    })
})

describe("a site added on a later page of a chapter", () => {
    it.each([
        ["3", "1", "2"],
        ["page-3", "page-1", "page-2"],
        ["p3", "p1", "p13"],
        ["page/3", "page/1", "page/30"],
        ["3.html", "1.html", "2.html"],
        ["en/12", "en/01", "en/11"]
    ])("/%s reads /%s and that page, and not /%s", async (open, first, later) => {
        const chapter = (n: number) => `/manga/${TITLE}/chapter-${n}`
        const site = drafted(`${chapter(5)}/${open}`)
        expect(visited(site, `${chapter(5)}/${open}`)).toEqual([TITLE, 5])
        expect(visited(site, `${chapter(6)}/${first}`)).toEqual([TITLE, 6])
        expect(visited(site, `${chapter(6)}/${later}`)).toBeUndefined()
        expect(await listed(site, [`${chapter(6)}/${first}`, `${chapter(7)}/${later}`])).toEqual([6])
    })

    it("lists chapters linked without a page", async () => {
        const site = drafted(`/manga/${TITLE}/chapter-5/3`)
        expect(
            await listed(
                site,
                [1, 2, 3].map(n => `/manga/${TITLE}/chapter-${n}`)
            )
        ).toEqual([1, 2, 3])
    })
})

describe("a site that shows a chapter without a file extension and lists it with one", () => {
    const FOLDERS = ["/manga/lantern-keeper/chapter-", "/manga/lantern-keeper/lantern-keeper-chapter-"]
    const FLAT = "/lantern-keeper-chapter-"
    it.each([...FOLDERS, FLAT].flatMap(start => ["html", "htm", "php", "aspx"].map(type => [start, type] as const)))(
        "%s10 reads and lists chapters in .%s",
        async (start, type) => {
            const site = drafted(`${start}10`)
            const paths = ["9", "9-5", "11"].map(ending => `${start}${ending}.${type}`)
            expect(paths.map(path => visited(site, path))).toEqual([9, 9.5, 11].map(number => [TITLE, number]))
            expect(await listed(site, paths)).toEqual([9, 9.5, 11])
            for (const both of [
                [`${start}9`, `${start}9.${type}`],
                [`${start}9.${type}`, `${start}9`]
            ]) {
                expect(await listed(site, both)).toEqual([9])
                expect(await addresses(site, both)).toEqual([`${HOST}${start}9`])
            }
        }
    )

    it("and one added from a page file keeps the address that comes first", async () => {
        const start = FOLDERS[0]!
        const both = [`${start}9.html`, `${start}9`]
        expect(await addresses(drafted(`${start}10.html`), both)).toEqual([`${HOST}${both[0]}`])
    })

    it("also when it was added from a titled chapter", async () => {
        const site = drafted(`${FOLDERS[0]}10-the-storm`)
        const paths = ["9", "11-the-calm"].map(ending => `${FOLDERS[0]}${ending}.html`)
        expect(await listed(site, paths)).toEqual([9, 11])
    })

    it.each([...FOLDERS, FLAT])("%s10 takes nothing else for a chapter", async start => {
        const site = drafted(`${start}10`)
        const no = ["9.jpg", "9.zip", "9.html.bak", "9.html/2", "9-comments.html", "9-page-2.html", "9-raw.html"]
        const others = [...no.map(ending => start + ending), `${start.replaceAll(TITLE, OTHER)}9.html`]
        expect(await listed(site, others)).toEqual([])
        for (const ending of no) expect(visited(site, start + ending), ending).toBeUndefined()
    })
})

describe("what is no chapter stays out", () => {
    const FOLDER = `/manga/${TITLE}`
    it.each<readonly [string, string]>([
        ...["chapter-3", "chapter-4-5", "chapter-7-the-storm", "chapter-6-part-2", "chapter-5/3"].flatMap(from =>
            ["comments", "page-2", "p2-of-20", "001.jpg", "download-zip", "the-storm-comments-2"].map(
                post => [`${FOLDER}/${from}`, `${FOLDER}/chapter-8-${post}`] as const
            )
        ),
        [`${FOLDER}/chapter/3`, `${FOLDER}/chapter/8-comments`],
        [`${FOLDER}/chapter/3`, `${FOLDER}/chapter/8-page-2`],
        [`${FOLDER}/chapter/3`, `${FOLDER}/chapter/8/2`],
        [`${FOLDER}/chapter-3`, `${FOLDER}/chapter-8/2`],
        [`${FOLDER}/chapter-3`, `${FOLDER}/news/chapter-8`],
        [`${FOLDER}/12`, "/manga/genre/7-seeds"],
        [`${FOLDER}/12`, "/manga/page/2-the-list"],
        [`/${TITLE}-chapter-3`, `/${TITLE}-chapter-1100-release-date`],
        [`/${TITLE}-chapter-7-the-storm`, `/${TITLE}-chapter-1100-release-date`]
    ])("added from %s: %s", async (from, address) => {
        const site = drafted(from)
        expect(visited(site, address)).toBeUndefined()
        expect(await listed(site, [address])).toEqual([])
    })

    const OTHER_VERSIONS = [
        ...["raw", "raw.html", "es", "pt-br", "vf", "v2", "es-raw", "5-raw", "part-2-raw", "end-raw", "preview"],
        ...["release-date", "release-date-and-spoilers", "spoilers", "spoilers-and-raws", "announcement", "delayed"],
        ...[
            "raw-2",
            "es-2",
            "es-la-2",
            "preview-2",
            "raw-part-2",
            "raw-spoilers",
            "raw-release-date",
            "notice",
            "raw-leaks"
        ]
    ]
    const TITLES_WITH_SUCH_WORDS = [
        "the-raw-deal",
        "raw-power",
        "raw-2-power",
        "en-route",
        "leaks-below",
        "final-2",
        "preview-of-doom",
        "it-begins",
        "end",
        "final"
    ]
    it.each(["chapter-3", "chapter-4-5", "chapter-5/3", "chapter/3"])(
        "added from %s: another version of a chapter or news about it, but not a title with such a word",
        async from => {
            const site = drafted(`${FOLDER}/${from}`)
            const chapter = (post: string) => `${FOLDER}/${from.replace(/\d.*/, "")}8-${post}`
            for (const post of OTHER_VERSIONS) expect(visited(site, chapter(post)), post).toBeUndefined()
            expect(await listed(site, OTHER_VERSIONS.map(chapter))).toEqual([])
            for (const post of TITLES_WITH_SUCH_WORDS) {
                expect(visited(site, chapter(post)), post).toEqual([TITLE, 8])
                expect(await listed(site, [chapter(post)]), post).toEqual([8])
            }
        }
    )

    it.each(["raw", "es", "v2", "preview", "raw.html", "the-calm"])(
        "unless the site was added from a %s one",
        async post => {
            const file = /\.html$/.exec(post)?.[0] ?? ""
            const paths = [`8-raw${file}`, `9${file}`, `10-the-storm${file}`].map(
                ending => `${FOLDER}/chapter-${ending}`
            )
            const site = drafted(`${FOLDER}/chapter-3-${post}`)
            expect(paths.map(path => visited(site, path))).toEqual([8, 9, 10].map(number => [TITLE, number]))
            expect(await listed(site, paths)).toEqual([8, 9, 10])
        }
    )
})

describe("a site without series folders that was added from a chapter with a title", () => {
    const site = drafted(`/${TITLE}-chapter-7-the-storm`)
    const chapter = (post: string) => `/${TITLE}-chapter-8-${post}`

    it.each([
        ...["raw", "es", "v2", "preview", "release-date", "spoilers-and-raws", "the-calm-release-date", "out-now"],
        ...["recap", "review", "comments", "page-2", "001.jpg", "download-zip", "the-storm-comments-2"]
    ])("takes no news about a chapter, no other version of it and no page for one: %s", async post => {
        expect(visited(site, chapter(post))).toBeUndefined()
        expect(await listed(site, [chapter(post)])).toEqual([])
    })

    it.each(["the-raw-deal", "raw-power", "en-route", "final-2", "the-end", "out-of-time", "part-2-the-gate"])(
        "reads a title with such a word: %s",
        async post => {
            const number = post.startsWith("part-2") ? 8.2 : 8
            expect(visited(site, chapter(post))).toEqual([TITLE, number])
            expect(await listed(site, [chapter(post)])).toEqual([number])
        }
    )

    it("reads the last chapter word of an address", () => {
        expect(visited(site, "/the-chapter-1-club-chapter-12-the-gate")).toEqual(["the-chapter-1-club", 12])
    })

    it.each(["raw", "vf", "end", "release-date"])("but one added from a %s one takes no other titles", post => {
        const plain = drafted(`/${TITLE}-chapter-7-${post}`)
        expect(visited(plain, `/${TITLE}-chapter-8`)).toEqual([TITLE, 8])
        expect(visited(plain, chapter("the-calm"))).toBeUndefined()
    })
})

describe("a language in front of the chapter", () => {
    const seriesOf = (path: string) => {
        const { folders, slug } = deriveChapterShape(path)!
        return `/${[...folders, slug].join("/")}`
    }
    it.each([
        ["/webcomics/en/lantern-keeper-chapter-1", "/webcomics/en/lantern-keeper"],
        ["/webcomics/pt-br/lantern-keeper-chapter-1-the-calm", "/webcomics/pt-br/lantern-keeper"],
        // The folder in front of the language is the series.
        ["/lantern-keeper/en/chapter-1", "/lantern-keeper"],
        ["/lantern-keeper/en/lantern-keeper-chapter-1", "/lantern-keeper"],
        ["/lantern-keeper/en/lantern-chapter-1", "/lantern-keeper"],
        ["/lantern/en/lantern-keeper-chapter-1", "/lantern"],
        ["/lantern-keeper/en/lk-chapter-1", "/lantern-keeper"],
        ["/lantern-keeper/en/season-2-chapter-1", "/lantern-keeper"],
        ["/lantern-keeper/en/volume-2-chapter-1", "/lantern-keeper"],
        ["/12345/en/lantern-keeper-chapter-1", "/12345"],
        ["/webcomics/lantern-keeper/en/lk-chapter-1", "/webcomics/lantern-keeper"]
    ])("%s is of %s", (path, series) => {
        expect(seriesOf(path)).toBe(series)
    })
})

describe("a site 0.35.3 stored", () => {
    it.each(STORED)("added from %s reads what the same site reads when it is added now", (ending, site) => {
        const now = drafted(`/manga/${TITLE}/${ending}`)
        expect(visited(site, `/manga/${TITLE}/${ending}`)).toBeDefined()
        expect(withEveryChapterForm(site)).toEqual({ ...site, match: now.match, list: now.list })
    })

    it("without a series folder keeps to its own title, which may be missing", () => {
        const site = stored(`/${TITLE}-chapter-7-the-storm`, `/([^/"'<>]+?)[-_]chapter-(${NUMBER_0353})-the-storm`)
        const now = withEveryChapterForm(site)!
        expect(visited(site, `/${OTHER}-chapter-8`)).toBeUndefined()
        expect(visited(now, `/${OTHER}-chapter-8`)).toEqual([OTHER, 8])
        expect(visited(now, `/${OTHER}-chapter-8-the-calm`)).toEqual([OTHER, 8])
        expect(visited(now, `/${OTHER}-chapter-8-out-now`)).toBeUndefined()
    })

    const [, site] = STORED[1]!
    it.each<[string, SiteProfile]>([
        [
            "a list pattern someone wrote",
            { ...site, list: { itemPattern: 'href="(?<chapterUrl>/x/(?<chapterNumber>1))"' } }
        ],
        [
            "a chapter pattern someone wrote",
            { ...site, match: { ...site.match, chapter: "^/manga/([^/]+)/c-([0-9]+)$" } }
        ],
        ["another series page", { ...site, series: { ...site.series, urlTemplate: "/title/{slug}" } }],
        ["numbers read from the link text", { ...site, list: { ...site.list!, itemTextPattern: "(?<chapterText>x)" } }],
        ["no list", (({ list: _list, ...rest }) => rest)(site)],
        ["a site added now", drafted(`/manga/${TITLE}/chapter-7-the-storm`)]
    ])("is left alone with %s", (_why, other) => {
        expect(withEveryChapterForm(other)).toBeUndefined()
    })
})

describe("patterns that read every form", () => {
    const LONG = `/library/read-online/english/translated/comics/webtoons/all-the-series/of-this-site/by-name`
    it.each([
        ...SITES.flatMap(([, make, from]) => from.map(form => make(TITLE, FORMS[form][0]))),
        `/manga/${TITLE}/vol-2/${TITLE}-chapter-12-the-end.html/page/3`,
        `${LONG}/${TITLE}/${TITLE}-chapter-12`,
        `${LONG}/${TITLE}/${TITLE}-chapter-12.html`,
        `/library/read-online/english/translated/comics/webtoons/by-name/${TITLE}/${TITLE}-chapter-12-the-end.html/page/3`
    ])("stay within the limits of a profile for %s", path => {
        const shape = deriveChapterShape(path)!
        for (const pattern of [shape.chapterMatch, shape.itemPattern, shape.itemTextPattern]) {
            expect(pattern.length).toBeLessThanOrEqual(MAX_REGEX_LENGTH)
            expect(regexComplexityIssue(pattern)).toBeUndefined()
        }
    })

    const ENDINGS = ["11", "12-the-storm", "13-part-2"]
    const readsAll = (start: string, endings: string[]) => {
        const { chapterMatch } = deriveChapterShape(`${start}10`)!
        return endings.filter(ending => new RegExp(chapterMatch).test(start + ending))
    }

    it.each([
        `/%E6%97%A5%E6%9C%AC%E6%BC%AB%E7%94%BB/%E9%80%A3%E8%BC%89%E4%B8%AD/${TITLE}/${TITLE}-chapter-`,
        `/${"library-".repeat(14)}/${TITLE}/chapter-`
    ])("a site with a long folder still reads and lists titled chapters: %s", async start => {
        expect(readsAll(start, ENDINGS)).toEqual(ENDINGS)
        const site = drafted(`${start}10`)
        const paths = ["10", "9-the-storm", "8", "7-the-calm"].map(ending => start + ending)
        expect(await listed(site, paths)).toEqual([10, 9, 8, 7])
    })

    // With a longer folder first the page files go, then the titles and parts, and the plain chapters stay throughout.
    it.each([
        ["chapter-", `${TITLE}/chapter-`],
        ["the name before the word", `${TITLE}/${TITLE}-chapter-`]
    ])("give up one thing at a time as the folder grows: %s", (_name, place) => {
        const at = (length: number) => `/${"x".repeat(length)}/${place}`
        const longest = (ending: string) => {
            let length = 1
            while (readsAll(at(length + 1), [ending]).length > 0) length += 1
            return length
        }
        const inFiles = longest("11.html")
        const titled = longest("12-the-storm")
        expect(titled).toBeGreaterThan(inFiles)
        expect(readsAll(at(inFiles), [...ENDINGS, "11.html"])).toEqual([...ENDINGS, "11.html"])
        for (const length of [inFiles + 1, titled])
            expect(readsAll(at(length), [...ENDINGS, "11.html"])).toEqual(ENDINGS)
        for (const length of [titled + 1, titled + 30]) expect(readsAll(at(length), ENDINGS)).toEqual(["11"])
    })

    it("fall back to the form of the address when it is too long for them", () => {
        const { chapterMatch } = deriveChapterShape(`${LONG}/${TITLE}/${TITLE}-chapter-12`)!
        expect(addressNumberText(chapterMatch, `${LONG}/${OTHER}/${OTHER}-chapter-13`)).toBe("13")
        expect(new RegExp(chapterMatch).test(`${LONG}/${OTHER}/${OTHER}-chapter-13-the-storm`)).toBe(false)
    })
})
