// ARCANE volumetric object — raymarched density atlas.
// vec0 = (centerX, centerY, scale, time)
// vec1 = (bboxMinX, bboxMinY, bboxMinZ, bboxSize)
// vec2 = (turbulence, density, spread, seed)
// color0/1/2 = palette
out vec4 fragColor;

uniform sampler2D uInput;
uniform vec4 vec0;
uniform vec4 vec1;
uniform vec4 vec2;
uniform vec4 color0;
uniform vec4 color1;
uniform vec4 color2;

const int GRID = 96;
const int COLS = 10;
const int TILE = 96;
const float ATLAS = 960.0;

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

float fbm(vec3 p) {
    float s = 0.0;
    float a = 0.5;
    for (int i = 0; i < 4; i++) {
        s += a * vnoise(p);
        p *= 2.03;
        a *= 0.5;
    }
    return s;
}

float sliceAt(float z, vec2 xy) {
    float x = clamp((xy.x - vec1.x) / max(vec1.w, 1e-5), 0.0, 1.0) * (TILE - 1.0);
    float y = clamp((xy.y - vec1.y) / max(vec1.w, 1e-5), 0.0, 1.0) * (TILE - 1.0);
    int cx = int(mod(z, float(COLS)));
    int cy = int(floor(z / float(COLS)));
    vec2 uv = (vec2(float(cx), float(cy)) * float(TILE) + vec2(x, y) + 0.5) / ATLAS;
    return texture(uInput, uv).r;
}

float densityAt(vec3 p) {
    float f = clamp((p.z - vec1.z) / max(vec1.w, 1e-5), 0.0, 1.0) * float(GRID - 1);
    float z0 = floor(f);
    float fz = fract(f);
    float d0 = sliceAt(z0, p.xy);
    float d1 = sliceAt(min(z0 + 1.0, float(GRID - 1)), p.xy);
    return mix(d0, d1, fz);
}

void main() {
    // Orthographic camera: world width 2.0, height 1.125.
    vec2 world = vec2((vUV.st.x - 0.5) * 2.0, (0.5 - vUV.st.y) * 1.125);
    vec3 ro = vec3(world, vec1.z - 0.35);
    vec3 rd = vec3(0.0, 0.0, 1.0);

    float scale = max(vec0.z, 1e-4);
    float t = 0.0;
    float span = vec1.w + 0.7;
    float stepLen = span / 56.0;
    vec4 acc = vec4(0.0);
    float seed = vec2.w;

    for (int i = 0; i < 56; i++) {
        vec3 p = ro + rd * t;
        vec3 q = p;
        float w = vec2.x;
        q.x += w * (fbm(p * 2.7 + seed) - 0.5) * 1.4;
        q.y += w * (fbm(p * 2.7 + 11.0 + seed) - 0.5) * 1.4;
        q.z += w * (fbm(p * 2.7 + 23.0 + seed) - 0.5) * 1.4;

        float d = densityAt(q);
        d = smoothstep(0.32, 0.72, d) * vec2.y;
        if (d > 0.001) {
            float tone = fbm(q * 3.5 + seed * 1.7);
            vec3 col = mix(color0.rgb, color1.rgb, smoothstep(0.25, 0.75, tone));
            col = mix(col, color2.rgb, smoothstep(0.55, 0.95, fbm(q * 5.0 + 4.0)));
            float a = 1.0 - exp(-d * stepLen * 26.0);
            acc.rgb += (1.0 - acc.a) * col * a;
            acc.a += (1.0 - acc.a) * a;
        }
        t += stepLen;
        if (acc.a > 0.985) break;
    }

    fragColor = vec4(acc.rgb, acc.a);
}