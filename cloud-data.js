import {
	collection,
	doc,
	getDoc,
	getDocFromCache,
	getDocs,
	getDocsFromCache,
	onSnapshot,
	runTransaction,
	setDoc,
	updateDoc,
	writeBatch
} from 'firebase/firestore';
import {
	EmailAuthProvider,
	reauthenticateWithCredential,
	signInWithEmailAndPassword,
	sendPasswordResetEmail,
	signOut,
	updatePassword
} from 'firebase/auth';
import { auth, db } from './firebase.js';

export const ACCOUNT_EMAILS = {
	ADMIN: 'maman.nathalie@jjm-shop.firebaseapp.com',
	KEVIN: 'kevin.bisimwa@jjm-shop.firebaseapp.com',
	BUKAVU: 'jose.bukavu@jjm-shop.firebaseapp.com',
	KINSHASA: 'employe.kinshasa@jjm-shop.firebaseapp.com'
};

const BRANCHES = ['BUKAVU', 'KINSHASA'];
const COLLECTIONS = ['products', 'customers', 'movements', 'expenses', 'notifications'];
const DEFAULT_DEPARTMENTS = ['Choristes', 'Bashamuka', 'Mamans', 'Jeunesses', 'Pasteurs', 'Shemansi', 'Protocoles', 'Évangélistes', 'Autres'];
const DEFAULT_CATEGORIES = ['Chemises', 'Pantalons', 'Chaussures', 'Robes', 'T-shirts', 'Vestes', 'Accessoires', 'Autres'];

function isNetworkUnavailable(error) {
	return ['unavailable', 'deadline-exceeded', 'network-request-failed'].includes(error?.code);
}

async function readWithCache(serverRead, cacheRead) {
	if (!navigator.onLine) return cacheRead();
	try {
		return await serverRead();
	} catch (error) {
		if (!isNetworkUnavailable(error)) throw error;
		return cacheRead();
	}
}

function clean(value) {
	return JSON.parse(JSON.stringify(value));
}

function canonical(value) {
	if (Array.isArray(value)) return value.map(canonical);
	if (value && typeof value === 'object') {
		return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
	}
	return value;
}

function sameValue(left, right) {
	return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
}

function keyForProfile(profile) {
	if (profile.role === 'owner' && profile.branchId === null) return 'ADMIN';
	if (profile.role === 'manager' && profile.branchId === 'BUKAVU') return 'KEVIN';
	if (profile.role === 'employee' && profile.branchId === 'BUKAVU') return 'BUKAVU';
	if (profile.role === 'employee' && profile.branchId === 'KINSHASA') return 'KINSHASA';
	return '';
}

export async function profileForAuthenticatedUser(user) {
	const profileSnapshot = await readWithCache(
		() => getDoc(doc(db, 'users', user.uid)),
		() => getDocFromCache(doc(db, 'users', user.uid))
	);
	if (!profileSnapshot.exists()) {
		throw new Error('Ce compte n’est pas encore configuré. Contactez la responsable.');
	}
	const profile = { uid: user.uid, ...profileSnapshot.data() };
	if (profile.active !== true) {
		throw new Error('Ce compte est désactivé. Contactez la responsable.');
	}
	const accountKey = keyForProfile(profile);
	if (!accountKey) {
		throw new Error('Le profil de ce compte est incomplet. Contactez la responsable.');
	}
	return { profile, accountKey };
}

export async function authenticateAccount(accountKey, password, onStage = () => {}) {
	const email = ACCOUNT_EMAILS[accountKey];
	if (!email) throw new Error('Ce profil de connexion n’est pas configuré.');

	onStage('authentification');
	const credential = await signInWithEmailAndPassword(auth, email, password);
	try {
		onStage('lecture du profil users/{UID}');
		const result = await profileForAuthenticatedUser(credential.user);
		if (result.accountKey !== accountKey) {
			throw new Error('Le rôle de ce compte ne correspond pas au profil choisi.');
		}
		return { user: credential.user, ...result };
	} catch (error) {
		await signOut(auth);
		throw error;
	}
}

export function signOutAccount() {
	return signOut(auth);
}

export async function updateAccountProfile(profile, changes) {
	const update = {};
	if (typeof changes.displayName === 'string') {
		const displayName = changes.displayName.trim();
		if (!displayName || displayName.length > 100) throw new Error('Saisissez un nom valide.');
		update.displayName = displayName;
	}
	if (typeof changes.contactEmail === 'string') {
		const contactEmail = changes.contactEmail.trim();
		if (contactEmail.length > 254 || (contactEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contactEmail))) {
			throw new Error('Saisissez une adresse e-mail de contact valide.');
		}
		update.contactEmail = contactEmail;
	}
	if (typeof changes.photo === 'string') {
		if (changes.photo.length > 200000 || (changes.photo && !changes.photo.startsWith('data:image/'))) {
			throw new Error('La photo du profil est trop volumineuse ou invalide.');
		}
		update.photo = changes.photo;
	}
	if (!Object.keys(update).length) return;
	update.updatedAt = Date.now();
	await updateDoc(doc(db, 'users', profile.uid), update);
	return update;
}

export async function updateAccountPassword(user, currentPassword, newPassword) {
	if (!user?.email || typeof currentPassword !== 'string' || typeof newPassword !== 'string' || newPassword.length < 8) {
		throw new Error('Saisissez votre mot de passe actuel et un nouveau mot de passe d’au moins 8 caractères.');
	}
	const credential = EmailAuthProvider.credential(user.email, currentPassword);
	await reauthenticateWithCredential(user, credential);
	await updatePassword(user, newPassword);
}

export async function loadRegulations(profile) {
	const ref = doc(db, 'settings', 'regulations');
	const snapshot = await readWithCache(() => getDoc(ref), () => getDocFromCache(ref));
	return snapshot.exists() && typeof snapshot.data().content === 'string' ? snapshot.data().content : null;
}

export async function saveRegulations(profile, content) {
	if (profile.role !== 'owner' || typeof content !== 'string' || !content.trim() || content.length > 40000) {
		throw new Error('Le règlement doit contenir du texte et rester sous 40 000 caractères.');
	}
	await setDoc(doc(db, 'settings', 'regulations'), {
		content: content.trim(),
		updatedAt: Date.now(),
		updatedBy: profile.uid
	});
}

export function watchRegulations(profile, onUpdate, onError) {
	return onSnapshot(doc(db, 'settings', 'regulations'), snapshot => {
		onUpdate(snapshot.exists() && typeof snapshot.data().content === 'string' ? snapshot.data().content : null);
	}, onError);
}

export async function loadTeamMembers(profile) {
	if (profile.role !== 'owner') return [];
	const users = await readWithCache(
		() => getDocs(collection(db, 'users')),
		() => getDocsFromCache(collection(db, 'users'))
	);
	return users.docs.map(snapshot => ({ uid: snapshot.id, ...snapshot.data() }));
}

export async function setTeamMemberActive(ownerProfile, targetUid, active) {
	if (ownerProfile.role !== 'owner' || targetUid === ownerProfile.uid || typeof active !== 'boolean') {
		throw new Error('Cette modification de compte n’est pas autorisée.');
	}
	await updateDoc(doc(db, 'users', targetUid), { active, updatedAt: Date.now() });
}

export async function sendTeamMemberPasswordReset(ownerProfile, targetProfile) {
	if (ownerProfile.role !== 'owner' || !targetProfile?.uid || targetProfile.uid === ownerProfile.uid) {
		throw new Error('Cette réinitialisation de compte n’est pas autorisée.');
	}
	const accountKey = targetProfile.role === 'manager' && targetProfile.branchId === 'BUKAVU' ? 'KEVIN'
		: targetProfile.role === 'employee' && targetProfile.branchId === 'BUKAVU' ? 'BUKAVU'
			: targetProfile.role === 'employee' && targetProfile.branchId === 'KINSHASA' ? 'KINSHASA' : '';
	const email = ACCOUNT_EMAILS[accountKey];
	if (!email) throw new Error('Aucun compte de connexion valide ne correspond à ce profil.');
	await sendPasswordResetEmail(auth, email);
}

function emptyDatabase() {
	return {
		products: [],
		customers: [],
		movements: [],
		expenses: [],
		notifications: [],
		departments: DEFAULT_DEPARTMENTS.slice(),
		departmentsDocumentExists: false,
		categories: DEFAULT_CATEGORIES.slice(),
		categoriesDocumentExists: false,
		nextId: 1
	};
}

async function readCollection(branchId, collectionName) {
	const ref = collection(db, 'branches', branchId, collectionName);
	const result = await readWithCache(() => getDocs(ref), () => getDocsFromCache(ref));
	return result.docs.map(snapshot => ({ id: snapshot.id, ...snapshot.data() }));
}

export async function loadWorkspace(profile) {
	const database = emptyDatabase();
	const branches = profile.role === 'owner' ? BRANCHES : [profile.branchId];
	if (!branches.every(branch => BRANCHES.includes(branch))) {
		throw new Error('La boutique attribuée à ce compte n’est pas valide.');
	}

	for (const branchId of branches) {
		for (const name of COLLECTIONS) {
			database[name].push(...await readCollection(branchId, name));
		}
	}

	const departmentsRef = doc(db, 'settings', 'departments');
	const departmentsSnapshot = await readWithCache(() => getDoc(departmentsRef), () => getDocFromCache(departmentsRef));
	if (departmentsSnapshot.exists() && Array.isArray(departmentsSnapshot.data().items)) {
		database.departments = departmentsSnapshot.data().items;
		database.departmentsDocumentExists = true;
	}
	const categoriesRef = doc(db, 'settings', 'categories');
	const categoriesSnapshot = await readWithCache(() => getDoc(categoriesRef), () => getDocFromCache(categoriesRef));
	if (categoriesSnapshot.exists() && Array.isArray(categoriesSnapshot.data().items)) {
		database.categories = categoriesSnapshot.data().items;
		database.categoriesDocumentExists = true;
	}

	if (profile.role === 'owner') {
		const notificationsRef = collection(db, 'settings', 'global', 'notifications');
		const notifications = await readWithCache(() => getDocs(notificationsRef), () => getDocsFromCache(notificationsRef));
		database.notifications.push(...notifications.docs.map(snapshot => ({ id: snapshot.id, ...snapshot.data() })));
	}

	database.nextId = 1;
	return database;
}

export function watchWorkspace(profile, onUpdate, onError, onProfileRevoked) {
	const branches = profile.role === 'owner' ? BRANCHES : [profile.branchId];
	const branchData = Object.fromEntries(branches.map(branchId => [
		branchId,
		Object.fromEntries(COLLECTIONS.map(name => [name, []]))
	]));
	const ready = new Set();
	const expected = branches.length * COLLECTIONS.length + 2 + (profile.role === 'owner' ? 1 : 0);
	let departments = DEFAULT_DEPARTMENTS.slice();
	let departmentsDocumentExists = false;
	let categories = DEFAULT_CATEGORIES.slice();
	let categoriesDocumentExists = false;
	let globalNotifications = [];
	const unsubscribe = [];

	const publish = () => {
		if (ready.size !== expected) return;
		const database = emptyDatabase();
		for (const branchId of branches) {
			for (const name of COLLECTIONS) database[name].push(...branchData[branchId][name]);
		}
		database.departments = departments;
		database.departmentsDocumentExists = departmentsDocumentExists;
		database.categories = categories;
		database.categoriesDocumentExists = categoriesDocumentExists;
		database.notifications.push(...globalNotifications);
		onUpdate(database);
	};

	for (const branchId of branches) {
		for (const name of COLLECTIONS) {
			const key = `${branchId}/${name}`;
			unsubscribe.push(onSnapshot(collection(db, 'branches', branchId, name), snapshot => {
				branchData[branchId][name] = snapshot.docs.map(item => ({ id: item.id, ...item.data() }));
				ready.add(key);
				publish();
			}, onError));
		}
	}

	unsubscribe.push(onSnapshot(doc(db, 'settings', 'departments'), snapshot => {
		departmentsDocumentExists = snapshot.exists();
		departments = snapshot.exists() && Array.isArray(snapshot.data().items) ? snapshot.data().items : DEFAULT_DEPARTMENTS.slice();
		ready.add('settings/departments');
		publish();
	}, onError));
	unsubscribe.push(onSnapshot(doc(db, 'settings', 'categories'), snapshot => {
		categoriesDocumentExists = snapshot.exists();
		categories = snapshot.exists() && Array.isArray(snapshot.data().items) ? snapshot.data().items : DEFAULT_CATEGORIES.slice();
		ready.add('settings/categories');
		publish();
	}, onError));

	if (profile.role === 'owner') {
		unsubscribe.push(onSnapshot(collection(db, 'settings', 'global', 'notifications'), snapshot => {
			globalNotifications = snapshot.docs.map(item => ({ id: item.id, ...item.data() }));
			ready.add('settings/global/notifications');
			publish();
		}, onError));
	}

	unsubscribe.push(onSnapshot(doc(db, 'users', profile.uid), snapshot => {
		if (!snapshot.exists()
			|| snapshot.data().active !== true
			|| snapshot.data().role !== profile.role
			|| snapshot.data().branchId !== profile.branchId) {
			onProfileRevoked();
		}
	}, error => {
		if (error.code === 'permission-denied') onProfileRevoked();
		else onError(error);
	}));

	return () => unsubscribe.forEach(stop => stop());
}

export function prepareWorkspaceChanges(current, baseline, profile) {
	const snapshot = clean({
		products: current.products,
		customers: current.customers,
		movements: current.movements,
		expenses: current.expenses,
		notifications: current.notifications,
		departments: current.departments,
		departmentsDocumentExists: current.departmentsDocumentExists,
		categories: current.categories,
		categoriesDocumentExists: current.categoriesDocumentExists
	});
	return makeDocumentChanges(snapshot, baseline, profile).map(({ ref, before, after }) => ({
		path: ref.path,
		before: before === null ? null : clean(before),
		after: after === null ? null : clean(after)
	}));
}

function isAllowedChangePath(path, profile) {
	const parts = path.split('/');
	if (parts.length === 2 && parts[0] === 'settings' && parts[1] === 'departments') return profile.role === 'owner';
	if (parts.length === 2 && parts[0] === 'settings' && parts[1] === 'categories') return profile.role === 'owner';
	if (parts.length === 4 && parts[0] === 'settings' && parts[1] === 'global' && parts[2] === 'notifications') return profile.role === 'owner';
	return parts.length === 4
		&& parts[0] === 'branches'
		&& BRANCHES.includes(parts[1])
		&& (profile.role === 'owner' || parts[1] === profile.branchId)
		&& COLLECTIONS.includes(parts[2])
		&& Boolean(parts[3]);
}

export async function persistPreparedChanges(changes, profile) {
	if (!changes.length) return;
	if (changes.length > 450) {
		throw new Error('Cette sauvegarde dépasse la limite sécurisée d’opérations. Réduisez le lot et réessayez.');
	}
	if (changes.some(change => !isAllowedChangePath(change.path, profile))) {
		throw new Error('Une modification locale ne correspond pas aux droits de ce compte.');
	}

	await runTransaction(db, async transaction => {
		const refs = changes.map(change => doc(db, change.path));
		const snapshots = [];
		for (const ref of refs) snapshots.push(await transaction.get(ref));

		const writes = [];
		for (let index = 0; index < changes.length; index++) {
			const change = changes[index];
			const remote = snapshots[index];
			if (change.after === null && !remote.exists()) continue;
			if (remote.exists() && change.after !== null && sameValue(remote.data(), change.after)) continue;
			if (change.before === null) {
				if (remote.exists()) throw new Error('Conflit : cet enregistrement existe déjà dans le compte.');
			} else if (!remote.exists() || !sameValue(remote.data(), change.before)) {
				throw new Error('Conflit : les données ont changé sur un autre appareil. Rechargez puis vérifiez avant de réessayer.');
			}
			writes.push({ ref: refs[index], after: change.after });
		}

		for (const write of writes) {
			if (write.after === null) transaction.delete(write.ref);
			else transaction.set(write.ref, write.after);
		}
	});
}

function makeDocumentChanges(current, baseline, profile) {
	const branches = profile.role === 'owner' ? BRANCHES : [profile.branchId];
	for (const name of COLLECTIONS) {
		for (const item of current[name]) {
			if (name === 'notifications' && item.location === 'Toutes les boutiques' && profile.role === 'owner') continue;
			if (!branches.includes(item.location)) {
				throw new Error(`L’enregistrement ${item.id || ''} n’appartient pas à une boutique autorisée.`);
			}
		}
	}
	const changes = [];

	for (const branchId of branches) {
		for (const name of COLLECTIONS) {
			const globalNotification = item => name === 'notifications' && item.location === 'Toutes les boutiques';
			const beforeItems = baseline[name].filter(item => item.location === branchId && !globalNotification(item));
			const afterItems = current[name].filter(item => item.location === branchId && !globalNotification(item));
			const before = new Map(beforeItems.map(item => [String(item.id), item]));
			const after = new Map(afterItems.map(item => [String(item.id), item]));

			for (const [id, item] of after) {
				if (!id || id === 'undefined') throw new Error('Un enregistrement ne possède pas d’identifiant.');
				const previous = before.get(id);
				if (!previous || !sameValue(previous, item)) {
					changes.push({
						ref: doc(db, 'branches', branchId, name, id),
						before: previous || null,
						after: clean(item)
					});
				}
			}

			for (const [id, item] of before) {
				if (!after.has(id)) {
					changes.push({
						ref: doc(db, 'branches', branchId, name, id),
						before: item,
						after: null
					});
				}
			}
		}
	}

	if (profile.role === 'owner') {
		const beforeGlobalNotifications = new Map(
			baseline.notifications
				.filter(item => item.location === 'Toutes les boutiques')
				.map(item => [String(item.id), item])
		);
		const afterGlobalNotifications = new Map(
			current.notifications
				.filter(item => item.location === 'Toutes les boutiques')
				.map(item => [String(item.id), item])
		);
		for (const [id, item] of afterGlobalNotifications) {
			const previous = beforeGlobalNotifications.get(id);
			if (!previous || !sameValue(previous, item)) {
				changes.push({
					ref: doc(db, 'settings', 'global', 'notifications', id),
					before: previous || null,
					after: clean(item)
				});
			}
		}
		for (const [id, item] of beforeGlobalNotifications) {
			if (!afterGlobalNotifications.has(id)) {
				changes.push({
					ref: doc(db, 'settings', 'global', 'notifications', id),
					before: item,
					after: null
				});
			}
		}
	}

	if (!sameValue(current.departments, baseline.departments)) {
		changes.push({
			ref: doc(db, 'settings', 'departments'),
			before: baseline.departmentsDocumentExists ? { items: baseline.departments } : null,
			after: { items: clean(current.departments) }
		});
	}
	if (!sameValue(current.categories, baseline.categories)) {
		changes.push({
			ref: doc(db, 'settings', 'categories'),
			before: baseline.categoriesDocumentExists ? { items: baseline.categories } : null,
			after: { items: clean(current.categories) }
		});
	}

	return changes;
}

export async function persistWorkspace(current, baseline, profile) {
	const snapshot = clean({
		products: current.products,
		customers: current.customers,
		movements: current.movements,
		expenses: current.expenses,
		notifications: current.notifications,
		departments: current.departments,
		departmentsDocumentExists: current.departmentsDocumentExists,
		categories: current.categories,
		categoriesDocumentExists: current.categoriesDocumentExists
	});
	const changes = makeDocumentChanges(snapshot, baseline, profile);
	if (!changes.length) return snapshot;
	await persistPreparedChanges(changes.map(({ ref, before, after }) => ({
		path: ref.path,
		before,
		after
	})), profile);

	snapshot.departmentsDocumentExists = true;
	snapshot.categoriesDocumentExists = true;
	return snapshot;
}

export async function importLegacyDatabase(legacy, profile) {
	if (profile.role !== 'owner') {
		throw new Error('Seule la propriétaire peut importer les anciennes données.');
	}

	const markerRef = doc(db, 'settings', 'migration');
	const marker = await getDoc(markerRef);
	if (marker.exists() && marker.data().localStorageImported === true) {
		throw new Error('Une importation locale a déjà été terminée pour ce projet.');
	}

	const operations = [];
	const counts = {};
	for (const name of COLLECTIONS) {
		const items = legacy[name] || [];
		if (!Array.isArray(items)) throw new Error(`Le fichier de sauvegarde contient une liste invalide : ${name}.`);
		counts[name] = 0;
		for (const item of items) {
			const branchId = item.location;
			const global = name === 'notifications' && branchId === 'Toutes les boutiques';
			if (!global && !BRANCHES.includes(branchId)) {
				throw new Error(`L’enregistrement ${item.id || '(sans identifiant)'} de ${name} ne précise pas une boutique valide.`);
			}
			if (!item.id) throw new Error(`Un enregistrement de ${name} n’a pas d’identifiant.`);
			if (name === 'products' && typeof item.photo === 'string' && item.photo.length > 200000) {
				throw new Error(`La photo de l’article ${item.name || item.id} dépasse la limite Base64 autorisée. Réduisez-la avant l’import.`);
			}
			const data = clean(item);
			if (name === 'notifications') data.userId = profile.uid;
			operations.push({ branchId: global ? null : branchId, name, id: String(data.id), data, global });
		}
	}

	const pending = [];
	for (const branchId of BRANCHES) {
		for (const name of COLLECTIONS) {
			const existing = await getDocs(collection(db, 'branches', branchId, name));
			const existingById = new Map(existing.docs.map(snapshot => [snapshot.id, snapshot.data()]));
			for (const operation of operations.filter(item => item.branchId === branchId && item.name === name && !item.global)) {
				const existingData = existingById.get(operation.id);
				if (existingData) {
					if (!sameValue(existingData, operation.data)) {
						throw new Error(`Conflit d’identifiant pendant l’import : ${operation.name}/${operation.id}.`);
					}
					continue;
				}
				pending.push({ ref: doc(db, 'branches', branchId, name, operation.id), data: operation.data });
				counts[name]++;
			}
		}
	}

	const existingGlobal = await getDocs(collection(db, 'settings', 'global', 'notifications'));
	const existingGlobalById = new Map(existingGlobal.docs.map(snapshot => [snapshot.id, snapshot.data()]));
	for (const operation of operations.filter(item => item.global)) {
		const existingData = existingGlobalById.get(operation.id);
		if (existingData) {
			if (!sameValue(existingData, operation.data)) {
				throw new Error(`Conflit d’identifiant pendant l’import : notifications/${operation.id}.`);
			}
			continue;
		}
		pending.push({ ref: doc(db, 'settings', 'global', 'notifications', operation.id), data: operation.data });
		counts.notifications++;
	}

	const departments = Array.isArray(legacy.departments) ? legacy.departments : DEFAULT_DEPARTMENTS;
	const departmentsRef = doc(db, 'settings', 'departments');
	const departmentsSnapshot = await getDoc(departmentsRef);
	if (departmentsSnapshot.exists()) {
		if (!sameValue(departmentsSnapshot.data().items || [], departments)) {
			throw new Error('Les départements existent déjà avec un contenu différent.');
		}
	} else {
		pending.push({ ref: departmentsRef, data: { items: clean(departments) } });
	}

	for (let start = 0; start < pending.length; start += 400) {
		const batch = writeBatch(db);
		for (const operation of pending.slice(start, start + 400)) {
			batch.set(operation.ref, operation.data);
		}
		await batch.commit();
	}

	await setDoc(markerRef, {
		localStorageImported: true,
		importedAt: Date.now(),
		counts
	});
	return counts;
}
