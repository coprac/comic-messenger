import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

describe("private conversation routing", () => {
	it("routes a valid private WebSocket URL to the Durable Object", async () => {
		const response = await SELF.fetch(
			"https://comic.test/api/private/conversations/routing-test/websocket",
			{ headers: { Upgrade: "websocket" } },
		);

		expect(response.status).toBe(101);
		expect(response.webSocket).not.toBeNull();

		response.webSocket?.accept();
		response.webSocket?.close();
	});

	it("rejects a malformed private conversation URL", async () => {
		const response = await SELF.fetch(
			"https://comic.test/api/private/conversations/invalid.id/websocket",
			{ headers: { Upgrade: "websocket" } },
		);

		expect(response.status).toBe(404);
	});

	it("rejects a non-WebSocket request to a private conversation", async () => {
		const response = await SELF.fetch(
			"https://comic.test/api/private/conversations/routing-http/websocket",
		);

		expect(response.status).toBe(426);
	});
});
