import { describe, expect, it } from "vitest"
import { libraryAccessGap, libraryAccessMessage } from "./library-site-access"

const INSTALL = ["https://partner-reader.example/*", "https://cdn.partner-reader.example/*"]

describe("libraryAccessGap", () => {
    it("lists only the sites that can be turned on, with their patterns once", () => {
        const gap = libraryAccessGap(
            [
                {
                    sourceId: "reader-demo.example",
                    canTurnOn: true,
                    origins: ["https://reader-demo.example/*", "https://www.reader-demo.example/*"]
                },
                { sourceId: "held-site.example", canTurnOn: false, origins: ["https://held-site.example/*"] },
                { sourceId: "gone-site.example", canTurnOn: false, origins: [] },
                {
                    sourceId: "mirror-demo.example",
                    canTurnOn: true,
                    origins: ["https://mirror-demo.example/*", "https://www.reader-demo.example/*"]
                }
            ],
            INSTALL
        )
        expect(gap).toEqual({
            sourceIds: ["reader-demo.example", "mirror-demo.example"],
            origins: [
                "https://reader-demo.example/*",
                "https://www.reader-demo.example/*",
                "https://mirror-demo.example/*"
            ]
        })
    })

    it("never asks for a partner site the install already grants", () => {
        const gap = libraryAccessGap(
            [
                { sourceId: "partner", canTurnOn: true, origins: INSTALL },
                {
                    sourceId: "reader-demo.example",
                    canTurnOn: true,
                    origins: ["https://reader-demo.example/*", "https://cdn.partner-reader.example/*"]
                }
            ],
            INSTALL
        )
        expect(gap).toEqual({ sourceIds: ["reader-demo.example"], origins: ["https://reader-demo.example/*"] })
    })

    it("drops patterns that are not https and sites listed twice", () => {
        const gap = libraryAccessGap(
            [
                { sourceId: "plain-demo.example", canTurnOn: true, origins: ["http://plain-demo.example/*"] },
                { sourceId: "reader-demo.example", canTurnOn: true, origins: ["https://reader-demo.example/*"] },
                { sourceId: "reader-demo.example", canTurnOn: true, origins: ["https://other-demo.example/*"] }
            ],
            []
        )
        expect(gap).toEqual({ sourceIds: ["reader-demo.example"], origins: ["https://reader-demo.example/*"] })
    })

    it("is empty when every site holds its access", () => {
        expect(
            libraryAccessGap([{ sourceId: "a.example", canTurnOn: false, origins: ["https://a.example/*"] }], [])
        ).toEqual({ sourceIds: [], origins: [] })
    })
})

describe("libraryAccessMessage", () => {
    it("counts sites in plain words", () => {
        expect(libraryAccessMessage(1)).toBe(
            "1 site in your library needs access to show the reading panel and check for new chapters."
        )
        expect(libraryAccessMessage(3)).toBe(
            "3 sites in your library need access to show the reading panel and check for new chapters."
        )
    })
})
