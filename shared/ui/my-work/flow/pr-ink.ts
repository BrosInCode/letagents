import type { PrMood } from "./model";

/**
 * The ink behind the PR card. The base branch is a faint line through the middle; each pull
 * request is a stream on its own lane, coloured by its state. A merged stream glides into the
 * base line, which turns purple as more join; when the last one joins the card blooms.
 * Running ink fills left to right as checks finish; failing ink breaks up; closed ink drains.
 *
 * WebGL 1, one full-screen triangle, at most five streams. The loop stops when the card is
 * removed. Without WebGL the card keeps its flat colours.
 */

type Rgb = [number, number, number];
interface Stream { y: number; w: number; col: Rgb; brk: number; prog: number; en: number }
export interface InkPr { key: string; mood: PrMood; progress: number }

const LANES = [0.28, 0.72, 0.15, 0.85];
export const INK_MAX_PRS = LANES.length;
const COLOR: Record<PrMood, string> = { run: "--work-ink-run", fail: "--work-ink-fail", pass: "--work-ink-pass", open: "--work-ink-pass", draft: "--work-ink-quiet", merged: "--work-ink-merged", closed: "--work-ink-quiet" };
const ENERGY: Record<PrMood, number> = { run: 0.5, fail: 0.55, pass: 0.42, open: 0.32, draft: 0.2, merged: 0.5, closed: 0.16 };
const SPEED: Record<PrMood, number> = { run: 1.05, fail: 0.45, pass: 0.25, open: 0.25, draft: 0.25, merged: 0.3, closed: 0.04 };
const URGENCY: PrMood[] = ["fail", "run", "pass", "open", "draft", "merged", "closed"];

const FRAGMENT = `precision mediump float;
uniform vec2 uRes; uniform vec3 uBg; uniform float uFlow, uPulse, uPulseY; uniform int uN;
uniform float uY[5], uBrk[5], uProg[5], uEn[5], uW[5]; uniform vec3 uCol[5];
float h(vec2 p){return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453);}
float n(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);return mix(mix(h(i),h(i+vec2(1,0)),f.x),mix(h(i+vec2(0,1)),h(i+1.),f.x),f.y);}
float fbm(vec2 p){float v=0.,a=.5;for(int i=0;i<4;i++){v+=a*n(p);p=p*2.02+11.3;a*=.5;}return v;}
void main(){
  vec2 uv=gl_FragCoord.xy/uRes;
  float asp=uRes.x/uRes.y;
  vec2 p=vec2(uv.x*asp,uv.y);
  float t=uFlow;
  vec2 w=vec2(fbm(p*1.5+vec2(-t*.7,0.)),fbm(p*1.5+vec2(5.2,-t*.45)))-.5;
  vec2 q=p+w*.36;
  vec3 col=vec3(0.); float sum=0.;
  for(int i=0;i<5;i++){
    if(i>=uN)break;
    float fi=float(i);
    float s=exp(-pow((q.y-uY[i])/uW[i],2.));
    float gaps=smoothstep(.42,.6,fbm(vec2(q.x*3.2-t*1.4+fi*7.1,q.y*2.3+fi)));
    s*=mix(1.,gaps,uBrk[i]);
    float lead=uProg[i]*1.12-.06+(fbm(q*4.+t+fi)-.5)*.07;
    s*=smoothstep(lead+.06,lead-.03,uv.x);
    s*=uEn[i];
    col+=uCol[i]*s; sum+=s;
  }
  vec3 ink=sum>0.?col/sum:uBg;
  float marble=fbm(q*5.+t*.4);
  float alpha=clamp(sum,0.,1.)*mix(.7,1.15,marble);
  float d=length((uv-vec2(.78,uPulseY))*vec2(asp,1.));
  float ring=uPulse*smoothstep(.07,0.,abs(d-(1.-uPulse)*1.25))*.55;
  float bloom=uPulse*exp(-d*2.2)*.45;
  vec3 c=mix(uBg,ink,clamp(alpha,0.,1.));
  c+=ink*(ring+bloom)*.8;
  float keep=smoothstep(.28,.95,uv.x)*.88+.06;
  gl_FragColor=vec4(mix(uBg,c,keep),1.);
}`;

export function inkMood(prs: readonly InkPr[]): PrMood {
  const mood = URGENCY.find((candidate) => prs.some((pr) => pr.mood === candidate)) ?? "open";
  return mood === "open" ? "pass" : mood;
}

export class PrInk {
  private gl: WebGLRenderingContext | null = null;
  private uniforms: Record<string, WebGLUniformLocation | null> = {};
  private raf = 0;
  private last = 0;
  private flow = 0;
  private pulse = 0;
  private pulseY = 0.5;
  private speed = 0.25;
  private bg: Rgb = [0, 0, 0];
  private prs: InkPr[] = [];
  private cur: Stream[] = [];
  private tgt: Stream[] = [];
  private timers: ReturnType<typeof setTimeout>[] = [];
  private readonly buffers = { y: new Float32Array(5), brk: new Float32Array(5), prog: new Float32Array(5), en: new Float32Array(5), w: new Float32Array(5), col: new Float32Array(15) };

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly color: (token: string) => Rgb,
    private readonly reduced: boolean,
    private readonly onThud: () => void,
  ) {
    const gl = canvas.getContext("webgl", { antialias: false, premultipliedAlpha: false });
    if (!gl) return;
    const shader = (type: number, source: string) => {
      const made = gl.createShader(type)!;
      gl.shaderSource(made, source);
      gl.compileShader(made);
      return gl.getShaderParameter(made, gl.COMPILE_STATUS) ? made : null;
    };
    const vertex = shader(gl.VERTEX_SHADER, "attribute vec2 p;void main(){gl_Position=vec4(p,0.,1.);}");
    const fragment = shader(gl.FRAGMENT_SHADER, FRAGMENT);
    if (!vertex || !fragment) return;
    const program = gl.createProgram()!;
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return;
    gl.useProgram(program);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const at = gl.getAttribLocation(program, "p");
    gl.enableVertexAttribArray(at);
    gl.vertexAttribPointer(at, 2, gl.FLOAT, false, 0, 0);
    for (const name of ["uRes", "uBg", "uFlow", "uPulse", "uPulseY", "uN", "uY", "uBrk", "uProg", "uEn", "uW", "uCol"])
      this.uniforms[name] = gl.getUniformLocation(program, name);
    this.gl = gl;
  }

  get ready(): boolean {
    return Boolean(this.gl);
  }

  /** First picture. Merged pull requests replay their merge once: each stream joins the base. */
  start(prs: readonly InkPr[]): void {
    this.prs = prs.slice(0, INK_MAX_PRS).map((pr) => ({ ...pr }));
    this.bg = this.color("--work-ink-bg");
    this.tgt = this.targets(this.prs);
    this.cur = this.tgt.map(copy);
    this.speed = SPEED[inkMood(this.prs)];
    const merged = this.prs.map((pr, index) => [pr, index + 1] as const).filter(([pr]) => pr.mood === "merged");
    if (merged.length && !this.reduced) {
      const blue = this.color("--work-ink-branch");
      const before = this.prs.map((pr) => (pr.mood === "merged" ? { ...pr, mood: "open" as PrMood } : pr));
      this.cur[0] = this.base(before);
      this.tgt[0] = copy(this.cur[0]);
      for (const [, slot] of merged) {
        this.cur[slot] = { ...this.cur[slot]!, y: LANES[slot - 1]!, w: 0.095, col: [...blue] as Rgb };
        this.tgt[slot] = copy(this.cur[slot]!);
      }
      merged.forEach(([, slot], order) => this.later(280 + order * 260, () => this.join(slot, order === merged.length - 1)));
    }
    this.resize();
    this.last = performance.now();
    this.raf = requestAnimationFrame(this.frame);
  }

  /** New states arrived: every stream that changed reacts where it is. */
  update(prs: readonly InkPr[]): void {
    const next = prs.slice(0, INK_MAX_PRS).map((pr) => ({ ...pr }));
    const was = new Map(this.prs.map((pr) => [pr.key, pr.mood]));
    const sameSet = next.length === this.prs.length && next.every((pr) => was.has(pr.key));
    this.prs = next;
    if (!sameSet) { this.tgt = this.targets(next); this.cur = this.tgt.map(copy); this.speed = SPEED[inkMood(next)]; return; }
    next.forEach((pr, index) => {
      const before = was.get(pr.key);
      if (pr.mood === "run" && before !== "run") this.cur[index + 1]!.prog = Math.min(this.cur[index + 1]!.prog, Math.max(0.04, pr.progress));
      this.tgt[index + 1] = this.stream(pr, index);
      if (before === pr.mood || this.reduced) return;
      if (pr.mood === "fail") { this.pulse = 0.9; this.pulseY = LANES[index]!; this.onThud(); }
      if (pr.mood === "pass") { this.pulse = 0.5; this.pulseY = LANES[index]!; }
      if (pr.mood === "merged") {
        const allIn = next.every((other) => other.mood === "merged" || other.mood === "closed");
        this.later(480, () => { this.pulse = allIn ? 1 : 0.55; this.pulseY = 0.5; });
      }
    });
    this.tgt[0] = this.base(next);
    this.speed = SPEED[inkMood(next)];
  }

  resize(): void {
    const box = this.canvas.getBoundingClientRect();
    const scale = Math.min(window.devicePixelRatio || 1, 2);
    this.canvas.width = Math.max(1, Math.round(box.width * scale));
    this.canvas.height = Math.max(1, Math.round(box.height * scale));
    this.gl?.viewport(0, 0, this.canvas.width, this.canvas.height);
  }

  /** The theme changed: read the colours again. */
  recolor(): void {
    this.bg = this.color("--work-ink-bg");
    this.tgt = this.targets(this.prs);
  }

  destroy(): void {
    cancelAnimationFrame(this.raf);
    for (const timer of this.timers) clearTimeout(timer);
    this.gl?.getExtension("WEBGL_lose_context")?.loseContext();
    this.gl = null;
  }

  private later(ms: number, run: () => void) {
    this.timers.push(setTimeout(run, ms));
  }

  private join(slot: number, last: boolean) {
    const pr = this.prs[slot - 1];
    if (!pr || !this.gl) return;
    this.tgt[slot] = this.stream(pr, slot - 1);
    this.tgt[0] = this.base(this.prs.map((other, index) => (other.mood === "merged" && index > slot - 1 ? { ...other, mood: "open" as PrMood } : other)));
    if (last) this.later(520, () => { this.pulse = 1; this.pulseY = 0.5; });
  }

  private stream(pr: InkPr, index: number): Stream {
    const merged = pr.mood === "merged";
    return {
      y: merged ? 0.5 : LANES[index]!,
      w: merged ? 0.12 : 0.095,
      col: this.color(COLOR[pr.mood]),
      brk: pr.mood === "fail" ? 0.85 : pr.mood === "closed" ? 0.3 : 0,
      prog: pr.mood === "run" ? Math.max(0.04, pr.progress) : 1,
      en: ENERGY[pr.mood],
    };
  }

  private base(prs: readonly InkPr[]): Stream {
    const share = prs.length ? prs.filter((pr) => pr.mood === "merged").length / prs.length : 0;
    const quiet = this.color("--work-ink-quiet"), merged = this.color("--work-ink-merged");
    return { y: 0.5, w: 0.07 + 0.07 * share, col: quiet.map((v, i) => v + (merged[i]! - v) * share) as Rgb, brk: 0, prog: 1, en: 0.12 + 0.38 * share };
  }

  private targets(prs: readonly InkPr[]): Stream[] {
    return [this.base(prs), ...prs.map((pr, index) => this.stream(pr, index))];
  }

  private frame = (now: number) => {
    const gl = this.gl;
    if (!gl) return;
    const dt = Math.min(0.05, (now - this.last) / 1000);
    this.last = now;
    const k = 1 - Math.exp(-dt * 4.5), glide = 1 - Math.exp(-dt * 2.6);
    this.cur.forEach((cur, index) => {
      const tgt = this.tgt[index]!;
      cur.y += (tgt.y - cur.y) * glide;
      cur.w += (tgt.w - cur.w) * glide;
      cur.brk += (tgt.brk - cur.brk) * k;
      cur.prog += (tgt.prog - cur.prog) * k;
      cur.en += (tgt.en - cur.en) * k;
      for (let c = 0; c < 3; c++) cur.col[c]! += (tgt.col[c]! - cur.col[c]!) * k;
    });
    this.pulse = Math.max(0, this.pulse - dt * 1.1);
    this.flow += dt * this.speed;
    const count = Math.min(5, this.cur.length), b = this.buffers, u = this.uniforms;
    for (let i = 0; i < count; i++) {
      const s = this.cur[i]!;
      b.y[i] = s.y; b.brk[i] = s.brk; b.prog[i] = s.prog; b.en[i] = s.en; b.w[i] = s.w; b.col.set(s.col, i * 3);
    }
    gl.uniform2f(u.uRes!, this.canvas.width, this.canvas.height);
    gl.uniform3fv(u.uBg!, this.bg);
    gl.uniform1f(u.uFlow!, this.reduced ? 3 : this.flow);
    gl.uniform1f(u.uPulse!, this.pulse);
    gl.uniform1f(u.uPulseY!, this.pulseY);
    gl.uniform1i(u.uN!, count);
    gl.uniform1fv(u.uY!, b.y); gl.uniform1fv(u.uBrk!, b.brk); gl.uniform1fv(u.uProg!, b.prog);
    gl.uniform1fv(u.uEn!, b.en); gl.uniform1fv(u.uW!, b.w); gl.uniform3fv(u.uCol!, b.col);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    this.raf = requestAnimationFrame(this.frame);
  };
}

function copy(stream: Stream): Stream {
  return { ...stream, col: [...stream.col] as Rgb };
}
