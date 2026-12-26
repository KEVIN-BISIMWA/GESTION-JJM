const DATABASE_NAME = 'jjm-shop-workspace';
const STORE_NAME = 'workspaces';
const DATABASE_VERSION = 1;

function openWorkspaceDatabase() {
	return new Promise((resolve, reject) => {
		if (!('indexedDB' in window)) {
			reject(new Error('Le stockage hors ligne n’est pas disponible dans ce navigateur.'));
			return;
		}
		const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
		request.onupgradeneeded = () => {
			if (!request.result.objectStoreNames.contains(STORE_NAME)) {
				request.result.createObjectStore(STORE_NAME, { keyPath: 'uid' });
			}
		};
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error || new Error('Impossible d’ouvrir le stockage local.'));
		request.onblocked = () => reject(new Error('Fermez les autres onglets de JJM SHOP puis réessayez.'));
	});
}

function transactionResult(transaction) {
	return new Promise((resolve, reject) => {
		transaction.oncomplete = () => resolve();
		transaction.onerror = () => reject(transaction.error || new Error('Échec du stockage local.'));
		transaction.onabort = () => reject(transaction.error || new Error('Le stockage local a été annulé.'));
	});
}

export async function readOfflineWorkspace(uid) {
	const database = await openWorkspaceDatabase();
	try {
		const transaction = database.transaction(STORE_NAME, 'readonly');
		const request = transaction.objectStore(STORE_NAME).get(uid);
		const result = await new Promise((resolve, reject) => {
			request.onsuccess = () => resolve(request.result || null);
			request.onerror = () => reject(request.error || new Error('Impossible de lire les données locales.'));
		});
		await transactionResult(transaction);
		return result;
	} finally {
		database.close();
	}
}

export async function writeOfflineWorkspace(uid, state) {
	const database = await openWorkspaceDatabase();
	try {
		const transaction = database.transaction(STORE_NAME, 'readwrite');
		transaction.objectStore(STORE_NAME).put({ uid, ...state, updatedAt: Date.now() });
		await transactionResult(transaction);
	} finally {
		database.close();
	}
}
