// A Better Solo: logic that does not touch the DOM, so tests can exercise it against Luna.MockEngine.
//
// The Add On never adds solo buttons. It watches LUNA's own solos and, depending on the mode,
// changes a few things for as long as the solo lasts:
//
//   Solo FX        A soloed FX bus (a bus that something sends to) plays wet only. LUNA does this
//                  for tracks that send to it directly; each sub that sends to it is made solo safe
//                  and its main output set to none. Sends stay post-fader, so fader automation
//                  still shapes the wet balance.
//   Solo in Front  Everything outside the soloed paths is made solo safe and turned down on its
//                  input trim by the Dim amount. Faders are never touched.
//
// Measured on LUNA (A Better Solo session): an explicit mute kills sends, an unassigned main
// output keeps sending, input trim is applied before the sends, and every change makes an undo
// entry. So each apply is one transaction ("A Better Solo: Solo FX" / "...: Solo in Front"), and
// the restore writes the original values back as another ("A Better Solo: restore"). It never
// presses Undo: that can take away the user's own edits.
//
// Split: plan*() are pure functions over a plain snapshot (fast tests, no engine); apply/restore
// and SoloModes talk to the engine.

const MODES = [
  { id: 'normal', label: 'Normal' },
  { id: 'solo_fx', label: 'Solo FX' },
  { id: 'sif', label: 'Solo in Front' },
];
const DIM_DEFAULT = -20;
// Session storage name. Kept from the first version (before the id changed) so modes and dims
// already saved in sessions still apply.
const STORE = 'com.example.solo_modes';
const SETTLE_MS = 120; // let a solo click (touch, write, release) finish before reacting

const ctl = (channel, type) => channel.controls.items.find((c) => c.controlType.value === type);

/** A control's number. After a dB write the SDK's own copy is the FloatLiteral it sent, until LUNA pushes. */
const num = (v) => Number(v !== null && typeof v === 'object' ? v.value : v);

/** A channel's input trim controls: one on a mono channel, left (and right, unlinked) on a stereo one. */
const trimControls = (channel) => {
  const left = ctl(channel, 'input_trim_left');
  if (!left) return [ctl(channel, 'input_trim_mono')].filter(Boolean);
  const right = ctl(channel, 'input_trim_link')?.on === false ? ctl(channel, 'input_trim_right') : undefined;
  return [left, right].filter(Boolean);
};

const AddOnLogic = {
  MODES,
  DIM_DEFAULT,
  STORE,

  // ---------------------------------------------------------------- the Dim dial
  // Fully left is Off (−∞); the rest of the travel is −60 to 0 dB in 1 dB steps.

  DIM_MIN: -60,

  /** Dial position 0..1 -> dim in dB, or null for Off. */
  knobToDim(p) {
    const x = Math.min(1, Math.max(0, p));
    if (x <= 0) return null;
    return Math.round(AddOnLogic.DIM_MIN * (1 - x)) || 0; // never -0
  },

  /** Dim in dB (null: Off) -> dial position 0..1. */
  dimToKnob(db) {
    if (db === null) return 0;
    return Math.min(1, Math.max(1 / 240, 1 - db / AddOnLogic.DIM_MIN));
  },

  dimText(db) {
    if (db === null) return 'Off';
    return db === 0 ? '0 dB' : `−${Math.abs(db)} dB`;
  },

  // ---------------------------------------------------------------- reading the session

  /** Every channel the modes act on: visible tracks, aux buses (folders included) and the master. */
  channels(session) {
    const buses = session.buses.items.filter((b) => b.busType.value === 'aux' || b.busType.value === 'master');
    return [...session.visibleTracks, ...buses];
  },

  /** Load what snapshot() reads: strips, strip controls, and each routed send's controls. */
  async load(session) {
    const chans = AddOnLogic.channels(session);
    await Promise.all(chans.map((c) => Promise.all([c.loadStrip(), c.controls.load()])));
    const busIds = new Set(session.buses.items.map((b) => b.id));
    const toBuses = (o) => (o.assignments.value ?? []).filter((a) => busIds.has(a.value)).length;
    const routed = chans.flatMap((c) => c.outputs.items.filter((o) => !o.isCue && toBuses(o) > 0));
    await Promise.all(routed.filter((o) => o.isSend).map((o) => o.controls.load()));
    // Destinations (with the handles unassign needs) arrive a beat after the assignment rows.
    // Only routes to buses count: a hardware output (the master's) has no handle to wait for.
    await Promise.all(
      routed.map((o) =>
        Luna.settle(() => o.destinations.value.filter((d) => busIds.has(d.busUid)).length >= toBuses(o), 'routing', { timeoutMs: 1500 }).catch(() => {}),
      ),
    );
    return chans;
  },

  /** Read back from LUNA what plans and ledgers are built on; our own copies can be stale after a write. */
  async refresh(session) {
    await Promise.all(AddOnLogic.channels(session).flatMap((c) =>
      [ctl(c, 'solo'), ctl(c, 'solo_safe'), ...trimControls(c), c.main].filter(Boolean).map((n) => n.reload())));
  },

  /** The routing and solo state as plain data. */
  snapshot(session) {
    return AddOnLogic.channels(session).map((c) => {
      const isBus = typeof c.busType !== 'undefined';
      const kind = !isBus ? 'track' : c.isMaster ? 'master' : 'bus';
      const sends = c.outputs.items
        .filter((o) => o.isSend && o.assigned && (o.controls.items.length === 0 || !ctl(o, 'enabled') || ctl(o, 'enabled').on))
        .flatMap((o) => (o.assignments.value ?? []).map((a) => a.value).filter(Boolean));
      const trim = trimControls(c)[0];
      return {
        id: c.id,
        name: c.name.value ?? c.id,
        kind,
        soloed: ctl(c, 'solo')?.on === true,
        soloSafe: ctl(c, 'solo_safe')?.on === true,
        trimDb: trim ? num(trim.real.value) : null,
        // The rows, not destinations: those fill in later, and a main that looks unrouted would be
        // made solo safe without its dry being cut.
        mains: (c.main.assignments.value ?? []).map((a) => a.value).filter(Boolean),
        sends,
      };
    });
  },

  // ---------------------------------------------------------------- pure planning

  /** Walk the routing from `start` ids. `back` walks against the signal; `sends` follows sends too. */
  walk(snap, start, { back = false, sends = true } = {}) {
    const byId = new Map(snap.map((c) => [c.id, c]));
    const next = new Map(snap.map((c) => [c.id, []]));
    for (const c of snap) {
      for (const dest of [...c.mains, ...(sends ? c.sends : [])]) {
        if (!byId.has(dest)) continue;
        if (back) next.get(dest).push(c.id);
        else next.get(c.id).push(dest);
      }
    }
    const seen = new Set();
    const queue = [...start];
    while (queue.length) {
      for (const n of next.get(queue.shift()) ?? []) {
        if (!seen.has(n)) {
          seen.add(n);
          queue.push(n);
        }
      }
    }
    return seen;
  },

  /** A soloed bus that something sends to. */
  fxBuses(snap) {
    const sentTo = new Set(snap.flatMap((c) => c.sends));
    return snap.filter((c) => c.kind === 'bus' && c.soloed && sentTo.has(c.id));
  },

  /**
   * What Solo FX changes: { safe: [id], cut: [{ id, busUids }], trims: [] }. Only subs that send
   * to a soloed FX bus, never tracks:
   *   Only FX buses soloed   every such sub is solo safe (LUNA would mute it) with output none.
   *   Anything else as well  no solo safe: it holds the whole sub open, so soloing one member
   *                          would not silence the rest. Such subs in the soloed channel's path
   *                          get output none, and LUNA's own solo narrows what reaches them.
   */
  planSoloFx(snap) {
    const plan = { safe: [], cut: [], trims: [] };
    const fxIds = new Set(AddOnLogic.fxBuses(snap).map((c) => c.id));
    const known = new Set(snap.map((c) => c.id));
    const others = snap.filter((c) => c.soloed && !fxIds.has(c.id) && c.kind !== 'master').map((c) => c.id);
    const path = AddOnLogic.walk(snap, others, { sends: false });
    const subs = snap.filter((c) => c.kind === 'bus' && !c.soloed && c.sends.some((d) => fxIds.has(d))
      && (others.length === 0 || path.has(c.id)));
    const inside = new Set([...fxIds, ...subs.map((c) => c.id)]);
    for (const c of subs) {
      const leaving = c.mains.filter((m) => !inside.has(m));
      // A hardware output can't be put back once removed, so leave such a sub to LUNA's own solo.
      if (leaving.some((m) => !known.has(m))) continue;
      if (others.length === 0 && !c.soloSafe) plan.safe.push(c.id);
      if (leaving.length) plan.cut.push({ id: c.id, busUids: leaving });
    }
    return plan;
  },

  /** What Solo in Front changes: { safe: [id], cut: [], trims: [{ id, db }] }. db null: fully off. */
  planSif(snap, dimDb) {
    const plan = { safe: [], cut: [], trims: [] };
    const soloed = snap.filter((c) => c.soloed && c.kind !== 'master');
    if (soloed.length === 0) return plan;
    const ids = soloed.map((c) => c.id);
    const busIds = soloed.filter((c) => c.kind === 'bus').map((c) => c.id);
    const audible = new Set([
      ...ids,
      ...AddOnLogic.walk(snap, ids), // what a soloed channel feeds: its subs, its FX returns, master
      ...AddOnLogic.walk(snap, busIds, { back: true, sends: false }), // a soloed sub's members
    ]);
    // Dim each signal once, where it enters the audible part: KICK -> DRUM KIT -> master dims
    // DRUM KIT, not KICK too. A bus whose every input is already dimmed (a reverb fed only by
    // dimmed channels) is left alone, or its return would drop twice.
    const inputs = new Map(snap.map((c) => [c.id, []]));
    for (const c of snap) for (const d of [...c.mains, ...c.sends]) inputs.get(d)?.push(c.id);
    const dimmed = new Map();
    const isDimmed = (id) => {
      if (dimmed.has(id)) return dimmed.get(id);
      dimmed.set(id, false); // routing has no loops, but never recurse forever
      const c = snap.find((x) => x.id === id);
      const ins = inputs.get(id);
      const fedDimmed = ins.length > 0 && ins.every((i) => isDimmed(i));
      const entersAudible = [...c.mains, ...c.sends].some((d) => audible.has(d));
      const dim = !audible.has(id) && c.kind !== 'master' && entersAudible && !fedDimmed;
      dimmed.set(id, dim || (!audible.has(id) && fedDimmed));
      return dimmed.get(id);
    };
    for (const c of snap) {
      if (audible.has(c.id) || c.kind === 'master') continue;
      if (!c.soloSafe) plan.safe.push(c.id);
      const ins = inputs.get(c.id);
      const fedDimmed = ins.length > 0 && ins.every((i) => isDimmed(i));
      const entersAudible = [...c.mains, ...c.sends].some((d) => audible.has(d));
      if (!entersAudible || fedDimmed || c.trimDb === null || !Number.isFinite(c.trimDb)) continue;
      plan.trims.push({ id: c.id, db: dimDb === null ? null : Math.min(12, c.trimDb + dimDb) });
    }
    return plan;
  },

  plan(snap, mode, dimDb) {
    if (mode === 'solo_fx') return AddOnLogic.planSoloFx(snap);
    if (mode === 'sif') return AddOnLogic.planSif(snap, dimDb);
    return { safe: [], cut: [], trims: [] };
  },

  isEmpty(plan) {
    return plan.safe.length === 0 && plan.cut.length === 0 && plan.trims.length === 0;
  },

  /** What decides the plan: the mode, the dim and who is soloed. Same key, nothing to redo. */
  soloKey(snap, mode, dimDb) {
    const soloed = snap.filter((c) => c.soloed).map((c) => c.id).sort();
    return JSON.stringify([mode, mode === 'sif' ? dimDb : 0, soloed]);
  },

  /** One line for the window. */
  describe(snap, mode, plan, refused = []) {
    const name = (id) => snap.find((c) => c.id === id)?.name ?? id;
    if (mode === 'normal') return "LUNA's normal solo";
    if (mode === 'solo_fx' && AddOnLogic.fxBuses(snap).length === 0) return 'Solo an FX bus to hear it wet';
    if (mode !== 'solo_fx' && AddOnLogic.isEmpty(plan)) return 'Solo something to hear it in front';
    if (mode === 'solo_fx') {
      const fx = AddOnLogic.fxBuses(snap).map((c) => c.name).join(', ');
      const dry = plan.cut.filter((c) => !refused.includes(c.id)).map((c) => name(c.id)).join(', ');
      return `${fx} wet only` + (dry ? ` · dry off: ${dry}` : '');
    }
    const dimmed = plan.trims.filter((x) => !refused.includes(x.id)).length;
    return `${dimmed} channel${dimmed === 1 ? '' : 's'} dimmed`;
  },

  // ---------------------------------------------------------------- engine actions

  /** Write a trim in dB (null: fully off). `rightOffset`: how far an unlinked right side sits from the left. */
  async setTrim(channel, db, rightOffset = 0) {
    for (const [i, c] of trimControls(channel).entries()) {
      if (db === null) await c.normalized.set(0);
      else await c.real.set(Luna.float(Math.min(12, db + (i === 1 ? rightOffset : 0))));
    }
  },

  /** The original value of everything `plan` changes. `old`: a ledger already in effect, whose originals stand. */
  ledgerFor(session, plan, old = null) {
    const byId = new Map(AddOnLogic.channels(session).map((c) => [c.id, c]));
    return {
      safe: plan.safe.filter((id) => byId.has(id) && ctl(byId.get(id), 'solo_safe')),
      cut: plan.cut.filter((c) => byId.has(c.id)).map((c) => ({ id: c.id, busUids: [...c.busUids] })),
      trims: plan.trims.filter((x) => byId.has(x.id)).map((x) => {
        const was = old?.trims.find((o) => o.id === x.id);
        if (was) return was;
        const [left, right] = trimControls(byId.get(x.id));
        return { id: x.id, left: left?.normalized.value ?? null, right: right?.normalized.value ?? null, db: num(left?.real.value), rightDb: right ? num(right.real.value) : null };
      }),
    };
  },

  /** The snapshot as it would be without `ledger` in effect: what the next plan is made from. */
  original(snap, ledger) {
    if (!ledger) return snap;
    const safe = new Set(ledger.safe);
    return snap.map((c) => {
      const cut = ledger.cut.find((x) => x.id === c.id);
      const trim = ledger.trims.find((x) => x.id === c.id);
      return {
        ...c,
        soloSafe: safe.has(c.id) ? false : c.soloSafe,
        mains: cut ? [...new Set([...c.mains, ...cut.busUids])] : c.mains,
        trimDb: trim && Number.isFinite(trim.db) ? trim.db : c.trimDb,
      };
    });
  },

  /** What is in ledger `a` and not in `b`: what has to go back when `b` takes over from `a`. */
  dropped(a, b) {
    const without = (id, list) => !list.some((x) => x.id === id);
    return {
      safe: a.safe.filter((id) => !b.safe.includes(id)),
      trims: a.trims.filter((x) => without(x.id, b.trims)),
      cut: a.cut
        .map((x) => ({ id: x.id, busUids: x.busUids.filter((u) => !b.cut.some((y) => y.id === x.id && y.busUids.includes(u))) }))
        .filter((x) => x.busUids.length),
    };
  },

  /** Both ledgers' entries, saved while one takes over from the other. */
  union(a, b) {
    const extra = AddOnLogic.dropped(a, b);
    return { safe: [...b.safe, ...extra.safe], trims: [...b.trims, ...extra.trims], cut: [...b.cut, ...extra.cut] };
  },

  /**
   * Apply a plan as one undo step. Each channel is dimmed or cut first and made solo safe only
   * after that worked: a channel that refuses, and whatever feeds it, stays with LUNA's own solo,
   * so a refusal can never leave it playing dry at full level. `old` is the ledger in effect: what
   * the new plan no longer wants goes back afterwards, and what it still wants is never touched,
   * so dry does not flash through. Returns { refused: [id], failed: [what did not go back] }.
   */
  async apply(session, plan, name, ledger = AddOnLogic.ledgerFor(session, plan), snap = AddOnLogic.snapshot(session), old = null) {
    const byId = new Map(AddOnLogic.channels(session).map((c) => [c.id, c]));
    const refused = new Set();
    let failed = [];
    const attempt = async (id, fn) => {
      try {
        await fn(byId.get(id));
      } catch {
        refused.add(id);
      }
    };
    await session.transaction(`A Better Solo: ${name}`, async () => {
      for (const cut of ledger.cut) {
        await attempt(cut.id, async ({ main }) => {
          const found = () => main.destinations.value.filter((d) => cut.busUids.includes(d.busUid));
          const there = (main.assignments.value ?? []).filter((a) => cut.busUids.includes(a.value)).length;
          if (there === 0) return; // already cut
          await Luna.settle(() => found().length >= there, 'routing', { timeoutMs: 1500 });
          for (const d of found()) await main.unassign(d);
        });
      }
      for (const x of plan.trims) {
        if (!byId.has(x.id)) continue;
        const was = ledger.trims.find((o) => o.id === x.id);
        const rightOffset = Number.isFinite(was?.rightDb) ? was.rightDb - was.db : 0;
        await attempt(x.id, (c) => AddOnLogic.setTrim(c, x.db, rightOffset));
      }
      const left = new Set([...refused, ...AddOnLogic.walk(snap, refused, { back: true })]);
      for (const id of ledger.safe) {
        const safe = ctl(byId.get(id), 'solo_safe');
        if (!left.has(id) && !safe.on) await attempt(id, () => safe.real.set(true));
      }
      if (old) failed = await AddOnLogic.restore(session, AddOnLogic.dropped(old, ledger));
    });
    return { refused: [...refused], failed };
  },

  /**
   * Write a ledger's original values back, as one undo step. Never presses Undo: an undo can
   * take away the user's own edits. One refused write does not stop the rest. Returns what
   * could not be put back. Reads
   * each value back from LUNA first: our own copy can be stale.
   */
  async restore(session, ledger) {
    const byId = new Map(AddOnLogic.channels(session).map((c) => [c.id, c]));
    const failed = [];
    const attempt = async (id, fn) => {
      const c = byId.get(id);
      if (!c) return;
      try {
        await fn(c);
      } catch (e) {
        failed.push(`${c.name.value ?? id}: ${e.message}`);
      }
    };
    await session.transaction('A Better Solo: restore', async () => {
      for (const id of ledger.safe) {
        await attempt(id, async (c) => {
          const safe = ctl(c, 'solo_safe');
          if (!safe) return;
          await safe.reload();
          if (safe.on) await safe.real.set(false);
        });
      }
      for (const x of ledger.trims) {
        await attempt(x.id, async (c) => {
          const was = [x.left, x.right];
          for (const [i, trim] of trimControls(c).entries()) {
            if (was[i] === null) continue;
            await trim.reload();
            if (Math.abs(trim.normalized.value - was[i]) > 1e-6) await trim.normalized.set(was[i]);
          }
        });
      }
      for (const cut of ledger.cut) {
        await attempt(cut.id, async (c) => {
          const have = new Set((c.main.assignments.value ?? []).map((a) => a.value));
          for (const bus of cut.busUids) if (!have.has(bus) && byId.has(bus)) await c.main.assign(bus);
        });
      }
    });
    return failed;
  },

  /** True while any change in `ledger` is still in the session (an Undo can bring one back). */
  leftovers(session, ledger) {
    if (!ledger) return false;
    const byId = new Map(AddOnLogic.channels(session).map((c) => [c.id, c]));
    if (ledger.safe.some((id) => byId.get(id) && ctl(byId.get(id), 'solo_safe')?.on)) return true;
    if (ledger.cut.some((cut) => {
      const c = byId.get(cut.id);
      if (!c) return false;
      const have = new Set((c.main.assignments.value ?? []).map((a) => a.value));
      return cut.busUids.some((b) => byId.has(b) && !have.has(b));
    })) return true;
    return ledger.trims.some((t) => {
      const left = byId.get(t.id) && trimControls(byId.get(t.id))[0];
      return left && t.left !== null && Math.abs(left.normalized.value - t.left) > 1e-6;
    });
  },

  // ---------------------------------------------------------------- one page in charge

  /**
   * Which open page acts on the session. LUNA lists every open page of this Add On (window,
   * browser panel); the one with the lowest instance id is in charge, the rest only show the
   * state. A page outside LUNA (a browser preview) acts only when LUNA has none open.
   */
  isLeader(myInstanceId, openInstanceIds) {
    const ids = [...openInstanceIds].map(String).sort();
    if (!myInstanceId) return ids.length === 0;
    return ids.length === 0 || ids[0] === String(myInstanceId);
  },
};

/**
 * Follows one session: watches LUNA's solos, the mode and the dim, and keeps exactly one plan
 * applied. Persists the mode, the dim and the live ledger in session storage, so a crash mid-solo
 * is put right the next time the Add On opens.
 */
class SoloModes {
  constructor(session, { onState } = {}) {
    this.session = session;
    this.onState = onState ?? (() => {});
    this.mode = 'normal';
    this.dimDb = DIM_DEFAULT;
    this.applied = null; // { key, ledger, snap, plan }
    this.lastLedger = null; // the last restored change, to notice an Undo bringing it back
    this.leftover = false;
    this.failure = null; // { key, message }: this solo set was refused; not retried until it changes
    this.status = '';
    this.queue = Promise.resolve();
    this.busy = false;
    this.dirty = false;
    this.stopped = false;
    this.releases = [];
    this.channelReleases = [];
    this.store = session.storage.context(STORE);
    this.undoUid = session.property('undo_uid');
  }

  async start() {
    await this.store.load().catch(() => {});
    this.mode = this.read('settings', 'mode') ?? 'normal';
    this.dimDb = this.read('settings', 'dim') === undefined ? DIM_DEFAULT : this.read('settings', 'dim');
    const leftover = this.read('state', 'ledger');
    await AddOnLogic.load(this.session);
    if (leftover) {
      await this.restoreLedger(leftover);
    }
    this.watchChannels();
    this.releases.push(this.session.tracks.onChange(() => this.watchChannels()));
    this.releases.push(this.session.buses.onChange(() => this.watchChannels()));
    this.releases.push(this.undoUid.onChange(() => this.onUndoMoved()));
    await this.schedule();
  }

  read(record, field) {
    const v = this.store.value(record, field).value;
    return v === null ? undefined : v;
  }

  async write(record, field, value) {
    const prop = this.store.value(record, field);
    if (prop.value === undefined) await this.store.add(record, field, value);
    else await this.store.set(record, field, value);
  }

  watchChannels() {
    for (const u of this.channelReleases) u();
    this.channelReleases = [];
    const chans = AddOnLogic.channels(this.session);
    Promise.all(chans.map((c) => Promise.all([c.loadStrip(), c.controls.load()]))).then(() => {
      if (this.stopped) return;
      for (const c of chans) {
        const solo = ctl(c, 'solo');
        if (solo) this.channelReleases.push(solo.real.onChange(() => this.schedule()));
      }
      this.schedule();
    });
  }

  async setMode(mode) {
    this.mode = mode;
    await this.write('settings', 'mode', mode);
    return this.schedule();
  }

  async setDim(db) {
    this.dimDb = db;
    await this.write('settings', 'dim', db);
    return this.schedule();
  }

  /** Run reconcile() one at a time; changes that arrive meanwhile fold into one more run. */
  schedule() {
    if (this.stopped) return this.queue;
    if (this.busy) {
      this.dirty = true;
      return this.queue;
    }
    this.queue = this.queue.then(async () => {
      do {
        this.dirty = false;
        this.busy = true;
        try {
          await this.reconcile();
        } catch (e) {
          this.status = `error: ${e.message}`;
          this.onState(this);
        } finally {
          this.busy = false;
        }
      } while (this.dirty && !this.stopped);
    });
    return this.queue;
  }

  async reconcile() {
    await AddOnLogic.load(this.session);
    // Wait for the user's solo click to finish. LUNA pushes the new solo while the button is
    // still touched, and an edit inside that touch makes LUNA drop the solos (measured live).
    await new Promise((r) => setTimeout(r, SETTLE_MS));
    const solos = AddOnLogic.channels(this.session).map((c) => ctl(c, 'solo')).filter(Boolean);
    await Luna.settle(() => solos.every((c) => !c.touchCount.value), 'solo release', { timeoutMs: 3000 }).catch(() => {});
    if (this.stopped) return;
    let snap = AddOnLogic.snapshot(this.session);
    const key = AddOnLogic.soloKey(snap, this.mode, this.dimDb);
    if (this.applied?.key === key) return this.report(this.applied.snap, this.applied.plan);
    if (this.failure?.key === key) return this.report(snap);
    this.failure = null;
    if (this.unrestored && !(await this.restoreLedger(this.unrestored))) return this.report(snap);
    // An Undo brought an earlier change back; clear it before planning on top of it.
    if (!this.applied && this.leftover) await this.putBackNow();
    const old = this.applied?.ledger ?? null;
    await AddOnLogic.refresh(this.session);
    snap = AddOnLogic.original(AddOnLogic.snapshot(this.session), old);
    const plan = AddOnLogic.plan(snap, this.mode, this.dimDb);
    if (AddOnLogic.isEmpty(plan)) {
      this.applied = null;
      if (old) {
        this.lastLedger = old;
        if (!(await this.restoreLedger(old))) return this.report(snap);
      }
      return this.report(snap, plan);
    }
    // Saved before the first write, so nothing that fails part way is ever unrecorded.
    const ledger = AddOnLogic.ledgerFor(this.session, plan, old);
    const both = old ? AddOnLogic.union(old, ledger) : ledger;
    await this.write('state', 'ledger', both);
    try {
      const name = this.mode === 'sif' ? 'Solo in Front' : 'Solo FX';
      const { refused, failed } = await AddOnLogic.apply(this.session, plan, name, ledger, snap, old);
      // Anything that did not go back stays in the ledger, and is tried again with the next restore.
      const kept = failed.length ? both : ledger;
      this.applied = { key, ledger: kept, snap, plan, refused };
      await this.write('state', 'ledger', kept);
    } catch (e) {
      // LUNA's abort does not take back what was already written (measured live).
      this.applied = null;
      this.failure = { key, message: e.message };
      await this.restoreLedger(both);
    }
    this.report(snap, plan);
  }

  /** Put a ledger back. False when something would not go back: it stays saved and is retried. */
  async restoreLedger(ledger) {
    const failed = await AddOnLogic.restore(this.session, ledger).catch((e) => [e.message]);
    this.unrestored = failed.length ? ledger : null;
    this.unrestoredWhy = failed.join('; ');
    if (failed.length === 0) await this.write('state', 'ledger', null);
    return failed.length === 0;
  }

  report(snap, plan) {
    this.status = AddOnLogic.describe(snap, this.mode, plan ?? AddOnLogic.plan(snap, this.mode, this.dimDb), this.applied?.refused);
    if (this.applied?.refused.length) {
      const name = (id) => snap.find((c) => c.id === id)?.name ?? id;
      this.status += ` · LUNA refused: ${this.applied.refused.map(name).join(', ')}`;
    }
    if (this.failure) this.status = `LUNA refused the change, so this is LUNA's normal solo (${this.failure.message})`;
    if (this.unrestored) this.status = `Not put back yet: ${this.unrestoredWhy}. Change a solo to try again.`;
    if (this.leftover) this.status = 'Undo brought back a solo change. Put it back to restore your mix.';
    this.onState(this);
  }

  /**
   * LUNA's undo position moved. The Add On never undoes anything itself; it only notices when
   * the user's Undo brought a restored solo change back, and offers to put it back.
   */
  onUndoMoved() {
    if (this.busy || this.applied || this.stopped) return;
    setTimeout(() => {
      if (this.busy || this.applied || this.stopped) return;
      const was = this.leftover;
      this.leftover = AddOnLogic.leftovers(this.session, this.lastLedger);
      if (was !== this.leftover) this.report(AddOnLogic.snapshot(this.session));
    }, 300);
  }

  async putBackNow() {
    if (this.lastLedger) await AddOnLogic.restore(this.session, this.lastLedger);
    this.leftover = false;
  }

  /** The "Put back" button. */
  putBack() {
    this.queue = this.queue.then(async () => {
      this.busy = true;
      try {
        await this.putBackNow();
      } finally {
        this.busy = false;
      }
      this.report(AddOnLogic.snapshot(this.session));
    });
    return this.queue;
  }

  /** Put the session back and stop watching. */
  async stop() {
    this.stopped = true;
    for (const u of [...this.releases, ...this.channelReleases]) u();
    this.releases = [];
    this.channelReleases = [];
    await this.queue;
    if (this.applied) {
      await this.restoreLedger(this.applied.ledger);
      this.applied = null;
    }
  }
}

globalThis.AddOnLogic = AddOnLogic;
globalThis.SoloModes = SoloModes;
