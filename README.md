# Mi Biblioteca — lector EPUB personal

Lector web (PWA) para leer tus EPUB desde el móvil, la tablet o el PC y seguir por donde lo dejaste.

- **Repo público `lector`** → solo este código, publicado con GitHub Pages.
- **Repo privado `mis-libros`** → tus EPUB (en carpetas si quieres) y `progress.json` con tu progreso (se crea solo).

## Puesta en marcha

1. **Repo privado de libros**: crea `mis-libros` como *Private* y sube tus `.epub` (por la web, arrastrando, o con GitHub Desktop). Puedes organizarlos en carpetas (`Novela/`, `Ensayo/Autor/`…).
2. **Token**: GitHub → Settings → Developer settings → Personal access tokens → **Fine-grained tokens** → *Generate new token*
   - Repository access: **Only select repositories** → `mis-libros`
   - Permissions → Repository → **Contents: Read and write**
   - Ponle caducidad larga (p. ej. 1 año) y copia el token.
3. **Repo del lector**: crea `lector` (público), sube estos archivos y activa Settings → Pages → *Deploy from a branch* → `main` / root.
4. Abre `https://TU-USUARIO.github.io/lector/`, rellena usuario, repo, rama y token. Repite en cada dispositivo (una sola vez).
5. En el móvil: menú del navegador → **Añadir a pantalla de inicio**.

## Cómo funciona
- Los libros se descargan al abrirlos y quedan guardados en el dispositivo (se pueden leer sin conexión).
- La posición se guarda al momento en el dispositivo y se sube a GitHub cada ~20 s y al salir del libro o cerrar la app. Al abrir un libro se trae la última posición de cualquier dispositivo.
- Navegación: tocar a izquierda/derecha o deslizar; toque en el centro oculta los menús; flechas en el PC.

## Límites
- Archivos de más de 100 MB no se pueden subir a GitHub. Repo recomendado < 1–2 GB; si crece, se pueden usar varios repos.
- El token se guarda en el navegador de cada dispositivo. Solo da acceso a `mis-libros`; si pierdes un dispositivo, revócalo en GitHub.
