// Packages one VSIX for a VS Code target and a distribution channel:
//   node scripts/package-vsix.mjs --target <target|universal> --distribution <github|marketplace> --out <file.vsix>
//
// Only @cursor/sdk ships native parts, one npm package per platform (@cursor/sdk-<platform>-<arch>), and npm
// installs just the host's. For another target the matching package is unpacked into node_modules for the build
// (its tarball checked against the integrity in package-lock.json) and the others are set aside, so one runner
// builds every target. The universal package, the Marketplace fallback for platforms without their own package,
// carries none: Cursor is unavailable there. Codex CLI and the Claude runtime are downloaded per platform at run time.
// The channel goes to scripts/build-extension.mjs as SUBHARNESS_DISTRIBUTION (see src/update/distribution.ts).
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const TARGETS = ["win32-x64", "linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64", "universal"];
const DISTRIBUTIONS = ["github", "marketplace"];
const windows = process.platform === "win32";

function option(name) {
	const index = process.argv.indexOf(`--${name}`);
	const value = index >= 0 ? process.argv[index + 1] : undefined;
	if (!value || value.startsWith("--")) { throw new Error(`--${name} is required.`); }
	return value;
}

/** spawnSync; npm is npm.cmd on Windows and needs a shell, which gets one quoted command line. */
function spawn(command, args, options) {
	if (!windows || command !== "npm") { return spawnSync(command, args, options); }
	const line = [command, ...args].map(arg => /[\s"]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg).join(" ");
	return spawnSync(line, { ...options, shell: true });
}

function run(command, args, options = {}) {
	const result = spawn(command, args, { stdio: "inherit", ...options });
	if (result.status !== 0) { throw new Error(`${command} ${args.join(" ")} failed (${result.error?.message ?? `exit ${result.status}`}).`); }
	return result;
}

/** Downloads @cursor/<name> at the locked version, checks it against package-lock.json and unpacks it to `target`. */
function unpackLocked(root, name, target) {
	const lock = JSON.parse(readFileSync(path.join(root, "package-lock.json"), "utf8"));
	const entry = lock.packages?.[`node_modules/@cursor/${name}`];
	if (!entry?.version || !/^sha512-/.test(entry.integrity ?? "")) { throw new Error(`package-lock.json has no locked @cursor/${name}.`); }
	const work = mkdtempSync(path.join(tmpdir(), "subharness-pack-"));
	try {
		const packed = spawn("npm", ["pack", `@cursor/${name}@${entry.version}`, "--json", "--silent"],
			{ cwd: work, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
		if (packed.status !== 0) { throw new Error(`npm pack @cursor/${name}@${entry.version} failed.`); }
		const file = path.join(work, JSON.parse(packed.stdout)[0].filename);
		const integrity = `sha512-${createHash("sha512").update(readFileSync(file)).digest("base64")}`;
		if (integrity !== entry.integrity) { throw new Error(`@cursor/${name}@${entry.version} does not match the integrity in package-lock.json.`); }
		mkdirSync(target, { recursive: true });
		run("tar", ["-xzf", path.basename(file), "-C", target, "--strip-components=1"], { cwd: work });
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

const target = option("target");
const distribution = option("distribution");
const out = path.resolve(option("out"));
if (!TARGETS.includes(target)) { throw new Error(`Unknown target ${target}; use one of ${TARGETS.join(", ")}.`); }
if (!DISTRIBUTIONS.includes(distribution)) { throw new Error(`Unknown distribution ${distribution}; use github or marketplace.`); }

const root = process.cwd();
const cursorDir = path.join(root, "node_modules", "@cursor");
// Inside the repository, so the platform folders move by rename on the same volume; artifacts/ is not packaged.
const stash = path.join(root, "artifacts", "cursor-sdk-stash");
mkdirSync(stash, { recursive: true });
// A run that died midway left folders here: they go back first.
for (const name of readdirSync(stash)) {
	if (!existsSync(path.join(cursorDir, name))) { renameSync(path.join(stash, name), path.join(cursorDir, name)); }
	else { rmSync(path.join(stash, name), { recursive: true, force: true }); }
}

const wanted = target === "universal" ? undefined : `sdk-${target}`;
const moved = [];
let added;
try {
	for (const name of readdirSync(cursorDir).filter(entry => entry.startsWith("sdk-") && entry !== wanted)) {
		renameSync(path.join(cursorDir, name), path.join(stash, name));
		moved.push(name);
	}
	if (wanted && !existsSync(path.join(cursorDir, wanted))) {
		added = wanted;
		unpackLocked(root, wanted, path.join(cursorDir, wanted));
	}
	mkdirSync(path.dirname(out), { recursive: true });
	run("npm", ["run", "package", "--", ...(target === "universal" ? [] : ["--target", target]), "--out", out],
		{ env: { ...process.env, SUBHARNESS_DISTRIBUTION: distribution } });
	// The bundle is rebuilt by vscode:prepublish; the define must have replaced the channel constant.
	const bundle = readFileSync(path.join(root, "out", "extension.js"), "utf8");
	if (bundle.includes("SUBHARNESS_DISTRIBUTION")) { throw new Error("out/extension.js still names SUBHARNESS_DISTRIBUTION: the build did not set the channel."); }
	run(process.execPath, ["scripts/check-package-deps.mjs"]);
	// A VSIX is a zip whose entry names are stored as plain text.
	const vsix = readFileSync(out);
	for (const name of ["sdk-win32-x64", "sdk-linux-x64", "sdk-linux-arm64", "sdk-darwin-x64", "sdk-darwin-arm64"]) {
		const included = vsix.includes(Buffer.from(`extension/node_modules/@cursor/${name}/`));
		if (included !== (name === wanted)) { throw new Error(`${path.basename(out)} ${included ? "includes" : "lacks"} @cursor/${name}.`); }
	}
	console.log(`package-vsix: ${path.relative(root, out)} (${target}, ${distribution})`);
} finally {
	if (added) { rmSync(path.join(cursorDir, added), { recursive: true, force: true }); }
	for (const name of moved) { renameSync(path.join(stash, name), path.join(cursorDir, name)); }
}
