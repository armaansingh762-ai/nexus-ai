import { useEffect, useMemo, useRef } from "react";
import { Canvas, useFrame, useThree } from "@react-three/fiber";
import * as THREE from "three";

// ==========================================================
// NEXUS — 3D PARTICLE BACKGROUND
// A spiral galaxy of glowing dust + a drifting constellation
// network. Cursor: camera parallax, particles part around it,
// nearby nodes reach out and link to it. Click: shockwave.
// ==========================================================

const PALETTE = ["#8b5cf6", "#a78bfa", "#6366f1", "#60a5fa", "#c4b5fd", "#5eead4"];

const isSmallScreen = () =>
  typeof window !== "undefined" && window.innerWidth < 760;

// ----------------------------------------------------------
// Shared pointer state, written by window listeners and read
// every frame. Lives outside React so moving the mouse never
// triggers a render.
// ----------------------------------------------------------
function usePointer() {
  const pointer = useRef({
    x: 0, // NDC, smoothed in-frame
    y: 0,
    targetX: 0,
    targetY: 0,
    active: 0, // 0..1, eases in while the cursor is over the page
    inside: false,
    rippleX: 0,
    rippleY: 0,
    rippleStart: -100,
    scroll: 0,
  });

  useEffect(() => {
    const p = pointer.current;
    const onMove = (e) => {
      p.targetX = (e.clientX / window.innerWidth) * 2 - 1;
      p.targetY = -(e.clientY / window.innerHeight) * 2 + 1;
      p.inside = true;
    };
    const onLeave = () => {
      p.inside = false;
    };
    const onDown = (e) => {
      p.rippleX = (e.clientX / window.innerWidth) * 2 - 1;
      p.rippleY = -(e.clientY / window.innerHeight) * 2 + 1;
      p.rippleStart = performance.now() / 1000;
    };
    const onScroll = () => {
      p.scroll = window.scrollY;
    };
    onScroll();

    window.addEventListener("pointermove", onMove, { passive: true });
    window.addEventListener("pointerdown", onDown, { passive: true });
    window.addEventListener("scroll", onScroll, { passive: true });
    document.documentElement.addEventListener("pointerleave", onLeave);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("scroll", onScroll);
      document.documentElement.removeEventListener("pointerleave", onLeave);
    };
  }, []);

  return pointer;
}

// ----------------------------------------------------------
// Glow-point shader. Displacement happens in screen space so
// the "parting" around the cursor is the same size whatever a
// particle's depth.
// ----------------------------------------------------------
const pointVertex = /* glsl */ `
  uniform float uTime;
  uniform float uPixelRatio;
  uniform float uSize;
  uniform vec2  uMouse;
  uniform float uHover;
  uniform float uAspect;
  uniform vec2  uRipple;
  uniform float uRippleAge;
  uniform float uRepel;

  attribute float aScale;
  attribute float aSeed;
  attribute vec3  aColor;

  varying vec3  vColor;
  varying float vAlpha;

  void main() {
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    vec4 clip = projectionMatrix * mv;
    vec2 ndc = clip.xy / clip.w;

    // Cursor: push particles out of a soft circle, and light them up.
    vec2 d = ndc - uMouse;
    d.x *= uAspect;
    float dist = length(d);
    float influence = smoothstep(0.42, 0.0, dist) * uHover;
    vec2 dir = dist > 0.0001 ? d / dist : vec2(0.0);
    vec2 push = dir * influence * 0.16 * uRepel;

    // Click: an expanding ring that shoves particles outward.
    vec2 rd = ndc - uRipple;
    rd.x *= uAspect;
    float rdist = length(rd);
    float radius = uRippleAge * 1.6;
    float ring = exp(-pow((rdist - radius) * 7.0, 2.0)) * exp(-uRippleAge * 1.8);
    ring *= step(0.0, uRippleAge);
    push += (rdist > 0.0001 ? rd / rdist : vec2(0.0)) * ring * 0.12 * uRepel;

    // Convert the screen-space push back to clip space.
    push.x /= uAspect;
    clip.xy += push * clip.w;
    gl_Position = clip;

    float glow = influence + ring * 1.4;
    float twinkle = 0.62 + 0.38 * sin(uTime * (0.6 + aSeed * 1.8) + aSeed * 40.0);

    gl_PointSize = uSize * aScale * uPixelRatio * (1.0 + glow * 1.3) / -mv.z;

    vColor = mix(aColor, vec3(0.92, 0.9, 1.0), clamp(glow * 0.55, 0.0, 0.8));
    vAlpha = twinkle * (0.85 + glow * 0.9);
  }
`;

const pointFragment = /* glsl */ `
  uniform float uOpacity;
  varying vec3  vColor;
  varying float vAlpha;

  void main() {
    float d = length(gl_PointCoord - 0.5);
    // Bright pin-point core inside a soft halo.
    float core = smoothstep(0.16, 0.0, d);
    float halo = pow(smoothstep(0.5, 0.0, d), 2.2);
    float a = (core * 0.9 + halo * 0.55) * vAlpha * uOpacity;
    if (a < 0.003) discard;
    gl_FragColor = vec4(vColor * (0.8 + core * 0.6), a);
  }
`;

function makePointMaterial({ size, repel }) {
  return new THREE.ShaderMaterial({
    vertexShader: pointVertex,
    fragmentShader: pointFragment,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    uniforms: {
      uTime: { value: 0 },
      uPixelRatio: { value: 1 },
      uSize: { value: size },
      uMouse: { value: new THREE.Vector2(10, 10) },
      uHover: { value: 0 },
      uAspect: { value: 1 },
      uRipple: { value: new THREE.Vector2(10, 10) },
      uRippleAge: { value: -1 },
      uRepel: { value: repel },
      uOpacity: { value: 1 },
    },
  });
}

function syncUniforms(material, state, p) {
  const u = material.uniforms;
  u.uTime.value = state.clock.elapsedTime;
  u.uPixelRatio.value = state.viewport.dpr;
  u.uAspect.value = state.size.width / state.size.height;
  u.uMouse.value.set(p.x, p.y);
  u.uHover.value = p.active;
  u.uRipple.value.set(p.rippleX, p.rippleY);
  u.uRippleAge.value = performance.now() / 1000 - p.rippleStart;
}

// ----------------------------------------------------------
// Layer 1: spiral galaxy + deep-space dust
// ----------------------------------------------------------
function Galaxy({ pointer, count }) {
  const ref = useRef();
  const material = useMemo(() => makePointMaterial({ size: 78, repel: 1 }), []);

  const geometry = useMemo(() => {
    const dustCount = Math.floor(count * 0.35);
    const total = count + dustCount;
    const positions = new Float32Array(total * 3);
    const colors = new Float32Array(total * 3);
    const scales = new Float32Array(total);
    const seeds = new Float32Array(total);

    const inner = new THREE.Color("#c4b5fd");
    const mid = new THREE.Color("#7c3aed");
    const outer = new THREE.Color("#3b82f6");
    const accent = new THREE.Color("#5eead4");
    const c = new THREE.Color();

    const ARMS = 4;
    const RADIUS = 8;
    for (let i = 0; i < count; i++) {
      const r = Math.pow(Math.random(), 1.7) * RADIUS;
      const arm = ((i % ARMS) / ARMS) * Math.PI * 2;
      const angle = arm + r * 0.55;
      const spread = Math.pow(Math.random(), 2.6) * (0.35 + r * 0.16);
      const sx = (Math.random() < 0.5 ? 1 : -1) * spread;
      const sy = (Math.random() < 0.5 ? 1 : -1) * spread * 0.45;
      const sz = (Math.random() < 0.5 ? 1 : -1) * spread;

      positions[i * 3] = Math.cos(angle) * r + sx;
      positions[i * 3 + 1] = sy;
      positions[i * 3 + 2] = Math.sin(angle) * r + sz;

      const t = r / RADIUS;
      c.copy(inner).lerp(mid, Math.min(t * 2.2, 1));
      if (t > 0.45) c.lerp(outer, (t - 0.45) / 0.55);
      if (Math.random() < 0.05) c.copy(accent);
      colors.set([c.r, c.g, c.b], i * 3);

      scales[i] = 0.35 + Math.pow(Math.random(), 3) * 1.4 + (1 - t) * 0.3;
      seeds[i] = Math.random();
    }

    // Dust: a loose shell around everything for parallax depth.
    for (let j = 0; j < dustCount; j++) {
      const i = count + j;
      const u = Math.random() * 2 - 1;
      const th = Math.random() * Math.PI * 2;
      const rad = 8 + Math.random() * 14;
      const s = Math.sqrt(1 - u * u);
      positions[i * 3] = s * Math.cos(th) * rad;
      positions[i * 3 + 1] = u * rad * 0.6;
      positions[i * 3 + 2] = s * Math.sin(th) * rad;
      c.set(PALETTE[Math.floor(Math.random() * PALETTE.length)]);
      colors.set([c.r, c.g, c.b], i * 3);
      scales[i] = 0.3 + Math.random() * 0.6;
      seeds[i] = Math.random();
    }

    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    g.setAttribute("aColor", new THREE.BufferAttribute(colors, 3));
    g.setAttribute("aScale", new THREE.BufferAttribute(scales, 1));
    g.setAttribute("aSeed", new THREE.BufferAttribute(seeds, 1));
    return g;
  }, [count]);

  useEffect(() => () => {
    geometry.dispose();
    material.dispose();
  }, [geometry, material]);

  useFrame((state, delta) => {
    ref.current.rotation.y += delta * 0.035;
    syncUniforms(material, state, pointer.current);
  });

  return (
    <group position={[0, 0.6, -6]} rotation={[0.95, 0, 0.2]} scale={1.45}>
      <points ref={ref} geometry={geometry} material={material} />
      <GalaxyCore pointer={pointer} />
    </group>
  );
}

// Soft luminous core: a camera-facing sprite with a radial glow,
// breathing slowly and brightening as the cursor approaches.
function GalaxyCore({ pointer }) {
  const ref = useRef();
  const texture = useMemo(() => {
    const size = 256;
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = size;
    const ctx = canvas.getContext("2d");
    const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    g.addColorStop(0, "rgba(237, 233, 254, 1)");
    g.addColorStop(0.12, "rgba(196, 181, 253, 0.75)");
    g.addColorStop(0.35, "rgba(124, 58, 237, 0.28)");
    g.addColorStop(0.7, "rgba(59, 130, 246, 0.06)");
    g.addColorStop(1, "rgba(0, 0, 0, 0)");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, size, size);
    return new THREE.CanvasTexture(canvas);
  }, []);

  useEffect(() => () => texture.dispose(), [texture]);

  useFrame((state) => {
    const p = pointer.current;
    const t = state.clock.elapsedTime;
    const near = Math.max(0, 1 - Math.hypot(p.x, p.y - 0.15) / 0.9) * p.active;
    const s = 3.4 + Math.sin(t * 0.8) * 0.18 + near * 0.6;
    ref.current.scale.set(s, s, 1);
    ref.current.material.opacity = 0.55 + near * 0.3;
  });

  return (
    <sprite ref={ref}>
      <spriteMaterial
        map={texture}
        transparent
        depthWrite={false}
        blending={THREE.AdditiveBlending}
      />
    </sprite>
  );
}

// ----------------------------------------------------------
// Layer 2: constellation network that reaches for the cursor
// ----------------------------------------------------------
const LINK_DIST = 2.35;
const CURSOR_LINK_DIST = 3.4;

function Constellation({ pointer, count }) {
  const pointsRef = useRef();
  const material = useMemo(() => makePointMaterial({ size: 120, repel: 0 }), []);
  const { camera } = useThree();

  const sim = useMemo(() => {
    const base = new Float32Array(count * 3);
    const pos = new Float32Array(count * 3);
    const offset = new Float32Array(count * 3); // eased pull toward the cursor
    const colors = new Float32Array(count * 3);
    const scales = new Float32Array(count);
    const seeds = new Float32Array(count);
    const c = new THREE.Color();
    for (let i = 0; i < count; i++) {
      base[i * 3] = (Math.random() - 0.5) * 22;
      base[i * 3 + 1] = (Math.random() - 0.5) * 12;
      base[i * 3 + 2] = -Math.random() * 4;
      c.set(PALETTE[Math.floor(Math.random() * PALETTE.length)]);
      colors.set([c.r, c.g, c.b], i * 3);
      scales[i] = 0.5 + Math.random() * 0.8;
      seeds[i] = Math.random();
    }
    pos.set(base);

    const pointsGeo = new THREE.BufferGeometry();
    pointsGeo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    pointsGeo.setAttribute("aColor", new THREE.BufferAttribute(colors, 3));
    pointsGeo.setAttribute("aScale", new THREE.BufferAttribute(scales, 1));
    pointsGeo.setAttribute("aSeed", new THREE.BufferAttribute(seeds, 1));

    // Worst case every pair links, plus a link from each node to the cursor.
    const maxSegments = (count * (count - 1)) / 2 + count;
    const linePos = new Float32Array(maxSegments * 6);
    const lineCol = new Float32Array(maxSegments * 6);
    const lineGeo = new THREE.BufferGeometry();
    lineGeo.setAttribute("position", new THREE.BufferAttribute(linePos, 3).setUsage(THREE.DynamicDrawUsage));
    lineGeo.setAttribute("color", new THREE.BufferAttribute(lineCol, 3).setUsage(THREE.DynamicDrawUsage));
    lineGeo.setDrawRange(0, 0);

    const lineMat = new THREE.LineBasicMaterial({
      vertexColors: true,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });

    return { base, pos, offset, colors, seeds, pointsGeo, lineGeo, lineMat, linePos, lineCol };
  }, [count]);

  useEffect(() => () => {
    sim.pointsGeo.dispose();
    sim.lineGeo.dispose();
    sim.lineMat.dispose();
    material.dispose();
  }, [sim, material]);

  // Scratch objects reused every frame.
  const scratch = useMemo(
    () => ({
      ray: new THREE.Raycaster(),
      ndc: new THREE.Vector2(),
      plane: new THREE.Plane(new THREE.Vector3(0, 0, 1), 2),
      hit: new THREE.Vector3(),
      cursorColor: new THREE.Color("#c4b5fd"),
    }),
    []
  );

  useFrame((state) => {
    const p = pointer.current;
    const t = state.clock.elapsedTime;
    const { base, pos, offset, colors, seeds, linePos, lineCol } = sim;

    // Cursor position in the network's world (plane at z = -2).
    scratch.ndc.set(p.x, p.y);
    scratch.ray.setFromCamera(scratch.ndc, camera);
    const hasHit = scratch.ray.ray.intersectPlane(scratch.plane, scratch.hit);
    const cx = hasHit ? scratch.hit.x : 999;
    const cy = hasHit ? scratch.hit.y : 999;
    const cz = -2;
    const hover = p.active;

    for (let i = 0; i < count; i++) {
      const s = seeds[i];
      const i3 = i * 3;
      // Gentle organic drift.
      const bx = base[i3] + Math.sin(t * 0.18 + s * 30) * 0.55;
      const by = base[i3 + 1] + Math.cos(t * 0.15 + s * 20) * 0.45;
      const bz = base[i3 + 2] + Math.sin(t * 0.12 + s * 10) * 0.3;

      // Nodes near the cursor lean toward it.
      const dx = cx - bx;
      const dy = cy - by;
      const d = Math.hypot(dx, dy);
      const pull = d < CURSOR_LINK_DIST ? (1 - d / CURSOR_LINK_DIST) * 0.55 * hover : 0;
      offset[i3] += (dx * pull - offset[i3]) * 0.08;
      offset[i3 + 1] += (dy * pull - offset[i3 + 1]) * 0.08;

      pos[i3] = bx + offset[i3];
      pos[i3 + 1] = by + offset[i3 + 1];
      pos[i3 + 2] = bz;
    }
    sim.pointsGeo.attributes.position.needsUpdate = true;

    // Rebuild link segments.
    let v = 0;
    const pushSegment = (ax, ay, az, bx, by, bz, r1, g1, b1, r2, g2, b2, a) => {
      linePos[v * 3] = ax;
      linePos[v * 3 + 1] = ay;
      linePos[v * 3 + 2] = az;
      lineCol[v * 3] = r1 * a;
      lineCol[v * 3 + 1] = g1 * a;
      lineCol[v * 3 + 2] = b1 * a;
      v++;
      linePos[v * 3] = bx;
      linePos[v * 3 + 1] = by;
      linePos[v * 3 + 2] = bz;
      lineCol[v * 3] = r2 * a;
      lineCol[v * 3 + 1] = g2 * a;
      lineCol[v * 3 + 2] = b2 * a;
      v++;
    };

    for (let i = 0; i < count; i++) {
      const i3 = i * 3;
      const ax = pos[i3], ay = pos[i3 + 1], az = pos[i3 + 2];
      // Nodes near the cursor link more brightly — the network "wakes up".
      const nearCursorA = Math.max(0, 1 - Math.hypot(cx - ax, cy - ay) / 5) * hover;

      for (let j = i + 1; j < count; j++) {
        const j3 = j * 3;
        const dx = pos[j3] - ax;
        const dy = pos[j3 + 1] - ay;
        const dz = pos[j3 + 2] - az;
        const dsq = dx * dx + dy * dy + dz * dz;
        if (dsq > LINK_DIST * LINK_DIST) continue;
        const fade = 1 - Math.sqrt(dsq) / LINK_DIST;
        const a = fade * fade * (0.3 + nearCursorA * 0.7);
        pushSegment(
          ax, ay, az, pos[j3], pos[j3 + 1], pos[j3 + 2],
          colors[i3], colors[i3 + 1], colors[i3 + 2],
          colors[j3], colors[j3 + 1], colors[j3 + 2],
          a
        );
      }

      if (hover > 0.01) {
        const d = Math.hypot(cx - ax, cy - ay, cz - az);
        if (d < CURSOR_LINK_DIST) {
          const fade = 1 - d / CURSOR_LINK_DIST;
          const cc = scratch.cursorColor;
          pushSegment(
            cx, cy, cz, ax, ay, az,
            cc.r, cc.g, cc.b,
            colors[i3], colors[i3 + 1], colors[i3 + 2],
            fade * 1.1 * hover
          );
        }
      }
    }

    sim.lineGeo.setDrawRange(0, v);
    sim.lineGeo.attributes.position.needsUpdate = true;
    sim.lineGeo.attributes.color.needsUpdate = true;

    syncUniforms(material, state, p);
  });

  return (
    <group>
      <lineSegments geometry={sim.lineGeo} material={sim.lineMat} />
      <points ref={pointsRef} geometry={sim.pointsGeo} material={material} />
    </group>
  );
}

// ----------------------------------------------------------
// Camera: eased parallax toward the cursor, drifts on scroll
// ----------------------------------------------------------
function CameraRig({ pointer, fadeRef }) {
  const look = useMemo(() => new THREE.Vector3(), []);

  useFrame((state, delta) => {
    const p = pointer.current;
    const k = 1 - Math.pow(0.0015, delta); // frame-rate independent easing

    p.x += (p.targetX - p.x) * Math.min(k * 1.6, 1);
    p.y += (p.targetY - p.y) * Math.min(k * 1.6, 1);
    p.active += ((p.inside ? 1 : 0) - p.active) * k * 0.5;

    const vh = state.size.height || 1;
    const scrollT = Math.min(p.scroll / (vh * 1.4), 1);

    const cam = state.camera;
    const targetX = p.x * 0.9;
    const targetY = p.y * 0.55 - scrollT * 1.6;
    const targetZ = 9 - scrollT * 2.2;
    cam.position.x += (targetX - cam.position.x) * k * 0.6;
    cam.position.y += (targetY - cam.position.y) * k * 0.6;
    cam.position.z += (targetZ - cam.position.z) * k * 0.6;
    look.set(0, -scrollT * 1.2, -3);
    cam.lookAt(look);

    // Background recedes once you're past the hero, so dashboards stay legible.
    if (fadeRef.current) {
      fadeRef.current.style.opacity = String(1 - scrollT * 0.62);
    }
  });

  return null;
}

export default function ParticleBackground3D() {
  const pointer = usePointer();
  const wrapRef = useRef(null);
  const small = isSmallScreen();

  return (
    <div className="nexus-particle-bg" ref={wrapRef} aria-hidden="true">
      <Canvas
        camera={{ position: [0, 0, 9], fov: 55, near: 0.1, far: 80 }}
        dpr={[1, small ? 1.25 : 1.6]}
        gl={{ antialias: false, alpha: true, powerPreference: "high-performance" }}
        onCreated={() => wrapRef.current?.classList.add("is-ready")}
      >
        <CameraRig pointer={pointer} fadeRef={wrapRef} />
        <Galaxy pointer={pointer} count={small ? 2200 : 5200} />
        <Constellation pointer={pointer} count={small ? 38 : 85} />
      </Canvas>
      <div className="nexus-particle-vignette" />
    </div>
  );
}
