/**
 * The sections in the main navigation and on the home page, in the order a reader goes: first
 * learning (get started, guides, the app, the command), then looking things up (API,
 * specification), last the downloads, next to the language and GitHub.
 */
export const SECTIONS = ["start", "examples", "app", "cli", "api", "spec", "downloads"] as const
export type Section = (typeof SECTIONS)[number]

/** The repository of the code, for the Go vanity import. */
export const REPO = "https://github.com/alligator-is/alligator"

/** `go get alligator.is/go` finds the module in the subfolder `go/` of this repository. */
export const GO_IMPORT = `alligator.is git ${REPO}`

export const SITE_URL = "https://alligator.is"
