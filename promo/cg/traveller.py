"""A clothed figure, authored in metres as a set of elliptical lofts."""
import moderngl as gl
import numpy as np
from scipy.interpolate import PchipInterpolator


def figure(detail):
    vertices=[]
    indices=[]
    start=0

    def loft(kind, rings, side=1, sides=48):
        nonlocal start
        m=max(9,int(sides*detail))
        n=max(6,int((len(rings)-1)*4*detail))
        raw=np.array(rings)
        v=PchipInterpolator(np.arange(len(raw)),raw)(np.linspace(0,len(raw)-1,n))
        y,x,z,w,d=v.T[:,:,None]
        u=np.linspace(0,np.pi*2,m+1)[None,:]
        px=x+w*np.sin(u)*side
        pz=z+d*np.cos(u)
        py=y+np.zeros_like(px)
        if kind==1: # short jacket, higher at the nape
            py+=.017*np.cos(u)*np.clip((y-1.38)/.14,0,1)
            pz+=.008*np.sin(3*u)**2*np.cos(u)
        if kind==2: # relaxed elbow
            py-=.014*np.sin(u)*np.clip((y-1.3)/.15,0,1)*np.minimum(w/.075,1)
        if kind==5: # cropped hair
            py-=np.cos(u)*.041*np.clip((1.77-y)/.088,0,1)
            py+=.003*np.cos(u*9+y*72)+.002*np.sin(u*27+y*123)
            px+=.0025*np.cos(u*17+y*86)
            pz+=.0022*np.sin(u*36+y*121)
        xyz=np.stack([px,py,pz],-1)
        normals=np.cross(np.gradient(xyz,axis=1),np.gradient(xyz,axis=0))*side
        normals[:,0]=normals[:,-1]=(normals[:,0]+normals[:,-1])*.5
        normals/=np.maximum(1e-9,np.linalg.norm(normals,axis=2,keepdims=True))
        vertices.append(np.concatenate([xyz,normals,np.full_like(xyz[:,:,:1],kind)],axis=-1).reshape(-1,7))
        offset=(np.arange(n-1)[:,None]*(m+1)+np.arange(m)[None,:]+start).ravel()
        indices.append((offset[:,None]+np.array([0,1,m+1,m+1,1,m+2])).ravel())
        start+=n*(m+1)

    # Each ring is (height, lateral offset, depth, half width, half depth).
    loft(0,[(1.41,0,0,.081,.07),(1.5,0,.004,.068,.066),(1.565,0,.003,.058,.059),
            (1.642,0,-.013,.058,.056),(1.71,0,-.03,.05,.052)])
    loft(3,[(1.565,0,-.072,.029,.025),(1.588,0,-.043,.06,.068),(1.63,0,-.016,.075,.094),
            (1.686,0,-.009,.082,.103),(1.746,0,0,.075,.086),(1.78,0,0,.052,.058),(1.797,0,0,.001,.001)])
    loft(5,[(1.659,0,.002,.076,.09),(1.679,0,.001,.083,.106),(1.70,0,.001,.087,.111),
            (1.738,.002,0,.09,.107),(1.774,.006,0,.082,.093),(1.8,.009,-.003,.061,.073),
            (1.815,.013,0,.031,.042),(1.822,.013,0,.001,.001)],sides=114)
    loft(1,[(.806,0,.004,.13,.093),(.815,0,.001,.174,.121),(.847,0,0,.178,.119),
            (.858,0,0,.184,.124),(.946,0,-.008,.177,.12),(.98,0,-.01,.171,.117),
            (1.033,0,-.005,.18,.112),(1.11,0,0,.165,.12),(1.215,0,0,.181,.126),
            (1.32,0,0,.203,.134),(1.377,0,.002,.215,.129),(1.416,0,.002,.227,.119),
            (1.452,0,0,.21,.105),(1.477,0,0,.153,.091),(1.51,0,0,.091,.079),
            (1.521,0,0,.064,.07)],sides=100)
    loft(6,[(1.425,0,0,.137,.085),(1.473,0,0,.125,.102),(1.517,0,.007,.097,.092),
            (1.551,0,.006,.099,.091),(1.556,0,.006,.096,.086),(1.556,0,.006,.082,.079),
            (1.52,0,.006,.077,.073)])
    for side in (-1,1):
        def limb(kind, rings):
            loft(kind,[(y,x*side,z,w,d) for y,x,z,w,d in rings],side=side,sides=42)
        limb(3,[(1.624,.076,0,.006,.01),(1.64,.085,.002,.012,.016),
                (1.667,.085,.003,.012,.019),(1.685,.083,.007,.008,.01),(1.69,.082,.003,.002,.002)])
        limb(2,[(.884,.267,-.019,.042,.043),(.899,.266,-.018,.046,.05),(.93,.264,-.016,.045,.05),
                (.94,.264,-.015,.051,.058),(.98,.264,-.01,.049,.059),(1.03,.261,.006,.051,.064),
                (1.111,.256,.018,.062,.072),(1.143,.252,.02,.059,.068),(1.182,.247,.024,.061,.076),
                (1.268,.233,.018,.062,.076),(1.35,.221,.007,.071,.09),
                (1.413,.207,0,.066,.079),(1.453,.182,0,.032,.044),(1.466,.179,0,.008,.016)])
        limb(3,[(.711,.261,-.045,.007,.018),(.736,.273,-.037,.019,.037),
                (.805,.276,-.025,.027,.047),(.877,.268,-.018,.029,.032),(.936,.263,-.015,.031,.032)])
        limb(4,[(.063,.145,.017,.058,.063),(.117,.145,.015,.06,.057),(.184,.142,.016,.063,.067),
                (.286,.128,.019,.069,.076),(.411,.114,.01,.068,.075),(.475,.108,0,.069,.075),
                (.513,.105,.01,.08,.075),(.589,.1,.009,.079,.081),(.76,.095,-.001,.093,.099),
                (.852,.09,0,.091,.104),(.944,.086,0,.085,.093)])
        limb(4,[(.003,.151,-.027,.064,.113),(.036,.151,-.04,.066,.125),
                (.072,.146,-.01,.058,.094),(.111,.145,.008,.051,.06)])
    return np.concatenate(vertices).astype('f4'),np.concatenate(indices).astype('i4')


class Cast:
    def __init__(self,ctx,shader):
        self.ctx=ctx
        self.prog=ctx.program(vertex_shader=shader('cast.vert'),fragment_shader=shader('cast.frag'))
        self.models=[]
        for scale in (1.,.25):
            v,i=figure(scale)
            model=ctx.vertex_array(self.prog,[(ctx.buffer(v),'3f 3f 1f','coord','normal','kind')],ctx.buffer(i))
            self.models.append(model)

    def draw(self,t,update):
        self.ctx.enable(gl.DEPTH_TEST | gl.BLEND)
        self.ctx.blend_func=gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA
        update(self.prog,t)
        self.prog['crowd']=False
        self.models[0].render()
        if 24.2<t<28.7:
            self.prog['crowd']=True
            self.models[1].render(instances=38)
        self.ctx.disable(gl.DEPTH_TEST | gl.BLEND)
        self.ctx.blend_func=gl.ONE,gl.ONE
