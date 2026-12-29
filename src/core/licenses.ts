// 第三方依赖清单。
//
// 由 package.json 与 Cargo.toml 生成，只列**直接依赖**——
// 完整传递依赖有上千个，列出来没人看，也不便维护。
// 各项目的具体许可条款请以各自仓库为准。

export interface LicenseEntry {
  name: string;
  kind: 'npm' | 'cargo';
  version: string;
}

export const LICENSES: LicenseEntry[] = [
  { name: "@tauri-apps/api", kind: 'npm', version: "^2.1.1" },
  { name: "@tauri-apps/cli", kind: 'npm', version: "^2.1.0" },
  { name: "@tauri-apps/plugin-dialog", kind: 'npm', version: "^2.0.1" },
  { name: "@tauri-apps/plugin-fs", kind: 'npm', version: "^2.0.3" },
  { name: "@tauri-apps/plugin-opener", kind: 'npm', version: "^2.2.2" },
  { name: "@tauri-apps/plugin-shell", kind: 'npm', version: "^2.0.1" },
  { name: "@types/node", kind: 'npm', version: "^22.20.7" },
  { name: "@types/react", kind: 'npm', version: "^18.3.17" },
  { name: "@types/react-dom", kind: 'npm', version: "^18.3.5" },
  { name: "@vitejs/plugin-react", kind: 'npm', version: "^4.3.4" },
  { name: "base64", kind: 'cargo', version: "0.22" },
  { name: "bytemuck", kind: 'cargo', version: "version" },
  { name: "calamine", kind: 'cargo', version: "0.39" },
  { name: "html-to-image", kind: 'npm', version: "^1.11.13" },
  { name: "image", kind: 'cargo', version: "version" },
  { name: "lucide-react", kind: 'npm', version: "^0.468.0" },
  { name: "pdf-extract", kind: 'cargo', version: "0.7" },
  { name: "react", kind: 'npm', version: "^18.3.1" },
  { name: "react-dom", kind: 'npm', version: "^18.3.1" },
  { name: "react-markdown", kind: 'npm', version: "^9.0.1" },
  { name: "remark-gfm", kind: 'npm', version: "^4.0.0" },
  { name: "rusqlite", kind: 'cargo', version: "version" },
  { name: "rust_xlsxwriter", kind: 'cargo', version: "0.105" },
  { name: "semver", kind: 'cargo', version: "1" },
  { name: "serde", kind: 'cargo', version: "version" },
  { name: "serde_json", kind: 'cargo', version: "1" },
  { name: "shiki", kind: 'npm', version: "^1.24.2" },
  { name: "tauri", kind: 'cargo', version: "version" },
  { name: "tauri-plugin-dialog", kind: 'cargo', version: "2" },
  { name: "tauri-plugin-fs", kind: 'cargo', version: "2" },
  { name: "tauri-plugin-opener", kind: 'cargo', version: "2" },
  { name: "tauri-plugin-shell", kind: 'cargo', version: "2" },
  { name: "thiserror", kind: 'cargo', version: "2" },
  { name: "tiny_http", kind: 'cargo', version: "0.12" },
  { name: "tungstenite", kind: 'cargo', version: "0.30" },
  { name: "typescript", kind: 'npm', version: "^5.7.2" },
  { name: "ureq", kind: 'cargo', version: "version" },
  { name: "vite", kind: 'npm', version: "^6.0.5" },
  { name: "vitest", kind: 'npm', version: "2.1.8" },
  { name: "xcap", kind: 'cargo', version: "0.4" },
  { name: "zustand", kind: 'npm', version: "^5.0.2" },
];

/** 猜一个能说明出处的链接 */
export function homepageOf(e: LicenseEntry): string {
  return e.kind === 'npm'
    ? `https://www.npmjs.com/package/${e.name}`
    : `https://crates.io/crates/${e.name}`;
}
