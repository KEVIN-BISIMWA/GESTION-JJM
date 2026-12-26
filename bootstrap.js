import('./script.js').catch(error => {
	console.error('Impossible de démarrer l’application.', error);
	document.body.classList.remove('auth-pending');
	document.getElementById('loginScreen').style.display = 'grid';
	document.getElementById('startupError').classList.remove('hidden');
	document.querySelectorAll('#loginForm input, #loginForm select, #loginForm button').forEach(control => {
		control.disabled = true;
	});
});
