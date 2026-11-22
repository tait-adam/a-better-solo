// A Better Solo: DOM wiring. Connects to LUNA, follows the focused session, and hands it to a
// SoloModes controller (logic.js), which watches LUNA's own solo buttons.

const $ = (id) => document.getElementById(id);
let luna;
let controller = null;

// ---------------------------------------------------------------- the Dim dial
// 270° of travel, from 7:30 (Off) to 4:30 (0 dB). The dial moves while you turn it; the dim
// is only applied when you let go, since every change re-applies Solo in Front.

const SWEEP = 270;
const START = -135;
const dial = {
  pos: AddOnLogic.dimToKnob(AddOnLogic.DIM_DEFAULT),
  enabled: false,
  dragging: false,
  commitTimer: 0,
};

function arc(fromDeg, toDeg, r = 27) {
  const pt = (deg) => {
    const a = ((deg - 90) * Math.PI) / 180;
    return `${(32 + r * Math.cos(a)).toFixed(2)} ${(32 + r * Math.sin(a)).toFixed(2)}`;
  };
  if (toDeg - fromDeg < 0.5) return '';
  return `M ${pt(fromDeg)} A ${r} ${r} 0 ${toDeg - fromDeg > 180 ? 1 : 0} 1 ${pt(toDeg)}`;
}

function paintDial() {
  const el = $('dial');
  const angle = START + dial.pos * SWEEP;
  el.querySelector('.track').setAttribute('d', arc(START, START + SWEEP));
  el.querySelector('.fill').setAttribute('d', arc(START, angle));
  el.querySelector('.pointer').style.transform = `rotate(${angle}deg)`;
  el.querySelector('.pointer').style.transformOrigin = '32px 32px';
  el.classList.toggle('disabled', !dial.enabled);
  const db = AddOnLogic.knobToDim(dial.pos);
  $('dimval').textContent = AddOnLogic.dimText(db);
  el.setAttribute('aria-valuenow', db === null ? -Infinity : db);
  el.setAttribute('aria-valuetext', AddOnLogic.dimText(db));
}

/** Move the dial, then apply the dim once it stops moving (`delay` ms; 0 = now). */
function turnTo(pos, delay) {
  dial.pos = Math.min(1, Math.max(0, pos));
  paintDial();
  clearTimeout(dial.commitTimer);
  dial.commitTimer = setTimeout(() => controller?.setDim(AddOnLogic.knobToDim(dial.pos)), delay);
}

function wireDial() {
  const el = $('dial');
  let lastY = 0;
  el.addEventListener('pointerdown', (e) => {
    if (!dial.enabled) return;
    dial.dragging = true;
    lastY = e.clientY;
    el.setPointerCapture(e.pointerId);
    el.focus();
  });
  el.addEventListener('pointermove', (e) => {
    if (!dial.dragging) return;
    const perPixel = e.shiftKey ? 0.0015 : 0.006; // ~170 px for the full sweep, finer with Shift
    dial.pos = Math.min(1, Math.max(0, dial.pos + (lastY - e.clientY) * perPixel));
    lastY = e.clientY;
    paintDial();
  });
  const release = () => {
    if (!dial.dragging) return;
    dial.dragging = false;
    turnTo(dial.pos, 0);
  };
  el.addEventListener('pointerup', release);
  el.addEventListener('pointercancel', release);
  el.addEventListener('dblclick', () => dial.enabled && turnTo(AddOnLogic.dimToKnob(AddOnLogic.DIM_DEFAULT), 0));
  el.addEventListener(
    'wheel',
    (e) => {
      if (!dial.enabled) return;
      e.preventDefault();
      turnTo(dial.pos - Math.sign(e.deltaY) / 60, 400);
    },
    { passive: false },
  );
  el.addEventListener('keydown', (e) => {
    if (!dial.enabled) return;
    const step = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    turnTo(dial.pos + (step * (e.shiftKey ? 10 : 1)) / 60, 400);
  });
}

// ---------------------------------------------------------------- page

function paint(c) {
  $('mode').value = c.mode;
  $('mode').classList.toggle('active', c.mode !== 'normal');
  dial.enabled = c.mode === 'sif';
  if (!dial.dragging) dial.pos = AddOnLogic.dimToKnob(c.dimDb);
  paintDial();
  $('state').textContent = c.status;
  $('putback').hidden = !c.leftover;
}

// ---------------------------------------------------------------- one page in charge
// Opening the Add On twice (a window and a browser panel) must not give two copies acting on
// the same solos. The page with LUNA's lowest instance id is in charge; the others only watch.

const ADD_ON_ID = 'com.abu.a_better_solo'; // manifest.json id
let leader = { mine: undefined, ids: () => [], ready: false };

async function watchInstances() {
  try {
    if (!(await luna.gui.available())) return;
    const me = await luna.gui.thisInstance().catch(() => undefined);
    const gui = luna.gui.watch();
    await gui.ready;
    const addOn = luna.gui.addOns.byId(ADD_ON_ID);
    if (!addOn) return;
    const w = addOn.watch({ recursive: true });
    await w.ready;
    await addOn.instances.load();
    leader = { mine: me?.instanceId, ids: () => addOn.instances.items.map((i) => i.instanceId), ready: true };
    addOn.instances.onChange(() => rebind());
  } catch {
    // An older LUNA without instances: act alone, as before.
  }
}

const inCharge = () => AddOnLogic.isLeader(leader.mine, leader.ids());

// ---------------------------------------------------------------- session

let binding = Promise.resolve();
/** Re-evaluate which session to follow and whether this page is in charge, one at a time. */
function rebind() {
  binding = binding.then(bindSession).catch(() => {});
  return binding;
}

async function bindSession() {
  const session = luna.sessions.current() ?? null;
  const charge = inCharge();
  if (controller && controller.session === session && charge) return; // nothing changed
  if (controller) {
    const old = controller;
    controller = null;
    await old.stop().catch(() => {});
  }
  $('mode').disabled = true;
  dial.enabled = false;
  paintDial();
  $('putback').hidden = true;
  if (!session) {
    $('session').textContent = 'no session open';
    $('state').textContent = '';
    return;
  }
  await session.ready();
  $('session').textContent = session.name.value ?? session.uid;
  if (!charge) {
    $('state').textContent = 'A Better Solo is already open in another window or panel, which is in charge. Close this one, or use that one.';
    return;
  }
  const c = new SoloModes(session, { onState: paint });
  controller = c;
  await c.start();
  if (controller !== c) return;
  $('mode').disabled = false;
  paint(c);
}

$('mode').onchange = () => controller?.setMode($('mode').value);
$('putback').onclick = () => controller?.putBack();

// Closing the window puts the session back. If the page dies first, the ledger saved in the
// session puts it back the next time A Better Solo opens.
window.addEventListener('pagehide', () => controller?.stop());

async function connect() {
  for (;;) {
    try {
      luna = await Luna.connect();
      break;
    } catch (e) {
      $('session').textContent = e instanceof Luna.NotRunning ? 'waiting for LUNA...' : e.message;
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  Luna.bindShortcuts(luna);
  await luna.sessions.ready();
  await watchInstances();
  luna.sessions.focused.onChange(rebind);
  luna.sessions.items.onChange(rebind);
  luna.status.onChange(() => {
    if (luna.status.value === 'disconnected') $('session').textContent = 'reconnecting...';
  });
  await rebind();
}

wireDial();
paintDial();
connect();
