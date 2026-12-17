// Optical coordinates. One unit = half the shorter side of the frame.
uniform vec2 res;
uniform float t;
uniform float story;
uniform sampler3D field;
const float PI=3.14159265359, TAU=6.28318530718;
const vec3 ice=vec3(.095,.64,1.24), blue=vec3(.042,.215,1.3), indigo=vec3(.33,.14,1.1);
const vec3 gold=vec3(1.,.51,.165), sun=vec3(1.,.74,.4), coral=vec3(1.,.245,.15);
#define V (res.x<res.y)
#define U min(res.x,res.y)
#define extent (res/U)
float sat(float f){return clamp(f,0.,1.);}
float sq(float f){return f*f;}
float ss(float a,float b,float f){return smoothstep(0.,1.,(f-a)/(b-a));}
float s(float a,float b){return ss(a,b,t);}
float bell(float a,float b){return exp(-sq((t-a)/b));}
float portraitIntro(){return ss(11.58,12.55,story)*ss(18.42,17.45,story);}
float hubIntro(){return ss(29.36,30.44,story);}
mat2 rot(float a){float c=cos(a),d=sin(a);return mat2(c,d,-d,c);}
float hsh(vec2 p) {
    vec3 p3=fract(vec3(p.xyx)*vec3(.1031,.1030,.0973));
    p3+=dot(p3,p3.yzx+33.33);
    return fract((p3.x+p3.y)*p3.z);
}
float noise3(vec3 q){return textureLod(field,q/128.,0.).x;}
float fBm(vec3 q){
    float f=0.,a=.5;
    for(int j=0;j<7;j++){
        f+=a*noise3(q);
        q=vec3(q.y+q.z*.34,q.z-q.y*.34,q.x)*2.008+vec3(12.,-7.,83.);
        a*=.526;
    }
    return f;
}
vec2 center(){
    if(t<4.){
        float a=s(3.25,4.);
        return mix(V?vec2(0.,.22):vec2(.725,.226),vec2(0),a)+vec2(0.,.17*s(-.8,3.7));
    }
    if(t<12.)return V?vec2(0.,-.48):vec2(.79,.015);
    vec2 c=V?vec2(0.,.08):vec2(.718,.20);
    if(t<20.)return mix(V?vec2(0.,-.45):vec2(.81,.035),c,ss(35.48,36.,story));
    if(t<26.)return mix(c,vec2(0.,.19),s(23.7,26.));
    return vec2(0.,.19-.115*s(26.,29.)+.04*s(30.,34.));
}
float retreat(){return exp(-3.6*s(24.3,30.9));}
float worldScale(){
    return t<4.?mix(2.6,1.07,1.-exp(-t*.73))*(1.+2.2*s(3.4,4.)):mix(.36,.53,s(19.9,23.45))*retreat();
}
vec2 head(){
    vec2 p=center();
    if(t<4.)return vec2(p.x-.095+.095*s(0.,3.6),V?-.125:-.12)+vec2(0.,-.16*s(0.,3.6)-2.*s(3.37,4.));
    return p-vec2(0.,(.62+.15*s(19.9,22.5))*retreat());
}
float sea(){
    if(t<4.)return (V?-.68:-.39)-.5*s(3.3,4.);
    return mix(V?-.97:-.56,.045,s(24.,30.7));
}
float nova(){
    return t<4.?(.09+.055*bell(.52,.16)+.095*s(1.2,3.6)+1.6*s(3.7,4.)):
        (.014+.32*s(19.97,20.83)+.06*s(20.,24.8))*retreat()*(1.-s(24.6,26.));
}
float diskSize(){
    return (V?.81:1.)*(.536+1.69*s(32.15,26.65)+.23*s(35.85,31.4))*(1.-.67*s(34.9,36.3));
}
float inclination(){return mix(.092,.593,s(27.,35.6));}
float twist(){return -.1+(t-30.)*.118+.33*s(27.,32.);}
vec3 tilt(vec3 a){
    a.yz=rot(inclination())*a.yz;
    a.xy=rot((V?.63:.255)*s(27.,33.9))*a.xy;
    return a;
}
// Directed point-spread function, a four-bladed lens with a thin horizontal streak.
vec3 flare(vec2 p,float size,vec3 c){
    p/=max(.0001,size);
    float r=length(p);
    vec2 f=abs(p);
    float spikes=exp(-21.*sqrt(f.x*f.y)-r*1.5);
    float horiz=exp(-pow(f.y*173.,.62)-f.x*.76);
    float b=exp(-r*5.)*.76+exp(-r*1.8)*.22+.010/(.001+r*r);
    return c*(spikes*2.7+horiz*.56+b);
}
