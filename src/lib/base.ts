export const BASE = ((import.meta as { env?: { BASE_URL?: string } }).env?.BASE_URL ?? "/").replace(/\/$/, "");

export function withBase(path: string): string {
  if (!BASE || !path.startsWith("/")) return path;
  if (path === BASE || path.startsWith(BASE + "/")) return path;
  return BASE + path;
}
