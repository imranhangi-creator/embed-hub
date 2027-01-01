// Daily API request budgets, saved in the same key/value store as the other data so a restart does not hand out a fresh allowance.
function createBudget({ store, key, limit }) {
  const today = () => new Date().toISOString().slice(0, 10);
  let state = { day: '', used: 0 };
  let ready = null;
  let saving = Promise.resolve();

  function load() {
    if (ready) return ready;
    ready = (async () => {
      try {
        const saved = await store.getCover(key);
        if (saved && saved.day === today()) {
          const used = Math.floor(Number(saved.used));
          if (Number.isFinite(used) && used >= 0) state = { day: saved.day, used };
        }
      } catch {}
    })();
    return ready;
  }

  async function ensureToday() {
    await load();
    const day = today();
    if (state.day !== day) state = { day, used: 0 };
  }

  function save() {
    const snapshot = { day: state.day, used: state.used, at: Date.now() };
    saving = saving.then(() => store.setCover(key, snapshot)).catch(() => {});
    return saving;
  }

  return {
    async used() { await ensureToday(); return state.used; },
    async remaining() { await ensureToday(); return limit - state.used; },
    async trySpend(max = limit) {
      await ensureToday();
      if (state.used >= max) return false;
      state.used += 1;
      save();
      return true;
    },
    async recordUsed(used) {
      await ensureToday();
      const value = Math.floor(Number(used));
      if (Number.isFinite(value) && value > state.used) { state.used = value; save(); }
    },
  };
}

module.exports = { createBudget };
