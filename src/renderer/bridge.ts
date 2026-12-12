// Typed handle to the preload bridge. The renderer only ever talks to main through this.

import type { Api, Events } from '../shared/ipc.js'

interface Bridge {
  invoke<K extends keyof Api>(method: K, ...args: Parameters<Api[K]>): ReturnType<Api[K]>
  on<K extends keyof Events>(event: K, handler: (payload: Events[K]) => void): () => void
}

declare global {
  interface Window {
    bridge: Bridge
  }
}

export const bridge = window.bridge
