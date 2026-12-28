// Compares the npm packages the VSIX will hold with the ones the bundle really loads:
//   node scripts/check-package-deps.mjs      after npm run vscode:prepublish (it reads the bundled out/extension.js)
//
// The SDKs list dependencies they need only for parts this extension does not use (an MCP server with express, type
// declarations). .vscodeignore leaves those out; this check fails when an SDK update starts to import one of them.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";

const root = process.cwd();
/** Resolved by a computed name, so no import statement shows them. */
const DYNAMIC = [/^node_modules\/@cursor\/sdk-/];
/** The SDKs bundle ajv, whose generated code names its own files in strings that are never run. */
const TEXT_ONLY = /^ajv(?:-formats)?\/dist\//;
const IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*|\brequire\.resolve\s*\(\s*)["']([^"'./][^"']*)["']/g;

function packageName(specifier) {
	const parts = specifier.split("/");
	return parts[0].startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

const listed = spawnSync("npx --no-install vsce ls", { cwd: root, encoding: "utf8", shell: true, maxBuffer: 64 * 1024 * 1024 });
if (listed.status !== 0) { throw new Error(`vsce ls failed: ${listed.stderr}`); }
const files = listed.stdout.split(/\r?\n/).map(line => line.trim().replaceAll("\\", "/")).filter(Boolean);

/** The package folder a file belongs to, e.g. node_modules/ajv-formats/node_modules/ajv; "" for the bundle. */
function packageFolder(file) {
	const at = file.lastIndexOf("node_modules/");
	return at < 0 ? "" : file.slice(0, at) + "node_modules/" + packageName(file.slice(at + "node_modules/".length));
}
const packaged = new Set(files.map(packageFolder).filter(Boolean));

/** Where Node finds a package from a folder: its own node_modules first, then those of the folders above. */
function resolvePackage(name, folder, exists) {
	for (let current = folder; ; current = current.slice(0, current.lastIndexOf("node_modules/")).replace(/\/$/, "")) {
		const candidate = `${current ? `${current}/` : ""}node_modules/${name}`;
		if (exists(candidate)) { return candidate; }
		if (!current) { return undefined; }
	}
}

const imports = new Map();
const missing = new Map();
function scan(file) {
	const owner = packageFolder(file);
	for (const [, specifier] of readFileSync(path.join(root, file), "utf8").matchAll(IMPORT)) {
		const name = packageName(specifier);
		if (specifier.startsWith("node:") || TEXT_ONLY.test(specifier) || builtinModules.includes(name) || owner.endsWith(`node_modules/${name}`)) { continue; }
		const target = resolvePackage(name, owner, candidate => packaged.has(candidate));
		if (target) {
			if (!imports.has(owner)) { imports.set(owner, new Set()); }
			imports.get(owner).add(target);
		} else if (resolvePackage(name, owner, candidate => existsSync(path.join(root, candidate, "package.json")))) {
			// Installed but not packaged. Text that only looks like an import names no installed package.
			if (!missing.has(owner)) { missing.set(owner, new Set()); }
			missing.get(owner).add(name);
		}
	}
}
scan("out/extension.js");
for (const file of files) {
	if (/^node_modules\/.*\.[cm]?js$/.test(file)) { scan(file); }
}
if (!imports.has("")) { throw new Error("out/extension.js imports no package: build the bundle first (npm run vscode:prepublish)."); }

const loaded = new Set([""]);
for (const folder of loaded) {
	for (const next of imports.get(folder) ?? []) { loaded.add(next); }
}
const lacking = [...loaded].flatMap(folder => [...missing.get(folder) ?? []].map(name => `${name} (from ${folder || "out/extension.js"})`));
loaded.delete("");

const unused = [...packaged].filter(folder => !loaded.has(folder) && !DYNAMIC.some(pattern => pattern.test(folder))).sort();
if (unused.length > 0) { console.warn(`check-package-deps: packaged but never loaded, add to .vscodeignore: ${unused.join(", ")}`); }
if (lacking.length > 0) { throw new Error(`The VSIX lacks packages that are loaded: ${lacking.join(", ")}. Remove them from .vscodeignore.`); }
console.log(`check-package-deps: ${loaded.size} loaded packages are packaged, ${unused.length} unused.`);
