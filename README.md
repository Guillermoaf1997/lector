# Mi Biblioteca — lector EPUB personal (v2)

- **Repo público `lector`** → el contenido de esta carpeta **excepto** `para-mis-libros/`.
- **Repo privado `mis-libros`** → tus EPUB + lo que hay en `para-mis-libros/` (generador de portadas).

## Actualizar desde la v1
1. En `lector`: sube y sustituye `index.html`, `app.js`, `sw.js` y `README.md`.
2. En `mis-libros`: sube la carpeta `.github` y la carpeta `tools` (ver abajo).
3. En cada dispositivo, recarga la web una o dos veces para que coja la versión nueva.

## Portadas de todos los libros (GitHub Actions)
Al subir EPUB a `mis-libros`, GitHub genera solo `library.json` (título, autor, sinopsis) y las miniaturas en `covers/`.
1. Sube a `mis-libros` las carpetas `.github/workflows/portadas.yml` y `tools/generar_biblioteca.py`
   (la web de GitHub a veces oculta las carpetas que empiezan por punto: si no te deja, crea el archivo a mano con
   *Add file → Create new file* y escribe como nombre `.github/workflows/portadas.yml`, pegando el contenido).
2. Pestaña **Actions** → *Generar portadas y catálogo* → **Run workflow** (la primera vez, para procesar los libros que ya tienes).
3. A partir de ahí se ejecuta solo cada vez que subes libros. Tarda 1–3 minutos; luego pulsa ⟳ en la biblioteca.

## Novedades
- 🏷/🔖 **Marcadores** por página, sincronizados.
- **Subrayados en 4 colores con notas**: selecciona texto. 📑 lista todo y permite saltar, editar, borrar y **exportar a Markdown**.
- **Aa**: tamaño, letra (Georgia, Literata, Sans, OpenDyslexic), interlineado, márgenes, justificado, modo páginas/scroll.
- **Temas**: claro, sepia, oscuro y noche (negro puro, tono cálido).
- **Pantalla siempre encendida** mientras lees (desactivable en Aa).
- **Biblioteca**: ordenar por recientes/título/autor/progreso, filtrar por carpeta, pestaña "Sin empezar", vista cuadrícula o lista, búsqueda por autor.
- 📊 **Estadísticas**: minutos hoy/semana/mes, racha de días, gráfica de 30 días, libros terminados por año, páginas pasadas. Suma lo leído en todos tus dispositivos.

Teclado en PC: ← → para pasar página, **B** para marcador, **Esc** para cerrar paneles.
