"""CyberStar, narrated cut. 28 bars, 120 BPM, D major. No samples or plugins."""
from pathlib import Path

import numpy as np
from scipy.io import wavfile
from scipy.ndimage import maximum_filter1d, uniform_filter1d
from scipy.signal import butter, oaconvolve, sosfilt


RATE = 48000
DURATION = 56
N = RATE * DURATION
TAU = np.pi * 2
rng = np.random.default_rng(1652)
dry = np.zeros((N, 2))
room = np.zeros_like(dry)
delay = np.zeros_like(dry)
music = np.zeros_like(dry)


def cue(time):
    """Map original downbeats, carrying the final pickup into the plugin sequence."""
    if time < 8:
        return time
    if time < 18:
        return time + 10
    return time + 16


def clock(seconds):
    return np.arange(round(seconds * RATE)) / RATE


def ramp(x):
    q = np.clip(x, 0, 1)
    return q*q*(3-2*q)


def window(t, attack, release):
    return ramp(t/attack)*ramp((t[-1]-t)/release)


def pitch(note):
    return 440 * 2 ** ((note-69)/12)


def band(x, lo, hi, order=2):
    hp = butter(order, [lo, hi], btype='bandpass', fs=RATE, output='sos')
    return sosfilt(hp, x, axis=0)


def hiss(t, lo, hi):
    h = band(rng.normal(size=len(t)), lo, hi)
    return h / np.std(h)


def place(at, x, level, pan=0, space=0, echo=0, bus=dry):
    i = round(at*RATE)
    start, stop = max(0, i), min(i+len(x), N)
    if start >= stop:
        return
    block = slice(start, stop)
    v = x[start-i:stop-i, None] * (level * np.sqrt([1-pan, 1+pan]))
    bus[block] += v
    if space:
        room[block] += space * v
    if echo:
        delay[block] += echo * v


def crystal(at, note, level=1., pan=0., sustain=1., shine=.3):
    """Struck tine, with stretch-tuned overtones and a resonating octave."""
    t = clock(min(4.2, 2.4*sustain))
    phase = TAU*pitch(note)*t
    decay = np.exp(-t/sustain)
    p = phase + (.27+.8*shine)*np.exp(-t/.043)*np.sin(2.002*phase)
    beat = np.sin(p) + .28*np.sin(phase*1.0021+.2)
    x = beat*decay**2.9
    x += .45*np.sin(phase*2.0009+.08)*decay**5.3
    x += .18*np.sin(phase*3.004)*decay**8
    x += (.02+.14*shine)*np.sin(phase*4.13)*decay**12
    x += shine*.15*np.sin(phase*5.47)*decay**14
    x += .057*np.exp(-t/.016)*hiss(t, 480, 4800)
    x *= window(t, .005 if shine<.6 else .002, .08)
    place(at, x, .138*level, pan, .58, .19)


def pulse(at, note, level, pan):
    t = clock(.64)
    u = TAU*pitch(note)*t
    env = np.exp(-t/.114)
    tone = .84*np.sin(u + .64*env*np.sin(u*2.)) + .31*np.sin(2*u)
    tone += .15*np.sin(3*u)*env + .15*np.sin(4.01*u)*env**2
    place(at, tone*window(t,.004,.09)*env, .108*level, pan, .36,.18, music)


def strings(at, notes, length, level, brilliance):
    """Slow, drifting octave stacks. Harmonically richer on the last crescendo."""
    t = clock(length)
    for index,note in enumerate(notes):
        hz = pitch(note)
        for branch in [-1,1]:
            shift = branch*(.00155+rng.uniform(0,.0012))
            r = rng.uniform(0,TAU)
            phase = TAU*hz*t*(1+shift)+r
            phase += .13*np.sin(TAU*t*.41+r) + .024*np.sin(TAU*t*5.3+r)
            warm = np.sin(phase) + .37*np.sin(phase*2+.24)
            vivid = (np.sin(3*phase)+.79*np.sin(4*phase+.5)
                     +.58*np.sin(5*phase)+.41*np.sin(6*phase))
            vivid += .27*np.sin(7*phase+.8)+.16*np.sin(8*phase)
            swell = ramp(t/(.61+.13*index)) * (.94+.06*np.sin(TAU*1.03*t+r))
            x = (warm + .24*brilliance*swell*vivid)
            x *= window(t,.38+.2*rng.random(),.92) * (.67+.33*swell)
            gain = [.94,1.,.9,.89,.75,.48][index]
            place(at,x,.039*level*gain,.74*branch,.46,0,music)


def low(at, note, length, level):
    t = clock(length)
    ph = TAU*pitch(note)*(t+.00027*(1-np.exp(-92*t)))
    voice = np.sin(ph) + .59*np.sin(2*ph) + .36*np.sin(3*ph)
    voice += (.18*np.sin(4*ph)+.12*np.sin(5*ph)+.081*np.sin(6*ph)) * np.exp(-t*2)
    voice *= .87+.13*np.cos(2*TAU*t)
    place(at,voice*window(t,.031,.17), .193*level,bus=music)


sidechain = np.ones(N)


def hit(at, level, huge=0):
    t = clock(.74+huge*.96)
    ph = TAU * ((50.5-huge*8)*t + 2.38*(1-np.exp(-42*t)) + .6*(1-np.exp(-245*t)))
    x = np.tanh(1.28*np.sin(ph)+.15*np.sin(2*ph))
    x += .21*hiss(t,280,2900)*np.exp(-t/.008)
    x *= window(t,.0012,.15)*np.exp(-t/(.116+.184*huge))
    place(at,x,.39*level)
    if huge:
        rumble = hiss(t,64,380)*np.exp(-t/.32)*window(t,.011,.39)
        place(at,rumble,.082*level*huge,0,.61)
    i = round(RATE*at)
    sidechain[i:i+len(t)] *= 1 - min(.56,.53*level)*np.exp(-t/.098)*ramp(t/.004)


def clap(at, level, pan):
    t = clock(.57)
    x = hiss(t,840,7300)*np.exp(-t/.061)
    ph = TAU*(182*t+.95*(1-np.exp(-39*t)))
    x += 1.12*np.sin(ph)*np.exp(-t/.054)
    place(at,x*window(t,.002,.1),.077*level,pan,.44,.03)
    for lag in [.009,.021]:
        x = hiss(t,1200,3800)*window(t,.001,.17)*np.exp(-t/.041)
        place(at+lag,x,.042*level,rng.uniform(-.65,.65),.27)


def tic(at, level, pan, tail=.035):
    t = clock(.31)
    x = hiss(t,5400,11700)*np.exp(-t/tail)
    x += .41*np.sin(TAU*t*3643)*np.exp(-t/.006)
    place(at,x*window(t,.001,.066),.028*level,pan,.18,.02)


def whoosh(at, duration, level, shine=True):
    """Cross-zoom wind. Three moving noise bands land at the same instant."""
    t = clock(duration+1.48)
    for sign in [-1,1]:
        for n,(lo,hi,power) in enumerate([(95,370,.76),(410,1840,.56),(2450,10500,.22)]):
            if not shine and n == 2:
                continue
            distance = t-duration
            drift = np.minimum(t/duration,1)
            envelope = drift**(2.+n*.87)*np.exp(-np.maximum(0,distance)*4.1)
            envelope *= (.47+.53*ramp(np.abs(distance)/.109))
            x = hiss(t,lo,hi)*envelope*window(t,.1,.33)
            place(at-duration,x,.063*level*power,.87*sign,.21)


def reversed_halo(at, duration, notes, level):
    t = clock(duration)
    for index,note in enumerate(notes):
        phase = TAU*pitch(note)*(t-.019*t*(1-t/duration))
        x = np.sin(phase)+.28*np.sin(phase*2.005)
        x *= window(t,.45,.08)*(t/duration)**(2.+index/3)
        place(at-duration,x,.045*level,(-1)**index*.48,.26)


def key_tap(at, size, pan, level):
    """Independent keycap tick, spring, case knock, and softer return."""
    t = clock(.117)
    down = hiss(t,2320*size,7800)*np.exp(-t/.0036)
    down += .57*np.sin(TAU*2940*size*t)*np.exp(-t/.005)
    place(at,down*window(t,.0005,.012),level*.126,pan,.083)
    case = .45*hiss(t,410,1760)*np.exp(-t/.01)
    for f,vol,decay in [(410,.94,.012),(780,.67,.009),(1540,.47,.007),(4950,.075,.022)]:
        case += vol*np.exp(-t/decay)*np.sin(TAU*f*size*t)
    place(at+.0039,case*window(t,.00055,.013),level*.18,pan,.095)
    up = (hiss(t,1960,5200)+.51*np.sin(TAU*1140*size*t))*np.exp(-t/.004)
    place(at+rng.uniform(.041,.062),up*window(t,.0003,.034),level*.072,pan,.12)


def recall():
    """A two-bar ii–V response. Leave space around the dry mechanical keys."""
    whoosh(8,.7,.56)
    hit(8,.66,.34)
    strings(7.81,[52,55,59,62,66],2.98,.61,.42)
    low(8,40,2.09,.53)
    crystal(8.024,71,.49,-.08,.81,.18)
    for i,(dt,ratio,pan,level) in enumerate([
        (.421,1.03,-.29,.95),(.536,.91,.20,.88),(.628,1.13,-.12,.80),
        (.781,.98,.21,.85),(.897,1.08,-.22,.74),(1.027,.78,.04,1.18)
    ]):
        key_tap(8+dt,ratio,pan,level)
    hit(9.5,.38)
    pulse(9.25,59,.47,-.28)
    pulse(9.5,62,.4,.25)
    pulse(9.75,66,.39,-.19)
    reversed_halo(10,.62,[59,64,71],.42)
    strings(9.8,[52,57,61,64,71],2.86,.76,.49)
    low(10,33,2.03,.65)
    hit(10,.53)
    # A rising scan resolves into a struck E. The two moving bands meet in the centre.
    t=clock(.319)
    ph=TAU*pitch(69)*(t+1.9*t*t+.39*t**3)
    for side in [-1,1]:
        wave = np.sin(ph+side*.003*ph*(1-t/t[-1]))
        wave += .16*np.sin(2*ph+side*.5)
        place(10,wave*window(t,.04,.11),.038,.76*side,.41)
    for dt,note,gain,pan,hold in [
        (.005,76,.52,-.37,.29),(.096,81,.56,.42,.34),
        (.188,85,.51,-.21,.37),(.285,88,.57,.04,.85)
    ]:
        crystal(10+dt,note,gain,pan,hold,.17)
    for step,note in enumerate([57,61,64,71,64,61]):
        pulse(10.5+step*.25,note,.44,.34*(-1)**step)
    hit(10.75,.32)
    clap(11,.55,.14)
    tic(11.25,.49,-.59)
    hit(11.5,.39)
    tic(11.75,.53,.47)
    crystal(10.78,76,.49,.07,.84,.2)
    crystal(11.53,73,.45,-.12,.96,.2)


def profile():
    """Three bars of call and response for the two contrasting writing styles."""
    # The D chord and camera sweep are doubled from the cue at 18s, below.
    # Keep the pulse below speech, and give each example a different articulation.
    low(12,38,2.09,.62)
    strings(13.81,[54,59,62,66,69],2.88,.68,.38)
    low(14,35,2.02,.59)
    strings(15.82,[52,57,61,64,71],2.85,.66,.47)
    low(16,33,2.02,.59)
    for at,notes in [(12,[54,57,62,64]),(14,[54,59,62,66]),(16,[52,57,61,64])]:
        hit(at,.62,.22 if at==12 else 0)
        hit(at+1.5,.35)
        clap(at+1,.34,-.1)
        for step in [1,3,5,7]:
            tic(at+step*.25,.32, .35 if step==3 else -.42)
        for step,n in enumerate([0,1,2,3,1,2,0,1]):
            pulse(at+step*.25, notes[n], [.4,.23,.31,.41,.19,.28,.44,.22][step],
                  .41*np.cos(2.2*step))
    # Brisk, close and ascending. The answer has longer overlapping notes.
    for at,note in [(12.36,69),(12.54,74),(12.76,78),(13.51,76)]:
        crystal(at,note,.41,-.35,.57,.20)
    for at,note in [(15.12,78),(15.52,74),(16.27,73),(16.99,69)]:
        crystal(at,note,.39,.35,1.12,.11)


def plugin_centre():
    """Finish local memory, then light three plugin nodes before the 35.6s swell."""
    for at,root,notes,gain in [
            (28,33,[52,57,62,64,71],.76),
            (30,35,[54,59,62,66,69],.75),
            (32,31,[50,55,59,62,69],.80)]:
        strings(at-.19,notes,2.87,gain,.52)
        low(at,root,2.03,.87*gain)
        hit(at,.62,.32 if at==30 else 0)
        hit(at+.75,.22)
        hit(at+1.5,.34)
        clap(at+1,.31 if at==28 else .17,.16)
        for step,n in enumerate([0,1,3,1,2,1,4,3]):
            pulse(at+step*.25,notes[n],[.45,.24,.38,.4,.22,.29,.34,.31][step],
                  .4*np.sin(1.8*step))
        for step in [1,3,5,7]:
            tic(at+step*.25,.34,.28*(-1)**(step//2))
    crystal(28.02,76,.48,-.14,1.12,.19)
    crystal(28.77,73,.39,.08,1.,.15)
    whoosh(30,.78,.47)
    crystal(30.05,71,.4,.11,.88,.12)
    for at,note,pan in [(31,78,-.4),(32,81,0.),(33,83,.4)]:
        # One short shimmer and one low-amplitude upper partial per light.
        crystal(at,note,.42,pan,.64,.14)
        crystal(at+.038,note+12,.12,pan,.45,.12)
        tic(at,.38,pan,.019)


# The rising A–D–F# cell appears in distant glass, the lead, and the logo.
# time, bass, voicing, amplitude, length
chords = [
    (-.28,38,[50,57,62,64,66],.74,4.95),
    (3.81,35,[54,57,62,66,73],.67,2.92),
    (5.81,31,[50,55,59,62,69],.76,2.88),
    (7.81,38,[54,57,62,64,69],.80,2.91),
    (9.81,33,[52,57,61,64,71],.72,2.84),
    (11.8,35,[54,59,62,66,73],.89,2.95),
    (13.8,37,[52,57,61,64,69],.83,2.87),
    (15.8,31,[50,55,59,62,69],.86,2.87),
    (17.8,33,[52,57,62,64,71],.83,2.02),
    (19.85,38,[50,57,62,64,66,78],1.11,2.94),
    (21.8,37,[52,57,61,64,69,76],.99,2.95),
    (23.8,35,[54,59,62,66,69,73],1.02,2.94),
    (25.8,31,[50,55,59,62,69,74],1.11,2.97),
    (27.8,40,[52,59,62,66,67,76],1.07,2.79),
    (29.8,33,[52,57,61,64,71,76],1.13,2.63),
    (31.8,38,[50,57,62,66,69,76],1.31,2.93),
    (33.8,31,[50,55,59,62,66,74],1.29,2.11),
    (35.45,38,[50,57,62,64,66],.91,3.91),
]
for index,(at,root,notes,gain,length) in enumerate(chords):
    when=0 if index==0 else (35.55 if index==17 else 2+2*index)
    # Carry the soft pre-roll of each string attack with its downbeat.
    if when==8:
        # Repeat the opening of the reply arrangement for the profile introduction,
        # retaining the exact pickup at 11.81s from the shorter film.
        state = rng.bit_generator.state
        strings(at+4,notes,length,gain,.47)
        rng.bit_generator.state = state
    strings(at+cue(when)-when,notes,length,gain,.47 if at<18 else 1.27)
    when=cue(when)
    low(when,root,length-.83, .58 if index==0 else gain*.90)
    if index in (0,17):
        continue
    # An answering, syncopated pulse moves between the two channels.
    pattern = [0,1,3,1,2,3,1,4] if index%2 else [0,1,2,4,3,2,1,3]
    for step,note in enumerate(pattern):
        accent=[.69,.35,.66,.86,.36,.55,.91,.45][step]
        if index in (8,16) and step>=6:
            continue
        if index==1 and step%2:
            continue
        pulse(when+step*.25, notes[note], gain*accent, .38*np.cos(step*2.2))
        if 12<=index<=15 and step%2==0:
            pulse(when+step*.25+.125, notes[pattern[step+1]]+12, .32, -.45)


melody = [
    (.31,69,.53),(.56,74,.78),(1.32,78,.75),(2.28,76,.56),(3.02,69,.33),
    (4.08,71,.67),(4.55,74,.75),(5.27,78,.57),(6.01,76,.63),(6.75,74,.48),
    (8.03,69,.54),(8.31,74,.74),(8.99,78,.65),(9.77,81,.56),
    (10.49,76,.68),(11.27,73,.45),(11.76,69,.41),
    (12.02,71,.66),(12.78,74,.57),(13.53,78,.74),(14.06,76,.52),
    (15.26,73,.41),(16.07,67,.51),(16.34,71,.5),(16.78,74,.66),
    (17.53,81,.56),(18.02,76,.55),(18.77,73,.37),
    (20.,69,.91),(20.26,74,1.),(21.01,78,1.05),(21.76,81,.87),
    (22.51,76,.93),(23.24,73,.73),(23.75,69,.61),
    (24.01,71,.80),(24.75,74,.92),(25.51,78,.78),(25.76,81,.72),
    (26.26,83,.87),(27.01,81,.68),(27.51,78,.73),(28.,76,.81),
    (28.74,71,.67),(29.19,74,.72),(29.75,76,.74),
    (30.02,81,.78),(30.74,80,.58),(31.01,81,.51),(31.5,85,.69),
    (32.,86,.99),(32.76,81,.94),(33.25,78,.73),(33.72,76,.58),
    (34.01,74,1.04),(34.74,71,.81),(35.22,69,.50),
    (35.58,69,.79),(35.83,74,.95),(36.56,78,.92),(37.53,86,.38),
]
for j,(at,note,level) in enumerate(melody):
    hold = 1.92 if at<4 or at>35.5 else 1.08
    crystal(cue(at),note,level,rng.uniform(-.14,.14),hold,.25)
    if 20<=at<35.5:
        crystal(cue(at)+.012,note-12,.48*level,.17,hold*1.37,.1)

# Drum group and the low-frequency impacts on the primary cuts.
for t,gain,depth in [(.08,.46,.84),(4,.72,.53),(8,.71,.33),(12,.78,.56),
                     (16,.66,.61),(20,1.06,.88),(24,.87,.47),(28,.93,.53),
                     (32,1.22,1.),(35.55,.94,.85)]:
    hit(cue(t),gain,depth)
for bar in (4,6,8,10,12,14,16,20,22,24,26,28,30,32,34):
    loud = .68 if bar<16 else (.45 if bar==16 else 1.)
    if bar%4:
        hit(cue(bar),loud*.88)
    hit(cue(bar)+.75,.48*loud)
    if bar!=34:
        hit(cue(bar)+1.5,.66*loud)
    clap(cue(bar)+1,loud*.89,.05)
    for step in range(1,8,2):
        if bar==34 and step>5:
            break
        tic(cue(bar)+step*.25,loud*rng.uniform(.54,.95),rng.uniform(-.75,.75),.061 if step==3 else .031)
    if 11<bar<16 or 24<=bar<34:
        tic(cue(bar)+.62,.51,-.51)
        tic(cue(bar)+1.63,.42,.55)
        tic(cue(bar)+1.88,.55,-.31)
for index in range(14):
    hit(cue(18)+index*.125,.17+.016*index)
    tic(cue(18)+index*.125,.14+.037*index,.46*(-1)**index)

# Sound design. The incoming signal and the confirmation share the same contour.
for when,note in [(4.24,78),(4.36,81),(8.19,76),(8.30,78),(14.38,81),(14.50,85)]:
    crystal(cue(when),note,.39, .32,.51,.28)
for when in (8.51,9.02,12.46,13.18):
    for j in range(5):
        tic(cue(when)+.061*j,.45,.72-.31*j,.007)
for j in range(24):
    at = 24.61 + .232*j + rng.uniform(-.035,.035)
    crystal(cue(at), rng.choice([86,90,93,95,97]), rng.uniform(.064,.196),
            rng.uniform(-.88,.88), rng.uniform(.47,.94),.37)
for at,dur,level in [(0.39,.71,.34),(4,1.17,.80),(8,.7,.58),(12,1.12,.79),
                     (16,.9,.65),(19.62,1.68,.98),(20,.4,1.17),(22.04,.72,.56),
                     (24.6,.91,.52),(28.53,1.65,.78),(32,2.4,1.28),(35.55,.85,1.)]:
    if at==8:
        state = rng.bit_generator.state
        whoosh(12,dur,level)
        rng.bit_generator.state = state
    whoosh(cue(at),dur,level)
for at,dur,notes,g in [(4,1.2,[57,62,66],.63),(12,1.,[57,61,64],.42),
                       (19.73,1.75,[57,64,69,73],1.16),(22.,.8,[62,66,69],.68),
                       (28.,1.4,[59,62,69],.77),(31.98,2.,[57,64,69,73,76],1.32),
                       (35.51,.97,[55,59,62],.85)]:
    reversed_halo(cue(at),dur,notes,g)

# Keep the seed of the original instruments and reflection field consistent.
main_rng, rng = rng, np.random.default_rng(2351)
recall()
profile()
plugin_centre()
rng = main_rng

# A tapered, diffuse reflection field. Filter the low end before feeding it.
dry += music*sidechain[:,None]
delay = band(delay,280,5350)
for n in range(1,5):
    lag=round(RATE*.375*n)
    tap = delay[:-lag, ::-1 if n%2 else 1] * (.58**(n-1))
    tap *= [.92,.57] if n%2 else [.57,.92]
    dry[lag:] += tap
    room[lag:] += tap*.51
for channel in [0,1]:
    t = clock(4.15)
    impulse = hiss(t,185,8200)*window(t,.062,.54)*np.exp(-t/.68)
    impulse += .22*hiss(t,300,1900)*window(t,.18,.79)*np.exp(-t/1.03)
    impulse *= .40/np.linalg.norm(impulse)
    for delay_s in [.03,.065,.089,.101,.125,.167]:
        impulse[round(RATE*delay_s*rng.uniform(.94,1.06))]+=.106*rng.choice([-1,1])
    source = room[:,channel]*.82 + room[:,1-channel]*.18
    dry[:,channel] += oaconvolve(band(source,163,8100),impulse)[:N]

mix = band(dry,28,17600)
seconds = clock(DURATION)
mix *= (1-.68*ramp((seconds-cue(19.55))/.17)*ramp((cue(19.995)-seconds)/.062))[:,None]
mix *= window(seconds,.031,1.97)[:,None]
# Slow stereo-linked bus compression followed by short look-ahead peak control.
rms = np.sqrt(np.maximum(0,uniform_filter1d(np.mean(mix**2,axis=1),RATE//3)))
mix *= (1.28*(.155/np.maximum(.155,rms))**.62)[:,None]
peak = maximum_filter1d(np.max(np.abs(mix),axis=1),round(RATE*.074))
limit = uniform_filter1d(.832/np.maximum(.832,peak),round(RATE*.05))
mix *= limit[:,None]
mix *= .83/np.max(np.abs(mix))

if __name__ == "__main__":
    destination = Path(__file__).resolve().parents[1]/"public"/"score-56.wav"
    dither = rng.triangular(-1.,0.,1.,size=mix.shape)
    wavfile.write(destination, RATE, np.rint(mix*32767+dither).astype('<i2'))
    print(destination, len(mix)/RATE, "seconds", np.corrcoef(mix.T)[0,1], "L/R correlation")
