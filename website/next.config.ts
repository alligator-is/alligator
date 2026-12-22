import type { NextConfig } from "next"

/** Static export for GitHub Pages under the custom domain alligator.is (so no basePath). */
const config: NextConfig = {
	output: "export",
	images: { unoptimized: true },
	trailingSlash: true,
	reactStrictMode: true,
}

export default config
