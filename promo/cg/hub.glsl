// Three keyed optical modules around a common emitter. Each one has a
// distinct engraved face and its own activation beat in the soundtrack.
float segment(vec2 p, vec2 a, vec2 b){
    vec2 ab=b-a;
    return length(p-a-ab*sat(dot(p-a,ab)/dot(ab,ab)));
}
float radiusBox(vec2 p,vec2 size,float r){
    vec2 d=abs(p)-size+r;
    return length(max(d,0.))+min(0.,max(d.x,d.y))-r;
}
float symbol(vec2 p,int index){
    if(index==0){
        // Conversation bubble with two lines.
        float d=radiusBox(p-vec2(0.,.06),vec2(.546,.375),.144);
        if(p.y<-.26)
            d=min(d,max(-.372-p.x,-.54+.686*(p.x+.372)-p.y));
        d=abs(d);
        d=min(d,segment(p,vec2(-.268,.14),vec2(.258,.14)));
        return min(d,segment(p,vec2(-.268,-.051),vec2(.073,-.051)));
    }
    if(index==1){
        // Notification bell with clapper.
        p.y-=.04;
        float r=abs(p.x);
        float arc=abs(length(vec2(r,max(0.,p.y-.095)))-.333);
        float d=p.y>-.124?arc:segment(vec2(r,p.y),vec2(.333,-.124),vec2(.462,-.318));
        d=min(d,segment(p,vec2(-.462,-.318),vec2(.462,-.318)));
        d=min(d,segment(p,vec2(0.,.428),vec2(0.,.51)));
        return min(d,segment(p,vec2(-.069,-.499),vec2(.069,-.499))-.012);
    }
    // An itemised work ticket, checked off.
    float d=abs(radiusBox(p,vec2(.421,.521),.082));
    d=min(d,segment(p,vec2(-.228,.282),vec2(.223,.282)));
    d=min(d,segment(p,vec2(-.228,.077),vec2(.017,.077)));
    d=min(d,segment(p,vec2(-.167,-.162),vec2(-.047,-.282)));
    return min(d,segment(p,vec2(-.047,-.282),vec2(.217,-.081)));
}
float shellDistance(vec3 p){
    // Bevelled glass, machined aluminium gasket and rear shell.
    float d=radiusBox(p.xy,vec2(.997),.254);
    vec2 edge=vec2(d,abs(p.z)-.276)+.102;
    float body=length(max(edge,0.))+min(0.,max(edge.x,edge.y))-.102;
    return min(body,max(d-.026,abs(p.z+.045)-.061));
}
vec3 module(vec3 ro,vec3 rd,vec3 bg,vec3 pos,float size,float turn,float pitch,float angle,
            int index,vec3 dye,float on,float hit,float age){
    ro-=pos;
    float start=-dot(ro,rd);
    if(length(ro+rd*start)>size*1.52)return bg;
    ro/=size;
    ro.xy=rot(angle)*ro.xy;
    rd.xy=rot(angle)*rd.xy;
    ro.xz=rot(turn)*ro.xz;
    rd.xz=rot(turn)*rd.xz;
    ro.yz=rot(pitch)*ro.yz;
    rd.yz=rot(pitch)*rd.yz;
    float path=start/size-1.54;
    vec3 v;
    float d=1.;
    for(int j=0;j<40;j++){
        v=ro+rd*path;
        d=shellDistance(v);
        if(d<.0019)break;
        path+=max(.001,d*.95);
        if(path>start/size+1.54)return bg;
    }
    if(d>.003)return bg;
    vec2 h=vec2(.0011,0.);
    vec3 n=normalize(vec3(shellDistance(v+h.xyy)-shellDistance(v-h.xyy),
                          shellDistance(v+h.yxy)-shellDistance(v-h.yxy),
                          shellDistance(v+h.yyx)-shellDistance(v-h.yyx)));
    vec3 refl=reflect(rd,n);
    float fr=pow(1.-sat(-dot(n,rd)),2.);
    float upper=dot(refl,normalize(vec3(-.61,.82,.14)));
    float side=dot(refl,normalize(vec3(.44,-.66,.14)));
    float facet=dot(refl,normalize(vec3(.86,.22,.7)));
    float glint=exp(-sq((upper-.64)*12.))+.13*ss(.23,.96,facet)+.45*exp(-sq((side-.778)*24.));
    float plate=ss(.84,.993,n.z);
    float edge=radiusBox(v.xy,vec2(.846),.175);
    float spectrum=.057+.023*sin(v.y*5.+v.x*3.+age*2.35);
    vec3 color=mix(blue,ice,.52+.36*n.y);
    vec3 shell=spectrum*color+vec3(.83,.93,1.)*glint*.93+fr*dye*.46;
    float rim=ss(.062,.05,abs(v.z+.045));
    float groove=exp(-sq((v.z-.125)*44.));
    shell=mix(shell,dye*(.078+1.8*on+.83*hit),rim);
    shell=mix(shell,vec3(.001,.002,.031),groove*.89);
    float shine=-.633+.9*sin(.9*age+float(index)*1.56);
    float window=exp(-sq((v.x-.4*v.y-shine)*4.7));
    float dust=hsh(floor(v.xy*48.));
    vec3 face=dye*(.012+.034*on+.12*hit)*(.92+.54*v.y-.53*v.x);
    face+=.009*vec3(.17,.57,1.3)+.021*vec3(.59,.57,1.1)*window;
    face+=dye*(.024+.09*on)*exp(-sq(edge*5.));
    face+=dye*(.07+.73*on)*exp(-sq(edge*62.));
    face+=dye*(.003+.043*on)*ss(.92,1.,dust)*ss(-.14,.021,edge);
    float icon=symbol(v.xy,index);
    vec3 mark=mix(ice,vec3(.81,.94,1.24),.45);
    mark=mix(mark,dye,.76-.46*hit);
    face+=mark*(.125+1.37*on+1.21*hit)*ss(.062,.027,icon);
    face+=dye*(.15*on+.52*hit)*exp(-sq(icon*7.));
    face+=glint*mix(dye,vec3(1.),.52)*(.084+.091*on);
    return mix(shell,face,plate);
}
float cut(vec2 q);
vec3 hub(vec2 q,vec3 bg){
    float age=story-30.;
    float reveal=hubIntro();
    float fold=ss(4.78,5.74,age);
    float open=ss(-.33,.73,age);
    float fill=ss(.87,3.08,age);
    float flash=exp(-sq((age-5.64)/.18));
    float drift=sin(.84*age-.72);
    float theta=atan(q.y,q.x);
    float r=length(q);
    float sc=1.+.057*sin(1.48*age)+.032*fill;
    vec3 layer=bg;
    vec3 ro=vec3(0.,0.,4.1), rd=normalize(vec3(q,-4.1));
    // Fine, coaxial light guide and curved perimeter track.
    vec2 g=q/sc;
    float radius=length(g);
    float run=fract(theta/TAU+.074*age);
    float tick=ss(.25,.15,abs(fract(run*156.)-.5));
    float shine=pow(.5+.5*sin(theta*3.+2.37*age),4.);
    float arc=ss(.48,.52,cos(theta*3.+.31*age));
    vec3 ring=mix(ice,indigo,.5+.46*sin(theta+.55*age));
    float track=exp(-sq((radius-.711)*354.))*(.026+.23*shine);
    track+=exp(-sq((radius-.679)*348.))*(.094+.45*shine)*arc;
    track+=tick*ss(.011,.002,abs(radius-.745))*.15;
    track+=exp(-sq((radius-.477)*242.))*(.016+.04*shine);
    track+=exp(-sq((radius-.684)*18.))*.009;
    layer+=ring*track*(1.-fold)*open;
    vec3 pos[3];
    vec3 dye[3]=vec3[3](vec3(.069,.58,1.38),vec3(.061,1.05,.683),vec3(.77,.37,1.36));
    for(int j=0;j<3;j++){
        float k=float(j);
        float a=PI*.5+k*TAU/3.-.12*drift+.23*(1.-open)+fold*1.82;
        float dt=age-1.-k;
        float on=ss(-.12,.063,dt);
        float hit=exp(-sq(dt/.124));
        float rr=(.552+.088*(1.-open)+.016*sin(age*1.77+k*2.41)-.023*hit)*sc;
        vec2 dir=vec2(cos(a),sin(a));
        pos[j]=vec3(dir*rr*(1.-fold),.165*sin(a-.87*age)*open);
        vec2 p=pos[j].xy*4.1/(4.1-pos[j].z);
        vec2 f=rot(-a)*q;
        float pulse=pow(.5+.5*cos(f.x*19.+dt*7.),9.);
        float advance=exp(-sq((f.x-.58+dt*1.31)/.062));
        float lines=exp(-sq(f.y*214.))*(.083+on*(.24+.39*pulse+1.41*advance));
        lines+=exp(-sq((abs(f.y)-.031)*309.))*(.044+.22*on);
        float wire=ss(.073,.146,f.x)*ss(length(p),length(p)-.027,f.x);
        vec3 accent=dye[j];
        layer+=accent*(lines+.061*on*exp(-sq(f.y*22.)))*wire;
        layer+=accent*(.061+.18*on+.64*hit)*exp(-sq(length(q-p)*4.88));
        layer+=accent*exp(-sq((length(q-p)-.24-.48*dt)*191.))*.53*on*ss(.59,.05,dt);
        layer+=flare(q-p,.48*hit,accent)*hit*.91;
    }
    // Optical core. The three channels feed directly into its four-point star.
    vec3 core=mix(ice,sun,fill);
    float pulse=pow(.5+.5*cos((age-.36)*TAU),12.)*ss(.35,1.11,age)*ss(4.,3.2,age);
    float dim=.18*sc*(1.+.045*sin(age*3.49)+.18*pulse);
    layer+=core*.42*exp(-sq((r-dim)*317.));
    layer+=ring*exp(-sq((r-dim*1.14)*270.))*(.19+.73*shine);
    layer+=core*.23*exp(-sq((r-dim*.87)*63.));
    float mark=cut(q/(.132*sc));
    layer+=mix(ice,sun,.54)*ss(1.07,.91,mark)*(.63+.74*fill);
    layer+=flare(q,.079+.027*pulse+.147*fold,core)*(.67+.37*fill);
    for(int j=0;j<3;j++){
        float k=float(j);
        float dt=age-1.-k;
        float on=ss(-.12,.061,dt);
        float hit=exp(-sq(dt/.135));
        float size=(.164+.035*on+.024*hit)*sc*(.61+.39*open)*(1.-.89*fold);
        float yaw=.19+.23*sin(1.16*age+1.49*k)+.9*(1.-open)+.21*hit+1.27*fold;
        float pitch=.24*cos(.87*age+k)+.14+.42*(1.-open);
        float angle=.075*sin(.95*age+k*2.3)-fold*1.7;
        layer=module(ro,rd,layer,pos[j],size,yaw,pitch,angle,j,dye[j],on,hit,age);
    }
    layer+=flare(q,flash*.78,sun)*flash;
    return mix(bg,layer,reveal*ss(6.,5.75,age));
}
