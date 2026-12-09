import { DurableObject } from "cloudflare:workers";

interface RegisterProfileRequest {
	uid: string;
	email: string;
	username: string;
}

const USERNAME_PATTERN = /^[a-z0-9_]{3,20}$/;

function normalizeEmail(value: string): string {
	return value.trim().toLowerCase();
}

function normalizeUsername(value: string): string {
	return value.trim().replace(/^@/, "").toLowerCase();
}

export class UserDirectoryDO extends DurableObject<Env> {
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		ctx.blockConcurrencyWhile(async () => {
			this.ctx.storage.sql.exec(`
				CREATE TABLE IF NOT EXISTS user_profiles (
					uid TEXT PRIMARY KEY,
					email TEXT NOT NULL UNIQUE,
					username TEXT NOT NULL UNIQUE,
					created_at INTEGER NOT NULL,
					updated_at INTEGER NOT NULL
				)
			`);
			this.ctx.storage.sql.exec(
				"CREATE INDEX IF NOT EXISTS idx_user_profiles_username ON user_profiles(username)",
			);
			this.ctx.storage.sql.exec(`
				CREATE TABLE IF NOT EXISTS conversation_invitations (
					id TEXT PRIMARY KEY,
					conversation_id TEXT NOT NULL,
					from_uid TEXT NOT NULL,
					to_uid TEXT NOT NULL,
					status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'declined')),
					created_at INTEGER NOT NULL,
					responded_at INTEGER
				)
			`);
			this.ctx.storage.sql.exec(
				"CREATE INDEX IF NOT EXISTS idx_conversation_invitations_inbox ON conversation_invitations(to_uid, status, created_at)",
			);
			this.ctx.storage.sql.exec(
				"CREATE UNIQUE INDEX IF NOT EXISTS idx_conversation_invitations_pending ON conversation_invitations(conversation_id, to_uid) WHERE status = 'pending'",
			);
			this.ctx.storage.sql.exec(`
				CREATE TABLE IF NOT EXISTS private_share_links (
					token_hash TEXT PRIMARY KEY,
					conversation_id TEXT NOT NULL,
					created_by TEXT NOT NULL,
					created_at INTEGER NOT NULL,
					expires_at INTEGER NOT NULL,
					claimed_by TEXT,
					claimed_at INTEGER,
					revoked_at INTEGER
				)
			`);
			this.ctx.storage.sql.exec(
				"CREATE INDEX IF NOT EXISTS idx_private_share_links_expiry ON private_share_links(expires_at)",
			);
		});
	}

	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);

		if (url.pathname === "/internal/register" && request.method === "POST") {
			return this.register(request);
		}

		if (url.pathname === "/internal/search" && request.method === "GET") {
			return this.search(url);
		}

		if (
			url.pathname === "/internal/lookup-username" &&
			request.method === "GET"
		) {
			return this.lookupUsername(url);
		}

		if (url.pathname === "/internal/share-links" && request.method === "POST") {
			return this.createShareLink(request);
		}

		if (
			url.pathname === "/internal/share-links/preview" &&
			request.method === "GET"
		) {
			return this.previewShareLink(url);
		}

		if (
			url.pathname === "/internal/share-links/claim" &&
			request.method === "POST"
		) {
			return this.claimShareLink(request);
		}

		if (
			url.pathname === "/internal/share-links/revoke" &&
			request.method === "POST"
		) {
			return this.revokeShareLink(request);
		}

		if (url.pathname === "/internal/invitations" && request.method === "POST") {
			return this.createInvitation(request);
		}

		if (url.pathname === "/internal/invitations" && request.method === "GET") {
			return this.listInvitations(url);
		}

		const invitationMatch = url.pathname.match(
			/^\/internal\/invitations\/([A-Za-z0-9_-]{1,128})$/,
		);
		if (invitationMatch?.[1] && request.method === "GET") {
			return this.getInvitation(url, invitationMatch[1]);
		}

		if (
			url.pathname === "/internal/invitations/respond" &&
			request.method === "POST"
		) {
			return this.respondToInvitation(request);
		}

		if (url.pathname === "/internal/profile" && request.method === "GET") {
			const uid = url.searchParams.get("uid");
			if (!uid) {
				return Response.json({ error: "Missing user ID" }, { status: 400 });
			}
			const profile = this.ctx.storage.sql
				.exec<{
					uid: string;
					username: string;
				}>("SELECT uid, username FROM user_profiles WHERE uid = ?", uid)
				.toArray()[0];
			return profile
				? Response.json({ profile })
				: Response.json({ error: "Profile not found" }, { status: 404 });
		}

		return new Response("Not found", { status: 404 });
	}

	private lookupUsername(url: URL): Response {
		const username = normalizeUsername(url.searchParams.get("username") ?? "");
		if (!USERNAME_PATTERN.test(username))
			return Response.json({ error: "Invalid username" }, { status: 400 });
		const profile = this.ctx.storage.sql
			.exec<{ uid: string; username: string }>(
				"SELECT uid, username FROM user_profiles WHERE username = ?",
				username,
			)
			.toArray()[0];
		return Response.json({ user: profile ?? null });
	}

	private async createShareLink(request: Request): Promise<Response> {
		let body: {
			tokenHash?: unknown;
			conversationId?: unknown;
			createdBy?: unknown;
			expiresAt?: unknown;
		};
		try {
			body = (await request.json()) as typeof body;
		} catch {
			return Response.json({ error: "Invalid JSON" }, { status: 400 });
		}
		if (
			typeof body.tokenHash !== "string" ||
			!/^[a-f0-9]{64}$/.test(body.tokenHash) ||
			typeof body.conversationId !== "string" ||
			!/^[A-Za-z0-9_-]{1,128}$/.test(body.conversationId) ||
			typeof body.createdBy !== "string" ||
			body.createdBy.length === 0 ||
			body.createdBy.length > 128 ||
			typeof body.expiresAt !== "number" ||
			!Number.isSafeInteger(body.expiresAt) ||
			body.expiresAt <= Date.now()
		)
			return Response.json({ error: "Invalid share link" }, { status: 400 });
		this.ctx.storage.sql.exec(
			"INSERT INTO private_share_links (token_hash, conversation_id, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
			body.tokenHash,
			body.conversationId,
			body.createdBy,
			Date.now(),
			body.expiresAt,
		);
		return Response.json({ created: true }, { status: 201 });
	}

	private previewShareLink(url: URL): Response {
		const tokenHash = url.searchParams.get("tokenHash") ?? "";
		if (!/^[a-f0-9]{64}$/.test(tokenHash))
			return Response.json(
				{ error: "Invalid invitation link" },
				{ status: 400 },
			);
		const row = this.ctx.storage.sql
			.exec<{
				created_by: string;
				expires_at: number;
				claimed_by: string | null;
				revoked_at: number | null;
			}>(
				"SELECT created_by, expires_at, claimed_by, revoked_at FROM private_share_links WHERE token_hash = ?",
				tokenHash,
			)
			.toArray()[0];
		if (
			!row ||
			row.revoked_at !== null ||
			row.expires_at <= Date.now() ||
			row.claimed_by !== null
		)
			return Response.json(
				{ error: "This invitation link is no longer available" },
				{ status: 410 },
			);
		const profile = this.ctx.storage.sql
			.exec<{ username: string }>(
				"SELECT username FROM user_profiles WHERE uid = ?",
				row.created_by,
			)
			.toArray()[0];
		return Response.json({
			valid: true,
			fromUsername: profile?.username ?? null,
			expiresAt: row.expires_at,
		});
	}

	private async revokeShareLink(request: Request): Promise<Response> {
		let body: { tokenHash?: unknown; uid?: unknown };
		try {
			body = (await request.json()) as typeof body;
		} catch {
			return Response.json({ error: "Invalid JSON" }, { status: 400 });
		}
		if (
			typeof body.tokenHash !== "string" ||
			!/^[a-f0-9]{64}$/.test(body.tokenHash) ||
			typeof body.uid !== "string" ||
			body.uid.length === 0 ||
			body.uid.length > 128
		)
			return Response.json({ error: "Invalid invitation" }, { status: 400 });
		const result = this.ctx.storage.sql.exec(
			"UPDATE private_share_links SET revoked_at = ? WHERE token_hash = ? AND created_by = ? AND claimed_by IS NULL AND revoked_at IS NULL",
			Date.now(),
			body.tokenHash,
			body.uid,
		);
		return result.rowsWritten > 0
			? Response.json({ revoked: true })
			: Response.json(
					{ error: "Share link not found or no longer revocable" },
					{ status: 404 },
				);
	}

	private async claimShareLink(request: Request): Promise<Response> {
		let body: { tokenHash?: unknown; uid?: unknown };
		try {
			body = (await request.json()) as typeof body;
		} catch {
			return Response.json({ error: "Invalid JSON" }, { status: 400 });
		}
		if (
			typeof body.tokenHash !== "string" ||
			!/^[a-f0-9]{64}$/.test(body.tokenHash) ||
			typeof body.uid !== "string" ||
			body.uid.length === 0 ||
			body.uid.length > 128
		)
			return Response.json({ error: "Invalid invitation" }, { status: 400 });
		const conversationId = this.ctx.storage.transactionSync(() => {
			const row = this.ctx.storage.sql
				.exec<{
					conversation_id: string;
					expires_at: number;
					claimed_by: string | null;
					revoked_at: number | null;
				}>(
					"SELECT conversation_id, expires_at, claimed_by, revoked_at FROM private_share_links WHERE token_hash = ?",
					body.tokenHash,
				)
				.toArray()[0];
			if (
				!row ||
				row.revoked_at !== null ||
				row.expires_at <= Date.now() ||
				(row.claimed_by !== null && row.claimed_by !== body.uid)
			)
				return null;
			if (row.claimed_by === null)
				this.ctx.storage.sql.exec(
					"UPDATE private_share_links SET claimed_by = ?, claimed_at = ? WHERE token_hash = ? AND claimed_by IS NULL",
					body.uid,
					Date.now(),
					body.tokenHash,
				);
			return row.conversation_id;
		});
		if (!conversationId)
			return Response.json(
				{ error: "This invitation link is no longer available" },
				{ status: 410 },
			);
		return Response.json({ conversationId, claimed: true });
	}

	private async createInvitation(request: Request): Promise<Response> {
		let body: { conversationId?: unknown; fromUid?: unknown; toUid?: unknown };
		try {
			body = (await request.json()) as typeof body;
		} catch {
			return Response.json({ error: "Invalid JSON" }, { status: 400 });
		}
		if (
			typeof body.conversationId !== "string" ||
			!/^[A-Za-z0-9_-]{1,128}$/.test(body.conversationId) ||
			typeof body.fromUid !== "string" ||
			body.fromUid.length === 0 ||
			body.fromUid.length > 128 ||
			typeof body.toUid !== "string" ||
			body.toUid.length === 0 ||
			body.toUid.length > 128 ||
			body.fromUid === body.toUid
		)
			return Response.json({ error: "Invalid invitation" }, { status: 400 });

		const id = crypto.randomUUID();
		const now = Date.now();
		try {
			this.ctx.storage.sql.exec(
				"INSERT INTO conversation_invitations (id, conversation_id, from_uid, to_uid, status, created_at) VALUES (?, ?, ?, ?, 'pending', ?)",
				id,
				body.conversationId,
				body.fromUid,
				body.toUid,
				now,
			);
		} catch {
			return Response.json(
				{ error: "A pending invitation already exists" },
				{ status: 409 },
			);
		}
		return Response.json(
			{
				invitation: {
					id,
					conversationId: body.conversationId,
					fromUid: body.fromUid,
					toUid: body.toUid,
					status: "pending",
					createdAt: now,
				},
			},
			{ status: 201 },
		);
	}

	private getInvitation(url: URL, id: string): Response {
		const uid = url.searchParams.get("uid");
		if (!uid || uid.length > 128)
			return Response.json({ error: "Invalid user" }, { status: 400 });
		const row = this.ctx.storage.sql
			.exec<{
				id: string;
				conversation_id: string;
				status: string;
			}>(
				"SELECT id, conversation_id, status FROM conversation_invitations WHERE id = ? AND to_uid = ?",
				id,
				uid,
			)
			.toArray()[0];
		return row
			? Response.json({
					invitation: {
						id: row.id,
						conversationId: row.conversation_id,
						status: row.status,
					},
				})
			: Response.json({ error: "Invitation not found" }, { status: 404 });
	}

	private listInvitations(url: URL): Response {
		const uid = url.searchParams.get("uid");
		if (!uid || uid.length > 128)
			return Response.json({ error: "Invalid user" }, { status: 400 });
		const invitations = this.ctx.storage.sql
			.exec<{
				id: string;
				conversation_id: string;
				from_uid: string;
				status: string;
				created_at: number;
			}>(
				"SELECT id, conversation_id, from_uid, status, created_at FROM conversation_invitations WHERE to_uid = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 100",
				uid,
			)
			.toArray()
			.map((row) => ({
				id: row.id,
				conversationId: row.conversation_id,
				fromUid: row.from_uid,
				status: row.status,
				createdAt: row.created_at,
			}));
		return Response.json({ invitations });
	}

	private async respondToInvitation(request: Request): Promise<Response> {
		let body: { id?: unknown; uid?: unknown; decision?: unknown };
		try {
			body = (await request.json()) as typeof body;
		} catch {
			return Response.json({ error: "Invalid JSON" }, { status: 400 });
		}
		if (
			typeof body.id !== "string" ||
			body.id.length > 128 ||
			typeof body.uid !== "string" ||
			body.uid.length === 0 ||
			body.uid.length > 128 ||
			(body.decision !== "accepted" && body.decision !== "declined")
		)
			return Response.json({ error: "Invalid response" }, { status: 400 });
		const result = this.ctx.storage.transactionSync(() => {
			const update = this.ctx.storage.sql.exec(
				"UPDATE conversation_invitations SET status = ?, responded_at = ? WHERE id = ? AND to_uid = ? AND status = 'pending'",
				body.decision,
				Date.now(),
				body.id,
				body.uid,
			);
			if (update.rowsWritten > 0)
				return { status: body.decision, changed: true };
			const invitation = this.ctx.storage.sql
				.exec<{ status: string }>(
					"SELECT status FROM conversation_invitations WHERE id = ? AND to_uid = ?",
					body.id,
					body.uid,
				)
				.toArray()[0];
			return invitation ? { status: invitation.status, changed: false } : null;
		});
		if (!result)
			return Response.json({ error: "Invitation not found" }, { status: 404 });
		if (result.status !== body.decision)
			return Response.json(
				{ error: "Invitation was already answered", status: result.status },
				{ status: 409 },
			);
		return Response.json({ updated: result.changed, status: result.status });
	}

	private async register(request: Request): Promise<Response> {
		let body: RegisterProfileRequest;
		try {
			body = (await request.json()) as RegisterProfileRequest;
		} catch {
			return Response.json({ error: "Invalid JSON" }, { status: 400 });
		}

		if (
			typeof body !== "object" ||
			body === null ||
			typeof body.uid !== "string" ||
			body.uid.length === 0 ||
			body.uid.length > 128 ||
			typeof body.email !== "string" ||
			body.email.length > 320 ||
			!body.email.includes("@") ||
			typeof body.username !== "string"
		) {
			return Response.json({ error: "Invalid profile" }, { status: 400 });
		}

		const email = normalizeEmail(body.email);
		const username = normalizeUsername(body.username);
		if (!USERNAME_PATTERN.test(username)) {
			return Response.json(
				{
					error:
						"Username must contain 3 to 20 letters, numbers or underscores",
				},
				{ status: 400 },
			);
		}

		const now = Date.now();
		try {
			this.ctx.storage.sql.exec(
				`INSERT INTO user_profiles (uid, email, username, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?)
				 ON CONFLICT(uid) DO UPDATE SET
				 email = excluded.email,
				 username = excluded.username,
				 updated_at = excluded.updated_at`,
				body.uid,
				email,
				username,
				now,
				now,
			);
		} catch {
			return Response.json(
				{ error: "Email or username is already in use" },
				{ status: 409 },
			);
		}

		return Response.json({ profile: { uid: body.uid, username } });
	}

	private search(url: URL): Response {
		const query = url.searchParams.get("query")?.trim() ?? "";
		if (query.length < 3 || query.length > 320) {
			return Response.json(
				{ error: "Search query must be 3 to 320 characters" },
				{ status: 400 },
			);
		}

		const normalized = query.replace(/^@/, "").toLowerCase();
		const byEmail = normalizeEmail(query);
		const profile = this.ctx.storage.sql
			.exec<{
				uid: string;
				username: string;
			}>(
				`SELECT uid, username FROM user_profiles
				 WHERE email = ? OR username = ?
				 LIMIT 1`,
				byEmail,
				normalized,
			)
			.toArray()[0];

		return Response.json({ user: profile ?? null });
	}
}
