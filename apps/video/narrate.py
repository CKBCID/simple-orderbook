"""Synthesize the English track and time both subtitle languages to each take."""
import json
import sys
from pathlib import Path

import numpy as np
import soundfile as sf
from kokoro_onnx import Kokoro

from foley import mix

ROOT = Path(__file__).resolve().parent
FPS = 30
RATE = 24000

# Each action is one continuous part of the same shot. Event offsets are
# seconds relative to the first frame of that action, including its lead-in.
SCRIPT = [
    ("sign", "Alice signs an order to sell 2 CKB.",
     "Alice 签名挂单，卖出 2 CKB。", [(1.65, "sign")]),
    ("mint", "Her wallet puts the order and funds in a CID Intention Cell.",
     "钱包把订单和资金放进同一个 CID Intention Cell。", [(2.15, "seal")]),
    ("bind", "The CID lock ties her order to this market’s State Cell.",
     "CID 锁把这笔订单绑定到她选定市场的 State Cell。", [(1.75, "read")]),
    ("bid", "Bob wants to buy 1 CKB at the same price.",
     "Bob 愿意按相同的价格买入 1 CKB。", [(1.3, "seal")]),
    ("read", "The CID Sequencer reads both orders from CKB.",
     "CID Sequencer 从 CKB 上读取这两笔订单。", [(1.3, "read"), (2.35, "read")]),
    ("match", "It calls the Orderbook Process off-chain to match 1 CKB.",
     "它在链下调用 Orderbook Process，撮合出 1 CKB。", [(2.12, "match")]),
    ("submit", "The Sequencer sends the proposed trade to CKB.",
     "Sequencer 把这笔候选交易提交给 CKB。", [(1.82, "send")]),
    ("verify", "CKB runs the same Process to verify the trade and both payments.",
     "CKB 运行同一个 Process，验证成交条件和双方收款。", [(3.6, "check")]),
    ("inputs", "The CID lock requires the market’s State Cell to be spent and recreated.",
     "CID 锁要求结算时消费并重建这个市场的 State Cell。", [(1.9, "read")]),
    ("settle", "In one transaction, CKB consumes all three and creates new Cells.",
     "在同一笔交易中，CKB 消耗这三个 Cell，同时生成新的 Cell。", [(2.57, "spend"), (3.05, "create")]),
    ("pay", "Alice receives the tokens. Bob receives CKB.",
     "Alice 收到代币，Bob 收到 CKB。", [(1.12, "pay"), (3.07, "pay")]),
    ("fees", "The same transaction collects fees and recreates the State Cell.",
     "这笔交易还完成了手续费结算，并重新生成 State Cell。", [(1.18, "read"), (3.1, "seal")]),
    ("remainder", "And the 1 CKB Alice still wants to sell?",
     "Alice 还没卖出的那 1 CKB 呢？", [(1.86, "read")]),
    ("newOrder", "It’s already in a new Intention Cell, with the same price and priority.",
     "它已存入新的 Intention Cell，保留原来的限价和排队优先级。", [(1.66, "return")]),
    ("open", "Her order stays open. Alice doesn’t need to sign again.",
     "余单继续等待成交，Alice 无需再次签名。", [(2.16, "return")]),
    # The next bid is an illustrative continuation of the verified first fill.
    ("wide", "So how do you build this market with CID?",
     "作为开发者，要怎么用 CID 搭建这个市场？", [(1.12, "return")]),
    ("live", "Every open order, including Alice’s, is a separate Intention Cell on CKB.",
     "包括 Alice 的余单在内，每笔挂单都是 CKB 上独立的 Intention Cell。", [(1.12, "read")]),
    ("levels", "For this trading pair, the app groups all live orders by price.",
     "前端把这个交易对的全部有效挂单按价格分组。", [(1.45, "seal")]),
    ("depth", "Add up the sizes on each side, and you get market depth.",
     "分别累加买卖两侧的挂单量，就得到市场深度。", [(1.76, "create")]),
    ("configure", "You set the trading pair and fees in the market’s State Cell.",
     "开发者在市场的 State Cell 里设置交易对和费率。", [(1.06, "seal")]),
    ("rules", "You write the matching rules once, in the Orderbook Process.",
     "撮合规则只需在 Orderbook Process 中编写一次。", [(1.41, "match")]),
    ("newBid", "Now imagine a new buyer offers Alice’s price.",
     "假设这时来了一笔新买单，出价正好达到 Alice 的限价。", [(1.12, "seal")]),
    ("discover", "The CID backend uses a Sequencer to find this market’s live Intentions.",
     "CID 后端通过 Sequencer 找出属于这个市场的有效 Intention。", [(1.34, "read"), (2.5, "read")]),
    ("batch", "It sends the Process up to four at a time, with each order intact.",
     "在这个实现中，Sequencer 每批向 Process 传递最多四笔完整订单。", [(1.1, "send"), (2.34, "match")]),
    ("priority", "The Process matches orders in the batch by price, then by time.",
     "Process 在批次内撮合订单，价格优先，同价时按时间排序。", [(2.29, "match")]),
    ("propose", "It builds a settlement, and the Sequencer submits it to CKB.",
     "Process 生成结算交易，再由 Sequencer 提交给 CKB。", [(1.42, "send"), (2.77, "seal")]),
    ("guard", "CID checks that the same market identity appears on both sides.",
     "CID 检查交易输入和输出中是否都有同一个市场的标识。", [(1.34, "read"), (2.47, "check")]),
    ("recheck", "Spending the State Cell makes CKB run the Process again to verify payouts.",
     "消费 State Cell 会触发 CKB 再次运行 Process，核验每笔付款。", [(2.78, "check")]),
    ("refresh", "Once confirmed, both orders leave the book, and the depth updates.",
     "交易确认后，这两笔订单退出订单簿，市场深度随之更新。", [(0.85, "spend"), (2.12, "create")]),
    ("outro", "CID routes the orders. Orderbook sets the rules. CKB settles the trade.",
     "CID 分发订单，Orderbook 定义交易规则，CKB 完成结算。", [(0.88, "read"), (2.39, "seal"), (4.04, "return")]),
]


def spoken(text):
    return (text.replace("’", "'").replace("2 CKB", "two CKB")
            .replace("1 CKB", "one CKB").replace("CID", "C I D"))


def write_subtitles(cues):
    """Export editable subtitles using the same frame boundaries as the film."""
    def timestamp(frame):
        seconds, millis = divmod(round(frame * 1000 / FPS), 1000)
        minutes, seconds = divmod(seconds, 60)
        hours, minutes = divmod(minutes, 60)
        return f"{hours:02}:{minutes:02}:{seconds:02},{millis:03}"

    directory = ROOT / "subtitles"
    directory.mkdir(exist_ok=True)
    for lang in ("zh", "en"):
        blocks = []
        for index, cue in enumerate(cues, 1):
            start = timestamp(cue["start"])
            end = timestamp(cue["start"] + cue["frames"])
            blocks.append(f"{index}\n{start} --> {end}\n{cue[lang]}\n")
        (directory / f"orderbook-cid.{lang}.srt").write_text("\n".join(blocks), encoding="utf-8")


def main(model_dir):
    model = Kokoro(str(model_dir / "kokoro-v1.0.onnx"), str(model_dir / "voices-v1.0.bin"))
    cues, events, segments = [], [], []
    frame = 0
    for name, en, zh, sounds in SCRIPT:
        audio, rate = model.create(spoken(en), voice="af_heart", speed=1.02, lang="en-us")
        assert rate == RATE
        active = np.flatnonzero(np.abs(audio) > .002)
        audio = audio[max(0, active[0]-1200):active[-1]+2160]
        audio[:180] *= np.linspace(0, 1, 180)
        audio[-180:] *= np.linspace(1, 0, 180)
        rms = np.sqrt(np.mean(audio**2))
        audio *= min(.119 / rms, .88 / np.max(np.abs(audio)))
        lead = 12 if name == "sign" else 6
        pause = {"settle": 28, "open": 24, "inputs": 17, "remainder": 17, "outro": 46}.get(name, 12)
        frames = int(np.ceil(len(audio) * FPS / RATE)) + lead + pause
        start_pad = lead * (RATE // FPS)
        end_pad = frames * (RATE // FPS) - len(audio) - start_pad
        segments.append(np.pad(audio, (start_pad, end_pad)))
        cues.append(dict(scene=name, start=frame, frames=frames, en=en, zh=zh))
        events.extend((frame / FPS + offset, kind) for offset, kind in sounds)
        print(name, frame, frames, round(frames / FPS, 2), flush=True)
        frame += frames
    (ROOT / "public").mkdir(exist_ok=True)
    sf.write(ROOT / "public/narration.wav", mix(np.concatenate(segments), events, RATE), RATE)
    (ROOT / "src/cues.json").write_text(json.dumps(cues, indent=2, ensure_ascii=False) + "\n")
    write_subtitles(cues)
    print(f"{frame} frames, {frame/FPS:.2f} seconds")


if __name__ == "__main__":
    main(Path(sys.argv[1]))
