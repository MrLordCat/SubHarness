import * as assert from "node:assert";
import * as http from "node:http";
import * as net from "node:net";
import { startWsServer, type WsConnection, type WsServer, type WsServerOptions } from "../remote/ws-server";

interface Deferred<T> {
	promise: Promise<T>;
	resolve: (value: T) => void;
}

interface ParsedFrame {
	opcode: number;
	payload: Buffer;
}

function deferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>(done => {
		resolve = done;
	});
	return { promise, resolve };
}

/** A masked (or deliberately unmasked) client frame. */
function clientFrame(opcode: number, payload: Buffer | string, masked = true, fin = true): Buffer {
	const data = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
	const first = (fin ? 0x80 : 0) | opcode;
	const maskBit = masked ? 0x80 : 0;
	let header: Buffer;
	if (data.length < 126) {
		header = Buffer.from([first, maskBit | data.length]);
	} else if (data.length < 0x10000) {
		header = Buffer.alloc(4);
		header[0] = first;
		header[1] = maskBit | 126;
		header.writeUInt16BE(data.length, 2);
	} else {
		header = Buffer.alloc(10);
		header[0] = first;
		header[1] = maskBit | 127;
		header.writeBigUInt64BE(BigInt(data.length), 2);
	}
	if (!masked) {
		return Buffer.concat([header, data]);
	}
	const mask = Buffer.from([0x37, 0xfa, 0x21, 0x3d]);
	const body = Buffer.alloc(data.length);
	for (let index = 0; index < data.length; index++) {
		body[index] = data[index] ^ mask[index & 3];
	}
	return Buffer.concat([header, mask, body]);
}

function handshake(path = "/v1/ws"): string {
	return [
		`GET ${path} HTTP/1.1`,
		"Host: 127.0.0.1",
		"Upgrade: websocket",
		"Connection: Upgrade",
		`Sec-WebSocket-Key: ${Buffer.from("0123456789abcdef").toString("base64")}`,
		"Sec-WebSocket-Version: 13",
		"",
		"",
	].join("\r\n");
}

/** One unmasked server frame; undefined when the socket ended first. */
function parseServerFrame(buffer: Buffer): ParsedFrame | undefined {
	if (buffer.length < 2) {
		return undefined;
	}
	const opcode = buffer[0] & 0x0f;
	const masked = (buffer[1] & 0x80) !== 0;
	let length = buffer[1] & 0x7f;
	let offset = 2;
	if (length === 126) {
		if (buffer.length < 4) {
			return undefined;
		}
		length = buffer.readUInt16BE(2);
		offset = 4;
	} else if (length === 127) {
		if (buffer.length < 10) {
			return undefined;
		}
		length = Number(buffer.readBigUInt64BE(2));
		offset = 10;
	}
	if (masked) {
		offset += 4;
	}
	if (buffer.length < offset + length) {
		return undefined;
	}
	return { opcode, payload: buffer.subarray(offset, offset + length) };
}

suite("Remote WebSocket server", () => {
	let server: WsServer | undefined;
	const clients: WebSocket[] = [];
	const rawSockets: net.Socket[] = [];

	setup(() => {
		server = undefined;
	});

	teardown(async () => {
		for (const client of clients.splice(0)) {
			try {
				client.close(1001, "test done");
			} catch {
				// Already closed or never opened.
			}
		}
		for (const socket of rawSockets.splice(0)) {
			socket.destroy();
		}
		await server?.close();
		server = undefined;
	});

	async function start(options: Omit<WsServerOptions, "port">): Promise<WsServer> {
		server = await startWsServer({ port: 0, ...options });
		return server;
	}

	function connect(url: string, protocols?: string[]): WebSocket {
		const client = protocols ? new WebSocket(url, protocols) : new WebSocket(url);
		clients.push(client);
		return client;
	}

	function opened(client: WebSocket): Promise<void> {
		if (client.readyState === WebSocket.OPEN) {
			return Promise.resolve();
		}
		return new Promise((resolve, reject) => {
			client.addEventListener("open", () => resolve(), { once: true });
			client.addEventListener("error", () => reject(new Error("WebSocket did not open")), { once: true });
		});
	}

	function nextMessage(client: WebSocket): Promise<string> {
		return new Promise((resolve, reject) => {
			client.addEventListener("message", event => {
				if (typeof event.data === "string") {
					resolve(event.data);
				} else {
					reject(new Error("expected a text message"));
				}
			}, { once: true });
		});
	}

	function clientClose(client: WebSocket): Promise<{ code: number; reason: string }> {
		return new Promise(resolve => {
			client.addEventListener("close", event => resolve({ code: event.code, reason: event.reason }), { once: true });
		});
	}

	async function rawConnect(): Promise<net.Socket> {
		assert.ok(server, "server is not running");
		const socket = net.connect(server.port, "127.0.0.1");
		socket.on("error", () => undefined);
		rawSockets.push(socket);
		await new Promise<void>(resolve => socket.once("connect", resolve));
		return socket;
	}

	function readHttpHead(socket: net.Socket): Promise<string> {
		return new Promise(resolve => {
			let text = "";
			const onData = (chunk: Buffer) => {
				text += chunk.toString("latin1");
				const end = text.indexOf("\r\n\r\n");
				if (end >= 0) {
					socket.off("data", onData);
					resolve(text.slice(0, end + 4));
				}
			};
			socket.on("data", onData);
		});
	}

	function readServerFrame(socket: net.Socket): Promise<ParsedFrame | undefined> {
		return new Promise(resolve => {
			let buffer = Buffer.alloc(0);
			function cleanup(): void {
				socket.off("data", onData);
				socket.off("end", onEnd);
				socket.off("close", onEnd);
			}
			function onData(chunk: Buffer): void {
				buffer = Buffer.concat([buffer, chunk]);
				const frame = parseServerFrame(buffer);
				if (frame) {
					cleanup();
					resolve(frame);
				}
			}
			function onEnd(): void {
				cleanup();
				resolve(undefined);
			}
			socket.on("data", onData);
			socket.on("end", onEnd);
			socket.on("close", onEnd);
		});
	}

	function httpStatus(port: number, path: string): Promise<number> {
		return new Promise((resolve, reject) => {
			const request = http.get({ host: "127.0.0.1", port, path }, response => {
				response.resume();
				response.on("end", () => resolve(response.statusCode ?? 0));
			});
			request.on("error", reject);
		});
	}

	test("selects a subprotocol and reports the offered list", async () => {
		const connected = deferred<WsConnection>();
		const running = await start({
			selectProtocol: offered => offered.find(protocol => protocol === "subharness-remote.1"),
			onConnection: connection => connected.resolve(connection),
		});
		const client = connect(running.url, ["subharness-remote.1", "oidc.token-123"]);
		await opened(client);
		assert.strictEqual(client.protocol, "subharness-remote.1");
		const connection = await connected.promise;
		assert.deepStrictEqual(connection.offeredProtocols, ["subharness-remote.1", "oidc.token-123"]);
	});

	test("echoes Cyrillic and large messages unchanged", async () => {
		await start({
			onConnection: connection => connection.onMessage(text => connection.send(text)),
		});
		assert.ok(server);
		const client = connect(server.url);
		await opened(client);

		const cyrillic = "проверка — ok";
		const first = nextMessage(client);
		client.send(cyrillic);
		assert.strictEqual(await first, cyrillic);

		const large = "x".repeat(200_000);
		const second = nextMessage(client);
		client.send(large);
		assert.strictEqual(await second, large);
	});

	test("closes with the server code and reason", async () => {
		const connected = deferred<WsConnection>();
		const serverClose = deferred<{ code: number; reason: string }>();
		let closes = 0;
		await start({
			onConnection: connection => {
				connected.resolve(connection);
				connection.onClose((code, reason) => {
					closes++;
					serverClose.resolve({ code, reason });
				});
			},
		});
		assert.ok(server);
		const client = connect(server.url);
		await opened(client);

		const closed = clientClose(client);
		const connection = await connected.promise;
		connection.close(4401, "token expired");

		assert.deepStrictEqual(await closed, { code: 4401, reason: "token expired" });
		assert.deepStrictEqual(await serverClose.promise, { code: 4401, reason: "token expired" });
		await new Promise(resolve => setTimeout(resolve, 50));
		assert.strictEqual(closes, 1);
	});

	test("reports a client close code and reason", async () => {
		const connected = deferred<WsConnection>();
		const serverClose = deferred<{ code: number; reason: string }>();
		await start({
			onConnection: connection => {
				connected.resolve(connection);
				connection.onClose((code, reason) => serverClose.resolve({ code, reason }));
			},
		});
		assert.ok(server);
		const client = connect(server.url);
		await opened(client);
		const connection = await connected.promise;

		client.close(1000, "bye");
		assert.deepStrictEqual(await serverClose.promise, { code: 1000, reason: "bye" });
		assert.strictEqual(connection.protocol, "");
	});

	test("closes with 1009 when a message exceeds maxMessageBytes", async () => {
		await start({
			maxMessageBytes: 1000,
			onConnection: () => undefined,
		});
		assert.ok(server);
		const client = connect(server.url);
		await opened(client);

		const closed = clientClose(client);
		client.send("x".repeat(2000));
		assert.strictEqual((await closed).code, 1009);
	});

	test("rejects a request for another path", async () => {
		await start({ onConnection: () => undefined });
		assert.ok(server);
		const client = connect(`ws://127.0.0.1:${server.port}/other`);
		const result = await new Promise<"open" | "rejected">(resolve => {
			client.addEventListener("open", () => resolve("open"), { once: true });
			client.addEventListener("error", () => resolve("rejected"), { once: true });
			client.addEventListener("close", () => resolve("rejected"), { once: true });
		});
		assert.strictEqual(result, "rejected");
	});

	test("closes an unmasked client frame with 1002", async () => {
		await start({ onConnection: () => undefined });
		const socket = await rawConnect();
		const head = readHttpHead(socket);
		socket.write(handshake());
		assert.match(await head, /101 Switching Protocols/);

		const reply = readServerFrame(socket);
		socket.write(clientFrame(0x1, "hi", false));
		const frame = await reply;
		if (frame) {
			assert.strictEqual(frame.opcode, 0x8);
			assert.strictEqual(frame.payload.readUInt16BE(0), 1002);
		}
	});

	test("answers a ping with a pong carrying the same payload", async () => {
		await start({ onConnection: () => undefined });
		const socket = await rawConnect();
		const head = readHttpHead(socket);
		socket.write(handshake());
		assert.match(await head, /101 Switching Protocols/);

		const reply = readServerFrame(socket);
		socket.write(clientFrame(0x9, "hi"));
		const frame = await reply;
		if (!frame) {
			throw new Error("server ended without a pong");
		}
		assert.strictEqual(frame.opcode, 0xa);
		assert.strictEqual(frame.payload.toString("utf8"), "hi");
	});

	test("reassembles a fragmented text message", async () => {
		const received = deferred<string>();
		await start({ onConnection: connection => connection.onMessage(text => received.resolve(text)) });
		const socket = await rawConnect();
		const head = readHttpHead(socket);
		socket.write(handshake());
		assert.match(await head, /101 Switching Protocols/);

		socket.write(clientFrame(0x1, "пров", true, false));
		socket.write(clientFrame(0x0, "ерка", true, true));
		assert.strictEqual(await received.promise, "проверка");
	});

	test("ignores a query string on the upgrade path", async () => {
		await start({ onConnection: () => undefined });
		assert.ok(server);
		const client = connect(`${server.url}?token=abc`);
		await opened(client);
		assert.strictEqual(client.readyState, WebSocket.OPEN);
	});

	test("answers plain HTTP requests with 426 on the path and 404 elsewhere", async () => {
		await start({ onConnection: () => undefined });
		assert.ok(server);
		assert.strictEqual(await httpStatus(server.port, "/v1/ws"), 426);
		assert.strictEqual(await httpStatus(server.port, "/elsewhere"), 404);
	});
});
