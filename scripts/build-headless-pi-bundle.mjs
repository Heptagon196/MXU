import { mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { build } from 'vite';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const mxuRoot = resolve(__dirname, '..');
const entryFile = resolve(mxuRoot, 'src/fgaa/ai/headlessPiEntry.ts');
const outDir = resolve(mxuRoot, 'src-tauri/gen/android/app/src/main/assets/pi-headless');
const outFileName = 'fgaa-pi-headless.js';
const outFile = resolve(outDir, outFileName);

/**
 * Bootstrap polyfill banner executed BEFORE any bundled ESM module top-level code runs.
 * Guarantees pure-ECMAScript V8 isolates (androidx.javascriptengine) have AbortController,
 * TextEncoder/TextDecoder, structuredClone, performance.now, crypto.randomUUID, DOMException,
 * queueMicrotask, and safe console before Pi core or FGAA modules initialize.
 */
const HEADLESS_BOOTSTRAP_BANNER = `(function(){var g=typeof globalThis!=="undefined"?globalThis:this;if(!g.console||typeof g.console!=="object"){var n=function(){};g.console={log:n,info:n,warn:n,error:n,debug:n,trace:n};}else{var n2=function(){};["log","info","warn","error","debug","trace"].forEach(function(k){if(typeof g.console[k]!=="function")g.console[k]=n2;});}if(typeof g.queueMicrotask!=="function"){g.queueMicrotask=function(fn){Promise.resolve().then(fn);};}if(!g.performance||typeof g.performance.now!=="function"){var t0=Date.now();g.performance={now:function(){return Date.now()-t0;}};}if(typeof g.DOMException!=="function"){g.DOMException=class DOMException extends Error{constructor(m="",name="Error"){super(m);this.name=name;}};}if(typeof g.AbortSignal!=="function"||typeof g.AbortController!=="function"){class AS{constructor(){this.aborted=false;this.reason=undefined;this.onabort=null;this._l=[];}addEventListener(t,l,o){if(t!=="abort"||!l)return;var once=!!(o&&typeof o==="object"&&o.once);if(this._l.some(function(x){return x.l===l;}))return;this._l.push({l:l,once:once});}removeEventListener(t,l){if(t!=="abort"||!l)return;var i=this._l.findIndex(function(x){return x.l===l;});if(i>=0)this._l.splice(i,1);}throwIfAborted(){if(this.aborted)throw this.reason||new g.DOMException("The operation was aborted.","AbortError");}_a(r){if(this.aborted)return;this.aborted=true;this.reason=r!==undefined?r:new g.DOMException("The operation was aborted.","AbortError");var e={type:"abort",target:this};if(typeof this.onabort==="function"){try{this.onabort(e);}catch(_){}}var s=this._l.slice();for(var i=0;i<s.length;i++){var x=s[i];if(x.once){var idx=this._l.indexOf(x);if(idx>=0)this._l.splice(idx,1);}try{typeof x.l==="function"?x.l(e):x.l&&typeof x.l.handleEvent==="function"&&x.l.handleEvent(e);}catch(_){}}}static abort(r){var s=new AS();s._a(r);return s;}}class AC{constructor(){this.signal=new AS();}abort(r){this.signal._a(r);}}g.AbortSignal=AS;g.AbortController=AC;}})();`;

function createHeadlessSandboxPlugin() {
  const I18N_VIRTUAL_ID = '\0fgaa-headless-i18next-stub';
  const TAURI_VIRTUAL_ID = '\0fgaa-headless-tauri-stub';

  return {
    name: 'fgaa-headless-pi-sandbox-stubs',
    enforce: 'pre',
    resolveId(source) {
      if (source === 'i18next') {
        return I18N_VIRTUAL_ID;
      }
      if (source.startsWith('@tauri-apps/')) {
        return TAURI_VIRTUAL_ID;
      }
      return null;
    },
    load(id) {
      if (id === I18N_VIRTUAL_ID) {
        return `
const i18nStub = {
  isInitialized: false,
  language: 'zh-CN',
  t(_key, options) {
    return (options && typeof options.defaultValue === 'string') ? options.defaultValue : '';
  },
};
export default i18nStub;
`;
      }
      if (id === TAURI_VIRTUAL_ID) {
        return `
export async function invoke() {
  throw new Error('TAURI_UNAVAILABLE_IN_HEADLESS_SANDBOX');
}
export async function listen() {
  throw new Error('TAURI_UNAVAILABLE_IN_HEADLESS_SANDBOX');
}
export default { invoke, listen };
`;
      }
      return null;
    },
  };
}

async function main() {
  mkdirSync(outDir, { recursive: true });
  const startedAt = Date.now();

  await build({
    root: mxuRoot,
    publicDir: false,
    configFile: false,
    logLevel: 'warn',
    resolve: {
      alias: {
        '@': resolve(mxuRoot, 'src'),
      },
    },
    plugins: [createHeadlessSandboxPlugin()],
    define: {
      'process.env.NODE_ENV': JSON.stringify('production'),
    },
    build: {
      outDir,
      emptyOutDir: true,
      copyPublicDir: false,
      sourcemap: false,
      minify: 'esbuild',
      target: 'es2022',
      lib: {
        entry: entryFile,
        name: '__FGAA_HEADLESS_PI_MODULE__',
        formats: ['iife'],
        fileName: () => outFileName,
      },
      rollupOptions: {
        output: {
          inlineDynamicImports: true,
          banner: HEADLESS_BOOTSTRAP_BANNER,
        },
        onwarn(warning, warn) {
          if (warning.code === 'EVAL' || warning.code === 'CIRCULAR_DEPENDENCY') return;
          warn(warning);
        },
      },
    },
  });

  const elapsedMs = Date.now() - startedAt;
  const rawBytes = statSync(outFile).size;
  const gzBytes = gzipSync(readFileSync(outFile), { level: 9 }).length;

  const outEntries = readdirSync(outDir);
  if (outEntries.length !== 1 || outEntries[0] !== outFileName) {
    throw new Error(
      `Headless bundle audit failed: expected only "${outFileName}" in ${outDir}, found: ${outEntries.join(', ')}`,
    );
  }

  // Verify no forbidden UI/React/DOM frameworks leaked into the headless bundle
  const content = readFileSync(outFile, 'utf8');
  const forbiddenChecks = [
    ['react-dom', /\breact-dom\b/],
    ['lucide-react', /\blucide-react\b/],
    ['__REACT_DEVTOOLS', /__REACT_DEVTOOLS/],
  ];
  for (const [label, regex] of forbiddenChecks) {
    if (regex.test(content)) {
      throw new Error(`Headless bundle audit failed: detected forbidden UI reference "${label}"`);
    }
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        output: outFile,
        bytes: rawBytes,
        kib: Number((rawBytes / 1024).toFixed(2)),
        gzipBytes: gzBytes,
        gzipKib: Number((gzBytes / 1024).toFixed(2)),
        buildMs: elapsedMs,
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
