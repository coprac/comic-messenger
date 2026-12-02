import type { PrivateServerMessage } from "../protocol/privateConversation.js";
import {
	createPrivateTransport,
	type PrivateAuth,
	type PrivateOutgoingMessage,
	type PrivateTransport,
	type PrivateTransportHandlers,
	type PrivateTransportStatus,
} from "../transports/private/privateTransport.js";
import {
	type PrivateConversationSnapshot,
	PrivateConversationState,
} from "./privateConversationState.js";

export interface PrivateConversationSessionOptions {
	socketUrl: string;
	auth: PrivateAuth;
	signal: AbortSignal;
	createTransport?: (
		socketUrl: string,
		auth: PrivateAuth,
		handlers: PrivateTransportHandlers,
		signal: AbortSignal,
	) => PrivateTransport;
	createMessageId?: () => string;
	onError?: (code: string, message: string) => void;
}

export interface PrivateConversationSessionSnapshot {
	conversation: PrivateConversationSnapshot;
	status: PrivateTransportStatus;
}

export interface PrivateConversationSession {
	connect(): void;
	subscribe(
		listener: (snapshot: PrivateConversationSessionSnapshot) => void,
	): () => void;
	getSnapshot(): PrivateConversationSessionSnapshot;
	send(text: string): string | null;
	loadOlderHistory(): boolean;
	close(code?: number, reason?: string): void;
}

const createMessageId = (): string => crypto.randomUUID();

export function createPrivateConversationSession(
	options: PrivateConversationSessionOptions,
): PrivateConversationSession {
	const state = new PrivateConversationState();
	const listeners = new Set<
		(snapshot: PrivateConversationSessionSnapshot) => void
	>();
	let status: PrivateTransportStatus = { kind: "connecting" };

	const getSnapshot = (): PrivateConversationSessionSnapshot => ({
		conversation: state.getSnapshot(),
		status,
	});

	const notify = (): void => {
		const snapshot = getSnapshot();
		for (const listener of listeners) listener(snapshot);
	};

	let transport: PrivateTransport;
	const handleMessage = (message: PrivateServerMessage): void => {
		switch (message.type) {
			case "message":
				state.receiveMessage(message);
				notify();
				break;
			case "history":
				state.receiveHistory(message);
				notify();
				break;
			case "message_duplicate":
				state.acknowledgeDuplicate(message.messageId);
				notify();
				// A duplicate can be the only acknowledgement after a lost socket.
				// Fetch canonical history to reconcile the optimistic message.
				transport.send({ type: "request_history" });
				break;
			case "error":
				options.onError?.(message.code, message.message);
				break;
		}
	};

	const handleStatus = (next: PrivateTransportStatus): void => {
		status = next;
		notify();
	};

	const transportFactory = options.createTransport ?? createPrivateTransport;
	transport = transportFactory(
		options.socketUrl,
		options.auth,
		{ onMessage: handleMessage, onStatus: handleStatus },
		options.signal,
	);

	return {
		connect: () => transport.connect(),
		subscribe: (listener) => {
			listeners.add(listener);
			listener(getSnapshot());
			return () => listeners.delete(listener);
		},
		getSnapshot,
		send: (text) => {
			if (!text.trim() || !transport.isOpen()) return null;

			const clientMessageId = (options.createMessageId ?? createMessageId)();
			state.addPending(clientMessageId, text);
			notify();

			const sent = transport.send({
				type: "send_message",
				clientMessageId,
				text,
			} satisfies PrivateOutgoingMessage);

			if (!sent) {
				state.markPendingFailed(clientMessageId);
				notify();
				return null;
			}

			return clientMessageId;
		},
		loadOlderHistory: () => {
			const snapshot = state.getSnapshot();
			if (!snapshot.hasMoreHistory || snapshot.beforeSeq === undefined)
				return false;

			return transport.send({
				type: "request_history",
				beforeSeq: snapshot.beforeSeq,
			});
		},
		close: (code, reason) => transport.close(code, reason),
	};
}
