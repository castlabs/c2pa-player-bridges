import { build } from "esbuild";
import wasmUrlLiteralPlugin from "./utils/wasm-url-literal.plugin.mjs";

// Build library
await build({
    entryPoints: ["src/index.ts"],
    bundle: true,
    format: "esm",
    platform: "browser",
    target: ["es2020"],
    outdir: "dist",
    sourcemap: true,
    assetNames: "assets/[name]-[hash]",
    plugins: [
        wasmUrlLiteralPlugin({
            outDir: "dist",
            outSub: "resources",
        }),
    ],
});

// Build common helpers separately
await build({
    entryPoints: ["src/helpers/index.ts"],
    bundle: true,
    format: "esm",
    platform: "browser",
    target: ["es2020"],
    outdir: "dist/helpers",
    sourcemap: true,
    assetNames: "assets/[name]-[hash]",
});

console.log("✓ Build done.");
