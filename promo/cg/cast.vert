in vec3 coord,normal;
in float kind;
uniform bool crowd;
out vec3 vertex, norm;
flat out float id, skin, opacity, variant;
void main(){
    id=kind;
    vertex=coord;
    vec3 p=coord-vec3(0.,1.812,0.);
    float k=float(gl_InstanceID);
    int n=gl_InstanceID/2;
    float side=(gl_InstanceID%2==0?-1.:1.);
    float d=float(n)+1.;
    variant=crowd?hsh(vec2(k+42.,17.)):0.;
    float yaw=(t<4.?mix(-.27,.041,s(-.74,3.)):sin(t*.9)*.076);
    if(crowd)yaw=variant*.94-.37;
    if(kind==3. || kind==5.){
        yaw+=.086*sin(t*1.38+.6);
    }
    if(crowd) {
        // Vary the silhouettes. Hair length, sleeve angle and stance
        // all use the same per-traveller seed.
        float fade=ss(1.8,1.68,coord.y);
        float lean=sin(variant*87.)*.043;
        if(kind==5. && variant>.47){
            p.x*=1.18+.42*fade;
            p.z+=.046*fade;
            p.y-=fade*(.031+.28*ss(.57,1.,variant));
        }
        if(kind==2. || (kind==3. && coord.y<1.)){
            float hinge=ss(1.4,.866,coord.y);
            p.x+=sign(p.x)*(.074*sin(117.*variant+sign(p.x))+.037)*hinge;
            p.z+=.092*hinge*sin(48.*variant);
        }
        if(kind==4.)p.x+=.066*sign(p.x)*sin(39.*variant)*ss(.82,.06,coord.y);
        if(kind==1.||kind==2.||coord.y<1.)p.x*=1.09-variant*.22;
        p.x+=lean*ss(.88,1.7,coord.y);
    }
    float breath=.0037*sin(t*2.2+variant*6.2);
    p.y+=breath*ss(1.,1.54,coord.y);
    p.xz=rot(yaw)*p.xz;
    vec3 nrm=normal;
    nrm.xz=rot(yaw)*nrm.xz;
    float angle=t<4.?.16-.1*s(0.,3.):.038;
    p.yz=rot(angle)*p.yz;
    nrm.yz=rot(angle)*nrm.yz;
    norm=nrm;
    float sc=worldScale();
    vec2 anchor=head();
    float z=0.;
    opacity=ss(28.46,27.,t);
    skin=.0;
    if(crowd){
        float seq=24.05+.16*d+.36*variant;
        float light=s(seq,seq+.37);
        float f=.82+.39*variant;
        float wide=.93+.04*float(n%4);
        vec2 feet=anchor-vec2(0.,sc*1.818);
        anchor=feet+vec2(side*(d*1.313+.57*variant),1.81*f+.28*variant)*sc;
        sc*=f;
        p.y+=max(.0,t-26.2)*.69*ss(.76,.12,coord.y);
        p.x*=wide;
        opacity*=light;
        skin=light;
        z=.26+.018*d;
    }
    gl_Position=vec4((anchor+p.xy*sc)/extent,z-p.z*.35,1.);
}
