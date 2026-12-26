# Déployer JJM SHOP

L’application doit être construite par Vite avant publication. Ne configurez pas GitHub Pages pour publier directement la branche `main` depuis la racine du dépôt.

## GitHub Pages

1. Dans **Settings → Secrets and variables → Actions**, ajoutez les six secrets Firebase suivants à partir de la configuration Web de Firebase : `VITE_FIREBASE_API_KEY`, `VITE_FIREBASE_AUTH_DOMAIN`, `VITE_FIREBASE_PROJECT_ID`, `VITE_FIREBASE_STORAGE_BUCKET`, `VITE_FIREBASE_MESSAGING_SENDER_ID` et `VITE_FIREBASE_APP_ID`.
2. Dans **Settings → Pages**, choisissez **GitHub Actions** comme source de publication.
3. Envoyez les changements sur `main`. Le workflow `.github/workflows/deploy-pages.yml` construit et publie le dossier `dist` à l’adresse GitHub Pages du projet.

Si un secret requis manque, le workflow s’arrête en indiquant le nom de la variable à configurer.

## Vercel

Importez le dépôt et utilisez la commande de build `npm run build` et le dossier de sortie `dist` (définis dans `vercel.json`). Dans **Project Settings → Environment Variables**, ajoutez les mêmes six variables Firebase pour les environnements utilisés, puis redéployez.

Le fichier `.env.local` déjà présent sur votre ordinateur contient les valeurs locales et est ignoré par Git. Vous pouvez l’envoyer directement à Vercel avec le CLI, sans afficher les valeurs dans le terminal :

```powershell
npx.cmd vercel@latest login
npx.cmd vercel@latest link
npx.cmd vercel@latest env set --file .env.local --environment production,preview,development
npx.cmd vercel@latest env list
```

Choisissez le projet lié à `gestion-jjm` pendant `vercel link`. La commande `env set` nécessite une version récente du CLI; `@latest` l’utilise. Après avoir configuré les variables, Vercel redéploie automatiquement après un push Git connecté. Sinon, lancez `npx.cmd vercel@latest --prod`.

Ne publiez jamais `.env.local` dans Git. Si la configuration Firebase manque, l’application affiche un message de disponibilité au lieu d’une page vide.

## Envoyer les changements sur GitHub

Depuis la racine du projet, vérifiez d’abord que le remote pointe vers le dépôt `KEVIN-BISIMWA/GESTION-JJM`. Ces commandes ajoutent uniquement les changements de déploiement, sans inclure les captures d’écran, `.vscode` ou `.env.local` :

```powershell
git add .github/workflows/deploy-pages.yml DEPLOYMENT.md bootstrap.js vercel.json vite.config.js index.html public/sw.js script.js style.css
git diff --cached --check
git status
git commit -m "Fix GitHub Pages and Vercel deployments"
git push origin main
```

Après le push, vérifiez le résultat dans **GitHub → Actions**. Pour GitHub Pages, la source doit être **GitHub Actions** dans **Settings → Pages**.
