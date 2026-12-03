import { env, runInDurableObject, SELF } from "cloudflare:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { describe, expect, it, vi } from "vitest";

const FIREBASE_JWKS_URL =
	"https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";

interface TestIdentity {
	uid: string;
	email?: string;
	emailVerified?: boolean;
}

// jose caches the Firebase JWKS by URL; keep one test key stable across cases.
const TEST_KID = "comic-messenger-user-directory-tests";
const TEST_KEY_PAIR = generateKeyPair("RS256");

async function withFirebaseAuth(
	run: (tokenFor: (identity: TestIdentity) => Promise<string>) => Promise<void>,
): Promise<void> {
	const { publicKey, privateKey } = await TEST_KEY_PAIR;
	const jwk = await exportJWK(publicKey);
	const kid = TEST_KID;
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
					new Response(
						JSON.stringify({
							keys: [{ ...jwk, kid, alg: "RS256", use: "sig" }],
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
		const tokenFor = async (identity: TestIdentity): Promise<string> => {
			const now = Math.floor(Date.now() / 1000);
			return new SignJWT({
				auth_time: now,
				...(identity.email ? { email: identity.email } : {}),
				...(identity.emailVerified !== undefined
					? { email_verified: identity.emailVerified }
					: {}),
			})
				.setProtectedHeader({ alg: "RS256", kid })
				.setIssuer("https://securetoken.google.com/comic-messenger")
				.setAudience("comic-messenger")
				.setSubject(identity.uid)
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
		headers: {
			...init.headers,
			Authorization: `Bearer ${token}`,
		},
	};
}

describe("user profiles and directory", () => {
	it("requires Firebase authentication for profile and user search", async () => {
		const profile = await SELF.fetch("https://comic.test/api/profile");
		const search = await SELF.fetch(
			"https://comic.test/api/users/search?q=someone",
		);

		expect(profile.status).toBe(401);
		expect(search.status).toBe(401);
	});

	it("requires a verified email before registering a username", async () => {
		await withFirebaseAuth(async (tokenFor) => {
			const token = await tokenFor({
				uid: "unverified-profile-user",
				email: "unverified@example.com",
				emailVerified: false,
			});
			const response = await SELF.fetch(
				"https://comic.test/api/profile",
				authenticated(token, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ username: "unverified" }),
				}),
			);

			expect(response.status).toBe(403);
			expect(await response.json()).toEqual({
				error: "a verified Google email is required",
			});
		});
	});

	it("registers and returns a normalized public username", async () => {
		await withFirebaseAuth(async (tokenFor) => {
			const token = await tokenFor({
				uid: "profile-owner",
				email: "Owner@Example.com",
				emailVerified: true,
			});
			const registration = await SELF.fetch(
				"https://comic.test/api/profile",
				authenticated(token, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ username: "@Comic_Owner" }),
				}),
			);

			expect(registration.status).toBe(200);
			expect(await registration.json()).toEqual({
				profile: { uid: "profile-owner", username: "comic_owner" },
			});

			const profile = await SELF.fetch(
				"https://comic.test/api/profile",
				authenticated(token),
			);
			expect(profile.status).toBe(200);
			expect(await profile.json()).toEqual({
				profile: { uid: "profile-owner", username: "comic_owner" },
			});
		});
	});

	it("rejects invalid usernames and duplicate usernames", async () => {
		await withFirebaseAuth(async (tokenFor) => {
			const firstToken = await tokenFor({
				uid: "username-first",
				email: "first@example.com",
				emailVerified: true,
			});
			const invalid = await SELF.fetch(
				"https://comic.test/api/profile",
				authenticated(firstToken, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ username: "ab" }),
				}),
			);
			expect(invalid.status).toBe(400);

			const valid = await SELF.fetch(
				"https://comic.test/api/profile",
				authenticated(firstToken, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ username: "unique_name" }),
				}),
			);
			expect(valid.status).toBe(200);

			const secondToken = await tokenFor({
				uid: "username-second",
				email: "second@example.com",
				emailVerified: true,
			});
			const duplicate = await SELF.fetch(
				"https://comic.test/api/profile",
				authenticated(secondToken, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ username: "@UNIQUE_NAME" }),
				}),
			);
			expect(duplicate.status).toBe(409);
		});
	});

	it("searches by exact username or email without exposing email or UID", async () => {
		await withFirebaseAuth(async (tokenFor) => {
			const ownerToken = await tokenFor({
				uid: "directory-owner-search-test",
				email: "directory-owner-search@example.com",
				emailVerified: true,
			});
			const recipientToken = await tokenFor({
				uid: "directory-recipient-search-test",
				email: "directory-recipient-search@example.com",
				emailVerified: true,
			});
			const ownerRegistration = await SELF.fetch(
				"https://comic.test/api/profile",
				authenticated(ownerToken, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ username: "directory_owner" }),
				}),
			);
			expect(ownerRegistration.status).toBe(200);

			const register = await SELF.fetch(
				"https://comic.test/api/profile",
				authenticated(recipientToken, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ username: "recipient_user" }),
				}),
			);
			expect(register.status).toBe(200);

			const byUsername = await SELF.fetch(
				"https://comic.test/api/users/search?q=%40Recipient_User",
				authenticated(ownerToken),
			);
			expect(byUsername.status).toBe(200);
			expect(await byUsername.json()).toEqual({
				user: { username: "recipient_user" },
			});

			const byEmail = await SELF.fetch(
				"https://comic.test/api/users/search?q=DIRECTORY-RECIPIENT-SEARCH%40EXAMPLE.COM",
				authenticated(ownerToken),
			);
			expect(byEmail.status).toBe(200);
			expect(await byEmail.json()).toEqual({
				user: { username: "recipient_user" },
			});

			const ownProfile = await SELF.fetch(
				"https://comic.test/api/users/search?q=directory-owner-search%40example.com",
				authenticated(ownerToken),
			);
			expect(await ownProfile.json()).toEqual({ user: null });

			const missing = await SELF.fetch(
				"https://comic.test/api/users/search?q=missing_user",
				authenticated(ownerToken),
			);
			expect(await missing.json()).toEqual({ user: null });
		});
	});

	it("rejects malformed profile JSON and too-short search queries", async () => {
		await withFirebaseAuth(async (tokenFor) => {
			const token = await tokenFor({
				uid: "malformed-profile-user",
				email: "malformed@example.com",
				emailVerified: true,
			});
			const malformed = await SELF.fetch(
				"https://comic.test/api/profile",
				authenticated(token, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: "{",
				}),
			);
			expect(malformed.status).toBe(400);

			const shortSearch = await SELF.fetch(
				"https://comic.test/api/users/search?q=ab",
				authenticated(token),
			);
			expect(shortSearch.status).toBe(400);
		});
	});
});

describe("private conversation invitations", () => {
	it("delivers a username invitation and adds the recipient only after acceptance", async () => {
		await withFirebaseAuth(async (tokenFor) => {
			const inviterToken = await tokenFor({
				uid: "invite-flow-owner",
				email: "invite-flow-owner@example.com",
				emailVerified: true,
			});
			const recipientToken = await tokenFor({
				uid: "invite-flow-recipient",
				email: "invite-flow-recipient@example.com",
				emailVerified: true,
			});
			const register = await SELF.fetch(
				"https://comic.test/api/profile",
				authenticated(recipientToken, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ username: "invite_recipient" }),
				}),
			);
			expect(register.status).toBe(200);

			const creation = await SELF.fetch(
				"https://comic.test/api/private/conversations",
				authenticated(inviterToken, { method: "POST" }),
			);
			expect(creation.status).toBe(201);
			const { conversationId } = (await creation.json()) as {
				conversationId: string;
			};

			const invitationResponse = await SELF.fetch(
				`https://comic.test/api/private/conversations/${conversationId}/invitations`,
				authenticated(inviterToken, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ username: "@Invite_Recipient" }),
				}),
			);
			expect(invitationResponse.status).toBe(201);
			const invitation = (await invitationResponse.json()) as {
				invitation: { id: string; username: string; status: string };
			};
			expect(invitation.invitation).toMatchObject({
				username: "invite_recipient",
				status: "pending",
			});

			const inbox = await SELF.fetch(
				"https://comic.test/api/private/invitations",
				authenticated(recipientToken),
			);
			expect(inbox.status).toBe(200);
			const inboxBody = (await inbox.json()) as {
				invitations: Array<{
					id: string;
					conversationId: string;
					status: string;
				}>;
			};
			expect(inboxBody.invitations).toContainEqual(
				expect.objectContaining({
					id: invitation.invitation.id,
					conversationId,
					status: "pending",
				}),
			);

			const ownerInbox = await SELF.fetch(
				"https://comic.test/api/private/invitations",
				authenticated(inviterToken),
			);
			expect(await ownerInbox.json()).toEqual({ invitations: [] });

			const accepted = await SELF.fetch(
				`https://comic.test/api/private/invitations/${invitation.invitation.id}/respond`,
				authenticated(recipientToken, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ decision: "accepted" }),
				}),
			);
			expect(accepted.status).toBe(200);
			expect(await accepted.json()).toEqual({
				invitationId: invitation.invitation.id,
				status: "accepted",
			});

			const stub = env.PRIVATE_CONVERSATION.getByName(conversationId);
			const membership = await runInDurableObject(stub, (_instance, state) =>
				state.storage.sql
					.exec<{ uid: string; role: string; joined_seq: number }>(
						"SELECT uid, role, joined_seq FROM conversation_members WHERE uid = ? AND left_seq IS NULL",
						"invite-flow-recipient",
					)
					.one(),
			);
			expect(membership).toMatchObject({
				uid: "invite-flow-recipient",
				role: "member",
				joined_seq: 1,
			});
		});
	});

	it("rejects invitations from non-members and prevents another account responding", async () => {
		await withFirebaseAuth(async (tokenFor) => {
			const creatorToken = await tokenFor({ uid: "invite-security-creator" });
			const outsiderToken = await tokenFor({ uid: "invite-security-outsider" });
			const recipientToken = await tokenFor({
				uid: "invite-security-recipient",
				email: "invite-security-recipient@example.com",
				emailVerified: true,
			});
			const register = await SELF.fetch(
				"https://comic.test/api/profile",
				authenticated(recipientToken, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ username: "invite_security" }),
				}),
			);
			expect(register.status).toBe(200);
			const creation = await SELF.fetch(
				"https://comic.test/api/private/conversations",
				authenticated(creatorToken, { method: "POST" }),
			);
			const { conversationId } = (await creation.json()) as {
				conversationId: string;
			};
			const forbidden = await SELF.fetch(
				`https://comic.test/api/private/conversations/${conversationId}/invitations`,
				authenticated(outsiderToken, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ username: "invite_security" }),
				}),
			);
			expect(forbidden.status).toBe(403);

			const created = await SELF.fetch(
				`https://comic.test/api/private/conversations/${conversationId}/invitations`,
				authenticated(creatorToken, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ username: "invite_security" }),
				}),
			);
			expect(created.status).toBe(201);
			const payload = (await created.json()) as { invitation: { id: string } };
			const stolenResponse = await SELF.fetch(
				`https://comic.test/api/private/invitations/${payload.invitation.id}/respond`,
				authenticated(outsiderToken, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ decision: "accepted" }),
				}),
			);
			expect(stolenResponse.status).toBe(404);
		});
	});

	it("keeps a declined invitation out of the pending inbox", async () => {
		await withFirebaseAuth(async (tokenFor) => {
			const inviterToken = await tokenFor({ uid: "invite-decline-owner" });
			const recipientToken = await tokenFor({
				uid: "invite-decline-recipient",
				email: "invite-decline@example.com",
				emailVerified: true,
			});
			const register = await SELF.fetch(
				"https://comic.test/api/profile",
				authenticated(recipientToken, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ username: "decline_target" }),
				}),
			);
			expect(register.status).toBe(200);
			const creation = await SELF.fetch(
				"https://comic.test/api/private/conversations",
				authenticated(inviterToken, { method: "POST" }),
			);
			const { conversationId } = (await creation.json()) as {
				conversationId: string;
			};
			const created = await SELF.fetch(
				`https://comic.test/api/private/conversations/${conversationId}/invitations`,
				authenticated(inviterToken, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ username: "decline_target" }),
				}),
			);
			const payload = (await created.json()) as { invitation: { id: string } };
			const declined = await SELF.fetch(
				`https://comic.test/api/private/invitations/${payload.invitation.id}/respond`,
				authenticated(recipientToken, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ decision: "declined" }),
				}),
			);
			expect(declined.status).toBe(200);
			const inbox = await SELF.fetch(
				"https://comic.test/api/private/invitations",
				authenticated(recipientToken),
			);
			expect(await inbox.json()).toEqual({ invitations: [] });
		});
	});
});
