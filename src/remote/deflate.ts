/**
 * Compression of channel frames before they are encrypted: a chat's JSON shrinks to a fraction, which on a phone's
 * connection is most of the time a chat needs to open. Every frame is compressed on its own. Imports nothing from
 * Node or VS Code; browsers and Node 18+ have the streams as globals.
 */
type Bytes = Uint8Array<ArrayBuffer>;

/** Shorter frames (text deltas, most commands) gain nothing worth the time. */
export const DEFLATE_MIN_BYTES = 2_048;
/** Largest frame after decompression; a trusted device that sends more is broken. */
export const INFLATED_MAX_BYTES = 64 * 1_048_576;

export function canDeflate(): boolean {
	return typeof CompressionStream === "function" && typeof DecompressionStream === "function";
}

async function through(bytes: Bytes, stream: { readable: ReadableStream<Uint8Array>; writable: WritableStream<BufferSource> }, maxBytes: number): Promise<Bytes> {
	const writer = stream.writable.getWriter();
	// A failure reaches the reader below; these promises only repeat it.
	void writer.write(bytes).catch(() => undefined);
	void writer.close().catch(() => undefined);
	const reader = stream.readable.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) {
			break;
		}
		size += value.length;
		if (size > maxBytes) {
			void reader.cancel().catch(() => undefined);
			throw new Error("The decompressed frame is too large.");
		}
		chunks.push(value);
	}
	const joined = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		joined.set(chunk, offset);
		offset += chunk.length;
	}
	return joined;
}

export function deflate(bytes: Bytes): Promise<Bytes> {
	return through(bytes, new CompressionStream("deflate"), Number.MAX_SAFE_INTEGER);
}

export function inflate(bytes: Bytes, maxBytes = INFLATED_MAX_BYTES): Promise<Bytes> {
	return through(bytes, new DecompressionStream("deflate"), maxBytes);
}
