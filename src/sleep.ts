/** Runtime-neutral sleep (Bun, Node and Cloudflare Workers). */
export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
