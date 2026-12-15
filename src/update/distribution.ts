/**
 * The channel this copy was built for. The VSIX on GitHub Releases updates itself (see extension-updater.ts);
 * the VS Code Marketplace build leaves its updates to VS Code, so the two never compete.
 */
export type Distribution = "github" | "marketplace";

/** Replaced with a string literal by scripts/build-extension.mjs (esbuild define) from SUBHARNESS_DISTRIBUTION. */
declare const SUBHARNESS_DISTRIBUTION: unknown;

/** The channel of the running build. The unbundled tsc output that tests and development run is "github". */
export function buildDistribution(): Distribution {
	try {
		return SUBHARNESS_DISTRIBUTION === "marketplace" ? "marketplace" : "github";
	} catch {
		// Without the bundler the constant does not exist (ReferenceError).
		return "github";
	}
}
