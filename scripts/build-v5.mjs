import { mkdir, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const variables = ['SUPABASE_URL', 'SUPABASE_SECRET_KEY', 'SUPABASE_PUBLISHABLE_KEY',
  'PREVIEW_SUPABASE_URL', 'PREVIEW_SUPABASE_SECRET_KEY', 'PREVIEW_SUPABASE_PUBLISHABLE_KEY'];
for (const name of variables) {
  if (variables.includes(process.env[name]?.trim())) {
    throw Error(`Netlify variable ${name} contains a variable name. Set its real value in the matching deploy context.`);
  }
}

const vendor = new URL('../public/vendor/', import.meta.url);
await mkdir(vendor, {recursive:true});
await rm(new URL('web-llm.js', vendor), {force:true});
await build({
  stdin:{contents:"export { createClient } from '@supabase/supabase-js';",
    resolveDir:fileURLToPath(new URL('..', import.meta.url))},
  outfile:fileURLToPath(new URL('supabase.js', vendor)),
  bundle:true, platform:'browser', format:'esm', target:'es2022', minify:true
});
await build({
  entryPoints:[fileURLToPath(new URL('../public/v5-browser-workbook.js', import.meta.url))],
  outfile:fileURLToPath(new URL('v5-workbook.js', vendor)),
  bundle:true, platform:'browser', format:'esm', target:'es2022', minify:true
});
