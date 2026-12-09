// Worker entry: routes room WebSockets to their Durable Object, everything else to static assets.

import { createMcpHandler } from "@modelcontextprotocol/server";
import {
	type RoomListing,
	resolveRoomAllowlist,
	roomNameFromPath,
} from "../src/protocol/room.js";
import { RoomDirectoryDO } from "./directory.js";
import { verifyFirebaseIdToken } from "./firebaseAuth.js";
import { createStudioServer } from "./mcp/server.js";
import { isProhibited, screeningEnabled } from "./moderation.js";
import { PrivateConversationDO } from "./private/conversation.js";
import { stripSvgResponse } from "./render/stripSvg.js";
import { ChatRoomDO } from "./room.js";
import { SHORT_LINK_PATH, shortLinkResponse } from "./shortlink.js";
import { UserDirectoryDO } from "./userDirectory.js";

export { ChatRoomDO, PrivateConversationDO, RoomDirectoryDO, UserDirectoryDO };

const MAX_SCREEN_TEXTS = 200;
const MAX_SCREEN_CHARS = 2000;
const MAX_MCP_BODY = 256 * 1024;

async function createPrivateConversation(
	request: Request,
	env: Env,
): Promise<Response> {
	if (request.method !== "POST") {
		return Response.json({ error: "method not allowed" }, { status: 405 });
	}

	const authorization = request.headers.get("Authorization");
	const bearerMatch = authorization?.match(/^Bearer\s+(.+)$/i);
	const token = bearerMatch?.[1]?.trim();

	if (!token || token.length > 12_000) {
		return Response.json({ error: "authentication required" }, { status: 401 });
	}

	let identity: Awaited<ReturnType<typeof verifyFirebaseIdToken>>;

	try {
		identity = await verifyFirebaseIdToken(token);
	} catch {
		return Response.json({ error: "invalid authentication" }, { status: 401 });
	}

	const conversationId = crypto.randomUUID();
	const stub = env.PRIVATE_CONVERSATION.getByName(conversationId);

	const creationResponse = await stub.fetch(
		"https://comic.internal/internal/create",
		{
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ creatorUid: identity.uid }),
		},
	);

	if (!creationResponse.ok) {
		return Response.json(
			{ error: "conversation creation failed" },
			{ status: 500 },
		);
	}

	return Response.json({ conversationId }, { status: 201 });
}

async function authenticatedIdentity(request: Request) {
	const authorization = request.headers.get("Authorization");
	const token = authorization?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
	if (!token || token.length > 12_000) return null;
	try {
		return await verifyFirebaseIdToken(token);
	} catch {
		return null;
	}
}

async function userProfile(request: Request, env: Env): Promise<Response> {
	const identity = await authenticatedIdentity(request);
	if (!identity) {
		return Response.json({ error: "authentication required" }, { status: 401 });
	}
	const directory = env.USER_DIRECTORY.getByName("users");
	if (request.method === "POST") {
		if (!identity.email || identity.emailVerified !== true) {
			return Response.json(
				{ error: "a verified Google email is required" },
				{ status: 403 },
			);
		}
		let body: { username?: unknown };
		try {
			body = (await request.json()) as { username?: unknown };
		} catch {
			return Response.json({ error: "invalid json" }, { status: 400 });
		}
		if (
			typeof body !== "object" ||
			body === null ||
			typeof body.username !== "string"
		) {
			return Response.json({ error: "username is required" }, { status: 400 });
		}
		return directory.fetch("https://users.internal/internal/register", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				uid: identity.uid,
				email: identity.email,
				username: body.username,
			}),
		});
	}
	if (request.method === "GET") {
		return directory.fetch(
			`https://users.internal/internal/profile?uid=${encodeURIComponent(identity.uid)}`,
		);
	}
	return Response.json({ error: "method not allowed" }, { status: 405 });
}

async function searchUsers(request: Request, env: Env): Promise<Response> {
	const identity = await authenticatedIdentity(request);
	if (!identity) {
		return Response.json({ error: "authentication required" }, { status: 401 });
	}
	if (request.method !== "GET") {
		return Response.json({ error: "method not allowed" }, { status: 405 });
	}
	const query = new URL(request.url).searchParams.get("q") ?? "";
	const target = new URL("https://users.internal/internal/search");
	target.searchParams.set("query", query);
	const response = await env.USER_DIRECTORY.getByName("users").fetch(target);
	if (!response.ok) return response;
	const result = (await response.json()) as {
		user: { uid: string; username: string } | null;
	};
	return Response.json({
		user:
			result.user && result.user.uid !== identity.uid
				? { username: result.user.username }
				: null,
	});
}

async function createConversationInvitation(
	request: Request,
	env: Env,
	conversationId: string,
): Promise<Response> {
	const identity = await authenticatedIdentity(request);
	if (!identity)
		return Response.json({ error: "authentication required" }, { status: 401 });
	if (request.method !== "POST")
		return Response.json({ error: "method not allowed" }, { status: 405 });
	let body: { username?: unknown };
	try {
		body = (await request.json()) as typeof body;
	} catch {
		return Response.json({ error: "invalid json" }, { status: 400 });
	}
	if (
		typeof body.username !== "string" ||
		body.username.trim().length < 3 ||
		body.username.trim().length > 21
	) {
		return Response.json({ error: "username is required" }, { status: 400 });
	}
	const directory = env.USER_DIRECTORY.getByName("users");
	const lookupUrl = new URL("https://users.internal/internal/lookup-username");
	lookupUrl.searchParams.set("username", body.username);
	const lookup = await directory.fetch(lookupUrl);
	if (!lookup.ok) return lookup;
	const result = (await lookup.json()) as {
		user: { uid: string; username: string } | null;
	};
	if (!result.user)
		return Response.json({ error: "User not found" }, { status: 404 });
	const conversation = env.PRIVATE_CONVERSATION.getByName(conversationId);
	const authorization = await conversation.fetch(
		"https://comic.internal/internal/invitations/authorize",
		{
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				inviterUid: identity.uid,
				inviteeUid: result.user.uid,
			}),
		},
	);
	if (!authorization.ok) return authorization;
	const created = await directory.fetch(
		"https://users.internal/internal/invitations",
		{
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				conversationId,
				fromUid: identity.uid,
				toUid: result.user.uid,
			}),
		},
	);
	if (!created.ok) return created;
	const payload = (await created.json()) as {
		invitation: { id: string; status: string; createdAt: number };
	};
	return Response.json(
		{
			invitation: {
				id: payload.invitation.id,
				conversationId,
				username: result.user.username,
				status: payload.invitation.status,
				createdAt: payload.invitation.createdAt,
			},
		},
		{ status: 201 },
	);
}

async function conversationInvitationInbox(
	request: Request,
	env: Env,
): Promise<Response> {
	const identity = await authenticatedIdentity(request);
	if (!identity)
		return Response.json({ error: "authentication required" }, { status: 401 });
	if (request.method !== "GET")
		return Response.json({ error: "method not allowed" }, { status: 405 });
	const url = new URL("https://users.internal/internal/invitations");
	url.searchParams.set("uid", identity.uid);
	const response = await env.USER_DIRECTORY.getByName("users").fetch(url);
	if (!response.ok) return response;
	const result = (await response.json()) as {
		invitations: Array<{
			id: string;
			conversationId: string;
			fromUid: string;
			status: string;
			createdAt: number;
		}>;
	};
	const invitations = await Promise.all(
		result.invitations.map(async (invitation) => {
			const profileUrl = new URL("https://users.internal/internal/profile");
			profileUrl.searchParams.set("uid", invitation.fromUid);
			const profileResponse =
				await env.USER_DIRECTORY.getByName("users").fetch(profileUrl);
			const profile = profileResponse.ok
				? ((await profileResponse.json()) as { profile: { username: string } })
				: null;
			return {
				id: invitation.id,
				conversationId: invitation.conversationId,
				fromUsername: profile?.profile.username ?? "unknown",
				status: invitation.status,
				createdAt: invitation.createdAt,
			};
		}),
	);
	return Response.json({ invitations });
}

async function respondToConversationInvitation(
	request: Request,
	env: Env,
	invitationId: string,
): Promise<Response> {
	const identity = await authenticatedIdentity(request);
	if (!identity)
		return Response.json({ error: "authentication required" }, { status: 401 });
	if (request.method !== "POST")
		return Response.json({ error: "method not allowed" }, { status: 405 });
	let body: { decision?: unknown };
	try {
		body = (await request.json()) as typeof body;
	} catch {
		return Response.json({ error: "invalid json" }, { status: 400 });
	}
	if (body.decision !== "accepted" && body.decision !== "declined") {
		return Response.json(
			{ error: "decision must be accepted or declined" },
			{ status: 400 },
		);
	}
	const directory = env.USER_DIRECTORY.getByName("users");
	const invitationUrl = new URL(
		`https://users.internal/internal/invitations/${encodeURIComponent(invitationId)}`,
	);
	invitationUrl.searchParams.set("uid", identity.uid);
	const invitationResponse = await directory.fetch(invitationUrl);
	if (!invitationResponse.ok) return invitationResponse;
	const invitation = (await invitationResponse.json()) as {
		invitation: { conversationId: string; status: string };
	};

	// Record the decision first. If joining fails, an identical retry completes it.
	const updated = await directory.fetch(
		"https://users.internal/internal/invitations/respond",
		{
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				id: invitationId,
				uid: identity.uid,
				decision: body.decision,
			}),
		},
	);
	if (!updated.ok) return updated;
	if (body.decision === "accepted") {
		const joined = await env.PRIVATE_CONVERSATION.getByName(
			invitation.invitation.conversationId,
		).fetch("https://comic.internal/internal/members/join", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ uid: identity.uid }),
		});
		if (!joined.ok) return joined;
	}
	return Response.json({ invitationId, status: body.decision });
}

const PRIVATE_SHARE_LINK_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function createShareToken(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(32));
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary)
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/g, "");
}

async function hashShareToken(token: string): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(token),
	);
	return Array.from(new Uint8Array(digest), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
}

async function createPrivateShareLink(
	request: Request,
	env: Env,
	conversationId: string,
): Promise<Response> {
	const identity = await authenticatedIdentity(request);
	if (!identity)
		return Response.json({ error: "authentication required" }, { status: 401 });
	if (request.method !== "POST")
		return Response.json({ error: "method not allowed" }, { status: 405 });
	const authorization = await env.PRIVATE_CONVERSATION.getByName(
		conversationId,
	).fetch("https://comic.internal/internal/share-links/authorize", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ creatorUid: identity.uid }),
	});
	if (!authorization.ok) return authorization;
	const token = createShareToken();
	const tokenHash = await hashShareToken(token);
	const expiresAt = Date.now() + PRIVATE_SHARE_LINK_TTL_MS;
	const stored = await env.USER_DIRECTORY.getByName("users").fetch(
		"https://users.internal/internal/share-links",
		{
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				tokenHash,
				conversationId,
				createdBy: identity.uid,
				expiresAt,
			}),
		},
	);
	if (!stored.ok) return stored;
	return Response.json(
		{ url: new URL(`/invite/${token}`, request.url).toString(), expiresAt },
		{ status: 201 },
	);
}

async function previewPrivateShareLink(
	token: string,
	env: Env,
): Promise<Response> {
	if (!/^[A-Za-z0-9_-]{43}$/.test(token))
		return Response.json({ error: "Invalid invitation link" }, { status: 400 });
	const tokenHash = await hashShareToken(token);
	const url = new URL("https://users.internal/internal/share-links/preview");
	url.searchParams.set("tokenHash", tokenHash);
	return env.USER_DIRECTORY.getByName("users").fetch(url);
}

async function revokePrivateShareLink(
	request: Request,
	env: Env,
	token: string,
): Promise<Response> {
	const identity = await authenticatedIdentity(request);
	if (!identity)
		return Response.json({ error: "authentication required" }, { status: 401 });
	if (request.method !== "POST")
		return Response.json({ error: "method not allowed" }, { status: 405 });
	if (!/^[A-Za-z0-9_-]{43}$/.test(token))
		return Response.json({ error: "Invalid invitation link" }, { status: 400 });
	const tokenHash = await hashShareToken(token);
	return env.USER_DIRECTORY.getByName("users").fetch(
		"https://users.internal/internal/share-links/revoke",
		{
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ tokenHash, uid: identity.uid }),
		},
	);
}

async function claimPrivateShareLink(
	request: Request,
	env: Env,
	token: string,
): Promise<Response> {
	const identity = await authenticatedIdentity(request);
	if (!identity)
		return Response.json({ error: "authentication required" }, { status: 401 });
	if (request.method !== "POST")
		return Response.json({ error: "method not allowed" }, { status: 405 });
	if (!/^[A-Za-z0-9_-]{43}$/.test(token))
		return Response.json({ error: "Invalid invitation link" }, { status: 400 });
	const tokenHash = await hashShareToken(token);
	const claimed = await env.USER_DIRECTORY.getByName("users").fetch(
		"https://users.internal/internal/share-links/claim",
		{
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ tokenHash, uid: identity.uid }),
		},
	);
	if (!claimed.ok) return claimed;
	const result = (await claimed.json()) as { conversationId: string };
	const joined = await env.PRIVATE_CONVERSATION.getByName(
		result.conversationId,
	).fetch("https://comic.internal/internal/members/join", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ uid: identity.uid }),
	});
	if (!joined.ok) return joined;
	return Response.json({ joined: true, conversationId: result.conversationId });
}

// the studio's profanity screen; the wordlist stays here so it never ships to a browser
async function moderate(request: Request, env: Env): Promise<Response> {
	// a deploy that turned the screen off has no such route to offer
	if (!screeningEnabled(env))
		return Response.json({ error: "moderation is off" }, { status: 404 });
	if (request.method !== "POST")
		return Response.json({ error: "method not allowed" }, { status: 405 });
	let body: unknown;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "invalid json" }, { status: 400 });
	}
	const texts = (body as { texts?: unknown }).texts;
	if (!Array.isArray(texts))
		return Response.json({ error: "texts must be an array" }, { status: 400 });
	if (texts.length > MAX_SCREEN_TEXTS)
		return Response.json({ error: "too many texts" }, { status: 413 });
	const flagged: number[] = [];
	texts.forEach((text, index) => {
		if (typeof text !== "string") return;
		if (isProhibited(text.slice(0, MAX_SCREEN_CHARS))) flagged.push(index);
	});
	return Response.json({ flagged });
}

// the connect screen's room list: every allowed room, always shown, annotated with live member counts
async function roomDirectory(
	env: Env,
	allowed: string[],
): Promise<RoomListing[]> {
	const live = new Map<string, RoomListing>();
	for (const listing of await env.ROOM_DIRECTORY.getByName("directory").list())
		live.set(listing.name, listing);
	return allowed.map(
		(name) => live.get(name) ?? { name, members: 0, active: 0 },
	);
}

export default {
	async fetch(request, env): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname === "/studio/strip.svg")
			return stripSvgResponse(request, env.ASSETS);
		if (url.pathname.startsWith(SHORT_LINK_PATH))
			return shortLinkResponse(request, env.SHORTLINKS);
		if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) {
			if (Number(request.headers.get("content-length")) > MAX_MCP_BODY)
				return Response.json({ error: "request too large" }, { status: 413 });
			const mcp = createMcpHandler(() =>
				createStudioServer({
					assets: env.ASSETS,
					base: url.origin,
					shortLinks: env.SHORTLINKS,
					// a missing or malformed cap fails closed
					cap: Number(env.SHORTLINK_CAP) || 0,
					...(screeningEnabled(env) ? { prohibited: isProhibited } : {}),
				}),
			);
			return mcp.fetch(request);
		}
		const publicInviteMatch = url.pathname.match(
			/^\/invite\/([A-Za-z0-9_-]{43})$/,
		);
		if (publicInviteMatch?.[1] && request.method === "GET") {
			return env.ASSETS.fetch(new Request(new URL("/", request.url), request));
		}
		const invitePreviewMatch = url.pathname.match(
			/^\/api\/private\/share-links\/([A-Za-z0-9_-]{43})$/,
		);
		if (invitePreviewMatch?.[1] && request.method === "GET") {
			return previewPrivateShareLink(invitePreviewMatch[1], env);
		}
		const inviteRevokeMatch = url.pathname.match(
			/^\/api\/private\/share-links\/([A-Za-z0-9_-]{43})\/revoke$/,
		);
		if (inviteRevokeMatch?.[1]) {
			return revokePrivateShareLink(request, env, inviteRevokeMatch[1]);
		}
		const inviteClaimMatch = url.pathname.match(
			/^\/api\/private\/share-links\/([A-Za-z0-9_-]{43})\/claim$/,
		);
		if (inviteClaimMatch?.[1]) {
			return claimPrivateShareLink(request, env, inviteClaimMatch[1]);
		}

		if (url.pathname.startsWith("/api/")) {
			if (url.pathname === "/api/moderate") return moderate(request, env);

			if (url.pathname === "/api/profile") return userProfile(request, env);
			if (url.pathname === "/api/users/search")
				return searchUsers(request, env);

			if (url.pathname === "/api/private/conversations") {
				return createPrivateConversation(request, env);
			}

			if (url.pathname === "/api/private/invitations") {
				return conversationInvitationInbox(request, env);
			}

			const invitationResponseMatch = url.pathname.match(
				/^\/api\/private\/invitations\/([A-Za-z0-9_-]{1,128})\/respond$/,
			);
			if (invitationResponseMatch?.[1]) {
				return respondToConversationInvitation(
					request,
					env,
					invitationResponseMatch[1],
				);
			}

			const shareLinkCreateMatch = url.pathname.match(
				/^\/api\/private\/conversations\/([A-Za-z0-9_-]{1,128})\/share-links$/,
			);
			if (shareLinkCreateMatch?.[1]) {
				return createPrivateShareLink(request, env, shareLinkCreateMatch[1]);
			}

			const invitationCreateMatch = url.pathname.match(
				/^\/api\/private\/conversations\/([A-Za-z0-9_-]{1,128})\/invitations$/,
			);
			if (invitationCreateMatch?.[1]) {
				return createConversationInvitation(
					request,
					env,
					invitationCreateMatch[1],
				);
			}

			const allowed = resolveRoomAllowlist(env.ROOMS);
			if (url.pathname === "/api/rooms")
				return Response.json({ rooms: await roomDirectory(env, allowed) });

			const privateConversationMatch = url.pathname.match(
				/^\/api\/private\/conversations\/([A-Za-z0-9_-]{1,128})\/websocket$/,
			);

			const conversationId = privateConversationMatch?.[1];

			if (conversationId) {
				const websocketRequest = new Request(
					new URL("/websocket", request.url),
					request,
				);

				return env.PRIVATE_CONVERSATION.getByName(conversationId).fetch(
					websocketRequest,
				);
			}
			const room = roomNameFromPath(url.pathname);
			if (!room) return Response.json({ error: "not found" }, { status: 404 });
			// reject unknown rooms before touching a DO: the bound that keeps a public deploy finite
			if (!allowed.includes(room))
				return Response.json({ error: "unknown room" }, { status: 403 });
			return env.CHAT_ROOM.getByName(room).fetch(request);
		}
		return env.ASSETS.fetch(request);
	},
} satisfies ExportedHandler<Env>;
