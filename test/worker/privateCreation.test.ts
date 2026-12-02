import { env, runInDurableObject, SELF } from "cloudflare:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { describe, expect, it, vi } from "vitest";

const FIREBASE_JWKS_URL =
	"https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";

describe("private conversation creation", () => {
	it("rejects a request without Firebase authentication", async () => {
		const response = await SELF.fetch(
			"https://comic.test/api/private/conversations",
			{ method: "POST" },
		);

		expect(response.status).toBe(401);
	});

	it("rejects an invalid Firebase token", async () => {
		const response = await SELF.fetch(
			"https://comic.test/api/private/conversations",
			{
				method: "POST",
				headers: {
					Authorization: "Bearer not-a-valid-firebase-token",
				},
			},
		);

		expect(response.status).toBe(401);
	});

	it("creates a conversation and registers its creator as the first member", async () => {
		const { publicKey, privateKey } = await generateKeyPair("RS256");
		const jwk = await exportJWK(publicKey);
		const kid = `comic-messenger-create-${crypto.randomUUID()}`;
		const uid = "conversation-creator-test";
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

		try {
			const response = await SELF.fetch(
				"https://comic.test/api/private/conversations",
				{
					method: "POST",
					headers: {
						Authorization: `Bearer ${token}`,
					},
				},
			);

			expect(response.status).toBe(201);

			const result = (await response.json()) as {
				conversationId: string;
			};

			expect(result.conversationId).toMatch(/^[0-9a-f-]{36}$/i);

			const stub = env.PRIVATE_CONVERSATION.getByName(result.conversationId);

			const stored = await runInDurableObject(stub, (_instance, state) => {
				const conversation = state.storage.sql
					.exec<{ creator_uid: string }>(
						"SELECT creator_uid FROM private_conversation WHERE id = 1",
					)
					.one();

				const member = state.storage.sql
					.exec<{ uid: string; role: string; joined_seq: number }>(
						`SELECT uid, role, joined_seq
						 FROM conversation_members
						 WHERE uid = ? AND left_seq IS NULL`,
						uid,
					)
					.one();

				return { conversation, member };
			});

			expect(stored.conversation.creator_uid).toBe(uid);
			expect(stored.member.uid).toBe(uid);
			expect(stored.member.role).toBe("creator");
			expect(stored.member.joined_seq).toBe(1);
		} finally {
			vi.unstubAllGlobals();
		}
	});
});
