// A Better Solo: logic that does not touch the DOM, so tests can exercise it against Luna.MockEngine.
//
// The Add On never adds solo buttons. It watches LUNA's own solos and, depending on the mode,
// changes a few things for as long as the solo lasts:
//
//   Solo FX        A soloed FX bus (a bus that something sends to) plays wet only, fed by every
//                  channel upstream of it, however deep. Feeders are made solo safe so LUNA does
//                  not mute them, and the main outputs that would carry their dry signal out of
//                  the feed network are unassigned. Sends stay post-fader, so fader automation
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

  /** The routing and solo state as plain data. */
  snapshot(session) {
    return AddOnLogic.channels(session).map((c) => {
      const isBus = typeof c.busType !== 'undefined';
      const kind = !isBus ? 'track' : c.isMaster ? 'master' : 'bus';
      const sends = c.outputs.items
        .filter((o) => o.isSend && o.assigned && (o.controls.items.length === 0 || !ctl(o, 'enabled') || ctl(o, 'enabled').on))
        .flatMap((o) => o.destinations.value.map((d) => d.busUid).filter(Boolean));
      const trim = ctl(c, 'input_trim_left');
      return {
        id: c.id,
        name: c.name.value ?? c.id,
        kind,
        soloed: ctl(c, 'solo')?.on === true,
        soloSafe: ctl(c, 'solo_safe')?.on === true,
        trimDb: trim ? Number(trim.real.value) : null,
        mains: c.main.destinations.value.map((d) => d.busUid).filter(Boolean),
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

  /** What Solo FX changes: { safe: [id], cut: [{ id, busUids }], trims: [] }. */
  planSoloFx(snap) {
    const plan = { safe: [], cut: [], trims: [] };
    const fx = AddOnLogic.fxBuses(snap);
    if (fx.length === 0) return plan;
    const fxIds = new Set(fx.map((c) => c.id));
    const byId = new Map(snap.map((c) => [c.id, c]));
    // Every channel whose signal reaches a soloed FX bus, at any depth.
    const feeders = AddOnLogic.walk(snap, fxIds, { back: true });
    for (const id of fxIds) feeders.delete(id);
    for (const id of [...feeders]) if (byId.get(id).kind === 'master') feeders.delete(id);
    // A soloed track (or non-FX bus) plays as LUNA plays it: dry, through its own main path.
    const others = snap.filter((c) => c.soloed && !fxIds.has(c.id) && c.kind !== 'master').map((c) => c.id);
    const keep = new Set([...others, ...AddOnLogic.walk(snap, others, { sends: false })]);
    const inside = new Set([...feeders, ...fxIds]);
    for (const id of feeders) {
      const c = byId.get(id);
      if (!c.soloSafe && !c.soloed) plan.safe.push(id);
      if (keep.has(id)) continue;
      const leaving = c.mains.filter((m) => !inside.has(m));
      if (leaving.length) plan.cut.push({ id, busUids: leaving });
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
  describe(snap, mode, plan) {
    const name = (id) => snap.find((c) => c.id === id)?.name ?? id;
    if (mode === 'normal') return "LUNA's normal solo";
    if (AddOnLogic.isEmpty(plan)) return mode === 'solo_fx' ? 'Solo an FX bus to hear it wet' : 'Solo something to hear it in front';
    if (mode === 'solo_fx') {
      const fx = AddOnLogic.fxBuses(snap).map((c) => c.name).join(', ');
      const dry = plan.cut.map((c) => name(c.id)).join(', ');
      return `${fx} wet only` + (dry ? ` · dry off: ${dry}` : '');
    }
    return `${plan.trims.length} channel${plan.trims.length === 1 ? '' : 's'} dimmed`;
  },

  // ---------------------------------------------------------------- engine actions

  trimControl(channel) {
    return ctl(channel, 'input_trim_left');
  },

  /** Write a trim in dB (null: fully off). Writes both sides when LUNA's trim link is off. */
  async setTrim(channel, db) {
    const linked = ctl(channel, 'input_trim_link')?.on !== false;
    const sides = linked ? ['input_trim_left'] : ['input_trim_left', 'input_trim_right'];
    for (const side of sides) {
      const c = ctl(channel, side);
      if (!c) continue;
      if (db === null) await c.normalized.set(0);
      else await c.real.set(Luna.float(db));
    }
  },

  /**
   * Apply a plan as one undo step and return the ledger that undoes it: the original value of
   * everything changed.
   */
  async apply(session, plan, name) {
    const byId = new Map(AddOnLogic.channels(session).map((c) => [c.id, c]));
    const ledger = { safe: [], cut: [], trims: [] };
    await session.transaction(`A Better Solo: ${name}`, async () => {
      for (const id of plan.safe) {
        const c = byId.get(id);
        if (!c) continue;
        await ctl(c, 'solo_safe').real.set(true);
        ledger.safe.push(id);
      }
      for (const t of plan.trims) {
        const c = byId.get(t.id);
        if (!c) continue;
        const left = ctl(c, 'input_trim_left');
        const right = ctl(c, 'input_trim_right');
        ledger.trims.push({ id: t.id, left: left?.normalized.value ?? null, right: right?.normalized.value ?? null });
        await AddOnLogic.setTrim(c, t.db);
      }
      for (const cut of plan.cut) {
        const c = byId.get(cut.id);
        if (!c) continue;
        const gone = [];
        for (const d of [...c.main.destinations.value]) {
          if (!cut.busUids.includes(d.busUid)) continue;
          await c.main.unassign(d);
          gone.push(d.busUid);
        }
        if (gone.length) ledger.cut.push({ id: cut.id, busUids: gone });
      }
    });
    return ledger;
  },

  /**
   * Write a ledger's original values back, as one undo step. Never presses Undo: an undo can
   * take away the user's own edits (a plugin swap made while soloed), so the Add On only ever
   * writes back what it changed, and only where it is still changed.
   */
  async restore(session, ledger) {
    const byId = new Map(AddOnLogic.channels(session).map((c) => [c.id, c]));
    await session.transaction('A Better Solo: restore', async () => {
      for (const id of ledger.safe) {
        const c = byId.get(id);
        if (c && ctl(c, 'solo_safe')?.on) await ctl(c, 'solo_safe').real.set(false);
      }
      for (const t of ledger.trims) {
        const c = byId.get(t.id);
        if (!c) continue;
        const left = ctl(c, 'input_trim_left');
        if (t.left !== null && left && left.normalized.value !== t.left) await left.normalized.set(t.left);
        const right = ctl(c, 'input_trim_right');
        if (t.right !== null && right && ctl(c, 'input_trim_link')?.on === false && right.normalized.value !== t.right) {
          await right.normalized.set(t.right);
        }
      }
      for (const cut of ledger.cut) {
        const c = byId.get(cut.id);
        if (!c) continue;
        const have = new Set(c.main.destinations.value.map((d) => d.busUid));
        for (const bus of cut.busUids) if (!have.has(bus) && byId.has(bus)) await c.main.assign(bus);
      }
    });
  },

  /** True while any change in `ledger` is still in the session (an Undo can bring one back). */
  leftovers(session, ledger) {
    if (!ledger) return false;
    const byId = new Map(AddOnLogic.channels(session).map((c) => [c.id, c]));
    if (ledger.safe.some((id) => byId.get(id) && ctl(byId.get(id), 'solo_safe')?.on)) return true;
    if (ledger.cut.some((cut) => {
      const c = byId.get(cut.id);
      if (!c) return false;
      const have = new Set(c.main.destinations.value.map((d) => d.busUid));
      return cut.busUids.some((b) => byId.has(b) && !have.has(b));
    })) return true;
    return ledger.trims.some((t) => {
      const left = byId.get(t.id) && ctl(byId.get(t.id), 'input_trim_left');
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
      await AddOnLogic.restore(this.session, leftover).catch(() => {});
      await this.write('state', 'ledger', null);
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
    if (this.applied) {
      await AddOnLogic.restore(this.session, this.applied.ledger);
      this.lastLedger = this.applied.ledger;
      this.applied = null;
      await this.write('state', 'ledger', null);
    } else if (this.leftover) {
      // An Undo brought an earlier change back; clear it before planning on top of it.
      await this.putBackNow();
    }
    snap = AddOnLogic.snapshot(this.session);
    const plan = AddOnLogic.plan(snap, this.mode, this.dimDb);
    if (!AddOnLogic.isEmpty(plan)) {
      const ledger = await AddOnLogic.apply(this.session, plan, this.mode === 'sif' ? 'Solo in Front' : 'Solo FX');
      this.applied = { key, ledger, snap, plan };
      await this.write('state', 'ledger', ledger);
    }
    this.report(snap, plan);
  }

  report(snap, plan) {
    this.status = AddOnLogic.describe(snap, this.mode, plan ?? AddOnLogic.plan(snap, this.mode, this.dimDb));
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
      await AddOnLogic.restore(this.session, this.applied.ledger);
      this.applied = null;
      await this.write('state', 'ledger', null);
    }
  }
}

globalThis.AddOnLogic = AddOnLogic;
globalThis.SoloModes = SoloModes;
