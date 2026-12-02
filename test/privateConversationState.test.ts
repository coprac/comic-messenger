import { describe, expect, it } from "vitest";
import { PrivateConversationState } from "../src/browser/privateConversationState.js";
import type {
	PrivateHistory,
	PrivateMessage,
} from "../src/protocol/privateConversation.js";

function message(
	seq: number,
	messageId: string,
	text = `message ${seq}`,
): PrivateMessage {
	return {
		type: "message",
		seq,
		messageId,
		senderId: "user-1",
		text,
		createdAt: seq * 100,
	};
}

describe("PrivateConversationState", () => {
	it("merges live messages and history in chronological order", () => {
		const state = new PrivateConversationState();
		state.receiveMessage(message(4, "m4"));
		state.receiveHistory({
			type: "history",
			messages: [message(2, "m2"), message(3, "m3")],
			hasMore: true,
		});

		expect(state.getSnapshot().messages.map((item) => item.seq)).toEqual([
			2, 3, 4,
		]);
		expect(state.getSnapshot()).toMatchObject({
			hasMoreHistory: true,
			beforeSeq: 2,
		});
	});

	it("deduplicates overlapping history and live delivery by message id", () => {
		const state = new PrivateConversationState();
		state.receiveMessage(message(1, "same"));
		state.receiveHistory({
			type: "history",
			messages: [message(1, "same"), message(2, "next")],
			hasMore: false,
		} satisfies PrivateHistory);

		expect(state.getSnapshot().messages).toHaveLength(2);
	});

	it("does not allow two different messages to occupy the same sequence", () => {
		const state = new PrivateConversationState();
		state.receiveMessage(message(1, "first"));
		state.receiveMessage(message(1, "conflict"));

		expect(state.getSnapshot().messages.map((item) => item.messageId)).toEqual([
			"first",
		]);
	});

	it("removes an optimistic message when its live server message arrives", () => {
		const state = new PrivateConversationState();
		state.addPending("client-1", "hello", 10);

		state.receiveMessage(message(1, "client-1", "hello"));

		expect(state.getSnapshot().pending).toEqual([]);
		expect(state.getSnapshot().messages).toHaveLength(1);
	});

	it("retains duplicate acknowledgements as acknowledged until history arrives", () => {
		const state = new PrivateConversationState();
		state.addPending("client-1", "hello", 10);
		state.acknowledgeDuplicate("client-1");

		expect(state.getSnapshot().pending[0]?.status).toBe("acknowledged");

		state.receiveHistory({
			type: "history",
			messages: [message(1, "client-1", "hello")],
			hasMore: false,
		});

		expect(state.getSnapshot().pending).toEqual([]);
	});

	it("tracks failed sends and exposes the cursor for older history", () => {
		const state = new PrivateConversationState();
		state.addPending("client-1", "hello", 10);
		state.markPendingFailed("client-1");
		state.receiveHistory({
			type: "history",
			messages: [message(8, "m8"), message(9, "m9")],
			hasMore: true,
		});

		expect(state.getSnapshot()).toMatchObject({
			beforeSeq: 8,
			hasMoreHistory: true,
			pending: [{ clientMessageId: "client-1", status: "failed" }],
		});
	});
});
