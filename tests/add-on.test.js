// Runs against plain snapshots and Luna.MockEngine: no LUNA needed. `npm test`.
import { describe, expect, it } from 'vitest';
import { Luna } from '@uaudio/luna-builder-sdk';

globalThis.Luna = Luna; // logic.js is a classic script that reads the Luna global
await import('../logic.js');
const logic = globalThis.AddOnLogic;

// ---------------------------------------------------------------- planning (pure)

const ch = (id, o = {}) => ({ id, name: id, kind: 'track', soloed: false, soloSafe: false, trimDb: 0, mains: ['M'], sends: [], ...o });
/** The test session: KICK/SNR/HH -> DRUM KIT; DRUM KIT and Guitar send to VERB; Vocal, Bass dry. */
function mix(soloed = [], extra = []) {
  const snap = [
    ch('KICK', { mains: ['DK'] }),
    ch('SNR', { mains: ['DK'] }),
    ch('HH', { mains: ['DK'] }),
    ch('Guitar', { sends: ['VERB'] }),
    ch('Vocal'),
    ch('Bass'),
    ch('DK', { kind: 'bus', sends: ['VERB'] }),
    ch('VERB', { kind: 'bus' }),
    ...extra,
    ch('M', { kind: 'master', mains: [] }),
  ];
  return snap.map((c) => ({ ...c, soloed: soloed.includes(c.id) }));
}
const ids = (plan) => ({ safe: plan.safe.sort(), cut: plan.cut.map((c) => `${c.id}>${c.busUids.join('+')}`).sort(), trims: plan.trims.map((t) => `${t.id}${t.db === null ? 'off' : t.db}`).sort() });

describe('Solo FX plan', () => {
  it('protects and cuts only the sub that sends to a soloed reverb', () => {
    expect(ids(logic.planSoloFx(mix(['VERB'])))).toEqual({ safe: ['DK'], cut: ['DK>M'], trims: [] });
  });

  it('drops solo safe but keeps dry off when a member is soloed too, at any depth', () => {
    const snap = (...soloed) => [ch('KICK1', { mains: ['KSUB'] }), ch('KSUB', { kind: 'bus', mains: ['DK'] }), ...mix()]
      .map((c) => ({ ...c, soloed: soloed.includes(c.id) }));
    for (const member of ['SNR', 'KSUB', 'KICK1']) {
      expect(ids(logic.planSoloFx(snap('VERB', member)))).toEqual({ safe: [], cut: ['DK>M'], trims: [] });
    }
    expect(ids(logic.planSoloFx(snap('VERB')))).toEqual({ safe: ['DK'], cut: ['DK>M'], trims: [] });
  });

  it('leaves the sub to LUNA when the other solo does not go through it', () => {
    expect(logic.isEmpty(logic.planSoloFx(mix(['VERB', 'Vocal'])))).toBe(true);
    expect(logic.isEmpty(logic.planSoloFx(mix(['VERB', 'Guitar'])))).toBe(true);
  });

  it('plays a sub the user soloed as well', () => {
    expect(logic.isEmpty(logic.planSoloFx(mix(['VERB', 'DK'])))).toBe(true);
  });

  it('does nothing when no FX bus is soloed', () => {
    expect(logic.isEmpty(logic.planSoloFx(mix(['Guitar'])))).toBe(true);
    expect(logic.isEmpty(logic.planSoloFx(mix(['DK'])))).toBe(true); // a sub is not an FX bus
  });

  it('cuts a sub the user already made solo safe, without claiming the flag', () => {
    const snap = mix(['VERB']).map((c) => (c.id === 'DK' ? { ...c, soloSafe: true } : c));
    expect(ids(logic.planSoloFx(snap))).toEqual({ safe: [], cut: ['DK>M'], trims: [] });
  });

  it('says wet only when direct senders are all there is', () => {
    const snap = mix(['VERB']).filter((c) => c.id !== 'DK');
    const plan = logic.planSoloFx(snap);
    expect(logic.isEmpty(plan)).toBe(true);
    expect(logic.describe(snap, 'solo_fx', plan)).toBe('VERB wet only');
  });
});

describe('Solo in Front plan', () => {
  it('dims everything outside the solo, each signal once', () => {
    const plan = ids(logic.planSif(mix(['Vocal']), -20));
    expect(plan.trims).toEqual(['Bass-20', 'DK-20', 'Guitar-20']); // not KICK/SNR/HH (DK dims them), not VERB (fed dimmed)
    expect(plan.safe).toEqual(['Bass', 'DK', 'Guitar', 'HH', 'KICK', 'SNR', 'VERB']);
  });

  it("keeps a soloed track's sub and reverb at full level", () => {
    const plan = ids(logic.planSif(mix(['KICK']), -20));
    expect(plan.trims).toEqual(['Bass-20', 'Guitar-20', 'HH-20', 'SNR-20', 'Vocal-20']);
    expect(plan.safe).not.toContain('DK');
    expect(plan.safe).not.toContain('VERB');
  });

  it("keeps a soloed sub's members at full level", () => {
    const plan = ids(logic.planSif(mix(['DK']), -20));
    expect(plan.safe).toEqual(['Bass', 'Guitar', 'Vocal']);
  });

  it('dims relative to the existing trim, and fully off for Off', () => {
    const snap = mix(['Vocal']).map((c) => (c.id === 'Bass' ? { ...c, trimDb: -3 } : c));
    expect(ids(logic.planSif(snap, -20)).trims).toContain('Bass-23');
    expect(ids(logic.planSif(snap, null)).trims).toContain('Bassoff');
  });

  it('does nothing with no solo', () => {
    expect(logic.isEmpty(logic.planSif(mix([]), -20))).toBe(true);
  });
});

describe('solo key', () => {
  it('changes with the mode, the dim in Solo in Front, and the solos', () => {
    const a = logic.soloKey(mix(['VERB']), 'solo_fx', -20);
    expect(logic.soloKey(mix(['VERB']), 'solo_fx', -30)).toBe(a); // dim does not matter for Solo FX
    expect(logic.soloKey(mix(['VERB']), 'sif', -20)).not.toBe(a);
    expect(logic.soloKey(mix(['VERB', 'Vocal']), 'solo_fx', -20)).not.toBe(a);
  });
});

// ---------------------------------------------------------------- engine (MockEngine)

/** The test session in the mock, with the strip controls LUNA has and the mock lacks. */
async function connected() {
  const engine = new Luna.MockEngine();
  engine.addSession('abc', { name: 'Demo', tracks: ['KICK', 'Guitar', 'Vocal'] });
  engine.addBus('abc', 'DK', { name: 'DRUM KIT' });
  engine.addBus('abc', 'VERB', { name: 'VERB' });
  const chans = ['/sessions/abc/tracks/KICK', '/sessions/abc/tracks/Guitar', '/sessions/abc/tracks/Vocal', '/sessions/abc/buses/DK', '/sessions/abc/buses/VERB'];
  for (const p of chans) {
    engine.addControl(`${p}/controls/solo_safe`, 'solo_safe', { discrete: true, value: 0, real: false, str: 'false', automatable: false });
    engine.addControl(`${p}/controls/input_trim_left`, 'input_trim_left', { discrete: false, value: 0, real: 0, str: '0.0', automatable: false, normalized: 0.7818182110786438 });
    engine.addControl(`${p}/controls/input_trim_link`, 'input_trim_link', { discrete: true, value: 1, real: true, str: 'true', automatable: false });
  }
  // Route: KICK -> DK -> master, DK and Guitar send to VERB, the rest -> master.
  const S = '/sessions/abc';
  const route = (from, output, to) => {
    const out = `${S}/${from}/outputs/${output}`;
    engine.setValue(out, 'assignments', []);
    engine.addAssignment(out, to.split('/').pop(), `${S}/${to}`);
  };
  route('tracks/KICK', 'main', 'buses/DK');
  route('buses/DK', 'main', 'buses/master_abc');
  route('buses/VERB', 'main', 'buses/master_abc');
  route('tracks/Guitar', 'main', 'buses/master_abc');
  route('tracks/Vocal', 'main', 'buses/master_abc');
  route('buses/DK', 'send_0', 'buses/VERB');
  route('tracks/Guitar', 'send_0', 'buses/VERB');
  for (const p of ['buses/DK', 'tracks/Guitar']) engine.setValue(`${S}/${p}/outputs/send_0/controls/enabled`, 'real_value', true);
  await engine.settled();
  const luna = await Luna.connect({ port_: engine.port() });
  const session = await luna.session();
  await session.ready();
  const master = session.buses.items.find((b) => b.isMaster);
  const bus = (id) => session.buses.byId(id);
  const track = (id) => session.tracks.byId(id);
  await logic.load(session);
  await engine.settled();
  return { engine, luna, session, master, bus, track };
}

const ctlOf = (c, type) => c.controls.items.find((x) => x.controlType.value === type);
const num = (v) => Number(v?.value ?? v); // the mock keeps a FloatLiteral as sent
const mains = (c) => c.main.destinations.value.map((d) => d.name);

describe('apply and restore (mock)', () => {
  it('Solo FX: makes feeders solo safe and cuts the dry, in one transaction, then restores', async () => {
    const { engine, session, bus, track } = await connected();
    await ctlOf(bus('VERB'), 'solo').real.set(true);
    await engine.settled();
    const plan = logic.planSoloFx(logic.snapshot(session));
    const before = engine.transactions.length;
    const ledger = logic.ledgerFor(session, plan);
    await logic.apply(session, plan, 'Solo FX', ledger);
    await engine.settled();
    expect(engine.transactions.slice(before)).toEqual(['begin', 'commit']);
    expect(ctlOf(bus('DK'), 'solo_safe').on).toBe(true);
    expect(ctlOf(track('KICK'), 'solo_safe').on).toBe(false);
    expect(mains(bus('DK'))).toEqual([]);
    expect(mains(track('Guitar'))).toHaveLength(1);
    expect(mains(track('KICK'))).toEqual(['DRUM KIT']);

    await logic.restore(session, ledger); // the mock has no undo_uid: restores by writing back
    await engine.settled();
    expect(ctlOf(bus('DK'), 'solo_safe').on).toBe(false);
    expect(mains(bus('DK'))).toHaveLength(1);
    expect(mains(track('Guitar'))).toHaveLength(1);
  });

  it('Solo in Front: dims trims, never faders, and restores the exact trim', async () => {
    const { engine, session, track } = await connected();
    await ctlOf(track('Vocal'), 'solo').real.set(true);
    await engine.settled();
    const gains = AddOnLogic.channels(session).map((c) => c.gain.normalized.value);
    const plan = logic.planSif(logic.snapshot(session), -20);
    const ledger = logic.ledgerFor(session, plan);
    await logic.apply(session, plan, 'Solo in Front', ledger);
    await engine.settled();
    expect(num(ctlOf(track('Guitar'), 'input_trim_left').real.value)).toBe(-20);
    expect(num(ctlOf(track('Vocal'), 'input_trim_left').real.value)).toBe(0);
    expect(AddOnLogic.channels(session).map((c) => c.gain.normalized.value)).toEqual(gains);

    await logic.restore(session, ledger);
    await engine.settled();
    expect(ctlOf(track('Guitar'), 'input_trim_left').normalized.value).toBeCloseTo(0.7818182110786438);
    expect(ctlOf(track('Guitar'), 'solo_safe').on).toBe(false);
  });

  it('SoloModes follows the solo buttons and keeps the mode in the session', async () => {
    const { engine, session, bus } = await connected();
    const c = new SoloModes(session);
    await c.start();
    await c.setMode('solo_fx');
    await ctlOf(bus('VERB'), 'solo').real.set(true);
    await engine.settled();
    await c.schedule();
    expect(mains(bus('DK'))).toEqual([]);
    expect(c.status).toMatch(/VERB wet only/);

    await ctlOf(bus('VERB'), 'solo').real.set(false);
    await engine.settled();
    await c.schedule();
    expect(mains(bus('DK'))).toHaveLength(1);
    expect(ctlOf(bus('DK'), 'solo_safe').on).toBe(false);

    const again = new SoloModes(session);
    await again.start();
    expect(again.mode).toBe('solo_fx');
    await c.stop();
    await again.stop();
  });

  it('puts the session right after a crash mid-solo', async () => {
    const { engine, session, bus } = await connected();
    const c = new SoloModes(session);
    await c.start();
    await c.setMode('solo_fx');
    await ctlOf(bus('VERB'), 'solo').real.set(true);
    await engine.settled();
    await c.schedule();
    expect(mains(bus('DK'))).toEqual([]);
    // The page dies without stop(); the solo is cleared while the Add On is gone.
    for (const u of [...c.releases, ...c.channelReleases]) u();
    await ctlOf(bus('VERB'), 'solo').real.set(false);
    await engine.settled();

    const next = new SoloModes(session);
    await next.start();
    await engine.settled();
    expect(mains(bus('DK'))).toHaveLength(1);
    expect(ctlOf(bus('DK'), 'solo_safe').on).toBe(false);
    await next.stop();
  });
});

describe('Dim dial', () => {
  it('maps fully left to Off and the rest to −60..0 dB', () => {
    expect(logic.knobToDim(0)).toBe(null);
    expect(logic.knobToDim(1)).toBe(0);
    expect(logic.knobToDim(0.5)).toBe(-30);
    expect(logic.knobToDim(0.001)).toBe(-60);
  });

  it('round-trips every dB step and Off', () => {
    for (let db = -60; db <= 0; db++) expect(logic.knobToDim(logic.dimToKnob(db))).toBe(db);
    expect(logic.knobToDim(logic.dimToKnob(null))).toBe(null);
    expect(logic.dimToKnob(-60)).toBeGreaterThan(0); // −60 is not Off
  });

  it('labels the value', () => {
    expect(logic.dimText(null)).toBe('Off');
    expect(logic.dimText(-20)).toBe('−20 dB');
  });
});

describe('safety', () => {
  it('never presses Undo, even when the user edits while soloed', async () => {
    const { engine, session, bus, track } = await connected();
    const c = new SoloModes(session);
    await c.start();
    await c.setMode('solo_fx');
    await ctlOf(bus('VERB'), 'solo').real.set(true);
    await engine.settled();
    await c.schedule();
    await track('Vocal').gain.real.set(Luna.float(-3.5)); // the user's own edit while soloed
    await ctlOf(bus('VERB'), 'solo').real.set(false);
    await engine.settled();
    await c.schedule();
    expect(engine.requests.some((r) => r.path.endsWith('/undo'))).toBe(false);
    expect(num(track('Vocal').gain.real.value)).toBe(-3.5);
    expect(mains(bus('DK'))).toHaveLength(1);
    await c.stop();
  });

  it("leaves the user's own edits alone once a solo change is restored", async () => {
    const { engine, session, bus } = await connected();
    const c = new SoloModes(session);
    await c.start();
    await c.setMode('solo_fx');
    await ctlOf(bus('VERB'), 'solo').real.set(true);
    await engine.settled();
    await c.schedule();
    await c.setMode('normal');
    await ctlOf(bus('VERB'), 'solo').real.set(false);
    await engine.settled();
    await c.schedule();
    expect(mains(bus('DK'))).toHaveLength(1);
    // The user's own edits to what Solo FX had changed. LUNA's undo position moves with them.
    await ctlOf(bus('DK'), 'solo_safe').real.set(true);
    await bus('DK').main.unassign();
    engine.setValue('/sessions/abc', 'undo_uid', 'user-edit');
    await engine.settled();
    await new Promise((r) => setTimeout(r, 400));
    await ctlOf(bus('VERB'), 'solo').real.set(true);
    await engine.settled();
    await c.schedule();
    expect(ctlOf(bus('DK'), 'solo_safe').on).toBe(true);
    expect(mains(bus('DK'))).toEqual([]);
    expect(c.status).toBe("LUNA's normal solo");
    await c.stop();
  });

  it('reads the routing back from LUNA before restoring it', async () => {
    const { engine, session, bus } = await connected();
    const ledger = logic.ledgerFor(session, { safe: [], cut: [{ id: 'DK', busUids: [...logic.snapshot(session).find((x) => x.id === 'DK').mains] }], trims: [] });
    const path = `${bus('DK').path}/outputs/main`;
    const before = engine.requests.length;
    await logic.restore(session, ledger);
    expect(engine.requests.slice(before).some((r) => r.path.split('?')[0] === path)).toBe(true);
  });

  it('puts one page in charge', () => {
    expect(logic.isLeader('7', ['7', '9'])).toBe(true);
    expect(logic.isLeader('9', ['7', '9'])).toBe(false);
    expect(logic.isLeader(undefined, ['7'])).toBe(false); // a browser preview while LUNA has it open
    expect(logic.isLeader(undefined, [])).toBe(true);
    expect(logic.isLeader('7', [])).toBe(true); // an older LUNA without the list
  });
});

describe('beta feedback', () => {
  const S = '/sessions/abc';
  it('a sub that refuses the cut plays no dry and leaves nothing behind', async () => {
    const { engine, session, bus, track } = await connected();
    const c = new SoloModes(session);
    await c.start();
    await c.setMode('solo_fx');
    bus('DK').main.unassign = async () => {
      throw new Error('refused');
    };
    await ctlOf(bus('VERB'), 'solo').real.set(true);
    await engine.settled();
    await c.schedule();
    await engine.settled();
    expect(c.status).toMatch(/refused: DRUM KIT/);
    expect(ctlOf(bus('DK'), 'solo_safe').on).toBe(false); // dry not cut, so not solo safe
    await c.setMode('normal');
    await engine.settled();
    for (const ch of logic.channels(session)) expect(ctlOf(ch, 'solo_safe')?.on ?? false).toBe(false);
    expect(mains(track('Guitar'))).toHaveLength(1);
    expect(c.read('state', 'ledger')).toBeUndefined();
    await c.stop();
  });

  it('dims mono tracks, whose trim LUNA calls input_trim_mono, and restores them', async () => {
    const { engine, session, track } = await connected();
    engine.removeNode(`${S}/tracks/Guitar/controls/input_trim_left`);
    engine.removeNode(`${S}/tracks/Guitar/controls/input_trim_link`);
    engine.addControl(`${S}/tracks/Guitar/controls/input_trim_mono`, 'input_trim_mono', { discrete: false, value: 0, real: 0, str: '0.0', automatable: false, normalized: 0.7818182110786438 });
    const luna = await Luna.connect({ port_: engine.port() });
    const s = await luna.session();
    await s.ready();
    await logic.load(s);
    await ctlOf(s.tracks.byId('Vocal'), 'solo').real.set(true);
    await engine.settled();
    const plan = logic.planSif(logic.snapshot(s), -20);
    const ledger = logic.ledgerFor(s, plan);
    await logic.apply(s, plan, 'Solo in Front', ledger);
    await engine.settled();
    const trim = ctlOf(s.tracks.byId('Guitar'), 'input_trim_mono');
    expect(num(trim.real.value)).toBe(-20);
    await logic.restore(s, ledger);
    expect(trim.normalized.value).toBeCloseTo(0.7818182110786438);
  });

  it('reads routing before its handles arrive, and never goes solo safe without cutting dry', async () => {
    const { session, bus } = await connected();
    const fake = bus('DK').main;
    Object.defineProperty(fake, 'destinations', { value: { value: [] } });
    await ctlOf(bus('VERB'), 'solo').real.set(true);
    const plan = logic.planSoloFx(logic.snapshot(session));
    expect(plan.cut.map((c) => c.id)).toContain('DK');
    expect(await logic.apply(session, plan, 'Solo FX')).toMatchObject({ refused: ['DK'] });
    expect(ctlOf(bus('DK'), 'solo_safe').on).toBe(false);
  });

  it('never removes a hardware output, which could not be put back', () => {
    const snap = mix(['VERB']).map((c) => (c.id === 'DK' ? { ...c, mains: ['out12'] } : c));
    expect(logic.isEmpty(logic.planSoloFx(snap))).toBe(true);
  });

  it('keeps dimming when the dim or the solos change during Solo in Front', async () => {
    const { engine, session, track } = await connected();
    const c = new SoloModes(session);
    await c.start();
    await c.setMode('sif');
    await ctlOf(track('Vocal'), 'solo').real.set(true);
    await engine.settled();
    await c.schedule();
    await c.setDim(-30);
    await engine.settled();
    expect(num(ctlOf(track('Guitar'), 'input_trim_left').real.value)).toBeCloseTo(-30);
    expect(c.status).toMatch(/dimmed/);
    expect(c.applied.plan.trims.length).toBeGreaterThan(0);
    await c.setMode('normal');
    await engine.settled();
    expect(ctlOf(track('Guitar'), 'input_trim_left').normalized.value).toBeCloseTo(0.7818182110786438);
    await c.stop();
  });

  it('does not touch the cut output when a member is soloed too, and restores it all at the end', async () => {
    const { engine, session, bus, track } = await connected();
    const c = new SoloModes(session);
    await c.start();
    await c.setMode('solo_fx');
    const solo = async (ch, v) => {
      await ctlOf(ch, 'solo').real.set(v);
      await engine.settled();
      await c.schedule();
      await engine.settled();
    };
    await solo(bus('VERB'), true);
    expect(ctlOf(bus('DK'), 'solo_safe').on).toBe(true);
    const before = engine.requests.length;
    await solo(track('KICK'), true);
    expect(engine.requests.slice(before).some((r) => /output_assignment/.test(r.path))).toBe(false);
    expect(mains(bus('DK'))).toEqual([]);
    expect(ctlOf(bus('DK'), 'solo_safe').on).toBe(false);
    await solo(track('KICK'), false);
    expect(ctlOf(bus('DK'), 'solo_safe').on).toBe(true);
    await solo(bus('VERB'), false);
    expect(mains(bus('DK'))).toHaveLength(1);
    expect(ctlOf(bus('DK'), 'solo_safe').on).toBe(false);
    expect(c.read('state', 'ledger')).toBeUndefined();
    await c.stop();
  });

  it('switches modes mid-solo without losing the originals', async () => {
    const { engine, session, bus, track } = await connected();
    const c = new SoloModes(session);
    await c.start();
    await c.setMode('sif');
    await ctlOf(bus('VERB'), 'solo').real.set(true);
    await engine.settled();
    await c.schedule();
    expect(num(ctlOf(track('Guitar'), 'input_trim_left').real.value)).toBeCloseTo(-20);
    await c.setMode('solo_fx');
    expect(ctlOf(track('Guitar'), 'input_trim_left').normalized.value).toBeCloseTo(0.7818182110786438);
    expect(ctlOf(track('Vocal'), 'solo_safe').on).toBe(false);
    expect(mains(bus('DK'))).toEqual([]);
    await c.setMode('sif');
    expect(mains(bus('DK'))).toHaveLength(1);
    await c.setMode('normal');
    await engine.settled();
    for (const ch of logic.channels(session)) expect(ctlOf(ch, 'solo_safe')?.on ?? false).toBe(false);
    expect(ctlOf(bus('DK'), 'input_trim_left').normalized.value).toBeCloseTo(0.7818182110786438);
    await c.stop();
  });

  it('counts only the channels that were dimmed', () => {
    const snap = mix(['Vocal']);
    expect(logic.describe(snap, 'sif', logic.planSif(snap, -20))).toBe('3 channels dimmed');
    expect(logic.describe(snap, 'sif', logic.planSif(snap, -20), ['Bass'])).toBe('2 channels dimmed');
  });

  it('offsets each side of an unlinked trim from its own value, also when the dim changes', async () => {
    const { engine, session, track } = await connected();
    const S2 = `${S}/tracks/Guitar/controls`;
    engine.addControl(`${S2}/input_trim_right`, 'input_trim_right', { discrete: false, value: 0, real: -6, str: '-6.0', automatable: false, normalized: 0.65 });
    engine.setValue(`${S2}/input_trim_link`, 'real_value', false);
    engine.setValue(`${S2}/input_trim_left`, 'real_value', -3);
    await engine.settled();
    const c = new SoloModes(session);
    await c.start();
    await c.setMode('sif');
    await ctlOf(track('Vocal'), 'solo').real.set(true);
    await engine.settled();
    await c.schedule();
    const side = (x) => num(ctlOf(track('Guitar'), `input_trim_${x}`).real.value);
    expect([side('left'), side('right')]).toEqual([-23, -26]);
    await c.setDim(-30);
    expect([side('left'), side('right')]).toEqual([-33, -36]);
    await c.setMode('normal');
    expect(ctlOf(track('Guitar'), 'input_trim_right').normalized.value).toBeCloseTo(0.65);
    await c.stop();
  });
});
