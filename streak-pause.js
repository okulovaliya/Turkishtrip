/* Shared pure logic, used by the browser and regression tests. */
(function (root) {
  const LIMIT = 5;
  const SLOTS = ['slot1', 'slot2', 'slot3', 'slot4', 'slot5'];
  function ordinal(date) { return Date.parse(`${date}T00:00:00Z`) / 86400000; }
  function dates(months) {
    return new Set(Object.values(months || {}).flatMap(month => Object.values(month || {}).map(record => record.date)).filter(Boolean));
  }
  // Each key is the last day of a goal. The restart date counts again.
  function frozen(date, meta = {}) {
    if (meta.tripDate && date > meta.tripDate) return true;
    return Object.entries(meta.streakBreaks || {}).some(([finish, restart]) =>
      date > finish && date < restart);
  }

  function compute(activeInput, restInput, today, meta = {}) {
    const active = new Set(activeInput);
    const days = [...new Set([...active, ...restInput])]
      .filter(date => date <= today && !frozen(date, meta)).sort();
    const breaks = Object.entries(meta.streakBreaks || {});
    function previousDay(date) {
      const finish = breaks.find(([, restart]) => restart === date)?.[0];
      return finish || new Date((ordinal(date) - 1) * 86400000).toISOString().slice(0, 10);
    }

    let best = 0, run = 0, previous = null;
    for (const date of days) {
      if (previous !== previousDay(date)) run = 0;
      if (active.has(date)) run++;
      best = Math.max(best, run);
      previous = date;
    }
    const lastRequired = meta.tripDate && today > meta.tripDate ? meta.tripDate : previousDay(today);
    const current = previous && previous >= lastRequired ? run : 0;
    return { current, best };
  }
  function changeMonth(existing, date, remove, expiresAt, createdAt) {
    const month = { ...(existing || {}) };
    const occupied = SLOTS.find(slot => month[slot]?.date === date);
    if (remove) {
      if (occupied) delete month[occupied];
      return month;
    }
    if (occupied) return month; // Idempotent across devices and repeated clicks.
    const free = SLOTS.find(slot => !month[slot]);
    if (!free) return undefined;
    month[free] = { date, expiresAt, createdAt };
    return month;
  }
  const api = { LIMIT, SLOTS, dates, compute, frozen, changeMonth };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.RestStreak = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
