/**
 * Night City Map -> Night City Investments bridge.
 *
 * Watches Night City Map's gigs. When one goes from open (hidden, offer or active) to done or failed,
 * the outcome is reported to Night City Investments, which finds the client's company and moves its
 * share price after a short delay. Night City Map has no hooks of its own, but every change to a gig
 * goes through its `save()`, which writes the map's `state` world setting, so the setting changing
 * is the signal to look.
 *
 * Only the active GM reports. Night City Investments ignores an outcome it has already seen, so a
 * repeat is harmless.
 *
 * It also puts each open player business on the map, as an ordinary custom pin the GM can move, edit or delete.
 */

const MODULE_ID = 'night-city-map-night-city-investments-bridge';
const MAP_ID = 'night-city-map';
const INVEST_ID = 'night-city-investments';
const MAX_ATTEMPTS = 20;
const CLOSED = new Set(['done', 'failed']);

const text = (value) => (value == null ? '' : String(value).trim());

/** What a pin says about a business. */
const pinText = (b) => ({
  name: b.ticker ? `${b.name} (${b.ticker})` : b.name,
  desc: [b.kind, b.stage, b.location].filter(Boolean).join(' · '),
});

/** Where the nth pin in a district goes: around its centre, so that several do not stack or hide its label. */
function pinPlace(district, n) {
  const angle = n * 2.4;
  const reach = 0.012 + 0.004 * n;
  const clamp = (v) => Math.round(Math.max(0, Math.min(1, v)) * 10000) / 10000;
  return { x: clamp((district?.x ?? 0.5) + Math.cos(angle) * reach), y: clamp((district?.y ?? 0.5) + Math.sin(angle) * reach) };
}

/** The map's districts now: the GM's own, if they are on, or its built-in ones. */
export const currentDistricts = (state, builtIn) => (state?.geo?.on ? state.geo.districts ?? [] : builtIn);

/**
 * The map categories this bridge makes (Night City Map 0.29.0 and later), one for players' businesses and one for NPCs'
 * companies. The GM may rename, recolour or delete them on the map like any other.
 */
export const CATEGORIES = Object.freeze({
  nci_player: { ru: 'Player businesses', color: '#ff9f1c', icon: 'fa-briefcase' },
  nci_npc: { ru: 'NPC companies', color: '#8fa3bf', icon: 'fa-building' },
});

/** Which of this bridge's categories a business's pin goes in. */
const categoryOf = (b) => (b.npc ? 'nci_npc' : 'nci_player');

/**
 * A business's pin. Night City Map treats only ids starting with "c" as its own custom pins, which the GM can edit, hide
 * and delete; before 0.4.1 this bridge used `nci_`, which the map handled as one of its built-in places (0.4.1).
 */
export const pinId = (businessId) => `cnci_${businessId}`;
const OLD_PREFIX = 'nci_';
/** The business a pin is for, by either id, or null for a pin that isn't this bridge's. */
export const businessOfPin = (id) => (String(id).startsWith('cnci_') ? String(id).slice(5) : String(id).startsWith(OLD_PREFIX) ? String(id).slice(OLD_PREFIX.length) : null);

/**
 * Forget the businesses whose pins are not on the map, so the next sync puts them back. Used once on upgrading to 0.4.1
 * (the map gave the GM no way to delete these pins before, so a missing one was lost to an import or a reset), after an
 * import or reset is seen, and when the GM asks for the pins back.
 * @param {object} placed - business id to what was last written
 * @param {object[]} pins - the map's pins
 * @param {string[]|null} [only] - just these businesses
 * @returns {{placed: object, forgotten: string[]}}
 */
export function forgetLost(placed, pins, only = null) {
  const onMap = new Set((pins ?? []).map((p) => businessOfPin(p.id)).filter(Boolean));
  const out = { ...placed };
  const forgotten = Object.keys(out).filter((id) => !onMap.has(id) && (!only || only.includes(id)));
  for (const id of forgotten) delete out[id];
  return { placed: out, forgotten };
}

/**
 * Whether a change to the map's pins was an import or a reset rather than the GM deleting a pin: it took away more than
 * one pin at once, or all of them. Returns the businesses whose pins it took, to put back; none for a single deletion.
 * @param {object[]} before - the pins before the change
 * @param {object[]} after - the pins after it
 * @returns {string[]}
 */
export function lostToImport(before, after) {
  // Keyed by business for this bridge's pins, so renaming a pin's id is not a loss.
  const key = (p) => businessOfPin(p.id) ?? p.id;
  const now = new Set((after ?? []).map(key));
  const gone = (before ?? []).map(key).filter((k) => !now.has(k));
  const wholesale = gone.length > 1 || (gone.length > 0 && !(after ?? []).length);
  return wholesale ? gone.filter((k) => (before ?? []).some((p) => key(p) === k && businessOfPin(p.id))) : [];
}

/**
 * Make this bridge's categories on the map, each once: one the GM has deleted is not made again, since `made` remembers it.
 * @param {object} cats - the map's own categories (`state.cats`)
 * @param {string[]} made - the categories made before
 * @returns {{cats: object, made: string[], changed: boolean}}
 */
export function ensureCategories(cats = {}, made = []) {
  const out = { ...cats };
  const done = [...made];
  let changed = false;
  for (const [key, cat] of Object.entries(CATEGORIES)) {
    if (done.includes(key)) continue;
    if (!out[key]) out[key] = { ...cat };
    done.push(key);
    changed = true;
  }
  return { cats: out, made: done, changed };
}

/**
 * Bring the map's pins in line with the open businesses. A new one gets a pin in its district, in its category. After
 * that the GM's changes stand: where they moved it, what they wrote, which category they put it in, and a pin they
 * deleted stays deleted, since `placed` remembers it. The text, and the owners on a player's business, are rewritten
 * only when the business's own change. A closed business's pin goes.
 *
 * @param {object} o
 * @param {object[]} o.pins - the map's pins
 * @param {object} o.placed - business id to what was last written for it: `{name, desc, district, who, cat}`
 * @param {object[]} o.businesses - from Night City Investments' directory
 * @param {{id: string, x: number, y: number}[]} o.districts - the map's
 * @param {object} [o.cats] - the map's categories now: a pin goes only in one of them, or stays a GM Marker
 * @param {boolean} [o.owners] - name a player's business's owners in its pin's "who lives here"
 * @returns {{pins: object[], placed: object, changed: boolean}}
 */
export function syncPins({ pins, placed, businesses, districts, cats = {}, owners = true }) {
  let changed = false;
  // A pin made before 0.4.1 takes the id the map treats as its own, keeping everything else.
  let next = pins.map((p) => {
    if (!String(p.id).startsWith(OLD_PREFIX)) return p;
    changed = true;
    return { ...p, id: pinId(String(p.id).slice(OLD_PREFIX.length)) };
  });
  const remembered = { ...placed };
  const open = new Map(businesses.filter((b) => b.status === 'open').map((b) => [b.id, b]));
  for (const id of Object.keys(remembered)) {
    if (open.has(id)) continue;
    next = next.filter((p) => p.id !== pinId(id));
    delete remembered[id];
    changed = true;
  }
  const update = (id, patch) => { next = next.map((p) => (p.id === id ? { ...p, ...patch } : p)); };
  const ours = new Set(Object.keys(CATEGORIES));
  for (const b of open.values()) {
    const id = pinId(b.id);
    const words = pinText(b);
    const who = owners && !b.npc ? (b.owners ?? []).join(', ') : '';
    const cat = cats[categoryOf(b)] ? categoryOf(b) : null;
    const last = remembered[b.id];
    if (!last) {
      const n = Object.values(remembered).filter((x) => x.district === b.district).length;
      next.push({ id, cat: cat ?? 'custom', ...words, ...(who ? { who } : {}), hidden: false, ...pinPlace(districts.find((d) => d.id === b.district), n) });
      remembered[b.id] = { ...words, district: b.district, who, cat: cat ?? false };
      changed = true;
      continue;
    }
    const memo = { ...last };
    if (last.name !== words.name || last.desc !== words.desc) {
      update(id, words);
      Object.assign(memo, words, { district: b.district });
    }
    // Owners are written when they change, or when the setting turns them on or off.
    if ((last.who ?? '') !== who) {
      update(id, { who });
      memo.who = who;
    }
    // The pin's category follows the business: a pin made before there were categories moves into its own once, and
    // one of ours moves when the business goes from a player's to an NPC's or back. Where the GM put it, it stays.
    const pin = next.find((p) => p.id === id);
    if (pin && cat) {
      const now = pin.cat ?? 'custom';
      // `last.cat` is the category this bridge last put it in: a key since 0.4.1, `true` from 0.4.0 (one of ours).
      const ourChoice = now === 'custom' ? !last.cat : ours.has(now) && (last.cat === true || last.cat === now);
      if (now !== cat && ourChoice) {
        update(id, { cat });
        memo.cat = cat;
      } else if (now === cat || !last.cat) {
        memo.cat = now === cat ? cat : now;
      }
    }
    if (JSON.stringify(memo) !== JSON.stringify(last)) {
      remembered[b.id] = memo;
      changed = true;
    }
  }
  return { pins: next, placed: remembered, changed };
}

/**
 * The map's state with this bridge's changes in it, and nothing else changed. The map keeps everything in one setting,
 * which the Night City Messenger bridge writes too, so the state is read just before saving and only this bridge's own
 * entries are taken from `ours`: its pins (by business, so a renamed one stays in its place) and its two categories.
 * Everything else, the map's own data, the GM's pins and categories, and the Messenger bridge's markets, is as read.
 * @param {object} fresh - the map's state, read just now
 * @param {{pins: object[], cats: object}} ours - this bridge's pins as they should be, and the categories with ours in them
 * @returns {object}
 */
export function applyOurChanges(fresh, { pins = [], cats = {} } = {}) {
  const state = fresh ?? {};
  // Only this bridge's pins are taken from `ours`: any others in it are as they were when it was worked out.
  const wanted = new Map(pins.map((p) => [businessOfPin(p.id), p]).filter(([business]) => business !== null));
  const next = [];
  for (const pin of state.pins ?? []) {
    const business = businessOfPin(pin.id);
    if (business === null) next.push(pin);
    else if (wanted.has(business)) {
      next.push(wanted.get(business));
      wanted.delete(business);
    }
  }
  next.push(...wanted.values());
  const ourCats = Object.fromEntries(Object.keys(CATEGORIES).filter((key) => key in cats).map((key) => [key, cats[key]]));
  return { ...state, cats: { ...(state.cats ?? {}), ...ourCats }, pins: next };
}

/** The key, on globalThis, of the chain both bridges put their writes of Night City Map's state on. */
export const MAP_STATE_WRITES = 'nightCityMapStateWrites';

/**
 * Run `write` once every earlier write of Night City Map's state on this client has finished, failed or not. On v12 a
 * world setting's value only changes here when the server replies, so a write that started sooner could still read the
 * state as it was before the last save; one at a time, each write reads the state the last one left. The Night City
 * Messenger bridge chains its writes on the same key.
 * @param {() => any} write - reads the map's state, merges and saves
 * @param {object} [holder] - where the chain is kept (globalThis; a plain object in tests)
 * @returns {Promise} what `write` returns, or its failure; the chain itself carries on
 */
export function writeMapStateInTurn(write, holder = globalThis) {
  const run = Promise.resolve(holder[MAP_STATE_WRITES]).catch(() => {}).then(write);
  holder[MAP_STATE_WRITES] = run.catch(() => {});
  return run;
}

/**
 * Compare the map's gigs with what we saw last time.
 * The first look (`known` is null) only records statuses, so gigs that were already finished
 * before the bridge started are never reported. A gig that is already done or failed and changes
 * to the other one is not reported either: it was counted when it first closed.
 *
 * @param {Map<string, string>|null} known - gig id to status from the last look
 * @param {object[]} gigs - the map's `quests`
 * @returns {{next: Map<string, string>, transitions: {gig: object, outcome: 'done'|'failed', from: string}[]}}
 */
export function diffGigs(known, gigs) {
  const next = new Map();
  const transitions = [];
  for (const gig of gigs ?? []) {
    if (!gig?.id) continue;
    next.set(gig.id, gig.status);
    const before = known?.get(gig.id);
    if (before !== undefined && before !== gig.status && CLOSED.has(gig.status) && !CLOSED.has(before)) {
      transitions.push({ gig, outcome: gig.status, from: before });
    }
  }
  return { next, transitions };
}

/**
 * What Night City Investments needs to know about a finished gig.
 * @param {string[]} [runners] - ids of the characters who ran it; Night City Investments counts their
 *        trades in the client's shares as better informed than anyone's
 */
export function buildReport(gig, outcome, runners = []) {
  return {
    gigId: gig.id,
    sourceKey: `gig:${gig.id}:${outcome}`,
    outcome,
    client: text(gig.client),
    reward: text(gig.reward),
    title: text(gig.title),
    desc: text(gig.desc),
    notes: text(gig.notes),
    takenBy: text(gig.takenBy),
    runners,
  };
}

/**
 * The character who took a gig. The map records the taker's character name, or their user name if
 * they have no character, so look for a character of that name first, then a user's character.
 * @param {string} takenBy
 * @param {{actors: object[], users: object[]}} world
 * @returns {string[]} the character's id, or nothing
 */
export function findRunners(takenBy, { actors, users }) {
  const name = text(takenBy);
  if (!name) return [];
  const actor = actors.find((a) => a.type === 'character' && a.name === name) ?? users.find((u) => u.name === name)?.character;
  return actor?.id ? [actor.id] : [];
}

/**
 * The watcher, with everything it touches passed in so it can be tested without Foundry.
 * @param {object} o
 * @param {() => object[]} o.getGigs
 * @param {() => object|undefined} o.getApi - the Night City Investments API
 * @param {() => boolean} o.isActiveGM
 * @param {() => boolean} [o.enabled]
 * @param {(key: string) => void} [o.warn] - called once for each kind of problem
 * @param {(gig: object) => string[]} [o.runnersOf] - ids of the characters who ran a gig
 */
export function createBridge({ getGigs, getApi, isActiveGM, enabled = () => true, warn = () => {}, runnersOf = () => [], logger = console }) {
  let known = null;
  let chain = Promise.resolve();
  const outbox = new Map();
  const warned = new Set();

  const warnOnce = (key) => {
    if (warned.has(key)) return;
    warned.add(key);
    warn(key);
  };

  async function deliver() {
    if (!outbox.size || !isActiveGM()) return;
    const events = getApi?.()?.events;
    if (typeof events?.reportImpact !== 'function') {
      warnOnce(getApi?.() ? 'OldInvestments' : 'NoInvestments');
      return;
    }
    for (const [key, entry] of [...outbox]) {
      try {
        const result = await events.reportImpact(entry.payload);
        // "invalid" can never succeed, so it is dropped rather than retried.
        if (result?.ok || result?.status === 'invalid') {
          outbox.delete(key);
          logger.info?.(`${MODULE_ID} | ${key}: ${result?.status ?? 'sent'}`);
          continue;
        }
        entry.attempts += 1;
      } catch (error) {
        entry.attempts += 1;
        logger.error?.(`${MODULE_ID} | Reporting ${key} failed`, error);
      }
      if (entry.attempts >= MAX_ATTEMPTS) {
        outbox.delete(key);
        logger.error?.(`${MODULE_ID} | Gave up reporting ${key}`);
      }
    }
  }

  /** Send whatever is waiting. Runs one delivery at a time. */
  function flush() {
    chain = chain.then(deliver).catch((error) => logger.error?.(`${MODULE_ID} | Delivery failed`, error));
    return chain;
  }

  /** Look at the gigs, queue any new outcomes, and send them. */
  function scan() {
    const { next, transitions } = diffGigs(known, getGigs());
    known = next;
    if (isActiveGM() && enabled()) {
      for (const { gig, outcome } of transitions) {
        const payload = buildReport(gig, outcome, runnersOf(gig));
        if (!outbox.has(payload.sourceKey)) outbox.set(payload.sourceKey, { payload, attempts: 0 });
      }
    }
    return flush();
  }

  return { scan, flush, outbox, seen: () => known };
}

// ── Foundry wiring ───────────────────────────────────────────────────────────

if (typeof Hooks !== 'undefined') {
  const mapGigs = () => game.settings.get(MAP_ID, 'state')?.quests ?? [];
  // What this bridge's own settings do when changed, set once the GM's client is ready. A setting's onChange runs when
  // its value is first stored as well as when it changes; an updateSetting hook misses the first time.
  const handlers = {};
  const activeGM = () => !!game.user?.isGM && game.user.id === game.users.activeGM?.id;

  Hooks.once('init', () => {
    game.settings.register(MODULE_ID, 'enabled', {
      name: 'NCIB.Settings.Enabled.Name',
      hint: 'NCIB.Settings.Enabled.Hint',
      scope: 'world',
      config: true,
      type: Boolean,
      default: true,
    });
    game.settings.register(MODULE_ID, 'pins', {
      name: 'NCIB.Settings.Pins.Name',
      hint: 'NCIB.Settings.Pins.Hint',
      scope: 'world',
      config: true,
      type: Boolean,
      default: true,
    });
    game.settings.register(MODULE_ID, 'owners', {
      name: 'NCIB.Settings.Owners.Name',
      hint: 'NCIB.Settings.Owners.Hint',
      scope: 'world',
      config: true,
      type: Boolean,
      default: true,
      onChange: () => handlers.sync?.(),
    });
    // What has been put on the map, so a pin the GM deleted is not put back.
    game.settings.register(MODULE_ID, 'placed', { scope: 'world', config: false, type: Object, default: {} });
    // The map categories already made, so one the GM deleted is not made again.
    game.settings.register(MODULE_ID, 'categories', { scope: 'world', config: false, type: Array, default: [] });
    // Whether the pins lost before 0.4.1 have been put back, once.
    game.settings.register(MODULE_ID, 'restoredLost', { scope: 'world', config: false, type: Boolean, default: false });
    // The GM asks for every missing business pin back; it unticks itself once done.
    game.settings.register(MODULE_ID, 'restore', {
      name: 'NCIB.Settings.Restore.Name',
      hint: 'NCIB.Settings.Restore.Hint',
      scope: 'world',
      config: true,
      type: Boolean,
      default: false,
      onChange: (value) => { if (value === true) handlers.restore?.(); },
    });
  });

  Hooks.once('ready', () => {
    if (!game.user?.isGM) return;
    if (!game.modules?.get?.(MAP_ID)?.active) {
      ui.notifications.warn(game.i18n.localize('NCIB.Warn.NoMap'));
      return;
    }

    const bridge = createBridge({
      getGigs: mapGigs,
      getApi: () => game.modules?.get?.(INVEST_ID)?.api,
      isActiveGM: activeGM,
      enabled: () => game.settings.get(MODULE_ID, 'enabled') !== false,
      warn: (key) => ui.notifications.warn(game.i18n.localize(`NCIB.Warn.${key}`)),
      runnersOf: (gig) => findRunners(gig.takenBy, { actors: game.actors.contents, users: game.users.contents }),
    });
    bridge.scan();

    // Every gig change is saved to the map's world setting, and this fires on every client as soon as
    // it is. The very first save in a world creates the setting instead of updating it.
    const onSetting = (setting) => {
      if (setting?.key === `${MAP_ID}.state`) bridge.scan();
    };
    Hooks.on('updateSetting', onSetting);
    Hooks.on('createSetting', onSetting);

    // Night City Map has no API for its pins or districts: they are in the same setting, and its built-in districts in its data.
    let districts = [];
    let queue = Promise.resolve();
    let warnedOld = false;
    /** Forget missing pins (all, or just these businesses), so the next sync puts them back. */
    const forget = async (only = null) => {
      const { placed, forgotten } = forgetLost(game.settings.get(MODULE_ID, 'placed') ?? {}, game.settings.get(MAP_ID, 'state')?.pins ?? [], only);
      if (forgotten.length) await game.settings.set(MODULE_ID, 'placed', placed);
      return forgotten;
    };
    const syncNow = async () => {
      const directory = game.modules?.get?.(INVEST_ID)?.api?.gm?.businessDirectory;
      if (!activeGM() || !directory || game.settings.get(MODULE_ID, 'pins') === false) return;
      // Pins lost before 0.4.1 come back once: the map had no way for the GM to delete them.
      if (!game.settings.get(MODULE_ID, 'restoredLost')) {
        const back = await forget();
        await game.settings.set(MODULE_ID, 'restoredLost', true);
        if (back.length) console.info(`${MODULE_ID} | Putting back ${back.length} business pin(s) missing from the map.`);
      }
      const businesses = directory();
      // Night City Investments before 0.25.2 doesn't say which businesses are NPCs', so every pin would be a player's.
      if (!warnedOld && businesses.length && !('npc' in businesses[0])) {
        warnedOld = true;
        ui.notifications.warn(game.i18n.localize('NCIB.Warn.OldInvestmentsPins'));
      }
      const state = game.settings.get(MAP_ID, 'state') ?? {};
      const made = ensureCategories(state.cats ?? {}, game.settings.get(MODULE_ID, 'categories') ?? []);
      const out = syncPins({
        pins: state.pins ?? [], placed: game.settings.get(MODULE_ID, 'placed') ?? {}, businesses, districts: currentDistricts(state, districts),
        cats: made.cats, owners: game.settings.get(MODULE_ID, 'owners') !== false,
      });
      if (!out.changed && !made.changed) return;
      // Wait for any other write of the map's state on this client (the Messenger bridge's too) to finish, then read the
      // state again and change only this bridge's entries in it, with nothing that waits in between, so a change the
      // Messenger bridge (or the map) saved meanwhile is kept.
      await writeMapStateInTurn(() => game.settings.set(MAP_ID, 'state',
        applyOurChanges(game.settings.get(MAP_ID, 'state'), { pins: out.pins, cats: made.cats })));
      if (made.changed) await game.settings.set(MODULE_ID, 'categories', made.made);
      if (out.changed) await game.settings.set(MODULE_ID, 'placed', out.placed);
    };
    const sync = () => {
      queue = queue.then(syncNow).catch((error) => console.error(`${MODULE_ID} | Could not update the map's pins`, error));
      return queue;
    };
    import(foundry.utils.getRoute(`modules/${MAP_ID}/scripts/data.js`))
      .then((data) => { districts = data.DISTRICTS ?? []; })
      .catch(() => console.warn(`${MODULE_ID} | Could not read the map's districts: pins start at its centre.`))
      .finally(() => {
        Hooks.on(`${INVEST_ID}.businessesChanged`, sync);
        // Owners on pins turned on or off.
        handlers.sync = sync;
        // The GM asks for the missing pins back: forget them, put them back, and untick the setting.
        handlers.restore = () => {
          if (!activeGM()) return;
          queue = queue.then(async () => {
            if (game.settings.get(MODULE_ID, 'restore') !== true) return;
            const back = await forget();
            ui.notifications.info(game.i18n.format('NCIB.Info.Restored', { n: back.length }));
            await game.settings.set(MODULE_ID, 'restore', false);
          }).catch((error) => console.error(`${MODULE_ID} | Could not put the pins back`, error));
          sync();
        };
        // Left ticked from before a reload, or ticked while no GM was ready: do it now.
        if (game.settings.get(MODULE_ID, 'restore') === true) handlers.restore();
        // An import or reset of the map replaces its pins: the businesses' come back, where one the GM deletes does not.
        let before = game.settings.get(MAP_ID, 'state')?.pins ?? [];
        Hooks.on('updateSetting', (setting) => {
          if (setting?.key !== `${MAP_ID}.state`) return;
          const after = game.settings.get(MAP_ID, 'state')?.pins ?? [];
          const lost = lostToImport(before, after);
          before = after;
          if (!lost.length || !activeGM()) return;
          queue = queue.then(() => forget(lost)).catch((error) => console.error(`${MODULE_ID} | Could not note lost pins`, error));
          sync();
        });
        Hooks.once(`${INVEST_ID}.ready`, sync);
        sync();
      });

    console.info(`${MODULE_ID} | Watching Night City Map gigs.`);
  });
}
