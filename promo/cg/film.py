"""Render the 3D negative in linear light, with a wide or a tall camera."""
import argparse
import os
from pathlib import Path
import subprocess
import time

import moderngl as gl
import numpy as np
from PIL import Image

HERE = Path(__file__).resolve().parent
HOME = HERE.parent
os.chdir(HOME)
FPS = 30
DURATION = 56
VS = """#version 430
out vec2 uv;
void main(){
    uv=vec2((gl_VertexID<<1)&2,gl_VertexID&2);
    gl_Position=vec4(uv*2.-1.,0.,1.);
}
"""
BLUR = """#version 430
in vec2 uv;
out vec4 pixel;
uniform sampler2D inputMap;
uniform vec2 stepUV;
void main(){
    vec3 b=texture(inputMap,uv).rgb*.227027;
    vec2 p=stepUV*1.384615;
    vec2 q=stepUV*3.230769;
    b+=(texture(inputMap,uv+p).rgb+texture(inputMap,uv-p).rgb)*.316216;
    b+=(texture(inputMap,uv+q).rgb+texture(inputMap,uv-q).rgb)*.070270;
    pixel=vec4(b,1.);
}
"""


def shader(name):
    files=['field.glsl']
    if name=='cosmos.frag':
        files.extend(('recall.glsl', 'hub.glsl'))
    files.append(name)
    return "#version 430\n" + '\n'.join((HERE / f).read_text(encoding="utf-8") for f in files)


class Film:
    def __init__(self, size, recall=False):
        self.size = size
        self.recall = recall
        self.ctx = c = gl.create_standalone_context(require=430)
        print(c.info["GL_RENDERER"], size, flush=True)
        self.ctx.enable(gl.PROGRAM_POINT_SIZE)
        self.ctx.blend_func = gl.ONE, gl.ONE
        rng = np.random.default_rng(42)
        self.cloud = c.texture3d((128,)*3, 1, rng.integers(0,256,(128,)*3,dtype='u1').tobytes())
        self.sky = c.program(vertex_shader=VS,fragment_shader=shader('cosmos.frag'))
        self.sky_quad = c.vertex_array(self.sky,[])
        self.fx = c.program(vertex_shader=VS,fragment_shader=shader('finish.frag'))
        self.fx_quad = c.vertex_array(self.fx,[])
        self.blur = c.program(vertex_shader=VS,fragment_shader=BLUR)
        self.filter_quad = c.vertex_array(self.blur,[])
        self.parts = None
        if (HERE/'dust.vert').exists():
            self.parts=c.program(vertex_shader=shader("dust.vert"),fragment_shader=shader("dust.frag"))
            self.points=c.vertex_array(self.parts,[])
        if not recall:
            from portrait import face
            self.portrait=c.program(vertex_shader=shader("portrait.vert"),fragment_shader=shader("dust.frag"))
            self.bust=c.vertex_array(self.portrait,[(c.buffer(face()),'3f 3f 2f','coord','normal','param')])
        self.cast = None
        if (HERE/'traveller.py').exists():
            from traveller import Cast
            self.cast=Cast(c,shader)
        self.image = self.target(size, depth=True)
        self.levels = []
        w,h = size
        for i in range(7):
            w,h = max(1,w//2),max(1,h//2)
            self.levels.append((self.target((w,h)),self.target((w,h))))
            self.fx['b'+str(i+1)]=i+1
        self.output=c.framebuffer([c.texture(size,4,dtype='f1')])

    def target(self,size,depth=False):
        tex=self.ctx.texture(size,4,dtype='f2')
        tex.repeat_x=tex.repeat_y=False
        z=self.ctx.depth_renderbuffer(size) if depth else None
        return self.ctx.framebuffer([tex],z)

    def update(self,program,t):
        program['t']=t
        program['res']=self.size
        if 'story' in program:
            program['story']=self.story
        if 'field' in program:
            program['field']=9

    def frame(self,t):
        self.story=-1. if self.recall else t
        if not self.recall:
            # Hold the original rings under each new animated feature. Ease
            # the memory globe to a stop before it flies apart as modules.
            if t>=35.5: t-=12.
            elif t>=35.1: t=23.3+(t-35.1)**2/.8
            elif t>=29.5: t=23.3
            elif t>29.1: t=t-6.-(t-29.1)**2/.8
            elif t>=18.: t-=6.
            elif t>12.: t=12.
        # Open up the space between the incoming signal and the AI reply.
        t = t if t < 6 else 6+(t-6)/3 if t < 12 else t-4
        c=self.ctx
        self.image.use()
        self.image.clear()
        self.cloud.use(9)
        self.update(self.sky,t)
        self.sky_quad.render(vertices=3)
        if self.parts:
            self.update(self.parts,t)
            c.enable(gl.BLEND)
            def dust(group,count):
                self.parts['group']=group
                self.points.render(mode=gl.POINTS,vertices=count)
            dust(0,18200)
            if t<4 or 20<=t<31:
                dust(1,252*1792)
                dust(2,16000)
                if 20.42<=t<24.96: dust(7,68*1536)
                if 24<=t<30: dust(6,1200)
            elif 4<=t<12:
                if not 12.55<self.story<17.45:
                    dust(3,240*2048)
                if 11.58<self.story<18.42:
                    self.update(self.portrait,t)
                    self.bust.render(mode=gl.POINTS)
            elif 12<=t<20:
                if self.story<30.44:
                    dust(4,232*1536)
            if 26.5<=t<36.3:
                dust(5,1250000)
            c.disable(gl.BLEND)
        if self.cast and (t<4 or 20<=t<29):
            self.cast.draw(t,self.update)
        tex=self.image.color_attachments[0]
        for a,b in self.levels:
            a.use()
            tex.use(0)
            self.blur['stepUV']=(.61/a.width,0.)
            self.filter_quad.render(vertices=3)
            b.use()
            a.color_attachments[0].use(0)
            self.blur['stepUV']=(0.,.97/a.height)
            self.filter_quad.render(vertices=3)
            tex=b.color_attachments[0]
        self.output.use()
        self.update(self.fx,t)
        self.image.color_attachments[0].use(0)
        for i,(_,b) in enumerate(self.levels):
            b.color_attachments[0].use(i+1)
        self.fx_quad.render(vertices=3)
        return self.output.read(components=3,alignment=1)


def main():
    ap=argparse.ArgumentParser()
    ap.add_argument('--tall',action='store_true')
    ap.add_argument('--recall',action='store_true',help="render the earlier 44-second edit")
    ap.add_argument('--height',type=int,default=1080,help="short dimension of the frame")
    ap.add_argument('--stills',nargs='+',type=float)
    ap.add_argument('--software',action='store_true')
    args=ap.parse_args()
    short=args.height
    size=(round(short*16/18)*2,short)
    label="tall" if args.tall else "wide"
    if args.tall:
        size=size[::-1]
    Path('out').mkdir(exist_ok=True)
    shot=Film(size,args.recall)
    version='recall' if args.recall else '56'
    if args.stills:
        for sec in args.stills:
            pixels=shot.frame(sec)
            still=Image.frombytes('RGB',size,pixels,'raw','RGB',0,-1)
            still.save(f'out/{label}-{version}-{sec:g}.jpg',quality=95,subsampling=0)
        return
    enc=['libx264','-crf','13','-preset','fast'] if args.software else [
        'h264_nvenc','-preset','p6','-rc','vbr','-cq','13','-b:v','0','-spatial-aq','1','-aq-strength','8']
    tmp=Path(f'out/{label}-{version}-plate.tmp.mp4')
    command=['ffmpeg','-hide_banner','-loglevel','error','-y','-f','rawvideo',
             '-s',f'{size[0]}x{size[1]}','-pix_fmt','rgb24','-r',str(FPS),'-i','-',
             '-vf','vflip,scale=out_color_matrix=bt709,format=yuv420p','-c:v',*enc,
             '-colorspace','bt709','-color_primaries','bt709','-color_trc','bt709',
             '-g','30','-movflags','+faststart',str(tmp)]
    start=time.perf_counter()
    with subprocess.Popen(command,stdin=subprocess.PIPE) as writer:
        for f in range((44 if args.recall else DURATION)*FPS):
            writer.stdin.write(shot.frame(f/FPS))
            if f%120==0:
                print(f,round(time.perf_counter()-start,1),flush=True)
        writer.stdin.close()
        if writer.wait():
            raise SystemExit("Video encoding failed")
    tmp.replace(f'public/{label}-{version}.mp4')
    print('Plate complete',round(time.perf_counter()-start,1))

if __name__=="__main__":
    main()
