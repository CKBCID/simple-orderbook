"""Quiet mechanical and glass details for the Orderbook replay. No sample files."""

import numpy as np


# Each contact is (offset in seconds, body frequency, decay time, peak).
# Brief pairs of contacts suggest a latch, two orders meeting or a payout.
_CONTACTS = {
    "sign": [(0, 495, .018, .046)],
    "seal": [(-.042, 710, .012, .041), (0, 235, .034, .079)],
    "read": [(0, 670, .016, .041)],
    "match": [(-.057, 420, .028, .055), (0, 316, .050, .075)],
    "send": [(0, 206, .027, .041)],
    "check": [(0, 552, .131, .060)],
    "spend": [(0, 154, .061, .072)],
    "create": [(0, 465, .162, .065), (.039, 924, .065, .023)],
    "pay": [(0, 738, .094, .047), (.049, 568, .124, .039)],
    "return": [(0, 368, .137, .056)],
}

# The air moves before contact on approach, then trails off after release.
# Values are (onset, duration, spectral center, RMS at the envelope crest).
_AIR = {
    "sign": [(-.29, .102, 2300, .009), (-.21, .194, 1850, .012)],
    "seal": [(-.16, .18, 590, .010)],
    "read": [(-.17, .31, 1220, .006)],
    "match": [(-.31, .35, 400, .011)],
    "send": [(-.19, .44, 320, .014)],
    "check": [(-.12, .17, 1060, .005)],
    "spend": [(-.11, .41, 290, .013), (.01, .32, 1440, .006)],
    "create": [(-.33, .4, 780, .011)],
    "pay": [(-.09, .13, 1260, .007)],
    "return": [(-.37, .4, 490, .010)],
}


def _sound(kind, rate):
    rng = np.random.default_rng(int.from_bytes(kind.encode(), "big"))
    # Synthesize relative to the impact, keeping enough time for the full tail.
    lead = round(.4 * rate)
    t = np.arange(-lead, rate) / rate
    sound = np.zeros_like(t)

    for offset, length, center, level in _AIR[kind]:
        region = (t >= offset) & (t < offset + length)
        phase = (t[region] - offset) / length
        noise = np.fft.rfft(rng.standard_normal(len(phase)))
        f = np.fft.rfftfreq(len(phase), 1 / rate) / center
        wind = np.fft.irfft(noise * f * np.exp(-.5 * f**2), n=len(phase))
        sound[region] += wind * (level / wind.std()) * np.sin(np.pi * phase) ** 2

    for offset, frequency, decay, peak in _CONTACTS[kind]:
        age = np.maximum(0, t - offset)
        # Higher modes die out first, leaving a softer ring on the longer hits.
        modes = np.zeros_like(t)
        for ratio, strength in [(1, 1), (1.013, .24), (2.64, .43), (4.36, .18)]:
            phase = 2 * np.pi * frequency * ratio * age + rng.uniform(0, 2 * np.pi)
            modes += strength * np.sin(phase) * np.exp(-age * np.sqrt(ratio) / decay)
        modes += .38 * rng.standard_normal(len(t)) * np.exp(-age / .003)
        modes *= 1 - np.exp(-age / .0014)
        sound += modes * (peak / np.max(np.abs(modes)))

    return sound, lead


def mix(voice, events, rate):
    """Add (seconds, action) cues to mono speech without moving any samples."""
    out = np.array(voice, dtype=np.float32, copy=True)
    sounds = {}
    for seconds, kind in events:
        if kind not in sounds:
            sounds[kind] = _sound(kind, rate)
        sound, lead = sounds[kind]
        start = round(seconds * rate) - lead
        lo, hi = max(0, start), min(len(out), start + len(sound))
        if hi > lo:
            out[lo:hi] += sound[lo-start:hi-start]
    if out.size:
        out *= min(1.0, .92 / max(.001, np.max(np.abs(out))))
    return out
