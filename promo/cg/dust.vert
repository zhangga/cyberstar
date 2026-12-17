uniform int group;
flat out vec3 tint;
flat out float fuzzy;
int i;
vec4 a,b;
vec2 c;
float rnd(uint v){
    v^=v>>16; v*=0x7feb352du; v^=v>>15; v*=0x846ca68bu; v^=v>>16;
    return float(v)*(1./4294967296.);
}
vec4 random4(uint n){return vec4(rnd(n+104729u),rnd(n+295693u),rnd(n+525901u),rnd(n+727793u));}
vec2 polarDir(float theta){return vec2(cos(theta),sin(theta));}
float gaussian(float r,float p){return sqrt(-2.*log(max(.000001,r)))*cos(TAU*p);}
vec3 hue(float u){return u<.54?mix(blue,ice,u/.54):u<.715?indigo:u<.8?coral:sun;}
void point(vec2 p,float d,vec3 rgb,float blur){
    float size=max(1.35,d*U/1080.);
    gl_Position=vec4(p/extent,0.,1.);
    gl_PointSize=size;
    tint=rgb*clamp(sq(d*U/1080./size),.13,1.);
    fuzzy=blur;
}

void sky(){
    float z=.15+a.z*1.74;
    float phase=.14*t*b.y;
    vec2 p=(fract(a.xy+vec2(.0027*t/z,-.0015*t/z))-.5)*extent*2.05;
    float flicker=.6+.4*sq(sin(b.z*121.+t*(b.x+1.)));
    float bright=pow(b.x,5.);
    float d=1.45+.47/z+bright*1.24;
    float value=(.018+bright*.52)*flicker;
    if(a.w<.029){
        d=6.+pow(b.x,4.)*24.;
        value=.155+.51*bright;
    }
    vec3 col=mix(hue(b.w),vec3(.63,.8,1.),.54);
    point(p,d,col*value*(.64+.62*s(23.,28.)),a.w<.029?-1.:0.);
}

// A point-sampled, perspective-projected sheet of moving optical fibre.
void ocean(){
    int row=i/1792;
    vec4 seed=random4(uint(row));
    float depth=(float(row)+.2*seed.x)/252.;
    float zoom=1.+.4*exp(-t)+.35*bell(20.1,.37);
    float m=s(24.,30.);
    float rate=t<4.?-.15:-.065;
    float z=.93+(1.-depth)*4.7;
    float f=2.24/z;
    float u=float(i%1792)/1792.;
    float x=(u-.5)*10.3;
    float j=sin(x*.8+depth*5.+rate*t);
    float y=.45*sin(x*1.77+depth*9.+j*2.-t*.59)+.61*sin(depth*18.+.86*x+.37*t)+.28*sin(x*3.6+7.*depth+.66*t);
    float height=(.165*y-.39)*f;
    float horiz=(t<4.?.18*sin(t*.49):.03*sin(.76*t));
    vec2 p=vec2((x+horiz)*f+c.x,sea()+.17+height);
    float from=abs(p.x-c.x);
    p.y+=.13*ss(.03,1.74,from)*y;
    p.y+=.09*sin(4.*x+t*.47)*sq(depth);
    p.y+=V?-.12:0.;
    p.y+=.08*m;
    float lock=fract(.09*t+seed.w*3.);
    float crest=pow(max(0.,sin(u*34.+depth*7.+t*1.89)),18.);
    float shade=.099+.76*sq(seed.z)*sq(seed.z)+crest*.45;
    float light=pow(a.x,9.);
    float size=(1.43+1.04*f+light*1.95);
    float focus=ss(.69,1.,depth);
    p+=vec2(a.z,a.w)*.0017;
    float blur=focus*(1.+5.*b.w);
    float intensity=.018+.055*light+shade*.13;
    float shine=ss(.73,.99,seed.x)*pow(abs(sin(u*24.+2.3*t+seed.x*2.)),6.);
    vec3 col=mix(blue,ice,.48+.41*sin(x*1.32+depth*8.-.48*t));
    col=mix(col,indigo,.5*ss(.5,1.,seed.w));
    col=mix(col,sun,.72*exp(-from*3.9)*ss(.2,.7,seed.w));
    col=mix(col,gold,ss(.945,.99,seed.y));
    intensity*=.49+1.32*ss(.05,.7,depth);
    intensity+=.31*shine;
    point(p,size+blur,col*intensity*1.9*ss(30.4,26.4,t)*sq(size/(size+blur)),focus*.94);
}

void embers(){
    float z=pow(b.x,3.);
    float climb=fract(a.y+t*(.032+.11*b.y));
    vec2 p=vec2((a.x-.5)*4.5+sin(t*.35+18.*a.y)*(.09+.24*z),climb*3.6-1.29);
    p.x+=c.x*.48;
    float strength=(.025+.82*pow(a.z,9.))*sq(sin(PI*climb));
    vec3 color=hue(a.w);
    float size=1.34+1.25*b.z+sq(z)*18.;
    float value=(1.-.89*z)*strength;
    float fade=t<4.?1.:ss(29.,25.,t);
    point(p,size,color*value*fade,z);
}

// Bundles of signals first carry an unstructured wave and then fold
// coherently into a toroidal voiceprint.
void signal(){
    int row=i/2048;
    vec4 seed=random4(uint(row));
    float u=float(i%2048)/2048.;
    float phase=2.*PI*seed.x;
    float x=(u-.5)*7.45;
    float tt=t-4.;
    float v=float(row)/240.;
    float part=floor(v*5.);
    float r=ss(6.,7.97,t);
    float w=sin(x*2.1-tt*1.5+v*4.);
    float spread=.053+.08*sin(x+v*13.+tt);
    vec3 p=vec3(x,.31*sin(1.9*x+v*5.5+.62*tt)+.49*sin(.66*x-.91*tt+part*.37),.25*w);
    p.y+=.1*sin(4.4*x+1.4*tt+part*.28)*(.35+v);
    p.y+=.06*sin(phase+x*1.88);
    p.z+=.32*sin(x*1.77+phase*.083+part*.85-.61*tt)+.068*cos(x*2.94+phase);
    p.y+=spread*(seed.z-.5);
    vec2 flow=rot(.135)*p.xy;
    p.xy=flow;
    // Each hairline is a different resonant frequency.
    float time=tt-4.;
    float ang=u*TAU;
    float theta=ang*3.+v*3.7+time*1.94;
    float radius=.539+.14*sin(theta)+.106*cos(ang*2.-time+v*.8);
    radius+=.03*sin(6.*ang+phase*.3+time*2.7);
    vec3 ring=vec3(radius*polarDir(ang),.145*cos(theta)+.186*sin(ang*2.-time*1.27+v*4.8));
    ring.z+=.035*sin(45.*v+ang*5.+t*2.);
    ring.xz=rot(.81*sin(time*.92+.22))*ring.xz;
    ring.yz=rot(-.47+.53*sin(.75*time))*ring.yz;
    ring.xy=rot(.36*time)*ring.xy;
    vec3 pos=mix(p,ring,r);
    float scattered=ss(.74,1.,v);
    pos+=(a.xyz-.5)*(.0016+scattered*.3);
    float wind=fract(u+seed.w-.13*tt);
    float head=pow(1.-wind,45.);
    float burst=.36+pow(max(0.,cos(ang*3.1+tt+seed.y*.82)),6.);
    float opacity=(.0017+.017*sq(seed.z)+.047*head+.002*pow(a.x,4.)) * (.4+burst);
    opacity*=1.+.66*scattered;
    float blur=ss(.22,.6,abs(pos.z-.07));
    float size=2.85+blur*7.+head*2.4;
    float drift=t<8.?-.04+.04*r:0.;
    vec3 col=mix(ice,blue,.5+.5*cos(ang*3.+tt+v*2.));
    col=mix(col,indigo,ss(.3,.76,v)*.92);
    if(seed.z>.924 || row%31==0)col=mix(gold,sun,.54);
    if(row%25==0)opacity*=3.7;
    if(row%15==3)opacity*=.2+.8*step(.5,fract(u*83.+time*.48));
    if(row>204)opacity*=.06+pow(a.x,6.)*4.;
    float flick=1.+.57*sin(u*18.+v*8.4-t*3.);
    vec2 spot=pos.xy*(2.7/(2.7-pos.z));
    spot*=1.+.84*s(11.49,12.)+.52*bell(4.,.31);
    float sec=6.+(t-6.)*3.;
    float push=ss(6.91,8.16,sec)*ss(11.84,10.43,sec);
    spot+=normalize(spot+vec2(.0001))*push*(.218+.108*cos(2.*ang+sec));
    opacity*=1.-push*ss(.99,.65,length(spot))*.987;
    float reveal=portraitIntro();
    spot=rot(reveal*.39)*spot*(1.+.36*reveal)+(a.xy-.5)*sq(reveal)*.46;
    opacity*=1.-reveal;
    point(c+spot+vec2(0.,drift),size,col*opacity*(24.-12.*r)*flick*sq(2.85/size),blur);
}

// The same meridians that form a stack of logic gates become memory orbits.
void archive(){
    int row=i/1536;
    float u=float(i%1536)/1536.;
    vec4 seed=random4(uint(row));
    float v=float(row)/232.;
    float clock=t-12.;
    float resolve=s(15.57,16.67);
    float face=floor(4.*u);
    float d=fract(4.*u);
    vec2 ring=rot(face*PI*.5)*vec2(.5-d,.5)*.90;
    vec3 cube=vec3(ring.x,(v-.5)*.91,ring.y);
    float open=1.+.23*sin(2.*clock+v*3.)+.72*bell(12.,.3);
    cube.y*=open;
    float alpha=.22+.09*pow(seed.x,7.);
    bool tier=row%29==0||row>=230;
    bool route=row%29==1||row%29==2;
    bool circuit=row%29==3;
    if(route){
        float z=fract(16.*u);
        cube.xz*=1.-.99*z;
        if(row%29==2)cube.xz=rot(PI*.5)*cube.xz;
    }
    if(circuit){
        float z=fract(32.*u);
        cube.xz*=1.+z*3.45;
        cube.y-=z*.63;
        if(mod(floor(u*32.),2.)>.5)cube.z+=max(.0,z-.25)*.42;
    }
    if(row%29==6)cube.y=(d-.5)*.88;
    cube.xz=rot(.28+clock*.34)*cube.xz;
    cube.yz=rot(-.59-.17*sin(clock*1.1))*cube.yz;
    cube.xy=rot(.17*sin(clock*1.27))*cube.xy;
    float latitude=(v-.5)*PI;
    float theta=u*TAU;
    vec3 globe=vec3(cos(latitude)*cos(theta),sin(latitude),sin(theta)*cos(latitude));
    float n=noise3(globe*5.2+5.);
    globe*=.5+.024*sin(theta*6.+v*4.6+t*1.44)+.041*n;
    if(tier || circuit) {
        globe=vec3(polarDir(theta+clock*.5)*(.615+.06*seed.y+.1*seed.x),0.);
        globe.yz=rot(.83+seed.y*1.82)*globe.yz;
        globe.xy=rot(seed.z*PI+clock*.21)*globe.xy;
    }else{
        globe.xz=rot(clock*.83)*globe.xz;
        globe.xy=rot(.44*sin(clock*.9))*globe.xy;
        globe.yz=rot(.64)*globe.yz;
    }
    float speed=ss(.0,.55,.5+.5*cos(theta*2.-3.*clock+v*4.54));
    float pulse=pow(.5+.5*sin(4.*theta-6.*clock+16.*seed.w),18.);
    float leds=ss(.9,.94,fract(u*39.+clock*.39+seed.y));
    vec3 pos=mix(cube,globe,resolve);
    float spread=ss(.82,1.,seed.w);
    pos+=(a.xyz-.5)*(.18*spread+.38*bell(16.,.25));
    if(!tier && !circuit && !route){
        alpha=mix((.017+.115*step(.6,b.x)+.026*leds)*(.11+pow(a.z,6.)*2.5),(.11+.49*pulse)*ss(.31,.72,n)*(.04+pow(a.z,10.)*3.1),resolve);
    }
    if(route)alpha=mix(.071+.41*leds,.027,resolve);
    if(circuit)alpha=mix(.27+.87*pulse,.27,resolve);
    if(tier)alpha=.61+.91*pulse;
    alpha*=1.+.5*speed;
    alpha*=mix(.29,1.,ss(-.43,.08,pos.z));
    if(row%29==6)alpha=max(.04,alpha);
    float blur=ss(.48,.9,abs(pos.z));
    float size=1.87+1.17*leds+blur*4.3;
    vec3 col=mix(blue,ice,.5+.48*sin(v*10.+clock));
    if(seed.x<.16)col=indigo;
    if(row%58==0 || route || row%29==7)col=sun;
    float sc=2.86/(2.86-pos.z);
    float handoff=hubIntro();
    pos.xy=rot(handoff*.57)*pos.xy*(1.+.35*handoff)+(a.xy-.5)*handoff*.83;
    alpha*=sq(1.-handoff);
    point(c+pos.xy*sc*(1.+2.85*s(19.32,20.)),size,col*alpha*4.72*sq(2.4/size),blur);
}

void spiral(){
    float rr=pow(a.x,.79)*2.77+.009;
    float branch=a.y<.48?0.:PI;
    float twistAngle=twist()+2.82*log(rr+.24)+branch;
    float k=gaussian(b.x,b.y);
    float m=gaussian(b.z,b.w);
    float disperse=pow(a.z,3.);
    float spread=.018+.083*rr+.32*disperse;
    if(a.z>.86)twistAngle+=a.w*PI;
    float y=(.035+.061*disperse)*m;
    float amount=ss(26.7,32.23,t);
    float align=ss(27.,30.7+rr,t);
    float wobble=.105*sin(4.6*rr+branch)+.034*cos(11.*rr+branch);
    vec2 idx=vec2(rr,wobble);
    vec2 xz=rot(twistAngle)*vec2(rr,.096*sin(5.*rr+branch)+k*spread);
    float gas=noise3(vec3(xz*5.3,3.)+vec3(62.,24.,18.));
    float eq=sin(12.*rr+branch);
    xz+=rot(twistAngle)*vec2(0.,(gas-.47)*.19+.013*eq);
    y+=.028*sin(4.*rr+rr*cos(twistAngle));
    vec3 world=vec3(xz.x,y,xz.y);
    world.y+=(1.-align)*m*.41;
    world.xz=rot((1.-align)*k*.52)*world.xz;
    float size=diskSize();
    vec3 pos=tilt(world)*size;
    float power=pow(a.w,10.);
    float bright=ss(2.72,1.48,rr)*(.22+.78*exp(-rr*.63));
    float cluster=.12+2.18*ss(.32,.8,gas);
    float ignite=ss(-.29,.13,(t-26.98)*.54-rr+.22*m);
    float alpha=bright*cluster*(.0011+power*.135)*ignite;
    alpha*=.67+sq(.62+.4*sin(t*2.7+b.y*259.));
    float scale=.54+.74*min(2.,size);
    float diam=(1.39+1.6*power)*scale;
    float blur=ss(1.,3.,abs(pos.z));
    vec3 color=mix(mix(blue,ice,.62*b.w),vec3(.61,.57,1.),min(1.,abs(k)*.57));
    if(b.w<.18)color=mix(coral,sun,b.w*5.4);
    color=mix(color,sun,ss(.79,.14,rr)*.94);
    color=mix(color,vec3(.91,.82,1.),.37*power);
    if(a.w>.99945){
        diam=(7.+11.*pow(b.x,5.))*scale;
        alpha*=3.91;
        blur=-1.;
    }
    if(a.w>.99994){
        diam=(30.+68.*pow(b.w,4.))*scale;
        alpha*=2.08;
    }
    alpha*=ss(36.1,35.47,t);
    point(c+pos.xy,diam+max(blur,0.)*6.,color*alpha,blur);
}

void orbit(){
    int row=i/1536;
    float u=float(i%1536)/1536.;
    vec4 seed=random4(uint(row));
    float tt=t-20.25;
    float attach=s(20.19,21.85);
    float radius=(.546+.012*gaussian(seed.x,seed.y))*retreat();
    float stroke=s(20.45,22.1)*ss(24.96,23.5,t);
    float progress=(1.0-u)*stroke;
    float theta=mix(.903,TAU-.478,progress);
    vec3 p=vec3(polarDir(theta)*radius,0.);
    p.z+=(seed.w-.5)*.046;
    float splash=ss(.64,.96,float(row)/68.);
    p+=((a.xyz-.5)*(.0006+splash*.132))*(.22+.78*pow(u,.7));
    p.yz=rot(.14*sin(2.*tt)+.94*(1.-attach))*p.yz;
    p.xz=rot(.1*cos(2.8*tt)+.54*(1.-attach))*p.xz;
    p.xy=rot(.079*sin(2.6*tt))*p.xy;
    float dash=ss(.75,.86,fract(u*32.+seed.x+.22*tt));
    float energy=(.1+1.56*pow(a.w,10.)+1.45*dash)*(.1+sq(seed.z));
    vec3 col=mix(indigo,ice,u);
    if(row%9==0)col=sun;
    if(row==2||row==36)energy*=5.5;
    float d=2.2+1.7*pow(a.w,12.);
    float fade=ss(.0,.28,stroke);
    if(row<5) {
        vec3 node=vec3(a.xyz-.5);
        node=normalize(node)*.05*pow(b.x,.34);
        float angle=.903-.51*attach+.05*sin(2.4*tt);
        p=vec3(polarDir(angle)*radius,0.)+node;
        col=mix(blue,ice,.52+.48*normalize(node).y)+vec3(.42,.36,.15)*pow(max(0.,dot(normalize(node),vec3(-.48,.73,.49))),5.);
        d=2.6;
        energy=.073;
    }
    point(c+p.xy,d,col*energy*fade*.45,0.);
}
void ignition(){
    if(i<38){
        float j=float(i);
        float v=hsh(vec2(j+42.,17.));
        float d=floor(j*.5)+1.;
        float side=i%2==0?-1.:1.;
        float seq=24.05+.16*d+.36*v;
        vec2 feet=head()-vec2(0.,worldScale()*1.818);
        vec2 at=feet+vec2(side*(d*1.313+.57*v),1.81*(.82+.39*v)+.28*v)*worldScale();
        at.y+=worldScale()*1.28+.39*max(0.,t-seq-.4);
        float scale=worldScale()*1.84;
        float lit=s(seq-.04,seq+.5);
        point(at,277.*scale*lit,mix(ice,sun,v)*lit*(1.64+4.*bell(seq+.31,.22))*ss(28.3,27.2,t),-1.);
        return;
    }
    float birth=25.35+3.74*pow(a.x,.72);
    if(t<birth-.32)return;
    float z=(.85+4.4*a.x)/retreat();
    vec2 loc=vec2(gaussian(a.z,b.y)*2.3,gaussian(b.w,b.z)*1.28);
    float scale=retreat()/exp(-3.6*ss(24.3,30.9,birth));
    vec2 p=loc*scale;
    float age=t-birth;
    float rise=ss(-.3,.18,age);
    p.y+=.12*age;
    p=rot(.185*age)*p;
    float blink=exp(-sq(age/.3));
    float d=(18.+35.*b.x+32.*blink)*scale;
    vec3 color=mix(hue(a.y),vec3(1.,.94,1.),.2);
    point(c+p,d*rise,color*rise*(.52+2.1*blink)*ss(30.,27.99,t),-1.);
}

void main(){
    i=gl_VertexID;
    a=random4(uint(i)*317u);
    b=random4(uint(i)*317u+179u);
    c=center();
    gl_Position=vec4(3.,0.,0.,1.); gl_PointSize=1.;
    tint=vec3(0.); fuzzy=0.;
    if(group==0)sky();
    else if(group==1)ocean();
    else if(group==2)embers();
    else if(group==3)signal();
    else if(group==4)archive();
    else if(group==5)spiral();
    else if(group==6)ignition();
    else if(group==7)orbit();
}
