		import { onAuthStateChanged } from 'firebase/auth';
		import { auth } from './firebase.js';
		import { ACCOUNT_EMAILS, authenticateAccount, loadRegulations, loadTeamMembers, loadWorkspace, persistPreparedChanges, prepareWorkspaceChanges, profileForAuthenticatedUser, saveRegulations, sendTeamMemberPasswordReset, setTeamMemberActive, signOutAccount, updateAccountPassword, updateAccountProfile, watchRegulations, watchWorkspace } from './cloud-data.js';
		import { readOfflineWorkspace, writeOfflineWorkspace } from './offline-store.js';
		const STORAGE_KEY = 'jjm-shop-database-v1';
		const SESSION_KEY = 'jjm-shop-session-v1';
		const LABELS = { dashboard: 'Tableau de bord', products: 'Articles', categories: 'Catégories', sales: 'Ventes', purchases: 'Achats', expenses: 'Dépenses', profits: 'Bénéfices', customers: 'Clients', debts: 'Dettes', reminders: 'Rappels de dettes', reports: 'Rapports', regulations: 'Règlement intérieur', settings: 'Paramètres', admin: 'Administration' };
		const RESTRICTED_ACTIONS = new Set(['toggle-team-member', 'reset-team-password', 'delete-notification', 'edit-product', 'delete-product', 'edit-customer', 'delete-customer', 'add-department', 'edit-department', 'delete-department', 'add-category', 'edit-category', 'delete-category', 'edit-expense', 'delete-expense', 'edit-purchase', 'delete-purchase', 'edit-sale', 'delete-sale', 'edit-debt-movement', 'delete-debt-movement']);
		const database = loadDatabase();
		initializeInvoiceNumbers();
		let activeUser = null;
		let activeAuthUser = null;
		let activeProfile = null;
		let teamMembers = [];
		let regulationsContent = null;
		let stopRegulationsWatch = null;
		let regulationSaveInProgress = false;
		let activeScope = null;
		let activePage = 'dashboard';
		let toastTimer;
		let scannerStream = null;
		let cloudBaseline = null;
		let pendingWorkspaceChanges = [];
		let syncInProgress = false;
		let syncBlocked = false;
		let deferredInstallPrompt = null;
		let installPromptShown = false;
		let welcomeTimer = null;
		let stopWorkspaceWatch = null;
		let cloudSaveQueue = Promise.resolve(true);
		let loginAttemptInProgress = false;

		function loadDatabase() {
			try {
				const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
				if (Object.prototype.hasOwnProperty.call(saved, 'passwords')) {
					delete saved.passwords;
					localStorage.setItem(STORAGE_KEY, JSON.stringify(saved));
				}
				return { products: saved.products || [], customers: saved.customers || [], movements: saved.movements || [], expenses: saved.expenses || [], notifications: saved.notifications || [], departments: saved.departments || ['Choristes', 'Bashamuka', 'Mamans', 'Jeunesses', 'Pasteurs', 'Shemansi', 'Protocoles', 'Évangélistes', 'Autres'], categories: saved.categories || ['Chemises', 'Pantalons', 'Chaussures', 'Robes', 'T-shirts', 'Vestes', 'Accessoires', 'Autres'], nextId: saved.nextId || 1 };
			} catch (error) {
				return { products: [], customers: [], movements: [], expenses: [], notifications: [], departments: ['Choristes', 'Bashamuka', 'Mamans', 'Jeunesses', 'Pasteurs', 'Shemansi', 'Protocoles', 'Évangélistes', 'Autres'], categories: ['Chemises', 'Pantalons', 'Chaussures', 'Robes', 'T-shirts', 'Vestes', 'Accessoires', 'Autres'], nextId: 1 };
			}
		}
		function cloneData(value) { return JSON.parse(JSON.stringify(value)); }
		function updateSyncStatus(message = '') {
			const status = document.getElementById('syncStatus');
			if (!status) return;
			const pending = pendingWorkspaceChanges.length;
			status.textContent = !navigator.onLine
				? pending ? `${pending} en attente · hors ligne` : 'Hors ligne'
				: message || (pending ? `${pending} à synchroniser` : 'À jour');
			status.classList.toggle('sync-pending', pending > 0 || !navigator.onLine);
			status.classList.toggle('sync-error', syncBlocked);
		}
		function maybeShowInstallPrompt() {
			if (!activeProfile || !deferredInstallPrompt || installPromptShown) return;
			if (localStorage.getItem('jjm-shop-installed') === 'true'
				|| sessionStorage.getItem('jjm-shop-install-dismissed') === 'true') return;
			installPromptShown = true;
			openModal('Installer Gestion JJM SHOP', 'Ajoutez l’application à votre écran d’accueil pour la retrouver rapidement.', '<div class="install-prompt"><p>Vous pourrez aussi ouvrir JJM SHOP comme une application sur cet appareil.</p><div class="form-actions"><button class="btn secondary" type="button" data-close>Plus tard</button><button class="btn" type="button" data-action="install-app">Installer</button></div></div>');
		}
		async function installApplication() {
			if (!deferredInstallPrompt) {
				showToast('L’installation n’est pas disponible dans ce navigateur pour le moment.');
				return;
			}
			const promptEvent = deferredInstallPrompt;
			deferredInstallPrompt = null;
			await promptEvent.prompt();
			const choice = await promptEvent.userChoice;
			if (choice.outcome === 'accepted') localStorage.setItem('jjm-shop-installed', 'true');
			else sessionStorage.setItem('jjm-shop-install-dismissed', 'true');
			closeModal();
		}
		function isTransientNetworkError(error) {
			return ['unavailable', 'deadline-exceeded', 'network-request-failed'].includes(error?.code);
		}
		async function persistOfflineState(snapshot) {
			if (!activeAuthUser) return;
			try {
				await writeOfflineWorkspace(activeAuthUser.uid, {
					database: cloneData(snapshot),
					baseline: cloneData(cloudBaseline || snapshot),
					pending: cloneData(pendingWorkspaceChanges),
					profile: activeProfile ? cloneData(activeProfile) : null
				});
			} catch (error) {
				console.error('Impossible de conserver une copie hors ligne.', error);
				displayToast('La sauvegarde locale est indisponible sur cet appareil.');
			}
		}
		async function readOfflineState(uid) {
			try {
				return await readOfflineWorkspace(uid);
			} catch (error) {
				console.error('Impossible de lire la copie locale.', error);
				displayToast('Le stockage hors ligne est indisponible sur cet appareil.');
				return null;
			}
		}
		async function loadRegulationContent(profile) {
			try {
				return await loadRegulations(profile);
			} catch (error) {
				if (navigator.onLine) throw error;
				console.error('Le règlement hors ligne n’est pas encore en cache.', error);
				return null;
			}
		}
		async function queueWorkspaceSnapshot(snapshot) {
			const changes = prepareWorkspaceChanges(snapshot, cloudBaseline, activeProfile);
			if (changes.some(change => change.path === 'settings/departments')) {
				snapshot.departmentsDocumentExists = true;
				database.departmentsDocumentExists = true;
			}
			if (changes.some(change => change.path === 'settings/categories')) {
				snapshot.categoriesDocumentExists = true;
				database.categoriesDocumentExists = true;
			}
			if (!changes.length) {
				cloudBaseline = cloneData(snapshot);
				await persistOfflineState(snapshot);
				updateSyncStatus();
				return pendingWorkspaceChanges.length ? 'pending' : 'saved';
			}
			const queued = [...pendingWorkspaceChanges, { id: id('Q'), changes }];
			await writeOfflineWorkspace(activeAuthUser.uid, {
				database: cloneData(snapshot),
				baseline: cloneData(snapshot),
				pending: cloneData(queued),
				profile: cloneData(activeProfile)
			});
			cloudBaseline = cloneData(snapshot);
			pendingWorkspaceChanges = queued;
			syncBlocked = false;
			updateSyncStatus();
			return 'pending';
		}
		async function syncPendingWorkspaceChanges() {
			if (!activeProfile || !activeAuthUser || !navigator.onLine || syncInProgress || syncBlocked) return false;
			syncInProgress = true;
			updateSyncStatus();
			try {
				while (pendingWorkspaceChanges.length) {
					const queued = pendingWorkspaceChanges[0];
					await persistPreparedChanges(queued.changes, activeProfile);
					pendingWorkspaceChanges.shift();
					await writeOfflineWorkspace(activeAuthUser.uid, {
						database: cloneData(database),
						baseline: cloneData(cloudBaseline || database),
						pending: cloneData(pendingWorkspaceChanges),
						profile: cloneData(activeProfile)
					});
				}
				updateSyncStatus();
				return true;
			} catch (error) {
				console.error('La synchronisation des modifications est interrompue.', error);
				if (isTransientNetworkError(error) || !navigator.onLine) updateSyncStatus('En attente du réseau');
				else {
					syncBlocked = true;
					updateSyncStatus('À vérifier');
					displayToast('Une modification doit être vérifiée avant sa synchronisation. Les données restent sur cet appareil.');
				}
				return false;
			} finally {
				syncInProgress = false;
			}
		}
		function saveDatabase() {
			if (!activeProfile || !cloudBaseline || !activeAuthUser) {
				displayToast('Connectez-vous une fois avant d’enregistrer des données hors ligne.');
				return Promise.resolve('failed');
			}
			const saveProfile = activeProfile;
			const saveSnapshot = cloneData(database);
			const save = cloudSaveQueue.then(async () => {
				if (activeProfile !== saveProfile) throw new Error('La session a changé avant l’enregistrement.');
				const result = await queueWorkspaceSnapshot(saveSnapshot);
				if (navigator.onLine && pendingWorkspaceChanges.length) {
					setTimeout(() => { void syncPendingWorkspaceChanges(); }, 0);
				}
				return result;
			});
			cloudSaveQueue = save.catch(error => {
				console.error('Échec de l’enregistrement des données.', error);
				displayToast('Enregistrement refusé. Vérifiez les informations et les droits de votre compte.');
				return 'failed';
			});
			return cloudSaveQueue;
		}
		async function persistTableChange(successMessage, { closeDialog = false } = {}) {
			const result = await saveDatabase();
			if (result === 'failed') {
				if (cloudBaseline) replaceDatabase(cloneData(cloudBaseline));
				if (closeDialog) closeModal();
				renderPage();
				return false;
			}
			if (closeDialog) closeModal();
			renderPage();
			if (result === 'pending') showToast(navigator.onLine
				? 'Enregistré; synchronisation en arrière-plan.'
				: 'Enregistré sur cet appareil; synchronisation au retour du réseau.');
			else if (successMessage) showToast(successMessage);
			return true;
		}
		function id(prefix) { return `${prefix}-${crypto.randomUUID()}`; }
		function escapeHtml(value = '') { return String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]); }
		function money(value) { return new Intl.NumberFormat('fr-FR').format(Number(value) || 0) + ' $'; }
		function dateLabel(value) { if (!value) return '—'; return new Intl.DateTimeFormat('fr-FR', { day: '2-digit', month: 'short', year: 'numeric' }).format(new Date(`${value}T00:00:00`)); }
		function timeLabel(value) {
			if (value === null || value === undefined || value === '') return '--:--';
			const date = new Date(value);
			return Number.isNaN(date.getTime()) ? '--:--' : new Intl.DateTimeFormat('fr-FR', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(date);
		}
		function updateClock() {
			const now = new Date();
			const clock = document.getElementById('clockLabel');
			if (!clock) return;
			clock.dateTime = now.toISOString();
			clock.textContent = new Intl.DateTimeFormat('fr-FR', { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(now);
		}
		function today() { const now = new Date(); return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`; }
		function invoiceDatePrefix(date) { const [year, month, day] = String(date || '').split('-'); return year && month && day ? `${day}${month}${year}` : ''; }
		function initializeInvoiceNumbers(movements = database.movements) {
			const sales = movements.filter(item => item.type === 'sale' && !item.invoiceNumber).sort((a, b) => a.date.localeCompare(b.date) || a.createdAt - b.createdAt);
			const used = new Map();
			for (const item of movements.filter(movement => movement.type === 'sale' && movement.invoiceNumber)) {
				const prefix = invoiceDatePrefix(item.date);
				const sequence = String(item.invoiceNumber).startsWith(prefix) ? Number(String(item.invoiceNumber).slice(prefix.length)) : 0;
				if (prefix && sequence > 0) {
					if (!used.has(item.date)) used.set(item.date, new Set());
					used.get(item.date).add(sequence);
				}
			}
			for (const sale of sales) {
				const prefix = invoiceDatePrefix(sale.date);
				if (!prefix) continue;
				if (!used.has(sale.date)) used.set(sale.date, new Set());
				const sequences = used.get(sale.date);
				let sequence = 1;
				while (sequences.has(sequence)) sequence++;
				sale.invoiceNumber = `${prefix}${String(sequence).padStart(2, '0')}`;
				sequences.add(sequence);
			}
		}
		function nextInvoiceNumber(date, excludedSaleId = '') {
			const prefix = invoiceDatePrefix(date);
			if (!prefix) return '';
			const sequences = database.movements.filter(item => item.type === 'sale' && item.id !== excludedSaleId && item.date === date && String(item.invoiceNumber || '').startsWith(prefix)).map(item => Number(String(item.invoiceNumber).slice(prefix.length))).filter(Number.isInteger);
			const next = Math.max(0, ...sequences) + 1;
			return `${prefix}${String(next).padStart(2, '0')}`;
		}
		function branchScope() {
			if (activeProfile?.role === 'owner') return null;
			return activeProfile?.branchId || null;
		}
		function isAdmin() { return activeProfile?.role === 'owner'; }
		function isOwner() { return activeProfile?.role === 'owner'; }
		function visibleItems(items) { const scope = branchScope(); return scope ? items.filter(item => item.location === scope) : items; }
		function updateNotificationBadge() {
			const badge = document.getElementById('notificationBadge');
			if (!badge) return;
			const dismissed = readDismissedNotificationIds();
			const unread = database.notifications.filter(item => !item.read && !dismissed.has(item.id)).length;
			badge.textContent = unread > 99 ? '99+' : String(unread);
			badge.classList.toggle('hidden', unread === 0);
		}
		function readDismissedNotificationIds() {
			if (!activeAuthUser) return new Set();
			try {
				const ids = JSON.parse(localStorage.getItem(`jjm-shop-dismissed-notifications-${activeAuthUser.uid}`) || '[]');
				return new Set(Array.isArray(ids) ? ids.filter(item => typeof item === 'string') : []);
			} catch (error) {
				console.error('Impossible de lire les notifications déjà consultées.', error);
				return new Set();
			}
		}
		function addNotification(title, details, location = branchScope() || 'Toutes les boutiques') {
			database.notifications.unshift({ id: id('N'), title, details, user: activeProfile?.displayName || 'Système', userId: activeAuthUser?.uid || '', createdBy: activeAuthUser?.uid || '', location, createdAt: Date.now(), read: false });
			updateNotificationBadge();
		}
		async function openNotifications() {
			const dismissed = readDismissedNotificationIds();
			const visibleNotifications = [...database.notifications].sort((left, right) => Number(right.createdAt) - Number(left.createdAt));
			if (isAdmin()) {
				let changed = false;
				visibleNotifications.forEach(item => {
					if (!item.read) {
						item.read = true;
						changed = true;
					}
				});
				if (changed) await saveDatabase();
			} else if (activeAuthUser) {
				visibleNotifications.forEach(item => dismissed.add(item.id));
				try {
					localStorage.setItem(`jjm-shop-dismissed-notifications-${activeAuthUser.uid}`, JSON.stringify([...dismissed].slice(-500)));
				} catch (error) {
					console.error('Impossible de masquer les notifications consultées.', error);
					displayToast('Le compteur n’a pas pu être actualisé sur cet appareil.');
				}
			}
			updateNotificationBadge();
			const notifications = visibleNotifications.length ? visibleNotifications.map(item => {
				const date = new Intl.DateTimeFormat('fr-FR', { day: '2-digit', month: 'short', year: 'numeric' }).format(new Date(item.createdAt));
				return `<div class="notification-item"><strong>${escapeHtml(item.title)}</strong><p>${escapeHtml(item.details)}</p><div class="notification-meta">${escapeHtml(item.user)} · ${date} à ${timeLabel(item.createdAt)} · ${escapeHtml(item.location)}</div>${isAdmin() ? `<div class="notification-actions"><button class="btn danger small" type="button" data-action="delete-notification" data-id="${escapeHtml(item.id)}">Supprimer</button></div>` : ''}</div>`;
			}).join('') : '<div class="table-empty">Aucune notification enregistrée.</div>';
			openModal('Notifications', 'Historique des actions enregistrées dans l’application.', `<div class="notification-list">${notifications}</div>`);
		}
		async function deleteNotification(notificationId) {
			database.notifications = database.notifications.filter(item => item.id !== notificationId);
			if (await saveDatabase() === 'failed') {
				if (cloudBaseline) replaceDatabase(cloneData(cloudBaseline));
				return;
			}
			updateNotificationBadge();
			await openNotifications();
			showToast('Notification supprimée.');
		}
		function displayToast(message) {
			const toast = document.getElementById('toast'); toast.textContent = message; toast.classList.add('show');
			clearTimeout(toastTimer); toastTimer = setTimeout(() => toast.classList.remove('show'), 3000);
		}
		function showToast(message) { displayToast(message); }
		async function login(event) {
			event.preventDefault();
			if (loginAttemptInProgress) return;
			const role = document.getElementById('loginRole').value;
			const pin = document.getElementById('loginPin').value;
			if (!role || !ACCOUNT_EMAILS[role]) { showToast('Choisissez un profil valide.'); return; }
			loginAttemptInProgress = true;
			let loginStage = 'authentification';
			try {
				const result = await authenticateAccount(role, pin, stage => { loginStage = stage; });
				activeAuthUser = result.user;
				activeProfile = result.profile;
				activeUser = role;
				const offlineState = await readOfflineState(activeAuthUser.uid);
				if (restoreCachedSession(activeAuthUser, offlineState, activeProfile)) return;
				regulationsContent = await loadRegulationContent(activeProfile);
				loginStage = 'chargement des données';
				if (navigator.onLine) {
					replaceDatabase(await loadWorkspace(activeProfile));
					cloudBaseline = cloneData(database);
					pendingWorkspaceChanges = offlineState?.pending || [];
					if (pendingWorkspaceChanges.length) {
						replaceDatabase(offlineState.database);
						cloudBaseline = offlineState.baseline || cloneData(database);
						if (await syncPendingWorkspaceChanges()) {
							replaceDatabase(await loadWorkspace(activeProfile));
							cloudBaseline = cloneData(database);
						}
					}
				} else if (offlineState?.database && offlineState?.baseline) {
					replaceDatabase(offlineState.database);
					cloudBaseline = offlineState.baseline;
					pendingWorkspaceChanges = offlineState.pending || [];
				} else {
					throw new Error('Aucune copie hors ligne n’est encore disponible sur cet appareil. Reconnectez-vous à Internet pour le premier chargement.');
				}
				await persistOfflineState(database);
				loginStage = 'chargement des profils utilisateurs';
				teamMembers = navigator.onLine ? await loadTeamMembers(activeProfile) : [];
				startWorkspaceWatch(activeProfile);
				startRegulationsWatch(activeProfile);
				addNotification('Connexion', `${activeProfile.displayName || activeUser} s’est connecté.`, activeProfile.branchId || 'Toutes les boutiques');
				await saveDatabase();
				enterApp();
			} catch (error) {
				console.error(`Échec de la connexion Firebase pendant ${loginStage}.`, error);
				if (activeAuthUser) {
					try { await signOutAccount(); }
					catch (signOutError) { console.error('Échec de la fermeture de session après une connexion incomplète.', signOutError); }
					clearAppSession();
				}
				if (error && error.code === 'permission-denied') {
					showToast('Accès refusé. Demandez à la responsable de vérifier le profil et les autorisations du compte.');
				} else if (error && error.code === 'auth/invalid-credential') {
					showToast('Profil ou mot de passe incorrect. Vérifiez vos informations de connexion.');
				} else {
					showToast('Connexion impossible pour le moment. Vérifiez votre connexion et réessayez.');
				}
			} finally {
				loginAttemptInProgress = false;
			}
		}
		function replaceDatabase(nextDatabase) {
			Object.assign(database, nextDatabase);
		}
		function stableValue(value) {
			if (Array.isArray(value)) return value.map(stableValue);
			if (value && typeof value === 'object') {
				return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue(value[key])]));
			}
			return value;
		}
		function sameDatabase(left, right) {
			return JSON.stringify(stableValue(left)) === JSON.stringify(stableValue(right));
		}
		function startWorkspaceWatch(profile) {
			if (stopWorkspaceWatch) stopWorkspaceWatch();
			stopWorkspaceWatch = watchWorkspace(profile, remoteDatabase => {
				if (activeProfile?.uid !== profile.uid || !cloudBaseline || pendingWorkspaceChanges.length) return;
				if (!sameDatabase(database, cloudBaseline)) return;
				replaceDatabase(remoteDatabase);
				cloudBaseline = cloneData(remoteDatabase);
				void persistOfflineState(remoteDatabase);
				updateSyncStatus();
				updateNotificationBadge();
				if (document.getElementById('app').style.display === 'block' && !document.getElementById('modal').open) renderPage();
			}, error => {
				console.error('Erreur de synchronisation des données.', error);
				displayToast('La synchronisation est momentanément interrompue. Vos données locales sont conservées.');
			}, () => {
				if (activeProfile?.uid !== profile.uid) return;
				displayToast('Votre accès a été désactivé ou modifié. La session va être fermée.');
				void signOutAccount().catch(error => {
					console.error('Impossible de fermer une session dont le profil a été révoqué.', error);
					clearAppSession();
				});
			});
		}
		function startRegulationsWatch(profile) {
			if (stopRegulationsWatch) stopRegulationsWatch();
			stopRegulationsWatch = watchRegulations(profile, content => {
				if (activeProfile?.uid !== profile.uid || regulationSaveInProgress) return;
				regulationsContent = content;
				if (activePage === 'regulations' && !document.getElementById('modal').open) renderPage();
			}, error => {
				console.error('Erreur de mise à jour du règlement.', error);
				displayToast('Le règlement n’a pas pu être actualisé.');
			});
		}
		function enterApp() {
			activeScope = activeProfile?.branchId || null;
			try { sessionStorage.setItem(SESSION_KEY, JSON.stringify({ page: activePage })); } catch (error) { /* La session Firebase reste active jusqu’à sa fermeture. */ }
			if (document.getElementById('modal').open) closeModal();
			document.body.classList.remove('auth-pending');
			document.getElementById('loginScreen').style.display = 'none';
			document.getElementById('app').style.display = 'block';
			document.getElementById('sideRole').textContent = activeProfile?.displayName || activeUser;
			document.getElementById('sideScope').textContent = branchScope() || 'Toutes les boutiques';
			const avatar = document.getElementById('profileAvatar');
			avatar.src = activeProfile?.photo && activeProfile.photo.startsWith('data:image/') ? activeProfile.photo : 'logo-jjm.png';
			avatar.alt = activeProfile?.displayName ? `Photo de ${activeProfile.displayName}` : '';
			document.querySelector('[data-page="admin"]').hidden = !isOwner();
			document.getElementById('todayLabel').textContent = new Intl.DateTimeFormat('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' }).format(new Date());
			updateNotificationBadge();
			updateSyncStatus();
			renderPage();
			if (isOwner()) {
				showOwnerWelcome();
				setTimeout(maybeShowInstallPrompt, 5100);
			} else maybeShowInstallPrompt();
		}
		function showOwnerWelcome() {
			const month = today().slice(0, 7);
			const receipts = { BUKAVU: 0, KINSHASA: 0 };
			database.movements.forEach(movement => {
				if (!movement.date?.startsWith(month) || !Object.prototype.hasOwnProperty.call(receipts, movement.location)) return;
				if (movement.type === 'sale') receipts[movement.location] += Number(movement.paidAmount || 0);
				if (movement.type === 'debt-payment') receipts[movement.location] += Number(movement.total || 0);
			});
			document.getElementById('welcomeBukavu').textContent = money(receipts.BUKAVU);
			document.getElementById('welcomeKinshasa').textContent = money(receipts.KINSHASA);
			document.getElementById('welcomeTotal').textContent = money(receipts.BUKAVU + receipts.KINSHASA);
			const overlay = document.getElementById('welcomeOverlay');
			overlay.classList.remove('hidden');
			clearTimeout(welcomeTimer);
			welcomeTimer = setTimeout(() => overlay.classList.add('hidden'), 5000);
		}
		function clearAppSession() {
			activeUser = null;
			activeAuthUser = null;
			activeProfile = null;
			teamMembers = [];
			activeScope = null;
			cloudBaseline = null;
			pendingWorkspaceChanges = [];
			syncBlocked = false;
			if (stopWorkspaceWatch) stopWorkspaceWatch();
			stopWorkspaceWatch = null;
			if (stopRegulationsWatch) stopRegulationsWatch();
			stopRegulationsWatch = null;
			regulationsContent = null;
			clearTimeout(welcomeTimer);
			document.getElementById('welcomeOverlay').classList.add('hidden');
			replaceDatabase({ products: [], customers: [], movements: [], expenses: [], notifications: [], departments: ['Choristes', 'Bashamuka', 'Mamans', 'Jeunesses', 'Pasteurs', 'Shemansi', 'Protocoles', 'Évangélistes', 'Autres'], departmentsDocumentExists: false, categories: ['Chemises', 'Pantalons', 'Chaussures', 'Robes', 'T-shirts', 'Vestes', 'Accessoires', 'Autres'], categoriesDocumentExists: false, nextId: 1 });
			activePage = 'dashboard';
			document.getElementById('app').style.display = 'none';
			document.body.classList.remove('auth-pending');
			document.getElementById('loginScreen').style.display = 'grid';
			document.getElementById('loginPin').value = '';
			document.querySelectorAll('#nav button, #mobileBottomNav button').forEach(button => button.classList.toggle('active', button.dataset.page === 'dashboard'));
		}
		function accountKeyForProfile(profile) {
			if (profile?.role === 'owner' && profile.branchId === null) return 'ADMIN';
			if (profile?.role === 'manager' && profile.branchId === 'BUKAVU') return 'KEVIN';
			if (profile?.role === 'employee' && profile.branchId === 'BUKAVU') return 'BUKAVU';
			if (profile?.role === 'employee' && profile.branchId === 'KINSHASA') return 'KINSHASA';
			return '';
		}
		function restoreCachedSession(user, offlineState, profile = offlineState?.profile) {
			const cachedProfile = offlineState?.profile;
			if (cachedProfile?.uid !== user.uid || cachedProfile.active !== true
				|| !offlineState.database || !offlineState.baseline
				|| profile?.uid !== user.uid || profile.active !== true) return false;
			const accountKey = accountKeyForProfile(profile);
			if (!accountKey) return false;
			activeAuthUser = user;
			activeProfile = profile;
			activeUser = accountKey;
			activeScope = profile.branchId || null;
			replaceDatabase(offlineState.database);
			cloudBaseline = cloneData(offlineState.baseline);
			pendingWorkspaceChanges = offlineState.pending || [];
			syncBlocked = false;
			teamMembers = [];
			activePage = 'dashboard';
			startWorkspaceWatch(profile);
			startRegulationsWatch(profile);
			addNotification('Connexion', `${profile.displayName || accountKey} s’est connecté.`, profile.branchId || 'Toutes les boutiques');
			void saveDatabase();
			enterApp();
			void loadTeamMembers(profile).then(members => {
				if (activeProfile?.uid !== profile.uid) return;
				teamMembers = members;
				if (activePage === 'admin') renderPage();
			}).catch(error => {
				console.error('Impossible de charger les profils utilisateurs.', error);
			});
			return true;
		}
		async function restoreFirebaseSession(user) {
			activeAuthUser = user;
			try {
				const offlineState = await readOfflineState(user.uid);
				if (restoreCachedSession(user, offlineState)) return;
				let result;
				try {
					result = await profileForAuthenticatedUser(user);
				} catch (error) {
					const cachedProfile = offlineState?.profile;
					if ((navigator.onLine && !isTransientNetworkError(error)) || cachedProfile?.uid !== user.uid || cachedProfile.active !== true) throw error;
					const accountKey = accountKeyForProfile(cachedProfile);
					if (!accountKey) throw error;
					result = { profile: cachedProfile, accountKey };
				}
				activeProfile = result.profile;
				activeUser = result.accountKey;
				regulationsContent = await loadRegulationContent(activeProfile);
				if (!navigator.onLine) {
					if (!offlineState?.database || !offlineState?.baseline) throw new Error('Aucune copie hors ligne n’est encore disponible sur cet appareil. Connectez-vous à Internet pour charger les données la première fois.');
					replaceDatabase(offlineState.database);
					cloudBaseline = offlineState.baseline;
					pendingWorkspaceChanges = offlineState.pending || [];
					teamMembers = [];
				} else {
					if (offlineState?.pending?.length) {
						replaceDatabase(offlineState.database);
						cloudBaseline = offlineState.baseline || cloneData(database);
						pendingWorkspaceChanges = offlineState.pending;
						if (await syncPendingWorkspaceChanges()) {
							replaceDatabase(await loadWorkspace(activeProfile));
							cloudBaseline = cloneData(database);
						}
					} else {
						replaceDatabase(await loadWorkspace(activeProfile));
						cloudBaseline = cloneData(database);
					}
					teamMembers = await loadTeamMembers(activeProfile);
				}
				await persistOfflineState(database);
				startWorkspaceWatch(activeProfile);
				startRegulationsWatch(activeProfile);
				activePage = 'dashboard';
				addNotification('Connexion', `${activeProfile.displayName || activeUser} s’est connecté.`, activeProfile.branchId || 'Toutes les boutiques');
				await saveDatabase();
				enterApp();
			} catch (error) {
				console.error('Impossible de restaurer la session.', error);
				displayToast(navigator.onLine ? 'Impossible de charger votre espace. Réessayez ou contactez la responsable.' : error.message);
				if (!navigator.onLine) return;
				await signOutAccount();
			}
		}
		async function logout() {
			try {
				const pending = await cloudSaveQueue;
				if (pending === 'failed') {
					displayToast('Déconnexion annulée : une sauvegarde doit être vérifiée avant de quitter.');
					return;
				}
				await signOutAccount();
			} catch (error) {
				console.error('Échec de la déconnexion.', error);
				displayToast('La déconnexion a échoué. Réessayez.');
			}
		}
		function setPage(page) {
			if (page === 'admin' && !isOwner()) { showToast('Cette page est réservée à Maman Nathalie.'); return; }
			activePage = page;
			try { sessionStorage.setItem(SESSION_KEY, JSON.stringify({ page: activePage })); } catch (error) { /* La session Firebase reste active jusqu’à sa fermeture. */ }
			document.querySelectorAll('#nav button, #mobileBottomNav button').forEach(button => button.classList.toggle('active', button.dataset.page === page));
			document.getElementById('app').classList.remove('sidebar-open');
			renderPage();
		}
		function heading(title, description, actions = '') {
			const historyPages = ['sales', 'profits', 'expenses', 'products', 'customers', 'debts'];
			const backButton = historyPages.includes(activePage) ? '<button class="btn secondary" type="button" data-page="dashboard">← Retour en arrière</button>' : '';
			return `<div class="page-heading"><div><p class="eyebrow">GESTION JJM SHOP</p><h2>${title}</h2><p class="subtle">${description}</p></div><div class="heading-actions">${actions}${backButton}</div></div>`;
		}
		function actionIcon(action, itemId, label, icon) {
			const icons = {
				edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4Z"/>',
				delete: '<path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="m19 6-1 14H6L5 6"/><path d="M10 11v5m4-5v5"/>',
				info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-8h.01"/>'
			};
			return `<button class="icon-action icon-action-${icon}" type="button" data-action="${action}" data-id="${escapeHtml(itemId)}" title="${label}" aria-label="${label}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[icon]}</svg></button>`;
		}
		function recordActions(itemId, infoAction, editAction, deleteAction) {
			return `<div class="table-actions">${isAdmin() ? `${actionIcon(editAction, itemId, 'Modifier', 'edit')}${actionIcon(deleteAction, itemId, 'Supprimer', 'delete')}` : ''}${actionIcon(infoAction, itemId, 'Voir les informations', 'info')}</div>`;
		}
		function movementActions(movement) {
			if (movement.type === 'sale') return recordActions(movement.id, 'sale-history', 'edit-sale', 'delete-sale');
			if (movement.type === 'purchase') return recordActions(movement.id, 'purchase-info', 'edit-purchase', 'delete-purchase');
			if (movement.type === 'debt-addition' || movement.type === 'debt-payment') return recordActions(movement.id, 'debt-movement-info', 'edit-debt-movement', 'delete-debt-movement');
			if (movement.type === 'expense') return recordActions(movement.id, 'expense-info', 'edit-expense', 'delete-expense');
			return `<div class="table-actions">${actionIcon('customer-info', movement.customerId, 'Voir les informations', 'info')}</div>`;
		}
		function metric(title, value, note, icon, page = '') {
			const tag = page ? 'button' : 'div';
			const attributes = page ? ` type="button" data-page="${page}" aria-label="Voir l’historique : ${title}"` : '';
			return `<${tag} class="metric"${attributes}><div class="metric-top"><span>${title}</span><span class="metric-icon">${icon}</span></div><strong>${value}</strong><small>${note}</small></${tag}>`;
		}
		function emptyRow(columns, text) { return `<tr><td class="table-empty" colspan="${columns}">${text}</td></tr>`; }
		function listControls(targetId, placeholder, label, includeStock = false) {
			const stockOptions = includeStock ? '<option value="stock-asc">Stock croissant</option><option value="stock-desc">Stock décroissant</option>' : '';
			return `<div class="list-tools"><input class="toolbar-search" type="search" data-list-search="${targetId}" placeholder="${placeholder}" aria-label="${label}"><select class="list-sort" data-list-sort="${targetId}" aria-label="Trier la liste"><option value="">Ordre initial</option><option value="name">Nom (A à Z)</option><option value="amount-asc">Montant croissant</option><option value="amount-desc">Montant décroissant</option>${stockOptions}</select></div>`;
		}
		function listItemAttributes(name, amount, stock = null) {
			const stockAttribute = stock === null ? '' : ` data-sort-stock="${Number(stock) || 0}"`;
			return `data-sort-name="${escapeHtml(name || '').toLocaleLowerCase('fr')}" data-sort-amount="${Number(amount) || 0}"${stockAttribute}`;
		}
		function movementLabel(type) { return ({ sale: 'Vente', purchase: 'Achat', expense: 'Dépense', 'debt-addition': 'Ajout de dette', 'debt-payment': 'Règlement dette' })[type] || type; }
		function customerFullName(customer) { return [customer.firstName, customer.lastName].filter(Boolean).join(' '); }
		function normalizePhone(phone) { return String(phone || '').replace(/\D/g, ''); }
		function renderPage() {
			document.querySelector('.topbar-title').textContent = `GESTION JJM SHOP · ${LABELS[activePage]}`;
			document.querySelectorAll('#nav button, #mobileBottomNav button').forEach(button => button.classList.toggle('active', button.dataset.page === activePage));
			const renderers = { dashboard: renderDashboard, products: renderProducts, categories: renderCategories, sales: renderSales, purchases: renderPurchases, expenses: renderExpenses, profits: renderProfits, customers: renderCustomers, debts: renderDebts, reminders: renderReminders, reports: renderReports, regulations: renderRegulations, settings: renderSettings, admin: renderAdmin };
			document.getElementById('content').innerHTML = renderers[activePage]();
			if (activePage === 'settings') bindSettingsForms();
		}
		function renderSettings() {
			const passwordLocked = isOwner();
			const employeePasswordHelp = activeProfile?.role === 'employee'
				? '<p class="subtle">Pour changer votre mot de passe, demandez à Maman Nathalie de vous envoyer un lien par e-mail. Ouvrez ce lien pour choisir votre nouveau mot de passe.</p>'
				: '';
			const passwordForm = activeProfile?.role === 'employee' ? employeePasswordHelp
				: `<form id="passwordSettingsForm"><div class="form-grid"><div class="field full"><label for="currentPassword">Mot de passe actuel</label><input id="currentPassword" name="currentPassword" type="password" autocomplete="current-password" ${passwordLocked ? 'disabled' : 'required'}></div><div class="field full"><label for="newPassword">Nouveau mot de passe</label><input id="newPassword" name="newPassword" type="password" minlength="8" autocomplete="new-password" ${passwordLocked ? 'disabled' : 'required'}></div><div class="field full"><label for="confirmPassword">Confirmer le nouveau mot de passe</label><input id="confirmPassword" name="confirmPassword" type="password" minlength="8" autocomplete="new-password" ${passwordLocked ? 'disabled' : 'required'}></div></div><div class="form-actions"><button class="btn" type="submit" ${passwordLocked ? 'disabled aria-disabled="true"' : ''}>Changer le mot de passe</button></div></form>`;
			return `${heading('Paramètres', 'Personnalisez votre profil et sécurisez votre accès.', '')}
				<div class="settings-grid">
					<section class="panel"><div class="panel-head"><h3>Informations personnelles</h3></div><div class="panel-body"><form id="profileSettingsForm"><div class="form-grid"><div class="field full"><label for="profileDisplayName">Nom affiché</label><input id="profileDisplayName" name="displayName" maxlength="100" required value="${escapeHtml(activeProfile?.displayName || '')}"></div><div class="field full"><label for="profileContactEmail">E-mail de contact</label><input id="profileContactEmail" name="contactEmail" type="email" maxlength="254" value="${escapeHtml(activeProfile?.contactEmail || '')}"></div><div class="field full"><label for="profilePhotoFile">Photo de profil</label><input id="profilePhotoFile" name="photo" type="file" accept="image/*"><img class="profile-settings-photo" src="${escapeHtml(activeProfile?.photo || 'logo-jjm.png')}" alt="Photo actuelle"></div></div><div class="form-actions"><button class="btn" type="submit">Enregistrer le profil</button></div></form></div></section>
					<section class="panel"><div class="panel-head"><h3>Mot de passe</h3></div><div class="panel-body">${passwordForm}</div></section>
					<section class="panel"><div class="panel-head"><h3>Confidentialité</h3></div><div class="panel-body"><p class="subtle">Chaque compte ne voit que les données autorisées pour son rôle et sa boutique. Une copie de travail est conservée sur cet appareil afin de permettre la consultation et les enregistrements hors connexion; les changements en attente sont transmis au retour du réseau.</p></div></section>
				</div>`;
		}
		function bindSettingsForms() {
			document.getElementById('profileSettingsForm').addEventListener('submit', async event => {
				event.preventDefault();
				if (!navigator.onLine) { showToast('Connectez-vous à Internet pour modifier le profil.'); return; }
				const form = event.currentTarget;
				try {
					const photoFile = form.elements.photo.files[0];
					const photo = photoFile ? await readProductPhoto(photoFile) : activeProfile.photo || '';
					const updated = await updateAccountProfile(activeProfile, {
						displayName: form.elements.displayName.value,
						contactEmail: form.elements.contactEmail.value,
						photo
					});
					Object.assign(activeProfile, updated);
					await persistOfflineState(database);
					addNotification('Profil modifié', `${activeProfile.displayName || 'Un membre'} a mis à jour ses informations personnelles.`, activeProfile.branchId || 'Toutes les boutiques');
					await saveDatabase();
					document.getElementById('sideRole').textContent = activeProfile.displayName;
					const avatar = document.getElementById('profileAvatar');
					avatar.src = photo || 'logo-jjm.png';
					avatar.alt = `Photo de ${activeProfile.displayName}`;
					renderPage();
					showToast('Profil mis à jour.');
				} catch (error) {
					console.error('Impossible de mettre à jour le profil.', error);
					displayToast('Impossible de mettre à jour le profil. Vérifiez votre connexion et réessayez.');
				}
			});
			const passwordForm = document.getElementById('passwordSettingsForm');
			if (!passwordForm) return;
			if (isOwner()) {
				passwordForm.addEventListener('submit', event => {
					event.preventDefault();
					showToast('Cette action n’est pas disponible.');
				});
				return;
			}
			passwordForm.addEventListener('submit', async event => {
				event.preventDefault();
				if (!navigator.onLine) { showToast('Connectez-vous à Internet pour modifier le mot de passe.'); return; }
				const form = event.currentTarget;
				if (form.elements.newPassword.value !== form.elements.confirmPassword.value) {
					showToast('La confirmation ne correspond pas au nouveau mot de passe.');
					return;
				}
				try {
					await updateAccountPassword(activeAuthUser, form.elements.currentPassword.value, form.elements.newPassword.value);
					form.reset();
					addNotification('Mot de passe modifié', `${activeProfile.displayName || 'Un membre de l’équipe'} a modifié son mot de passe. Le mot de passe lui-même n’est ni affiché ni enregistré.`, activeProfile.branchId);
					if (await saveDatabase() === 'failed') {
						showToast('Mot de passe modifié, mais la notification à la responsable n’a pas pu être enregistrée.');
						return;
					}
					showToast('Mot de passe modifié. La responsable en est informée.');
				} catch (error) {
					console.error('Impossible de modifier le mot de passe.', error);
					displayToast('Mot de passe actuel incorrect ou modification impossible. Réessayez.');
				}
			});
		}
		function renderDashboard() {
			const displayName = activeProfile?.displayName || 'utilisateur';
			const products = visibleItems(database.products);
			const movements = visibleItems(database.movements);
			const salesToday = movements.filter(item => item.type === 'sale' && item.date === today());
			const expensesToday = visibleItems(database.expenses).filter(item => item.date === today());
			const revenue = salesToday.reduce((sum, item) => sum + item.total, 0);
			const expensesTotal = expensesToday.reduce((sum, item) => sum + item.amount, 0);
			const profit = salesToday.reduce((sum, item) => sum + item.profit, 0) - expensesTotal;
			const debts = visibleItems(database.customers).reduce((sum, customer) => sum + customerDebt(customer.id), 0);
			const lowStock = products.filter(product => product.stock <= 3);
			const recent = [...movements, ...visibleItems(database.expenses).map(item => ({ ...item, type: 'expense', productName: item.description, quantity: 0, total: item.amount }))].sort((a, b) => b.createdAt - a.createdAt).slice(0, 6);
			const rows = recent.length ? recent.map(item => `<tr ${listItemAttributes(item.productName || item.customerName, item.total)}><td>${dateLabel(item.date)}</td><td><span class="pill">${movementLabel(item.type)}</span></td><td><span class="row-title">${escapeHtml(item.productName || item.customerName || '—')}</span><div class="row-sub">${escapeHtml(item.location || '')}</div></td><td>${item.quantity || '—'}</td><td>${money(item.total)}</td><td>${movementActions(item)}</td></tr>`).join('') : emptyRow(6, 'Les mouvements apparaîtront ici après la première opération.');
			return `${heading(`Bonjour, ${escapeHtml(displayName)}.`, 'Voici l’historique des ventes.', '<button class="btn secondary" data-action="purchase">＋ Enregistrer un achat</button><button class="btn" data-action="sale">＋ Enregistrer une vente</button>')}${productCarousel(products)}
				<div class="metrics">${metric('Ventes du jour', money(revenue), `${salesToday.length} transaction(s)`, '↗', 'sales')}${metric('Bénéfice net du jour', money(profit), 'Marge brute moins dépenses', '◒', 'profits')}${metric('Dépenses du jour', money(expensesTotal), `${expensesToday.length} dépense(s)`, '−', 'expenses')}${metric('Articles en stock', products.reduce((sum, item) => sum + Number(item.stock), 0), `${products.length} références`, '◫', 'products')}${metric('Dettes clients', money(debts), 'Montant restant à recouvrer', '◎', 'customers')}</div>
				<div class="dashboard-grid"><section class="panel"><div class="panel-head"><h3>Mouvements récents</h3><div class="heading-actions"><button class="btn secondary small" data-action="print-dashboard">↓ Imprimer</button><button class="btn secondary small" data-page="reports">Voir les rapports</button></div></div><div class="panel-body">${listControls('dashboardRows', 'Rechercher…', 'Rechercher un mouvement')}</div><div class="table-wrap"><table><thead><tr><th>Date</th><th>Opération</th><th>Article / client</th><th>Qté</th><th>Montant</th><th>Actions</th></tr></thead><tbody id="dashboardRows">${rows}</tbody></table></div></section>
				<div style="display:grid;gap:16px"><section class="panel"><div class="panel-head"><h3>Actions rapides</h3></div><div class="panel-body"><div class="quick-actions"><button class="btn secondary" data-action="product">＋ Nouvel article</button><button class="btn secondary" data-action="customer">＋ Nouveau client</button><button class="btn secondary" data-action="expense">− Ajouter une dépense</button><button class="btn secondary" data-page="reminders">◷ Rappels dus</button><button class="btn secondary" data-page="reports">▤ Consulter les rapports</button></div></div></section><section class="panel"><div class="panel-head"><h3>À surveiller</h3><span class="status ${lowStock.length ? 'warn' : ''}">${lowStock.length} stock bas</span></div><div class="panel-body"><div class="stock-list">${lowStock.length ? lowStock.slice(0, 5).map(item => `<div class="stock-line"><span>${escapeHtml(item.name)}</span><span>${item.stock} restant(s)</span></div>`).join('') : '<span class="subtle" style="font-size:12px">Aucun article sous le seuil de 4 pièces.</span>'}</div></div></section></div></div>`;
		}
		function productCarousel(products) {
			const featured = products.filter(item => item.photo?.startsWith('data:image/')).slice(0, 8);
			if (!featured.length) return '';
			const cards = featured.map(item => `<article class="product-carousel-card"><img src="${escapeHtml(item.photo)}" alt="${escapeHtml(item.name)}"><span>${escapeHtml(item.name)}</span></article>`).join('');
			return `<section class="product-carousel" aria-label="Articles récents"><div class="product-carousel-track">${cards}<div aria-hidden="true" style="display:flex;gap:14px">${cards}</div></div></section>`;
		}
		function renderProducts() {
			const products = visibleItems(database.products);
			const selectedCategory = sessionStorage.getItem('jjm-shop-category-filter') || '';
			const categoryNames = [...new Set([...database.categories, ...products.map(item => item.category).filter(Boolean)])].sort((a, b) => a.localeCompare(b, 'fr'));
			const categoryFilter = `<select class="list-sort" id="productCategoryFilter" aria-label="Filtrer par catégorie"><option value="">Toutes les catégories</option>${categoryNames.map(category => `<option value="${escapeHtml(category)}"${category === selectedCategory ? ' selected' : ''}>${escapeHtml(category)}</option>`).join('')}</select>`;
			const filtered = selectedCategory ? products.filter(item => item.category === selectedCategory) : products;
			const rows = filtered.length ? filtered.map(item => `<tr ${listItemAttributes(item.name, item.price, item.stock)}><td>${item.photo && item.photo.startsWith('data:image/') ? `<button class="product-photo-button" type="button" data-action="product-photo" data-id="${escapeHtml(item.id)}" aria-label="Agrandir la photo de ${escapeHtml(item.name)}"><img class="product-photo" src="${escapeHtml(item.photo)}" alt=""></button>` : '—'}</td><td><span class="row-title">${escapeHtml(item.name)}</span><div class="row-sub">${escapeHtml(item.category || 'Sans catégorie')}</div></td><td>${escapeHtml(item.sku || item.barcode || '—')}</td><td>${escapeHtml(item.size || '—')} / ${escapeHtml(item.color || '—')}</td><td>${item.stock}</td><td>${money(item.price)}</td><td>${escapeHtml(item.location)}</td><td>${recordActions(item.id, 'product-info', 'edit-product', 'delete-product')}</td></tr>`).join('') : emptyRow(8, 'Aucun article ne correspond à ce filtre.');
			return `${heading('Articles', 'Catalogue et niveaux de stock.', `<button class="btn secondary" data-action="print-products">↓ Imprimer les articles</button><button class="btn" data-action="product">＋ Nouvel article</button>`)}<section class="panel"><div class="panel-head"><h3>${filtered.length} référence(s)</h3><div class="list-tools">${categoryFilter}${listControls('productRows', 'Nom, code, catégorie…', 'Rechercher un article', true)}</div></div><div class="table-wrap"><table><thead><tr><th>Photo</th><th>Article</th><th>Code / code-barres</th><th>Taille / couleur</th><th>Stock</th><th>Prix de vente</th><th>Boutique</th><th>Actions</th></tr></thead><tbody id="productRows">${rows}</tbody></table></div></section>`;
		}
		function renderSales() {
			const movements = visibleItems(database.movements).filter(item => item.type === 'sale').sort((a, b) => b.createdAt - a.createdAt);
			const totalSales = movements.reduce((sum, item) => sum + Number(item.total || 0), 0);
			const totalPaid = movements.reduce((sum, item) => sum + Number(item.paidAmount || 0), 0);
			const totalDebt = movements.reduce((sum, item) => sum + Number(item.debtAmount || 0), 0);
			const rows = movements.length ? movements.map(item => `<tr ${listItemAttributes(item.productName, item.total)}><td>${escapeHtml(item.invoiceNumber || '—')}</td><td>${dateLabel(item.date)}</td><td>${escapeHtml(item.productName)}</td><td>${escapeHtml(item.customerName || 'Vente comptant')}</td><td>${item.quantity}</td><td>${money(item.total)}</td><td class="sales-paid">${money(item.paidAmount || 0)}</td><td>${money(item.debtAmount || 0)}</td><td>${escapeHtml(item.location)}</td><td>${recordActions(item.id, 'sale-history', 'edit-sale', 'delete-sale')}</td></tr>`).join('') : emptyRow(10, 'Aucune vente enregistrée.');
			const totalsFooter = movements.length ? `<tfoot><tr><td colspan="5">Total de toutes les ventes</td><td>${money(totalSales)}</td><td class="sales-paid">${money(totalPaid)}</td><td>${money(totalDebt)}</td><td colspan="2">${movements.length} vente(s)</td></tr></tfoot>` : '';
			return `${heading('Ventes', 'Historique des sorties et du chiffre d’affaires.', `<button class="btn secondary" data-action="print-sales">↓ Imprimer les ventes</button><button class="btn" data-action="sale">＋ Nouvelle vente</button>`)}<section class="panel"><div class="panel-head"><h3>${movements.length} vente(s)</h3>${listControls('salesRows', 'Rechercher dans les ventes…', 'Rechercher une vente')}</div><div class="table-wrap"><table><thead><tr><th>N° facture</th><th>Date</th><th>Article</th><th>Client</th><th>Qté</th><th>Total</th><th class="sales-paid">Montant payé</th><th>Reste à payer</th><th>Boutique</th><th>Actions</th></tr></thead><tbody id="salesRows">${rows}</tbody>${totalsFooter}</table></div></section>`;
		}
		function renderPurchases() {
			const movements = visibleItems(database.movements).filter(item => item.type === 'purchase').sort((a, b) => b.createdAt - a.createdAt);
			const rows = movements.length ? movements.map(item => `<tr ${listItemAttributes(item.productName, item.total)}><td>${dateLabel(item.date)}</td><td>${escapeHtml(item.productName)}</td><td>${escapeHtml(item.supplier || '—')}</td><td>${item.quantity}</td><td>${money(item.total)}</td><td>${escapeHtml(item.location)}</td><td>${recordActions(item.id, 'purchase-info', 'edit-purchase', 'delete-purchase')}</td></tr>`).join('') : emptyRow(7, 'Aucun achat enregistré.');
			return `${heading('Achats & réapprovisionnement', 'Recherchez un article du catalogue ou scannez son code-barres pour ajouter du stock.', `<button class="btn secondary" data-action="print-purchases">↓ Imprimer les achats</button><button class="btn" data-action="purchase">＋ Enregistrer un achat</button>`)}<section class="panel"><div class="panel-head"><h3>${movements.length} achat(s)</h3>${listControls('purchaseRows', 'Rechercher un achat…', 'Rechercher un achat')}</div><div class="table-wrap"><table><thead><tr><th>Date</th><th>Article</th><th>Fournisseur</th><th>Qté</th><th>Coût total</th><th>Boutique</th><th>Actions</th></tr></thead><tbody id="purchaseRows">${rows}</tbody></table></div></section>`;
		}
		function renderExpenses() {
			const expenses = visibleItems(database.expenses).sort((a, b) => b.createdAt - a.createdAt);
			const rows = expenses.length ? expenses.map(item => `<tr ${listItemAttributes(item.description, item.amount)}><td>${escapeHtml(item.id || '—')}</td><td>${dateLabel(item.date)}</td><td><span class="row-title">${escapeHtml(item.description)}</span></td><td><span class="pill">${escapeHtml(item.category)}</span></td><td>${money(item.amount)}</td><td>${escapeHtml(item.location)}</td><td>${recordActions(item.id, 'expense-info', 'edit-expense', 'delete-expense')}</td></tr>`).join('') : emptyRow(7, 'Aucune dépense enregistrée.');
			const total = expenses.reduce((sum, item) => sum + Number(item.amount), 0);
			return `${heading('Dépenses', 'Enregistrez les charges de chaque boutique et suivez leur total.', `<button class="btn secondary" data-action="print-expenses">↓ Imprimer les dépenses</button><button class="btn" data-action="expense">＋ Nouvelle dépense</button>`)}<div class="metrics">${metric('Total des dépenses', money(total), `${expenses.length} enregistrement(s)`, '−')}</div><section class="panel"><div class="panel-head"><h3>Historique des dépenses</h3>${listControls('expenseRows', 'Rechercher une dépense…', 'Rechercher une dépense')}</div><div class="table-wrap"><table><thead><tr><th>ID</th><th>Date</th><th>Description</th><th>Catégorie</th><th>Montant</th><th>Boutique</th><th>Actions</th></tr></thead><tbody id="expenseRows">${rows}</tbody><tfoot><tr><td colspan="4">Total des dépenses (${expenses.length})</td><td>${money(total)}</td><td colspan="2"></td></tr></tfoot></table></div></section>`;
		}
		function printList(title, headers, rows, summary, totalLabel) {
			const printWindow = window.open('', '_blank');
			if (!printWindow) { showToast('La fenêtre d’impression a été bloquée. Autorisez les fenêtres contextuelles puis réessayez.'); return; }
			const tableRows = rows.length ? rows.map(row => `<tr>${row.map(cell => `<td>${cell}</td>`).join('')}</tr>`).join('') : `<tr><td class="empty" colspan="${headers.length}">Aucun élément à imprimer.</td></tr>`;
			printWindow.document.write(`<!DOCTYPE html><html lang="fr"><head><meta charset="UTF-8"><title>JJM SHOP - ${escapeHtml(title)}</title><style>
				@page { size: landscape; margin: 12mm; }
				* { box-sizing: border-box; }
				body { margin: 0; color: #202c29; font: 11px "Segoe UI", Arial, sans-serif; }
				h1 { margin: 0 0 6px; color: #104c3c; font: 24px Georgia, serif; }
				p { margin: 0 0 16px; color: #58635a; }
				table { width: 100%; border-collapse: collapse; }
				th, td { padding: 8px 7px; border: 1px solid #dfe5df; text-align: left; }
				th { background: #edf3e8; color: #104c3c; font-size: 9px; text-transform: uppercase; }
				tfoot { font-weight: 800; background: #edf3e8; }
				.empty { padding: 18px; text-align: center; }
			</style></head><body><h1>GESTION JJM SHOP — ${escapeHtml(title)}</h1><p>${escapeHtml(summary)} · Boutique : ${escapeHtml(branchScope() || 'Toutes les boutiques')} · Date d’impression : ${escapeHtml(dateLabel(today()))}</p><table><thead><tr>${headers.map(header => `<th>${escapeHtml(header)}</th>`).join('')}</tr></thead><tbody>${tableRows}</tbody>${totalLabel ? `<tfoot><tr><td colspan="${headers.length - 1}">${escapeHtml(totalLabel.label)}</td><td>${escapeHtml(totalLabel.value)}</td></tr></tfoot>` : ''}</table><script>window.onload = () => { window.focus(); window.print(); };<\/script></body></html>`);
			printWindow.document.close();
			showToast('Dans la fenêtre d’impression, choisissez « Enregistrer au format PDF ».');
		}
		function printProducts() {
			const products = visibleItems(database.products);
			const rows = products.map(item => [
				escapeHtml(item.name),
				escapeHtml(item.category || 'Sans catégorie'),
				escapeHtml(item.sku || item.barcode || '—'),
				escapeHtml([item.size, item.color].filter(Boolean).join(' / ') || '—'),
				escapeHtml(item.stock),
				escapeHtml(money(item.price)),
				escapeHtml(item.location)
			]);
			const stockTotal = products.reduce((sum, item) => sum + (Number(item.stock) || 0), 0);
			printList('Catalogue des articles', ['Article', 'Catégorie', 'Code / code-barres', 'Taille / couleur', 'Stock', 'Prix de vente', 'Boutique'], rows, `${products.length} référence(s) · ${stockTotal} article(s) en stock`);
		}
		function printExpenses() {
			const expenses = visibleItems(database.expenses).sort((a, b) => b.createdAt - a.createdAt);
			const rows = expenses.map(item => [
				escapeHtml(item.id || '—'),
				escapeHtml(dateLabel(item.date)),
				escapeHtml(item.description),
				escapeHtml(item.category),
				escapeHtml(money(item.amount)),
				escapeHtml(item.location)
			]);
			const total = expenses.reduce((sum, item) => sum + (Number(item.amount) || 0), 0);
			printList('Historique des dépenses', ['ID', 'Date', 'Description', 'Catégorie', 'Montant', 'Boutique'], rows, `${expenses.length} dépense(s)`, { label: `Total des dépenses (${expenses.length})`, value: money(total) });
		}
		function printDashboard() {
			const movements = visibleItems(database.movements);
			const recent = [...movements, ...visibleItems(database.expenses).map(item => ({ ...item, type: 'expense', productName: item.description, quantity: 0, total: item.amount }))].sort((a, b) => b.createdAt - a.createdAt).slice(0, 6);
			const rows = recent.map(item => [
				escapeHtml(dateLabel(item.date)),
				escapeHtml(movementLabel(item.type)),
				escapeHtml(item.productName || item.customerName || '—'),
				escapeHtml(item.quantity || '—'),
				escapeHtml(money(item.total)),
				escapeHtml(item.location || '—')
			]);
			printList('Mouvements récents', ['Date', 'Opération', 'Article / client', 'Quantité', 'Montant', 'Boutique'], rows, `${recent.length} mouvement(s) récent(s)`);
		}
		function printSales() {
			const sales = visibleItems(database.movements).filter(item => item.type === 'sale').sort((a, b) => b.createdAt - a.createdAt);
			const rows = sales.map(item => [
				escapeHtml(item.invoiceNumber || '—'),
				escapeHtml(dateLabel(item.date)),
				escapeHtml(item.productName),
				escapeHtml(item.customerName || 'Vente comptant'),
				escapeHtml(item.quantity),
				escapeHtml(money(item.total)),
				escapeHtml(money(item.paidAmount || 0)),
				escapeHtml(money(item.debtAmount || 0)),
				escapeHtml(item.location)
			]);
			const total = sales.reduce((sum, item) => sum + (Number(item.total) || 0), 0);
			const paid = sales.reduce((sum, item) => sum + (Number(item.paidAmount) || 0), 0);
			const debt = sales.reduce((sum, item) => sum + (Number(item.debtAmount) || 0), 0);
			printList('Historique des ventes', ['N° facture', 'Date', 'Article', 'Client', 'Qté', 'Total', 'Montant payé', 'Reste à payer', 'Boutique'], rows, `${sales.length} vente(s) · Total ${money(total)} · Payé ${money(paid)} · Restant dû ${money(debt)}`);
		}
		function printPurchases() {
			const purchases = visibleItems(database.movements).filter(item => item.type === 'purchase').sort((a, b) => b.createdAt - a.createdAt);
			const rows = purchases.map(item => [
				escapeHtml(dateLabel(item.date)),
				escapeHtml(item.productName),
				escapeHtml(item.supplier || '—'),
				escapeHtml(item.quantity),
				escapeHtml(money(item.total)),
				escapeHtml(item.location)
			]);
			const total = purchases.reduce((sum, item) => sum + (Number(item.total) || 0), 0);
			printList('Historique des achats', ['Date', 'Article', 'Fournisseur', 'Quantité', 'Coût total', 'Boutique'], rows, `${purchases.length} achat(s) · Coût total ${money(total)}`);
		}
		function printProfits() {
			const sales = visibleItems(database.movements).filter(item => item.type === 'sale').sort((a, b) => b.createdAt - a.createdAt);
			const rows = sales.map(item => [
				escapeHtml(dateLabel(item.date)),
				escapeHtml(item.productName),
				escapeHtml(item.quantity),
				escapeHtml(money(item.total)),
				escapeHtml(money(item.profit)),
				escapeHtml(item.location)
			]);
			const totalProfit = sales.reduce((sum, item) => sum + (Number(item.profit) || 0), 0);
			printList('Détail des marges de vente', ['Date', 'Article', 'Quantité', 'Vente', 'Marge brute', 'Boutique'], rows, `${sales.length} vente(s) · Marge brute totale ${money(totalProfit)}`);
		}
		function printCustomers() {
			const customers = visibleItems(database.customers);
			const rows = customers.map(person => {
				const debt = customerDebt(person.id);
				return [
					escapeHtml(customerFullName(person)),
					escapeHtml(person.function || 'Client'),
					escapeHtml(person.phone),
					escapeHtml(person.address || '—'),
					escapeHtml(money(debt)),
					escapeHtml(debt > 0 ? 'Dette en cours' : 'À jour'),
					escapeHtml(person.location)
				];
			});
			printList('Liste des clients', ['Client', 'Fonction', 'Téléphone', 'Adresse', 'Dette', 'Situation', 'Boutique'], rows, `${customers.length} client(s)`);
		}
		function printDebts() {
			const debtors = visibleItems(database.customers).map(customer => ({ customer, balance: Math.max(0, customerDebt(customer.id)) })).filter(item => item.balance > 0).sort((a, b) => b.balance - a.balance);
			const rows = debtors.map(({ customer, balance }) => [
				escapeHtml(customerFullName(customer)),
				escapeHtml(customer.phone),
				escapeHtml(money(balance)),
				escapeHtml(customer.location)
			]);
			const total = debtors.reduce((sum, item) => sum + item.balance, 0);
			printList('Dettes clients', ['Client', 'Téléphone', 'Dette restante', 'Boutique'], rows, `${debtors.length} client(s) endetté(s)`, { label: 'Total des dettes', value: money(total) });
		}
		function printReminders() {
			const reminders = dueReminders();
			const rows = reminders.map(item => [
				escapeHtml(customerFullName(item.customer)),
				escapeHtml(item.customer.phone),
				escapeHtml(dateLabel(item.dueDate)),
				escapeHtml(money(item.debt)),
				escapeHtml(item.customer.location)
			]);
			printList('Rappels de dettes', ['Client', 'Téléphone', 'Échéance', 'Dette restante', 'Boutique'], rows, `${reminders.length} rappel(s) arrivé(s) à échéance`);
		}
		function renderProfits() {
			const sales = visibleItems(database.movements).filter(item => item.type === 'sale').sort((a, b) => b.createdAt - a.createdAt);
			const monthRows = reportRows('month'); const yearRows = reportRows('year');
			const profitMonth = monthRows.filter(item => item.type === 'sale').reduce((sum, item) => sum + item.profit, 0) - monthRows.filter(item => item.type === 'expense').reduce((sum, item) => sum + item.total, 0);
			const profitYear = yearRows.filter(item => item.type === 'sale').reduce((sum, item) => sum + item.profit, 0) - yearRows.filter(item => item.type === 'expense').reduce((sum, item) => sum + item.total, 0);
			const expenseMonth = monthRows.filter(item => item.type === 'expense').reduce((sum, item) => sum + item.total, 0);
			const grossMonth = monthRows.filter(item => item.type === 'sale').reduce((sum, item) => sum + item.profit, 0);
			const rows = sales.length ? sales.map(item => `<tr ${listItemAttributes(item.productName, item.total)}><td>${dateLabel(item.date)}</td><td>${escapeHtml(item.productName)}</td><td>${item.quantity}</td><td>${money(item.total)}</td><td>${money(item.profit)}</td><td>${escapeHtml(item.location)}</td><td>${recordActions(item.id, 'sale-history', 'edit-sale', 'delete-sale')}</td></tr>`).join('') : emptyRow(7, 'Le bénéfice sera calculé dès la première vente.');
			return `${heading('Bénéfices', 'Bénéfice net calculé après déduction des dépenses enregistrées.', `<button class="btn secondary" data-action="print-profits">↓ Imprimer les bénéfices</button>`)}<div class="metrics">${metric('Bénéfice net du mois', money(profitMonth), 'Marge brute moins dépenses', '◒')}${metric('Bénéfice net annuel', money(profitYear), 'Depuis le 1er janvier', '↗')}${metric('Dépenses du mois', money(expenseMonth), 'Charges enregistrées', '−')}${metric('Marge brute du mois', money(grossMonth), 'Avant déduction des dépenses', '▤')}</div><section class="panel"><div class="panel-head"><h3>Détail des marges de vente</h3>${listControls('profitRows', 'Rechercher un article…', 'Rechercher dans les bénéfices')}</div><div class="table-wrap"><table><thead><tr><th>Date</th><th>Article</th><th>Qté</th><th>Vente</th><th>Marge brute</th><th>Boutique</th><th>Actions</th></tr></thead><tbody id="profitRows">${rows}</tbody></table></div></section>`;
		}
		function customerDebt(customerId) {
			return database.movements.filter(item => ['sale', 'debt-addition'].includes(item.type) && item.customerId === customerId).reduce((sum, item) => sum + (Number(item.debtAmount) || 0), 0) - database.movements.filter(item => item.type === 'debt-payment' && item.customerId === customerId).reduce((sum, item) => sum + Number(item.total || 0), 0);
		}
		function renderCustomers() {
			const customers = visibleItems(database.customers);
			const rows = customers.length ? customers.map(person => { const debt = customerDebt(person.id); return `<tr ${listItemAttributes(`${customerFullName(person)} ${person.matricule || ''}`, debt)}><td><span class="row-title">${escapeHtml(customerFullName(person))}</span><div class="row-sub">Matricule : ${escapeHtml(person.matricule || '—')} · ${escapeHtml(person.function || 'client')}</div></td><td>${escapeHtml(person.phone)}</td><td>${escapeHtml(person.address || '—')}</td><td>${money(debt)}</td><td><span class="status ${debt > 0 ? 'warn' : ''}">${debt > 0 ? 'Dette en cours' : 'À jour'}</span></td><td>${escapeHtml(person.location)}</td><td>${recordActions(person.id, 'customer-info', 'edit-customer', 'delete-customer')}</td></tr>`; }).join('') : emptyRow(7, 'Aucun client enregistré.');
			return `${heading('Clients', 'Coordonnées, historique des achats et suivi des dettes.', `<button class="btn secondary" data-action="print-customers">↓ Imprimer les clients</button><button class="btn" data-action="customer">＋ Nouveau client</button>`)}<section class="panel"><div class="panel-head"><h3>${customers.length} client(s)</h3>${listControls('customerRows', 'Nom, prénom, matricule…', 'Rechercher un client  ')}</div><div class="table-wrap"><table><thead><tr><th>Client / fonction</th><th>Téléphone</th><th>Adresse</th><th>Dette</th><th>Situation</th><th>Boutique</th><th>Actions</th></tr></thead><tbody id="customerRows">${rows}</tbody></table></div></section>`;
		}
		function renderDebts() {
			const debtors = visibleItems(database.customers).map(customer => ({ customer, balance: Math.max(0, customerDebt(customer.id)) })).filter(item => item.balance > 0).sort((a, b) => b.balance - a.balance);
			const totalDebt = debtors.reduce((sum, item) => sum + item.balance, 0);
			const rows = debtors.length ? debtors.map(({ customer, balance }) => `<tr ${listItemAttributes(customerFullName(customer), balance)}><td>${escapeHtml(customerFullName(customer))}</td><td>${escapeHtml(customer.phone)}</td><td>${money(balance)}</td><td>${escapeHtml(customer.location)}</td><td>${recordActions(customer.id, 'customer-info', 'edit-customer', 'delete-customer')}</td></tr>`).join('') : emptyRow(5, 'Aucune dette en cours.');
			return `${heading('Dettes', 'Suivez les soldes restant dus et enregistrez les règlements des clients.', `<button class="btn secondary" data-action="print-debts">↓ Imprimer les dettes</button><button class="btn" data-action="add-debt">＋ Ajouter une dette</button>`)}<div class="metrics"><button class="metric" type="button" data-action="show-debtors" aria-label="Afficher les clients endettés"><div class="metric-top"><span>Total des dettes</span><span class="metric-icon">◎</span></div><strong>${money(totalDebt)}</strong><small>${debtors.length} client(s) concerné(s)</small></button></div><section class="panel" id="debtorsPanel"><div class="panel-head"><h3>Clients avec une dette</h3>${listControls('debtorRows', 'Nom ou téléphone…', 'Rechercher un débiteur')}</div><div class="table-wrap"><table><thead><tr><th>Client</th><th>Téléphone</th><th>Dette restante</th><th>Boutique</th><th>Actions</th></tr></thead><tbody id="debtorRows">${rows}</tbody></table></div></section>`;
		}
		function customerOpenDebtItems(customerId) {
			const sales = database.movements.filter(item => ['sale', 'debt-addition'].includes(item.type) && item.customerId === customerId && Number(item.debtAmount) > 0).sort((a, b) => a.createdAt - b.createdAt);
			let paymentsLeft = database.movements.filter(item => item.type === 'debt-payment' && item.customerId === customerId).reduce((sum, item) => sum + Number(item.total || 0), 0);
			return sales.flatMap(sale => {
				const initialDebt = Number(sale.debtAmount) || 0;
				const remaining = Math.max(0, initialDebt - paymentsLeft);
				paymentsLeft = Math.max(0, paymentsLeft - initialDebt);
				return remaining > 0 ? [{ sale, remaining }] : [];
			});
		}
		function printCustomerDebt(customerId) {
			if (!isOwner()) { showToast('Cette action est réservée à Maman Nathalie.'); return; }
			const customer = database.customers.find(item => item.id === customerId);
			if (!customer) { showToast('Ce client est introuvable.'); return; }
			const debts = customerOpenDebtItems(customerId);
			if (!debts.length) { showToast('Ce client n’a aucune dette restante.'); return; }
			const printWindow = window.open('', '_blank');
			if (!printWindow) { showToast('La fenêtre d’impression a été bloquée. Autorisez les fenêtres contextuelles puis réessayez.'); return; }
			const rows = debts.map(({ sale, remaining }) => `<tr><td>${escapeHtml(dateLabel(sale.date))}</td><td>${escapeHtml(sale.invoiceNumber || '—')}</td><td>${escapeHtml(sale.productName || sale.description || 'Dette ajoutée')}</td><td>${Number(sale.quantity) || 0}</td><td>${money(sale.total)}</td><td>${money(sale.paidAmount || 0)}</td><td>${money(sale.debtAmount || 0)}</td><td>${money(remaining)}</td></tr>`).join('');
			const totalSales = debts.reduce((sum, item) => sum + Number(item.sale.total || 0), 0);
			const totalInitialDebt = debts.reduce((sum, item) => sum + Number(item.sale.debtAmount || 0), 0);
			const totalRemaining = debts.reduce((sum, item) => sum + item.remaining, 0);
			printWindow.document.write(`<!DOCTYPE html><html lang="fr"><head><meta charset="UTF-8"><title>État des dettes - ${escapeHtml(customerFullName(customer))}</title><style>
				@page { size: landscape; margin: 14mm; }
				* { box-sizing: border-box; }
				body { color: #202c29; font: 12px "Segoe UI", Arial, sans-serif; }
				h1 { margin: 0 0 8px; color: #104c3c; font: 24px Georgia, serif; }
				p { margin: 5px 0; color: #58635a; }
				table { width: 100%; margin-top: 20px; border-collapse: collapse; }
				th, td { padding: 9px 7px; border: 1px solid #d5ddd6; text-align: left; }
				th { background: #edf3e8; color: #104c3c; }
				tfoot { background: #edf3e8; font-weight: 800; }
			</style></head><body><h1>État des dettes — JJM SHOP</h1><p><strong>Client :</strong> ${escapeHtml(customerFullName(customer))} · <strong>Téléphone :</strong> ${escapeHtml(customer.phone)} · <strong>Boutique :</strong> ${escapeHtml(customer.location)}</p><p><strong>Date d’impression :</strong> ${escapeHtml(dateLabel(today()))} · <strong>Dette totale restante :</strong> ${money(totalRemaining)}</p><table><thead><tr><th>Date</th><th>N° facture</th><th>Article</th><th>Qté</th><th>Total ligne</th><th>Payé à la vente</th><th>Dette initiale</th><th>Reste dû</th></tr></thead><tbody>${rows}</tbody><tfoot><tr><td colspan="4">Total des lignes encore dues</td><td>${money(totalSales)}</td><td></td><td>${money(totalInitialDebt)}</td><td>${money(totalRemaining)}</td></tr></tfoot></table><script>window.onload = () => { window.focus(); window.print(); };<\/script></body></html>`);
			printWindow.document.close();
		}
		function dueReminders() {
			return visibleItems(database.customers).flatMap(customer => {
				const overdueDates = customerOpenDebtItems(customer.id).map(({ sale }) => sale.dueDate).filter(dueDate => dueDate && dueDate <= today());
				const debt = customerDebt(customer.id);
				return debt > 0 && overdueDates.length ? [{ customer, debt, dueDate: overdueDates.sort()[0] }] : [];
			});
		}
		function renderReminders() {
			const reminders = dueReminders();
			const rows = reminders.length ? reminders.map(item => {
				const name = customerFullName(item.customer);
				const phone = normalizePhone(item.customer.phone);
				const waPhone = phone.startsWith('0') ? `243${phone.slice(1)}` : phone.length === 9 ? `243${phone}` : phone;
				const message = `Bonjour ${name}, JJM SHOP vous rappelle qu’un solde de ${money(item.debt)} reste à régulariser${item.dueDate ? ` depuis le ${dateLabel(item.dueDate)}` : ''}. Pour toute question, contactez-nous. Merci.`;
				const whatsappLink = waPhone.length >= 10 ? `<a class="btn whatsapp-button" href="https://wa.me/${encodeURIComponent(waPhone)}?text=${encodeURIComponent(message)}" target="_blank" rel="noopener noreferrer" aria-label="Préparer un rappel WhatsApp pour ${escapeHtml(name)}">Préparer le rappel WhatsApp <span aria-hidden="true">↗</span></a>` : '<span class="subtle invalid-phone">Numéro WhatsApp à vérifier</span>';
				return `<div class="reminder-item" ${listItemAttributes(name, item.debt)}><div class="reminder-customer"><strong>${escapeHtml(name)}</strong><p>Échéance : ${dateLabel(item.dueDate)} · Solde : ${money(item.debt)}</p><a class="reminder-phone" href="tel:${encodeURIComponent(item.customer.phone)}">${escapeHtml(item.customer.phone)}</a></div><div class="reminder-actions"><button class="btn secondary small" data-action="customer-info" data-id="${escapeHtml(item.customer.id)}">Voir le compte</button>${whatsappLink}</div></div>`;
			}).join('') : '<div class="panel"><div class="table-empty">Aucun rappel arrivé à échéance pour le moment.</div></div>';
			return `${heading('Rappels de dettes', 'Les rappels apparaissent lorsque la date prévue est atteinte.', `<button class="btn secondary" data-action="print-reminders">↓ Imprimer les rappels</button>`)}<section class="panel"><div class="panel-head"><h3>${reminders.length} rappel(s)</h3>${listControls('reminderRows', 'Nom ou téléphone…', 'Rechercher un rappel')}</div><div class="panel-body"><div class="reminder-list" id="reminderRows">${rows}</div></div></section>`;
		}
		function renderRegulations() {
			const chapters = [
				{
					number: 'I', title: 'Début de la journée', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.42 1.42m11.3 11.3 1.42 1.42M2 12h2m16 0h2M4.93 19.07l1.42-1.42m11.3-11.3 1.42-1.42"/></svg>',
					articles: [
						['Article 1 · Horaires', '<p><strong>Bukavu</strong> : du lundi au vendredi, de 8 h 45 à 19 h 30. Le samedi, au plus tard 30 minutes après les heures de salongo, soit 11 h 30. Le dimanche, le travail a lieu lorsqu’une urgence l’impose.</p><p><strong>Kinshasa</strong> : du lundi au vendredi, de 8 h 45 à 19 h 30. Le samedi, au plus tard 30 minutes après les heures de salongo. Le dimanche, le travail a lieu lorsqu’une urgence l’impose.</p>'],
						['Article 2 · Prière', '<p>Chaque journée de travail commence par une prière d’ensemble.</p>'],
						['Article 3 · Propreté', '<p>La boutique est balayée, torchonnée et tenue propre tous les jours.</p>']
					]
				},
				{
					number: 'II', title: 'Fin de la journée', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M20.5 15.5A8.5 8.5 0 0 1 8.5 3.5 8.5 8.5 0 1 0 20.5 15.5Z"/></svg>',
					articles: [
						['Article 4 · Absence et empêchement', '<p>Toute absence non justifiée est indiquée dans le règlement comme entraînant une retenue de 20 % du salaire. En cas d’empêchement, informer la direction 48 heures à l’avance et fournir un motif fondé.</p>'],
						['Article 5 · Rapport quotidien', '<p>Un rapport est envoyé chaque jour, qu’il y ait eu des ventes ou non. Il est accompagné des photos des articles vendus et des preuves de sortie ou de dépense (envoi, achat, rendez-vous, etc.). Indiquer aussi le solde de caisse et le stock restant selon l’inventaire mensuel.</p>']
					]
				},
				{
					number: 'III', title: 'Envoi des rapports', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3h8l4 4v14H6zM14 3v5h5M9 12h6M9 16h6"/></svg>',
					articles: [
						['Article 6 · Fréquence et format', '<ul><li><strong>Chaque jour :</strong> en fin de journée, rapport écrit ou manuscrit et audio, même sans vente, avec les photos des articles vendus.</li><li><strong>Chaque semaine :</strong> synthèse du lundi au dimanche, au plus tard le dimanche à 18 h 30. Indiquer ventes, dettes, paiements et dépenses; envoyer un écrit et un audio de 2 minutes maximum.</li><li><strong>Chaque mois :</strong> rapport détaillé en PDF, synthèse vocale de 2 minutes maximum et appel vidéo WhatsApp avec partage d’écran.</li><li><strong>Inventaire mensuel :</strong> préciser la quantité d’habits restant en stock.</li><li><strong>Chaque année :</strong> rapport annuel PDF à envoyer au plus tard le 10 janvier.</li></ul>']
					]
				},
				{
					number: 'IV', title: 'Dépenses et envois', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19V5m0 14h16M7 15l4-4 3 2 5-7"/></svg>',
					articles: [
						['Article 7 · Tenue des rapports', '<p>Dans le cahier, noter les dépenses en noir, les dettes en rouge et les ventes en bleu.</p><div class="regulation-ledger"><span class="ledger-sale">Ventes · bleu</span><span class="ledger-debt">Dettes · rouge</span><span class="ledger-expense">Dépenses · noir</span></div><p><strong>Formules indiquées :</strong> rapport journalier : ventes − dépenses = argent en caisse (espèces et téléphone); rapport hebdomadaire : ventes du lundi au samedi − dépenses du lundi au samedi = total caisse; rapport mensuel : ventes des semaines − dépenses des semaines.</p><p>Le texte source donne aussi la relation « vente = argent espèces + dépenses ».</p><details class="regulation-example"><summary>Consulter l’exemple de rapport transmis</summary><div class="regulation-example-body"><p><strong>Samedi 10 janvier 2026</strong> · Vente : Maman Fatou achète une babouche Tommy à 100 $, donne 65 $, reste 35 $. Paiement : Papa Freddy verse 300 $ sur la dette du 20 décembre 2025, solde 0. Dépense : envoi MoneyGram de 200 $ par Jose. Caisse indiquée : 65 + 300 = 165 $.</p><p><strong>Lundi 12 janvier 2026</strong> · Paiement : Madame Nardy règle 20 $ restants pour une box caleçon. Dépense : 0. Caisse indiquée : 185 $.</p><p><strong>Samedi 26 janvier 2026</strong> · Vente : un tricot Tommy à 250 $. Paiement : Papa Arman verse 200 $ sur la dette du 20 janvier 2025, reste 80 $. Dépenses : achat courant 20 $ et taxe annuelle 50 $. Caisse indiquée : 365 $.</p><p><strong>Lundi 28 janvier 2026</strong> · Vente : Madame Lucke achète un Ketch à 300 $, donne 200 $, reste 100 $. Dépense : 0. Caisse indiquée : 565 $.</p><p class="regulation-caution">Attention : les jours de semaine et plusieurs soldes de caisse des exemples sont à vérifier par rapport aux dates et opérations. Les montants sont reproduits du texte transmis, sans validation comptable.</p></div></details>']
					]
				},
				{
					number: 'V', title: 'Entre employés et clients', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="8" r="3"/><path d="M3 20v-1a6 6 0 0 1 12 0v1M16 5a3 3 0 0 1 0 6m2 3a5 5 0 0 1 3 5v1"/></svg>',
					articles: [
						['Article 8 · Accueil', '<p>Le client est roi. Accueillir les clients avec respect, leur proposer les articles et éviter toute préférence entre eux. L’essentiel est qu’ils achètent, quelle que soit leur qualité.</p>'],
						['Article 9 · Prix', '<p>En cas d’hésitation sur un prix, contacter l’employeur.</p>'],
						['Article 10 · Dettes', '<p>Aucun crédit ne peut être accordé sans l’autorisation de l’employeur. Le règlement transmis prévoit une retenue de 50 % du salaire en cas de non-respect.</p>'],
						['Article 11 · Téléphone boutique', '<p>Enregistrer le numéro de chaque client dans l’adresse mail de la boutique (phone shop). Toute conversation avec les clients se fait depuis ce téléphone; publier chaque jour.</p>'],
						['Article 12 · Équipe', '<p>Travailler toujours en équipe.</p>'],
						['Article 13 · Présentation', '<p>Adopter une tenue présentable et prendre soin de soi.</p>']
					]
				},
				{
					number: 'VI', title: 'Publicité, tenue et biens du shop', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 10v4h4l8 4V6l-8 4H4ZM8 14l2 6h3l-2-5M20 9l2-2m-2 10 2 2"/></svg>',
					articles: [
						['Article 14 · Tenue du samedi', '<p>Chaque samedi, porter une tenue de la boutique (t-shirt, etc.).</p>'],
						['Article 15 · Publications', '<p>Publier des vidéos sur TikTok, Instagram, Reels Facebook et le statut du phone shop. Porter des habits présentables, parler dans les vidéos et montrer la boutique. Objectif : au moins cinq publications par semaine, du lundi au vendredi.</p>'],
						['Article 16 · Biens de la boutique', '<p>Tout ce qui appartient à la boutique reste la propriété de la boutique.</p>'],
						['Article 17 · Confidentialité', '<p>Tout ce qui se voit et s’entend à la boutique doit y rester : secret professionnel.</p>'],
						['Article 18 · Tapis', '<p>Nettoyer les tapis à la fin de chaque mois.</p>'],
						['Article 19 · Entretien des articles', '<p>Dépoussiérer les vêtements et les chaussures toutes les quatre heures, soit trois fois par jour.</p>']
					]
				},
				{
					number: 'VII', title: 'Inventaire', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="m3 7 9-4 9 4-9 4zM3 7v10l9 4 9-4V7M12 11v10"/></svg>',
					articles: [
						['Article 20 · Base de données', '<p>La base de données se charge de l’inventaire.</p>']
					]
				}
			];
			const team = [
				['Responsable principale', 'Maman Nathalie Nabintu', '+1 210 712 8820'],
				['Responsable secondaire · Bukavu', 'Maman Mimy Mukuba', '+243 997 671 752'],
				['Caisse · Bukavu', 'Perla Jose', '+243 971 325 595'],
				['Caisse · Kinshasa', 'Danette', '+243 971 320 767'],
				['Secrétaire comptable', 'Kevin Bisimwa', '+243 978 981 383'],
				['Secrétaire comptable · Kinshasa', 'Naomie Bahati', '+243 974 175 393']
			];
			const chapterMarkup = chapters.map(chapter => `<section class="regulation-chapter"><div class="regulation-chapter-heading"><span class="regulation-chapter-icon" aria-hidden="true">${chapter.icon}</span><div><span class="regulation-chapter-number">SECTION ${chapter.number}</span><h3>${chapter.title}</h3></div></div><div class="regulation-articles">${chapter.articles.map(([title, body]) => `<article class="regulation-article"><h4>${title}</h4>${body}</article>`).join('')}</div></section>`).join('');
			const teamMarkup = team.map(([role, name, phone]) => `<article class="team-contact"><span>${role}</span><strong>${name}</strong><a href="tel:${phone.replace(/[^\d+]/g, '')}">${phone}</a></article>`).join('');
			const regulationActions = isOwner() ? '<button class="btn" type="button" data-action="edit-regulation">Modifier le règlement</button>' : '';
			if (regulationsContent !== null) {
				return `${heading('Règlements d’ordre intérieur de JJM SHOP', 'Document interne pour les équipes de Bukavu et Kinshasa.', regulationActions)}<section class="panel regulation-document-panel"><div class="panel-body"><pre class="regulation-document">${escapeHtml(regulationsContent)}</pre></div></section>`;
			}
			return `${heading('Règlements d’ordre intérieur de JJM SHOP', 'Document interne pour les équipes de Bukavu et Kinshasa.', regulationActions)}
				<section class="regulation-hero"><div class="regulation-hero-copy"><span class="regulation-kicker">RÈGLEMENTS D’ORDRE INTÉRIEUR DE JJM SHOP</span><h3>A NOTER:<br><em>Respectez les réglements ci-dessous</em></h3><p>Les règles de travail, de service client, de tenue de caisse et de rapports pour nos boutiques.</p><div class="regulation-hero-meta"><span>20 articles</span><span>7 sections</span><span>Bukavu · Kinshasa</span></div></div><div class="regulation-seal" aria-hidden="true"><span>JJM</span><small>SHOP</small><i>✦</i></div></section>
				<div class="regulation-chapters">${chapterMarkup}</div>
				<section class="regulation-team"><div class="regulation-chapter-heading"><span class="regulation-chapter-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="8" r="3"/><path d="M3 20v-1a6 6 0 0 1 12 0v1M16 5a3 3 0 0 1 0 6m2 3a5 5 0 0 1 3 5v1"/></svg></span><div><span class="regulation-chapter-number">ORGANISATION</span><h3>Structure de gestion</h3></div></div><div class="team-contact-grid">${teamMarkup}</div><div class="regulation-shop-contact"><strong>Contacts boutique</strong><span>Bukavu : <a href="tel:+243978981383">+243 978 981 383</a></span><span>Kinshasa : <a href="tel:+24385234570">+243 852 345 70</a></span><span>Adresse e-mail : <a href="mailto:jjmshop1008@gmail.com">jjmshop1008@gmail.com</a></span></div></section>
				<p class="regulation-footer">Fait à Bukavu le 24 décembre 2026 · Les règlements et la structure de gestion peuvent être modifiés par la direction.</p>`;
		}
		function editRegulations() {
			if (!isOwner()) { showToast('Seule Maman Nathalie peut modifier le règlement.'); return; }
			const currentContent = regulationsContent ?? [
				document.querySelector('.regulation-chapters')?.innerText || '',
				document.querySelector('.regulation-team')?.innerText || ''
			].filter(Boolean).join('\n\n');
			openModal('Modifier le règlement', 'Le texte enregistré sera visible en lecture seule par toute l’équipe.', `<form id="regulationEditorForm"><div class="field"><label for="regulationEditor">Contenu du règlement</label><textarea id="regulationEditor" name="content" rows="18" maxlength="40000" required>${escapeHtml(currentContent)}</textarea></div><div class="form-actions"><button type="button" class="btn secondary" data-close>Annuler</button><button type="submit" class="btn">Enregistrer le règlement</button></div></form>`);
			document.getElementById('regulationEditorForm').addEventListener('submit', async event => {
				event.preventDefault();
				if (!navigator.onLine) { showToast('Connectez-vous à Internet pour publier le règlement.'); return; }
				const content = new FormData(event.currentTarget).get('content');
				regulationSaveInProgress = true;
				try {
					await saveRegulations(activeProfile, String(content || ''));
					regulationsContent = String(content || '').trim();
					addNotification('Règlement modifié', 'Le règlement intérieur a été mis à jour.', 'Toutes les boutiques');
					await saveDatabase();
					closeModal();
					renderPage();
					showToast('Règlement mis à jour.');
				} catch (error) {
					console.error('Impossible d’enregistrer le règlement.', error);
					displayToast('Impossible d’enregistrer le règlement. Vérifiez votre connexion et vos droits.');
				} finally {
					regulationSaveInProgress = false;
				}
			});
		}
		function dateKey(date) { return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`; }
		function reportSelection() {
			return {
				month: document.getElementById('reportMonth')?.value,
				year: document.getElementById('reportYear')?.value,
				weekStart: document.getElementById('reportWeekDay')?.value
			};
		}
		function reportDateRange(period, selection = {}) {
			const now = new Date();
			let start; let end;
			if (period === 'day') { start = new Date(now.getFullYear(), now.getMonth(), now.getDate()); end = start; }
			else if (period === 'week') {
				const startDay = Number(selection.weekStart ?? 1);
				start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
				start.setDate(start.getDate() - ((start.getDay() - startDay + 7) % 7));
				end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 6);
			} else if (period === 'month') {
				const [year, month] = (selection.month || `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`).split('-').map(Number);
				start = new Date(year, month - 1, 1); end = new Date(year, month, 0);
			} else {
				const year = Number(selection.year) || now.getFullYear();
				start = new Date(year, 0, 1); end = new Date(year, 11, 31);
			}
			return { startKey: dateKey(start), endKey: dateKey(end) };
		}
		function reportRows(period, selection = {}) {
			const { startKey, endKey } = reportDateRange(period, selection);
			const movements = visibleItems(database.movements).filter(item => item.date >= startKey && item.date <= endKey);
			const expenses = visibleItems(database.expenses).filter(item => item.date >= startKey && item.date <= endKey).map(item => ({ ...item, type: 'expense', productName: item.description, quantity: 0, unitPrice: item.amount, total: item.amount, paidAmount: 0, debtAmount: 0, profit: 0, supplier: '' }));
			return [...movements, ...expenses].sort((a, b) => a.date.localeCompare(b.date) || a.createdAt - b.createdAt);
		}
		function renderReports() {
			const now = new Date();
			const currentMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
			const weekdayOptions = [[1, 'Lundi'], [2, 'Mardi'], [3, 'Mercredi'], [4, 'Jeudi'], [5, 'Vendredi'], [6, 'Samedi'], [0, 'Dimanche']];
			const weekStart = document.getElementById('reportWeekDay')?.value ?? '1';
			const month = document.getElementById('reportMonth')?.value || currentMonth;
			const year = document.getElementById('reportYear')?.value || String(now.getFullYear());
			const monthRows = reportRows('month', { month });
			const grossProfit = monthRows.filter(item => item.type === 'sale').reduce((sum, item) => sum + item.profit, 0);
			const expenseTotal = monthRows.filter(item => item.type === 'expense').reduce((sum, item) => sum + item.total, 0);
			const selectedYear = Number(year) || now.getFullYear();
			const yearRows = reportRows('year', { year: String(selectedYear) }).filter(item => item.date <= today());
			const annualReceipts = yearRows.reduce((sum, item) => {
				if (item.type === 'sale') return sum + Number(item.paidAmount || 0);
				if (item.type === 'debt-payment') return sum + Number(item.total || 0);
				return sum;
			}, 0);
			const annualExpenses = yearRows.filter(item => item.type === 'expense').reduce((sum, item) => sum + Number(item.total || 0), 0);
			const monthTitle = new Intl.DateTimeFormat('fr-FR', { month: 'long', year: 'numeric' }).format(new Date(`${month}-01T00:00:00`));
			return `${heading('Rapports & exportation', 'Exportez les ventes, achats et dépenses en PDF.', '')}<div class="report-grid">
				<div class="report-card"><h3>Journalier</h3><p>Le ${new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' }).format(now)}</p><button class="btn secondary small" data-action="export" data-period="day">↓ Imprimer / PDF</button></div>
				<div class="report-card"><h3>Hebdomadaire</h3><p>Choisissez le premier jour de la semaine.</p><div class="field"><label for="reportWeekDay">Début de semaine</label><select id="reportWeekDay">${weekdayOptions.map(([value, name]) => `<option value="${value}" ${String(value) === weekStart ? 'selected' : ''}>${name}</option>`).join('')}</select></div><button class="btn secondary small" data-action="export" data-period="week">↓ Imprimer / PDF</button></div>
				<div class="report-card"><h3>Mensuel</h3><p>${escapeHtml(monthTitle)}</p><div class="field"><label for="reportMonth">Mois à consulter</label><input id="reportMonth" type="month" value="${month}"></div><button class="btn secondary small" data-action="export" data-period="month">↓ Imprimer / PDF</button></div>
				<div class="report-card"><h3>Annuel</h3><p>Année ${escapeHtml(year)}</p><div class="field"><label for="reportYear">Année à consulter</label><input id="reportYear" type="number" min="2000" max="${now.getFullYear()}" step="1" value="${escapeHtml(year)}"></div><button class="btn secondary small" data-action="export" data-period="year">↓ Imprimer / PDF</button></div>
			</div><div class="metrics report-metrics">${reportMetric(`Ventes · ${escapeHtml(monthTitle)}`, money(monthRows.filter(item => item.type === 'sale').reduce((sum, item) => sum + item.total, 0)), 'Chiffre d’affaires', '↗', 'sales')}${reportMetric('Bénéfice net', money(grossProfit - expenseTotal), 'Marge brute moins dépenses', '◒', 'profit')}${reportMetric('Dépenses du mois', money(expenseTotal), 'Charges enregistrées', '−', 'expenses')}${reportMetric('Mouvements', monthRows.length, `Opérations en ${escapeHtml(monthTitle)}`, '▤', 'movements')}${reportMetric('Solde total depuis le 1er janvier', money(annualReceipts - annualExpenses), `Encaissements moins dépenses · ${selectedYear}`, '＝', 'balance')}</div><p class="subtle" style="font-size:11px">Les rapports sont filtrés selon le périmètre de votre compte.</p>`;
		}
		function reportMetric(title, value, note, icon, historyType) {
			return `<div class="metric report-metric"><div class="metric-top"><span>${title}</span><span class="metric-icon">${icon}</span></div><strong>${value}</strong><small>${note}</small><button class="btn secondary small" type="button" data-action="report-history" data-history="${historyType}">Voir l’historique</button></div>`;
		}
		function reportHistory(historyType) {
			const selection = reportSelection();
			const selectedYear = Number(selection.year) || new Date().getFullYear();
			const rows = (historyType === 'balance' ? reportRows('year', { year: String(selectedYear) }).filter(item => item.date <= today() && ['sale', 'debt-payment', 'expense'].includes(item.type)) : reportRows('month', selection)).filter(item => {
				if (historyType === 'balance') return true;
				if (historyType === 'sales') return item.type === 'sale';
				if (historyType === 'profit') return ['sale', 'expense'].includes(item.type);
				if (historyType === 'expenses') return item.type === 'expense';
				return true;
			});
			const titleByType = { sales: 'Historique des ventes', profit: 'Historique du bénéfice net', expenses: 'Historique des dépenses', movements: 'Historique des mouvements', balance: 'Historique du solde annuel' };
			const tableRows = rows.length ? rows.map(item => {
				const amount = historyType === 'balance' ? (item.type === 'sale' ? Number(item.paidAmount || 0) : item.type === 'debt-payment' ? Number(item.total || 0) : -Number(item.total || 0)) : historyType === 'profit' ? (item.type === 'expense' ? -Number(item.total || 0) : Number(item.profit || 0)) : Number(item.total || 0);
				return `<tr><td>${dateLabel(item.date)}</td><td>${escapeHtml(movementLabel(item.type))}</td><td>${escapeHtml(item.productName || item.description || item.customerName || '—')}</td><td>${escapeHtml(item.location || '—')}</td><td>${money(amount)}</td><td>${movementActions(item)}</td></tr>`;
			}).join('') : '<tr><td class="table-empty" colspan="6">Aucune opération enregistrée pour cette période.</td></tr>';
			const period = historyType === 'balance' ? `Année ${selectedYear} · depuis le 1er janvier` : `Période sélectionnée : ${escapeHtml(selection.month || '')}`;
			openModal(titleByType[historyType] || titleByType.movements, period, `<div class="table-wrap"><table><thead><tr><th>Date</th><th>Opération</th><th>Détail</th><th>Boutique</th><th>${['profit', 'balance'].includes(historyType) ? 'Impact net' : 'Montant'}</th><th>Actions</th></tr></thead><tbody>${tableRows}</tbody></table></div>`);
		}
		function renderAdmin() {
			const rows = teamMembers.length ? teamMembers.map(member => {
				const roleName = member.role === 'owner' ? 'Propriétaire' : member.role === 'manager' ? 'Responsable' : 'Employé';
				const branchName = member.branchId || 'Toutes les boutiques';
				const action = member.uid === activeProfile.uid ? 'Compte actuel' : `<div class="admin-account-actions"><button class="btn secondary small" type="button" data-action="reset-team-password" data-id="${escapeHtml(member.uid)}">Réinitialiser</button><button class="btn ${member.active ? 'danger' : 'secondary'} small" type="button" data-action="toggle-team-member" data-id="${escapeHtml(member.uid)}">${member.active ? 'Désactiver' : 'Activer'}</button></div>`;
				return `<tr><td>${escapeHtml(member.displayName || 'Sans nom')}</td><td>${roleName}</td><td>${escapeHtml(branchName)}</td><td><span class="status ${member.active ? '' : 'alert'}">${member.active ? 'Actif' : 'Désactivé'}</span></td><td>${action}</td></tr>`;
			}).join('') : emptyRow(5, 'Aucun autre compte à afficher.');
			return `${heading('Administration', 'Gérez les accès et les données de l’entreprise.', '')}
				<section class="panel">
					<div class="panel-head"><h3>Comptes et accès</h3></div>
					<div class="panel-body"><p class="subtle">Gérez les comptes et les accès de l’équipe.</p><div class="table-wrap"><table><thead><tr><th>Nom</th><th>Rôle</th><th>Boutique</th><th>État</th><th>Action</th></tr></thead><tbody>${rows}</tbody></table></div></div>
				</section>`;
		}

		async function toggleTeamMember(userId) {
			const member = teamMembers.find(item => item.uid === userId);
			if (!member || member.uid === activeProfile.uid) return;
			const nextActive = !member.active;
			if (!window.confirm(`${nextActive ? 'Activer' : 'Désactiver'} l’accès de ${member.displayName || 'ce membre'} ?`)) return;
			try {
				await setTeamMemberActive(activeProfile, member.uid, nextActive);
				member.active = nextActive;
				addNotification(`Compte ${nextActive ? 'activé' : 'désactivé'}`, `${member.displayName || 'Un membre de l’équipe'} · ${member.branchId || 'Toutes les boutiques'}`, member.branchId || 'Toutes les boutiques');
				await saveDatabase();
				renderPage();
				showToast(`Accès ${nextActive ? 'activé' : 'désactivé'} pour ${member.displayName || 'le membre'}.`);
			} catch (error) {
				console.error('Impossible de modifier l’accès du membre.', error);
				showToast('Impossible de modifier ce compte. Vérifiez vos droits et réessayez.');
			}
		}

		async function resetTeamMemberPassword(userId) {
			if (!isOwner()) { showToast('Action réservée à l’administration.'); return; }
			const member = teamMembers.find(item => item.uid === userId);
			if (!member || member.uid === activeProfile.uid) return;
			if (!window.confirm(`Envoyer un lien de réinitialisation à ${member.displayName || 'ce membre'} ?`)) return;
			try {
				await sendTeamMemberPasswordReset(activeProfile, member);
				addNotification('Lien de réinitialisation envoyé', `${member.displayName || 'Un membre de l’équipe'} · ${member.branchId || 'Toutes les boutiques'}`, member.branchId || 'Toutes les boutiques');
				await saveDatabase();
				showToast(`Lien de réinitialisation envoyé à ${member.displayName || 'ce membre'}.`);
			} catch (error) {
				console.error('Impossible d’envoyer le lien de réinitialisation.', error);
				showToast('Le lien n’a pas pu être envoyé. Vérifiez le compte et réessayez.');
			}
		}

		function departmentOptions(selected = '') {
			return `<option value="">Sélectionner un département...</option>${database.departments.map(department => `<option value="${escapeHtml(department)}"${department === selected ? ' selected' : ''}>${escapeHtml(department)}</option>`).join('')}`;
		}
		function categoryOptions(selected = '') {
			const names = [...new Set([...database.categories, selected].filter(Boolean))];
			return `<option value="">Sans catégorie</option>${names.map(category => `<option value="${escapeHtml(category)}"${category === selected ? ' selected' : ''}>${escapeHtml(category)}</option>`).join('')}`;
		}
		function categoryForm(index = null) {
			if (!isOwner()) { showToast('Seule Maman Nathalie peut gérer les catégories.'); return; }
			const category = index !== null ? database.categories[index] : null;
			openModal(category ? 'Modifier la catégorie' : 'Ajouter une catégorie', 'Cette catégorie sera disponible dans les fiches articles.', `<form id="categoryForm"><div class="field"><label>Nom de la catégorie *</label><input name="category" required value="${escapeHtml(category || '')}" placeholder="Ex. Chemises"></div><div class="form-actions"><button type="button" class="btn secondary" data-close>Annuler</button><button type="submit" class="btn">${category ? 'Enregistrer les modifications' : 'Ajouter la catégorie'}</button></div></form>`);
			document.getElementById('categoryForm').addEventListener('submit', async event => {
				event.preventDefault();
				const name = String(new FormData(event.currentTarget).get('category') || '').trim();
				if (!name) { showToast('Saisissez le nom de la catégorie.'); return; }
				const duplicate = database.categories.some((item, itemIndex) => item.toLowerCase() === name.toLowerCase() && itemIndex !== index);
				if (duplicate) { showToast('Cette catégorie existe déjà.'); return; }
				if (index !== null) {
					const previousName = database.categories[index];
					database.categories[index] = name;
					database.products.forEach(product => { if (product.category === previousName) product.category = name; });
					addNotification('Catégorie modifiée', `${previousName} → ${name}`, 'Toutes les boutiques');
				} else {
					database.categories.push(name);
					addNotification('Catégorie ajoutée', name, 'Toutes les boutiques');
				}
				await persistTableChange(index !== null ? 'Catégorie modifiée.' : 'Catégorie ajoutée.', { closeDialog: true });
			});
		}
		async function deleteCategory(index) {
			if (!isOwner()) { showToast('Seule Maman Nathalie peut gérer les catégories.'); return; }
			const category = database.categories[index];
			if (!category) return;
			if (!window.confirm(`Supprimer la catégorie « ${category} » ? Elle sera retirée des articles concernés.`)) return;
			database.categories.splice(index, 1);
			database.products.forEach(product => { if (product.category === category) delete product.category; });
			addNotification('Catégorie supprimée', category, 'Toutes les boutiques');
			await persistTableChange('Catégorie supprimée.');
		}
		function renderCategories() {
			const rows = database.categories.length ? database.categories.map((category, index) => `<tr><td><span class="row-title">${escapeHtml(category)}</span></td><td>${database.products.filter(product => product.category === category).length}</td><td>${isOwner() ? `<div class="table-actions"><button class="icon-action icon-action-edit" type="button" data-action="edit-category" data-index="${index}" title="Modifier"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L8 18l-4 1 1-4Z"/></svg></button><button class="icon-action icon-action-delete" type="button" data-action="delete-category" data-index="${index}" title="Supprimer"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="m19 6-1 14H6L5 6"/></svg></button></div>` : 'Lecture seule'}</td></tr>`).join('') : emptyRow(3, 'Aucune catégorie.');
			return `${heading('Catégories', 'Organisez les articles par catégorie.', isOwner() ? '<button class="btn" data-action="add-category">＋ Ajouter une catégorie</button>' : '')}<section class="panel"><div class="panel-head"><h3>${database.categories.length} catégorie(s)</h3></div><div class="table-wrap"><table><thead><tr><th>Catégorie</th><th>Articles associés</th><th>Actions</th></tr></thead><tbody>${rows}</tbody></table></div></section>`;
		}
		function departmentForm(index = null) {
			if (!isOwner()) { showToast('Seule Maman Nathalie peut gérer les départements.'); return; }
			const department = index !== null ? database.departments[index] : null;
			openModal(department ? 'Modifier le département' : 'Ajouter un département', 'Ce département sera disponible dans les fiches clients.', `<form id="departmentForm"><div class="field"><label>Nom du département *</label><input name="department" required value="${escapeHtml(department || '')}" placeholder="Ex. Choristes"></div><div class="form-actions"><button type="button" class="btn secondary" data-close>Annuler</button><button type="submit" class="btn">${department ? 'Enregistrer les modifications' : 'Ajouter le département'}</button></div></form>`);
			document.getElementById('departmentForm').addEventListener('submit', async event => {
				event.preventDefault();
				const name = String(new FormData(event.currentTarget).get('department') || '').trim();
				if (!name) { showToast('Saisissez le nom du département.'); return; }
				const duplicate = database.departments.some((item, itemIndex) => item.toLowerCase() === name.toLowerCase() && itemIndex !== index);
				if (duplicate) { showToast('Ce département existe déjà.'); return; }
				if (index !== null) {
					const previousName = database.departments[index];
					database.departments[index] = name;
					database.customers.forEach(customer => { if (customer.department === previousName) customer.department = name; });
					addNotification('Département modifié', `${previousName} → ${name}`, 'Toutes les boutiques');
				} else {
					database.departments.push(name);
					addNotification('Département ajouté', name, 'Toutes les boutiques');
				}
				await persistTableChange(index !== null ? 'Département modifié.' : 'Département ajouté.', { closeDialog: true });
			});
		}
		async function deleteDepartment(index) {
			if (!isOwner()) { showToast('Seule Maman Nathalie peut gérer les départements.'); return; }
			const department = database.departments[index];
			if (!department) return;
			if (!window.confirm(`Supprimer le département « ${department} » ? Il sera retiré des fiches clients concernées.`)) return;
			database.departments.splice(index, 1);
			database.customers.forEach(customer => { if (customer.department === department) delete customer.department; });
			addNotification('Département supprimé', department, 'Toutes les boutiques');
			await persistTableChange('Département supprimé.');
		}
		function locationOptions(selected = '', allBranches = false) {
			const scope = allBranches ? null : branchScope();
			const locations = scope ? [scope] : ['KINSHASA', 'BUKAVU'];
			return locations.map(location => `<option value="${location}" ${selected === location ? 'selected' : ''}>${location}</option>`).join('');
		}
		function openModal(title, subtitle, content) {
			document.getElementById('modal').classList.remove('photo-modal');
			document.getElementById('modalTitle').textContent = title;
			document.getElementById('modalSubtitle').textContent = subtitle;
			document.getElementById('modalBody').innerHTML = content;
			if (!document.getElementById('modal').open) document.getElementById('modal').showModal();
		}
		function closeModal() { stopScanner(); document.getElementById('modal').close(); }
		function readProductPhoto(file) {
			return new Promise((resolve, reject) => {
				if (!file.type.startsWith('image/')) { reject(new Error('Sélectionnez un fichier image valide.')); return; }
				if (file.size > 10 * 1024 * 1024) { reject(new Error('La photo doit faire moins de 10 Mo.')); return; }
				const reader = new FileReader();
				reader.onerror = () => reject(new Error('Impossible de lire cette photo.'));
				reader.onload = () => {
					const image = new Image();
					image.onerror = () => reject(new Error('Impossible d’ouvrir cette image.'));
					image.onload = () => {
						try { resolve(compressImage(image)); }
						catch (error) { reject(error); }
					};
					image.src = reader.result;
				};
				reader.readAsDataURL(file);
			});
		}
		function compressImage(image) {
			const maxDataUrlLength = 180000;
			let scale = Math.min(1, 800 / Math.max(image.naturalWidth, image.naturalHeight));
			for (let resize = 0; resize < 5; resize++) {
				const canvas = document.createElement('canvas');
				canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
				canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
				const context = canvas.getContext('2d');
				if (!context) throw new Error('La photo ne peut pas être traitée sur cet appareil.');
				context.drawImage(image, 0, 0, canvas.width, canvas.height);
				for (const quality of [0.78, 0.68, 0.58, 0.48]) {
					const dataUrl = canvas.toDataURL('image/jpeg', quality);
					if (dataUrl.length <= maxDataUrlLength) return dataUrl;
				}
				scale *= 0.7;
			}
			throw new Error('Cette photo ne peut pas être suffisamment compressée. Choisissez une image plus petite.');
		}
		function productForm(product = null) {
			if (product && !isOwner()) { showToast('Seule Maman Nathalie peut modifier un article.'); return; }
			openModal(product ? 'Modifier l’article' : 'Nouvel article', 'Renseignez le catalogue et ajoutez une photo si vous le souhaitez. Un premier stock peut être enregistré avec un achat.', `<form id="productForm"><div class="form-grid"><div class="field full"><label>Nom de l’article *</label><input name="name" required value="${escapeHtml(product?.name || '')}" placeholder="Ex. Chemise manches longues"></div><div class="field full"><label for="productPhoto">Photo de l’article (facultative)</label><input id="productPhoto" name="photoFile" type="file" accept="image/*"><img id="productPhotoPreview" class="product-photo-preview${product?.photo ? '' : ' hidden'}" src="${product?.photo && product.photo.startsWith('data:image/') ? escapeHtml(product.photo) : ''}" alt="Aperçu de la photo de l’article"></div><div class="field"><label>Catégorie</label><select name="category">${categoryOptions(product?.category || '')}</select></div><div class="field"><label>Code / code-barres</label><input name="barcode" value="${escapeHtml(product?.barcode || '')}" placeholder="Scanner ou saisir le code"></div><div class="field"><label>Taille</label><input name="size" value="${escapeHtml(product?.size || '')}" placeholder="S, M, L…"></div><div class="field"><label>Couleur</label><input name="color" value="${escapeHtml(product?.color || '')}" placeholder="Noir, bleu…"></div><div class="field"><label>Prix d’achat unitaire ($) *</label><input name="cost" type="number" min="0" step="1" required value="${product?.cost ?? ''}"></div><div class="field"><label>Prix de vente unitaire ($) *</label><input name="price" type="number" min="0" step="1" required value="${product?.price ?? ''}"></div><div class="field"><label>Stock ${product ? 'actuel' : 'initial'} *</label><input name="stock" type="number" min="0" step="1" required value="${product?.stock ?? 0}" ${!isOwner() && !product ? 'readonly aria-describedby="initialStockHelp"' : ''}>${!isOwner() && !product ? '<small id="initialStockHelp" class="subtle">Enregistrez ensuite un achat pour augmenter le stock.</small>' : ''}</div><div class="field"><label>Boutique</label><select name="location">${locationOptions(product?.location || branchScope() || 'KINSHASA')}</select></div></div><div class="form-actions"><button type="button" class="btn secondary" data-close>Annuler</button><button class="btn" type="submit">${product ? 'Enregistrer' : 'Ajouter au catalogue'}</button></div></form>`);
			const form = document.getElementById('productForm');
			const photoInput = document.getElementById('productPhoto');
			const photoPreview = document.getElementById('productPhotoPreview');
			const submitButton = form.querySelector('button[type="submit"]');
			let photoData = product?.photo && product.photo.startsWith('data:image/') ? product.photo : '';
			const initialPhotoData = photoData;
			let photoReady = true;
			photoInput.addEventListener('change', async () => {
				const file = photoInput.files[0];
				if (!file) return;
				photoReady = false;
				submitButton.disabled = true;
				try {
					photoData = await readProductPhoto(file);
					photoPreview.src = photoData;
					photoPreview.classList.remove('hidden');
				} catch (error) {
					photoInput.value = '';
					photoData = initialPhotoData;
					if (photoData) photoPreview.src = photoData;
					else { photoPreview.removeAttribute('src'); photoPreview.classList.add('hidden'); }
					showToast(error.message);
				} finally {
					photoReady = true;
					submitButton.disabled = false;
				}
			});
			form.addEventListener('submit', async event => {
				event.preventDefault();
				if (!photoReady) { showToast('Attendez la fin du traitement de la photo.'); return; }
				const data = Object.fromEntries([...new FormData(form)].filter(([name]) => name !== 'photoFile'));
				if (product && !isOwner()) { showToast('Seule Maman Nathalie peut modifier un article.'); closeModal(); return; }
				if (!Number.isInteger(Number(data.stock)) || Number(data.stock) < 0) { showToast('Le stock doit être un nombre entier positif ou nul.'); return; }
				const duplicate = database.products.find(item => item.barcode && data.barcode && item.barcode === data.barcode && item.id !== product?.id);
				if (duplicate) { showToast('Ce code-barres est déjà attribué à un article.'); return; }
				const productData = { ...data, photo: photoData, cost: Number(data.cost), price: Number(data.price), stock: Number(data.stock), ...(product ? {} : { createdBy: activeAuthUser.uid }) };
				let savedProduct;
				let previousProduct;
				if (product) {
					previousProduct = { ...product };
					Object.assign(product, productData);
					savedProduct = product;
				} else {
					savedProduct = { id: id('P'), ...productData };
					database.products.push(savedProduct);
					addNotification('Article ajouté', `${savedProduct.name} · ${savedProduct.location}`, savedProduct.location);
				}
				if (product) {
					const changes = [];
					['name', 'category', 'barcode', 'size', 'color', 'cost', 'price', 'stock', 'location'].forEach(field => {
						if (String(previousProduct[field] ?? '') !== String(productData[field] ?? '')) changes.push(`${field === 'name' ? 'nom' : field === 'category' ? 'catégorie' : field === 'barcode' ? 'code' : field === 'size' ? 'taille' : field === 'color' ? 'couleur' : field === 'cost' ? 'prix d’achat' : field === 'price' ? 'prix de vente' : field === 'stock' ? 'stock' : 'boutique'}: ${previousProduct[field] ?? '—'} → ${productData[field] ?? '—'}`);
					});
					if (changes.length) addNotification('Article modifié', `${previousProduct.name} : ${changes.join('; ')}`, productData.location);
				}
				await persistTableChange(product ? 'Article mis à jour.' : 'Article ajouté au catalogue.', { closeDialog: true });
			});
		}
		function productInfo(productId) {
			const product = database.products.find(item => item.id === productId);
			if (!product) { showToast('Cet article est introuvable.'); return; }
			openModal(product.name, 'Informations de l’article et état actuel du stock.', `<div class="history-list"><div class="history-item"><strong>Catégorie</strong><br><span>${escapeHtml(product.category || 'Sans catégorie')}</span></div><div class="history-item"><strong>Code / code-barres</strong><br><span>${escapeHtml(product.sku || product.barcode || '—')}</span></div><div class="history-item"><strong>Taille / couleur</strong><br><span>${escapeHtml(product.size || '—')} / ${escapeHtml(product.color || '—')}</span></div><div class="history-item"><strong>Stock</strong><br><span>${Number(product.stock) || 0} pièce(s) · ${escapeHtml(product.location)}</span></div><div class="history-item"><strong>Prix unitaire</strong><br><span>Achat : ${money(product.cost)} · Vente : ${money(product.price)}</span></div></div>`);
		}
		async function deleteProduct(productId) {
			if (!isOwner()) { showToast('La gestion des articles est réservée à Maman Nathalie.'); return; }
			const index = database.products.findIndex(item => item.id === productId);
			if (index < 0) { showToast('Cet article est introuvable.'); return; }
			const product = database.products[index];
			if (Number(product.stock) !== 0) { showToast('Impossible de supprimer un article avec du stock. Ajustez d’abord son stock à zéro.'); return; }
			if (database.movements.some(item => item.productId === productId)) {
				showToast('Suppression impossible : cet article figure dans l’historique des ventes ou des achats.');
				return;
			}
			if (!window.confirm(`Supprimer « ${product.name} » du catalogue ?`)) return;
			database.products.splice(index, 1);
			addNotification('Article supprimé', product.name, product.location);
			await persistTableChange('Article supprimé.');
		}
		function customerForm(customer = null) {
			if (customer && !isOwner()) { showToast('Seule Maman Nathalie peut modifier un client.'); return; }
			const value = field => escapeHtml(customer?.[field] || '');
			const title = customer ? 'Modifier le client' : 'Nouveau client';
			const locationField = customer
				? `<div class="field"><label>Boutique de référence</label><input value="${escapeHtml(customer.location)}" disabled><input name="location" type="hidden" value="${escapeHtml(customer.location)}"></div>`
				: `<div class="field"><label>Boutique de référence</label><select name="location">${locationOptions(branchScope() || 'KINSHASA')}</select></div>`;
			openModal(title, 'Coordonnées, matricule et boutique de référence.', `<form id="customerForm"><div class="form-grid"><div class="field"><label>Nom *</label><input name="lastName" required value="${value('lastName')}"></div><div class="field"><label>Prénom *</label><input name="firstName" required value="${value('firstName')}"></div><div class="field"><label>Matricule *</label><input name="matricule" required placeholder="Ex. JJM-001" value="${value('matricule')}"></div><div class="field"><label>Téléphone *</label><input name="phone" required type="tel" placeholder="Ex. +243…" value="${value('phone')}"></div><div class="field"><label>Fonction</label><input name="function" placeholder="Profession / activité" value="${value('function')}"></div><div class="field full"><label>Adresse</label><input name="address" placeholder="Commune, avenue, numéro" value="${value('address')}"></div>${locationField}</div><div class="form-actions"><button type="button" class="btn secondary" data-close>Annuler</button><button class="btn" type="submit">${customer ? 'Enregistrer les modifications' : 'Enregistrer le client'}</button></div></form>`);
			document.getElementById('customerForm').addEventListener('submit', async event => {
				event.preventDefault();
				const form = event.currentTarget;
				const data = Object.fromEntries(new FormData(form));
				data.matricule = String(data.matricule || '').trim();
				data.firstName = String(data.firstName || '').trim();
				data.lastName = String(data.lastName || '').trim();
				data.phone = String(data.phone || '').trim();
				const duplicateMatricule = database.customers.find(item => String(item.matricule || '').toLocaleLowerCase('fr') === data.matricule.toLocaleLowerCase('fr') && item.id !== customer?.id);
				if (duplicateMatricule) { showToast(`La matricule ${data.matricule} appartient déjà à ${customerFullName(duplicateMatricule)}.`); return; }
				if (customer) {
					Object.assign(customer, data);
					addNotification('Client modifié', `${customerFullName(customer)} · ${customer.matricule}`, customer.location);
				} else {
					database.customers.push({ id: id('C'), ...data, createdBy: activeAuthUser.uid });
					addNotification('Client ajouté', `${customerFullName(data)} · ${data.location}`, data.location);
				}
				await persistTableChange(customer ? 'Client modifié.' : 'Client enregistré.', { closeDialog: true });
			});
		}
		async function deleteCustomer(customerId) {
			if (!isOwner()) { showToast('La suppression des clients est réservée à Maman Nathalie.'); return; }
			const index = database.customers.findIndex(item => item.id === customerId);
			if (index < 0) { showToast('Ce client est introuvable.'); return; }
			const customer = database.customers[index];
			if (database.movements.some(item => item.customerId === customerId)) {
				showToast('Suppression impossible : ce client possède un historique de ventes ou de dettes.');
				return;
			}
			if (!window.confirm(`Supprimer la fiche de ${customerFullName(customer)} ?`)) return;
			database.customers.splice(index, 1);
			addNotification('Client supprimé', `${customerFullName(customer)} · ${customer.matricule}`, customer.location);
			await persistTableChange('Client supprimé.');
		}
		function addCustomerDebt() {
			const customers = visibleItems(database.customers);
			openModal('Ajouter une dette', 'Enregistrez un montant dû par un client.', `<form id="debtForm"><div class="form-grid"><div class="field full"><label for="debtCustomer">Client *</label><select id="debtCustomer" name="customerId" required>${customers.length ? `<option value="">Choisir un client</option>${customers.map(customer => `<option value="${escapeHtml(customer.id)}">${escapeHtml(customerFullName(customer))} · ${escapeHtml(customer.matricule || 'Sans matricule')} · ${escapeHtml(customer.phone)}</option>`).join('')}` : ''}<option value="__new__">＋ Ajouter un nouveau client</option></select></div><div id="newDebtCustomerFields" class="form-grid field full ${customers.length ? 'hidden' : ''}"><div class="field"><label for="debtLastName">Nom *</label><input id="debtLastName" name="lastName" ${customers.length ? '' : 'required'}></div><div class="field"><label for="debtFirstName">Prénom *</label><input id="debtFirstName" name="firstName" ${customers.length ? '' : 'required'}></div><div class="field"><label for="debtMatricule">Matricule *</label><input id="debtMatricule" name="matricule" placeholder="Ex. JJM-001" ${customers.length ? '' : 'required'}></div><div class="field"><label for="debtPhone">Téléphone *</label><input id="debtPhone" name="phone" type="tel" placeholder="Ex. +243…" ${customers.length ? '' : 'required'}></div><div class="field"><label for="debtFunction">Fonction</label><input id="debtFunction" name="function" placeholder="Profession / activité"></div><div class="field full"><label for="debtAddress">Adresse</label><input id="debtAddress" name="address" placeholder="Commune, avenue, numéro"></div><div class="field full"><label for="debtLocation">Boutique de référence</label><select id="debtLocation" name="location">${locationOptions(branchScope() || 'KINSHASA')}</select></div></div><div class="field full"><label for="debtDescription">Motif de la dette *</label><input id="debtDescription" name="description" required placeholder="Ex. Dette antérieure"></div><div class="field"><label for="debtAmount">Montant dû ($) *</label><input id="debtAmount" name="amount" type="number" min="1" step="1" required></div><div class="field"><label for="debtDate">Date de la dette *</label><input id="debtDate" name="date" type="date" value="${today()}" required></div><div class="field full"><label for="debtDueDate">Date prévue de régularisation</label><input id="debtDueDate" name="dueDate" type="date"></div></div><div class="form-actions"><button type="button" class="btn secondary" data-close>Annuler</button><button type="submit" class="btn">Ajouter la dette</button></div></form>`);
			const form = document.getElementById('debtForm');
			const customerSelect = document.getElementById('debtCustomer');
			const newCustomerFields = document.getElementById('newDebtCustomerFields');
			const newCustomerInputs = [...newCustomerFields.querySelectorAll('input[name="lastName"], input[name="firstName"], input[name="matricule"], input[name="phone"]')];
			const updateCustomerFields = () => {
				const addingCustomer = customerSelect.value === '__new__';
				newCustomerFields.classList.toggle('hidden', !addingCustomer);
				newCustomerInputs.forEach(input => { input.required = addingCustomer; });
			};
			customerSelect.value = customers.length ? '' : '__new__';
			updateCustomerFields();
			customerSelect.addEventListener('change', updateCustomerFields);
			form.addEventListener('submit', async event => {
				event.preventDefault();
				const data = Object.fromEntries(new FormData(form));
				const amount = Number(data.amount);
				if (!Number.isFinite(amount) || amount <= 0) { showToast('Saisissez un montant valide.'); return; }
				let customer = customers.find(item => item.id === data.customerId);
				if (data.customerId === '__new__') {
					const firstName = data.firstName.trim();
					const lastName = data.lastName.trim();
					const phone = data.phone.trim();
					const matricule = String(data.matricule || '').trim();
					if (!firstName || !lastName || !matricule || !normalizePhone(phone)) { showToast('Renseignez le nom, le prénom, la matricule et un numéro de téléphone valide.'); return; }
					const duplicateMatricule = database.customers.find(item => String(item.matricule || '').toLocaleLowerCase('fr') === matricule.toLocaleLowerCase('fr'));
					if (duplicateMatricule) { showToast(`La matricule ${matricule} appartient déjà à ${customerFullName(duplicateMatricule)}.`); return; }
					customer = { id: id('C'), firstName, lastName, matricule, phone, function: data.function.trim(), department: data.department || '', address: data.address.trim(), location: data.location, createdBy: activeAuthUser.uid };
					database.customers.push(customer);
				}
				if (!customer) { showToast('Sélectionnez un client ou ajoutez-en un nouveau.'); return; }
				database.movements.push({ id: id('M'), type: 'debt-addition', date: data.date, createdAt: Date.now(), createdBy: activeAuthUser.uid, customerId: customer.id, customerName: customerFullName(customer), description: data.description.trim(), total: amount, paidAmount: 0, debtAmount: amount, dueDate: data.dueDate, quantity: 0, location: customer.location });
				addNotification('Dette ajoutée', `${customerFullName(customer)} · ${money(amount)}`, customer.location);
				await persistTableChange('Dette ajoutée au compte du client.', { closeDialog: true });
			});
		}
		function expenseForm(expense = null) {
			if (expense && !isOwner()) { showToast('Seule Maman Nathalie peut modifier une dépense.'); return; }
			const categories = ['Loyer', 'Transport', 'Salaire', 'impôt ou Taxe', 'Électricité / eau', 'Communication', 'Autre'];
			const categoryOptions = `<option value="">Choisir une catégorie</option>${categories.map(category => `<option value="${escapeHtml(category)}"${expense?.category === category ? ' selected' : ''}>${escapeHtml(category)}</option>`).join('')}`;
			openModal(expense ? 'Modifier la dépense' : 'Nouvelle dépense', expense ? 'Corrigez les informations de cette dépense, y compris sa boutique.' : 'Enregistrez une charge pour la déduire du bénéfice net.', `<form id="expenseForm"><div class="form-grid"><div class="field full"><label>Description *</label><input name="description" required placeholder="Ex. Transport des marchandises" value="${escapeHtml(expense?.description || '')}"></div><div class="field"><label>Catégorie *</label><select name="category" required>${categoryOptions}</select></div><div class="field"><label>Montant ($) *</label><input name="amount" type="number" min="1" step="1" required value="${expense ? Number(expense.amount) : ''}"></div><div class="field"><label>Date de dépense</label><input name="date" type="date" value="${escapeHtml(expense?.date || today())}" required></div><div class="field"><label>Boutique</label><select name="location">${locationOptions(expense?.location || branchScope() || 'KINSHASA', Boolean(expense && isOwner()))}</select></div></div><div class="form-actions"><button type="button" class="btn secondary" data-close>Annuler</button><button type="submit" class="btn">${expense ? 'Enregistrer les modifications' : 'Enregistrer la dépense'}</button></div></form>`);
			document.getElementById('expenseForm').addEventListener('submit', async event => {
				event.preventDefault();
				const data = Object.fromEntries(new FormData(event.currentTarget));
				const amount = Number(data.amount);
				if (!Number.isFinite(amount) || amount <= 0) { showToast('Saisissez un montant valide.'); return; }
				if (expense) {
					const previousExpense = { ...expense };
					Object.assign(expense, { description: data.description.trim(), category: data.category, amount, date: data.date, location: data.location });
					const changes = [];
					['description', 'category', 'amount', 'date', 'location'].forEach(field => {
						if (String(previousExpense[field] ?? '') !== String(expense[field] ?? '')) changes.push(`${field === 'description' ? 'description' : field === 'category' ? 'catégorie' : field === 'amount' ? 'montant' : field === 'date' ? 'date' : 'boutique'}: ${previousExpense[field] ?? '—'} → ${expense[field] ?? '—'}`);
					});
					addNotification('Dépense modifiée', `${previousExpense.description} : ${changes.join('; ')}`, expense.location);
				} else {
					const newExpense = { ...data, id: id('D'), description: data.description.trim(), amount, createdAt: Date.now(), createdBy: activeAuthUser.uid };
					database.expenses.push(newExpense);
					addNotification('Dépense enregistrée', `${newExpense.description} · ${money(amount)} · ${newExpense.location}`, newExpense.location);
				}
				await persistTableChange(expense ? 'Dépense modifiée.' : 'Dépense enregistrée.', { closeDialog: true });
			});
		}
		function expenseInfo(expenseId) {
			const expense = database.expenses.find(item => item.id === expenseId);
			if (!expense) { showToast('Cette dépense est introuvable.'); return; }
			openModal('Détail de la dépense', expense.description, `<div class="history-list"><div class="history-item"><strong>Date</strong><br><span>${dateLabel(expense.date)}</span></div><div class="history-item"><strong>Catégorie</strong><br><span>${escapeHtml(expense.category || '—')}</span></div><div class="history-item"><strong>Montant</strong><br><span>${money(expense.amount)}</span></div><div class="history-item"><strong>Boutique</strong><br><span>${escapeHtml(expense.location || '—')}</span></div></div>`);
		}
		async function deleteExpense(expenseId) {
			if (!isOwner()) { showToast('La gestion des dépenses est réservée à Maman Nathalie.'); return; }
			const index = database.expenses.findIndex(item => item.id === expenseId);
			if (index < 0) { showToast('Cette dépense est introuvable.'); return; }
			const expense = database.expenses[index];
			if (!window.confirm(`Supprimer la dépense « ${expense.description} » de ${money(expense.amount)} ?`)) return;
			database.expenses.splice(index, 1);
			addNotification('Dépense supprimée', `${expense.description} · ${money(expense.amount)}`, expense.location);
			await persistTableChange('Dépense supprimée.', { closeDialog: document.getElementById('modal').open });
		}
		function productOptions(query = '', location = '') {
			const found = visibleItems(database.products).filter(item => (!location || item.location === location) && `${item.name} ${item.barcode} ${item.category}`.toLowerCase().includes(query.toLowerCase()));
			return found.map(item => `<option value="${item.id}">${escapeHtml(item.name)} · ${escapeHtml(item.barcode || 'sans code')} · stock ${item.stock} · ${item.location}</option>`).join('');
		}
		function invoiceSales(sale) {
			if (!sale.invoiceNumber) return [sale];
			return database.movements.filter(item => item.type === 'sale' && item.invoiceNumber === sale.invoiceNumber && item.customerId === sale.customerId && item.date === sale.date).sort((a, b) => Number(a.invoiceLine || 0) - Number(b.invoiceLine || 0) || a.createdAt - b.createdAt);
		}
		function saleHistory(saleId) {
			const sale = database.movements.find(item => item.id === saleId && item.type === 'sale');
			if (!sale) { showToast('Cette vente est introuvable.'); return; }
			const customer = database.customers.find(item => item.id === sale.customerId);
			const items = invoiceSales(sale);
			const total = items.reduce((sum, item) => sum + Number(item.total || 0), 0);
			const paid = items.reduce((sum, item) => sum + Number(item.paidAmount || 0), 0);
			const debt = items.reduce((sum, item) => sum + Number(item.debtAmount || 0), 0);
			const paymentMethod = sale.paymentMethod || 'Espèces / Cash';
			const itemHistory = items.map(item => `${escapeHtml(item.productName)} · ${item.quantity} pièce(s)`).join('<br>');
			openModal(`Historique de vente ${sale.invoiceNumber || '—'}`, 'Détails de la facture enregistrée.', `<div class="history-list"><div class="history-item"><strong>Numéro de facture</strong><br><span>${escapeHtml(sale.invoiceNumber || '—')}</span></div><div class="history-item"><strong>Date</strong><br><span>${dateLabel(sale.date)}</span></div><div class="history-item"><strong>Articles</strong><br><span>${itemHistory}</span></div><div class="history-item"><strong>Client</strong><br><span>${escapeHtml(sale.customerName || 'Vente comptant')}${customer ? `<br>${escapeHtml(customer.address || 'Adresse non renseignée')}<br>${escapeHtml(customer.phone)}` : ''}</span></div><div class="history-item"><strong>Paiement</strong><br><span>Mode : ${escapeHtml(paymentMethod)}<br>Total : ${money(total)} · Payé : ${money(paid)} · Reste dû sur la facture : ${money(debt)}<br>Dettes actuelles du client : ${money(Math.max(0, customerDebt(sale.customerId)))}</span></div><div class="history-item"><strong>Boutique</strong><br><span>${escapeHtml(sale.location || '—')}${sale.dueDate ? `<br>Échéance : ${dateLabel(sale.dueDate)}` : ''}</span></div></div><div class="form-actions"><button class="btn secondary" type="button" data-action="print-sale" data-id="${escapeHtml(sale.id)}">Imprimer la facture</button></div>`);
		}
		function pdfSafeText(value) {
			return String(value ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\x20-\x7e]/g, ' ');
		}
		function pdfTextLines(value, maxLength, maxLines = 3) {
			const words = pdfSafeText(value).split(/\s+/).filter(Boolean);
			const lines = [];
			let line = '';
			for (const word of words) {
				const next = line ? `${line} ${word}` : word;
				if (next.length > maxLength && line) { lines.push(line); line = word; }
				else line = next;
			}
			if (line) lines.push(line);
			if (lines.length > maxLines) {
				lines.length = maxLines;
				lines[maxLines - 1] = `${lines[maxLines - 1].slice(0, maxLength - 3)}...`;
			}
			return lines.length ? lines : ['—'];
		}
		function generateInvoicePdf(sales, customer) {
			const sale = sales[0];
			const printedAt = Date.now();
			const total = sales.reduce((sum, item) => sum + Number(item.total || 0), 0);
			const paid = sales.reduce((sum, item) => sum + Number(item.paidAmount || 0), 0);
			const debt = sales.reduce((sum, item) => sum + Number(item.debtAmount || 0), 0);
			const previousDebt = Math.max(0, Number(sale.previousDebt) || 0);
			const totalDue = previousDebt + debt;
			const invoiceNumber = sale.invoiceNumber || '—';
			const commands = [];
			const pages = [];
			const text = (value, x, y, size = 10, bold = false, color = '0 0 0') => {
				const safe = pdfSafeText(value).replace(/([\\()])/g, '\\$1');
				commands.push(`BT /${bold ? 'F2' : 'F1'} ${size} Tf ${color} rg 1 0 0 1 ${x} ${y} Tm (${safe}) Tj ET`);
			};
			const line = (x1, y1, x2, y2, color = '0.82 0.86 0.83') => commands.push(`q ${color} RG 0.7 w ${x1} ${y1} m ${x2} ${y2} l S Q`);
			const tableHeader = y => {
				commands.push(`q 0.92 0.95 0.92 rg 50 ${y - 7} 495 22 re f Q`);
				text('Qte', 58, y, 9, true);
				text('Article', 105, y, 9, true);
				text('PU', 330, y, 9, true);
				text('Total', 400, y, 9, true);
				text('Dette', 480, y, 9, true);
			};
			const newPage = continuation => {
				if (commands.length) pages.push(commands.splice(0, commands.length));
				if (continuation) {
					text('JJM SHOP', 50, 790, 22, true);
					text(`Suite facture ${invoiceNumber}`, 50, 770, 11);
					line(50, 755, 545, 755, '0.09 0.42 0.33');
					tableHeader(735);
					return 710;
				}
				text('JJM SHOP', 50, 790, 24, true);
				text('FACTURE DE VENTE', 50, 770, 11);
				text(`Facture : ${invoiceNumber}`, 355, 790, 10, true);
				text(`Date : ${dateLabel(sale.date)}`, 355, 774, 10);
				text(`Heure de vente : ${timeLabel(sale.createdAt)}`, 355, 758, 10);
				text(`Heure d'impression : ${timeLabel(printedAt)}`, 355, 742, 10);
				text(`Boutique : ${sale.location || '—'}`, 355, 726, 10);
				if (debt > 0 && sale.dueDate) {
					commands.push(`q 0.74 0.30 0.26 rg 348 699 197 20 re f Q`);
					text(`Rendez-vous paiement du reste : ${dateLabel(sale.dueDate)}`, 352, 706, 7, true, '1 1 1');
				}
				const customerLineY = debt > 0 && sale.dueDate ? 696 : 712;
				const customerTextOffset = debt > 0 && sale.dueDate ? -16 : 0;
				line(50, customerLineY, 545, customerLineY, '0.09 0.42 0.33');
				text('CLIENT', 50, 691 + customerTextOffset, 9, true);
				text(customerFullName(customer) || 'Client comptant', 50, 673 + customerTextOffset, 13, true);
				text(`Adresse : ${customer.address || 'Adresse non renseignee'}`, 50, 657 + customerTextOffset, 10);
				text(`Telephone : ${customer.phone || '—'}`, 50, 641 + customerTextOffset, 10);
				tableHeader(614 + customerTextOffset);
				return 589 + customerTextOffset;
			};
			let y = newPage(false);
			for (const item of sales) {
				const nameLines = pdfTextLines(item.productName, 34);
				const rowHeight = Math.max(28, nameLines.length * 12 + 10);
				if (y - rowHeight < 180) y = newPage(true);
				text(Number(item.quantity) || 0, 58, y, 9);
				nameLines.forEach((value, index) => text(value, 105, y - index * 12, 9));
				text(money(item.unitPrice), 330, y, 9);
				text(money(item.total), 400, y, 9);
				text(money(item.debtAmount || 0), 480, y, 9);
				y -= rowHeight;
				line(50, y + 5, 545, y + 5);
			}
			if (y < 160) y = newPage(true);
			y -= 12;
			const summary = [
				['Total de la facture', money(total)],
				['Montant paye', money(paid)],
				['Mode de paiement', sale.paymentMethod || 'Especes / Cash'],
				['Dette restante sur cette facture', money(debt)],
				['Dette anterieure du client', money(previousDebt)],
				['Total du, dette anterieure comprise', money(totalDue)]
			];
			const summaryX = 50;
			const summaryWidth = 495;
			const labelWidth = 300;
			const rowHeight = 17;
			const summaryHeight = summary.length * rowHeight;
			commands.push(`q 0.55 0.58 0.55 RG 0.8 w ${summaryX} ${y - summaryHeight} ${summaryWidth} ${summaryHeight} re S Q`);
			commands.push(`q 0.55 0.58 0.55 RG 0.8 w ${summaryX + labelWidth} ${y - summaryHeight} m ${summaryX + labelWidth} ${y} l S Q`);
			for (let index = 0; index < summary.length; index++) {
				const lineY = y - index * rowHeight;
				if (index > 0) commands.push(`q 0.55 0.58 0.55 RG 0.7 w ${summaryX} ${lineY} m ${summaryX + summaryWidth} ${lineY} l S Q`);
				const [label, value] = summary[index];
				const highlighted = label === 'Montant paye';
				if (highlighted) commands.push(`q 0.09 0.42 0.81 rg ${summaryX} ${lineY - rowHeight} ${summaryWidth} ${rowHeight} re f Q`);
				const color = highlighted ? '1 1 1' : '0 0 0';
				text(label, summaryX + 8, lineY - 12, 9, label.startsWith('Dette') || highlighted, color);
				text(value, summaryX + labelWidth + 8, lineY - 12, 9, label.startsWith('Dette') || highlighted, color);
			}
			y -= summaryHeight + 12;
			const thanksY = Math.max(55, y);
			text('Merci pour votre confiance que vous avez toujours fait a JJM.', 92, thanksY, 9, true);
			text('HE WHO KNOWS KNOWS', 210, Math.max(55, thanksY - 16), 11, true);
			pages.push(commands.splice(0, commands.length));
			pages.forEach((pageCommands, index) => pageCommands.push(`BT /F1 8 Tf 1 0 0 1 490 28 Tm (Page ${index + 1} / ${pages.length}) Tj ET`));

			const objects = [];
			const pageObjectIds = pages.map((_, index) => 5 + index * 2);
			objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
			objects[2] = `<< /Type /Pages /Kids [${pageObjectIds.map(objectId => `${objectId} 0 R`).join(' ')}] /Count ${pages.length} >>`;
			objects[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
			objects[4] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>';
			pages.forEach((pageCommands, index) => {
				const pageId = pageObjectIds[index];
				const contentId = pageId + 1;
				const stream = pageCommands.join('\n');
				objects[pageId] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentId} 0 R >>`;
				objects[contentId] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
			});
			let pdf = '%PDF-1.4\n';
			const offsets = [0];
			for (let objectId = 1; objectId < objects.length; objectId++) {
				offsets[objectId] = pdf.length;
				pdf += `${objectId} 0 obj\n${objects[objectId]}\nendobj\n`;
			}
			const xrefOffset = pdf.length;
			pdf += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
			for (let objectId = 1; objectId < objects.length; objectId++) pdf += `${String(offsets[objectId]).padStart(10, '0')} 00000 n \n`;
			pdf += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;
			return new Blob([pdf], { type: 'application/pdf' });
		}
		function downloadInvoicePdf(sales, customer) {
			const sale = sales[0];
			const pdf = generateInvoicePdf(sales, customer);
			const url = URL.createObjectURL(pdf);
			const link = document.createElement('a');
			const fileInvoiceNumber = String(sale.invoiceNumber || sale.id).replace(/[^a-zA-Z0-9_-]/g, '-');
			const fileCustomerName = (customerFullName(customer) || 'Client').replace(/[<>:"/\\|?*\x00-\x1f]/g, '-').replace(/\s+/g, ' ').trim().replace(/[. ]+$/g, '');
			link.href = url;
			link.download = `Facture-${fileInvoiceNumber}-${fileCustomerName || 'Client'}.pdf`;
			link.click();
			setTimeout(() => URL.revokeObjectURL(url), 1000);
		}
		function printSaleInvoice(saleId) {
			const sale = database.movements.find(item => item.id === saleId && item.type === 'sale');
			if (!sale) { showToast('Cette vente est introuvable.'); return; }
			const customer = database.customers.find(item => item.id === sale.customerId);
			if (!customer) { showToast('Le client associé à cette vente est introuvable.'); return; }
			try {
				downloadInvoicePdf(invoiceSales(sale), customer);
				showToast('La facture PDF a été téléchargée dans le dossier configuré du navigateur.');
			} catch (error) {
				console.error('Erreur lors de la génération du PDF de la facture.', error);
				showToast('Impossible de générer ou télécharger la facture PDF.');
			}
		}
		function editSale(saleId) {
			if (!isOwner()) { showToast('Seule Maman Nathalie peut modifier une vente.'); return; }
			const sale = database.movements.find(item => item.id === saleId && item.type === 'sale');
			if (!sale) { showToast('Cette vente est introuvable.'); return; }
			const availableProducts = database.products.filter(item => item.location === sale.location);
			if (!availableProducts.length) { showToast('Aucun article disponible dans cette boutique.'); return; }
			const productOptions = availableProducts.map(item => `<option value="${escapeHtml(item.id)}"${item.id === sale.productId ? ' selected' : ''}>${escapeHtml(item.name)} · stock ${item.stock}${item.id === sale.productId ? ' (article vendu)' : ''}</option>`).join('');
			openModal('Modifier la vente', `${escapeHtml(sale.productName)} · ${escapeHtml(sale.customerName || 'Vente comptant')}`, `<form id="editSaleForm"><div class="form-grid"><div class="field full"><label for="editSaleProduct">Article vendu *</label><select id="editSaleProduct" name="productId" required>${productOptions}</select></div><div class="field"><label for="editSaleDate">Date de vente *</label><input id="editSaleDate" name="date" type="date" value="${escapeHtml(sale.date)}" required></div><div class="field"><label for="editSaleQuantity">Quantité *</label><input id="editSaleQuantity" name="quantity" type="number" min="1" step="1" value="${sale.quantity}" required></div><div class="field"><label for="editSalePrice">Prix unitaire ($) *</label><input id="editSalePrice" name="unitPrice" type="number" min="0" step="1" value="${sale.unitPrice}" required></div><div class="field"><label for="editSalePaid">Montant payé ($)</label><input id="editSalePaid" name="paid" type="number" min="0" step="1" value="${sale.paidAmount || 0}" required></div><div class="field full"><label for="editSalePaymentMethod">Mode de paiement *</label><select id="editSalePaymentMethod" name="paymentMethod" required><option value="Banque"${sale.paymentMethod === 'Banque' ? ' selected' : ''}>Banque</option><option value="Espèces / Cash"${!sale.paymentMethod || sale.paymentMethod === 'Espèces / Cash' ? ' selected' : ''}>Espèces / Cash</option><option value="Mobile"${sale.paymentMethod === 'Mobile' ? ' selected' : ''}>Mobile</option></select></div><div class="field full"><label for="editSaleDueDate">Date prévue de régularisation</label><input id="editSaleDueDate" name="dueDate" type="date" value="${escapeHtml(sale.dueDate || '')}"></div></div><div class="amount-preview" id="editSalePreview"></div><div class="form-actions"><button type="button" class="btn secondary" data-close>Annuler</button><button type="submit" class="btn">Enregistrer les modifications</button></div></form>`);
			const form = document.getElementById('editSaleForm');
			const updatePreview = () => {
				const total = Number(form.elements.unitPrice.value || 0) * Number(form.elements.quantity.value || 0);
				const remaining = total - Number(form.elements.paid.value || 0);
				document.getElementById('editSalePreview').textContent = `Total : ${money(total)} · Reste dû : ${money(Math.max(0, remaining))}`;
			};
			form.elements.productId.addEventListener('change', () => {
				const selectedProduct = database.products.find(item => item.id === form.elements.productId.value);
				if (selectedProduct) form.elements.unitPrice.value = selectedProduct.price;
				updatePreview();
			});
			[form.elements.quantity, form.elements.unitPrice, form.elements.paid].forEach(input => input.addEventListener('input', updatePreview));
			updatePreview();
			form.addEventListener('submit', async event => {
				event.preventDefault();
				const data = Object.fromEntries(new FormData(form));
				const quantity = Number(data.quantity);
				const unitPrice = Number(data.unitPrice);
				const paidAmount = Number(data.paid);
				const oldProduct = database.products.find(item => item.id === sale.productId);
				const product = database.products.find(item => item.id === data.productId);
				if (!oldProduct || !product || product.location !== sale.location || !Number.isInteger(quantity) || quantity < 1 || !Number.isFinite(unitPrice) || unitPrice < 0 || !Number.isFinite(paidAmount) || paidAmount < 0) {
					showToast('Vérifiez l’article, la quantité, le prix et le montant payé.');
					return;
				}
				if (oldProduct.id === product.id) {
					if (product.stock + Number(sale.quantity) < quantity) { showToast('Stock insuffisant pour augmenter cette vente.'); return; }
				} else if (product.stock < quantity) {
					showToast(`Stock insuffisant pour ${product.name}.`); return;
				}
				const total = quantity * unitPrice;
				if (paidAmount > total) { showToast('Le montant payé ne peut pas dépasser le total.'); return; }
				const debtAmount = total - paidAmount;
				if (debtAmount > 0 && !data.dueDate) { showToast('Précisez la date de régularisation de la dette.'); return; }
				if (sale.customerId) {
					const otherDebt = database.movements.filter(item => ['sale', 'debt-addition'].includes(item.type) && item.customerId === sale.customerId && item.id !== sale.id).reduce((sum, item) => sum + (Number(item.debtAmount) || 0), 0);
					const payments = database.movements.filter(item => item.type === 'debt-payment' && item.customerId === sale.customerId).reduce((sum, item) => sum + Number(item.total || 0), 0);
					if (otherDebt + debtAmount < payments) { showToast('La modification rendrait les règlements du client supérieurs à sa dette restante.'); return; }
				}
				const previousSaleSummary = `Article: ${sale.productName || '—'}; quantité: ${sale.quantity}; prix: ${sale.unitPrice} $; payé: ${sale.paidAmount || 0} $`;
				if (oldProduct.id === product.id) {
					product.stock += Number(sale.quantity) - quantity;
				} else {
					oldProduct.stock += Number(sale.quantity);
					product.stock -= quantity;
				}
				Object.assign(sale, { date: data.date, invoiceNumber: data.date === sale.date ? sale.invoiceNumber : nextInvoiceNumber(data.date, sale.id), productId: product.id, productName: product.name, quantity, unitPrice, total, paidAmount, debtAmount, paymentMethod: data.paymentMethod, profit: (unitPrice - Number(product.cost)) * quantity, dueDate: debtAmount ? data.dueDate : '', location: product.location });
				if (sale.invoiceNumber) {
					database.movements.filter(item => item.type === 'sale' && item.invoiceNumber === sale.invoiceNumber && item.customerId === sale.customerId && item.date === sale.date).forEach(item => { item.paymentMethod = data.paymentMethod; });
				}
				const newSaleSummary = `Article: ${product.name}; quantité: ${quantity}; prix: ${unitPrice} $; payé: ${paidAmount} $`;
				addNotification('Vente modifiée', `${previousSaleSummary} → ${newSaleSummary}`, sale.location);
				await persistTableChange('Vente modifiée et stock ajusté.', { closeDialog: true });
			});
		}
		async function deleteSale(saleId) {
			if (!isOwner()) { showToast('Seule Maman Nathalie peut supprimer une vente.'); return; }
			const index = database.movements.findIndex(item => item.id === saleId && item.type === 'sale');
			if (index < 0) { showToast('Cette vente est introuvable.'); return; }
			const sale = database.movements[index];
			if (!window.confirm(`Supprimer la vente de ${sale.productName} (${sale.quantity} pièce(s), ${money(sale.total)}) ? Le stock sera réintégré. Cette action est irréversible.`)) return;
			if (sale.customerId) {
				const otherDebt = database.movements.filter(item => ['sale', 'debt-addition'].includes(item.type) && item.customerId === sale.customerId && item.id !== sale.id).reduce((sum, item) => sum + (Number(item.debtAmount) || 0), 0);
				const payments = database.movements.filter(item => item.type === 'debt-payment' && item.customerId === sale.customerId).reduce((sum, item) => sum + Number(item.total || 0), 0);
				if (otherDebt < payments) { showToast('Suppression impossible : des règlements seraient supérieurs aux dettes restantes de ce client.'); return; }
			}
			const product = database.products.find(item => item.id === sale.productId);
			if (product) product.stock += Number(sale.quantity) || 0;
			database.movements.splice(index, 1);
			addNotification('Vente supprimée', `${sale.productName} · ${sale.quantity} pièce(s) · ${money(sale.total)}`, sale.location);
			await persistTableChange('Vente supprimée et stock réintégré.', { closeDialog: document.getElementById('modal').open });
		}
		function saleForm() {
			const availableProducts = visibleItems(database.products);
			if (!availableProducts.length) { showToast('Ajoutez d’abord un article au catalogue.'); return; }
			const customers = visibleItems(database.customers);
			const defaultLocation = branchScope() || availableProducts[0].location;
			openModal('Enregistrer une vente', 'Cochez les articles, cliquez sur « Ajouter la sélection », puis enregistrez. La dette antérieure sera ajoutée au total dû.', `<form id="saleForm"><div class="form-grid"><div class="field full"><label for="saleCustomer">Client déjà enregistré</label><select id="saleCustomer"><option value="">Nouveau client</option>${customers.map(item => `<option value="${item.id}">${escapeHtml(customerFullName(item))} · ${escapeHtml(item.matricule || 'Sans matricule')} · ${escapeHtml(item.phone)}</option>`).join('')}</select></div><div class="field full"><label for="saleCustomerName">Nom complet du client *</label><input id="saleCustomerName" name="customerName" required autocomplete="name"></div><div class="field full"><label for="saleCustomerAddress">Adresse</label><input id="saleCustomerAddress" name="customerAddress" autocomplete="street-address" placeholder="Commune, avenue, numéro"></div><div class="field full"><label for="saleCustomerPhone">Numéro de téléphone *</label><input id="saleCustomerPhone" name="customerPhone" type="tel" required autocomplete="tel" placeholder="Ex. +243…"></div><div class="field full"><label for="saleBulkSearch">Sélectionner plusieurs articles</label><input id="saleBulkSearch" type="search" placeholder="Rechercher par nom ou code-barres"><div id="saleBulkProducts" class="bulk-product-list"></div><button type="button" class="btn secondary small" id="addSelectedSaleProducts" disabled>Ajouter la sélection</button></div><div class="field full"><label>Articles de la facture</label><div id="saleItems"></div></div><div class="field"><label>Montant payé pour toute la facture ($)</label><input name="paid" id="salePaid" type="number" min="0" step="1" value="0"></div><div class="field"><label for="salePaymentMethod">Mode de paiement *</label><select id="salePaymentMethod" name="paymentMethod" required><option value="Banque">Banque</option><option value="Espèces / Cash" selected>Espèces / Cash</option><option value="Mobile">Mobile</option></select></div><div class="field"><label>Date prévue de régularisation</label><input name="dueDate" type="date" min="${today()}"></div><div class="field"><label>Date de vente</label><input name="date" type="date" value="${today()}" required></div><div class="field"><label>Boutique</label><select name="location">${locationOptions(defaultLocation)}</select></div></div><div class="amount-preview" id="salePreview">Total facture : 0 $ · Payé : 0 $ · Reste dû : 0 $</div><div class="form-actions"><button type="button" class="btn secondary" data-close>Annuler</button><button class="btn" type="submit">Enregistrer et imprimer la facture</button></div></form>`);
			const form = document.getElementById('saleForm');
			const itemsContainer = document.getElementById('saleItems');
			const paid = document.getElementById('salePaid');
			const location = form.elements.location;
			const customerSelect = document.getElementById('saleCustomer');
			const bulkSearch = document.getElementById('saleBulkSearch');
			const bulkProducts = document.getElementById('saleBulkProducts');
			const addSelectedButton = document.getElementById('addSelectedSaleProducts');
			const selectedBulkProducts = new Map();
			let previousDebt = 0;
			let lineId = 0;
			function filteredProducts(query) {
				return visibleItems(database.products).filter(item => item.location === location.value && `${item.name} ${item.barcode || ''} ${item.category || ''}`.toLowerCase().includes(query.toLowerCase()));
			}
			function updateBulkButton() {
				addSelectedButton.disabled = selectedBulkProducts.size === 0;
				addSelectedButton.textContent = selectedBulkProducts.size ? `Ajouter ${selectedBulkProducts.size} article(s) sélectionné(s)` : 'Ajouter la sélection';
			}
			function renderBulkProducts() {
				const products = filteredProducts(bulkSearch.value);
				bulkProducts.innerHTML = products.length ? products.map(item => {
					const selected = selectedBulkProducts.has(item.id);
					const quantity = selectedBulkProducts.get(item.id) || 1;
					return `<div class="bulk-product-option"><label><input type="checkbox" data-bulk-product value="${escapeHtml(item.id)}" ${selected ? 'checked' : ''}><span>${escapeHtml(item.name)} · ${escapeHtml(item.barcode || 'sans code')} · stock ${item.stock}</span></label><input type="number" data-bulk-quantity data-product-id="${escapeHtml(item.id)}" min="1" max="${item.stock}" step="1" value="${quantity}" aria-label="Quantité de ${escapeHtml(item.name)}" ${selected ? '' : 'disabled'}></div>`;
				}).join('') : '<p class="subtle" style="padding:10px;font-size:11px">Aucun article trouvé dans cette boutique.</p>';
			}
			function addSaleLine(selectedProduct = null, quantity = 1) {
				const key = `sale-line-${lineId++}`;
				const available = filteredProducts('');
				const product = selectedProduct || available[0];
				const options = available.map(item => `<option value="${escapeHtml(item.id)}"${item.id === product?.id ? ' selected' : ''}>${escapeHtml(item.name)} · ${escapeHtml(item.barcode || 'sans code')} · stock ${item.stock}</option>`).join('');
				itemsContainer.insertAdjacentHTML('beforeend', `<div class="sale-item-row form-grid" data-sale-line><div class="field full"><label for="${key}-search">Rechercher un article</label><input id="${key}-search" type="search" data-sale-search placeholder="Nom ou code-barres"></div><div class="field full"><label for="${key}-product">Article *</label><select id="${key}-product" data-sale-product required>${options || '<option value="">Aucun article disponible</option>'}</select></div><div class="field"><label for="${key}-quantity">Quantité *</label><input id="${key}-quantity" data-sale-quantity type="number" min="1" step="1" value="${quantity}" required></div><div class="field"><label for="${key}-price">Prix unitaire ($) *</label><input id="${key}-price" data-sale-price type="number" min="0" step="1" value="${product?.price ?? ''}" required></div><div class="amount-preview">Total de la ligne : <strong data-sale-line-total>${money((product?.price || 0) * quantity)}</strong></div><div class="sale-line-actions"><button type="button" class="btn danger small" data-remove-sale-line>Retirer</button></div></div>`);
				updateRemoveButtons();
				updatePreview();
			}
			function updateRemoveButtons() {
				const rows = itemsContainer.querySelectorAll('[data-sale-line]');
				rows.forEach(row => { row.querySelector('[data-remove-sale-line]').disabled = rows.length === 1; });
			}
			function refreshLineProducts(row) {
				const select = row.querySelector('[data-sale-product]');
				const previousProductId = select.value;
				const products = filteredProducts(row.querySelector('[data-sale-search]').value);
				select.innerHTML = products.map(item => `<option value="${escapeHtml(item.id)}">${escapeHtml(item.name)} · ${escapeHtml(item.barcode || 'sans code')} · stock ${item.stock}</option>`).join('') || '<option value="">Aucun article trouvé dans cette boutique</option>';
				const selectedProduct = products.find(item => item.id === previousProductId) || products[0];
				select.value = selectedProduct?.id || '';
				if (selectedProduct && selectedProduct.id !== previousProductId) row.querySelector('[data-sale-price]').value = selectedProduct.price;
				updateLineTotal(row);
			}
			function updateLineTotal(row) {
				const quantity = Number(row.querySelector('[data-sale-quantity]').value || 0);
				const price = Number(row.querySelector('[data-sale-price]').value || 0);
				row.querySelector('[data-sale-line-total]').textContent = money(quantity * price);
			}
			function updatePreview() {
				const rows = [...itemsContainer.querySelectorAll('[data-sale-line]')];
				const lineTotal = rows.reduce((sum, row) => {
					updateLineTotal(row);
					return sum + Number(row.querySelector('[data-sale-quantity]').value || 0) * Number(row.querySelector('[data-sale-price]').value || 0);
				}, 0);
				const selectedTotal = [...selectedBulkProducts].reduce((sum, [productId, quantity]) => {
					const product = database.products.find(item => item.id === productId);
					return sum + (product ? Number(product.price || 0) * Number(quantity || 0) : 0);
				}, 0);
				const total = lineTotal + selectedTotal;
				const paidAmount = Number(paid.value || 0);
				const invoiceDebt = Math.max(0, total - paidAmount);
				document.getElementById('salePreview').textContent = `Total facture : ${money(total)} · Payé : ${money(paidAmount)} · Reste facture : ${money(invoiceDebt)} · Dette antérieure : ${money(previousDebt)} · Total dû : ${money(invoiceDebt + previousDebt)}`;
			}
			function addSelectedProducts() {
				const selections = [...selectedBulkProducts].map(([productId, quantity]) => ({
					product: database.products.find(item => item.id === productId),
					quantity
				}));
				const currentQuantities = new Map();
				itemsContainer.querySelectorAll('[data-sale-line]').forEach(row => {
					const productId = row.querySelector('[data-sale-product]').value;
					currentQuantities.set(productId, (currentQuantities.get(productId) || 0) + Number(row.querySelector('[data-sale-quantity]').value || 0));
				});
				if (selections.some(({ product, quantity }) => !product || product.location !== location.value || !Number.isInteger(quantity) || quantity < 1 || (currentQuantities.get(product.id) || 0) + quantity > product.stock)) {
					showToast('Vérifiez les articles sélectionnés et leurs quantités par rapport au stock.');
					return false;
				}
				for (const { product, quantity } of selections) {
					const existingRow = [...itemsContainer.querySelectorAll('[data-sale-line]')].find(row => row.querySelector('[data-sale-product]').value === product.id);
					if (existingRow) {
						const quantityInput = existingRow.querySelector('[data-sale-quantity]');
						quantityInput.value = Number(quantityInput.value) + quantity;
						updateLineTotal(existingRow);
					} else addSaleLine(product, quantity);
				}
				selectedBulkProducts.clear();
				renderBulkProducts();
				updateBulkButton();
				updateRemoveButtons();
				updatePreview();
				return true;
			}
			function updatePreviousDebtFromPhone() {
				const phoneKey = normalizePhone(form.elements.customerPhone.value);
				const customer = customers.find(item => item.location === location.value && normalizePhone(item.phone) === phoneKey);
				previousDebt = customer ? Math.max(0, customerDebt(customer.id)) : 0;
				updatePreview();
			}
			customerSelect.addEventListener('change', () => {
				const customer = customers.find(item => item.id === customerSelect.value);
				if (!customer) {
					previousDebt = 0;
					updatePreviousDebtFromPhone();
					return;
				}
				document.getElementById('saleCustomerName').value = customerFullName(customer);
				document.getElementById('saleCustomerAddress').value = customer.address || '';
				document.getElementById('saleCustomerPhone').value = customer.phone || '';
				previousDebt = Math.max(0, customerDebt(customer.id));
				location.value = customer.location;
				itemsContainer.querySelectorAll('[data-sale-line]').forEach(refreshLineProducts);
				selectedBulkProducts.clear();
				renderBulkProducts();
				updateBulkButton();
				updatePreview();
			});
			bulkSearch.addEventListener('input', renderBulkProducts);
			bulkProducts.addEventListener('change', event => {
				const checkbox = event.target.closest('[data-bulk-product]');
				if (checkbox) {
					const quantity = [...bulkProducts.querySelectorAll('[data-bulk-quantity]')].find(input => input.dataset.productId === checkbox.value);
					if (checkbox.checked) selectedBulkProducts.set(checkbox.value, Number(quantity.value) || 1);
					else selectedBulkProducts.delete(checkbox.value);
					quantity.disabled = !checkbox.checked;
					updateBulkButton();
					updatePreview();
					return;
				}
				const quantityInput = event.target.closest('[data-bulk-quantity]');
				if (quantityInput && selectedBulkProducts.has(quantityInput.dataset.productId)) {
					selectedBulkProducts.set(quantityInput.dataset.productId, Number(quantityInput.value));
					updatePreview();
				}
			});
			bulkProducts.addEventListener('input', event => {
				const quantityInput = event.target.closest('[data-bulk-quantity]');
				if (quantityInput && selectedBulkProducts.has(quantityInput.dataset.productId)) {
					selectedBulkProducts.set(quantityInput.dataset.productId, Number(quantityInput.value));
					updatePreview();
				}
			});
			addSelectedButton.addEventListener('click', addSelectedProducts);
			form.elements.customerPhone.addEventListener('input', () => {
				if (!customerSelect.value) updatePreviousDebtFromPhone();
			});
			itemsContainer.addEventListener('input', event => {
				const row = event.target.closest('[data-sale-line]');
				if (!row) return;
				if (event.target.matches('[data-sale-search]')) refreshLineProducts(row);
				else if (event.target.matches('[data-sale-quantity], [data-sale-price]')) updatePreview();
			});
			itemsContainer.addEventListener('change', event => {
				const row = event.target.closest('[data-sale-line]');
				if (row && event.target.matches('[data-sale-product]')) {
					const product = database.products.find(item => item.id === event.target.value);
					if (product) row.querySelector('[data-sale-price]').value = product.price;
					updatePreview();
				}
			});
			itemsContainer.addEventListener('click', event => {
				const button = event.target.closest('[data-remove-sale-line]');
				if (!button || itemsContainer.querySelectorAll('[data-sale-line]').length <= 1) return;
				button.closest('[data-sale-line]').remove();
				updateRemoveButtons();
				updatePreview();
			});
			location.addEventListener('change', () => {
				itemsContainer.querySelectorAll('[data-sale-line]').forEach(refreshLineProducts);
				selectedBulkProducts.clear();
				renderBulkProducts();
				updateBulkButton();
				updatePreviousDebtFromPhone();
			});
			paid.addEventListener('input', updatePreview);
			renderBulkProducts();
			updateBulkButton();
			updatePreview();
			form.addEventListener('submit', async event => {
				event.preventDefault();
				if (selectedBulkProducts.size && !addSelectedProducts()) return;
				const data = Object.fromEntries(new FormData(form));
				const lineItems = [...itemsContainer.querySelectorAll('[data-sale-line]')].map(row => ({
					product: database.products.find(item => item.id === row.querySelector('[data-sale-product]').value),
					quantity: Number(row.querySelector('[data-sale-quantity]').value),
					unitPrice: Number(row.querySelector('[data-sale-price]').value)
				}));
				if (!lineItems.length) { showToast('Ajoutez au moins un article à la facture avant de l’enregistrer.'); return; }
				if (lineItems.some(line => !line.product || !Number.isInteger(line.quantity) || line.quantity < 1 || !Number.isFinite(line.unitPrice) || line.unitPrice < 0)) { showToast('Vérifiez les articles, les quantités et les prix.'); return; }
				const quantityByProduct = new Map();
				lineItems.forEach(line => quantityByProduct.set(line.product.id, (quantityByProduct.get(line.product.id) || 0) + line.quantity));
				if (quantityByProduct.size !== lineItems.length) {
					showToast('Ajoutez un article une seule fois à la facture, puis ajustez sa quantité sur la même ligne.');
					return;
				}
				if ([...quantityByProduct].some(([productId, count]) => database.products.find(item => item.id === productId).stock < count)) { showToast('Stock insuffisant pour un ou plusieurs articles.'); return; }
				const total = lineItems.reduce((sum, line) => sum + line.quantity * line.unitPrice, 0);
				const paidAmount = Number(data.paid || 0);
				if (!Number.isFinite(paidAmount) || paidAmount < 0 || paidAmount > total) { showToast('Le montant payé doit être compris entre 0 et le total de la facture.'); return; }
				const debtAmount = total - paidAmount;
				const phoneKey = normalizePhone(data.customerPhone);
				if (!phoneKey) { showToast('Saisissez le numéro de téléphone du client.'); return; }
				const name = data.customerName.trim();
				if (!name) { showToast('Saisissez le nom du client.'); return; }
				if (debtAmount > 0 && !data.dueDate) { showToast('Précisez la date de régularisation de la dette.'); return; }
				let customer = customers.find(person => person.id === customerSelect.value);
				if (customer && customer.location !== data.location) { showToast('La boutique de la vente doit correspondre à celle du client.'); return; }
				if (!customer) customer = customers.find(person => person.location === data.location && normalizePhone(person.phone) === phoneKey);
				const priorDebtForSale = customer ? Math.max(0, customerDebt(customer.id)) : 0;
				const [firstName, ...lastNameParts] = name.split(/\s+/);
				const lastName = lastNameParts.join(' ');
				if (customer && isOwner()) Object.assign(customer, { firstName, lastName, phone: data.customerPhone.trim(), address: data.customerAddress.trim() });
				else {
					if (!customer) {
						customer = { id: id('C'), firstName, lastName, phone: data.customerPhone.trim(), address: data.customerAddress.trim(), function: '', location: data.location, createdBy: activeAuthUser.uid };
						database.customers.push(customer);
					}
				}
				const invoiceNumber = nextInvoiceNumber(data.date);
				let paymentLeft = paidAmount;
				const sales = lineItems.map((line, index) => {
					const lineTotal = line.quantity * line.unitPrice;
					const linePaid = Math.min(lineTotal, paymentLeft);
					paymentLeft -= linePaid;
					return { id: id('M'), type: 'sale', date: data.date, invoiceNumber, invoiceLine: index, createdAt: Date.now(), createdBy: activeAuthUser.uid, productId: line.product.id, productName: line.product.name, quantity: line.quantity, unitPrice: line.unitPrice, total: lineTotal, paidAmount: linePaid, debtAmount: lineTotal - linePaid, previousDebt: priorDebtForSale, paymentMethod: data.paymentMethod, profit: (line.unitPrice - Number(line.product.cost)) * line.quantity, customerId: customer.id, customerName: customerFullName(customer), dueDate: lineTotal > linePaid ? data.dueDate : '', location: data.location };
				});
				quantityByProduct.forEach((count, productId) => {
					const product = database.products.find(item => item.id === productId);
					product.stock -= count;
					product.lastStockEventId = sales.find(sale => sale.productId === productId).id;
				});
				database.movements.push(...sales);
				let invoiceWindow = null;
				try { invoiceWindow = window.open('', '_blank'); }
				catch (error) { console.error('Impossible d’ouvrir la fenêtre d’impression de la facture.', error); }
				addNotification('Vente enregistrée', `${customerFullName(customer)} · ${money(total)} · ${data.location}`, data.location);
				if (!await persistTableChange('', { closeDialog: true })) {
					invoiceWindow?.close();
					return;
				}
				let invoiceOpened = false;
				if (invoiceWindow) {
					try {
						invoiceWindow.document.write(buildInvoice(sales, customer));
						invoiceWindow.document.close();
						invoiceOpened = true;
					} catch (error) {
						console.error('Impossible d’afficher la facture pour impression.', error);
					}
				}
				let pdfDownloaded = false;
				if (!invoiceOpened) {
					try {
						downloadInvoicePdf(sales, customer);
						pdfDownloaded = true;
					} catch (error) {
						console.error('Impossible de télécharger la facture PDF.', error);
					}
				}
				showToast(invoiceOpened ? 'Vente enregistrée. La facture est ouverte pour impression.' : pdfDownloaded ? 'Vente enregistrée et facture téléchargée en PDF.' : 'Vente enregistrée, mais la facture n’a pas pu être imprimée ou téléchargée.');
			});
		}
		function buildInvoice(saleItems, customer) {
			const sales = Array.isArray(saleItems) ? saleItems : [saleItems];
			const sale = sales[0];
			const printedAt = Date.now();
			const total = sales.reduce((sum, item) => sum + Number(item.total || 0), 0);
			const paid = sales.reduce((sum, item) => sum + Number(item.paidAmount || 0), 0);
			const paymentMethod = sale.paymentMethod || 'Espèces / Cash';
			const invoiceDebt = sales.reduce((sum, item) => sum + Number(item.debtAmount || 0), 0);
			const previousDebt = Math.max(0, Number(sale.previousDebt) || 0);
			const totalDue = previousDebt + invoiceDebt;
			const rows = sales.map(item => `<tr><td>${Number(item.quantity) || 0}</td><td>${escapeHtml(item.productName)}</td><td>${money(item.unitPrice)}</td><td>${money(item.total)}</td><td>${money(item.debtAmount || 0)}</td></tr>`).join('');
			return `<!DOCTYPE html><html lang="fr"><head><meta charset="UTF-8"><title>Facture ${escapeHtml(sale.invoiceNumber)}</title><style>
				@page { size: A4; margin: 18mm; }
				* { box-sizing: border-box; }
				body { max-width: 760px; margin: 0 auto; color: #202c29; font: 14px "Segoe UI", Arial, sans-serif; }
				header { display: flex; justify-content: space-between; gap: 20px; padding-bottom: 18px; border-bottom: 2px solid #176b54; }
				h1 { margin: 0; color: #104c3c; font: 28px Georgia, serif; }
				h2 { margin: 0 0 12px; font: 20px Georgia, serif; }
				p { margin: 5px 0; }
				.muted { color: #78827d; font-size: 12px; }
				section { margin-top: 24px; }
				table { width: 100%; margin-top: 12px; border-collapse: collapse; }
				th, td { padding: 11px 9px; border: 1px solid #d5ddd6; text-align: left; }
				th { background: #edf3e8; color: #104c3c; }
				.items-table tbody tr:nth-child(even), .payment-table tbody tr:nth-child(even) { background: #f7f9f6; }
				.payment-table tbody tr.paid-row { background: #176bce; color: #fff; font-weight: 700; }
				.payment-table tbody tr.paid-row td { color: #fff; }
				.payment-summary { width: min(520px, 100%); margin: 20px 0 0 auto; }
				.payment-summary h3 { margin: 0; color: #104c3c; font-size: 16px; }
				.items-table tfoot { background: #edf3e8; font-weight: 800; }
				.payment-table th:last-child, .payment-table td:last-child { width: 140px; text-align: right; white-space: nowrap; }
				.payment-table .balance-row { background: #edf3e8; font-size: 16px; font-weight: 700; }
				.payment-note { margin: 8px 0 0; color: #58635a; font-size: 11px; text-align: right; }
				.thanks { margin-top: 35px; text-align: center; color: #176b54; }
				@media print { body { max-width: none; } }
			</style></head><body><header><div><h1>JJM SHOP</h1><p class="muted">Facture de vente</p></div><div><p><strong>Facture :</strong> ${escapeHtml(sale.invoiceNumber)}</p><p><strong>Date :</strong> ${escapeHtml(dateLabel(sale.date))}</p><p><strong>Heure de vente :</strong> ${escapeHtml(timeLabel(sale.createdAt))}</p><p><strong>Heure d’impression :</strong> ${escapeHtml(timeLabel(printedAt))}</p><p><strong>Boutique :</strong> ${escapeHtml(sale.location)}</p></div></header><section><h2>Client</h2><p><strong>${escapeHtml(customerFullName(customer))}</strong></p><p><strong>Adresse :</strong> ${escapeHtml(customer.address || 'Adresse non renseignée')}</p><p><strong>Numéro de téléphone :</strong> ${escapeHtml(customer.phone)}</p></section><section><h2>Détail de la vente</h2><table class="items-table"><thead><tr><th>Quantité</th><th>Article</th><th>PU</th><th>PT</th><th>Dette</th></tr></thead><tbody>${rows}</tbody><tfoot><tr><td colspan="3">Total de la facture</td><td>${money(total)}</td><td>${money(invoiceDebt)}</td></tr></tfoot></table><div class="payment-summary"><h3>Récapitulatif du paiement</h3><table class="payment-table"><thead><tr><th>Élément</th><th>Montant</th></tr></thead><tbody><tr><td>Total de la facture</td><td>${money(total)}</td></tr><tr class="paid-row"><td>Montant payé</td><td>${money(paid)}</td></tr><tr><td>Mode de paiement</td><td>${escapeHtml(paymentMethod)}</td></tr><tr class="balance-row"><td>Dette restante sur cette facture</td><td>${money(invoiceDebt)}</td></tr><tr><td>Dette antérieure du client</td><td>${money(previousDebt)}</td></tr><tr class="balance-row"><td>Total dû, dette antérieure comprise</td><td>${money(totalDue)}</td></tr></tbody></table><p class="payment-note">La dette antérieure est indiquée séparément et incluse dans le total dû.</p></div></section><p class="thanks">Merci pour votre confiance que vous avez toujours fait à JJM.<br><strong>HE WHO KNOWS KNOWS</strong></p><script>window.onload = () => { window.focus(); window.print(); };<\/script></body></html>`;
		}
		function purchaseForm() {
			openModal('Enregistrer un achat', 'Recherchez un article existant ou ajoutez sa référence avant de continuer.', `<form id="purchaseForm"><div class="form-grid"><div class="field full"><label>Rechercher un article (nom ou code-barres)</label><div class="search-row"><input id="purchaseSearch" class="inline-input" placeholder="Tapez ou scannez le code-barres"><button type="button" class="btn secondary small" id="scanButton" title="Scanner avec la caméra">▣ Scanner</button></div></div><div class="scanner-box field full" id="scannerBox"><video id="scannerVideo" muted playsinline></video></div><div class="field full"><label>Article du catalogue *</label><select name="productId" id="purchaseProduct" required>${productOptions()}</select></div><div class="field"><label>Quantité reçue *</label><input name="quantity" type="number" min="1" step="1" value="1" required></div><div class="field"><label>Coût unitaire ($) *</label><input name="unitCost" id="purchaseCost" type="number" min="0" required></div><div class="field"><label>Fournisseur</label><input name="supplier" placeholder="Nom du fournisseur"></div><div class="field"><label>Date d’achat</label><input name="date" type="date" value="${today()}" required></div><div class="field"><label>Boutique de destination</label><select name="location">${locationOptions(branchScope() || 'KINSHASA')}</select></div></div><div class="amount-preview" id="purchasePreview">Coût total : 0 $</div><div class="form-actions"><button type="button" class="btn secondary" data-close>Annuler</button><button class="btn" type="submit">Ajouter au stock</button></div></form>`);
			const form = document.getElementById('purchaseForm'); const select = document.getElementById('purchaseProduct'); const cost = document.getElementById('purchaseCost'); const quantity = form.elements.quantity; const location = form.elements.location; const search = document.getElementById('purchaseSearch');
			function updatePreview() { document.getElementById('purchasePreview').textContent = `Coût total : ${money(Number(cost.value || 0) * Number(quantity.value || 0))}`; }
			function refreshProducts() { select.innerHTML = productOptions(search.value, location.value); if (select.options.length) select.dispatchEvent(new Event('change')); }
			select.addEventListener('change', () => { const item = database.products.find(product => product.id === select.value); if (item) cost.value = item.cost; updatePreview(); });
			search.addEventListener('input', refreshProducts);
			location.addEventListener('change', refreshProducts);
			[cost, quantity].forEach(input => input.addEventListener('input', updatePreview));
			refreshProducts();
			document.getElementById('scanButton').addEventListener('click', startScanner);
			form.addEventListener('submit', async event => {
				event.preventDefault(); const data = Object.fromEntries(new FormData(form)); const item = database.products.find(product => product.id === data.productId); const count = Number(data.quantity);
				const unitCost = Number(data.unitCost);
				if (!item || !Number.isInteger(count) || count < 1 || !Number.isFinite(unitCost) || unitCost < 0) { showToast('Choisissez un article valide et une quantité positive avec un coût correct.'); return; }
				if (item.location !== data.location) { showToast('Choisissez la boutique de cet article.'); return; }
				const previousUnitCost = Number(item.cost) || 0;
				item.stock += count; item.cost = unitCost;
				const purchaseId = id('M');
				database.movements.push({ id: purchaseId, type: 'purchase', date: data.date, createdAt: Date.now(), createdBy: activeAuthUser.uid, productId: item.id, productName: item.name, quantity: count, unitPrice: unitCost, previousUnitCost, total: count * unitCost, supplier: String(data.supplier || '').trim(), location: data.location });
				item.lastStockEventId = purchaseId;
				addNotification('Achat enregistré', `${item.name} · ${count} pièce(s) · ${money(count * unitCost)}`, item.location);
				await persistTableChange('Achat enregistré et stock augmenté.', { closeDialog: true });
			});
		}
		function purchaseInfo(purchaseId) {
			const purchase = database.movements.find(item => item.id === purchaseId && item.type === 'purchase');
			if (!purchase) { showToast('Cet achat est introuvable.'); return; }
			openModal('Détail de l’achat', purchase.productName || 'Achat', `<div class="history-list"><div class="history-item"><strong>Date</strong><br><span>${dateLabel(purchase.date)}</span></div><div class="history-item"><strong>Quantité et coût unitaire</strong><br><span>${Number(purchase.quantity) || 0} pièce(s) · ${money(purchase.unitPrice)}</span></div><div class="history-item"><strong>Coût total</strong><br><span>${money(purchase.total)}</span></div><div class="history-item"><strong>Fournisseur</strong><br><span>${escapeHtml(purchase.supplier || '—')}</span></div><div class="history-item"><strong>Boutique</strong><br><span>${escapeHtml(purchase.location || '—')}</span></div></div>`);
		}
		function latestPurchase(productId) {
			return database.movements.filter(item => item.type === 'purchase' && item.productId === productId).sort((a, b) => Number(b.createdAt) - Number(a.createdAt))[0] || null;
		}
		function editPurchase(purchaseId) {
			if (!isOwner()) { showToast('La modification des achats est réservée à Maman Nathalie.'); return; }
			const purchase = database.movements.find(item => item.id === purchaseId && item.type === 'purchase');
			if (!purchase) { showToast('Cet achat est introuvable.'); return; }
			openModal('Modifier l’achat', purchase.productName || 'Achat', `<form id="editPurchaseForm"><div class="form-grid"><div class="field"><label>Date *</label><input name="date" type="date" value="${escapeHtml(purchase.date || today())}" required></div><div class="field"><label>Quantité reçue *</label><input name="quantity" type="number" min="1" step="1" value="${Number(purchase.quantity) || 1}" required></div><div class="field"><label>Coût unitaire ($) *</label><input name="unitCost" type="number" min="0" step="1" value="${Number(purchase.unitPrice) || 0}" required></div><div class="field"><label>Fournisseur</label><input name="supplier" value="${escapeHtml(purchase.supplier || '')}"></div></div><div class="form-actions"><button type="button" class="btn secondary" data-close>Annuler</button><button type="submit" class="btn">Enregistrer les modifications</button></div></form>`);
			document.getElementById('editPurchaseForm').addEventListener('submit', async event => {
				event.preventDefault();
				const data = Object.fromEntries(new FormData(event.currentTarget));
				const product = database.products.find(item => item.id === purchase.productId);
				const quantity = Number(data.quantity);
				const unitCost = Number(data.unitCost);
				if (!product || !Number.isInteger(quantity) || quantity < 1 || !Number.isFinite(unitCost) || unitCost < 0) { showToast('Vérifiez la quantité et le coût unitaire.'); return; }
				const adjustedStock = Number(product.stock) - Number(purchase.quantity) + quantity;
				if (adjustedStock < 0) { showToast('Modification impossible : le stock ne permet pas de retirer la quantité reçue auparavant.'); return; }
				const wasLatest = latestPurchase(product.id)?.id === purchase.id;
				product.stock = adjustedStock;
				Object.assign(purchase, { date: data.date, quantity, unitPrice: unitCost, total: quantity * unitCost, supplier: String(data.supplier || '').trim() });
				if (wasLatest) product.cost = unitCost;
				addNotification('Achat modifié', `${purchase.productName} · ${quantity} pièce(s) · ${money(purchase.total)}`, purchase.location);
				await persistTableChange('Achat modifié et stock recalculé.', { closeDialog: true });
			});
		}
		async function deletePurchase(purchaseId) {
			if (!isOwner()) { showToast('La suppression des achats est réservée à Maman Nathalie.'); return; }
			const index = database.movements.findIndex(item => item.id === purchaseId && item.type === 'purchase');
			if (index < 0) { showToast('Cet achat est introuvable.'); return; }
			const purchase = database.movements[index];
			const product = database.products.find(item => item.id === purchase.productId);
			if (!product) { showToast('Suppression impossible : l’article associé à cet achat est introuvable.'); return; }
			if (Number(product.stock) < Number(purchase.quantity)) { showToast('Suppression impossible : une partie des articles achetés a déjà été vendue ou retirée du stock.'); return; }
			const wasLatest = latestPurchase(product.id)?.id === purchase.id;
			const previousPurchase = wasLatest ? database.movements.filter(item => item.type === 'purchase' && item.productId === product.id && item.id !== purchase.id).sort((a, b) => Number(b.createdAt) - Number(a.createdAt))[0] : null;
			const previousUnitCost = Number(purchase.previousUnitCost);
			const previousPurchaseCost = Number(previousPurchase?.unitPrice);
			if (wasLatest && !Number.isFinite(previousUnitCost) && !Number.isFinite(previousPurchaseCost)) {
				showToast('Suppression impossible : cet ancien achat ne conserve pas le coût d’achat antérieur. Modifiez plutôt l’achat pour préserver les calculs du bénéfice.');
				return;
			}
			if (!window.confirm(`Supprimer cet achat de ${purchase.productName} (${purchase.quantity} pièce(s), ${money(purchase.total)}) ? Le stock sera recalculé.`)) return;
			product.stock -= Number(purchase.quantity);
			database.movements.splice(index, 1);
			if (wasLatest) {
				product.cost = Number.isFinite(previousUnitCost) ? previousUnitCost : previousPurchaseCost;
			}
			addNotification('Achat supprimé', `${purchase.productName} · ${purchase.quantity} pièce(s) · ${money(purchase.total)}`, purchase.location);
			await persistTableChange('Achat supprimé et stock recalculé.', { closeDialog: document.getElementById('modal').open });
		}
		async function startScanner() {
			const box = document.getElementById('scannerBox');
			if (!('BarcodeDetector' in window) || !navigator.mediaDevices?.getUserMedia) { showToast('Scanner caméra indisponible ici. Utilisez un lecteur USB ou saisissez le code.'); return; }
			try {
				scannerStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
				const video = document.getElementById('scannerVideo'); video.srcObject = scannerStream; box.style.display = 'block'; await video.play();
				const detector = new BarcodeDetector();
				const scanFrame = async () => {
					if (!scannerStream || !document.getElementById('modal').open) return;
					try { const codes = await detector.detect(video); if (codes.length) { document.getElementById('purchaseSearch').value = codes[0].rawValue; document.getElementById('purchaseSearch').dispatchEvent(new Event('input')); stopScanner(); showToast('Code-barres détecté.'); return; } } catch (error) { /* La caméra peut être en cours d'initialisation. */ }
					requestAnimationFrame(scanFrame);
				};
				requestAnimationFrame(scanFrame);
			} catch (error) { showToast('Accès à la caméra refusé ou indisponible.'); stopScanner(); }
		}
		function stopScanner() { if (scannerStream) scannerStream.getTracks().forEach(track => track.stop()); scannerStream = null; }
		function customerInfo(customerId) {
			const customer = database.customers.find(item => item.id === customerId); if (!customer) return;
			const movements = database.movements.filter(item => item.customerId === customerId).sort((a, b) => b.createdAt - a.createdAt);
			const history = movements.length ? movements.map(item => `<div class="history-item"><div class="history-actions"><strong>${movementLabel(item.type)} · ${dateLabel(item.date)}</strong>${movementActions(item)}</div><span>${escapeHtml(item.productName || item.description || (item.type === 'debt-payment' ? 'Règlement' : '—'))} · ${money(item.total)}${item.paymentMethod ? ` · ${escapeHtml(item.paymentMethod)}` : ''} ${item.quantity ? `· ${item.quantity} pièce(s)` : ''}${item.debtAmount ? ` · Dette initiale : ${money(item.debtAmount)}` : ''}${item.dueDate ? ` · Échéance : ${dateLabel(item.dueDate)}` : ''}</span></div>`).join('') : '<p class="subtle" style="font-size:12px">Aucun mouvement enregistré.</p>';
			openModal(customerFullName(customer), 'Informations et historique du client.', `<div class="form-grid"><div><p class="eyebrow">Coordonnées</p><p style="font-size:12px;line-height:1.9">${escapeHtml(customer.phone)}<br>${escapeHtml(customer.address || 'Adresse non renseignée')}<br>${escapeHtml(customer.function || 'Fonction non renseignée')}<br>${escapeHtml(customer.department || 'Département non renseigné')}<br>${escapeHtml(customer.location)}</p></div><div><p class="eyebrow">Compte client</p><strong style="font:500 24px Georgia,serif">${money(Math.max(0, customerDebt(customer.id)))}</strong><p class="subtle" style="font-size:11px">Dette restante</p>${customerDebt(customer.id) > 0 ? `<button class="btn secondary small" data-action="pay-debt" data-id="${customer.id}">＋ Enregistrer un règlement</button>` : ''}${isOwner() ? `<button class="btn secondary small" data-action="print-customer-debt" data-id="${customer.id}">↓ Imprimer l’état</button>` : ''}</div></div><p class="eyebrow" style="margin-top:20px">Historique des mouvements</p><div class="history-list">${history}</div>`);
		}
		function debtMovementInfo(movementId) {
			const movement = database.movements.find(item => item.id === movementId && ['debt-addition', 'debt-payment'].includes(item.type));
			if (!movement) { showToast('Ce mouvement de dette est introuvable.'); return; }
			openModal(movement.type === 'debt-payment' ? 'Détail du règlement' : 'Détail de la dette', movement.customerName || 'Client', `<div class="history-list"><div class="history-item"><strong>Date</strong><br><span>${dateLabel(movement.date)}</span></div><div class="history-item"><strong>Motif</strong><br><span>${escapeHtml(movement.description || (movement.type === 'debt-payment' ? 'Règlement de dette' : 'Dette ajoutée'))}</span></div><div class="history-item"><strong>Montant</strong><br><span>${money(movement.total)}</span></div>${movement.paymentMethod ? `<div class="history-item"><strong>Mode de paiement</strong><br><span>${escapeHtml(movement.paymentMethod)}</span></div>` : ''}${movement.dueDate ? `<div class="history-item"><strong>Échéance</strong><br><span>${dateLabel(movement.dueDate)}</span></div>` : ''}<div class="history-item"><strong>Boutique</strong><br><span>${escapeHtml(movement.location || '—')}</span></div></div>`);
		}
		function editDebtMovement(movementId) {
			if (!isOwner()) { showToast('La modification des dettes est réservée à Maman Nathalie.'); return; }
			const movement = database.movements.find(item => item.id === movementId && ['debt-addition', 'debt-payment'].includes(item.type));
			if (!movement) { showToast('Ce mouvement de dette est introuvable.'); return; }
			const isPayment = movement.type === 'debt-payment';
			openModal(isPayment ? 'Modifier le règlement' : 'Modifier la dette', movement.customerName || 'Client', `<form id="editDebtMovementForm"><div class="form-grid"><div class="field"><label>Montant ($) *</label><input name="amount" type="number" min="1" step="1" value="${Number(movement.total) || 0}" required></div><div class="field"><label>Date *</label><input name="date" type="date" value="${escapeHtml(movement.date || today())}" required></div>${isPayment ? `<div class="field full"><label>Mode de paiement *</label><select name="paymentMethod" required><option value="Banque"${movement.paymentMethod === 'Banque' ? ' selected' : ''}>Banque</option><option value="Espèces / Cash"${movement.paymentMethod === 'Espèces / Cash' ? ' selected' : ''}>Espèces / Cash</option><option value="Mobile"${movement.paymentMethod === 'Mobile' ? ' selected' : ''}>Mobile</option></select></div>` : `<div class="field full"><label>Motif *</label><input name="description" value="${escapeHtml(movement.description || '')}" required></div><div class="field full"><label>Date prévue de régularisation</label><input name="dueDate" type="date" value="${escapeHtml(movement.dueDate || '')}"></div>`}</div><div class="form-actions"><button type="button" class="btn secondary" data-close>Annuler</button><button type="submit" class="btn">Enregistrer les modifications</button></div></form>`);
			document.getElementById('editDebtMovementForm').addEventListener('submit', async event => {
				event.preventDefault();
				const data = Object.fromEntries(new FormData(event.currentTarget));
				const amount = Number(data.amount);
				if (!Number.isFinite(amount) || amount <= 0) { showToast('Saisissez un montant valide.'); return; }
				if (isPayment) {
					const debts = database.movements.filter(item => ['sale', 'debt-addition'].includes(item.type) && item.customerId === movement.customerId).reduce((sum, item) => sum + (Number(item.debtAmount) || 0), 0);
					const otherPayments = database.movements.filter(item => item.type === 'debt-payment' && item.customerId === movement.customerId && item.id !== movement.id).reduce((sum, item) => sum + Number(item.total || 0), 0);
					if (amount > debts - otherPayments) { showToast('Le montant dépasse le solde de dette disponible.'); return; }
					Object.assign(movement, { total: amount, date: data.date, paymentMethod: data.paymentMethod });
				} else {
					const otherDebts = database.movements.filter(item => ['sale', 'debt-addition'].includes(item.type) && item.customerId === movement.customerId && item.id !== movement.id).reduce((sum, item) => sum + (Number(item.debtAmount) || 0), 0);
					const payments = database.movements.filter(item => item.type === 'debt-payment' && item.customerId === movement.customerId).reduce((sum, item) => sum + Number(item.total || 0), 0);
					if (otherDebts + amount < payments) { showToast('La modification rendrait les règlements supérieurs à la dette du client.'); return; }
					Object.assign(movement, { total: amount, debtAmount: amount, date: data.date, description: String(data.description || '').trim(), dueDate: data.dueDate || '' });
				}
				addNotification(isPayment ? 'Règlement modifié' : 'Dette modifiée', `${movement.customerName} · ${money(amount)}`, movement.location);
				await persistTableChange(isPayment ? 'Règlement modifié.' : 'Dette modifiée.', { closeDialog: true });
			});
		}
		async function deleteDebtMovement(movementId) {
			if (!isOwner()) { showToast('La suppression des dettes est réservée à Maman Nathalie.'); return; }
			const index = database.movements.findIndex(item => item.id === movementId && ['debt-addition', 'debt-payment'].includes(item.type));
			if (index < 0) { showToast('Ce mouvement de dette est introuvable.'); return; }
			const movement = database.movements[index];
			if (!window.confirm(`Supprimer ce ${movement.type === 'debt-payment' ? 'règlement' : 'montant de dette'} de ${money(movement.total)} pour ${movement.customerName} ?`)) return;
			if (movement.type === 'debt-addition') {
				const otherDebts = database.movements.filter(item => ['sale', 'debt-addition'].includes(item.type) && item.customerId === movement.customerId && item.id !== movement.id).reduce((sum, item) => sum + (Number(item.debtAmount) || 0), 0);
				const payments = database.movements.filter(item => item.type === 'debt-payment' && item.customerId === movement.customerId).reduce((sum, item) => sum + Number(item.total || 0), 0);
				if (otherDebts < payments) { showToast('Suppression impossible : les règlements dépasseraient la dette restante.'); return; }
			}
			database.movements.splice(index, 1);
			addNotification(movement.type === 'debt-payment' ? 'Règlement supprimé' : 'Dette supprimée', `${movement.customerName} · ${money(movement.total)}`, movement.location);
			await persistTableChange('Mouvement de dette supprimé.', { closeDialog: document.getElementById('modal').open });
		}
		function payDebt(customerId) {
			const customer = database.customers.find(item => item.id === customerId); if (!customer) return;
			const balance = Math.max(0, customerDebt(customerId));
			openModal('Règlement de dette', `${customerFullName(customer)} · reste dû : ${money(balance)}`, `<form id="paymentForm"><div class="form-grid"><div class="field"><label>Montant reçu ($) *</label><input name="amount" type="number" min="1" max="${balance}" required></div><div class="field"><label>Date du règlement</label><input name="date" type="date" value="${today()}" required></div><div class="field full"><label>Mode de paiement *</label><select name="paymentMethod" required><option value="Banque">Banque</option><option value="Espèces / Cash" selected>Espèces / Cash</option><option value="Mobile">Mobile</option></select></div><div class="field full"><label>Boutique</label><select name="location">${locationOptions(customer.location)}</select></div></div><div class="form-actions"><button type="button" class="btn secondary" data-close>Annuler</button><button type="submit" class="btn">Enregistrer le règlement</button></div></form>`);
			document.getElementById('paymentForm').addEventListener('submit', async event => {
				event.preventDefault(); const data = Object.fromEntries(new FormData(event.currentTarget)); const amount = Number(data.amount);
				if (amount <= 0 || amount > balance) { showToast('Le montant dépasse le solde de la dette.'); return; }
				database.movements.push({ id: id('M'), type: 'debt-payment', date: data.date, createdAt: Date.now(), createdBy: activeAuthUser.uid, customerId: customer.id, customerName: customerFullName(customer), total: amount, quantity: 0, paymentMethod: data.paymentMethod, location: data.location });
				addNotification('Règlement enregistré', `${customerFullName(customer)} · ${money(amount)}`, data.location);
				await persistTableChange('Règlement enregistré.', { closeDialog: true });
			});
		}
		function exportReport(period, selection = {}) {
			const titles = { day: 'journalier', week: 'hebdomadaire', month: 'mensuel', year: 'annuel' };
			const rows = reportRows(period, selection);
			const { endKey } = reportDateRange(period, selection);
			const receiptsTotal = rows.reduce((sum, item) => {
				if (item.type === 'sale') return sum + Number(item.paidAmount || 0);
				if (item.type === 'debt-payment') return sum + Number(item.total || 0);
				return sum;
			}, 0);
			const expensesTotal = rows.filter(item => item.type === 'expense').reduce((sum, item) => sum + Number(item.total || 0), 0);
			const debtByCustomer = new Map();
			visibleItems(database.movements).filter(item => item.date <= endKey).forEach(item => {
				if (!item.customerId) return;
				const balance = debtByCustomer.get(item.customerId) || 0;
				if (item.type === 'sale' || item.type === 'debt-addition') debtByCustomer.set(item.customerId, balance + Number(item.debtAmount || 0));
				else if (item.type === 'debt-payment') debtByCustomer.set(item.customerId, balance - Number(item.total || 0));
			});
			const debtTotal = [...debtByCustomer.values()].reduce((sum, balance) => sum + Math.max(0, balance), 0);
			const overallBalance = receiptsTotal - expensesTotal;
			const periodTag = period === 'month' ? selection.month || today().slice(0, 7) : period === 'year' ? selection.year || today().slice(0, 4) : period === 'week' ? `debut-${selection.weekStart ?? 1}` : today();
			let periodLabel;
			if (period === 'day') periodLabel = dateLabel(today());
			else if (period === 'week') {
				const now = new Date();
				const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
				const startDay = Number(selection.weekStart ?? 1);
				start.setDate(start.getDate() - ((start.getDay() - startDay + 7) % 7));
				const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 6);
				periodLabel = `Du ${dateLabel(dateKey(start))} au ${dateLabel(dateKey(end))}`;
			} else if (period === 'month') periodLabel = new Intl.DateTimeFormat('fr-FR', { month: 'long', year: 'numeric' }).format(new Date(`${periodTag}-01T00:00:00`));
			else periodLabel = `Année ${periodTag}`;
			const reportTitle = `Rapport ${titles[period]}`;
			const tableRows = rows.length ? rows.map(item => `<tr><td>${escapeHtml(item.id || '—')}</td><td>${escapeHtml(dateLabel(item.date))}</td><td>${escapeHtml(movementLabel(item.type))}</td><td>${escapeHtml(item.productName || item.customerName || '—')}</td><td>${escapeHtml(item.category || '—')}</td><td>${Number(item.quantity) || 0}</td><td>${money(item.unitPrice)}</td><td>${money(item.total)}</td><td>${money(item.paidAmount)}</td><td>${money(item.debtAmount)}</td><td>${money(item.profit)}</td><td>${escapeHtml(item.supplier || '—')}</td><td>${escapeHtml(item.location || '—')}</td></tr>`).join('') : '<tr><td colspan="13" class="empty">Aucun mouvement pour cette période.</td></tr>';
			const printWindow = window.open('', '_blank');
			if (!printWindow) { showToast('La fenêtre du rapport a été bloquée. Autorisez les fenêtres contextuelles puis réessayez.'); return; }
			printWindow.document.write(`<!DOCTYPE html><html lang="fr"><head><meta charset="UTF-8"><title>JJM SHOP - ${escapeHtml(reportTitle)} - ${escapeHtml(periodTag)}</title><style>
				@page { size: landscape; margin: 12mm; }
				* { box-sizing: border-box; }
				body { margin: 0; color: #202c29; font: 10px "Segoe UI", Arial, sans-serif; }
				h1 { margin: 0 0 5px; font: 22px Georgia, serif; }
				p { margin: 0 0 16px; color: #58635a; }
				.summary { margin-bottom: 12px; display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 7px; }
				.summary div { padding: 8px; border: 1px solid #dfe5df; border-radius: 4px; background: #f7f9f5; }
				.summary strong { display: block; margin-top: 4px; font-size: 13px; }
				table { width: 100%; border-collapse: collapse; }
				th, td { padding: 6px 5px; border: 1px solid #dfe5df; text-align: left; }
				th { background: #edf3e8; font-size: 8px; text-transform: uppercase; }
				td { font-size: 8px; }
				thead { display: table-header-group; }
				tr { break-inside: avoid; }
				.empty { padding: 18px; text-align: center; }
			</style></head><body><h1>GESTION JJM SHOP — ${escapeHtml(reportTitle)}</h1><p>Période : ${escapeHtml(periodLabel)} · Boutique : ${escapeHtml(branchScope() || 'Toutes les boutiques')} · Profil : ${escapeHtml(activeUser || '')}</p><div class="summary"><div>${rows.length} mouvement(s) enregistré(s)</div><div>Solde total (encaissements − dépenses)<strong>${money(overallBalance)}</strong></div><div>Solde des dettes à la fin de la période<strong>${money(debtTotal)}</strong></div><div>Solde des dépenses pour la période<strong>${money(expensesTotal)}</strong></div></div><table><thead><tr><th>ID</th><th>Date</th><th>Type</th><th>Article ou client</th><th>Catégorie</th><th>Quantité</th><th>Prix unitaire</th><th>Total</th><th>Montant payé</th><th>Dette</th><th>Bénéfice</th><th>Fournisseur</th><th>Boutique</th></tr></thead><tbody>${tableRows}</tbody></table><script>window.onload = () => { window.focus(); window.print(); };<\/script></body></html>`);
			printWindow.document.close();
			showToast('Dans la fenêtre d’impression, choisissez « Enregistrer au format PDF ».');
		}
		function updateList(targetId) {
			const target = document.getElementById(targetId);
			if (!target) return;
			const search = document.querySelector(`[data-list-search="${targetId}"]`);
			const sort = document.querySelector(`[data-list-sort="${targetId}"]`);
			const query = search?.value.toLocaleLowerCase('fr').trim() || '';
			const items = Array.from(target.children);
			items.forEach((item, index) => {
				if (item.dataset.originalIndex === undefined) item.dataset.originalIndex = String(index);
				item.style.display = !query || item.textContent.toLocaleLowerCase('fr').includes(query) ? '' : 'none';
			});
			const sortMode = sort?.value;
			if (!sortMode) {
				items.sort((a, b) => Number(a.dataset.originalIndex) - Number(b.dataset.originalIndex));
			} else if (sortMode === 'name') {
				items.sort((a, b) => (a.dataset.sortName || '').localeCompare(b.dataset.sortName || '', 'fr', { sensitivity: 'base' }));
			} else if (sortMode === 'stock-asc' || sortMode === 'stock-desc') {
				const direction = sortMode === 'stock-asc' ? 1 : -1;
				items.sort((a, b) => direction * ((Number(a.dataset.sortStock) || 0) - (Number(b.dataset.sortStock) || 0)));
			} else {
				const direction = sortMode === 'amount-asc' ? 1 : -1;
				items.sort((a, b) => direction * ((Number(a.dataset.sortAmount) || 0) - (Number(b.dataset.sortAmount) || 0)));
			}
			items.forEach(item => target.appendChild(item));
		}
		updateClock();
		setInterval(updateClock, 1000);
		document.getElementById('loginForm').addEventListener('submit', login);
		document.getElementById('logoutBtn').addEventListener('click', logout);
		document.getElementById('welcomeClose').addEventListener('click', () => {
			clearTimeout(welcomeTimer);
			document.getElementById('welcomeOverlay').classList.add('hidden');
		});
		document.getElementById('nav').addEventListener('click', event => { const button = event.target.closest('[data-page]'); if (button) setPage(button.dataset.page); });
		document.getElementById('mobileBottomNav').addEventListener('click', event => {
			const button = event.target.closest('[data-page], [data-action="mobile-menu"]');
			if (!button) return;
			if (button.dataset.page) setPage(button.dataset.page);
			else document.getElementById('app').classList.toggle('sidebar-open');
		});
		document.getElementById('sidebarScrim').addEventListener('click', () => document.getElementById('app').classList.remove('sidebar-open'));
		document.querySelector('.topbar').addEventListener('click', event => {
			if (event.target.closest('[data-action="notifications"]')) openNotifications();
			if (event.target.closest('[data-action="sync-retry"]')) {
				syncBlocked = false;
				void syncPendingWorkspaceChanges();
			}
		});
		document.getElementById('content').addEventListener('click', event => {
			const button = event.target.closest('[data-action], [data-page]'); if (!button) return;
			if (button.dataset.page) { setPage(button.dataset.page); return; }
			const { action, id: itemId, period } = button.dataset;
			if (action === 'sync-retry') {
				syncBlocked = false;
				void syncPendingWorkspaceChanges();
				return;
			}
			if (RESTRICTED_ACTIONS.has(action) && !isAdmin()) {
				showToast('Votre profil employé est en consultation seule.');
				return;
			}
			if (action === 'toggle-team-member') { void toggleTeamMember(itemId); return; }
			if (action === 'reset-team-password') { void resetTeamMemberPassword(itemId); return; }
			if (action === 'product') productForm();
			if (action === 'product-photo') {
				const product = database.products.find(item => item.id === itemId);
				if (product?.photo && product.photo.startsWith('data:image/')) {
					openModal(product.name, 'Photo de l’article', `<img class="product-photo-large" src="${escapeHtml(product.photo)}" alt="Photo agrandie de ${escapeHtml(product.name)}">`);
					document.getElementById('modal').classList.add('photo-modal');
				}
			}
			if (action === 'edit-product') {
				const product = database.products.find(item => item.id === itemId);
				if (product) productForm(product);
				else showToast('Cet article est introuvable.');
			}
			if (action === 'product-info') productInfo(itemId);
			if (action === 'delete-product') void deleteProduct(itemId);
			if (action === 'customer') customerForm();
			if (action === 'edit-regulation') editRegulations();
			if (action === 'edit-customer') {
				const customer = database.customers.find(item => item.id === itemId);
				if (customer) customerForm(customer);
				else showToast('Ce client est introuvable.');
			}
			if (action === 'delete-customer') void deleteCustomer(itemId);
			if (action === 'add-debt') addCustomerDebt();
			if (action === 'expense') expenseForm();
			if (action === 'add-department') departmentForm();
			if (action === 'edit-department') departmentForm(Number(button.dataset.index));
			if (action === 'delete-department') deleteDepartment(Number(button.dataset.index));
			if (action === 'add-category') categoryForm();
			if (action === 'edit-category') categoryForm(Number(button.dataset.index));
			if (action === 'delete-category') void deleteCategory(Number(button.dataset.index));
			if (action === 'edit-expense') {
				if (!isOwner()) { showToast('Seule Maman Nathalie peut modifier une dépense.'); return; }
				const expense = database.expenses.find(item => item.id === itemId);
				if (!expense) { showToast('Cette dépense est introuvable.'); return; }
				expenseForm(expense);
			}
			if (action === 'expense-info') expenseInfo(itemId);
			if (action === 'delete-expense') void deleteExpense(itemId);
			if (action === 'sale') saleForm();
			if (action === 'purchase') purchaseForm();
			if (action === 'purchase-info') purchaseInfo(itemId);
			if (action === 'edit-purchase') editPurchase(itemId);
			if (action === 'delete-purchase') void deletePurchase(itemId);
			if (action === 'customer-info') customerInfo(itemId);
			if (action === 'pay-debt') payDebt(itemId);
			if (action === 'print-customer-debt') printCustomerDebt(itemId);
			if (action === 'edit-sale') editSale(itemId);
			if (action === 'sale-history') saleHistory(itemId);
			if (action === 'delete-sale') deleteSale(itemId);
			if (action === 'debt-movement-info') debtMovementInfo(itemId);
			if (action === 'edit-debt-movement') editDebtMovement(itemId);
			if (action === 'delete-debt-movement') void deleteDebtMovement(itemId);
			if (action === 'print-sale') printSaleInvoice(itemId);
			if (action === 'print-products') printProducts();
			if (action === 'print-expenses') printExpenses();
			if (action === 'print-dashboard') printDashboard();
			if (action === 'print-sales') printSales();
			if (action === 'print-purchases') printPurchases();
			if (action === 'print-profits') printProfits();
			if (action === 'print-customers') printCustomers();
			if (action === 'print-debts') printDebts();
			if (action === 'print-reminders') printReminders();
			if (action === 'show-debtors') document.getElementById('debtorsPanel')?.scrollIntoView({ behavior: 'smooth' });
			if (action === 'export') exportReport(period, reportSelection());
			if (action === 'report-history') reportHistory(button.dataset.history);
		});
		document.getElementById('modal').addEventListener('click', event => {
			const button = event.target.closest('[data-action]');
			if (button?.dataset.action === 'install-app') {
				void installApplication().catch(error => {
					console.error('Impossible de lancer l’installation.', error);
					displayToast('L’installation n’a pas pu démarrer. Réessayez depuis le menu de votre navigateur.');
				});
				return;
			}
			if (button && RESTRICTED_ACTIONS.has(button.dataset.action) && !isAdmin()) {
				showToast('Votre profil employé est en consultation seule.');
				return;
			}
			if (button?.dataset.action === 'pay-debt') payDebt(button.dataset.id);
			if (button?.dataset.action === 'delete-notification') deleteNotification(button.dataset.id);
			if (button?.dataset.action === 'product-info') productInfo(button.dataset.id);
			if (button?.dataset.action === 'expense-info') expenseInfo(button.dataset.id);
			if (button?.dataset.action === 'purchase-info') purchaseInfo(button.dataset.id);
			if (button?.dataset.action === 'sale-history') saleHistory(button.dataset.id);
			if (button?.dataset.action === 'print-sale') printSaleInvoice(button.dataset.id);
			if (button?.dataset.action === 'debt-movement-info') debtMovementInfo(button.dataset.id);
			if (button?.dataset.action === 'edit-sale') editSale(button.dataset.id);
			if (button?.dataset.action === 'delete-sale') void deleteSale(button.dataset.id);
			if (button?.dataset.action === 'edit-expense') {
				const expense = database.expenses.find(item => item.id === button.dataset.id);
				if (expense) expenseForm(expense);
				else showToast('Cette dépense est introuvable.');
			}
			if (button?.dataset.action === 'delete-expense') void deleteExpense(button.dataset.id);
			if (button?.dataset.action === 'edit-purchase') editPurchase(button.dataset.id);
			if (button?.dataset.action === 'delete-purchase') void deletePurchase(button.dataset.id);
			if (button?.dataset.action === 'edit-debt-movement') editDebtMovement(button.dataset.id);
			if (button?.dataset.action === 'delete-debt-movement') void deleteDebtMovement(button.dataset.id);
			if (event.target.closest('[data-close]')) closeModal();
		});
		document.getElementById('modal').addEventListener('close', stopScanner);
		document.getElementById('content').addEventListener('input', event => {
			const search = event.target.closest('[data-list-search]');
			if (search) updateList(search.dataset.listSearch);
		});
		document.getElementById('content').addEventListener('change', event => {
			if (['reportMonth', 'reportYear', 'reportWeekDay'].includes(event.target.id)) renderPage();
			const sort = event.target.closest('[data-list-sort]');
			if (sort) updateList(sort.dataset.listSort);
			if (event.target.id === 'productCategoryFilter') {
				sessionStorage.setItem('jjm-shop-category-filter', event.target.value);
				renderPage();
			}
		});
		onAuthStateChanged(auth, user => {
			if (loginAttemptInProgress) return;
			if (!user) {
				clearAppSession();
				return;
			}
			if (activeAuthUser?.uid === user.uid) return;
			void restoreFirebaseSession(user);
		});
		window.addEventListener('online', () => {
			updateSyncStatus('Connexion rétablie');
			syncBlocked = false;
			if (auth.currentUser && document.getElementById('app').style.display !== 'block') {
				void restoreFirebaseSession(auth.currentUser);
				return;
			}
			if (pendingWorkspaceChanges.length) void syncPendingWorkspaceChanges();
			else updateSyncStatus();
		});
		window.addEventListener('offline', () => updateSyncStatus());
		window.addEventListener('beforeinstallprompt', event => {
			event.preventDefault();
			deferredInstallPrompt = event;
			maybeShowInstallPrompt();
		});
		window.addEventListener('appinstalled', () => {
			localStorage.setItem('jjm-shop-installed', 'true');
			deferredInstallPrompt = null;
			if (document.getElementById('modal').open) closeModal();
		});
		if ('serviceWorker' in navigator) {
			void navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`).catch(error => {
				console.error('Le service worker n’a pas pu être installé.', error);
			});
		}
	