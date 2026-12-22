import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "path";
import { existsSync, readFileSync, readdirSync } from "node:fs";

/** Dev/preview middleware: serve FGA material PNGs directly from upstream/fga without duplicating them into dist/. */
function fgaMaterialsDevPlugin(): Plugin {
  let mapCache: Map<string, string> | null = null;
  const fgaRoot = path.resolve(__dirname, "../fga/app/src/main");
  const getMap = (): Map<string, string> => {
    if (mapCache) return mapCache;
    mapCache = new Map();
    const loaderPath = path.join(fgaRoot, "java/io/github/fate_grand_automata/util/ImageLoader.kt");
    if (existsSync(loaderPath)) {
      const text = readFileSync(loaderPath, "utf-8");
      for (const match of text.matchAll(/MaterialEnum\.(\w+)\s*->\s*R\.drawable\.(\w+)/g)) {
        mapCache.set(match[1], `${match[2]}.png`);
      }
    }
    return mapCache;
  };
  const attach = (middlewares: { use: (fn: (req: { url?: string }, res: { statusCode: number; setHeader: (k: string, v: string) => void; end: (b: Buffer) => void }, next: () => void) => void) => void }) => {
    middlewares.use((req, res, next) => {
      const m = req.url?.match(/^\/fga\/materials\/([A-Za-z0-9]+)\.png(?:\?.*)?$/);
      if (!m) return next();
      const drawable = getMap().get(m[1]);
      if (!drawable) return next();
      const file = path.join(fgaRoot, "res/drawable", drawable);
      if (!existsSync(file)) return next();
      res.statusCode = 200;
      res.setHeader("Content-Type", "image/png");
      res.setHeader("Cache-Control", "public, max-age=3600");
      res.end(readFileSync(file));
    });
  };
  return {
    name: "fga-materials-dev",
    configureServer(server) {
      attach(server.middlewares);
    },
    configurePreviewServer(server) {
      attach(server.middlewares);
    },
  };
}

// @ts-expect-error process is a nodejs global
const host = process.env.TAURI_DEV_HOST;

/**
 * 从 mxu 配置文件读取 allowLanAccess 设置，与 Rust 后端保持一致。
 * 读取失败时静默返回 false（不影响启动）。
 */
function readAllowLanAccess(): boolean {
  try {
    const configDir = path.resolve(__dirname, "src-tauri/target/debug/config");
    const files = readdirSync(configDir).filter(
      (f) => f.startsWith("mxu-") && f.endsWith(".json")
    );
    if (files.length === 0) return false;
    const content = readFileSync(path.join(configDir, files[0]), "utf-8");
    const config = JSON.parse(content);
    return config?.settings?.allowLanAccess === true;
  } catch {
    return false;
  }
}

const allowLanAccess = readAllowLanAccess();

const pkg = JSON.parse(
  readFileSync(new URL("./package.json", import.meta.url), "utf-8")
) as { version?: string };
const mxuVersion = pkg.version ?? "0.0.0";

// https://vite.dev/config/
export default defineConfig(async () => ({
  plugins: [react(), tailwindcss(), fgaMaterialsDevPlugin()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  define: {
    __MXU_VERSION__: JSON.stringify(mxuVersion),
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          const normalizedId = id.replace(/\\/g, "/");
          if (normalizedId.includes("node_modules")) {
            // React 核心与国际化统一并入 vendor-react，避免 react/react-dom 跨 chunk 循环依赖导致运行时 TDZ 错误
            if (
              normalizedId.includes("/react-dom/") ||
              normalizedId.includes("/react/") ||
              normalizedId.includes("/scheduler/") ||
              normalizedId.includes("/i18next/") ||
              normalizedId.includes("/react-i18next/")
            ) {
              return "vendor-react";
            }
            // Markdown 渲染
            if (normalizedId.includes("/marked/") || normalizedId.includes("/dompurify/")) {
              return "vendor-markdown";
            }
            // 工具库
            if (
              normalizedId.includes("/semver/") ||
              normalizedId.includes("/jsonc-parser/") ||
              normalizedId.includes("/clsx/") ||
              normalizedId.includes("/loglevel/")
            ) {
              return "vendor-utils";
            }
            // UI 组件
            if (
              normalizedId.includes("/lucide-react/") ||
              normalizedId.includes("/react-colorful/") ||
              normalizedId.includes("/@radix-ui/")
            ) {
              return "vendor-ui";
            }
            // 拖拽
            if (normalizedId.includes("/@dnd-kit/")) {
              return "vendor-dnd";
            }
            // Tauri 相关
            if (normalizedId.includes("/@tauri-apps/")) {
              return "vendor-tauri";
            }
          }
        },
      },
    },
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || (allowLanAccess ? "0.0.0.0" : false),
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
    // 开发时将 /api 代理到 axum 后端（port 12701）
    // 用于浏览器直接打开 localhost:1420 时访问后端 API
    proxy: {
      "/api/ws": {
        target: "ws://localhost:12701",
        ws: true,
        changeOrigin: true,
      },
      "/api": {
        target: "http://localhost:12701",
        // Keep the public Host for same-origin checks, including LAN development.
        changeOrigin: false,
      },
    },
  },
}));
