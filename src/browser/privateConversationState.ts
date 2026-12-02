import type {
	PrivateHistory,
	PrivateMessage,
} from "../protocol/privateConversation.js";

export type PendingPrivateMessageStatus = "sending" | "acknowledged" | "failed";

export interface PendingPrivateMessage {
	clientMessageId: string;
	text: string;
	createdAt: number;
	status: PendingPrivateMessageStatus;
}

export interface PrivateConversationSnapshot {
	messages: PrivateMessage[];
	pending: PendingPrivateMessage[];
	hasMoreHistory: boolean;
	beforeSeq: number | undefined;
}

export class PrivateConversationState {
	private readonly messagesById = new Map<string, PrivateMessage>();
	private readonly messageIdBySeq = new Map<number, string>();
	private readonly pendingById = new Map<string, PendingPrivateMessage>();
	private hasMoreHistory = false;

	addPending(
		clientMessageId: string,
		text: string,
		createdAt = Date.now(),
	): void {
		if (this.messagesById.has(clientMessageId)) return;
		this.pendingById.set(clientMessageId, {
			clientMessageId,
			text,
			createdAt,
			status: "sending",
		});
	}

	markPendingFailed(clientMessageId: string): void {
		const pending = this.pendingById.get(clientMessageId);
		if (pending) pending.status = "failed";
	}

	receiveMessage(message: PrivateMessage): void {
		this.mergeMessage(message);
		if (this.messagesById.get(message.messageId)?.seq === message.seq) {
			this.pendingById.delete(message.messageId);
		}
	}

	receiveHistory(history: PrivateHistory): void {
		for (const message of history.messages) {
			this.mergeMessage(message);
			if (this.messagesById.get(message.messageId)?.seq === message.seq) {
				this.pendingById.delete(message.messageId);
			}
		}
		this.hasMoreHistory = history.hasMore;
	}

	acknowledgeDuplicate(messageId: string): void {
		const pending = this.pendingById.get(messageId);
		if (pending) pending.status = "acknowledged";
	}

	getSnapshot(): PrivateConversationSnapshot {
		const messages = [...this.messagesById.values()].sort(
			(a, b) => a.seq - b.seq,
		);
		const pending = [...this.pendingById.values()].sort(
			(a, b) => a.createdAt - b.createdAt,
		);
		const firstSeq = messages[0]?.seq;

		return {
			messages,
			pending,
			hasMoreHistory: this.hasMoreHistory,
			beforeSeq: firstSeq === undefined ? undefined : firstSeq,
		};
	}

	private mergeMessage(message: PrivateMessage): void {
		const existingIdForSeq = this.messageIdBySeq.get(message.seq);
		if (existingIdForSeq && existingIdForSeq !== message.messageId) return;

		const existing = this.messagesById.get(message.messageId);
		if (existing && existing.seq !== message.seq) return;

		this.messagesById.set(message.messageId, message);
		this.messageIdBySeq.set(message.seq, message.messageId);
	}
}
