import type {
	PrivateClientMessage,
	PrivateServerMessage,
} from "../../protocol/privateConversation.js";
import {
	describeWebSocketClose,
	reconnectDelay,
	shouldReconnect,
} from "../reconnect.js";

export interface PrivateAuth {
	waitForUser(): Promise<boolean>;
	getIdToken(): Promise<string | null>;
}

export type PrivateTransportStatus =
	| { kind: "connecting" }
	| { kind: "reconnecting" }
	| { kind: "authenticated" }
	| { kind: "closed"; detail: string };

export interface PrivateTransportHandlers {
	onMessage: (message: PrivateServerMessage) => void;
	onStatus: (status: PrivateTransportStatus) => void;
}

export type PrivateOutgoingMessage = Exclude<
	PrivateClientMessage,
	{ type: "authenticate" }
>;

export interface PrivateTransport {
	connect(): void;
	send(message: PrivateOutgoingMessage): boolean;
	isOpen(): boolean;
	stop(): void;
	close(code?: number, reason?: string): void;
}

function parseServerMessage(raw: unknown): PrivateServerMessage | null {
	if (typeof raw !== "string") return null;

	try {
		const value: unknown = JSON.parse(raw);

		if (typeof value !== "object" || value === null || !("type" in value)) {
			return null;
		}

		const type = value.type;

		if (
			type !== "authenticated" &&
			type !== "message" &&
			type !== "history" &&
			type !== "message_duplicate" &&
			type !== "error"
		) {
			return null;
		}

		return value as PrivateServerMessage;
	} catch {
		return null;
	}
}

export function createPrivateTransport(
	socketUrl: string,
	auth: PrivateAuth,
	handlers: PrivateTransportHandlers,
	signal: AbortSignal,
): PrivateTransport {
	let socket: WebSocket | null = null;
	let reconnectTimer: number | undefined;
	let reconnectAttempt = 0;
	let authenticated = false;
	let stopped = false;

	const isCurrentSocket = (candidate: WebSocket): boolean =>
		socket === candidate;

	const scheduleReconnect = (): void => {
		if (stopped || signal.aborted || reconnectTimer !== undefined) return;

		handlers.onStatus({ kind: "reconnecting" });

		const delay = reconnectDelay(reconnectAttempt);
		reconnectAttempt++;

		reconnectTimer = window.setTimeout(() => {
			reconnectTimer = undefined;
			connect();
		}, delay);
	};

	const connect = (): void => {
		if (stopped || signal.aborted) return;
		if (socket !== null && socket.readyState !== WebSocket.CLOSED) return;

		authenticated = false;
		handlers.onStatus({ kind: "connecting" });

		const next = new WebSocket(socketUrl);
		socket = next;

		next.addEventListener("open", async () => {
			try {
				const hasUser = await auth.waitForUser();

				if (!isCurrentSocket(next) || next.readyState !== WebSocket.OPEN)
					return;

				if (!hasUser) {
					next.close(1008, "Google authentication required");
					return;
				}

				const token = await auth.getIdToken();

				if (!isCurrentSocket(next) || next.readyState !== WebSocket.OPEN)
					return;

				if (!token) {
					next.close(1008, "Firebase token unavailable");
					return;
				}

				next.send(JSON.stringify({ type: "authenticate", token }));
			} catch {
				if (isCurrentSocket(next) && next.readyState === WebSocket.OPEN) {
					next.close(4000, "Authentication initialization failed");
				}
			}
		});

		next.addEventListener("message", (event: MessageEvent) => {
			if (!isCurrentSocket(next)) return;

			const message = parseServerMessage(event.data);

			if (!message) {
				next.close(1007, "Invalid server message");
				return;
			}

			if (message.type === "authenticated") {
				if (authenticated) {
					next.close(1002, "Duplicate authentication response");
					return;
				}

				authenticated = true;
				reconnectAttempt = 0;
				handlers.onStatus({ kind: "authenticated" });
				// Every successful authentication starts a fresh history sync,
				// including sockets opened by the reconnect loop.
				next.send(JSON.stringify({ type: "request_history" }));
				return;
			}

			if (!authenticated) {
				next.close(1008, "Authentication required");
				return;
			}

			handlers.onMessage(message);
		});

		next.addEventListener("close", (event) => {
			if (!isCurrentSocket(next)) return;

			socket = null;
			authenticated = false;

			if (stopped || signal.aborted) return;

			const detail = describeWebSocketClose(event.code, event.reason);

			if (!shouldReconnect(event.code)) {
				stopped = true;
				handlers.onStatus({ kind: "closed", detail });
				return;
			}

			scheduleReconnect();
		});
	};

	const stop = (): void => {
		stopped = true;

		if (reconnectTimer !== undefined) {
			window.clearTimeout(reconnectTimer);
			reconnectTimer = undefined;
		}
	};

	const close = (code?: number, reason?: string): void => {
		stop();
		socket?.close(code, reason);
	};

	const handleOffline = (): void => {
		if (socket?.readyState === WebSocket.OPEN) {
			socket.close(4000, "offline");
		}
	};

	const handleOnline = (): void => {
		if (socket === null && !stopped) {
			reconnectAttempt = 0;
			connect();
		}
	};

	window.addEventListener("offline", handleOffline, { signal });
	window.addEventListener("online", handleOnline, { signal });
	signal.addEventListener("abort", stop, { once: true });

	return {
		connect,
		send: (message) => {
			if (!authenticated || socket?.readyState !== WebSocket.OPEN) {
				return false;
			}

			socket.send(JSON.stringify(message));
			return true;
		},
		isOpen: () => authenticated && socket?.readyState === WebSocket.OPEN,
		stop,
		close,
	};
}
