/**
 * Files pasted, dropped or picked in the chat view, read into bytes for the host: the view (and the remote client
 * in a browser) has them without a path. No UI and no VS Code API, so the remote client's shim may use it too.
 */
import { IMAGE_ATTACHMENT_MAX_BYTES, PASTED_FILE_MAX_BYTES, PASTED_FILES_LIMIT, type ChatPastedFile } from "../shared/protocol";

/** Longest side of an image that was scaled down to fit the models' limit. */
const SCALED_IMAGE_SIDE = 2048;

function toBase64(buffer: ArrayBuffer): string {
	const bytes = new Uint8Array(buffer);
	let binary = "";
	for (let offset = 0; offset < bytes.length; offset += 0x8000) {
		binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
	}
	return btoa(binary);
}

/**
 * A photo or screenshot over the models' image limit as a JPEG of at most SCALED_IMAGE_SIDE pixels that fits it;
 * the file itself when it fits already, is no picture the browser can draw, or cannot be scaled.
 */
async function fitImage(file: File): Promise<File> {
	if (file.size <= IMAGE_ATTACHMENT_MAX_BYTES || !/^image\//.test(file.type) || /^image\/(gif|svg)/.test(file.type)) {
		return file;
	}
	try {
		const bitmap = await createImageBitmap(file);
		const scale = Math.min(1, SCALED_IMAGE_SIDE / Math.max(bitmap.width, bitmap.height));
		const canvas = document.createElement("canvas");
		canvas.width = Math.max(1, Math.round(bitmap.width * scale));
		canvas.height = Math.max(1, Math.round(bitmap.height * scale));
		canvas.getContext("2d")?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
		bitmap.close();
		for (const quality of [0.85, 0.7, 0.5]) {
			const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/jpeg", quality));
			if (blob && blob.size <= IMAGE_ATTACHMENT_MAX_BYTES) {
				return new File([blob], `${(file.name || "image").replace(/\.[^.]+$/, "")}.jpg`, { type: "image/jpeg" });
			}
		}
	} catch {
		// The host attaches it as it is and says why the model does not see it.
	}
	return file;
}

/** The files' bytes for the host, pictures over the models' limit scaled down; the names of files left out. */
export async function readPastedFiles(files: readonly File[]): Promise<{ read: ChatPastedFile[]; skipped: string[] }> {
	const read: ChatPastedFile[] = [];
	const skipped: string[] = [];
	for (const original of files.slice(0, PASTED_FILES_LIMIT)) {
		const name = original.name || "file";
		if (original.size === 0 || (original.size > PASTED_FILE_MAX_BYTES && !/^image\//.test(original.type))) {
			skipped.push(name);
			continue;
		}
		try {
			const file = await fitImage(original);
			if (file.size > PASTED_FILE_MAX_BYTES) {
				skipped.push(name);
				continue;
			}
			read.push({ name: file.name, mimeType: file.type, data: toBase64(await file.arrayBuffer()) });
		} catch {
			// A pasted folder has no readable bytes.
			skipped.push(name);
		}
	}
	if (files.length > PASTED_FILES_LIMIT) {
		skipped.push(`${files.length - PASTED_FILES_LIMIT} more`);
	}
	return { read, skipped };
}
