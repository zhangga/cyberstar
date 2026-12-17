"""Master the Mandarin dub with a stereo spatial return and speech-keyed score."""
from pathlib import Path
from shutil import copyfile
import subprocess

import numpy as np
from scipy.io import wavfile
from scipy.ndimage import maximum_filter1d, uniform_filter1d
from scipy.signal import butter, sosfilt, oaconvolve

ROOT = Path(__file__).resolve().parents[1]
MEDIA = ROOT / "public"
RELEASE = ROOT / "out" / "CyberStar-56"
RELEASE.mkdir(parents=True, exist_ok=True)
R = 48000
N = 56 * R
t = np.arange(N) / R
rng = np.random.default_rng(2118)

def band(x, lo, hi):
    return sosfilt(butter(2, [lo, hi], fs=R, btype="bandpass", output="sos"), x, axis=0)

def rms(x, duration):
    return np.sqrt(np.maximum(0, uniform_filter1d(x*x, round(duration*R))))

def gate(a, b):
    u = np.clip((t - a) / (b - a), 0, 1)
    return u*u*(3-2*u)

def db(v):
    return np.power(10., v/20)

def wav(path, data):
    dither = rng.triangular(-1., 0., 1., data.shape)
    wavfile.write(path, R, np.clip(np.rint(data*32767+dither), -32768, 32767).astype("<i2"))

def limit(x):
    peak = maximum_filter1d(np.abs(x).max(axis=1), round(.046*R))
    env = uniform_filter1d(.817 / np.maximum(.817, peak), round(.036*R))
    return x * env[:, None]

def speech():
    raw = subprocess.check_output([
        "ffmpeg", "-v", "error", "-i", str(ROOT/"cg"/"zh-CN.flac"),
        "-ar", str(R), "-ac", "1", "-f", "f32le", "-",
    ])
    dry = np.frombuffer(raw, dtype="<f4").astype(float)
    assert len(dry) == N
    dry = sosfilt(butter(2, 84, fs=R, btype="highpass", output="sos"), dry)
    # Preserve consonant detail and tame breaths and sibilance.
    high = band(dry, 5080, 11200)
    dry -= high * np.clip((rms(high, .042) - .022)*6.5, 0., .42)
    dry += .115 * band(dry, 1380, 4760)
    env = rms(dry, .082)
    dry *= np.minimum(1., .139 / np.maximum(env, 1e-6))**.45
    # Each time the camera pulls back, open up the stereo space. The immediate
    # voice is always centred so it remains clear on a mono phone speaker.
    hero = gate(35.65, 36.1)
    star = gate(38.6, 38.97) * (1-gate(39.83, 40.25))
    dry *= db(2.9 + .45*hero + .45*star)
    direct = np.column_stack([dry, dry])
    shimmer = band(dry, 520, 8200)
    early = band(dry, 300, 7000)
    source = early*(.088 + .075*hero + .074*star)
    for c in (0, 1):
        # A filtered, modulated micro-delay and a sparse pair of trailing taps.
        lag = (.016+.007*c+.00094*np.sin(t*2.3+c*2.8))*R
        direct[:,c] += (.102-.054*hero+.092*star)*np.interp(
            np.arange(N)-lag, np.arange(N), shimmer, left=0.)
        for n, (wait, level) in enumerate(((.124, .063), (.251, .031), (.495, .015))):
            delta = int((wait + c*.013 + (.018 if n == c else 0))*R)
            direct[delta:,c] += (shimmer*level*(.8+.38*hero+1.42*star))[:-delta]
        u = np.arange(round(2.32*R))/R
        ir = band(rng.standard_normal(len(u)), 410, 7520)
        ir *= np.maximum(0, 1-np.exp(-(u-.032)*34))*np.exp(-u/.39)
        ir /= np.linalg.norm(ir)
        direct[:,c] += oaconvolve(source, ir)[:N]
    return dry, direct

def main():
    rate, pcm = wavfile.read(MEDIA/"score-56.wav")
    assert rate == R and pcm.shape == (N,2)
    score = pcm/32768.
    mono, voice = speech()
    # Leave space for syllables, but let bell tones and the galaxy swell through
    # the pauses. A wide release prevents gain jumps between neighbouring words.
    level = maximum_filter1d(rms(mono, .11), int(.61*R))
    talk = uniform_filter1d(np.clip(level/.05, 0., 1.), int(.45*R))
    broad = .55 * gate(35.75, 36.1)
    under = db(-2.15 - (8.35+broad) * talk)
    score -= band(score, 880, 4300) * (.17*talk)[:,None]
    mixed = limit((voice + score*under[:,None])*gate(55.99,55.50)[:,None])
    wav(MEDIA/"mix-56.wav", mixed)
    wav(ROOT/"out"/"voice-56.wav", limit(voice*gate(55.99,55.50)[:,None]))
    copyfile(ROOT/"cg"/"zh-CN.srt", RELEASE/"CyberStar-56s.zh-CN.srt")
    print("Mandarin mix", len(mixed)/R, "s, sample peak", abs(mixed).max())

if __name__ == "__main__":
    main()
