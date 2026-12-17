"""A synthetic, point-sampled portrait for the style profile."""
import numpy as np
from scipy.interpolate import PchipInterpolator


def face():
    # Each level is (height, face depth, back of head, half width).
    levels=np.array([
        [-.359,-.306,-.251,.019],[-.345,-.357,-.142,.102],
        [-.313,-.387,-.039,.148],[-.269,-.397,.075,.186],
        [-.23,-.388,.183,.211],[-.181,-.395,.253,.245],
        [-.141,-.404,.31,.263],[-.103,-.415,.357,.278],
        [-.057,-.413,.393,.294],[-.023,-.414,.415,.311],
        [.012,-.416,.435,.324],[.062,-.416,.454,.337],
        [.112,-.415,.467,.335],[.153,-.421,.472,.331],
        [.192,-.433,.474,.333],[.24,-.432,.473,.342],
        [.305,-.424,.468,.348],[.39,-.390,.44,.339],
        [.46,-.342,.393,.305],[.52,-.28,.33,.251],
        [.58,-.188,.237,.165],[.61,-.091,.154,.093],
        [.622,.016,.048,.02],[.623,.031,.032,.001],
    ])
    collar=np.array([
        [-.941,-.36,.38,1.08],[-.806,-.298,.34,.89],
        [-.712,-.25,.315,.65],[-.637,-.157,.274,.419],
        [-.568,-.124,.235,.24],[-.491,-.127,.197,.184],
        [-.379,-.153,.189,.172],[-.298,-.18,.215,.177],
        [-.222,-.202,.232,.184],[-.05,-.209,.243,.176],
    ])

    def section(table,n,m,head):
        y=np.linspace(table[0,0],table[-1,0],n)[:,None]
        angle=np.linspace(-np.pi,np.pi,m,endpoint=False)[None,:]
        front,back,r=np.moveaxis(PchipInterpolator(table[:,0],table[:,1:])(y),-1,0)
        x=front+(back-front)*(.5-.5*np.cos(angle))
        z=r*np.sin(angle)
        y=y+np.zeros_like(x)
        attr=np.zeros_like(x)
        if head:
            def lump(w,d,h,k):
                return np.exp(-((np.abs(z)-w)/d)**2-((y-h)/k)**2)*np.clip(-x*4,0,1)
            # Continuous orbital rims, inner eye, cheekbone and brow.
            x+=.045*lump(.129,.095,.104,.073)+.019*lump(.209,.1,.148,.098)
            x-=.014*lump(.133,.125,.2,.039)+.034*lump(.214,.114,.019,.083)
            lid=.098+.010*((np.abs(z)-.145)/.072)**2+.046*(np.abs(z)-.145)
            lashes=lump(.145,.076,lid,.005)
            x-=.022*lump(.14,.076,lid+.009,.022)
            brow=.184+.022*np.exp(-((np.abs(z)-.152)/.084)**2)
            attr+=lashes*3.+lump(.149,.092,brow,.009)*.83
            # Nose tip, nostril and bridge.
            x-=.049*lump(0,.053,.065,.106)+.066*lump(0,.051,-.005,.042)
            x-=.026*lump(.048,.027,-.029,.022)
            x+=.012*lump(.035,.016,-.044,.007)
            attr+=.116*lump(0,.033,.024,.076)
            x-=.009*lump(.019,.017,-.083,.037)
            # Lips and corners at rest.
            line=-.148+.015*(z/.109)**2-.004*np.cos(76.*z)
            lips=lump(0,.092,line,.004)
            x-=.035*lump(0,.072,line+.016,.016)+.033*lump(0,.079,line-.017,.018)
            attr+=lips*1.3
            # Pinna relief, only on the outside of each temple.
            outer=np.hypot((x-.061-.27*(y-.037))/.064,(y-.037)/.113)
            z+=np.sign(z)*(.034*np.exp(-((outer-.81)/.22)**2)+.019*np.exp(-outer**2))
            attr+=.74*np.exp(-((outer-.82)/.055)**2)
        else:
            y+=.03*np.cos(2*angle)*np.exp(-((y+.652)/.13)**2)
            attr[:]=-1
        pts=np.stack((x,y,z),axis=-1)
        norm=np.cross(np.gradient(pts,axis=1),np.gradient(pts,axis=0))
        norm/=np.maximum(1e-7,np.linalg.norm(norm,axis=-1,keepdims=True))
        row=np.broadcast_to(np.arange(n)[:,None],x.shape)
        data=np.concatenate((pts,norm,attr[:,:,None],row[:,:,None]),axis=-1)
        return data.reshape((-1,8)).astype('f4')

    return np.concatenate((section(levels,430,1096,True), section(collar,179,860,False)))
