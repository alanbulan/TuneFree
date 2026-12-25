/** 是否运行在 Tauri 宿主中（全项目唯一实现，禁止各处自行探测）。 */
export const isTauri = (): boolean =>
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

/** 车机 WebView 可以自定义 UA，按 Tauri 构建目标选择原生能力。 */
export const isAndroid = import.meta.env.MODE === 'android';
