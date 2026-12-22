// The voice sphere: one WebGL2 fragment shader, without geometry or libraries.
// The surface is a standing wave. Every loudness band excites its own vibration mode, low sounds in broad lobes and high ones
// in fine ripples, and light gathers along the lines of the figure, as sand does on a Chladni plate. The circle around it is
// separate: solid coral while the microphone is on, a moving teal arc while the page waits for the model.

export const BANDS = 6;

/** Everything the shader needs for one picture. Amounts run from 0 to 1. */
export type OrbFrame = {
  time: number;
  bands: Float32Array;
  /** How much the moment sounds like speech. */
  voice: number;
  /** How lit the surface is, from dormant to live. */
  awake: number;
  microphone: number;
  /** Waiting for the model: an arc runs around the circle. */
  busy: number;
  /** The figure appears in the wake of a scan while the model loads. */
  scan: number;
  /** Tearing while the model restarts. */
  glitch: number;
  fault: number;
};

const vertex = `#version 300 es
void main() { gl_Position = vec4(gl_VertexID == 1 ? 3 : -1, gl_VertexID == 2 ? 3 : -1, 0, 1); }`;

const fragment = `#version 300 es
precision highp float;
uniform vec2 size;
uniform float time, bands[${BANDS}], voice, awake, microphone, busy, scan, glitch, fault;
out vec4 color;

const vec3 TEAL = vec3(0.10, 0.64, 0.56), ICE = vec3(0.72, 1.0, 0.95), CORAL = vec3(1.0, 0.23, 0.23), STEEL = vec3(0.19, 0.27, 0.36), DEEP = vec3(0.02, 0.16, 0.30);
const float CIRCLE = 1.45;

// Falls from 1 to 0; smoothstep itself is undefined for descending edges.
float fall(float low, float high, float x) { return 1.0 - smoothstep(low, high, x); }

mat3 body;

// The surface in one direction: x is its height, y the figure drawn on it. All modes share the axes of the body, so the
// figure keeps their symmetry whatever the voice does. Neighboring modes push in opposite directions, so vowels differ.
vec2 surface(vec3 n) {
  vec3 p = body * n;
  vec2 sum = vec2(0);
  float pitch = 2.3, height = 0.18, rest = 1.0;
  for (int i = 0; i < ${BANDS}; i++) {
    vec3 c = cos(p * (pitch + 0.35 * sin(time * (0.23 + 0.11 * float(i)) + float(i) * 2.1)));
    float wave = dot(c, c.yzx) - 0.35;
    sum += wave * vec2(height * bands[i], 0.45 * rest + bands[i]);
    pitch *= 1.55; height *= -0.72; rest *= 0.6;
  }
  return sum;
}

void main() {
  float unit = min(size.x, size.y) / 3.6, pixel = 1.0 / unit;
  vec2 at = (gl_FragCoord.xy - 0.5 * size) / unit;
  float turn = time * 0.12, tilt = 0.5 + 0.12 * sin(time * 0.09);
  body = mat3(cos(turn), 0, -sin(turn), 0, 1, 0, sin(turn), 0, cos(turn)) * mat3(1, 0, 0, 0, cos(tilt), sin(tilt), 0, -sin(tilt), cos(tilt));

  // A restart tears the sphere into slices that jump about; after an error they stay where they were.
  vec2 seen = at;
  float slice = floor(at.y * 7.0 + 0.5), jump = fract(sin(slice * 91.7 + floor(time * 11.0) * glitch) * 4375.5) - 0.5;
  seen.x += (0.3 * glitch + 0.16 * fault) * jump * step(0.35, fract(slice * 0.37));

  vec3 eye = vec3(0, 0, 6), ray = normalize(vec3(seen, -6));
  float nearest = -dot(eye, ray), off = length(eye + ray * nearest);
  float along = nearest - 1.45, closest = 1e3;
  vec3 p = eye;
  if (off < 1.45) for (int i = 0; i < 36; i++) {
    p = eye + ray * along;
    float radius = length(p), gap = radius - 1.0 - surface(p / radius).x;
    closest = min(closest, gap);
    if (gap < 0.0005 || along > nearest + 0.7) break;
    along += gap * 0.6;
  }
  float solid = fall(0.0, pixel, closest);

  float loud = bands[0] * 0.2 + bands[1] * 0.3 + bands[2] * 0.3 + bands[3] * 0.2;
  vec3 line = mix(STEEL, TEAL, awake);
  vec3 light = vec3(0);
  if (solid > 0.0) {
    vec3 n = normalize(p), a = normalize(cross(n, vec3(0.3, 1, 0.2))), b = cross(n, a);
    const float E = 0.01;
    vec2 here = surface(n), da = (surface(normalize(n + a * E)) - here) / E, db = (surface(normalize(n + b * E)) - here) / E;
    vec3 normal = normalize(n - a * da.x - b * db.x);
    float facing = clamp(dot(normal, -ray), 0.0, 1.0), rim = pow(1.0 - facing, 3.0);

    // Contours of the figure, equally thin wherever they run; the one through zero is the brightest.
    float steep = length(vec2(da.y, db.y)) / max(dot(n, -ray), 0.3) * pixel;
    float contour = abs(fract(here.y * 3.0 + 0.5) - 0.5) / (steep * 3.0 + 1e-3), node = abs(here.y) / (steep + 1e-3);
    float fine = fall(0.3, 1.3, contour) * fall(0.15, 0.45, steep * 3.0);
    float bright = fall(0.5, 1.9, node), halo = exp(-node * 0.16);
    float wake = n.y - 1.1 + 2.4 * fract(time * 0.3), written = mix(1.0, step(0.0, wake) * exp(-wake * 2.2) * 1.8, scan);
    fine *= written; bright *= written;

    vec3 key = normalize(vec3(-0.5, 0.8, 0.6)), low = normalize(vec3(0.5, -0.8, 0.25));
    light += vec3(0.006, 0.009, 0.013) + STEEL * 0.28 * pow(max(dot(normal, key), 0.0), 1.5);
    light += vec3(0.55, 0.85, 0.9) * 0.2 * pow(max(dot(reflect(ray, normal), key), 0.0), 30.0);
    light += line * rim * (0.35 + 0.65 * awake);
    light += line * (fine * (0.22 + 0.3 * awake) + bright * (0.35 + awake * 0.7) + halo * voice * 0.4);
    light += ICE * voice * (bright * 0.9 + fine * 0.25 * loud);
    // Raised parts catch the voice's light, hollows stay deep blue.
    light += mix(DEEP, TEAL * 0.8, smoothstep(-0.1, 0.25, here.x)) * voice * loud * facing * 0.45;
    light += CORAL * microphone * (1.0 - 0.7 * voice) * (pow(max(dot(normal, low), 0.0), 3.0) * 0.2 + rim * max(dot(n, low), 0.0) * 0.9);
    light += TEAL * scan * exp(-abs(wake) * 40.0) * 1.2;
    light = mix(light, light * 0.5 + CORAL * (bright * 0.55 + fine * 0.12 + rim * 0.15), fault);
  }
  light *= solid;
  // The air around the sphere.
  float air = exp(-max(closest, 0.0) * 9.0) * fall(1.0, 1.45, off);
  light += (1.0 - solid) * line * air * (1.0 - fault) * (0.05 + awake * 0.15 + voice * loud * 0.55);

  float distance = abs(length(at) - CIRCLE), around = fract(atan(at.y, at.x) / 6.2831853 + 0.5 + time * 0.3);
  float circle = fall(pixel * 0.4, pixel * 1.5, distance) + 0.16 * exp(-distance * 18.0);
  light += circle * (CORAL * microphone * 1.3 + TEAL * busy * pow(around, 6.0) * fall(0.98, 1.0, around) * 2.2 + STEEL * 0.22 * (1.0 - microphone));

  light = 1.0 - exp(-light * 1.6);
  // A little noise hides the steps between dark shades.
  light += (fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) - 0.5) / 255.0;
  color = vec4(light, max(solid, max(light.r, max(light.g, light.b))));
}`;

/** Prepares a canvas; returns null where WebGL2 is not available. */
export function createOrb(canvas: HTMLCanvasElement): ((frame: OrbFrame) => void) | null {
  const gl = canvas.getContext("webgl2", { antialias: false, depth: false, powerPreference: "low-power" });
  if (!gl) return null;
  const program = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) console.warn(gl.getShaderInfoLog(shader));
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
  gl.useProgram(program);
  const uniform = (name: string) => gl.getUniformLocation(program, name);
  const size = uniform("size"), bands = uniform("bands");
  const amounts = (["time", "voice", "awake", "microphone", "busy", "scan", "glitch", "fault"] as const).map(name => [name, uniform(name)] as const);
  return frame => {
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.uniform2f(size, canvas.width, canvas.height);
    gl.uniform1fv(bands, frame.bands);
    for (const [name, location] of amounts) gl.uniform1f(location, frame[name]);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  };
}
