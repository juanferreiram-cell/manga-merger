# Manga Merger

Página web sencilla que une **todos los capítulos de un manga en un solo archivo CBZ** para leerlo en
KOReader (Kindle, Kobo, Android…). Funciona entera en tu navegador: **tus archivos nunca se suben a
ningún sitio**. No hay servidor, ni cuentas, ni base de datos.

## Uso rápido

1. Abre la página (GitHub Pages) en Chrome, Edge, Firefox o Safari.
2. **Crear manga → Seleccionar carpeta** y elige la carpeta del manga (por ejemplo la de Mihon,
   `Mihon/downloads/<fuente>/Fairy Tail`). Se buscan en todas las subcarpetas:
   CBZ, ZIP, CBR, RAR y carpetas con imágenes.
3. Revisa la lista: capítulos ordenados (2 antes que 10, decimales como 10.5, prefijos de
   scanlator, especiales al final). Puedes desmarcar o mover capítulos con ↑ ↓.
4. Escribe el nombre del manga y, si quieres, elige una **portada** (JPG, PNG o WebP). Se añade
   una sola vez como primera imagen, sin modificarla. Sin portada, la primera página hace de portada.
5. Pulsa **Generar un CBZ**. Al terminar se verifica el archivo (número de páginas, orden y CRC de
   cada imagen) y se descarga.

Las imágenes se copian **byte a byte**, sin recomprimir ni convertir, con nombres `000001.jpg`,
`000002.png`… (la portada es `000000.ext`). Los archivos originales no se modifican.

## En PC (Windows)

- Copia la carpeta del manga desde el móvil al PC (o usa la que ya tengas) y usa **Seleccionar carpeta**.
- En Chrome/Edge aparece la opción **Guardar directamente en el disco**: el CBZ se escribe mientras se
  genera, usa muy poca memoria y es la mejor opción para series de cientos de capítulos.

## En Android y Mihon

- Esta página **no puede abrir la carpeta privada de Mihon por sí sola**: tienes que elegir tú los archivos.
  Mihon guarda las descargas en la ubicación de almacenamiento que configuraste
  (normalmente `Mihon/downloads/<fuente>/<manga>/`).
- Si tu navegador deja elegir una carpeta, usa **Seleccionar carpeta**. Algunos navegadores móviles
  solo permiten archivos sueltos; en ese caso:
  - comprime la carpeta del manga en un ZIP con tu gestor de archivos y usa **Importar ZIP de la carpeta**, o
  - entra en la carpeta y marca todos los CBZ con **Seleccionar archivos**.
- En el móvil el CBZ se prepara completo antes de descargarse, así que los mangas muy grandes pueden
  quedarse sin memoria o espacio. Para eso existe **Generar por partes**.

## Mangas muy grandes: Generar por partes

Abre **Generar por partes**, elige un tamaño máximo (250 MB – 2 GB) y genera las partes:
`Fairy Tail - Parte 001.cbz`, `Parte 002.cbz`… Cada parte es un CBZ válido que se puede leer por
separado, con capítulos completos; la portada va solo en la parte 1. Cada parte lleva un pequeño
manifiesto (`mangamerger-part.json`, no es una imagen y KOReader lo ignora).

Genera todas las partes en la misma sesión y sin cambiar la lista: si cambias algo, las partes
nuevas no se podrán unir con las anteriores (la página te avisa).

**Aviso del Kindle:** la memoria del Kindle usa FAT32 y **no admite archivos de más de 4 GB**. Si el
manga completo supera ese tamaño, quédate con las partes.

## Unir partes

En **Unir partes** selecciona todas las partes (o su carpeta). Se comprueba que son del mismo manga,
que no falta ni sobra ninguna y que cada página coincide con el manifiesto; después se crea un único
CBZ idéntico al que se habría generado directamente, sin portada duplicada ni recompresión.

Unir partes produce un archivo tan grande como el manga entero: **si tu móvil no pudo con el archivo
completo, puede que tampoco pueda unir las partes**. En ese caso abre esta misma página en un PC con
Chrome o Edge, o conserva las partes, que se leen bien por separado.

## Formatos y límites

| Formato | Soporte |
|---|---|
| CBZ / ZIP (sin comprimir o Deflate, ZIP64) | Sí, lector propio |
| CBR / RAR 4 y RAR 5 | Sí, con [libarchive.js](https://github.com/nika-begiashvili/libarchivejs) 2.0.2 (WebAssembly, incluido en la página) |
| Carpetas con imágenes JPG, PNG, WebP, GIF, BMP, AVIF | Sí |
| RAR/ZIP con contraseña, RAR multivolumen, ZIP dividido, 7z/CB7 | No: se rechazan con un mensaje claro |

- Cada capítulo CBR/RAR se carga entero en memoria mientras se lee (límite: 1 GB por archivo).
- Se rechazan las rutas peligrosas (`../`), las entradas solapadas, los tamaños imposibles
  (posibles «bombas» de descompresión), las páginas de más de 256 MB, los CRC incorrectos y los
  archivos que no son imágenes. Un capítulo dañado se marca en rojo; nunca se omite en silencio.
- Las carpetas `_tmp` de Mihon (descargas a medias) y los capítulos duplicados con el mismo nombre se
  excluyen por defecto (puedes volver a incluirlos).
- Si hay dos capítulos con el mismo número (por ejemplo de dos scanlators) se avisa para que elijas.
- La cancelación detiene el proceso y no deja ningún archivo incompleto marcado como correcto.

## Privacidad

La página no hace ninguna petición de red con tus archivos: no hay analíticas, ni CDN, ni APIs. Todo
(incluido el lector RAR) se sirve desde el propio sitio y la política de seguridad (CSP) de la página
impide conectar con otros dominios.

## Desarrollo

Sitio estático: `index.html`, `css/`, `js/` (módulos ES, sin compilación) y `vendor/libarchive/`.

- `js/zip-read.js` / `js/zip-write.js`: lector y escritor ZIP propios (STORED, ZIP64).
- `js/sources.js`: detección de capítulos; `js/natsort.js`: orden natural; `js/build.js`: CBZ, partes y unión.
- `js/rar.js`: CBR/RAR mediante libarchive.js, con comprobación propia de la estructura del RAR.

Pruebas (solo para desarrollo, no forman parte de la web): `python tests/make_fixtures.py --large`
crea mangas **sintéticos** y `python tests/run_tests.py --browser chrome` abre la web en un navegador
real con Playwright y comprueba los CBZ con Python. Resultados: [tests/RESULTADOS.md](tests/RESULTADOS.md).
Para probar en local hace falta servir la carpeta por HTTP (los módulos y el lector RAR no funcionan con `file://`).

Licencia: MIT (ver `LICENSE`). Componentes de terceros: ver `THIRD_PARTY_NOTICES.md`.
