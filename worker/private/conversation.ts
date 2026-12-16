import { DurableObject } from "cloudflare:workers";
import { verifyFirebaseIdToken } from "../firebaseAuth.js";
import { applyPrivateMigrations } from "./migrations.js";

interface PrivateSocketState {
	authenticated: boolean;
	uid?: string;
	authDeadline?: number;
}

const EPISODE_CLOSE_GRACE_MS = 30_000;
const ALBUM_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const EPISODE_CLOSE_ALARM_KEY = "episodeCloseAt";

interface AuthenticationMessage {
	type: "authenticate";
	token: string;
}
interface SendPrivateMessage {
	type: "send_message";
	clientMessageId: string;
	text: string;
}

interface RequestPrivateHistory {
	type: "request_history";
	beforeSeq?: number;
	limit?: number;
}

type PrivateClientAction = SendPrivateMessage | RequestPrivateHistory;

function parsePrivateClientAction(
	raw: string | ArrayBuffer,
): PrivateClientAction | null {
	if (typeof raw !== "string" || raw.length > 12_000) return null;

	try {
		const value: unknown = JSON.parse(raw);
		if (typeof value !== "object" || value === null || !("type" in value)) {
			return null;
		}

		if (value.type === "request_history") {
			if (
				("beforeSeq" in value &&
					(value.beforeSeq === null ||
						typeof value.beforeSeq !== "number" ||
						!Number.isSafeInteger(value.beforeSeq) ||
						value.beforeSeq < 1)) ||
				("limit" in value &&
					(value.limit === null ||
						typeof value.limit !== "number" ||
						!Number.isSafeInteger(value.limit) ||
						value.limit < 1))
			) {
				return null;
			}
			return {
				type: "request_history",
				...("beforeSeq" in value
					? { beforeSeq: value.beforeSeq as number }
					: {}),
				...("limit" in value ? { limit: value.limit as number } : {}),
			};
		}

		return parseSendPrivateMessage(raw);
	} catch {
		return null;
	}
}

function parseSendPrivateMessage(
	raw: string | ArrayBuffer,
): SendPrivateMessage | null {
	if (typeof raw !== "string" || raw.length > 12_000) {
		return null;
	}

	try {
		const value: unknown = JSON.parse(raw);

		if (typeof value !== "object" || value === null) {
			return null;
		}

		if (
			!("type" in value) ||
			value.type !== "send_message" ||
			!("clientMessageId" in value) ||
			typeof value.clientMessageId !== "string" ||
			value.clientMessageId.length === 0 ||
			value.clientMessageId.length > 128 ||
			!("text" in value) ||
			typeof value.text !== "string" ||
			value.text.trim().length === 0 ||
			value.text.length > 4000
		) {
			return null;
		}

		return {
			type: "send_message",
			clientMessageId: value.clientMessageId,
			text: value.text,
		};
	} catch {
		return null;
	}
}

interface CreateConversationRequest {
	creatorUid: string;
}

function parseAuthenticationMessage(
	raw: string | ArrayBuffer,
): AuthenticationMessage | null {
	if (typeof raw !== "string" || raw.length > 12_000) return null;

	try {
		const value: unknown = JSON.parse(raw);

		if (
			typeof value !== "object" ||
			value === null ||
			!("type" in value) ||
			value.type !== "authenticate" ||
			!("token" in value) ||
			typeof value.token !== "string" ||
			value.token.length === 0
		) {
			return null;
		}

		return { type: "authenticate", token: value.token };
	} catch {
		return null;
	}
}

export class PrivateConversationDO extends DurableObject<Env> {
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);

		ctx.blockConcurrencyWhile(async () => {
			applyPrivateMigrations(this.ctx.storage);
		});
	}

	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);

		// This internal endpoint is called by the Worker after Firebase verification.
		if (url.pathname === "/internal/create" && request.method === "POST") {
			return this.createConversation(request);
		}

		if (
			url.pathname === "/internal/share-links/authorize" &&
			request.method === "POST"
		) {
			return this.authorizeShareLink(request);
		}

		if (
			url.pathname === "/internal/invitations/authorize" &&
			request.method === "POST"
		) {
			return this.authorizeInvitation(request);
		}

		if (
			url.pathname === "/internal/members/join" &&
			request.method === "POST"
		) {
			return this.joinMember(request);
		}

		if (url.pathname !== "/websocket") {
			return new Response("Not found", { status: 404 });
		}

		if (request.headers.get("Upgrade") !== "websocket") {
			return new Response("Expected a WebSocket upgrade", {
				status: 426,
			});
		}

		const pair = new WebSocketPair();
		this.ctx.acceptWebSocket(pair[1]);
		const authDeadline = Date.now() + 15_000;

		pair[1].serializeAttachment({
			authenticated: false,
			authDeadline,
		});

		await this.scheduleNextAlarm();

		return new Response(null, {
			status: 101,
			webSocket: pair[0],
		});
	}

	private async createConversation(request: Request): Promise<Response> {
		let body: CreateConversationRequest;

		try {
			body = (await request.json()) as CreateConversationRequest;
		} catch {
			return Response.json({ error: "Invalid JSON" }, { status: 400 });
		}

		if (
			typeof body.creatorUid !== "string" ||
			body.creatorUid.length === 0 ||
			body.creatorUid.length > 128
		) {
			return Response.json({ error: "Invalid creator" }, { status: 400 });
		}

		const existing = this.ctx.storage.sql
			.exec("SELECT id FROM private_conversation WHERE id = 1")
			.toArray();

		if (existing.length > 0) {
			return Response.json(
				{ error: "Conversation already exists" },
				{ status: 409 },
			);
		}

		const now = Date.now();

		this.ctx.storage.transactionSync(() => {
			this.ctx.storage.sql.exec(
				"INSERT INTO private_conversation (id, creator_uid, created_at) VALUES (1, ?, ?)",
				body.creatorUid,
				now,
			);

			this.ctx.storage.sql.exec(
				`INSERT INTO conversation_members
					(uid, role, joined_seq, joined_at)
					VALUES (?, 'creator', 1, ?)`,
				body.creatorUid,
				now,
			);
		});

		return Response.json({ created: true }, { status: 201 });
	}

	private async authorizeShareLink(request: Request): Promise<Response> {
		let body: { creatorUid?: unknown };
		try {
			body = (await request.json()) as typeof body;
		} catch {
			return Response.json({ error: "Invalid JSON" }, { status: 400 });
		}
		if (
			typeof body.creatorUid !== "string" ||
			body.creatorUid.length === 0 ||
			body.creatorUid.length > 128
		)
			return Response.json({ error: "Invalid creator" }, { status: 400 });
		const member = this.ctx.storage.sql
			.exec(
				"SELECT id FROM conversation_members WHERE uid = ? AND left_seq IS NULL LIMIT 1",
				body.creatorUid,
			)
			.toArray()[0];
		return member
			? Response.json({ authorized: true })
			: Response.json({ error: "Not a conversation member" }, { status: 403 });
	}

	private async authorizeInvitation(request: Request): Promise<Response> {
		let body: { inviterUid?: unknown; inviteeUid?: unknown };
		try {
			body = (await request.json()) as typeof body;
		} catch {
			return Response.json({ error: "Invalid JSON" }, { status: 400 });
		}
		if (
			typeof body.inviterUid !== "string" ||
			body.inviterUid.length === 0 ||
			typeof body.inviteeUid !== "string" ||
			body.inviteeUid.length === 0
		) {
			return Response.json({ error: "Invalid invitation" }, { status: 400 });
		}
		const sql = this.ctx.storage.sql;
		const conversation = sql
			.exec("SELECT id FROM private_conversation WHERE id = 1")
			.toArray()[0];
		if (!conversation)
			return Response.json(
				{ error: "Conversation not found" },
				{ status: 404 },
			);
		const inviter = sql
			.exec(
				"SELECT id FROM conversation_members WHERE uid = ? AND left_seq IS NULL LIMIT 1",
				body.inviterUid,
			)
			.toArray()[0];
		if (!inviter)
			return Response.json(
				{ error: "Not a conversation member" },
				{ status: 403 },
			);
		const invitee = sql
			.exec(
				"SELECT id FROM conversation_members WHERE uid = ? AND left_seq IS NULL LIMIT 1",
				body.inviteeUid,
			)
			.toArray()[0];
		if (invitee)
			return Response.json(
				{ error: "User is already a member" },
				{ status: 409 },
			);
		return Response.json({ authorized: true });
	}

	private async joinMember(request: Request): Promise<Response> {
		let body: { uid?: unknown };
		try {
			body = (await request.json()) as typeof body;
		} catch {
			return Response.json({ error: "Invalid JSON" }, { status: 400 });
		}
		if (
			typeof body.uid !== "string" ||
			body.uid.length === 0 ||
			body.uid.length > 128
		) {
			return Response.json({ error: "Invalid user" }, { status: 400 });
		}
		const sql = this.ctx.storage.sql;
		const conversation = sql
			.exec("SELECT id FROM private_conversation WHERE id = 1")
			.toArray()[0];
		if (!conversation)
			return Response.json(
				{ error: "Conversation not found" },
				{ status: 404 },
			);
		const existing = sql
			.exec(
				"SELECT id FROM conversation_members WHERE uid = ? AND left_seq IS NULL LIMIT 1",
				body.uid,
			)
			.toArray()[0];
		if (existing) return Response.json({ joined: true, alreadyMember: true });
		const joinedAt = Date.now();
		const joinedSeq = sql
			.exec<{ seq: number }>(
				"SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM conversation_messages",
			)
			.one().seq;
		sql.exec(
			"INSERT INTO conversation_members (uid, role, joined_seq, joined_at) VALUES (?, 'member', ?, ?)",
			body.uid,
			joinedSeq,
			joinedAt,
		);
		return Response.json({ joined: true, joinedSeq }, { status: 201 });
	}

	async alarm(): Promise<void> {
		const now = Date.now();

		for (const ws of this.ctx.getWebSockets()) {
			const state = ws.deserializeAttachment() as PrivateSocketState;
			if (state.authenticated) continue;

			if ((state.authDeadline ?? 0) <= now) {
				ws.close(1008, "Authentication timeout");
			}
		}

		const closeAt = await this.ctx.storage.get<number>(EPISODE_CLOSE_ALARM_KEY);
		if (closeAt !== undefined && closeAt <= now) {
			if (!this.hasAuthenticatedSockets()) {
				this.closeCurrentEpisode();
			}
			await this.ctx.storage.delete(EPISODE_CLOSE_ALARM_KEY);
		}

		// Album copies are retained independently and become unavailable at expiry.
		this.ctx.storage.sql.exec(
			`UPDATE conversation_album_copies
			 SET deleted_at = ?
			 WHERE deleted_at IS NULL AND expires_at <= ?`,
			now,
			now,
		);

		await this.scheduleNextAlarm();
	}

	async webSocketClose(ws: WebSocket): Promise<void> {
		const state = ws.deserializeAttachment() as PrivateSocketState;
		if (!state.authenticated) {
			await this.scheduleNextAlarm();
			return;
		}

		if (!this.hasAuthenticatedSockets()) {
			const openEpisode = this.ctx.storage.sql
				.exec(
					"SELECT id FROM conversation_episodes WHERE closed_at IS NULL LIMIT 1",
				)
				.toArray()[0];
			if (openEpisode) {
				const existing = await this.ctx.storage.get<number>(
					EPISODE_CLOSE_ALARM_KEY,
				);
				if (existing === undefined) {
					await this.ctx.storage.put(
						EPISODE_CLOSE_ALARM_KEY,
						Date.now() + EPISODE_CLOSE_GRACE_MS,
					);
				}
			}
		}

		await this.scheduleNextAlarm();
	}

	async webSocketError(ws: WebSocket): Promise<void> {
		await this.webSocketClose(ws);
	}

	private hasAuthenticatedSockets(): boolean {
		return this.ctx.getWebSockets().some((socket) => {
			const state = socket.deserializeAttachment() as PrivateSocketState;
			return (
				state.authenticated && socket.readyState === WebSocket.READY_STATE_OPEN
			);
		});
	}

	private async scheduleNextAlarm(): Promise<void> {
		let nextDeadline: number | undefined;
		for (const ws of this.ctx.getWebSockets()) {
			const state = ws.deserializeAttachment() as PrivateSocketState;
			if (state.authenticated) continue;
			const deadline = state.authDeadline ?? 0;
			if (nextDeadline === undefined || deadline < nextDeadline) {
				nextDeadline = deadline;
			}
		}

		const closeAt = await this.ctx.storage.get<number>(EPISODE_CLOSE_ALARM_KEY);
		if (
			closeAt !== undefined &&
			(nextDeadline === undefined || closeAt < nextDeadline)
		) {
			nextDeadline = closeAt;
		}

		const nextAlbumExpiry = this.ctx.storage.sql
			.exec<{ expires_at: number | null }>(
				`SELECT MIN(expires_at) AS expires_at
				 FROM conversation_album_copies
				 WHERE deleted_at IS NULL`,
			)
			.one().expires_at;
		if (
			nextAlbumExpiry !== null &&
			(nextDeadline === undefined || nextAlbumExpiry < nextDeadline)
		) {
			nextDeadline = nextAlbumExpiry;
		}

		if (nextDeadline === undefined) {
			await this.ctx.storage.deleteAlarm();
		} else {
			// Durable Object alarms must be scheduled at or after the current time.
			await this.ctx.storage.setAlarm(
				Math.max(Date.now() + 1_000, nextDeadline),
			);
		}
	}

	private closeCurrentEpisode(): void {
		const sql = this.ctx.storage.sql;
		const now = Date.now();
		this.ctx.storage.transactionSync(() => {
			const episode = sql
				.exec<{ id: number }>(
					"SELECT id FROM conversation_episodes WHERE closed_at IS NULL ORDER BY id DESC LIMIT 1",
				)
				.toArray()[0];
			if (!episode) return;

			const range = sql
				.exec<{ first_seq: number | null; last_seq: number | null }>(
					"SELECT MIN(seq) AS first_seq, MAX(seq) AS last_seq FROM conversation_messages WHERE episode_id = ?",
					episode.id,
				)
				.one();
			if (range.first_seq === null || range.last_seq === null) return;

			const expiresAt = now + ALBUM_RETENTION_MS;
			sql.exec(
				"UPDATE conversation_episodes SET closed_at = ?, album_expires_at = ? WHERE id = ? AND closed_at IS NULL",
				now,
				expiresAt,
				episode.id,
			);
			sql.exec(
				`INSERT OR IGNORE INTO conversation_album_copies
					(membership_id, episode_id, expires_at)
					SELECT id, ?, ?
					FROM conversation_members
					WHERE joined_seq <= ?
						AND (left_seq IS NULL OR left_seq >= ?)`,
				episode.id,
				expiresAt,
				range.last_seq,
				range.first_seq,
			);
		});
	}

	async webSocketMessage(
		ws: WebSocket,
		raw: string | ArrayBuffer,
	): Promise<void> {
		const state = ws.deserializeAttachment() as PrivateSocketState;

		if (!state.authenticated && Date.now() > (state.authDeadline ?? 0)) {
			ws.close(1008, "Authentication timeout");
			return;
		}

		if (state.authenticated) {
			if (!state.uid) {
				ws.close(1008, "Invalid socket identity");
				return;
			}

			const action = parsePrivateClientAction(raw);

			if (!action) {
				ws.send(
					JSON.stringify({
						type: "error",
						code: "invalid_message",
						message: "Invalid message format",
					}),
				);
				return;
			}

			try {
				const sql = this.ctx.storage.sql;
				if (action.type === "request_history") {
					const membership = sql
						.exec<{ joined_seq: number; left_seq: number | null }>(
							`SELECT joined_seq, left_seq
							 FROM conversation_members
							 WHERE uid = ? AND left_seq IS NULL
							 ORDER BY id DESC
							 LIMIT 1`,
							state.uid,
						)
						.toArray()[0];

					if (!membership) {
						ws.close(1008, "Not a conversation member");
						return;
					}

					const limit = Math.min(action.limit ?? 50, 100);
					const beforeSeq = action.beforeSeq ?? Number.MAX_SAFE_INTEGER;
					const rows = sql
						.exec<{
							seq: number;
							sender_uid: string;
							text: string;
							created_at: number;
							client_message_id: string;
						}>(
							`SELECT seq, sender_uid, text, created_at, client_message_id
							 FROM conversation_messages
							 WHERE seq >= ? AND seq < ?
							 ORDER BY seq DESC
							 LIMIT ?`,
							membership.joined_seq,
							beforeSeq,
							limit + 1,
						)
						.toArray();
					const hasMore = rows.length > limit;
					const messages = rows
						.slice(0, limit)
						.reverse()
						.map((row) => ({
							type: "message" as const,
							seq: row.seq,
							messageId: row.client_message_id,
							senderId: row.sender_uid,
							text: row.text,
							createdAt: row.created_at,
						}));
					ws.send(JSON.stringify({ type: "history", messages, hasMore }));
					return;
				}

				const message = action;

				const membership = sql
					.exec<{ id: number; joined_seq: number }>(
						`SELECT id, joined_seq
					 FROM conversation_members
					 WHERE uid = ? AND left_seq IS NULL
					 LIMIT 1`,
						state.uid,
					)
					.toArray()[0];

				if (!membership) {
					ws.close(1008, "Not a conversation member");
					return;
				}
				const savedMessageResult = this.ctx.storage.transactionSync(() => {
					const existing = sql
						.exec<{
							seq: number;
							episode_id: number;
							text: string;
							created_at: number;
							client_message_id: string;
						}>(
							`SELECT seq, episode_id, text, created_at, client_message_id
			 FROM conversation_messages
			 WHERE sender_uid = ? AND client_message_id = ?
			 LIMIT 1`,
							state.uid,
							message.clientMessageId,
						)
						.toArray()[0];

					if (existing) {
						return { saved: existing, duplicate: true };
					}

					let episode = sql
						.exec<{ id: number }>(
							`SELECT id
			 FROM conversation_episodes
			 WHERE closed_at IS NULL
			 ORDER BY id DESC
			 LIMIT 1`,
						)
						.toArray()[0];

					const now = Date.now();

					if (!episode) {
						sql.exec(
							`INSERT INTO conversation_episodes
			 (started_at, last_message_at)
			 VALUES (?, ?)`,
							now,
							now,
						);

						episode = sql
							.exec<{ id: number }>("SELECT last_insert_rowid() AS id")
							.one();
					}

					sql.exec(
						`INSERT INTO conversation_messages
		 (episode_id, sender_uid, text, created_at, client_message_id)
		 VALUES (?, ?, ?, ?, ?)`,
						episode.id,
						state.uid,
						message.text,
						now,
						message.clientMessageId,
					);

					sql.exec(
						`UPDATE conversation_episodes
		 SET last_message_at = ?
		 WHERE id = ?`,
						now,
						episode.id,
					);

					const saved = sql
						.exec<{
							seq: number;
							episode_id: number;
							text: string;
							created_at: number;
							client_message_id: string;
						}>(
							`SELECT seq, episode_id, text, created_at, client_message_id
			 FROM conversation_messages
			 WHERE sender_uid = ? AND client_message_id = ?
			 LIMIT 1`,
							state.uid,
							message.clientMessageId,
						)
						.one();

					return { saved, duplicate: false };
				});

				const savedMessage = savedMessageResult.saved;
				const wasAlreadySaved = savedMessageResult.duplicate;
				if (!savedMessage) {
					ws.send(
						JSON.stringify({
							type: "error",
							code: "message_save_failed",
							message: "Unable to save message",
						}),
					);
					return;
				}
				const outgoing = JSON.stringify({
					type: "message",
					seq: savedMessage.seq,
					messageId: savedMessage.client_message_id,
					senderId: state.uid,
					text: savedMessage.text,
					createdAt: savedMessage.created_at,
				});

				if (wasAlreadySaved) {
					ws.send(
						JSON.stringify({
							type: "message_duplicate",
							messageId: savedMessage.client_message_id,
						}),
					);
					return;
				}
				// Broadcast only to connected members who may access this message.
				for (const recipient of this.ctx.getWebSockets()) {
					if (recipient.readyState !== WebSocket.READY_STATE_OPEN) {
						continue;
					}

					const recipientState =
						recipient.deserializeAttachment() as PrivateSocketState;

					if (!recipientState.authenticated || !recipientState.uid) {
						continue;
					}

					const recipientMembership = sql
						.exec<{ joined_seq: number }>(
							`SELECT joined_seq
						 FROM conversation_members
						 WHERE uid = ? AND left_seq IS NULL
						 LIMIT 1`,
							recipientState.uid,
						)
						.toArray()[0];

					if (
						recipientMembership &&
						recipientMembership.joined_seq <= savedMessage.seq
					) {
						recipient.send(outgoing);
					}
				}
			} catch {
				ws.send(
					JSON.stringify({
						type: "error",
						code: "message_save_failed",
						message: "Unable to save message",
					}),
				);
			}

			return;
		}

		const authMessage = parseAuthenticationMessage(raw);

		if (!authMessage) {
			ws.close(1008, "Authentication required");
			return;
		}

		try {
			const identity = await verifyFirebaseIdToken(authMessage.token);

			const membership = this.ctx.storage.sql
				.exec(
					`SELECT id
				 FROM conversation_members
				 WHERE uid = ? AND left_seq IS NULL
				 LIMIT 1`,
					identity.uid,
				)
				.toArray();

			if (membership.length === 0) {
				ws.close(1008, "Not a conversation member");
				return;
			}

			// Enforce the deadline even if the platform delivers the alarm late.
			const closeAt = await this.ctx.storage.get<number>(
				EPISODE_CLOSE_ALARM_KEY,
			);
			if (
				closeAt !== undefined &&
				closeAt <= Date.now() &&
				!this.hasAuthenticatedSockets()
			) {
				this.closeCurrentEpisode();
			}

			ws.serializeAttachment({
				authenticated: true,
				uid: identity.uid,
			});

			// A participant returning before the deadline keeps the episode open.
			await this.ctx.storage.delete(EPISODE_CLOSE_ALARM_KEY);
			await this.scheduleNextAlarm();
			ws.send(JSON.stringify({ type: "authenticated" }));
		} catch {
			ws.close(1008, "Authentication failed");
		}
	}
}
