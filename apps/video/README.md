# Orderbook × CID

[![Watch Orderbook × CID on Google Drive (2:10)](../../docs/orderbook-cid-cover.png)][film]

[Watch on Google Drive][film]

[film]: https://drive.google.com/file/d/1P1Onurhi3_8glFrEj7GZZ4shd3QV-Elp/view?usp=drivesdk

Sprout follows Alice's order, then zooms out to show how developers build the market with CID.
The video runs for 130.5 seconds with English narration and both subtitle
lines burned into the picture. Editable subtitles are available in
[Chinese](subtitles/orderbook-cid.zh.srt) and [English](subtitles/orderbook-cid.en.srt).

| Time | Trader's view |
|---|---|
| 00:00 | Alice signs a sell order for 2 CKB. The CID lock binds her Intention Cell to the market's State Cell. |
| 00:15 | The CID Sequencer reads the orders and calls the Orderbook Process off-chain to match Bob's bid for 1 CKB. |
| 00:27 | CKB runs the same Process to verify the proposed trade and payments. |
| 00:38 | One transaction consumes both orders and the State Cell. Five new Cells hold the two payments, token fee, replacement State and remaining order. |
| 00:52 | Alice's remaining 1 CKB keeps its price and priority without a second signature. |

| Time | Developer's view |
|---|---|
| 01:04 | In an [illustrative market](src/market.tsx), Alice's remaining order is one of ten live Intention Cells. |
| 01:12 | The app groups all live orders for the pair by price and adds up sizes on each side to draw market depth. |
| 01:20 | The State Cell holds the pair and fees. The Orderbook Process defines matching rules. |
| 01:27 | A new bid for 1 CKB at 1.00 xUDT brings the book to eleven orders. |
| 01:36 | The Sequencer passes up to four individual Intentions per batch. In this batch, the Process matches Alice's order with the new bid by price, then time. |
| 01:45 | The Process builds the settlement transaction. The Sequencer submits it to CKB. |
| 01:49 | The CID lock checks the market's identity in both inputs and outputs. Spending the State Cell triggers Process verification on CKB. |
| 01:59 | The two filled orders leave the book on confirmation. The depth chart updates to show the nine remaining orders. |

## Preview and render

The Remotion composition `OrderbookCID` runs at 1920 × 1080 and 30 fps.
Run these commands at the repository root. Use a separate terminal for
the render if Studio is still running.

```sh
pnpm install --frozen-lockfile
pnpm video:studio
pnpm video:render
```

Studio and the renderer use the saved [transaction data](src/trace.json),
[cue sheet](src/cues.json) and [audio mix](public/narration.wav).
The render command writes an H.264 video with both subtitle lines to
`apps/video/out/orderbook-cid.mp4`. Git ignores the output directory.
Set `CHROME_PATH` to use a particular Chromium executable.

Run `pnpm --filter @simple-orderbook/video cover` to regenerate the
[README cover](../../docs/orderbook-cid-cover.png) from the
[`OrderbookCover` still](src/Cover.tsx). It uses the film's artwork and cue timing.

For the release version, run `pnpm --filter @simple-orderbook/video finish`
after rendering. This optional step uses FFmpeg and ffprobe to add chapter
markers for the two perspectives and set the voice level from the original
WAV. It preserves the video frames and replaces the local MP4 in place.
To publish a new cut, upload it as a new version of the [Google Drive video][film]
so the links in both READMEs keep working.

## Replay the partial fill

The trader's first fill comes from an [offline guest test](../../tests/src/e2e.rs).
The developer's view illustrates a possible next fill. The test calls the Orderbook Process
through SSRI, then runs the Orderbook and xUDT scripts in CKB-VM. It checks
both payments, the replacement State Cell, the remaining order and the
token fee. The test also checks that Verify rejects an attempt to redirect
Bob's payment to a different lock.

The fixture uses synthetic outpoints and block headers, a simulated host
and an always-success stub for the CID Intention lock. The animation illustrates
wallet signing, Sequencer submission and CID lock behavior. The test
performs no wallet or network operations.

To refresh the measured fields, [prepare the Rust toolchain](../../README.md#rust-build-and-tests)
and run the following commands.

```sh
make -C contracts/simple_orderbook build
pnpm --filter @simple-orderbook/video capture
```

[The capture script](capture.mjs) refreshes `src/trace.json` after the test passes.
[The settlement animation](src/settlement.tsx) uses the captured Cell capacities
to calculate the unfilled amount. If the [fixture](../../tests/src/fixture.rs)
changes, also update the on-screen amounts and narration.

## Edit the narration and subtitles

Edit `SCRIPT` in [narrate.py](narrate.py). Each entry pairs the English
voice line with its Chinese translation and sound effects timed in seconds
from the start of the cue. The generator uses Kokoro v1.0, voice `af_heart`,
and mixes in the effects synthesized by [foley.py](foley.py).
For local regeneration use Python 3.11 with `kokoro-onnx==0.6.1`, NumPy and
SoundFile. Put `kokoro-v1.0.onnx` and `voices-v1.0.bin` in a model directory
outside the repository.

```sh
python apps/video/narrate.py /path/to/model-directory
pnpm --filter @simple-orderbook/video typecheck
pnpm video:render
```

Each take starts on a frame boundary. The script writes the WAV, both SRT
files and the cue sheet together. The [timeline](src/index.tsx) uses each cue's start frame
and duration to display both subtitle lines. The [timing helpers](src/kit.tsx)
convert those start frames to seconds so the action follows the voice.
