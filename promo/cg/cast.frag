in vec3 vertex,norm;
flat in float id,skin,opacity,variant;
uniform bool crowd;
out vec4 color;
void main(){
    if(opacity<.004)discard;
    vec3 p=vertex,n=normalize(norm);
    float w=p.y;
    float f=noise3(p*45.+2.);
    float a=fBm(p*9.+vec3(0.,.04*t,0.));
    vec3 base=mix(vec3(.0011,.0024,.0091),vec3(.003,.014,.041),a*a);
    float edge=max(.0,1.-abs(n.z));
    float rim=pow(edge,3.2);
    float light=max(.0,dot(n,normalize(vec3(.48,1.,-.38))));
    vec3 side=mix(vec3(.13,.48,1.),sun,ss(-.68,.64,n.x));
    if(id==5.){
        base*=.42;
        n.z+=.21*f;
        rim*=.16+.92*noise3(p*vec3(271.,32.,263.));
    }
    if(id==3.)base*=vec3(3.1,1.1,.97);
    vec3 c=base+side*(rim*.55+.15*pow(light,5.))*(.2+.8*f);
    float glow=ss(.0,.86,abs(n.x));
    if(id==1. || id==2. || id==6.){
        vec2 stitch=vec2(p.x+p.z*.484,p.y+.04*p.z+.07*p.x*p.x);
        float fabric=smoothstep(.59,.98,noise3(p*371.));
        float stripe=abs(w-1.37+.45*p.x*p.x);
        float piping=exp(-stripe*551.);
        if(id==2.)piping=exp(-abs(w-1.347+.17*abs(p.x))*745.);
        if(id==6.)piping=exp(-abs(w-1.543)*630.);
        c+=.016*fabric*ice*(.3+.7*glow);
        c+=side*piping*.17;
        if(id==1.){
            // A single embroidered compass on the back of the jacket.
            vec2 q=(p.xy-vec2(0.,1.30))/.049;
            float star=abs(q.x)+abs(q.y)+1.9*sqrt(abs(q.x*q.y));
            c+=mix(ice,sun,.5+.5*q.x)*ss(1.025,.94,star)*(.23+.68*bell(20.54,.44));
        }
    }
    vec2 grid=p.xy+vec2(.038*sin(p.y*8.7)+p.z*.5,.024*sin(14.*p.x)+p.z*.17);
    vec2 st=grid*111.;
    float m=length(fract(st)-.5);
    float hash=hsh(floor(st));
    float d=ss(.205,.0,m);
    float on=ss(.64,.97,hash)*(.22+pow(abs(sin(a*7.-w*8.+t*.77+hash)),5.));
    c+=mix(ice,sun,hash)*on*d*(.4+.77*glow);
    float wave=exp(-sq((w-1.2+(.78*t-16.2))/.21));
    c+=.26*ice*wave*(.12+edge+.35*f);
    if(crowd){
        c+=mix(ice,gold,variant)*(.06*edge+.045*pow(max(.0,n.y),2.));
    }
    float opacityFoot=mix(1.,ss(.0,.44,w+f*.17-.16),s(24.6,26.5));
    float vanish=ss(-.29,.22,w+.38*a-(t-26.4)*1.4);
    c+=side*.26*sat(1.-vanish)*edge;
    color=vec4(c,opacity*opacityFoot*vanish);
}
