# A Better Solo

A LUNA Add On that changes how LUNA's own solo buttons work. Open it from
**Add Ons > Windows > A Better Solo** (it can also move into the browser panel) and pick a mode.
It only acts while its window is open.

<img src="screenshots/solo-fx.png" width="300" alt="A Better Solo in Solo FX mode: VERB soloed, playing wet only, with the dry Guitar and DRUM KIT outputs off">
<img src="screenshots/solo-in-front.png" width="300" alt="A Better Solo in Solo in Front mode: the Dim dial at −20 dB, three channels dimmed">

## Install

**From LUNA:** paste `https://github.com/tait-adam/a-better-solo` into **IMPORT URL** in LUNA's Add On
showcase. LUNA installs the latest release.

**From a download:** get `a-better-solo.lunaaddon` from the
[latest release](https://github.com/tait-adam/a-better-solo/releases/latest) and double-click it. LUNA
opens it and installs it.

It then appears under **Add Ons > Windows > A Better Solo**.

**From source:** clone this repo, then `npm install` and `npx ua-builder install`.

## Modes

| Mode | What a solo does |
|------|------------------|
| **Normal** | LUNA's own solo. The Add On does nothing. |
| **Solo FX** | Soloing an FX bus (a bus something sends to) plays it **wet only**, fed by everything upstream, through any number of subs. A soloed track alongside it plays as normal (dry plus its own effects). |
| **Solo in Front** | Soloed channels stay at full level; everything else is turned down by the **Dim** dial (−60 to 0 dB, or Off fully left; double-click for −20 dB). |

## How it works

- **Solo FX**: every channel feeding the soloed FX bus is made *solo safe*, so LUNA doesn't
  mute it, and the main outputs that would carry its dry signal out (e.g. DRUM KIT → Main
  Output) are unassigned. Sends stay post-fader, so fader automation still shapes the wet balance.
- **Solo in Front**: channels outside the soloed paths are made solo safe and dimmed on their
  **input trim**, never the fader. Each signal is dimmed once, where it enters the audible part
  (KICK → DRUM KIT dims DRUM KIT, not both).
- Each solo change is one undo entry ("A Better Solo: Solo FX" / "A Better Solo: Solo in Front"),
  and unsoloing writes the original values back as another ("A Better Solo: restore"). The Add On
  never presses Undo itself, so it can't take away your own edits.
- If you press Undo on an "A Better Solo: restore" entry, the solo change comes back. The window
  then shows **Put back**, which restores your mix again.
- Only one copy acts at a time. If A Better Solo is open twice (a window and a browser panel),
  the first one opened is in charge and the other says so.
- The mode, the dim and a record of what's currently changed are saved in the session. If
  LUNA or the window closes mid-solo, the session is put back the next time A Better Solo opens.

## Known limits

- Solo in Front on an FX bus dims its sources too, so the return drops with them.
- In Solo in Front, a source that is both inside a dimmed sub *and* sends straight to an audible
  bus is dimmed twice on its dry path.
- A trim you change by hand on a dimmed channel while soloed in Solo in Front is set back to its
  value from before the solo when you unsolo.

## Development

```sh
npm test               # Luna.MockEngine, no LUNA needed
npx ua-builder serve   # http://localhost:8790/ against a running LUNA
npx ua-builder install # link into LUNA's Add Ons folder
```

`logic.js` holds the planning (pure functions over a routing snapshot) and the `SoloModes`
controller; `main.js` is the window.

## License

MIT, see [LICENSE](LICENSE). `vendor/luna.global.js` is Universal Audio's LUNA Builder SDK
bundle, under its own Apache 2.0 license.
