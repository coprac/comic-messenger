import { getFirebaseIdToken, waitForFirebaseUser } from "./auth.js";
import { createPrivateConversationSession } from "./privateConversationSession.js";

function node<K extends keyof HTMLElementTagNameMap>(
	tag: K,
	className?: string,
	text?: string,
): HTMLElementTagNameMap[K] {
	const element = document.createElement(tag);
	if (className) element.className = className;
	if (text !== undefined) element.textContent = text;
	return element;
}

export function createPrivateConversationUI(): (
	conversationId: string,
) => void {
	const dialog = node("dialog", "private-chat-dialog");
	dialog.setAttribute("aria-labelledby", "private-chat-title");
	const header = node("header", "dialog-titlebar", "Conversation privée");
	header.id = "private-chat-title";
	const status = node("p", "private-chat-status", "Connexion…");
	status.setAttribute("role", "status");
	const historyButton = node(
		"button",
		"private-secondary",
		"Charger les anciens messages",
	);
	historyButton.type = "button";
	historyButton.hidden = true;
	const transcript = node("ol", "private-chat-transcript");
	const form = node("form", "private-chat-composer");
	const input = node("textarea");
	input.rows = 2;
	input.maxLength = 4000;
	input.placeholder = "Votre message…";
	input.setAttribute("aria-label", "Votre message");
	const send = node("button", "private-primary", "Envoyer");
	send.type = "submit";
	const close = node("button", "private-secondary", "Fermer");
	close.type = "button";
	const actions = node("div", "private-dialog-actions");
	actions.append(historyButton, close);
	form.append(input, send);
	dialog.append(header, status, transcript, form, actions);
	document.body.append(dialog);

	let controller: AbortController | null = null;
	let session: ReturnType<typeof createPrivateConversationSession> | null =
		null;
	let unsubscribe: (() => void) | null = null;
	let currentUserId = "";
	let historyLoadingBeforeSeq: number | null = null;
	let previousFirstSeq: number | undefined;

	const cleanup = (): void => {
		unsubscribe?.();
		unsubscribe = null;
		session?.close(1000, "Conversation closed");
		session = null;
		controller?.abort();
		controller = null;
		historyLoadingBeforeSeq = null;
		historyButton.disabled = false;
		previousFirstSeq = undefined;
	};

	const render = (): void => {
		if (!session) return;
		const snapshot = session.getSnapshot();
		const previousScrollHeight = transcript.scrollHeight;
		const previousScrollTop = transcript.scrollTop;
		const wasAtBottom =
			transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight <
			48;
		const firstSeq = snapshot.conversation.messages[0]?.seq;
		status.textContent =
			snapshot.status.kind === "authenticated"
				? "Connecté"
				: snapshot.status.kind === "closed"
					? snapshot.status.detail
					: snapshot.status.kind === "reconnecting"
						? "Reconnexion…"
						: "Connexion…";
		historyButton.hidden = !snapshot.conversation.hasMoreHistory;
		if (
			historyLoadingBeforeSeq !== null &&
			(snapshot.conversation.beforeSeq !== historyLoadingBeforeSeq ||
				!snapshot.conversation.hasMoreHistory)
		) {
			historyLoadingBeforeSeq = null;
			historyButton.disabled = false;
			historyButton.textContent = "Charger les anciens messages";
		}
		const fragment = document.createDocumentFragment();
		for (const message of snapshot.conversation.messages) {
			const item = node(
				"li",
				message.senderId === currentUserId
					? "private-chat-message mine"
					: "private-chat-message",
			);
			const author = node(
				"strong",
				undefined,
				message.senderId === currentUserId ? "Vous" : "Correspondant",
			);
			const body = node("p", undefined, message.text);
			const time = node(
				"time",
				undefined,
				new Date(message.createdAt).toLocaleString(),
			);
			item.append(author, body, time);
			fragment.append(item);
		}
		for (const pending of snapshot.conversation.pending) {
			const item = node("li", "private-chat-message mine pending");
			const body = node("p", undefined, pending.text);
			const label =
				pending.status === "failed"
					? "Échec de l’envoi"
					: pending.status === "acknowledged"
						? "Envoyé, confirmation en cours…"
						: "Envoi…";
			item.append(body, node("small", undefined, label));
			fragment.append(item);
		}
		transcript.replaceChildren(fragment);
		if (wasAtBottom) {
			transcript.scrollTop = transcript.scrollHeight;
		} else if (
			previousFirstSeq !== undefined &&
			firstSeq !== undefined &&
			firstSeq < previousFirstSeq
		) {
			// Keep the same visible message in place when older history is prepended.
			transcript.scrollTop =
				previousScrollTop + transcript.scrollHeight - previousScrollHeight;
		}
		previousFirstSeq = firstSeq;
	};

	const open = async (conversationId: string): Promise<void> => {
		cleanup();
		const activeController = new AbortController();
		controller = activeController;
		transcript.replaceChildren();
		historyButton.disabled = false;
		historyButton.textContent = "Charger les anciens messages";
		historyLoadingBeforeSeq = null;
		previousFirstSeq = undefined;
		input.value = "";
		status.textContent = "Connexion…";
		if (!dialog.open) dialog.showModal();
		try {
			const user = await waitForFirebaseUser();
			if (activeController.signal.aborted) return;
			if (!user)
				throw new Error(
					"Connectez-vous avec Google pour ouvrir cette conversation.",
				);
			currentUserId = user.uid;
			session = createPrivateConversationSession({
				socketUrl: `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/api/private/conversations/${encodeURIComponent(conversationId)}/websocket`,
				auth: {
					waitForUser: async () => (await waitForFirebaseUser()) !== null,
					getIdToken: getFirebaseIdToken,
				},
				signal: controller.signal,
				onError: (_code, message) => {
					status.textContent = message;
				},
			});
			unsubscribe = session.subscribe(render);
			session.connect();
			input.focus();
		} catch (error) {
			if (activeController.signal.aborted) return;
			status.textContent =
				error instanceof Error ? error.message : String(error);
		}
	};

	form.addEventListener("submit", (event) => {
		event.preventDefault();
		if (!session) return;
		const text = input.value.trim();
		if (!text) return;
		const sent = session.send(text);
		if (sent) input.value = "";
		else status.textContent = "Message non envoyé : vérifiez la connexion.";
		input.focus();
	});
	historyButton.addEventListener("click", () => {
		if (!session || historyButton.disabled) return;
		const beforeSeq = session.getSnapshot().conversation.beforeSeq;
		if (beforeSeq === undefined || !session.loadOlderHistory()) {
			status.textContent = "Impossible de charger l’historique pour le moment.";
			return;
		}
		historyLoadingBeforeSeq = beforeSeq;
		historyButton.disabled = true;
		historyButton.textContent = "Chargement…";
	});
	close.addEventListener("click", () => dialog.close());
	dialog.addEventListener("close", cleanup);
	return (conversationId) => void open(conversationId);
}
