import { describe, expect, it, vi } from "vitest";
import type { PrivateServerMessage } from "../src/protocol/privateConversation.js";
import {
	createPrivateConversationSession,
	type PrivateConversationSessionOptions,
} from "../src/browser/privateConversationSession.js";
import type {
	PrivateOutgoingMessage,
	PrivateTransport,
	PrivateTransportHandlers,
} from "../src/transports/private/privateTransport.js";

function setup(isOpen = true) {
	let handlers: PrivateTransportHandlers | undefined;
	const sent: PrivateOutgoingMessage[] = [];
	const close = vi.fn();
	const connect = vi.fn();
	const transport: PrivateTransport = {
		connect,
		send: (message) => {
			if (!isOpen) return false;
			sent.push(message);
			return true;
		},
		isOpen: () => isOpen,
		stop: vi.fn(),
		close,
	};
	const options: PrivateConversationSessionOptions = {
		socketUrl: "wss://example.test/private",
		auth: {
			waitForUser: async () => true,
			getIdToken: async () => "token",
		},
		signal: new AbortController().signal,
		createMessageId: () => "client-1",
		createTransport: (_url, _auth, nextHandlers) => {
			handlers = nextHandlers;
			return transport;
		},
	};
	const session = createPrivateConversationSession(options);
	const receive = (message: PrivateServerMessage): void => {
		handlers?.onMessage(message);
	};
	return {
		session,
		sent,
		receive,
		connect,
		close,
		transport,
		handlers: () => handlers,
	};
}

describe("createPrivateConversationSession", () => {
	it("connects and publishes transport status and incoming messages", () => {
		const { session, connect, receive } = setup();
		const listener = vi.fn();
		session.subscribe(listener);
		session.connect();
		expect(connect).toHaveBeenCalledOnce();

		receive({
			type: "message",
			seq: 1,
			messageId: "m1",
			senderId: "user-2",
			text: "hello",
			createdAt: 100,
		});
		expect(
			session.getSnapshot().conversation.messages.map((item) => item.text),
		).toEqual(["hello"]);
		expect(listener).toHaveBeenCalledTimes(2);
	});

	it("adds an optimistic pending message and sends it with a stable client id", () => {
		const { session, sent } = setup();
		expect(session.send("hello")).toBe("client-1");
		expect(sent).toEqual([
			{ type: "send_message", clientMessageId: "client-1", text: "hello" },
		]);
		expect(session.getSnapshot().conversation.pending).toMatchObject([
			{
				clientMessageId: "client-1",
				text: "hello",
				status: "sending",
			},
		]);
	});

	it("does not create pending messages when disconnected or text is blank", () => {
		const offline = setup(false).session;
		expect(offline.send("hello")).toBeNull();
		expect(offline.getSnapshot().conversation.pending).toEqual([]);

		const online = setup().session;
		expect(online.send("  ")).toBeNull();
		expect(online.getSnapshot().conversation.pending).toEqual([]);
	});

	it("marks duplicate acknowledgements and requests history for reconciliation", () => {
		const { session, sent, receive } = setup();
		session.send("hello");
		receive({ type: "message_duplicate", messageId: "client-1" });

		expect(
			session.getSnapshot().conversation.pending[0]?.status,
		).toBe("acknowledged");
		expect(sent.at(-1)).toEqual({ type: "request_history" });

		receive({
			type: "history",
			messages: [
				{
					type: "message",
					seq: 1,
					messageId: "client-1",
					senderId: "user-1",
					text: "hello",
					createdAt: 100,
				},
			],
			hasMore: false,
		});
		expect(session.getSnapshot().conversation.pending).toEqual([]);
	});

	it("requests older history using the current cursor only when more exists", () => {
		const { session, sent, receive } = setup();
		expect(session.loadOlderHistory()).toBe(false);

		receive({
			type: "history",
			messages: [
				{
					type: "message",
					seq: 8,
					messageId: "m8",
					senderId: "user-2",
					text: "older",
					createdAt: 800,
				},
			],
			hasMore: true,
		});
		expect(session.loadOlderHistory()).toBe(true);
		expect(sent.at(-1)).toEqual({ type: "request_history", beforeSeq: 8 });
	});

	it("forwards server errors to the supplied callback", () => {
		const onError = vi.fn();
		const setupResult = setup();
		let handlers: PrivateTransportHandlers | undefined;
		const session = createPrivateConversationSession({
			socketUrl: "wss://example.test/private",
			auth: {
				waitForUser: async () => true,
				getIdToken: async () => "token",
			},
			signal: new AbortController().signal,
			createTransport: (_url, _auth, nextHandlers) => {
				handlers = nextHandlers;
				return setupResult.transport;
			},
			onError,
		});
		handlers?.onMessage({ type: "error", code: "invalid", message: "Nope" });
		expect(onError).toHaveBeenCalledWith("invalid", "Nope");
		session.close();
	});
});
