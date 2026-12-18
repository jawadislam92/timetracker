// The only file that knows about Tauri. In a plain browser during development
// it uses demo data instead, so the design can be worked on without the app.
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';

const inApp = '__TAURI_INTERNALS__' in window;
let demo = null;
export const ready = !inApp && import.meta.env.DEV
  ? import('./demo.js').then((m) => { demo = m; })
  : Promise.resolve();

/** Ask the tracker for something. Failures are Errors with a readable message. */
export async function call(name, args) {
  try {
    return demo ? await demo.call(name, args) : await invoke('tt', { name, args });
  } catch (err) {
    throw new Error(typeof err === 'string' ? err : err?.message || 'Something went wrong');
  }
}

/** Listen for an event. Returns the function that stops listening. */
export function on(name, fn) {
  if (demo) return demo.on(name, fn);
  const off = listen(name, (e) => fn(e.payload));
  return () => { off.then((f) => f()); };
}

export const win = {
  minimize: () => !demo && getCurrentWindow().minimize(),
  toggle: () => !demo && getCurrentWindow().toggleMaximize(),
  close: () => !demo && getCurrentWindow().close(),
};
