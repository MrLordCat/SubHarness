/**
 * Builds the remote client (src/remote-web) into out/remote-web: index.html, app.js, app.css.
 * `--zip` also writes artifacts/subharness-remote-web-<version>.zip and its .sha256, as the release attaches them.
 */
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { deflateRawSync } from "node:zlib";
import { build } from "esbuild";

const args = new Set(process.argv.slice(2));
const dev = args.has("--dev");
const zip = args.has("--zip");
const outdir = "out/remote-web";
const version = JSON.parse(await readFile("package.json", "utf8")).version;

const html = `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="UTF-8">
	<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
	<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src https: wss: http://127.0.0.1:* ws://127.0.0.1:* http://localhost:* ws://localhost:*; base-uri 'none'; form-action 'none'">
	<meta name="referrer" content="no-referrer">
	<title>SubHarness Remote</title>
	<link rel="stylesheet" href="app.css">
</head>
<body>
	<div id="root"></div>
	<script src="app.js"></script>
</body>
</html>
`;

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
	let c = n;
	for (let k = 0; k < 8; k++) {
		c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
	}
	return c >>> 0;
});

function crc32(data) {
	let crc = 0xffffffff;
	for (const byte of data) {
		crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
	}
	return (crc ^ 0xffffffff) >>> 0;
}

/** A plain zip (deflate, fixed 1980-01-01 timestamps, so the same input gives the same bytes). */
function zipFiles(files) {
	const locals = [];
	const centrals = [];
	let offset = 0;
	for (const file of files) {
		const name = Buffer.from(file.name, "utf8");
		const compressed = deflateRawSync(file.data, { level: 9 });
		const crc = crc32(file.data);
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(0x0800, 6);
		local.writeUInt16LE(8, 8);
		local.writeUInt16LE(0, 10);
		local.writeUInt16LE(0x21, 12);
		local.writeUInt32LE(crc, 14);
		local.writeUInt32LE(compressed.length, 18);
		local.writeUInt32LE(file.data.length, 22);
		local.writeUInt16LE(name.length, 26);
		local.writeUInt16LE(0, 28);
		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE(20, 4);
		central.writeUInt16LE(20, 6);
		central.writeUInt16LE(0x0800, 8);
		central.writeUInt16LE(8, 10);
		central.writeUInt16LE(0, 12);
		central.writeUInt16LE(0x21, 14);
		central.writeUInt32LE(crc, 16);
		central.writeUInt32LE(compressed.length, 20);
		central.writeUInt32LE(file.data.length, 24);
		central.writeUInt16LE(name.length, 28);
		central.writeUInt32LE(offset, 42);
		locals.push(local, name, compressed);
		centrals.push(central, name);
		offset += local.length + name.length + compressed.length;
	}
	const directory = Buffer.concat(centrals);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(files.length, 8);
	end.writeUInt16LE(files.length, 10);
	end.writeUInt32LE(directory.length, 12);
	end.writeUInt32LE(offset, 16);
	return Buffer.concat([...locals, directory, end]);
}

try {
	await rm(outdir, { recursive: true, force: true });
	await mkdir(outdir, { recursive: true });
	await build({
		entryPoints: { app: "src/remote-web/main.tsx" },
		outdir,
		bundle: true,
		format: "iife",
		platform: "browser",
		target: ["es2022", "safari16", "chrome110"],
		jsx: "automatic",
		jsxImportSource: "preact",
		logLevel: "warning",
		minify: !dev,
		define: { SUBHARNESS_REMOTE_VERSION: JSON.stringify(version) },
		...(dev ? { sourcemap: "inline" } : {}),
	});
	await writeFile(`${outdir}/index.html`, html, "utf8");
	console.log(`remote-web: built ${outdir} (${version}${dev ? ", dev" : ""})`);
	if (zip) {
		await mkdir("artifacts", { recursive: true });
		const name = `artifacts/subharness-remote-web-${version}.zip`;
		const files = await Promise.all(["index.html", "app.js", "app.css"].map(async file => ({ name: file, data: await readFile(`${outdir}/${file}`) })));
		await writeFile(name, zipFiles(files));
		const sum = createHash("sha256").update(await readFile(name)).digest("hex");
		await writeFile(`${name}.sha256`, `${sum}  subharness-remote-web-${version}.zip\n`, "utf8");
		console.log(`remote-web: ${name} sha256 ${sum}`);
	}
} catch (error) {
	console.error(error instanceof Error ? error.message : error);
	process.exitCode = 1;
}
