// 3D interpretation of the Feishu Typing reaction used in the message.
// Distances are in scene units. Contacts correspond to score.py, recall().
const float beats[6]=float[6](8.421,8.536,8.628,8.781,8.897,9.027);
const vec2 letters[6]=vec2[6](vec2(-3,1),vec2(3,1),vec2(-2,0),
                              vec2(2,0),vec2(-3,1),vec2(3,0));
float contact(float sec,float at){return exp(-sq((sec-at)/.041));}
float roundRect3(vec3 p,vec3 b,float r){
    vec3 q=abs(p)-b+r;
    return length(max(q,0.))+min(max(q.x,max(q.y,q.z)),0.)-r;
}
float tapAt(vec2 k, float sec){
    float m=0.;
    for(int j=0;j<6;j++)if(k==letters[j])m+=contact(sec,beats[j]);
    return m;
}
// Five by five engraved key legends, in the order seen by the camera.
float legend(vec2 p,vec3 key){
    const int rows[140]=int[140](
       14,17,17,21,15, 17,17,21,21,10, 31,16,30,16,31, 30,17,30,18,17,
       31,4,4,4,4, 17,10,4,4,4, 17,17,17,17,14,
       14,17,31,17,17, 15,16,14,1,30, 30,17,17,17,30, 31,16,30,16,16,
       15,16,23,17,14, 17,17,31,17,17, 7,2,2,18,12,
       31,2,4,8,31, 17,10,4,10,17, 15,16,16,16,15, 17,17,17,10,4,
       30,17,30,17,30, 17,25,21,19,17, 17,27,21,17,17,
       4,14,21,4,4, 0,0,31,0,0, 0,0,0,0,0, 0,0,0,0,0,
       0,0,0,0,0, 4,8,31,8,4, 4,2,31,2,4
    );
    vec2 grid=p*vec2(105.,-96.)+2.5;
    ivec2 cell=ivec2(floor(grid));
    if(min(cell.x,cell.y)<0||max(cell.x,cell.y)>4)return 0.;
    int k=int(key.x+3.)+7*int(2.-key.y);
    return float((rows[k*5+cell.y]>>(4-cell.x))&1);
}
vec3 keyIndex(vec3 v){
    vec2 idx=clamp(round(v.xy/.166+vec2(0.,.5)),vec2(-3,-1),vec2(3,2));
    float span=idx.y==-1.&&abs(idx.x)<2.?1.:0.;
    if(span>.5)idx.x=0.;
    return vec3(idx,span);
}
float capD(vec3 v,vec3 idx,float sec){
    vec3 k=vec3(idx.xy-vec2(0.,.5),0.)*.166;
    float push=tapAt(idx.xy,sec);
    float spread=(1.-ss(7.07,8.19,sec)+ss(10.84,11.68,sec))*.075;
    k.z=.09+spread*(.6+.7*hsh(idx.xy+9.))-.055*push;
    vec3 p=v-k;
    return roundRect3(p,vec3(.072+.166*idx.z,.072,.069),.023);
}
float keyboardD(vec3 v,float sec){
    float base=roundRect3(v+vec3(0.,0.,.046),vec3(.642,.396,.094),.061);
    float line=roundRect3(v+vec3(0.,0.,.071),vec3(.6425,.397,.014),.013);
    return min(min(base,line),capD(v,keyIndex(v),sec));
}
vec3 keys(vec3 ro,vec3 dir,float sec,vec3 bg,inout float nearest){
    const float sc=.835;
    ro=(ro-vec3(0.,-.432,.46))/sc;
    ro.yz=rot(1.25)*ro.yz;
    dir.yz=rot(1.25)*dir.yz;
    float path=2.65/sc;
    float nearD=1.;
    vec3 v;
    for(int j=0;j<72;j++){
        v=ro+dir*path;
        float d=keyboardD(v,sec);
        nearD=min(nearD,d);
        if(d<.00038)break;
        path+=max(.00035,.88*d);
        if(path*sc>nearest || path*sc>4.65)return bg+ice*.028*exp(-nearD*39.);
    }
    if(nearD>.001||path*sc>nearest)return bg;
    nearest=path*sc;
    vec2 h=vec2(.00032,0.);
    vec3 n=normalize(vec3(keyboardD(v+h.xyy,sec)-keyboardD(v-h.xyy,sec),
                          keyboardD(v+h.yxy,sec)-keyboardD(v-h.yxy,sec),
                          keyboardD(v+h.yyx,sec)-keyboardD(v-h.yyx,sec)));
    vec3 refl=reflect(dir,n);
    float fr=pow(1.-sat(-dot(n,dir)),2.45);
    float spec=pow(max(0.,dot(refl,normalize(vec3(-.34,.65,.69)))),23.);
    float edge=exp(-sq((dot(refl,vec3(.11,.7,.68))-.33)*14.));
    vec3 finish=mix(ice,indigo,ss(-.62,.56,v.x));
    vec3 light=vec3(.74,.97,1.)*spec+finish*.62*edge;
    light+=finish*fr*.68;
    vec3 idx=keyIndex(v);
    float cap=capD(v,idx,sec);
    vec3 clr;
    if(cap<.00045){
        vec3 local=v-vec3(idx.xy-vec2(0.,.5),0.)*.166;
        float glow=tapAt(idx.xy,sec);
        vec3 body=mix(ice,blue,.46+.34*sin(v.x*2.-v.y*2.1));
        float bar=idx.z;
        if(bar>.5)body=mix(ice,sun,.46);
        float plane=ss(.23,.994,n.z);
        clr=body*(.014+.12*plane+.035*max(0.,n.y));
        clr+=vec3(.132,.162,.201)*plane;
        clr=mix(clr,gold*1.04,glow);
        vec2 key=abs(local.xy);
        float ink=bar>.5?ss(.005,.003,key.y)*ss(.107,.1,key.x):legend(local.xy,idx);
        clr+=light*.23;
        clr=mix(clr,vec3(.005,.012,.032),ink*.97*plane);
        clr+=ice*.032*(1.-plane);
    }else{
        float rim=exp(-sq((v.z+.071)*86.));
        float metal=ss(.52,.68,abs(v.x))+ss(.311,.419,abs(v.y));
        clr=vec3(.005,.014,.055)+finish*(.076+.13*metal)+light*.69;
        clr+=finish*rim*1.76;
        clr+=ice*.34*exp(-sq((v.z-.036)*145.))*(.47+.53*cos(v.x*22.+sec*4.));
    }
    return clr*.84;
}

float ball(vec3 ro,vec3 dir,vec3 ctr,float rad){
    vec3 d=ro-ctr;
    float b=dot(d,dir);
    float disc=b*b-dot(d,d)+rad*rad;
    return disc>0.?-b-sqrt(disc):100.;
}
vec3 enamel(vec3 n,vec3 dir,float sec,float contactShade) {
    float l=max(.0,dot(n,normalize(vec3(-.58,.84,.59))));
    float facing=sat(dot(n,-dir));
    vec3 c=mix(vec3(.29,.073,.004),vec3(.945,.502,.027),.42+.54*l+.13*n.y);
    c+=vec3(.36,.39,.13)*max(0.,n.y)*.46;
    c*=.42+.58*pow(facing,.44);
    c*=contactShade*.82;
    float panel=dot(n,normalize(vec3(-.47,.68,.62)));
    c+=vec3(.92,1.,.92)*(.32*pow(max(0.,panel),25.)+.74*ss(.985,.999,panel));
    c+=vec3(.73,.84,1.)*pow(max(0.,dot(n,normalize(vec3(.76,.48,.49)))),60.)*.22;
    float rim=pow(1.-facing,2.6);
    c+=mix(ice,indigo,ss(-.6,.76,n.x))*rim*1.12;
    c+=ice*max(0.,-n.y-.32)*(.15+.066*sin(sec*10.));
    return c;
}
vec3 emoji(vec3 ro,vec3 dir,float sec,vec3 bg,inout float nearest){
    float complete=ss(9.86,10.32,sec);
    float tilt=sin(sec*3.)*.032;
    float typing=0.;
    for(int i=0;i<6;i++)typing+=contact(sec,beats[i]);
    vec3 face=vec3(-.013,.079+.017*sin(sec*4.)-.016*typing+.023*complete,0.);
    float hit=ball(ro,dir,face,.534);
    if(hit<nearest){
        nearest=hit;
        vec3 n=(ro+dir*hit-face)/.534;
        vec2 f=rot(tilt)*n.xy;
        vec3 clr=enamel(n,dir,sec,ss(-1.,-.29,n.y)*.63+.37);
        float mouth=length(vec2(max(0.,abs(f.x)-.074),f.y+.224-.146*complete*sq(f.x*6.)));
        clr=mix(clr,vec3(.096,.014,.004),ss(.043,.032,mouth));
        // Two large eyes looking at the keys. The lids blink just before recall.
        float blink=1.-.97*exp(-sq((sec-9.77)/.062));
        vec2 eye=(f-vec2(.351*sign(f.x),.097))/.265;
        eye.y/=blink;
        float r=length(eye);
        vec3 iris=vec3(.017,.003,.001);
        vec2 pupil=eye+vec2(.047*sign(f.x)-.067*sin(14.*sec),.31-.23*complete);
        float z=length(pupil);
        vec3 whites=vec3(.95,1.,1.06)*(.69-.42*pow(sat(r),4.));
        iris+=vec3(.11,.028,.011)*ss(.02,-.52,pupil.y);
        iris=mix(iris,vec3(.93,1.18,1.36),ss(.108,.075,length(pupil-vec2(-.195,.216))));
        iris+=ice*.36*ss(.075,.048,length(pupil-vec2(.24,-.197)));
        vec3 eyeColor=mix(whites,iris,ss(.60,.565,z));
        eyeColor=mix(eyeColor,vec3(.17,.043,.007),ss(.878,.92,r));
        clr=mix(clr,eyeColor,ss(1.02,.98,r));
        clr*=1.-.41*exp(-sq((abs(f.x)-.77)/.25)-sq((f.y+.45)/.28));
        bg=clr;
    }
    return bg;
}
vec3 typingHands(vec3 ro,vec3 dir,float sec,vec3 bg,inout float nearest){
    for(int hand=0;hand<2;hand++){
        float side=hand==0?-1.:1.;
        float push=0.,swing=0.,reach=0.;
        for(int j=hand;j<6;j+=2){
            float touch=exp(-sq((sec-beats[j])/.059));
            push+=touch;
            swing+=(3.-abs(letters[j].x))*.116*exp(-sq((sec-beats[j])/.097));
            reach+=letters[j].y*.108*touch;
        }
        float idle=.06+.05*sin(sec*5.5+side*1.56);
        float lift=idle*ss(8.27,8.,sec)+idle*ss(9.04,9.37,sec);
        float y=mix(-.117-.058*side+lift,-.238+.25*reach,push);
        vec3 pos=vec3(side*(.418-swing),y,.535-reach);
        float hit=ball(ro,dir,pos,.135);
        if(hit<nearest){
            nearest=hit;
            vec3 n=(ro+dir*hit-pos)/.135;
            bg=enamel(n,dir,sec,.95-.28*push*ss(.1,-.83,n.y));
        }
    }
    return bg;
}
vec3 keyboard(vec2 q,vec3 bg){
    float sec=6.+(t-6.)*3.;
    float show=ss(7.15,8.07,sec)*ss(11.78,10.58,sec);
    if(show<.001)return bg;
    float success=exp(-sq((sec-10.16)/.23));
    float yaw=.115*sin((sec-9.5)*1.91)-.31*(1.-show);
    vec2 screen=q/(.53+.43*show+.044*success);
    screen=rot(.054*sin((sec-9.3)*1.12))*screen;
    vec3 ro=vec3(0.,0.,4.2),dir=normalize(vec3(screen,-4.2));
    ro.xz=rot(yaw)*ro.xz;
    dir.xz=rot(yaw)*dir.xz;
    float rad=length(screen);
    float ping=sec-8.42;
    vec3 ambient=ice*.086*exp(-rad*2.6);
    ambient+=ice*.19*exp(-sq((rad-.41-ping*.66)/.018))*ss(0.,.34,ping)*ss(1.02,.4,ping);
    ambient+=gold*.12*success*exp(-sq((rad-.64)/.127));
    bg+=ambient*show;
    if(rad>1.14)return bg;
    float nearest=100.;
    vec3 color=emoji(ro,dir,sec,bg,nearest);
    if(screen.y<-.058)color=keys(ro,dir,sec,color,nearest);
    color=typingHands(ro,dir,sec,color,nearest);
    for(int j=0;j<2;j++){
        float k=float(j);
        vec2 p=screen-vec2(.54+.095*k,.282+.035*sin(sec*26.+k*2.));
        float d=length(vec2(p.x-.052*p.y,max(0.,abs(p.y)-.101-k*.028)));
        color+=mix(ice,sun,.44)*ss(.021,.009,d)*(.54+.23*cos(sec*26.+k))*ss(8.21,8.54,sec)*ss(9.53,9.09,sec);
    }
    return mix(bg,color,show);
}
