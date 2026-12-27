import { expect, it } from "vitest"
import { isPageOfOneSeries } from "./draft"

const at = (path: string, slug = path.split("/").at(-1)!) => isPageOfOneSeries(slug, `https://reader.example${path}`)

it.each([
    "/manga/lantern-keeper",
    "/en/comics/a-lantern-of-the-day",
    "/manga/new-lantern",
    "/manga/ongoing-storm",
    "/title/48213",
    "/manga/manga-86",
    "/manga/the-last-chapter",
    "/manga/horror-of-the-mill",
    "/manga/k7x2m9qd"
])("%s is the page of one series", path => expect(at(path)).toBe(true))

it("finds the series in front of its name", () => {
    expect(at("/title/48213/lantern-keeper", "48213")).toBe(true)
})

it.each([
    "/manga/popular",
    "/manga/new-releases",
    "/manga/top_rated",
    "/manga/completed-manga",
    "/manga/romance",
    "/manga/romance-manga",
    "/manga/slice-of-life",
    "/manga/a-z",
    "/manga/top-10",
    "/manga/best-of-2024",
    "/manga/latest-chapters",
    "/manga/page-2",
    "/manga/action-adventure",
    "/manga/en",
    "/lantern-keeper",
    "/en/lantern-keeper",
    "/about-us"
])("%s does not say that it is", path => expect(at(path)).toBe(false))
