// ARCANE dissolve smoke — a procedural raymarched volume.
// No TOP inputs: this build does not bind GLSL TOP inputs for pixel shaders,
// so the cloud is generated from noise and uniforms only.
//
// Performance matters: the first version (64 steps, 5-octave fbm, two domain
// warps) tripped the macOS GPU watchdog and killed TouchDesigner. This one is
// 24 steps, 3-octave fbm, one warp, and is rendered at 320x180 then upscaled.
//
// vec0 = (centreX, centreY, scale, time)
// vec1 = (turbulence, opacity, seed, bloom)
// color0/1/2 = palette
out vec4 fragColor;

uniform vec4 vec0;
uniform vec4 vec1;
uniform vec4 color0;
uniform vec4 color1;
uniform vec4 color2;

float hash13(vec3 p) {
    p = fract(p * 0.1031);
    p += dot(p, p.yzx + 33.33);
    return fract((p.x + p.y) * p.z);
}

float vnoise(vec3 p) {
    vec3 i = floor(p);
    vec3 f = fract(p);
    f = f * f * (3.0 - 2.0 * f);
    float n000 = hash13(i + vec3(0, 0, 0));
    float n100 = hash13(i + vec3(1, 0, 0));
    float n010 = hash13(i + vec3(0, 1, 0));
    float n110 = hash13(i + vec3(1, 1, 0));
    float n001 = hash13(i + vec3(0, 0, 1));
    float n101 = hash13(i + vec3(1, 0, 1));
    float n011 = hash13(i + vec3(0, 1, 1));
    float n111 = hash13(i + vec3(1, 1, 1));
    return mix(mix(mix(n000, n100, f.x), mix(n010, n110, f.x), f.y),
               mix(mix(n001, n101, f.x), mix(n011, n111, f.x), f.y), f.z);
}

float fbm3(vec3 p) {
    float s = 0.0;
    float a = 0.5;
    for (int i = 0; i < 3; i++) {
        s += a * vnoise(p);
        p = p * 2.03 + vec3(7.3, 3.1, 5.7);
        a *= 0.5;
    }
    return s;
}

void main() {
    // Camera framing: fov 55 at 2.5 units -> visible width 2.6, height 1.4625.
    vec2 world = vec2((vUV.st.x - 0.5) * 2.6, (0.5 - vUV.st.y) * 1.4625);
    vec2 lp = (world - vec0.xy) / max(vec0.z, 1e-4);

    float seed = vec1.z;
    float turb = vec1.x;
    float grow = vec1.w;
    float t = -0.95;
    float stepLen = 1.9 / 28.0;
    vec4 acc = vec4(0.0);

    for (int i = 0; i < 28; i++) {
        vec3 p = vec3(lp, t);
        // The warp drifts with time so the cloud boils instead of being a
        // frozen sculpture.
        float drift = vec0.w * 0.35;
        vec3 q = p + turb * (vec3(fbm3(p * 1.6 + seed + drift),
                                  fbm3(p * 1.6 + 9.1 + seed + drift),
                                  fbm3(p * 1.6 + 17.7 + seed + drift)) - 0.5) * 1.8;
        q += turb * 0.30 * (vec3(fbm3(p * 4.3 + 3.0 + seed),
                                 fbm3(p * 4.3 + 13.0 + seed),
                                 fbm3(p * 4.3 + 23.0 + seed)) - 0.5) * 1.8;

        // Flatten vertically and stretch horizontally: the reference cloud
        // spreads wide across the cube rather than standing up as a ball.
        float r = length(q * vec3(1.0, 1.22, 0.92));
        float envelope = 1.0 - smoothstep(0.05, 0.88, r);
        // Hard outer mask in UNWARPED space. The domain warp can throw a
        // self-similar blob far from the core; this keeps the volume one
        // connected mass without trimming the overflow around the cube.
        envelope *= 1.0 - smoothstep(0.72, 1.05, length(vec3(lp, t * 0.55)));
        float n = fbm3(q * 3.0 + vec3(0.0, vec0.w * 0.22, 0.0));
        // Sharper threshold + a fine filament term: the reference is torn
        // sheets of smoke, not a smooth ball of fog.
        float fine = fbm3(q * 6.5 + 3.7 + seed);
        float d = smoothstep(0.40, 0.66, n) * envelope;
        d *= 0.50 + 0.60 * smoothstep(0.25, 0.70, fine);

        if (d > 0.002) {
            float band = fbm3(q * 2.7 + seed * 2.3);
            vec3 col = mix(color0.rgb, color1.rgb, smoothstep(0.25, 0.70, band));
            col = mix(col, color2.rgb, smoothstep(0.50, 0.90, fbm3(q * 4.0 + 6.0 + seed)));
            // Internal luminance variation keeps the volume from reading as
            // one flat white mass: denser folds are brighter, the outer
            // sheets fall toward the darker palette colour.
            col *= 0.80 + 0.45 * fbm3(q * 4.5 + 2.0 + seed);
            col *= 0.70 + 0.40 * (1.0 - smoothstep(0.10, 0.70, r));
            float a = 1.0 - exp(-d * stepLen * (40.0 + 18.0 * grow));
            acc.rgb += (1.0 - acc.a) * col * a;
            acc.a += (1.0 - acc.a) * a;
        }
        t += stepLen;
        if (acc.a > 0.94) break;
    }

    // GLSL TOP output is composited as PREMULTIPLIED: `over` adds the RGB even
    // where alpha is 0, which is why a fully faded cloud still hazed the
    // webcam. Scale both channels by the opacity.
    float fade = clamp(vec1.y, 0.0, 1.0);
    fragColor = vec4(acc.rgb * fade, acc.a * fade);
}