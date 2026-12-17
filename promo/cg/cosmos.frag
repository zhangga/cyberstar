in vec2 uv;
out vec4 pixel;

vec3 mist(vec2 p){
    vec3 r=vec3(rot(-.37)*p,3.+.015*t);
    r.x-=.023*t;
    float n=fBm(r*1.69);
    float a=fBm(r*3.+n*4.);
    float cloud=.03+pow(max(0.,a-.25),3.)*(1.+1.5*n);
    vec3 color=mix(vec3(.18,.054,.49),vec3(.017,.24,.65),ss(-1.,.2,p.x+2.*n-.9));
    return color*cloud*.16;
}
vec3 galaxy(vec2 p){
    // Front-to-back radiative transfer through a thin, turbulent disc.
    float sc=diskSize(), i=inclination();
    p=rot(-(V?.63:.255)*s(27.,33.9))*p/sc;
    float sini=sin(i),cosi=cos(i);
    if(length(p*vec2(1.,1./(sini+.14)))>3.35)return vec3(0.);
    vec3 col=vec3(0.);
    float transmission=1.;
    float phase=twist();
    float seed=hsh(floor(gl_FragCoord.xy));
    const int N=58;
    float dd=.51/float(N)/sini;
    for(int k=0;k<N;k++){
        float y=.255-(float(k)+seed)*.51/float(N);
        vec2 a=rot(-phase)*vec2(p.x,(cosi*y-p.y)/sini);
        float r=length(a);
        if(r>2.97)continue;
        float fall=ss(2.83,1.16,r);
        float turn=2.82*log(r+.24);
        vec2 b=rot(-turn)*a;
        float dist=abs(b.y+.085*sin(r*5.+b.x));
        float cloud=noise3(vec3(a*4.,y*8.));
        float height=y-.034*fall*sin(r*4.+b.x*2.);
        float thickness=.052+.058*exp(-3.8*r)+.028*cloud;
        float density=exp(-sq(height/thickness));
        if(density<.001)continue;
        vec3 q=vec3(a*9.,y*22.)+vec3(42.,77.,5.);
        float f=fBm(q+cloud*2.3);
        float band=dist+(f-.51)*.82;
        float arm=exp(-sq(band/(.095+r*.087)));
        float stream=exp(-sq((b.y+.16+.14*sin(6.*b.x)+.83*(f-.5))/.055));
        float cold=(.05+arm*1.42+.85*stream)*pow(max(f+.035,0.),6.25)*29.;
        float light=density*fall*exp(-r*.94);
        float core=exp(-r*6.85);
        float hot=ss(.76,.12,r+.74*(f-.5));
        vec3 color=mix(mix(blue,vec3(.33,.38,1.),.42+.45*sin(7.*r+cloud*7.)),vec3(1.1,.48,.20),hot);
        color=mix(color,vec3(.92,.25,.31),.52*ss(.54,.79,cloud)*ss(.3,.62,r));
        vec3 em=color*cold*.83+core*vec3(1.,.59,.26)*1.88;
        em+=.036*vec3(.72,.52,1.)+sq(arm)*vec3(.019,.155,.34)*cold;
        float soot=exp(-sq((band-.138)/.077))*ss(.34,.65,f);
        float tau=dd*light*(2.8+127.*soot);
        col+=transmission*dd*light*em*3.48;
        transmission*=exp(-tau);
    }
    return col;
}
float cut(vec2 a){
    a=abs(a);
    return a.x+a.y+1.97*sqrt(a.x*a.y+.000006);
}
float facet(vec2 q){
    float b=max(0.,1.-cut(q));
    return .20*b+.056*sqrt(b)+.115*max(0.,1.-length(q))+.018*sin(b*7.);
}
vec3 polar(vec3 bg,vec2 q){
    float size=nova();
    if(size<.001)return bg;
    vec2 a=q/size;
    float turn=t<4.?-.68+.24*t:mix(1.39,0.,s(20.,21.67))+.15*sin((t-21.56)*1.37);
    a=rot(t<4.?-.38+.105*t:.22*exp(-max(0.,t-20.))+.045*sin(1.68*t))*a;
    a.x/=max(.17,cos(turn));
    float d=cut(a);
    float fade=t<4.?s(.16,.55):s(20.,20.37);
    if(d<1.02){
        vec2 e=vec2(.00055,0.);
        vec3 n=normalize(vec3(facet(a-e.xy)-facet(a+e.xy),facet(a-e.yx)-facet(a+e.yx),2.*e.x));
        n.xz=rot(turn)*n.xz;
        vec3 r=reflect(vec3(0.,0.,-1.),n);
        float glint=pow(1.-max(n.z,0.),3.);
        float h=dot(r,normalize(vec3(.37,.82,.28)))+.08*sin(t*2.1)+.05*turn;
        float ridge=min(abs(a.x),abs(a.y));
        vec3 material=mix(ice,indigo,ss(-.9,.73,.84*r.x-r.y));
        vec3 clr=material*(.13+.24*r.y+.085*sin(h*9.+1.))+.012;
        clr+=vec3(.4,.7,1.)*.27*ss(.93,.96,d);
        clr+=vec3(1.,.82,.59)*(.05*ss(.38,.42,h)+.24*ss(-.55,-.61,h));
        clr+=vec3(.8,.95,1.)*(1.2*exp(-sq((h+.21)*14.))+.64*exp(-sq((h-.39)*46.)));
        clr+=material*(.06+glint)*.86;
        clr+=sun*(.84*exp(-sq((d-.983)*92.))+.2*exp(-sq((d-.85)*220.)));
        clr+=vec3(.65,.83,1.25)*(.52*exp(-ridge*35.)+.55*exp(-ridge*296.));
        clr+=sun*(.22+.86*bell(20.6,.46))*exp(-d*3.9);
        bg=mix(bg,clr,fade*ss(1.012,.99,d));
    }
    float halo=exp(-dot(a,a)*2.36);
    bg+=halo*ice*.084*fade;
    bg+=flare(q,size*(.29+.39*bell(20.53,.35)),mix(vec3(.79,.84,1.),sun,.56))*fade;
    return bg;
}
void main(){
    vec2 p=(uv*2.-1.)*extent;
    vec2 c=center(),q=p-c;
    float r=length(q);
    float end=s(35.2,36.42);
    vec3 bg=vec3(.00064,.00143,.00485)+mist(p);
    float open=s(19.72,20.35);
    if(t<4. || (t>=20. && t<31.)){
        float hero=t<4.?0.:1.;
        float a=sea(), h=p.y-a;
        float x=q.x;
        float f=ss(1.7,.07,abs(x));
        float clouds=fBm(vec3((p.x-t*.067)*1.6,p.y*3.4,.074*t));
        float fog=exp(-abs(h)*5.1)*(.4+1.85*clouds);
        vec3 haze=mix(vec3(.073,.075,.55),ice,.28+.56*f)*.053*fog;
        haze+=vec3(.1,.49,1.)*.045*exp(-abs(h)*2.6-abs(x)*1.19);
        haze+=(sun*exp(-abs(h-.062)*6.47)+coral*.19)*.097*exp(-abs(x)*3.4);
        haze+=ice*.028*exp(-r*2.);
        float shafts=noise3(vec3(x*7./(1.4-h*.48),h*.8,.33*t));
        haze+=blue*.016*shafts*exp(-abs(x)*1.73);
        bg+=haze*(1.-s(25.7,29.9));
        bg=polar(bg,q);
        if (t>20.45&&t<24.96){
            float a=.903-.51*s(20.19,21.85)+.05*sin(2.4*(t-20.25));
            vec2 orb=.546*vec2(cos(a),sin(a))*retreat();
            bg+=flare(q-orb,.145,ice)*s(20.45,21.3)*ss(24.95,23.5,t)*.43;
        }
        if(t<4.)bg+=flare(q,.057+.17*bell(.51,.2)+1.63*bell(3.99,.105),sun);
        else bg+=flare(q,.078+1.7*bell(20.16,.2),sun)*(1.-s(24.,26.));
    }
    if(t>=4. && t<20.){
        vec2 v=p-c;
        float h=v.y-.25*sin(2.8*v.x-.65*t);
        float band=exp(-3.6*abs(h)-.37*abs(v.x));
        bg+=mix(blue,ice,.6)*.009*band;
        bg+=indigo*.015*exp(-r*1.42);
        bg+=flare(q,.074+.33*bell(8.,.28)+.22*bell(12.,.21)+.38*bell(16.,.36),ice)*.63*(1.-portraitIntro());
        if(t>=6. && t<8.)bg=keyboard(q,bg);
        if(t>15.9) bg+=flare(q,.16+.027*sin(5.*t)+1.74*bell(20.,.139),sun)*s(16.,16.74)*(1.-hubIntro()*ss(35.98,35.62,story));
        if(story>29.36 && story<36.)bg=hub(q,bg);
    }
    if(t>=27.){
        float form=s(27.1,30.82);
        float alpha=form*(1.-end);
        if(alpha>0.) {
            bg+=alpha*(.15+.85*s(28.55,31.8))*galaxy(q);
            bg+=flare(q,min(.32,diskSize()*.48),sun)*alpha*(.23+.19*s(30.8,32.6)+.7*bell(35.46,.21));
            bg+=alpha*.071*coral*exp(-r*10.);
        }
        bg+=flare(q,2.44*bell(35.58,.186),vec3(.75,.82,1.))*bell(35.58,.28);
    }
    bg+=ice*.016*end*exp(-dot(p,p)*1.5);
    pixel=vec4(bg,1.);
}
