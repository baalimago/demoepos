# Vendored libraries

The deploy ships no `node_modules`, so the few libraries the server needs live here as single files.

- `bcryptjs.mjs`: bcryptjs, used only to check password hashes made before the move to scrypt.
- `jpeg-decoder.cjs`, `jpeg-encoder.cjs`: jpeg-js.
- `pg.mjs`: node-postgres (`pg`) with its pure-JavaScript dependencies, bundled with esbuild:

  ```
  npm i pg@8 esbuild
  printf "import pg from 'pg';\nexport default pg;\nexport const { Pool, Client, types } = pg;\n" > entry.mjs
  npx esbuild entry.mjs --bundle --platform=node --format=esm --target=node20 \
    --external:pg-native --external:cloudflare:sockets --outfile=pg.mjs \
    --banner:js="import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);"
  ```
