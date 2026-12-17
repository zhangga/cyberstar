"""Conform the selected original Qwen takes to the edit. Optional, see README."""
from pathlib import Path
import subprocess
import numpy as np
from scipy.io import wavfile

ROOT = Path(__file__).resolve().parents[1]
RATE = 24000
track = np.zeros(56 * RATE)

# Source, take in/out, timeline in, playback rate, gain trim in dB.
# All stems are from the same synthetic speaker. Preserve the original pauses.
edits = [
    ("w00", .49, 3.89, .23, 1., 0.),
    ("w01", .64, 3.83, 4.16, .975, 0.),
    ("w02", .84, 4.47, 7.94, 1., 0.),
    ("w03", .09, 5.91, 12.08, 1.025, 0.),
    ("w04", .395, 3.75, 18.24, .972, 0.),
    ("w05", .035, 3.75, 22.11, 1.02, 0.),
    ("w06", .88, 4.31, 26.14, .967, 0.),
    ("w07", .65, 6.15, 30.07, 1.045, 0.),
    ("design06", 0., .87, 36.43, .955, .5),
    ("design06", .98, 2.13, 37.49, .94, .6),
    ("design06", 2.19, 3.27, 38.83, .895, 1.),
    ("design06", 4.03, 5.91, 42.52, .9, 0.),
    ("alt14", .35, 2.64, 47.28, .905, 0.),
    ("alt15", .30, 3.76, 51.94, 1., 0.),
]

for filename, start, end, at, speed, gain in edits:
    sr, f = wavfile.read(ROOT/"out"/"voice"/(filename+".wav"))
    assert sr == RATE and f.ndim == 1
    x = f[round(start*RATE):round(end*RATE)].astype(float)/32768
    if speed != 1.:
        x = np.frombuffer(subprocess.check_output([
            "ffmpeg", "-v", "error", "-f", "f32le", "-ar", str(sr), "-ac", "1",
            "-i", "-", "-af", f"atempo={speed}", "-f", "f32le", "-",
        ], input=x.astype("<f4").tobytes()), dtype="<f4").astype(float)
    # Match active speech level without counting internal pauses.
    x -= x.mean()
    fade = np.sin(np.linspace(0, np.pi/2, 320))**2
    x[:len(fade)] *= fade
    x[-len(fade):] *= fade[::-1]
    levels = np.sqrt(np.mean(x[:len(x)//600*600].reshape(-1,600)**2, axis=1))
    rms = np.mean(levels[levels>levels.max()*.12]**2)**.5
    x *= min(.94/abs(x).max(), .128 * 10**(gain/20) / rms)
    k = round(RATE * at)
    print(filename, "%.2f–%.2f" % (at, at+len(x)/RATE))
    track[k:k+len(x)] += x

subprocess.run([
    "ffmpeg", "-y", "-v", "error", "-f", "s16le", "-ar", str(RATE), "-ac", "1",
    "-i", "-", "-compression_level", "10", str(ROOT/"cg"/"zh-CN.flac"),
], input=np.rint(np.clip(track,-1,1)*32767).astype("<i2").tobytes(), check=True)
