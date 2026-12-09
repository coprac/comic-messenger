import { getFirebaseIdToken, onUserChanged, signInWithGoogle } from "./auth.js";
import { createPrivateConversationUI } from "./privateConversationUI.js";

interface Profile {
	username: string;
}

interface Invitation {
	id: string;
	conversationId: string;
	fromUsername: string;
	status: string;
	createdAt: number;
}

async function api<T>(
	path: string,
	method = "GET",
	body?: unknown,
): Promise<T> {
	const token = await getFirebaseIdToken();
	if (!token)
		throw new Error(
			"Connectez-vous avec Google pour utiliser les conversations privées.",
		);
	const response = await fetch(path, {
		method,
		headers: {
			Authorization: `Bearer ${token}`,
			...(body === undefined ? {} : { "Content-Type": "application/json" }),
		},
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
	const payload = (await response.json().catch(() => ({}))) as T & {
		error?: string;
	};
	if (!response.ok)
		throw new Error(payload.error ?? `Erreur serveur (${response.status})`);
	return payload;
}

function make<K extends keyof HTMLElementTagNameMap>(
	tag: K,
	className?: string,
	text?: string,
): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

export function wirePrivateInvitations(): void {
	const openPrivateConversation = createPrivateConversationUI();
	const actions = document.querySelector(".titlebar-actions");
	if (!actions) return;

	const openButton = make("button", "titlebar-button", "Privé");
	openButton.type = "button";
	openButton.hidden = true;
	openButton.setAttribute("aria-haspopup", "dialog");
	actions.prepend(openButton);

	const dialog = make("dialog", "private-dialog");
	dialog.setAttribute("aria-labelledby", "private-dialog-title");
	const header = make("header", "dialog-titlebar", "Conversations privées");
	header.id = "private-dialog-title";
	const content = make("div", "private-dialog-content");
	const status = make("p", "private-status");
	status.setAttribute("role", "status");
	const profileSection = make("section", "private-section");
	const profileTitle = make("h2", undefined, "Votre identifiant public");
	const profileHelp = make(
		"p",
		"private-help",
		"Choisissez un identifiant unique. Il sera visible par les personnes que vous invitez ; votre adresse Google reste privée.",
	);
	const profileForm = make("form", "private-inline-form");
	const username = make("input");
	username.type = "text";
	username.placeholder = "@username";
	username.autocomplete = "username";
	username.minLength = 3;
	username.maxLength = 21;
	username.required = true;
	username.setAttribute("aria-label", "Identifiant public");
	const saveProfile = make("button", undefined, "Enregistrer");
	saveProfile.type = "submit";
	profileForm.append(username, saveProfile);
	profileSection.append(profileTitle, profileHelp, profileForm);

	const createSection = make("section", "private-section");
	createSection.append(make("h2", undefined, "Nouvelle conversation"));
	const createButton = make(
		"button",
		"private-primary",
		"Créer une conversation",
	);
	createButton.type = "button";
	const shareButton = make(
		"button",
		"private-secondary",
		"Créer un lien de partage",
	);
	shareButton.type = "button";
	shareButton.hidden = true;
	const shareLinkOutput = make("input");
	shareLinkOutput.type = "url";
	shareLinkOutput.readOnly = true;
	shareLinkOutput.placeholder = "Le lien de partage apparaîtra ici";
	shareLinkOutput.setAttribute(
		"aria-label",
		"Lien d'invitation à la conversation",
	);
	shareLinkOutput.hidden = true;
	const copyShareLink = make("button", "private-secondary", "Copier le lien");
	const revokeShareLink = make(
		"button",
		"private-secondary",
		"Révoquer le lien",
	);
	revokeShareLink.type = "button";
	revokeShareLink.hidden = true;
	copyShareLink.type = "button";
	copyShareLink.hidden = true;
	const conversationInfo = make("p", "private-help");
	const inviteForm = make("form", "private-inline-form");
	const inviteUsername = make("input");
	inviteUsername.type = "text";
	inviteUsername.placeholder = "@username";
	inviteUsername.autocomplete = "off";
	inviteUsername.required = true;
	inviteUsername.setAttribute(
		"aria-label",
		"Identifiant de la personne à inviter",
	);
	const inviteButton = make("button", undefined, "Inviter");
	inviteButton.type = "submit";
	inviteForm.append(inviteUsername, inviteButton);
	inviteForm.hidden = true;
	createSection.append(
		createButton,
		conversationInfo,
		shareButton,
		shareLinkOutput,
		copyShareLink,
		revokeShareLink,
		inviteForm,
	);

	const inboxSection = make("section", "private-section");
	inboxSection.append(make("h2", undefined, "Invitations reçues"));
	const inbox = make("div", "private-inbox");
	const refreshButton = make("button", "private-secondary", "Actualiser");
	refreshButton.type = "button";
	inboxSection.append(refreshButton, inbox);

	const closeRow = make("div", "private-dialog-actions");
	const closeButton = make("button", "private-secondary", "Fermer");
	closeButton.type = "button";
	closeRow.append(closeButton);
	content.append(status, profileSection, createSection, inboxSection, closeRow);
	dialog.append(header, content);
	document.body.append(dialog);

	let activeConversationId: string | null = null;
	let currentProfile: Profile | null = null;

	const showError = (error: unknown): void => {
		status.textContent = error instanceof Error ? error.message : String(error);
		status.dataset.kind = "error";
	};
	const showMessage = (message: string): void => {
		status.textContent = message;
		status.dataset.kind = "success";
	};

	const loadProfile = async (): Promise<void> => {
		try {
			const result = await api<{ profile?: Profile }>("/api/profile");
			currentProfile = result.profile ?? null;
		} catch (error) {
			if (!(error instanceof Error) || error.message !== "Profile not found")
				throw error;
			currentProfile = null;
		}
		username.value = currentProfile?.username ?? "";
		profileHelp.textContent = currentProfile
			? `Votre identifiant public est @${currentProfile.username}.`
			: "Choisissez un identifiant unique. Votre adresse Google reste privée.";
	};

	const loadInbox = async (): Promise<void> => {
		inbox.replaceChildren(make("p", "private-help", "Chargement…"));
		try {
			const result = await api<{ invitations: Invitation[] }>(
				"/api/private/invitations",
			);
			inbox.replaceChildren();
			if (result.invitations.length === 0) {
				inbox.append(
					make("p", "private-help", "Aucune invitation en attente."),
				);
				return;
			}
			for (const invitation of result.invitations) {
				const item = make("article", "private-invitation");
				const description = make(
					"p",
					undefined,
					`@ ${invitation.fromUsername} vous invite à rejoindre une conversation.`,
				);
				const controls = make("div", "private-invitation-actions");
				for (const decision of ["accepted", "declined"] as const) {
					const button = make(
						"button",
						decision === "accepted" ? "private-primary" : "private-secondary",
						decision === "accepted" ? "Accepter" : "Refuser",
					);
					button.type = "button";
					button.addEventListener("click", async () => {
						button.disabled = true;
						try {
							await api(
								`/api/private/invitations/${encodeURIComponent(invitation.id)}/respond`,
								"POST",
								{ decision },
							);
							if (decision === "accepted") {
								conversationInfo.textContent = `Conversation rejointe : ${invitation.conversationId}`;
								showMessage(
									"Invitation acceptée. Vous êtes membre de la conversation.",
								);
								const openChat = make(
									"button",
									"private-primary",
									"Ouvrir la conversation",
								);
								openChat.type = "button";
								openChat.addEventListener("click", () =>
									openPrivateConversation(invitation.conversationId),
								);
								conversationInfo.replaceChildren(
									document.createTextNode(
										`Conversation rejointe : ${invitation.conversationId} `,
									),
									openChat,
								);
							} else {
								showMessage("Invitation refusée.");
							}
							await loadInbox();
						} catch (error) {
							button.disabled = false;
							showError(error);
						}
					});
					controls.append(button);
				}
				item.append(description, controls);
				inbox.append(item);
			}
		} catch (error) {
			inbox.replaceChildren(
				make(
					"p",
					"private-help",
					error instanceof Error ? error.message : String(error),
				),
			);
		}
	};

	profileForm.addEventListener("submit", async (event) => {
		event.preventDefault();
		saveProfile.disabled = true;
		try {
			const result = await api<{ profile: Profile }>("/api/profile", "POST", {
				username: username.value.trim(),
			});
			currentProfile = result.profile;
			username.value = result.profile.username;
			profileHelp.textContent = `Votre identifiant public est @${result.profile.username}.`;
			showMessage("Identifiant enregistré.");
		} catch (error) {
			showError(error);
		} finally {
			saveProfile.disabled = false;
		}
	});

	createButton.addEventListener("click", async () => {
		createButton.disabled = true;
		try {
			if (!currentProfile)
				throw new Error("Enregistrez d'abord votre identifiant public.");
			const result = await api<{ conversationId: string }>(
				"/api/private/conversations",
				"POST",
			);
			activeConversationId = result.conversationId;
			shareButton.hidden = false;
			shareLinkOutput.hidden = true;
			copyShareLink.hidden = true;
			revokeShareLink.hidden = true;
			shareLinkOutput.value = "";
			conversationInfo.textContent = `Conversation créée : ${result.conversationId}`;
			const openChat = make(
				"button",
				"private-primary",
				"Ouvrir la conversation",
			);
			openChat.type = "button";
			openChat.addEventListener("click", () =>
				openPrivateConversation(result.conversationId),
			);
			conversationInfo.append(" ", openChat);
			inviteForm.hidden = false;
			inviteUsername.focus();
			showMessage(
				"Conversation créée. Invitez une personne avec son @username.",
			);
		} catch (error) {
			showError(error);
		} finally {
			createButton.disabled = false;
		}
	});

	shareButton.addEventListener("click", async () => {
		if (!activeConversationId) return;
		shareButton.disabled = true;
		try {
			const result = await api<{ url: string; expiresAt: number }>(
				`/api/private/conversations/${encodeURIComponent(activeConversationId)}/share-links`,
				"POST",
			);
			// The Worker may see localhost when requests pass through the Codespaces dev proxy.
			// Rebuild the share URL from this browser's public origin instead.
			const invitePath = new URL(result.url).pathname;
			shareLinkOutput.value = new URL(
				invitePath,
				window.location.origin,
			).toString();
			shareLinkOutput.hidden = false;
			copyShareLink.hidden = false;
			revokeShareLink.hidden = false;
			showMessage(
				`Lien créé. Il expire le ${new Date(result.expiresAt).toLocaleString()} et ne peut être utilisé qu'une fois.`,
			);
		} catch (error) {
			showError(error);
		} finally {
			shareButton.disabled = false;
		}
	});

	revokeShareLink.addEventListener("click", async () => {
		const token = shareLinkOutput.value.split("/").at(-1);
		if (!token) return;
		revokeShareLink.disabled = true;
		try {
			await api(`/api/private/share-links/${token}/revoke`, "POST");
			shareLinkOutput.value = "";
			shareLinkOutput.hidden = true;
			copyShareLink.hidden = true;
			revokeShareLink.hidden = true;
			showMessage("Lien révoqué. Il ne peut plus être utilisé.");
		} catch (error) {
			showError(error);
			revokeShareLink.disabled = false;
		}
	});

	copyShareLink.addEventListener("click", async () => {
		if (!shareLinkOutput.value) return;
		try {
			await navigator.clipboard.writeText(shareLinkOutput.value);
			showMessage("Lien copié dans le presse-papiers.");
		} catch {
			shareLinkOutput.focus();
			shareLinkOutput.select();
			showMessage("Sélectionnez le lien pour le copier.");
		}
	});

	inviteForm.addEventListener("submit", async (event) => {
		event.preventDefault();
		if (!activeConversationId) return;
		inviteButton.disabled = true;
		try {
			await api(
				`/api/private/conversations/${encodeURIComponent(activeConversationId)}/invitations`,
				"POST",
				{ username: inviteUsername.value.trim() },
			);
			showMessage(`Invitation envoyée à ${inviteUsername.value.trim()}.`);
			inviteUsername.value = "";
		} catch (error) {
			showError(error);
		} finally {
			inviteButton.disabled = false;
		}
	});

	refreshButton.addEventListener("click", () => void loadInbox());
	openButton.addEventListener("click", async () => {
		status.textContent = "";
		dialog.showModal();
		try {
			await loadProfile();
		} catch (error) {
			showError(error);
		}
		await loadInbox();
	});
	closeButton.addEventListener("click", () => dialog.close());

	const inviteToken = location.pathname.match(
		/^\/invite\/([A-Za-z0-9_-]{43})$/,
	)?.[1];
	if (inviteToken) {
		const inviteDialog = make("dialog", "private-dialog");
		inviteDialog.setAttribute("aria-labelledby", "private-link-title");
		const inviteTitle = make(
			"header",
			"dialog-titlebar",
			"Invitation à une conversation privée",
		);
		inviteTitle.id = "private-link-title";
		const inviteStatus = make("p", "private-status", "Vérification du lien…");
		inviteStatus.setAttribute("role", "status");
		const acceptInvite = make(
			"button",
			"private-primary",
			"Rejoindre la conversation",
		);
		acceptInvite.type = "button";
		acceptInvite.disabled = true;
		const inviteClose = make("button", "private-secondary", "Fermer");
		inviteClose.type = "button";
		inviteClose.addEventListener("click", () => inviteDialog.close());
		inviteDialog.append(inviteTitle, inviteStatus, acceptInvite, inviteClose);
		document.body.append(inviteDialog);
		inviteDialog.showModal();
		let linkIsValid = false;
		void fetch(`/api/private/share-links/${inviteToken}`)
			.then(async (response) => {
				const payload = (await response.json().catch(() => ({}))) as {
					valid?: boolean;
					fromUsername?: string | null;
					error?: string;
				};
				if (!response.ok || !payload.valid)
					throw new Error(payload.error ?? "Ce lien n'est plus disponible.");
				linkIsValid = true;
				inviteStatus.textContent = payload.fromUsername
					? `@ ${payload.fromUsername} vous invite à rejoindre une conversation privée.`
					: "Vous êtes invité à rejoindre une conversation privée.";
				acceptInvite.disabled = false;
			})
			.catch((error: unknown) => {
				inviteStatus.textContent =
					error instanceof Error ? error.message : String(error);
			});
		acceptInvite.addEventListener("click", async () => {
			acceptInvite.disabled = true;
			try {
				if (!(await getFirebaseIdToken())) {
					await signInWithGoogle();
				}
				const result = await api<{ conversationId: string }>(
					`/api/private/share-links/${inviteToken}/claim`,
					"POST",
				);
				inviteStatus.textContent =
					"Vous avez rejoint la conversation. Vous pouvez maintenant l'ouvrir.";
				const openChat = make(
					"button",
					"private-primary",
					"Ouvrir la conversation",
				);
				openChat.type = "button";
				openChat.addEventListener("click", () => {
					inviteDialog.close();
					openPrivateConversation(result.conversationId);
				});
				inviteDialog.append(openChat);
			} catch (error) {
				inviteStatus.textContent =
					error instanceof Error ? error.message : String(error);
				acceptInvite.disabled = !linkIsValid;
			}
		});
	}

	onUserChanged((user) => {
		openButton.hidden = !user;
		if (!user) {
			currentProfile = null;
			activeConversationId = null;
			return;
		}
	});
}
