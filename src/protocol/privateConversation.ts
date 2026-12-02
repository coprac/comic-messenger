/**
 * Private conversation protocol.
 * Separate from the public room protocol.
 */

export interface AuthenticateMessage {
	type: "authenticate";
	token: string;
}

export interface SendPrivateMessage {
	type: "send_message";
	clientMessageId: string;
	text: string;
}

export interface RequestPrivateHistory {
	type: "request_history";
	beforeSeq?: number;
	limit?: number;
}

export type PrivateClientMessage =
	| AuthenticateMessage
	| SendPrivateMessage
	| RequestPrivateHistory;

export interface PrivateAuthenticated {
	type: "authenticated";
}

export interface PrivateMessage {
	type: "message";
	seq: number;
	messageId: string;
	senderId: string;
	text: string;
	createdAt: number;
}

export interface PrivateHistory {
	type: "history";
	messages: PrivateMessage[];
	hasMore: boolean;
}

export interface PrivateMessageDuplicate {
	type: "message_duplicate";
	messageId: string;
}

export interface PrivateError {
	type: "error";
	code: string;
	message: string;
}

export type PrivateServerMessage =
	| PrivateAuthenticated
	| PrivateMessage
	| PrivateHistory
	| PrivateMessageDuplicate
	| PrivateError;
