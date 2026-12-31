/**
 * Installed plugins of this computer, in `~/.subharness/plugins`: a registry all VS Code windows share, and a copy of
 * every installed version. Plugins run from the copy, so an edited or pulled source folder changes nothing until it is
 * installed, and the version before stays for a way back.
 */
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { withFileLock } from "../remote/refresh-lock";
import { compareVersions, parseManifest, PLUGIN_API_VERSION, PLUGIN_ID, type PluginManifest } from "./manifest";
import { lintLayout } from "./layout-rules";

export interface PluginFault {
	/** What went wrong, in words for the user and the agent that repairs it. */
	message: string;
	at: number;
	/** Extension version it happened with. */
	extension: string;
}

export interface PluginRecord {
	version: string;
	/** Name of the copy's folder in the store. */
	folder: string;
	enabled: boolean;
	/** Project folders it is installed for; absent means every project on this computer. */
	projects?: string[];
	installedAt: number;
	previous?: { version: string; folder: string };
	/** Why SubHarness turned it off; gone once it is turned on or installed again. */
	fault?: PluginFault;
	/** Extension version it last worked with. */
	provenWith?: string;
	/** The user offers it to the windows linked with Remote. */
	shared?: boolean;
}

/** A plugin read from a folder, ready to show and to run. */
export interface LoadedPlugin {
	manifest: PluginManifest;
	folder: string;
	layout?: { html: string; css?: string };
	/** Text for the agent's instructions. */
	instructions?: string;
}

/** Everything wrong with a plugin folder; the message lists it for the agent. */
export class PluginProblems extends Error {
	constructor(readonly problems: readonly string[]) {
		super(problems.map(problem => `- ${problem}`).join("\n"));
	}
}

/** It is part of every request, so it stays short. */
const MAX_INSTRUCTION_CHARS = 8_000;
const MAX_FILES = 200;
const MAX_BYTES = 5 * 1_048_576;
const SKIPPED_FOLDERS: ReadonlySet<string> = new Set([".git", "node_modules"]);
const LOCK = { name: "registry", staleMs: 20_000, waitMs: 25_000, pollMs: 50 } as const;
const RENAME_ATTEMPTS = 5;
/** `<version>-<hash>`: one folder name, never "..". */
const COPY_FOLDER = /^[A-Za-z0-9][A-Za-z0-9.-]{0,79}$/;

/** One folder for all VS Code windows of the user on this computer; the test host sets a folder of its own. */
export function defaultPluginFolder(): string {
	return process.env.SUBHARNESS_PLUGINS_DIR || path.join(os.homedir(), ".subharness", "plugins");
}

/** Project folders compare without case on Windows and without a trailing separator. */
export function projectKey(folder: string): string {
	const resolved = path.resolve(folder);
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function parseRecord(value: unknown): PluginRecord | undefined {
	if (!isObject(value) || typeof value.version !== "string" || typeof value.folder !== "string" || !COPY_FOLDER.test(value.folder)) {
		return undefined;
	}
	const previous = isObject(value.previous) && typeof value.previous.version === "string" && typeof value.previous.folder === "string" && COPY_FOLDER.test(value.previous.folder)
		? { version: value.previous.version, folder: value.previous.folder } : undefined;
	const fault = isObject(value.fault) && typeof value.fault.message === "string"
		? { message: value.fault.message, at: Number(value.fault.at) || 0, extension: String(value.fault.extension ?? "") } : undefined;
	return {
		version: value.version, folder: value.folder, enabled: value.enabled === true, installedAt: Number(value.installedAt) || 0,
		...(Array.isArray(value.projects) ? { projects: value.projects.filter(item => typeof item === "string") } : {}),
		...(previous ? { previous } : {}), ...(fault ? { fault } : {}),
		...(typeof value.provenWith === "string" ? { provenWith: value.provenWith } : {}),
		...(value.shared === true ? { shared: true } : {}),
	};
}

async function readText(file: string): Promise<string | undefined> {
	try {
		return await fs.readFile(file, "utf8");
	} catch (error) {
		if (["ENOENT", "EISDIR", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) {
			return undefined;
		}
		throw error;
	}
}

/** Reads a plugin folder and checks all of it that can be checked without running it; throws PluginProblems. */
export async function loadPlugin(folder: string): Promise<LoadedPlugin> {
	const source = await readText(path.join(folder, "plugin.json"));
	if (source === undefined) {
		throw new PluginProblems([`There is no plugin.json in ${folder}.`]);
	}
	const { manifest, problems } = parseManifest(source);
	if (!manifest) {
		throw new PluginProblems(problems);
	}
	const found: string[] = [];
	if (manifest.api !== PLUGIN_API_VERSION) {
		found.push(`It is written for plugin API ${manifest.api}; this SubHarness has API ${PLUGIN_API_VERSION}.`);
	}
	if (manifest.main && await readText(path.join(folder, manifest.main)) === undefined) {
		found.push(`The file ${manifest.main} named in "main" does not exist.`);
	}
	const instructions = manifest.instructions ? (await readText(path.join(folder, manifest.instructions)))?.replaceAll("\r\n", "\n").trim() : undefined;
	if (manifest.instructions && !instructions) {
		found.push(`The file ${manifest.instructions} named in "instructions" does not exist or is empty.`);
	} else if (instructions && instructions.length > MAX_INSTRUCTION_CHARS) {
		found.push(`${manifest.instructions} has ${instructions.length} characters; the limit is ${MAX_INSTRUCTION_CHARS}, because every request carries it.`);
	}
	let layout: LoadedPlugin["layout"];
	if (manifest.view) {
		const html = await readText(path.join(folder, manifest.view.html));
		const css = manifest.view.css ? await readText(path.join(folder, manifest.view.css)) : undefined;
		if (html === undefined) {
			found.push(`The file ${manifest.view.html} named in "view.html" does not exist.`);
		}
		if (manifest.view.css && css === undefined) {
			found.push(`The file ${manifest.view.css} named in "view.css" does not exist.`);
		}
		if (html !== undefined) {
			found.push(...lintLayout(html, css));
			layout = { html, ...(css === undefined ? {} : { css }) };
		}
	}
	if (found.length > 0) {
		throw new PluginProblems(found);
	}
	return { manifest, folder, ...(layout ? { layout } : {}), ...(instructions ? { instructions } : {}) };
}

/** The plugin's files relative to its folder, sorted; links are refused, so a copy never reaches outside. */
async function pluginFiles(folder: string): Promise<string[]> {
	const files: string[] = [];
	let bytes = 0;
	const walk = async (relative: string): Promise<void> => {
		for (const entry of await fs.readdir(path.join(folder, relative), { withFileTypes: true })) {
			const name = relative ? `${relative}/${entry.name}` : entry.name;
			if (entry.isDirectory()) {
				if (!SKIPPED_FOLDERS.has(entry.name)) {
					await walk(name);
				}
				continue;
			}
			if (!entry.isFile()) {
				throw new PluginProblems([`${name} is a link; a plugin holds plain files only.`]);
			}
			bytes += (await fs.stat(path.join(folder, name))).size;
			files.push(name);
			if (files.length > MAX_FILES || bytes > MAX_BYTES) {
				throw new PluginProblems([`A plugin holds at most ${MAX_FILES} files and ${MAX_BYTES / 1_048_576} MiB. Packages from node_modules are not copied: use what Node has, or bundle them into main.`]);
			}
		}
	};
	await walk("");
	return files.sort();
}

export interface PluginInstall {
	plugin: LoadedPlugin;
	record: PluginRecord;
	/** The version that was active before, when this replaced one. */
	replaced?: string;
}

export class PluginStore {
	readonly dir: string;

	constructor(options: { dir?: string } = {}) {
		this.dir = options.dir ?? defaultPluginFolder();
	}

	private get registryFile(): string {
		return path.join(this.dir, "registry.json");
	}

	/** An id becomes part of paths that are written and removed, so nothing but an id gets there. */
	private checked(id: string): string {
		if (!PLUGIN_ID.test(id)) {
			throw new Error(`"${id.slice(0, 60)}" is not a plugin id.`);
		}
		return id;
	}

	folderOf(id: string, record: { folder: string }): string {
		return path.join(this.dir, "store", this.checked(id), record.folder);
	}

	logFile(id: string): string {
		return path.join(this.dir, "logs", `${this.checked(id)}.log`);
	}

	/** Changes when any window changed the registry. */
	async stamp(): Promise<string> {
		try {
			const stat = await fs.stat(this.registryFile);
			return `${stat.mtimeMs}:${stat.size}`;
		} catch {
			return "";
		}
	}

	async read(): Promise<Map<string, PluginRecord>> {
		const text = await readText(this.registryFile);
		const plugins = new Map<string, PluginRecord>();
		if (text === undefined) {
			return plugins;
		}
		let value: unknown;
		try {
			value = JSON.parse(text);
		} catch {
			value = undefined;
		}
		if (!isObject(value) || !isObject(value.plugins)) {
			// A damaged registry turns every plugin off; the chat works without them. The next change writes a new one.
			await fs.copyFile(this.registryFile, path.join(this.dir, "registry.damaged.json")).catch(() => undefined);
			return plugins;
		}
		for (const [id, item] of Object.entries(value.plugins)) {
			const record = PLUGIN_ID.test(id) ? parseRecord(item) : undefined;
			if (record) {
				plugins.set(id, record);
			}
		}
		return plugins;
	}

	/** Changes one plugin's record under the lock all windows share; undefined from `change` removes the record. */
	async update(id: string, change: (record: PluginRecord | undefined) => PluginRecord | undefined): Promise<PluginRecord | undefined> {
		this.checked(id);
		return this.exclusive(async () => {
			const plugins = await this.read();
			const next = change(plugins.get(id));
			if (next) {
				plugins.set(id, next);
			} else {
				plugins.delete(id);
			}
			await this.write(plugins);
			return next;
		});
	}

	/**
	 * Copies a checked plugin folder into the store and makes it the active version. `prove` runs the copy before it
	 * replaces anything: when it throws, the version before stays active and the copy is removed.
	 */
	async install(source: string, options: { project?: string; prove?: (plugin: LoadedPlugin) => Promise<void> }): Promise<PluginInstall> {
		const { manifest } = await loadPlugin(source);
		const files = await pluginFiles(source);
		const hash = createHash("sha256");
		const contents: Array<[string, Buffer]> = [];
		for (const file of files) {
			const data = await fs.readFile(path.join(source, file));
			contents.push([file, data]);
			hash.update(file).update("\0").update(String(data.length)).update("\0").update(data);
		}
		const folder = `${manifest.version}-${hash.digest("hex").slice(0, 12)}`;
		const before = (await this.read()).get(manifest.id);
		if (before && before.folder !== folder && compareVersions(manifest.version, before.version) <= 0) {
			throw new PluginProblems([`Version ${before.version} is installed and its files differ. Raise "version" in plugin.json above ${before.version}, then install again.`]);
		}
		const target = this.folderOf(manifest.id, { folder });
		const fresh = !await fs.stat(target).then(stat => stat.isDirectory(), () => false);
		if (fresh) {
			const partial = `${target}.${randomUUID().slice(0, 8)}.tmp`;
			try {
				for (const [file, data] of contents) {
					await fs.mkdir(path.dirname(path.join(partial, file)), { recursive: true });
					await fs.writeFile(path.join(partial, file), data);
				}
				await rename(partial, target);
			} catch (error) {
				await fs.rm(partial, { recursive: true, force: true }).catch(() => undefined);
				throw error;
			}
		}
		const plugin = await loadPlugin(target);
		try {
			await options.prove?.(plugin);
		} catch (error) {
			if (fresh) {
				await fs.rm(target, { recursive: true, force: true }).catch(() => undefined);
			}
			throw error;
		}
		const record = await this.update(manifest.id, current => {
			if (current?.folder !== before?.folder) {
				throw new Error(`Another window changed the plugin ${manifest.id} meanwhile. Install it again.`);
			}
			const changed = current && current.folder !== folder;
			const projects = options.project === undefined || (current && !current.projects)
				? undefined
				: [...new Set([...(current?.projects ?? []), projectKey(options.project)])];
			return {
				version: manifest.version, folder, enabled: true, installedAt: Date.now(),
				...(projects ? { projects } : {}), ...(current?.shared ? { shared: true } : {}),
				...(changed ? { previous: { version: current.version, folder: current.folder } } : current?.previous ? { previous: current.previous } : {}),
			};
		}) as PluginRecord;
		await this.prune(manifest.id, record);
		return { plugin, record, ...(before && before.folder !== folder ? { replaced: before.version } : {}) };
	}

	/** The files of the active version of a shared plugin; undefined when it is not shared. */
	async pack(id: string): Promise<Array<{ path: string; data: Buffer }> | undefined> {
		const record = PLUGIN_ID.test(id) ? (await this.read()).get(id) : undefined;
		if (!record?.shared) {
			return undefined;
		}
		const folder = this.folderOf(id, record);
		return Promise.all((await pluginFiles(folder)).map(async file => ({ path: file, data: await fs.readFile(path.join(folder, file)) })));
	}

	/** Makes the version before active again; the one that was active takes its place. */
	async rollback(id: string): Promise<PluginRecord> {
		return await this.update(id, record => {
			if (!record?.previous) {
				throw new Error(record ? `No earlier version of ${id} is kept.` : `The plugin ${id} is not installed.`);
			}
			const next = { ...record, ...record.previous, enabled: true, previous: { version: record.version, folder: record.folder } };
			delete next.fault;
			delete next.provenWith;
			return next;
		}) as PluginRecord;
	}

	async remove(id: string): Promise<boolean> {
		if (!PLUGIN_ID.test(id)) {
			return false;
		}
		let existed = false;
		await this.update(id, record => {
			existed = record !== undefined;
			return undefined;
		});
		await fs.rm(path.join(this.dir, "store", id), { recursive: true, force: true }).catch(() => undefined);
		await fs.rm(this.logFile(id), { force: true }).catch(() => undefined);
		return existed;
	}

	/** Copies neither active nor kept for a way back; one a process still holds stays until the next install. */
	private async prune(id: string, record: PluginRecord): Promise<void> {
		const root = path.join(this.dir, "store", id);
		for (const name of await fs.readdir(root).catch(() => [])) {
			if (name !== record.folder && name !== record.previous?.folder) {
				await fs.rm(path.join(root, name), { recursive: true, force: true }).catch(() => undefined);
			}
		}
	}

	private async write(plugins: ReadonlyMap<string, PluginRecord>): Promise<void> {
		const temporary = `${this.registryFile}.${randomUUID().slice(0, 8)}.tmp`;
		try {
			await fs.writeFile(temporary, `${JSON.stringify({ version: 1, plugins: Object.fromEntries(plugins) }, undefined, "\t")}\n`, "utf8");
			await rename(temporary, this.registryFile);
		} catch (error) {
			await fs.rm(temporary, { force: true }).catch(() => undefined);
			throw error;
		}
	}

	private async exclusive<T>(change: () => Promise<T>): Promise<T> {
		const outcome = await withFileLock({ dir: this.dir, ...LOCK }, async acquired => {
			if (!acquired) {
				throw new Error(`The plugin folder ${this.dir} is not writable or busy.`);
			}
			return change();
		});
		return outcome.value;
	}
}

/** A virus scanner or another window may hold a new file for a moment on Windows. */
async function rename(from: string, to: string): Promise<void> {
	for (let attempt = 1; ; attempt++) {
		try {
			await fs.rename(from, to);
			return;
		} catch (error) {
			if (attempt >= RENAME_ATTEMPTS || !["EPERM", "EACCES", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "")) {
				throw error;
			}
			await new Promise(resolve => setTimeout(resolve, 50 * attempt));
		}
	}
}
