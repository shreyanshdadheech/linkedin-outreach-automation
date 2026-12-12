// The bridge. contextIsolation is on, so the renderer cannot touch Node or Electron
// directly — it gets exactly this typed surface and nothing else. Every renderer call
// funnels through one invoke channel; every main→renderer push funnels through one event
// channel. Narrow doors are easier to reason about than many.

import { contextBridge, ipcRenderer } from 'electron'
import { CHANNELS, type Api, type Events } from '../shared/ipc.js'

type EventName = keyof Events

const api = {
  invoke<K extends keyof Api>(method: K, ...args: Parameters<Api[K]>): ReturnType<Api[K]> {
    return ipcRenderer.invoke(CHANNELS.invoke, method, args) as ReturnType<Api[K]>
  },
  on<K extends EventName>(event: K, handler: (payload: Events[K]) => void): () => void {
    const listener = (_e: unknown, name: string, payload: unknown): void => {
      if (name === event) handler(payload as Events[K])
    }
    ipcRenderer.on(CHANNELS.event, listener)
    return () => ipcRenderer.removeListener(CHANNELS.event, listener)
  }
}

contextBridge.exposeInMainWorld('bridge', api)

export type Bridge = typeof api
