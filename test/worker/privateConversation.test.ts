import {
	env,
	runDurableObjectAlarm,
	runInDurableObject,
} from "cloudflare:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { describe, expect, it, vi } from "vitest";
import { verifyFirebaseIdToken } from "../../worker/firebaseAuth.js";

const FIREBASE_JWKS_URL =
	"https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";

const WEBSOCKET_TEST_KID = "comic-messenger-websocket-test-key";
const websocketTestKeyPair = generateKeyPair("RS256");

async function authenticateTestUser(uid: string): Promise<string> {
	const { publicKey, privateKey } = await websocketTestKeyPair;
	const jwk = await exportJWK(publicKey);
	const token = await new SignJWT({ auth_time: Math.floor(Date.now() / 1000) })
		.setProtectedHeader({ alg: "RS256", kid: WEBSOCKET_TEST_KID })
		.setSubject(uid)
		.setIssuer("https://securetoken.google.com/comic-messenger")
		.setAudience("comic-messenger")
		.setIssuedAt()
		.setExpirationTime("1h")
		.sign(privateKey);

	vi.stubGlobal(
		"fetch",
		vi.fn(async () =>
			Response.json({
				keys: [{ ...jwk, kid: WEBSOCKET_TEST_KID, alg: "RS256", use: "sig" }],
			}),
		),
	);
	return token;
}

describe("private conversation authentication", () => {
	it("closes the socket when the Firebase token is invalid", async () => {
		const id = env.PRIVATE_CONVERSATION.idFromName("private-auth-invalid");
		const stub = env.PRIVATE_CONVERSATION.get(id);

		const response = await stub.fetch("https://comic.test/websocket", {
			headers: { Upgrade: "websocket" },
		});

		const socket = response.webSocket;

		if (!socket) {
			throw new Error("WebSocket connection failed");
		}

		socket.accept();

		const closed = new Promise<CloseEvent>((resolve) => {
			socket.addEventListener("close", resolve, { once: true });
		});

		socket.send(
			JSON.stringify({
				type: "authenticate",
				token: "not-a-valid-firebase-token",
			}),
		);

		const event = await closed;

		expect(event.code).toBe(1008);
		expect(event.reason).toBe("Authentication failed");
	});

	it("closes the socket when authentication times out", async () => {
		const id = env.PRIVATE_CONVERSATION.idFromName("private-auth-timeout");
		const stub = env.PRIVATE_CONVERSATION.get(id);

		const response = await stub.fetch("https://comic.test/websocket", {
			headers: { Upgrade: "websocket" },
		});

		const socket = response.webSocket;

		if (!socket) {
			throw new Error("WebSocket connection failed");
		}

		socket.accept();

		const closed = new Promise<CloseEvent>((resolve) => {
			socket.addEventListener("close", resolve, { once: true });
		});

		await runInDurableObject(stub, (_instance, state) => {
			for (const ws of state.getWebSockets()) {
				const attachment = ws.deserializeAttachment() as {
					authenticated: boolean;
					uid?: string;
					authDeadline?: number;
				};

				ws.serializeAttachment({
					...attachment,
					authDeadline: Date.now() - 1,
				});
			}
		});

		const alarmRan = await runDurableObjectAlarm(stub);

		expect(alarmRan).toBe(true);

		const event = await closed;

		expect(event.code).toBe(1008);
		expect(event.reason).toBe("Authentication timeout");
	});

	it("handles two simultaneous connections with different deadlines", async () => {
		const id = env.PRIVATE_CONVERSATION.idFromName("private-auth-simultaneous");
		const stub = env.PRIVATE_CONVERSATION.get(id);

		const firstResponse = await stub.fetch("https://comic.test/websocket", {
			headers: { Upgrade: "websocket" },
		});

		const firstSocket = firstResponse.webSocket;

		if (!firstSocket) {
			throw new Error("First WebSocket connection failed");
		}

		firstSocket.accept();

		const firstClosed = new Promise<CloseEvent>((resolve) => {
			firstSocket.addEventListener("close", resolve, { once: true });
		});

		await runInDurableObject(stub, (_instance, state) => {
			const ws = state.getWebSockets()[0];

			if (!ws) {
				throw new Error("First socket not found");
			}

			const attachment = ws.deserializeAttachment() as {
				authenticated: boolean;
				uid?: string;
				authDeadline?: number;
			};

			ws.serializeAttachment({
				...attachment,
				authDeadline: Date.now() - 1,
			});
		});

		const secondResponse = await stub.fetch("https://comic.test/websocket", {
			headers: { Upgrade: "websocket" },
		});

		const secondSocket = secondResponse.webSocket;

		if (!secondSocket) {
			throw new Error("Second WebSocket connection failed");
		}

		secondSocket.accept();

		const secondClosed = new Promise<CloseEvent>((resolve) => {
			secondSocket.addEventListener("close", resolve, { once: true });
		});

		await runInDurableObject(stub, async (_instance, state) => {
			await state.storage.setAlarm(Date.now() - 1);
		});
		await runInDurableObject(stub, async (instance) => {
			await (instance as unknown as { alarm(): Promise<void> }).alarm();
		});

		const firstEvent = await firstClosed;

		expect(firstEvent.code).toBe(1008);
		expect(firstEvent.reason).toBe("Authentication timeout");

		await runInDurableObject(stub, (_instance, state) => {
			for (const ws of state.getWebSockets()) {
				const attachment = ws.deserializeAttachment() as {
					authenticated: boolean;
					uid?: string;
					authDeadline?: number;
				};

				ws.serializeAttachment({
					...attachment,
					authDeadline: Date.now() - 1,
				});
			}
		});

		await runInDurableObject(stub, async (_instance, state) => {
			await state.storage.setAlarm(Date.now() - 1);
		});
		await runInDurableObject(stub, async (instance) => {
			await (instance as unknown as { alarm(): Promise<void> }).alarm();
		});

		const secondEvent = await secondClosed;

		expect(secondEvent.code).toBe(1008);
		expect(secondEvent.reason).toBe("Authentication timeout");
	});

	it("accepts a correctly signed Firebase identity token", async () => {
		const { publicKey, privateKey } = await generateKeyPair("RS256");
		const jwk = await exportJWK(publicKey);
		const kid = "comic-messenger-test-key";

		const now = Math.floor(Date.now() / 1000);
		const uid = "test-user-123";

		const token = await new SignJWT({ auth_time: now })
			.setProtectedHeader({ alg: "RS256", kid })
			.setIssuer("https://securetoken.google.com/comic-messenger")
			.setAudience("comic-messenger")
			.setSubject(uid)
			.setIssuedAt(now)
			.setExpirationTime(now + 3600)
			.sign(privateKey);

		const jwks = createLocalJWKSet({
			keys: [
				{
					...jwk,
					kid,
					alg: "RS256",
					use: "sig",
				},
			],
		});

		const identity = await verifyFirebaseIdToken(token, jwks);

		expect(identity.uid).toBe(uid);
	});

	it("authenticates a WebSocket with a valid Firebase token", async () => {
		const { publicKey, privateKey } = await websocketTestKeyPair;
		const jwk = await exportJWK(publicKey);
		const kid = WEBSOCKET_TEST_KID;

		const now = Math.floor(Date.now() / 1000);
		const uid = "websocket-test-user";

		const token = await new SignJWT({ auth_time: now })
			.setProtectedHeader({ alg: "RS256", kid })
			.setIssuer("https://securetoken.google.com/comic-messenger")
			.setAudience("comic-messenger")
			.setSubject(uid)
			.setIssuedAt(now)
			.setExpirationTime(now + 3600)
			.sign(privateKey);

		const jwksResponse = {
			keys: [{ ...jwk, kid, alg: "RS256", use: "sig" }],
		};

		const originalFetch = globalThis.fetch;

		vi.stubGlobal(
			"fetch",
			(
				input: Parameters<typeof fetch>[0],
				init?: Parameters<typeof fetch>[1],
			): Promise<Response> => {
				const url =
					typeof input === "string"
						? input
						: input instanceof URL
							? input.href
							: input.url;

				if (url === FIREBASE_JWKS_URL) {
					return Promise.resolve(
						new Response(JSON.stringify(jwksResponse), {
							status: 200,
							headers: { "Content-Type": "application/json" },
						}),
					);
				}

				return originalFetch(input, init);
			},
		);

		const id = env.PRIVATE_CONVERSATION.idFromName(
			"private-auth-valid-websocket",
		);
		const stub = env.PRIVATE_CONVERSATION.get(id);

		await runInDurableObject(stub, (_instance, state) => {
			const now = Date.now();

			state.storage.sql.exec(
				`INSERT INTO private_conversation
					(id, creator_uid, created_at)
					VALUES (1, ?, ?)`,
				uid,
				now,
			);

			state.storage.sql.exec(
				`INSERT INTO conversation_members
					(uid, role, joined_seq, joined_at)
					VALUES (?, 'creator', 1, ?)`,
				uid,
				now,
			);
		});

		let socket: WebSocket | undefined;

		try {
			const response = await stub.fetch("https://comic.test/websocket", {
				headers: { Upgrade: "websocket" },
			});

			socket = response.webSocket ?? undefined;

			if (!socket) {
				throw new Error("WebSocket connection failed");
			}

			socket.accept();

			const authenticated = new Promise<string>((resolve) => {
				socket?.addEventListener(
					"message",
					(event) => {
						resolve(String(event.data));
					},
					{ once: true },
				);
			});

			socket.send(JSON.stringify({ type: "authenticate", token }));

			const message = JSON.parse(await authenticated) as {
				type: string;
			};

			expect(message.type).toBe("authenticated");

			const attachment = await runInDurableObject(stub, (_instance, state) => {
				const ws = state.getWebSockets()[0];

				if (!ws) {
					throw new Error("Authenticated socket not found");
				}

				return ws.deserializeAttachment() as {
					authenticated: boolean;
					uid?: string;
				};
			});

			expect(attachment.authenticated).toBe(true);
			expect(attachment.uid).toBe(uid);
		} finally {
			socket?.close();
			vi.unstubAllGlobals();
		}
	});

	it("rejects an authenticated user who is not a conversation member", async () => {
		const { publicKey, privateKey } = await websocketTestKeyPair;
		const jwk = await exportJWK(publicKey);
		const kid = WEBSOCKET_TEST_KID;

		const uid = "unauthorized-user";
		const now = Math.floor(Date.now() / 1000);

		const token = await new SignJWT({ auth_time: now })
			.setProtectedHeader({ alg: "RS256", kid })
			.setIssuer("https://securetoken.google.com/comic-messenger")
			.setAudience("comic-messenger")
			.setSubject(uid)
			.setIssuedAt(now)
			.setExpirationTime(now + 3600)
			.sign(privateKey);

		const jwksResponse = {
			keys: [{ ...jwk, kid, alg: "RS256", use: "sig" }],
		};

		const originalFetch = globalThis.fetch;

		vi.stubGlobal(
			"fetch",
			(
				input: Parameters<typeof fetch>[0],
				init?: Parameters<typeof fetch>[1],
			): Promise<Response> => {
				const url =
					typeof input === "string"
						? input
						: input instanceof URL
							? input.href
							: input.url;

				if (url === FIREBASE_JWKS_URL) {
					return Promise.resolve(
						new Response(JSON.stringify(jwksResponse), {
							status: 200,
							headers: { "Content-Type": "application/json" },
						}),
					);
				}

				return originalFetch(input, init);
			},
		);

		const id = env.PRIVATE_CONVERSATION.idFromName("private-auth-non-member");
		const stub = env.PRIVATE_CONVERSATION.get(id);

		let socket: WebSocket | undefined;

		try {
			await runInDurableObject(stub, (_instance, state) => {
				const now = Date.now();

				state.storage.sql.exec(
					`INSERT INTO private_conversation
						(id, creator_uid, created_at)
						VALUES (1, ?, ?)`,
					"existing-member",
					now,
				);

				state.storage.sql.exec(
					`INSERT INTO conversation_members
						(uid, role, joined_seq, joined_at)
						VALUES (?, 'creator', 1, ?)`,
					"existing-member",
					now,
				);
			});

			const response = await stub.fetch("https://comic.test/websocket", {
				headers: { Upgrade: "websocket" },
			});

			socket = response.webSocket ?? undefined;

			if (!socket) {
				throw new Error("WebSocket connection failed");
			}

			socket.accept();

			const closed = new Promise<CloseEvent>((resolve) => {
				socket?.addEventListener("close", resolve, { once: true });
			});

			socket.send(JSON.stringify({ type: "authenticate", token }));

			const event = await closed;

			expect(event.code).toBe(1008);
			expect(event.reason).toBe("Not a conversation member");
		} finally {
			socket?.close();
			vi.unstubAllGlobals();
		}
	});
	it("saves an authenticated message in SQLite", async () => {
		const { privateKey, publicKey } = await websocketTestKeyPair;
		const jwk = await exportJWK(publicKey);

		const token = await new SignJWT({
			auth_time: Math.floor(Date.now() / 1000),
		})
			.setProtectedHeader({ alg: "RS256", kid: WEBSOCKET_TEST_KID })
			.setSubject("message-sender-test")
			.setIssuer("https://securetoken.google.com/comic-messenger")
			.setAudience("comic-messenger")
			.setIssuedAt()
			.setExpirationTime("1h")
			.sign(privateKey);
		const recipientToken = await new SignJWT({
			auth_time: Math.floor(Date.now() / 1000),
		})
			.setProtectedHeader({ alg: "RS256", kid: WEBSOCKET_TEST_KID })
			.setSubject("message-recipient-test")
			.setIssuer("https://securetoken.google.com/comic-messenger")
			.setAudience("comic-messenger")
			.setIssuedAt()
			.setExpirationTime("1h")
			.sign(privateKey);

		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				Response.json({
					keys: [{ ...jwk, kid: WEBSOCKET_TEST_KID, alg: "RS256", use: "sig" }],
				}),
			),
		);

		const id = env.PRIVATE_CONVERSATION.idFromName(
			"private-message-persistence",
		);
		const stub = env.PRIVATE_CONVERSATION.get(id);

		await runInDurableObject(stub, async (_instance, state) => {
			const sql = state.storage.sql;
			sql.exec(
				"INSERT INTO private_conversation (id, creator_uid, created_at) VALUES (1, ?, ?)",
				"message-sender-test",
				Date.now(),
			);
			sql.exec(
				"INSERT INTO conversation_members (uid, role, joined_seq, joined_at) VALUES (?, 'creator', 1, ?)",
				"message-sender-test",
				Date.now(),
			);
			sql.exec(
				"INSERT INTO conversation_members (uid, role, joined_seq, joined_at) VALUES (?, 'member', 1, ?)",
				"message-recipient-test",
				Date.now(),
			);
		});

		let socket: WebSocket | undefined;
		let recipientSocket: WebSocket | undefined;
		try {
			const response = await stub.fetch("https://comic.test/websocket", {
				headers: { Upgrade: "websocket" },
			});

			socket = response.webSocket ?? undefined;

			if (!socket) {
				throw new Error("WebSocket connection failed");
			}

			socket.accept();
			const recipientResponse = await stub.fetch(
				"https://comic.test/websocket",
				{
					headers: { Upgrade: "websocket" },
				},
			);

			recipientSocket = recipientResponse.webSocket ?? undefined;

			if (!recipientSocket) {
				throw new Error("Recipient WebSocket connection failed");
			}

			recipientSocket.accept();
			const authenticated = new Promise((resolve) => {
				socket?.addEventListener(
					"message",
					(event) => resolve(JSON.parse(String(event.data))),
					{ once: true },
				);
			});

			socket.send(JSON.stringify({ type: "authenticate", token }));

			expect(await authenticated).toEqual({ type: "authenticated" });
			const recipientAuthenticated = new Promise((resolve) => {
				recipientSocket?.addEventListener(
					"message",
					(event) => resolve(JSON.parse(String(event.data))),
					{ once: true },
				);
			});

			recipientSocket.send(
				JSON.stringify({ type: "authenticate", token: recipientToken }),
			);

			expect(await recipientAuthenticated).toEqual({ type: "authenticated" });
			const delivered = new Promise((resolve) => {
				socket?.addEventListener(
					"message",
					(event) => resolve(JSON.parse(String(event.data))),
					{ once: true },
				);
			});
			const recipientDelivered = new Promise((resolve) => {
				recipientSocket?.addEventListener(
					"message",
					(event) => resolve(JSON.parse(String(event.data))),
					{ once: true },
				);
			});
			socket.send(
				JSON.stringify({
					type: "send_message",
					clientMessageId: "message-test-001",
					text: "Bonjour depuis Comic Messenger !",
				}),
			);

			const serverMessage = (await delivered) as {
				type: string;
				messageId: string;
				senderId: string;
				text: string;
			};

			expect(serverMessage).toMatchObject({
				type: "message",
				messageId: "message-test-001",
				senderId: "message-sender-test",
				text: "Bonjour depuis Comic Messenger !",
			});
			const recipientMessage = (await recipientDelivered) as {
				type: string;
				messageId: string;
				senderId: string;
				text: string;
			};

			expect(recipientMessage).toMatchObject({
				type: "message",
				messageId: "message-test-001",
				senderId: "message-sender-test",
				text: "Bonjour depuis Comic Messenger !",
			});
			const duplicateResponse = new Promise((resolve) => {
				socket?.addEventListener(
					"message",
					(event) => resolve(JSON.parse(String(event.data))),
					{ once: true },
				);
			});

			socket.send(
				JSON.stringify({
					type: "send_message",
					clientMessageId: "message-test-001",
					text: "Bonjour depuis Comic Messenger !",
				}),
			);

			expect(await duplicateResponse).toEqual({
				type: "message_duplicate",
				messageId: "message-test-001",
			});
			const conflictingDuplicate = new Promise((resolve) => {
				socket?.addEventListener(
					"message",
					(event) => resolve(JSON.parse(String(event.data))),
					{ once: true },
				);
			});

			socket.send(
				JSON.stringify({
					type: "send_message",
					clientMessageId: "message-test-001",
					text: "Ce texte est différent !",
				}),
			);

			expect(await conflictingDuplicate).toEqual({
				type: "message_duplicate",
				messageId: "message-test-001",
			});
			const historyResponse = new Promise((resolve) => {
				socket?.addEventListener(
					"message",
					(event) => resolve(JSON.parse(String(event.data))),
					{ once: true },
				);
			});
			socket.send(JSON.stringify({ type: "request_history" }));

			expect(await historyResponse).toEqual({
				type: "history",
				messages: [
					{
						type: "message",
						seq: 1,
						messageId: "message-test-001",
						senderId: "message-sender-test",
						text: "Bonjour depuis Comic Messenger !",
						createdAt: expect.any(Number),
					},
				],
				hasMore: false,
			});

			const savedMessages = await runInDurableObject(stub, (_instance, state) =>
				state.storage.sql
					.exec(
						"SELECT seq, sender_uid, text, client_message_id FROM conversation_messages",
					)
					.toArray(),
			);

			expect(savedMessages).toHaveLength(1);
			expect(savedMessages[0]).toMatchObject({
				sender_uid: "message-sender-test",
				text: "Bonjour depuis Comic Messenger !",
				client_message_id: "message-test-001",
			});
		} finally {
			socket?.close();
			recipientSocket?.close();
			vi.unstubAllGlobals();
		}
	});
	it("closes the episode after the last participant leaves and creates private album copies", async () => {
		const { privateKey, publicKey } = await websocketTestKeyPair;
		const jwk = await exportJWK(publicKey);
		const uid = "episode-owner-test";
		const token = await new SignJWT({
			auth_time: Math.floor(Date.now() / 1000),
		})
			.setProtectedHeader({ alg: "RS256", kid: WEBSOCKET_TEST_KID })
			.setSubject(uid)
			.setIssuer("https://securetoken.google.com/comic-messenger")
			.setAudience("comic-messenger")
			.setIssuedAt()
			.setExpirationTime("1h")
			.sign(privateKey);

		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				Response.json({
					keys: [{ ...jwk, kid: WEBSOCKET_TEST_KID, alg: "RS256", use: "sig" }],
				}),
			),
		);

		const stub = env.PRIVATE_CONVERSATION.getByName(
			"private-episode-close-album",
		);
		await runInDurableObject(stub, (_instance, state) => {
			const sql = state.storage.sql;
			const now = Date.now();
			sql.exec(
				"INSERT INTO private_conversation (id, creator_uid, created_at) VALUES (1, ?, ?)",
				uid,
				now,
			);
			sql.exec(
				"INSERT INTO conversation_members (uid, role, joined_seq, joined_at) VALUES (?, 'creator', 1, ?)",
				uid,
				now,
			);
			sql.exec(
				"INSERT INTO conversation_members (uid, role, joined_seq, joined_at) VALUES ('episode-member-test', 'member', 1, ?)",
				now,
			);
			sql.exec(
				"INSERT INTO conversation_members (uid, role, joined_seq, joined_at) VALUES ('late-member-test', 'member', 2, ?)",
				now,
			);
			sql.exec(
				"INSERT INTO conversation_episodes (started_at, last_message_at) VALUES (?, ?)",
				now,
				now,
			);
			sql.exec(
				"INSERT INTO conversation_messages (episode_id, sender_uid, text, created_at, client_message_id) VALUES (1, ?, 'episode message', ?, 'episode-message-1')",
				uid,
				now,
			);
		});

		let socket: WebSocket | undefined;
		try {
			const response = await stub.fetch("https://comic.test/websocket", {
				headers: { Upgrade: "websocket" },
			});
			socket = response.webSocket ?? undefined;
			if (!socket) throw new Error("WebSocket connection failed");
			socket.accept();

			const authenticated = new Promise<void>((resolve, reject) => {
				socket?.addEventListener(
					"message",
					(event) => {
						const message = JSON.parse(String(event.data)) as { type: string };
						if (message.type === "authenticated") resolve();
						else reject(new Error("Unexpected authentication response"));
					},
					{ once: true },
				);
			});
			socket.send(JSON.stringify({ type: "authenticate", token }));
			await authenticated;

			// Simulate the participant leaving; schedule the grace-period alarm directly
			// so this test focuses on the alarm's episode-closing behavior.
			socket.close(1000, "Participant left");

			await runInDurableObject(stub, async (_instance, state) => {
				await state.storage.put("episodeCloseAt", Date.now() - 1);
				await state.storage.setAlarm(Date.now() - 1);
			});
			await runInDurableObject(stub, async (instance) => {
				await (instance as unknown as { alarm(): Promise<void> }).alarm();
			});

			const result = await runInDurableObject(stub, (_instance, state) => {
				const episode = state.storage.sql
					.exec<{ closed_at: number | null; album_expires_at: number | null }>(
						"SELECT closed_at, album_expires_at FROM conversation_episodes WHERE id = 1",
					)
					.one();
				const copies = state.storage.sql
					.exec<{ membership_id: number; expires_at: number }>(
						"SELECT membership_id, expires_at FROM conversation_album_copies ORDER BY membership_id",
					)
					.toArray();
				return { episode, copies };
			});

			const closedAt = result.episode.closed_at;
			if (closedAt === null) throw new Error("Episode was not closed");
			expect(closedAt).toEqual(expect.any(Number));
			expect(result.episode.album_expires_at).toBe(
				closedAt + 7 * 24 * 60 * 60 * 1000,
			);
			expect(result.copies).toHaveLength(2);
			// The late member joined at sequence 2 and must not receive this sequence-1 episode.
			expect(result.copies.map((copy) => copy.membership_id)).toEqual([1, 2]);
			expect(result.copies[0]?.expires_at).toBe(
				result.episode.album_expires_at,
			);
			expect(result.copies[1]?.expires_at).toBe(
				result.episode.album_expires_at,
			);
		} finally {
			socket?.close();
			vi.unstubAllGlobals();
		}
	});

	it("keeps an episode open when a participant returns during the grace period", async () => {
		const uid = "episode-reconnect-test";
		const token = await authenticateTestUser(uid);
		const stub = env.PRIVATE_CONVERSATION.getByName(
			"private-episode-reconnect",
		);
		await runInDurableObject(stub, (_instance, state) => {
			const now = Date.now();
			const sql = state.storage.sql;
			sql.exec(
				"INSERT INTO private_conversation (id, creator_uid, created_at) VALUES (1, ?, ?)",
				uid,
				now,
			);
			sql.exec(
				"INSERT INTO conversation_members (uid, role, joined_seq, joined_at) VALUES (?, 'creator', 1, ?)",
				uid,
				now,
			);
			sql.exec(
				"INSERT INTO conversation_episodes (started_at, last_message_at) VALUES (?, ?)",
				now,
				now,
			);
			sql.exec(
				"INSERT INTO conversation_messages (episode_id, sender_uid, text, created_at, client_message_id) VALUES (1, ?, 'still here', ?, 'reconnect-message')",
				uid,
				now,
			);
		});
		let socket: WebSocket | undefined;
		try {
			await runInDurableObject(stub, async (_instance, state) => {
				await state.storage.put("episodeCloseAt", Date.now() + 30_000);
			});
			const response = await stub.fetch("https://comic.test/websocket", {
				headers: { Upgrade: "websocket" },
			});
			socket = response.webSocket ?? undefined;
			if (!socket) throw new Error("WebSocket connection failed");
			socket.accept();
			const authenticated = new Promise<void>((resolve, reject) => {
				socket?.addEventListener(
					"message",
					(event) => {
						const message = JSON.parse(String(event.data)) as { type: string };
						if (message.type === "authenticated") resolve();
						else reject(new Error("Unexpected authentication response"));
					},
					{ once: true },
				);
			});
			socket.send(JSON.stringify({ type: "authenticate", token }));
			await authenticated;
			const state = await runInDurableObject(
				stub,
				async (_instance, state) => ({
					episode: state.storage.sql
						.exec<{ closed_at: number | null }>(
							"SELECT closed_at FROM conversation_episodes WHERE id = 1",
						)
						.one(),
					closeAt: await state.storage.get<number>("episodeCloseAt"),
				}),
			);
			expect(state.episode.closed_at).toBeNull();
			expect(state.closeAt).toBeUndefined();
		} finally {
			socket?.close();
			vi.unstubAllGlobals();
		}
	});

	it("closes an overdue episode before accepting a returning participant", async () => {
		const uid = "episode-overdue-reconnect-test";
		const token = await authenticateTestUser(uid);
		const stub = env.PRIVATE_CONVERSATION.getByName(
			"private-episode-overdue-reconnect",
		);
		await runInDurableObject(stub, async (_instance, state) => {
			const now = Date.now();
			const sql = state.storage.sql;
			sql.exec(
				"INSERT INTO private_conversation (id, creator_uid, created_at) VALUES (1, ?, ?)",
				uid,
				now,
			);
			sql.exec(
				"INSERT INTO conversation_members (uid, role, joined_seq, joined_at) VALUES (?, 'creator', 1, ?)",
				uid,
				now,
			);
			sql.exec(
				"INSERT INTO conversation_episodes (started_at, last_message_at) VALUES (?, ?)",
				now,
				now,
			);
			sql.exec(
				"INSERT INTO conversation_messages (episode_id, sender_uid, text, created_at, client_message_id) VALUES (1, ?, 'closed before return', ?, 'overdue-message')",
				uid,
				now,
			);
			await state.storage.put("episodeCloseAt", now - 1);
		});
		let socket: WebSocket | undefined;
		try {
			const response = await stub.fetch("https://comic.test/websocket", {
				headers: { Upgrade: "websocket" },
			});
			socket = response.webSocket ?? undefined;
			if (!socket) throw new Error("WebSocket connection failed");
			socket.accept();
			const authenticated = new Promise<void>((resolve, reject) => {
				socket?.addEventListener(
					"message",
					(event) => {
						const message = JSON.parse(String(event.data)) as { type: string };
						if (message.type === "authenticated") resolve();
						else reject(new Error("Unexpected authentication response"));
					},
					{ once: true },
				);
			});
			socket.send(JSON.stringify({ type: "authenticate", token }));
			await authenticated;
			const state = await runInDurableObject(
				stub,
				async (_instance, state) => ({
					episode: state.storage.sql
						.exec<{ closed_at: number | null }>(
							"SELECT closed_at FROM conversation_episodes WHERE id = 1",
						)
						.one(),
					closeAt: await state.storage.get<number>("episodeCloseAt"),
				}),
			);
			expect(state.episode.closed_at).toEqual(expect.any(Number));
			expect(state.closeAt).toBeUndefined();
		} finally {
			socket?.close();
			vi.unstubAllGlobals();
		}
	});

	it("marks expired personal album copies as deleted", async () => {
		const stub = env.PRIVATE_CONVERSATION.getByName("private-album-expiry");
		await runInDurableObject(stub, (_instance, state) => {
			const sql = state.storage.sql;
			const now = Date.now();
			sql.exec(
				"INSERT INTO private_conversation (id, creator_uid, created_at) VALUES (1, 'album-owner', ?)",
				now,
			);
			sql.exec(
				"INSERT INTO conversation_members (uid, role, joined_seq, joined_at) VALUES ('album-owner', 'creator', 1, ?)",
				now,
			);
			sql.exec(
				"INSERT INTO conversation_episodes (started_at, last_message_at, closed_at, album_expires_at) VALUES (?, ?, ?, ?)",
				now - 100,
				now - 100,
				now - 100,
				now - 1,
			);
			sql.exec(
				"INSERT INTO conversation_album_copies (membership_id, episode_id, expires_at) VALUES (1, 1, ?)",
				now - 1,
			);
		});
		await runInDurableObject(stub, async (instance) => {
			await (instance as unknown as { alarm(): Promise<void> }).alarm();
		});
		const copy = await runInDurableObject(stub, (_instance, state) =>
			state.storage.sql
				.exec<{ deleted_at: number | null }>(
					"SELECT deleted_at FROM conversation_album_copies WHERE id = 1",
				)
				.one(),
		);
		expect(copy.deleted_at).toEqual(expect.any(Number));
	});
});
