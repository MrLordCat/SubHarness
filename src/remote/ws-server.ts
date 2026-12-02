import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Socket } from "node:net";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const CLOSE_TIMEOUT_MS = 1_000;
const UTF8 = new TextDecoder("utf-8", { fatal: true });

export interface WsConnection {
	/** Subprotocol the server selected (echoed in Sec-WebSocket-Protocol), or "" when none. */
	readonly protocol: string;
	/** Every subprotocol the client offered, in order (the client passes its credential in one of them). */
	readonly offeredProtocols: readonly string[];
	readonly remoteAddress: string | undefined;
	/** Sends one unmasked text frame (FIN set). Ignored once the connection is closing or closed. */
	send(text: string): void;
	/** Sends a close frame (code, UTF-8 reason cut to 123 bytes), waits up to 1 s for the client's close frame, then destroys the socket. */
	close(code?: number, reason?: string): void;
	onMessage(listener: (text: string) => void): void;
	/** Fires exactly once: the client's close code and reason, the server's own code when the server closed first, or 1006 when the socket ended without a close frame. */
	onClose(listener: (code: number, reason: string) => void): void;
}

export interface WsServerOptions {
	/** 0 (default) picks a free port. */
	port?: number;
	/** Default "127.0.0.1". */
	host?: string;
	/** Only this request path upgrades; default "/v1/ws". Other paths get HTTP 404. A query string is allowed and ignored. */
	path?: string;
	/** Largest accepted message (after reassembling fragments), in bytes; default 1048576. A larger one closes with 1009. */
	maxMessageBytes?: number;
	/** Picks one of the offered subprotocols; undefined means none is echoed. Default: undefined. */
	selectProtocol?: (offered: readonly string[]) => string | undefined;
	/** Handles a plain HTTP request before the built-in answers; true when it wrote the response. */
	httpRequest?: (request: IncomingMessage, response: ServerResponse) => boolean;
	onConnection(connection: WsConnection, request: IncomingMessage): void;
}

export interface WsServer {
	readonly port: number;
	readonly url: string;
	/** Closes every connection with 1001 and stops listening. */
	close(): Promise<void>;
}

interface FrameHeader {
	fin: boolean;
	rsv: number;
	opcode: number;
	masked: boolean;
	length: number;
	headerBytes: number;
}

interface Fragments {
	chunks: Buffer[];
	length: number;
}

function headerValue(request: IncomingMessage, name: string): string | undefined {
	const value = request.headers[name];
	return Array.isArray(value) ? value.join(", ") : value;
}

function pathname(url: string | undefined): string {
	return (url ?? "/").split("?")[0];
}

function offeredProtocols(request: IncomingMessage): string[] {
	const value = headerValue(request, "sec-websocket-protocol");
	return value ? value.split(",").map(item => item.trim()).filter(Boolean) : [];
}

function connectionTokens(request: IncomingMessage): string[] {
	return (headerValue(request, "connection") ?? "").split(",").map(token => token.trim().toLowerCase());
}

/** The handshake key when the request is an acceptable upgrade, otherwise undefined. */
function handshakeKey(request: IncomingMessage): string | undefined {
	if (request.method !== "GET") {
		return undefined;
	}
	if ((headerValue(request, "upgrade") ?? "").trim().toLowerCase() !== "websocket") {
		return undefined;
	}
	if (!connectionTokens(request).includes("upgrade")) {
		return undefined;
	}
	if ((headerValue(request, "sec-websocket-version") ?? "").trim() !== "13") {
		return undefined;
	}
	const key = headerValue(request, "sec-websocket-key")?.trim();
	return key ? key : undefined;
}

function acceptKey(key: string): string {
	return createHash("sha1").update(key + WS_GUID).digest("base64");
}

/** Unmasked server frame with FIN set. */
function serverFrame(opcode: number, payload: Buffer): Buffer {
	const length = payload.length;
	let header: Buffer;
	if (length < 126) {
		header = Buffer.from([0x80 | opcode, length]);
	} else if (length < 0x10000) {
		header = Buffer.alloc(4);
		header[0] = 0x80 | opcode;
		header[1] = 126;
		header.writeUInt16BE(length, 2);
	} else {
		header = Buffer.alloc(10);
		header[0] = 0x80 | opcode;
		header[1] = 127;
		header.writeBigUInt64BE(BigInt(length), 2);
	}
	return Buffer.concat([header, payload]);
}

function closePayload(code: number, reason: string): Buffer {
	const text = Buffer.from(reason, "utf8");
	const payload = Buffer.alloc(2 + text.length);
	payload.writeUInt16BE(code, 0);
	text.copy(payload, 2);
	return payload;
}

/** Cuts a UTF-8 reason to at most maxBytes without splitting a character. */
function utf8Prefix(text: string, maxBytes: number): string {
	const bytes = Buffer.from(text, "utf8");
	if (bytes.length <= maxBytes) {
		return text;
	}
	for (let end = maxBytes; end > 0; end--) {
		try {
			return UTF8.decode(bytes.subarray(0, end));
		} catch {
			// Keep removing bytes until the prefix ends on a character boundary.
		}
	}
	return "";
}

function readHeader(buffer: Buffer): FrameHeader | undefined {
	if (buffer.length < 2) {
		return undefined;
	}
	const first = buffer[0];
	const second = buffer[1];
	const length7 = second & 0x7f;
	let length = length7;
	let headerBytes = 2;
	if (length7 === 126) {
		if (buffer.length < 4) {
			return undefined;
		}
		length = buffer.readUInt16BE(2);
		headerBytes = 4;
	} else if (length7 === 127) {
		if (buffer.length < 10) {
			return undefined;
		}
		const length64 = buffer.readBigUInt64BE(2);
		length = length64 > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(length64);
		headerBytes = 10;
	}
	const masked = (second & 0x80) !== 0;
	if (masked) {
		headerBytes += 4;
	}
	return { fin: (first & 0x80) !== 0, rsv: first & 0x70, opcode: first & 0x0f, masked, length, headerBytes };
}

class WebSocketConnection implements WsConnection {
	readonly protocol: string;
	readonly offeredProtocols: readonly string[];
	readonly remoteAddress: string | undefined;

	private readonly _socket: Socket;
	private readonly _maxMessageBytes: number;
	private readonly _onFinished: () => void;
	private readonly _messageListeners: ((text: string) => void)[] = [];
	private readonly _closeListeners: ((code: number, reason: string) => void)[] = [];
	private _buffer: Buffer = Buffer.alloc(0);
	private _fragments: Fragments | undefined;
	private _serverClose: { code: number; reason: string } | undefined;
	private _closeResult: { code: number; reason: string } | undefined;
	private _closeTimer: NodeJS.Timeout | undefined;
	private _closeSent = false;
	private _abortFrames = false;
	private _finished = false;

	constructor(
		socket: Socket,
		protocol: string,
		offered: readonly string[],
		remoteAddress: string | undefined,
		maxMessageBytes: number,
		onFinished: () => void,
	) {
		this._socket = socket;
		this.protocol = protocol;
		this.offeredProtocols = Object.freeze(offered.slice());
		this.remoteAddress = remoteAddress;
		this._maxMessageBytes = maxMessageBytes;
		this._onFinished = onFinished;

		socket.on("data", (chunk: Buffer) => this._onData(chunk));
		socket.on("end", () => {
			const [code, reason] = this._endResult();
			this._finish(code, reason);
			// The HTTP server allows half-open sockets; end our side so the socket closes.
			socket.end();
		});
		socket.on("error", () => {
			const [code, reason] = this._endResult();
			this._finish(code, reason);
			socket.destroy();
		});
		socket.on("close", () => {
			const [code, reason] = this._endResult();
			this._finish(code, reason);
		});
	}

	/** Bytes that arrived in the same packet as the handshake. */
	feed(head: Buffer): void {
		if (head.length) {
			this._onData(head);
		}
	}

	send(text: string): void {
		if (this._closeSent || this._finished) {
			return;
		}
		this._write(0x1, Buffer.from(text, "utf8"));
	}

	close(code = 1000, reason = ""): void {
		if (this._closeSent || this._finished) {
			return;
		}
		const trimmed = utf8Prefix(reason, 123);
		this._closeSent = true;
		this._serverClose = { code, reason: trimmed };
		this._write(0x8, closePayload(code, trimmed));
		this._closeTimer = setTimeout(() => this._finish(code, trimmed, true), CLOSE_TIMEOUT_MS);
	}

	onMessage(listener: (text: string) => void): void {
		this._messageListeners.push(listener);
	}

	onClose(listener: (code: number, reason: string) => void): void {
		if (this._closeResult) {
			listener(this._closeResult.code, this._closeResult.reason);
			return;
		}
		this._closeListeners.push(listener);
	}

	private _write(opcode: number, payload: Buffer): void {
		if (this._socket.destroyed || !this._socket.writable) {
			return;
		}
		this._socket.write(serverFrame(opcode, payload));
	}

	private _onData(chunk: Buffer): void {
		if (this._finished) {
			return;
		}
		this._buffer = this._buffer.length ? Buffer.concat([this._buffer, chunk]) : chunk;
		if (this._abortFrames) {
			return;
		}
		while (!this._finished) {
			const header = readHeader(this._buffer);
			if (!header) {
				return;
			}
			if (header.rsv !== 0) {
				this._fail(1002, "reserved bits set");
				return;
			}
			const control = (header.opcode & 0x08) !== 0;
			if (control) {
				if (!header.fin || header.length > 125) {
					this._fail(1002, "invalid control frame");
					return;
				}
				if (header.opcode !== 0x8 && header.opcode !== 0x9 && header.opcode !== 0xa) {
					this._fail(1002, "unknown opcode");
					return;
				}
			} else if (header.opcode !== 0x0 && header.opcode !== 0x1 && header.opcode !== 0x2) {
				this._fail(1002, "unknown opcode");
				return;
			}
			if (!header.masked) {
				this._fail(1002, "client frames must be masked");
				return;
			}
			if (header.length > this._maxMessageBytes) {
				this._fail(1009, "message too big");
				return;
			}
			if (header.opcode === 0x0 && this._fragments && this._fragments.length + header.length > this._maxMessageBytes) {
				this._fail(1009, "message too big");
				return;
			}
			const frameEnd = header.headerBytes + header.length;
			if (this._buffer.length < frameEnd) {
				return;
			}
			const payload = Buffer.from(this._buffer.subarray(header.headerBytes, frameEnd));
			const mask = this._buffer.subarray(header.headerBytes - 4, header.headerBytes);
			for (let index = 0; index < payload.length; index++) {
				payload[index] ^= mask[index & 3];
			}
			this._buffer = this._buffer.subarray(frameEnd);
			this._handleFrame(header, payload);
		}
	}

	private _handleFrame(header: FrameHeader, payload: Buffer): void {
		if (this._closeSent && header.opcode !== 0x8) {
			return;
		}
		switch (header.opcode) {
			case 0x1:
				if (this._fragments) {
					this._fail(1002, "unexpected text frame");
					return;
				}
				if (header.fin) {
					this._emitText(payload);
				} else {
					this._fragments = { chunks: [payload], length: payload.length };
				}
				return;
			case 0x0: {
				if (!this._fragments) {
					this._fail(1002, "unexpected continuation");
					return;
				}
				this._fragments.chunks.push(payload);
				this._fragments.length += payload.length;
				if (!header.fin) {
					return;
				}
				const message = Buffer.concat(this._fragments.chunks, this._fragments.length);
				this._fragments = undefined;
				this._emitText(message);
				return;
			}
			case 0x2:
				this._fail(1003, "binary messages are not supported");
				return;
			case 0x8:
				this._handleClose(payload);
				return;
			case 0x9:
				this._write(0xa, payload);
				return;
			default:
				return;
		}
	}

	private _handleClose(payload: Buffer): void {
		if (payload.length === 1) {
			this._fail(1002, "invalid close frame");
			return;
		}
		if (this._closeSent) {
			// The client acknowledged the server's close frame.
			this._socket.end();
			const [code, reason] = this._endResult();
			this._finish(code, reason);
			return;
		}
		const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
		const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
		this._closeSent = true;
		this._write(0x8, closePayload(code, utf8Prefix(reason, 123)));
		this._socket.end();
		this._finish(code, reason);
	}

	private _emitText(payload: Buffer): void {
		let text: string;
		try {
			text = UTF8.decode(payload);
		} catch {
			this._fail(1007, "invalid UTF-8");
			return;
		}
		for (const listener of this._messageListeners) {
			listener(text);
		}
	}

	private _fail(code: number, reason: string): void {
		// The offending frame was not consumed, so its payload cannot be parsed as frames.
		this._abortFrames = true;
		this.close(code, reason);
	}

	/** The close result to report when the socket ends without a client close frame. */
	private _endResult(): [number, string] {
		return this._serverClose ? [this._serverClose.code, this._serverClose.reason] : [1006, ""];
	}

	private _finish(code: number, reason: string, destroy = false): void {
		if (this._finished) {
			return;
		}
		this._finished = true;
		if (this._closeTimer) {
			clearTimeout(this._closeTimer);
			this._closeTimer = undefined;
		}
		if (destroy) {
			this._socket.destroy();
		}
		this._closeResult = { code, reason };
		this._onFinished();
		for (const listener of this._closeListeners) {
			listener(code, reason);
		}
	}
}

function rejectUpgrade(socket: Socket, status: string): void {
	socket.on("error", () => undefined);
	socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

export function startWsServer(options: WsServerOptions): Promise<WsServer> {
	const host = options.host ?? "127.0.0.1";
	const path = options.path ?? "/v1/ws";
	const maxMessageBytes = options.maxMessageBytes ?? 1_048_576;
	const connections = new Set<WebSocketConnection>();
	let closing: Promise<void> | undefined;

	const server = createServer((request, response) => {
		if (options.httpRequest?.(request, response)) {
			return;
		}
		if (pathname(request.url) === path) {
			response.writeHead(426, { Connection: "Upgrade", Upgrade: "websocket" });
			response.end("Upgrade Required");
			return;
		}
		response.writeHead(404);
		response.end("Not Found");
	});

	server.on("upgrade", (request, rawSocket, head) => {
		const socket = rawSocket as Socket;
		if (pathname(request.url) !== path) {
			rejectUpgrade(socket, "404 Not Found");
			return;
		}
		const key = handshakeKey(request);
		if (!key) {
			rejectUpgrade(socket, "400 Bad Request");
			return;
		}
		const offered = offeredProtocols(request);
		const selected = options.selectProtocol?.(offered);
		const protocol = selected && offered.includes(selected) ? selected : "";
		const response = [
			"HTTP/1.1 101 Switching Protocols",
			"Upgrade: websocket",
			"Connection: Upgrade",
			`Sec-WebSocket-Accept: ${acceptKey(key)}`,
		];
		if (protocol) {
			response.push(`Sec-WebSocket-Protocol: ${protocol}`);
		}
		socket.write(`${response.join("\r\n")}\r\n\r\n`);
		socket.setNoDelay(true);

		const connection = new WebSocketConnection(socket, protocol, offered, request.socket.remoteAddress, maxMessageBytes, () => connections.delete(connection));
		connections.add(connection);
		options.onConnection(connection, request);
		connection.feed(head);
	});

	return new Promise<WsServer>((resolve, reject) => {
		server.once("error", reject);
		server.listen(options.port ?? 0, host, () => {
			server.off("error", reject);
			server.on("error", () => undefined);
			const address = server.address();
			if (!address || typeof address === "string") {
				server.close();
				reject(new Error("WebSocket server did not bind to a TCP port"));
				return;
			}
			const port = address.port;
			resolve({
				port,
				url: `ws://${host}:${port}${path}`,
				close: () => {
					closing ??= (async () => {
						const waits = [...connections].map(connection => new Promise<void>(done => {
							connection.onClose(() => done());
							connection.close(1001, "server shutting down");
						}));
						await Promise.all([
							new Promise<void>(done => {
								if (server.listening) {
									server.close(() => done());
								} else {
									done();
								}
							}),
							...waits,
						]);
					})();
					return closing;
				},
			});
		});
	});
}
