import { SELF } from "cloudflare:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { describe, expect, it, vi } from "vitest";

const FIREBASE_JWKS_URL =
	"https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";
const TEST_KID = "comic-messenger-private-share-tests";
const TEST_KEY_PAIR = generateKeyPair("RS256");

async function withFirebaseAuth(
	run: (tokenFor: (uid: string) => Promise<string>) => Promise<void>,
): Promise<void> {
	const { publicKey, privateKey } = await TEST_KEY_PAIR;
	const jwk = await exportJWK(publicKey);
	const originalFetch = globalThis.fetch;
	vi.stubGlobal(
		"fetch",
		(
			input: Parameters<typeof fetch>[0],
			init?: Parameters<typeof fetch>[1],
		) => {
			const url =
				typeof input === "string"
					? input
					: input instanceof URL
						? input.href
						: input.url;
			if (url === FIREBASE_JWKS_URL) {
				return Promise.resolve(
					new Response(
						JSON.stringify({
							keys: [{ ...jwk, kid: TEST_KID, alg: "RS256", use: "sig" }],
						}),
						{
							status: 200,
							headers: { "Content-Type": "application/json" },
						},
					),
				);
			}
			return originalFetch(input, init);
		},
	);
	try {
		const tokenFor = async (uid: string): Promise<string> => {
			const now = Math.floor(Date.now() / 1000);
			return new SignJWT({
				auth_time: now,
				email: `${uid}@example.com`,
				email_verified: true,
			})
				.setProtectedHeader({ alg: "RS256", kid: TEST_KID })
				.setIssuer("https://securetoken.google.com/comic-messenger")
				.setAudience("comic-messenger")
				.setSubject(uid)
				.setIssuedAt(now)
				.setExpirationTime(now + 3600)
				.sign(privateKey);
		};
		await run(tokenFor);
	} finally {
		vi.unstubAllGlobals();
	}
}

function authenticated(token: string, init: RequestInit = {}): RequestInit {
	return {
		...init,
		headers: { ...init.headers, Authorization: `Bearer ${token}` },
	};
}

describe("private conversation share links", () => {
	it("requires authentication to create or claim a share link", async () => {
		const create = await SELF.fetch(
			"https://comic.test/api/private/conversations/private-share-auth/share-links",
			{ method: "POST" },
		);
		expect(create.status).toBe(401);
		const claim = await SELF.fetch(
			`https://comic.test/api/private/share-links/${"a".repeat(43)}/claim`,
			{ method: "POST" },
		);
		expect(claim.status).toBe(401);
	});

	it("allows one authenticated recipient to claim an expiring link exactly once", async () => {
		await withFirebaseAuth(async (tokenFor) => {
			const creatorToken = await tokenFor("share-link-creator");
			const recipientToken = await tokenFor("share-link-recipient");
			const otherToken = await tokenFor("share-link-other");

			const conversationResponse = await SELF.fetch(
				"https://comic.test/api/private/conversations",
				authenticated(creatorToken, { method: "POST" }),
			);
			expect(conversationResponse.status).toBe(201);
			const { conversationId } = (await conversationResponse.json()) as {
				conversationId: string;
			};

			const unauthorized = await SELF.fetch(
				`https://comic.test/api/private/conversations/not-a-member/share-links`,
				authenticated(recipientToken, { method: "POST" }),
			);
			expect(unauthorized.status).toBe(403);

			const createResponse = await SELF.fetch(
				`https://comic.test/api/private/conversations/${conversationId}/share-links`,
				authenticated(creatorToken, { method: "POST" }),
			);
			expect(createResponse.status).toBe(201);
			const link = (await createResponse.json()) as {
				url: string;
				expiresAt: number;
			};
			expect(link.url).toMatch(
				/^https:\/\/comic\.test\/invite\/[A-Za-z0-9_-]{43}$/,
			);
			expect(link.expiresAt).toBeGreaterThan(Date.now());

			const token = new URL(link.url).pathname.split("/").at(-1);
			expect(token).toBeTruthy();
			const preview = await SELF.fetch(
				`https://comic.test/api/private/share-links/${token}`,
			);
			expect(preview.status).toBe(200);
			expect(await preview.json()).toMatchObject({ valid: true });

			const claim = await SELF.fetch(
				`https://comic.test/api/private/share-links/${token}/claim`,
				authenticated(recipientToken, { method: "POST" }),
			);
			expect(claim.status).toBe(200);
			expect(await claim.json()).toMatchObject({
				joined: true,
				conversationId,
			});

			const retry = await SELF.fetch(
				`https://comic.test/api/private/share-links/${token}/claim`,
				authenticated(recipientToken, { method: "POST" }),
			);
			expect(retry.status).toBe(200);

			const secondRecipient = await SELF.fetch(
				`https://comic.test/api/private/share-links/${token}/claim`,
				authenticated(otherToken, { method: "POST" }),
			);
			expect(secondRecipient.status).toBe(410);

			const expiredPreview = await SELF.fetch(
				`https://comic.test/api/private/share-links/${token}`,
			);
			expect(expiredPreview.status).toBe(410);
		});
	});

	it("serializes concurrent invitation acceptance and decline", async () => {
		await withFirebaseAuth(async (tokenFor) => {
			const creatorToken = await tokenFor("invitation-race-creator");
			const recipientToken = await tokenFor("invitation-race-recipient");
			for (const [token, username] of [
				[creatorToken, "race_creator"],
				[recipientToken, "race_recipient"],
			] as const) {
				const profile = await SELF.fetch(
					"https://comic.test/api/profile",
					authenticated(token, {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ username }),
					}),
				);
				expect(profile.status).toBe(200);
			}
			const createdConversation = await SELF.fetch(
				"https://comic.test/api/private/conversations",
				authenticated(creatorToken, { method: "POST" }),
			);
			const { conversationId } = (await createdConversation.json()) as {
				conversationId: string;
			};
			const createdInvitation = await SELF.fetch(
				`https://comic.test/api/private/conversations/${conversationId}/invitations`,
				authenticated(creatorToken, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ username: "race_recipient" }),
				}),
			);
			expect(createdInvitation.status).toBe(201);
			const { invitation } = (await createdInvitation.json()) as {
				invitation: { id: string };
			};
			const respond = (decision: "accepted" | "declined") =>
				SELF.fetch(
					`https://comic.test/api/private/invitations/${invitation.id}/respond`,
					authenticated(recipientToken, {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ decision }),
					}),
				);
			const [accepted, declined] = await Promise.all([
				respond("accepted"),
				respond("declined"),
			]);
			expect([accepted.status, declined.status].sort()).toEqual([200, 409]);
			const winningDecision = accepted.status === 200 ? "accepted" : "declined";
			const losingDecision =
				winningDecision === "accepted" ? "declined" : "accepted";
			const retryWinner = await respond(winningDecision);
			expect(retryWinner.status).toBe(200);
			const retryLoser = await respond(losingDecision);
			expect(retryLoser.status).toBe(409);
		});
	});

	it("allows only the link creator to revoke an unclaimed link", async () => {
		await withFirebaseAuth(async (tokenFor) => {
			const creatorToken = await tokenFor("share-revoke-creator");
			const otherToken = await tokenFor("share-revoke-other");
			const conversationResponse = await SELF.fetch(
				"https://comic.test/api/private/conversations",
				authenticated(creatorToken, { method: "POST" }),
			);
			const { conversationId } = (await conversationResponse.json()) as {
				conversationId: string;
			};
			const created = await SELF.fetch(
				`https://comic.test/api/private/conversations/${conversationId}/share-links`,
				authenticated(creatorToken, { method: "POST" }),
			);
			const link = (await created.json()) as { url: string };
			const token = new URL(link.url).pathname.split("/").at(-1);
			const denied = await SELF.fetch(
				`https://comic.test/api/private/share-links/${token}/revoke`,
				authenticated(otherToken, { method: "POST" }),
			);
			expect(denied.status).toBe(404);
			const revoked = await SELF.fetch(
				`https://comic.test/api/private/share-links/${token}/revoke`,
				authenticated(creatorToken, { method: "POST" }),
			);
			expect(revoked.status).toBe(200);
			const preview = await SELF.fetch(
				`https://comic.test/api/private/share-links/${token}`,
			);
			expect(preview.status).toBe(410);
		});
	});
});
