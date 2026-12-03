# Componentes de terceros

`vendor/libarchive/` contiene, sin modificar, los archivos `dist/libarchive.js`, `dist/worker-bundle.js`
y `dist/libarchive.wasm` del paquete npm **libarchive.js 2.0.2**
(https://github.com/nika-begiashvili/libarchivejs, tarball SHA-1 `777ece0c3b931a439319f63550f82319efd67663`).

| Componente | Licencia |
|---|---|
| libarchive.js (envoltorio JS) | MIT, ver `vendor/libarchive/LICENSE` |
| libarchive (compilado a WebAssembly) | BSD 2-Clause, https://github.com/libarchive/libarchive/blob/master/COPYING |
| Comlink (incluido en `libarchive.js`) | Apache-2.0, https://github.com/GoogleChromeLabs/comlink |

SHA-256 de los archivos incluidos:

```
7948329343f4039e3088bb9818af96b2e70fc7dac8a43b878ced4314de0c8f2a  libarchive.js
552fd4c4e96e677b8d1ee28b96eec3f7761f19ae9069b6df40c1848b3b632493  worker-bundle.js
8a66066ed3ea1e6db0469ec752d8fca888a6bf737c6cff21fdbcb62241a72424  libarchive.wasm
```
