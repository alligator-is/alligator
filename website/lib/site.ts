/** The pages in the main navigation. */
export const NAV = [
	{ href: "/spec/", label: "Specification", match: /^\/spec\// },
	{ href: "/help/", label: "Help", match: /^\/([a-z]{2}\/)?help\// },
	{ href: "/examples/", label: "Examples", match: /^\/examples\// },
	{ href: "/downloads/", label: "Downloads", match: /^\/(downloads|go)\// },
] as const

/** The repository of the code, for the Go vanity import. */
export const REPO = "https://github.com/alligator-is/alligator"

/** `go get alligator.is/go` finds the module in the subfolder `go/` of this repository. */
export const GO_IMPORT = `alligator.is git ${REPO}`

export const SITE_URL = "https://alligator.is"
