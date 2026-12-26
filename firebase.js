import { initializeApp } from 'firebase/app';
import { browserLocalPersistence, initializeAuth } from 'firebase/auth';
import { initializeFirestore, persistentLocalCache } from 'firebase/firestore';

const requiredConfig = {
	apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
	authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
	projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
	storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
	messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
	appId: import.meta.env.VITE_FIREBASE_APP_ID
};

const missingConfig = Object.entries(requiredConfig)
	.filter(([, value]) => !value)
	.map(([key]) => key);

if (missingConfig.length) {
	throw new Error(`Configuration Firebase manquante : ${missingConfig.join(', ')}`);
}

export const app = initializeApp(requiredConfig);
export const auth = initializeAuth(app, { persistence: browserLocalPersistence });
export const db = initializeFirestore(app, { localCache: persistentLocalCache() });
