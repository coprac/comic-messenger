import {
	createRemoteJWKSet,
	customFetch,
	type JWTVerifyGetKey,
	jwtVerify,
} from "jose";

const FIREBASE_PROJECT_ID = "comic-messenger";
const FIREBASE_ISSUER = `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`;

const FIREBASE_JWKS = createRemoteJWKSet(
	new URL(
		"https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com",
	),
	{
		[customFetch]: (url, options) => globalThis.fetch(url, options),
	},
);

export interface FirebaseIdentity {
	uid: string;
	email?: string;
	emailVerified?: boolean;
}

export async function verifyFirebaseIdToken(
	token: string,
	jwks: JWTVerifyGetKey = FIREBASE_JWKS,
): Promise<FirebaseIdentity> {
	const { payload } = await jwtVerify(token, jwks, {
		algorithms: ["RS256"],
		issuer: FIREBASE_ISSUER,
		audience: FIREBASE_PROJECT_ID,
		requiredClaims: ["exp", "iat", "auth_time", "sub"],
	});

	const now = Math.floor(Date.now() / 1000);

	if (
		typeof payload.sub !== "string" ||
		payload.sub.length === 0 ||
		payload.sub.length > 128
	) {
		throw new Error("Invalid Firebase user ID");
	}

	if (
		typeof payload.iat !== "number" ||
		!Number.isFinite(payload.iat) ||
		payload.iat > now + 60
	) {
		throw new Error("Invalid Firebase token issue time");
	}

	if (
		typeof payload.auth_time !== "number" ||
		!Number.isFinite(payload.auth_time) ||
		payload.auth_time > now + 60
	) {
		throw new Error("Invalid Firebase authentication time");
	}

	return {
		uid: payload.sub,
		...(typeof payload.email === "string" ? { email: payload.email } : {}),
		...(typeof payload.email_verified === "boolean"
			? { emailVerified: payload.email_verified }
			: {}),
	};
}
