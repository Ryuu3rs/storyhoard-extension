// What a page needs to know of the bundled sources: which hosts each one uses and whether this build has
// it. The package index also builds the registry, which brings every adapter along.
export { buildScope, isScopeActive, isSourceInScope, type BuildScope } from "./build-scope"
export { mangadexManifest, webtoonsManifest } from "./official-manifests"
export { siteAdapters, siteExtraHosts, siteOrigins } from "./sites"
