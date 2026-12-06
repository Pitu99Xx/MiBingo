# MiBingo

Bingo de 90 bolas contra rivales de la casa, como app web sobre Firebase.

- **Web de pruebas:** https://mibingoapp.web.app
- **Boceto original:** `boceto/index.html`

## Cómo está hecho

- React + TypeScript con Vite (`src/`).
- Firebase Authentication (Google y correo con verificación) y Firestore (`firestore.rules`).
- El motor de la partida (`src/game/engine.ts`) corre en el navegador; la partida en pausa se guarda en `users/{uid}/saved/current`.
- **Modo online** (`functions/`): una función callable `mesa` (Madrid) hace de crupier: crea mesas con código, reparte cartones sin repetir, saca las bolas, mueve a los bots, comprueba lo cantado y paga las fichas. Los móviles leen `rooms/{código}` y llaman a la función cuando toca la siguiente bola.
- Cada push a `main` o a la rama de desarrollo publica la web, las reglas y la función (`.github/workflows/deploy.yml`), usando el secreto `FIREBASE_SERVICE_ACCOUNT`.

## Desarrollo

```bash
npm install
npm run dev      # http://localhost:5173 (app real)
                 # http://localhost:5173/demo.html?v=game|home|result|bankrupt (pantallas sin Firebase)
npm run build
```

Probar el modo online en local con los emuladores (necesita Java):

```bash
echo "MIBINGO_FAST=1" > functions/.env.local   # opcional: partidas 10 veces más rápidas
npm --prefix functions run build
npx firebase-tools emulators:start --only auth,firestore,functions
npm run dev                                       # abre http://localhost:5173/?emu
```
