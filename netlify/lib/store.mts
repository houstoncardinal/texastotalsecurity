// Netlify Blobs adapter for the CRM. Netlify configures access automatically
// for deployed functions — no keys or accounts needed.
import { getStore } from "@netlify/blobs";
import type { KV } from "./crm.mts";

export function crmStore(): KV {
  const store = getStore({ name: "tts-crm", consistency: "strong" });
  return {
    async get<T>(key: string) {
      const r = await store.getWithMetadata(key, { type: "json" });
      return r ? { data: r.data as T, etag: r.etag } : null;
    },
    async set(key, value, opts) {
      const r = await store.setJSON(key, value, opts?.onlyIfMatch
        ? { onlyIfMatch: opts.onlyIfMatch }
        : opts?.onlyIfNew ? { onlyIfNew: true } : {});
      return r?.modified ?? true;
    },
    async list(prefix) {
      const { blobs } = await store.list({ prefix });
      return blobs.map(b => b.key);
    },
    async delete(key) {
      await store.delete(key);
    },
  };
}
