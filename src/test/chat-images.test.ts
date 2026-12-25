import * as assert from "node:assert";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { readChatImage, sniffImageType } from "../chat/chat-images";
import { CHAT_IMAGE_MAX_BYTES } from "../chat/shared/protocol";
import type { WorkspaceFileSource } from "../remote/workspace-files";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);

suite("chat images", () => {
	let root: string;
	let outside: string;
	let source: WorkspaceFileSource;
	let found: string[];

	setup(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "subharness-images-"));
		outside = await fs.mkdtemp(path.join(os.tmpdir(), "subharness-images-out-"));
		found = [];
		source = { folders: () => [root], find: async (_relative, limit) => found.slice(0, limit) };
		await fs.mkdir(path.join(root, "shots"));
		await fs.writeFile(path.join(root, "shots", "a.png"), PNG);
		await fs.writeFile(path.join(outside, "b.png"), PNG);
	});

	teardown(async () => {
		await fs.rm(path.join(root, "linked"), { force: true }).catch(() => undefined);
		await fs.rm(root, { recursive: true, force: true });
		await fs.rm(outside, { recursive: true, force: true });
	});

	const shown = { image: { mimeType: "image/png", data: PNG.toString("base64") } };

	test("reads an image by relative path, absolute path or unique name", async () => {
		assert.deepStrictEqual(await readChatImage("shots/a.png", source, true), shown);
		assert.deepStrictEqual(await readChatImage(path.join(root, "shots", "a.png"), source, true), shown);
		assert.match((await readChatImage("a.png", source, false)).reason ?? "", /not found/);
		found = [path.join(root, "shots", "a.png")];
		assert.deepStrictEqual(await readChatImage("a.png", source, true), shown);
		found.push(path.join(root, "other", "a.png"));
		assert.match((await readChatImage("a.png", source, false)).reason ?? "", /Several files/);
	});

	test("a viewer on another device sees only the window's folders, links included", async () => {
		const absolute = path.join(outside, "b.png");
		assert.deepStrictEqual(await readChatImage(absolute, source, false), shown, "the window itself shows it");
		assert.match((await readChatImage(absolute, source, true)).reason ?? "", /not in that window's folders/);
		assert.strictEqual((await readChatImage(`../${path.basename(outside)}/b.png`, source, true)).image, undefined);
		await fs.symlink(outside, path.join(root, "linked"), "junction");
		assert.match((await readChatImage("linked/b.png", source, true)).reason ?? "", /not in that window's folders/);
		found = [absolute];
		assert.match((await readChatImage("b.png", source, true)).reason ?? "", /not in that window's folders/);
	});

	test("refuses other files, network paths and images over the limit", async () => {
		await fs.writeFile(path.join(root, "fake.png"), "TOKEN=1");
		await fs.writeFile(path.join(root, "notes.md"), "text");
		await fs.writeFile(path.join(root, "big.png"), Buffer.concat([PNG, Buffer.alloc(CHAT_IMAGE_MAX_BYTES)]));
		assert.match((await readChatImage("fake.png", source, false)).reason ?? "", /not an image/);
		assert.match((await readChatImage("notes.md", source, false)).reason ?? "", /does not name an image/);
		assert.match((await readChatImage("big.png", source, false)).reason ?? "", /over 10 MB/);
		for (const target of ["\\\\server\\share\\a.png", "//server/share/a.png", "/\\server\\share\\a.png", "file://server/share/a.png", "https://example.com/a.png"]) {
			assert.match((await readChatImage(target, source, false)).reason ?? "", /does not name an image/, target);
		}
	});

	test("the type comes from the bytes", () => {
		assert.strictEqual(sniffImageType(PNG, "a.jpg"), "image/png");
		assert.strictEqual(sniffImageType(Buffer.from([0xff, 0xd8, 0xff, 0xe0]), "a.png"), "image/jpeg");
		assert.strictEqual(sniffImageType(Buffer.from("RIFF0000WEBPVP8 "), "a.webp"), "image/webp");
		assert.strictEqual(sniffImageType(Buffer.from("<?xml version=\"1.0\"?><svg xmlns=\"x\">"), "a.svg"), "image/svg+xml");
		assert.strictEqual(sniffImageType(Buffer.from("<html><body>"), "a.svg"), undefined);
		assert.strictEqual(sniffImageType(Buffer.alloc(0), "a.png"), undefined);
	});
});
