# Gastos

App de gastos personales. HTML/CSS/JS vanilla en `public/`, un Cloudflare Worker (`worker.js`) que sincroniza un JSON en un repo de GitHub **privado**.

## Puesta en marcha

1. Crear un repo privado para los **datos** (por ejemplo `joaqu-coder/gastos-datos`) y poner su nombre en `GITHUB_REPO` de `wrangler.toml`.
2. Crear un token de GitHub con permiso de contenido (lectura y escritura) solo sobre ese repo.
3. En Cloudflare, en *Runtime variables and secrets* (no en *Builds*), cargar:
   - `GITHUB_TOKEN` (secret)
   - `APP_CLAVE` (secret, clave compartida por todos los dispositivos)
4. Hacer push a `main`: Workers Builds ejecuta `npx wrangler deploy`. Cada merge a `main` es un deploy.
5. Verificar `GET /api/health` → `tiene_github_token: true`, `auth_activa: true`.
6. En la app, menú ⋮ → *Importar copia JSON…* para cargar datos existentes (formato `gastos/2` o `gastos/3`).

Los datos personales **no** van en este repo ni en `public/`.

## Tests

```bash
npm install            # solo para wrangler, opcional
npm test               # ids, lógica de montos/fusión y Worker contra GitHub simulado
```

## Protocolo de sincronización

- Caché local (`localStorage`) y cola de pendientes: la pantalla responde al instante.
- Al sincronizar: leer el remoto, fusionar **por registro** contra la última base común, subir con `_baseSha`. Si el servidor cambió, responde 409 y se vuelve a leer.
- Montos en centavos enteros; fechas locales; todo dato pasa por `esc()`.

## Pendiente

- Íconos PWA (`icon-192.png`, `icon-512.png`) y registro de la lista de precarga.
- Escritura por Git Data para archivos de más de 900 KB (hoy responde 413).
- Tests de UI con Playwright (`npm run test:ui`).
