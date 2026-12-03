// Pairing and settings, kept in the Even app's storage (bridge.setLocalStorage): browser
// localStorage doesn't survive restarts inside an installed .ehpk.
//
// Pairing uses the hub's "Pair a phone" link, the same one the Android relay scans:
//   odysseus-pair:v1?url=<hub URL>&code=<one-time code>
// The code is redeemed once (POST /api/pair/redeem) for this device's own token, which is
// stored here and never shown again.

export interface Store {
  get(key: string): Promise<string>
  set(key: string, value: string): Promise<void>
}

export interface Pairing {
  hubUrl: string
  token: string
}

const KEY_URL = 'athena.hub_url'
const KEY_TOKEN = 'athena.hub_token'

export async function loadPairing(store: Store): Promise<Pairing | null> {
  const [hubUrl, token] = await Promise.all([store.get(KEY_URL), store.get(KEY_TOKEN)])
  return hubUrl && token ? { hubUrl, token } : null
}

export async function savePairing(store: Store, p: Pairing | null): Promise<void> {
  await store.set(KEY_URL, p?.hubUrl ?? '')
  await store.set(KEY_TOKEN, p?.token ?? '')
}

/** `{url, code}` from a pairing link, or null when `text` isn't one. */
export function parsePairingLink(text: string): { url: string; code: string } | null {
  const t = text.trim()
  const prefix = 'odysseus-pair:v1?'
  if (!t.startsWith(prefix)) return null
  const q = new URLSearchParams(t.slice(prefix.length))
  const url = q.get('url') ?? ''
  const code = q.get('code') ?? ''
  return url && code ? { url, code } : null
}

/** The bridge's storage, or the browser's when there is no bridge (a plain browser tab). */
export function bridgeStore(bridge: { getLocalStorage(k: string): Promise<string>; setLocalStorage(k: string, v: string): Promise<boolean> } | null): Store {
  if (!bridge) {
    return {
      get: async (k) => window.localStorage.getItem(k) ?? '',
      set: async (k, v) => window.localStorage.setItem(k, v),
    }
  }
  return {
    get: async (k) => (await bridge.getLocalStorage(k)) ?? '',
    set: async (k, v) => {
      await bridge.setLocalStorage(k, v)
    },
  }
}
