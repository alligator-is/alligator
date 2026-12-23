import type { NextConfig } from "next"

/** Static export for GitHub Pages under the custom domain alligator.is (so no basePath). */
const config: NextConfig = {
	output: "export",
	images: { unoptimized: true },
	trailingSlash: true,
	reactStrictMode: true,
	/** The site has a root layout per language, so the 404 page needs its own document. */
	experimental: { globalNotFound: true },
	/** No AGENTS.md written by `next dev`. */
	agentRules: false,
}

export default config
