flat in vec3 tint;
flat in float fuzzy;
out vec4 rgba;
void main(){
    vec2 st=gl_PointCoord*2.-1.;
    float rr=dot(st,st);
    if(rr>1.)discard;
    float a=exp(-rr*6.9);
    float b=(.093+.119*rr)*ss(1.,.65,rr);
    float bright=exp(-19.8*sqrt(abs(st.x*st.y))-1.4*length(st));
    float intensity=fuzzy<0.?(.05*a+exp(-rr*173.)+bright*.57):mix(a,b,fuzzy);
    rgba=vec4(tint*intensity,1.);
}
