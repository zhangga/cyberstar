in vec2 uv;
out vec4 rgba;
uniform sampler2D source;
uniform sampler2D b1,b2,b3,b4,b5,b6,b7;
vec3 grade(vec3 x){
    // Filmic toe, soft shoulder, and white highlight compression.
    vec3 c=(x*(2.18*x+.14))/(x*(2.15*x+.54)+.15);
    return max(vec3(0.),c);
}
void main(){
    vec2 p=uv*2.-1.;
    float dotp=dot(p,p);
    vec2 ab=p*.000225*dotp;
    vec3 raw=vec3(texture(source,uv-ab).r,texture(source,uv).g,texture(source,uv+ab).b);
    vec3 bloom=texture(b1,uv).rgb*.16+texture(b2,uv).rgb*.17+texture(b3,uv).rgb*.19+
               texture(b4,uv).rgb*.26+texture(b5,uv).rgb*.30+texture(b6,uv).rgb*.34+texture(b7,uv).rgb*.38;
    vec3 c=raw+.32*bloom;
    c*=1.05-.30*dotp;
    c*=1.-.12*exp(-dotp*2.);
    // Reserve the dark side for the typography without hard vignettes.
    vec2 pos=p*extent;
    float veil=V?smoothstep(.1,1.,pos.y):ss(.05,-.94,pos.x);
    if(t<25.) {
        float depth=t<4.?.7:(t<20.?.87:.78);
        c*=1.-depth*veil*(1.-s(23.86,25.));
    }
    if(t>29.)c*=1.-.58*ss(-.39,-.88,pos.y)*s(29.,31.);
    c*=1.-.64*s(35.75,36.4);
    c+=bell(4.0,.086)*vec3(.59,.73,.8)+bell(20.,.099)*vec3(.32,.48,.62)+bell(35.53,.115)*vec3(.63,.68,.86);
    c+=.082*vec3(.24,.64,1.)*(bell(12.,.06)+bell(16.,.06));
    c=pow(grade(max(vec3(0.),c)),vec3(1./2.18));
    float noise=hsh(gl_FragCoord.xy+t*13.43);
    c+=(noise-.5)*(.011+.018*c.g);
    c*=.62+.38*s(-.01,.39);
    c*=1.-s(39.66,40.);
    rgba=vec4(c,1.);
}
