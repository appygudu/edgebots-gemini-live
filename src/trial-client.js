// Browser-side mirror of the free-trial counter. The server cookie is the source of truth;
// this just lets the page show "N uses left" and stop the 6th attempt before any network call.
export const FREE_USES = 5;
const KEY = 'edgebots.trial.left';
export function makeTrialCounter(store) {
  const get = () => { const v = Number(store.getItem(KEY)); return store.getItem(KEY) === null || !Number.isFinite(v) ? FREE_USES : Math.max(0, Math.min(FREE_USES, v)); };
  return {
    left: get,
    canUse: () => get() > 0,
    sync(remaining) { if (Number.isFinite(Number(remaining))) store.setItem(KEY, String(Math.max(0, Math.min(FREE_USES, Number(remaining))))); return get(); },
    exhaust() { store.setItem(KEY, '0'); },
    label() { const n = get(); return n > 0 ? `✨ Try Free (${n} use${n === 1 ? '' : 's'} left)` : '✨ Free tries used · add your Gemini key'; },
  };
}
