# A Better Solo

Changes how LUNA's own solo buttons work. Solo FX plays an effects bus wet only, even for sources
that reach it through a sub. Solo in Front dims the rest of the mix instead of muting it.

Open it from **Add Ons > Windows > A Better Solo** (it can also move into the browser panel) and
pick a mode. The mode stays in effect after you close the window; choose **Normal** to turn it off.

<img src="screenshots/solo-fx.png" width="300" alt="A Better Solo in Solo FX mode: VERB soloed, playing wet only, with DRUM KIT's dry output off">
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
| **Solo FX** | Soloing an FX bus (a bus something sends to) plays it **wet only**, fed by everything upstream, through any number of subs. Solo a source inside a sub as well to hear only that source's reverb. A soloed track that goes straight to the main output plays dry too, as LUNA plays it. |
| **Solo in Front** | Soloed channels stay at full level; everything else is turned down by the **Dim** dial (−60 to 0 dB, or Off fully left; double-click for −20 dB). |

## How it works

- **Solo FX**: LUNA already plays a track that sends straight to a soloed FX bus wet only. The
  Add On adds the subs: each sub that sends to it is made *solo safe* and its main output set to
  none, so only its send is heard. Solo a source as well and you hear just that source's reverb:
  the sub's solo safe comes off and its output stays at none. Sends stay post-fader, so fader
  automation still shapes the wet balance.
- **Solo in Front**: channels outside the soloed paths are made solo safe and dimmed on their
  **input trim**, never the fader. The dim is an offset from the trim each side already has. Each signal is dimmed once, where it enters the audible part
  (KICK → DRUM KIT dims DRUM KIT, not both).
- Each solo change is one undo entry ("A Better Solo: Solo FX" / "A Better Solo: Solo in Front"),
  and clearing the solos writes the original values back as another ("A Better Solo: restore").
  Changing solos changes only what differs. The Add On never presses Undo itself.
- If LUNA refuses a change to a channel, that channel is left to LUNA's own solo and the window
  names it.
- If you press Undo on an "A Better Solo: restore" entry, the solo change comes back. The window
  then shows **Put back**, which restores your mix again.
- Only one copy acts at a time. If A Better Solo is open twice (a window and a browser panel),
  the first one opened is in charge and the other says so.
- The mode, the dim and a record of what's currently changed are saved in the session. Closing the
  window changes nothing: reopen it and it is in the same mode. To put everything back, clear the
  solos or choose **Normal**.
- If LUNA quits mid-solo, some channels may still be solo safe, dimmed or without an output. Open
  A Better Solo in that session and choose **Normal** to put them back.

## Known limits

- Solo FX: with a *sub* soloed alongside the FX bus, tracks that send straight to that FX bus are
  still heard wet. This is LUNA's own solo; solo the tracks inside the sub instead.
- Solo FX leaves a sub alone if its main output goes to hardware.
- Solo in Front on an FX bus dims its sources too, so the return drops with them.
- In Solo in Front, a source that is both inside a dimmed sub *and* sends straight to an audible
  bus is dimmed twice on its dry path.
- A channel with **trim automation** is not dimmed in Solo in Front while it plays: its automation sets
  the trim back, so it is heard at its normal level. The automation itself is not changed.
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
