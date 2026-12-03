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
