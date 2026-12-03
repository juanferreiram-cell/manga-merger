# Resultados de las pruebas (2026-12-02)

Todas las pruebas usan **mangas sintéticos** generados por `tests/make_fixtures.py` (imágenes
creadas con Pillow; los CBR con WinRAR 6.22). Ningún manga real.

## Qué se ejecutó

Equipo: Windows 11, navegadores reales controlados con Playwright 1.59, web servida en `http://127.0.0.1`.

| Navegador | Resultado |
|---|---|
| Google Chrome 158 (escritorio) | 73/73 comprobaciones OK (incluida la serie grande) |
| Microsoft Edge 158 (escritorio) | 71/71 OK |
| Firefox 148 (compilación de Playwright) | 67/67 OK (sin la parte «guardar directamente», que Firefox no ofrece) |
| Chrome 158 contra el sitio publicado (`https://juanferreiram-cell.github.io/manga-merger/`) | 71/71 OK, incluido el lector CBR/RAR servido desde GitHub Pages |

Comprobaciones (los CBZ resultantes se verifican con `zipfile` de Python, comparando SHA-256 de cada imagen):

- Orden natural: 2 antes que 10, ceros a la izquierda, decimales (6.5), prefijo de scanlator
  (`GrupoB_Chapter 2`), Unicode (`Capítulo 7 ñandú`, `página 1.jpg`), especiales («Extra») al final,
  volúmenes que reinician la numeración.
- Árbol anidado tipo Mihon (`Mihon/downloads/Fuente (ES)/Serie Prueba/…`), título sugerido «Serie Prueba».
- Mezcla de CBZ comprimido (Deflate), CBZ sin comprimir, carpeta de imágenes, CBR RAR5, CBR RAR4,
  ZIP renombrado a .cbr, imágenes WebP en subcarpeta del CBZ; `ComicInfo.xml`, `Thumbs.db`, `.nomedia` ignorados;
  `cover.jpg` junto a los capítulos no se toma como capítulo; carpeta `_tmp` de Mihon excluida.
- Un solo CBZ: número de páginas, bytes idénticos y en orden, entradas STORED, sin duplicados, extensiones conservadas.
- Portada: primera entrada (`000000.png`), bytes idénticos, aparece una sola vez.
- Partes (5 partes): manifiesto en cada una, portada solo en la parte 1, concatenación == CBZ único.
- Unir partes (seleccionadas en orden inverso): resultado idéntico (nombres y bytes) al CBZ único, sin manifiesto.
- Rechazos al unir: parte que falta, parte duplicada, CBZ que no es una parte, parte con un byte alterado (CRC).
- Importar ZIP de la carpeta completa: mismo resultado que con la carpeta.
- Seleccionar archivos sueltos y reordenar con ↑ ↓.
- Archivos dañados o maliciosos: ruta `../` ignorada (se conserva la página buena), ZIP truncado, ZIP cifrado,
  basura con extensión .cbz, bomba de descompresión (300 MB de ceros), tamaño declarado falso,
  entradas solapadas, «imagen» que no es imagen, CRC alterado, RAR con contraseña (nombres cifrados y
  solo datos cifrados), RAR5 truncado, RAR4 truncado. Todos dan un mensaje claro y nunca una descarga.
- Cancelación a mitad de una generación grande: mensaje «cancelada», sin archivo.
- «Guardar directamente en el disco» (Chrome/Edge): se probó sustituyendo el diálogo nativo por el sistema de
  archivos privado del navegador (OPFS), que usa la misma API de escritura; CBZ único y «todas las partes en una
  carpeta» verificados.
- Privacidad: durante todas las pruebas no hubo ninguna petición fuera del sitio local.
- Serie grande: 500 capítulos CBZ, 6000 páginas, 369 MB. Análisis 2,2 s; generación + descarga ≈ 30 s;
  memoria JavaScript usada tras generar ≈ 4 MB (las páginas se referencian, no se copian).
- ZIP64: un CBZ con registros ZIP64 forzados se lee correctamente con Python.

## Qué NO se ha probado

- **Android real**: no se probó en ningún móvil. La vista móvil solo se revisó con la emulación de pantalla de
  Chrome (Pixel 7), que no reproduce los selectores de archivos ni los límites de memoria de Android.
- **KOReader / Kindle real**: no se probó. Los CBZ son ZIP estándar sin comprimir y Python los valida, pero no se
  ha comprobado en un dispositivo cómo muestra KOReader la portada o un CBZ de varios GB.
- Safari (macOS/iOS): no probado.
- Archivos reales de más de 4 GB (la lógica ZIP64 se probó forzándola en archivos pequeños).
- El diálogo nativo «Guardar como» y el selector de carpetas reales (se sustituyeron por OPFS en la prueba).
