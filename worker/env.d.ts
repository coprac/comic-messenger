interface Env {
	VAPID_PUBLIC_KEY?: string;
	VAPID_PRIVATE_KEY?: string;
	VAPID_SUBJECT?: string;
	USER_DIRECTORY: DurableObjectNamespace;
}

declare namespace Cloudflare {
	interface Env {
		VAPID_PUBLIC_KEY?: string;
		VAPID_PRIVATE_KEY?: string;
		VAPID_SUBJECT?: string;
		USER_DIRECTORY: DurableObjectNamespace;
	}
}
