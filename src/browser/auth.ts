import { initializeApp } from "firebase/app";
import {
	GoogleAuthProvider,
	getAuth,
	onAuthStateChanged,
	signInWithPopup,
	signOut,
	type User,
} from "firebase/auth";

const firebaseConfig = {
	apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
	authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
	projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
	storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
	messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
	appId: import.meta.env.VITE_FIREBASE_APP_ID,
};

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const provider = new GoogleAuthProvider();

export function signInWithGoogle(): Promise<User> {
	return signInWithPopup(auth, provider).then((result) => result.user);
}

export function signOutUser(): Promise<void> {
	return signOut(auth);
}

export function onUserChanged(
	callback: (user: User | null) => void,
): () => void {
	return onAuthStateChanged(auth, callback);
}

// Wait until Firebase has restored the persisted authentication state.
export async function waitForFirebaseUser(): Promise<User | null> {
	await auth.authStateReady();
	return auth.currentUser;
}

export async function getFirebaseIdToken(): Promise<string | null> {
	const user = auth.currentUser;
	if (!user) return null;
	return user.getIdToken();
}
