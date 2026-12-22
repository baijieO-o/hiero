const servedPort = document.querySelector<HTMLMetaElement>('meta[name="hiero-runtime-port"]')?.content;

export const RUNTIME_WS_URL: string = servedPort
  ? `ws://127.0.0.1:${servedPort}`
  : (import.meta.env.VITE_HIERO_WS_URL as string | undefined) || 'ws://localhost:8080';
