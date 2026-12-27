import type { PrMood } from "./model";

/**
 * The ink behind the PR card: one ribbon of ink, split along its length into one band per
 * pull request state. A band's width is that state's share of the pull requests, so four
 * merged and one closed is a ribbon that is 80% purple and 20% red. Each band moves in its
 * own way: running ink fills left to right as checks finish, failing ink breaks up, merged
 * and passed ink flows calmly, closed ink is still. When a pull request changes state its
 * share moves from one band to another, and the change pulses from where it happened.
 *
 * WebGL 1, one full-screen triangle, only the ink is drawn (the card's own surface, and its
 * texture, show through). Without WebGL the card keeps its flat colours.
 *
 * Frames are drawn only while something moves: never while the window is hidden, once per
 * change with reduced motion, and not at all once a still picture (closed work) has settled.
 */

type Rgb = [number, number, number];
type Slot = PrMood | "branch";
interface Band { w: number; col: Rgb; brk: number; prog: number; en: number }
export interface InkPr { key: string; mood: PrMood; progress: number }

/** Band order, top to bottom: the state that needs attention first. "branch" is the blue a
 * merged pull request shows for a moment before it joins the merged band. */
const SLOTS: Slot[] = ["fail", "run", "pass", "open", "draft", "branch", "merged", "closed"];
const COLOR: Record<Slot, string> = { fail: "--work-ink-fail", run: "--work-ink-run", pass: "--work-ink-pass", open: "--work-ink-pass", draft: "--work-ink-quiet", branch: "--work-ink-branch", merged: "--work-ink-merged", closed: "--work-ink-closed" };
const ENERGY: Record<Slot, number> = { fail: 0.62, run: 0.56, pass: 0.5, open: 0.42, draft: 0.3, branch: 0.5, merged: 0.58, closed: 0.46 };
const SPEED: Record<PrMood, number> = { run: 1.05, fail: 0.45, pass: 0.25, open: 0.25, draft: 0.25, merged: 0.3, closed: 0.04 };
const URGENCY: PrMood[] = ["fail", "run", "pass", "open", "draft", "merged", "closed"];
const RIBBON_MID = 0.5;
const RIBBON_THICK = 0.5;

const FRAGMENT = `precision mediump float;
uniform vec2 uRes; uniform float uFlow, uPulse, uPulseY; uniform int uN;
uniform float uLo[8], uHi[8], uBrk[8], uProg[8], uEn[8]; uniform vec3 uCol[8];
float h(vec2 p){return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453);}
float n(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);return mix(mix(h(i),h(i+vec2(1,0)),f.x),mix(h(i+vec2(0,1)),h(i+1.),f.x),f.y);}
float fbm(vec2 p){float v=0.,a=.5;for(int i=0;i<4;i++){v+=a*n(p);p=p*2.02+11.3;a*=.5;}return v;}
void main(){
  vec2 uv=gl_FragCoord.xy/uRes;
  float asp=uRes.x/uRes.y;
  vec2 p=vec2(uv.x*asp,uv.y);
  float t=uFlow;
  vec2 w=vec2(fbm(p*1.5+vec2(-t*.7,0.)),fbm(p*1.5+vec2(5.2,-t*.45)))-.5;
  vec2 q=p+w*.3;
  // Position across the ribbon: 0 at its top edge, 1 at its bottom edge.
  float r=(${RIBBON_MID.toFixed(2)}+${(RIBBON_THICK / 2).toFixed(2)}-q.y)/${RIBBON_THICK.toFixed(2)};
  float env=smoothstep(-.03,.05,r)*smoothstep(1.03,.95,r);
  float rr=r+(fbm(q*3.+vec2(t*.6,0.))-.5)*.1;
  vec3 col=vec3(0.); float sum=0.;
  for(int i=0;i<8;i++){
    if(i>=uN)break;
    float lo=uLo[i], hi=uHi[i];
    if(hi-lo<.002)continue;
    float fi=float(i);
    float b=smoothstep(lo-.035,lo+.035,rr)*(1.-smoothstep(hi-.035,hi+.035,rr));
    float gaps=smoothstep(.42,.6,fbm(vec2(q.x*3.2-t*1.4+fi*7.1,q.y*4.+fi)));
    b*=mix(1.,gaps,uBrk[i]);
    float lead=uProg[i]*1.12-.06+(fbm(q*4.+t+fi)-.5)*.07;
    b*=smoothstep(lead+.06,lead-.03,uv.x);
    b*=uEn[i];
    col+=uCol[i]*b; sum+=b;
  }
  vec3 ink=sum>0.?col/sum:vec3(0.);
  float marble=fbm(q*5.+t*.4);
  float alpha=clamp(sum*1.6,0.,1.)*env*mix(.72,1.12,marble);
  float d=length((uv-vec2(.78,uPulseY))*vec2(asp,1.));
  float glow=(uPulse*smoothstep(.07,0.,abs(d-(1.-uPulse)*1.25))*.55+uPulse*exp(-d*2.2)*.45)*.8;
  // Only the ink is drawn; the card's own surface (and its texture) shows through the rest.
  float keep=smoothstep(.28,.95,uv.x)*.88+.06;
  gl_FragColor=vec4(ink*(1.+glow),clamp((alpha+glow)*keep,0.,1.));
}`;

/** The card's overall state: the most urgent one any pull request is in. */
export function inkMood(prs: readonly InkPr[]): PrMood {
  const mood = URGENCY.find((candidate) => prs.some((pr) => pr.mood === candidate)) ?? "open";
  return mood === "open" ? "pass" : mood;
}

/** Each state's share of the pull requests, in band order. */
export function inkShares(prs: readonly InkPr[], asBranch: ReadonlySet<string> = new Set()): Record<Slot, number> {
  const shares = Object.fromEntries(SLOTS.map((slot) => [slot, 0])) as Record<Slot, number>;
  for (const pr of prs) shares[asBranch.has(pr.key) ? "branch" : pr.mood] += 1 / prs.length;
  return shares;
}

export class PrInk {
  private gl: WebGLRenderingContext | null = null;
  private uniforms: Record<string, WebGLUniformLocation | null> = {};
  private raf = 0;
  private onVisibility = () => this.wake();
  private last = 0;
  private flow = 0;
  private pulse = 0;
  private pulseY = 0.5;
  private speed = 0.25;
  private prs: InkPr[] = [];
  /** Merged pull requests still shown as their own blue branch (the merge replay). */
  private branch = new Set<string>();
  private cur: Band[] = [];
  private tgt: Band[] = [];
  private timers: ReturnType<typeof setTimeout>[] = [];
  private readonly buffers = { lo: new Float32Array(8), hi: new Float32Array(8), brk: new Float32Array(8), prog: new Float32Array(8), en: new Float32Array(8), col: new Float32Array(24) };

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
    for (const name of ["uRes", "uFlow", "uPulse", "uPulseY", "uN", "uLo", "uHi", "uBrk", "uProg", "uEn", "uCol"])
      this.uniforms[name] = gl.getUniformLocation(program, name);
    this.gl = gl;
  }

  get ready(): boolean {
    return Boolean(this.gl);
  }

  /** First picture. Merged pull requests replay their merge once: blue joins purple. */
  start(prs: readonly InkPr[], { replay = true }: { replay?: boolean } = {}): void {
    this.prs = prs.map((pr) => ({ ...pr }));
    const merged = replay && !this.reduced ? this.prs.filter((pr) => pr.mood === "merged") : [];
    if (merged.length) this.branch = new Set(merged.map((pr) => pr.key));
    this.tgt = this.targets();
    this.cur = this.tgt.map(copy);
    this.speed = SPEED[inkMood(this.prs)];
    merged.forEach((pr, order) => this.later(300 + order * 220, () => {
      this.branch.delete(pr.key);
      this.tgt = this.targets();
      this.wake();
      if (!this.branch.size) this.later(480, () => this.burst(this.middleOf("merged"), 1));
    }));
    document.addEventListener("visibilitychange", this.onVisibility);
    this.resize();
  }

  /** New states arrived: shares move between bands, and each change pulses where it lands. */
  update(prs: readonly InkPr[]): void {
    const was = new Map(this.prs.map((pr) => [pr.key, pr.mood]));
    this.prs = prs.map((pr) => ({ ...pr }));
    this.branch.clear();
    this.tgt = this.targets();
    this.speed = SPEED[inkMood(this.prs)];
    this.wake();
    if (this.reduced) return;
    for (const pr of this.prs) {
      const before = was.get(pr.key);
      if (!before || before === pr.mood) continue;
      if (pr.mood === "run") this.cur[SLOTS.indexOf("run")]!.prog = Math.min(this.cur[SLOTS.indexOf("run")]!.prog, 0.06);
      if (pr.mood === "fail") { this.burst(this.middleOf("fail", true), 0.9); this.onThud(); }
      if (pr.mood === "pass") this.burst(this.middleOf("pass", true), 0.5);
      if (pr.mood === "merged") {
        const allIn = this.prs.every((other) => other.mood === "merged" || other.mood === "closed");
        this.later(480, () => this.burst(this.middleOf("merged"), allIn ? 1 : 0.55));
      }
    }
  }

  resize(): void {
    const box = this.canvas.getBoundingClientRect();
    const scale = Math.min(window.devicePixelRatio || 1, 2);
    this.canvas.width = Math.max(1, Math.round(box.width * scale));
    this.canvas.height = Math.max(1, Math.round(box.height * scale));
    this.gl?.viewport(0, 0, this.canvas.width, this.canvas.height);
    this.wake();
  }

  /** The theme changed: read the colours again. */
  recolor(): void {
    this.tgt = this.targets();
    this.wake();
  }

  destroy(): void {
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    document.removeEventListener("visibilitychange", this.onVisibility);
    for (const timer of this.timers) clearTimeout(timer);
    this.gl?.getExtension("WEBGL_lose_context")?.loseContext();
    this.gl = null;
  }

  private later(ms: number, run: () => void) {
    this.timers.push(setTimeout(run, ms));
  }

  private burst(y: number, strength: number) {
    this.pulse = strength;
    this.pulseY = y;
    this.wake();
  }

  /** Start drawing again if the loop has stopped. */
  private wake() {
    if (this.raf || !this.gl || document.hidden) return;
    this.last = performance.now();
    this.raf = requestAnimationFrame(this.frame);
  }

  /** Where a band sits on the card (uv, y up), from the target shares or the current ones. */
  private middleOf(slot: Slot, target = false): number {
    const bands = target ? this.tgt : this.cur;
    const total = bands.reduce((sum, band) => sum + band.w, 0) || 1;
    let lo = 0;
    for (let i = 0; i < SLOTS.length; i++) {
      const share = bands[i]!.w / total;
      if (SLOTS[i] === slot) return RIBBON_MID + RIBBON_THICK / 2 - RIBBON_THICK * (lo + share / 2);
      lo += share;
    }
    return RIBBON_MID;
  }

  private targets(): Band[] {
    const shares = inkShares(this.prs, this.branch);
    const running = this.prs.filter((pr) => pr.mood === "run");
    const progress = running.length ? running.reduce((sum, pr) => sum + pr.progress, 0) / running.length : 1;
    return SLOTS.map((slot) => ({
      w: shares[slot],
      col: this.color(COLOR[slot]),
      brk: slot === "fail" ? 0.85 : slot === "closed" ? 0.25 : 0,
      prog: slot === "run" ? Math.max(0.04, progress) : 1,
      en: ENERGY[slot],
    }));
  }

  private frame = (now: number) => {
    const gl = this.gl;
    if (!gl) return;
    const dt = Math.min(0.05, (now - this.last) / 1000);
    this.last = now;
    const k = 1 - Math.exp(-dt * 4.5), glide = 1 - Math.exp(-dt * 2.6);
    let moving = 0;
    this.cur.forEach((cur, index) => {
      const tgt = this.tgt[index]!;
      moving = Math.max(moving, Math.abs(tgt.w - cur.w), Math.abs(tgt.prog - cur.prog), Math.abs(tgt.en - cur.en));
      cur.w += (tgt.w - cur.w) * glide;
      cur.brk += (tgt.brk - cur.brk) * k;
      cur.prog += (tgt.prog - cur.prog) * k;
      cur.en += (tgt.en - cur.en) * k;
      for (let c = 0; c < 3; c++) cur.col[c]! += (tgt.col[c]! - cur.col[c]!) * k;
    });
    this.pulse = Math.max(0, this.pulse - dt * 1.1);
    this.flow += dt * this.speed;
    const b = this.buffers, u = this.uniforms;
    const total = this.cur.reduce((sum, band) => sum + band.w, 0) || 1;
    let lo = 0;
    this.cur.forEach((band, i) => {
      const share = band.w / total;
      b.lo[i] = lo; b.hi[i] = lo + share; lo += share;
      b.brk[i] = band.brk; b.prog[i] = band.prog; b.en[i] = band.en; b.col.set(band.col, i * 3);
    });
    gl.uniform2f(u.uRes!, this.canvas.width, this.canvas.height);
    gl.uniform1f(u.uFlow!, this.reduced ? 3 : this.flow);
    gl.uniform1f(u.uPulse!, this.pulse);
    gl.uniform1f(u.uPulseY!, this.pulseY);
    gl.uniform1i(u.uN!, this.cur.length);
    gl.uniform1fv(u.uLo!, b.lo); gl.uniform1fv(u.uHi!, b.hi); gl.uniform1fv(u.uBrk!, b.brk);
    gl.uniform1fv(u.uProg!, b.prog); gl.uniform1fv(u.uEn!, b.en); gl.uniform3fv(u.uCol!, b.col);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    // Keep going only while something moves: flowing ink, a pulse, or bands still settling.
    const still = this.reduced || inkMood(this.prs) === "closed";
    const settling = moving > 0.002 || this.pulse > 0;
    this.raf = document.hidden || (still && !settling) ? 0 : requestAnimationFrame(this.frame);
  };
}

function copy(band: Band): Band {
  return { ...band, col: [...band.col] as Rgb };
}
