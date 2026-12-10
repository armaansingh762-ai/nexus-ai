import { useMemo, useRef } from "react";
import { Canvas, useFrame } from "@react-three/fiber";
import * as THREE from "three";

// Stages 0–5 mirror App's analysisStages; 5 = complete.
const COMPLETE_STAGE = 5;
const PARTICLE_COUNT = 260;

const VIOLET = new THREE.Color("#8b5cf6");
const BLUE = new THREE.Color("#60a5fa");
const MINT = new THREE.Color("#5eead4");

// Points that stream from a shell into the core — the dataset being read.
function DataStream({ stage }) {
  const ref = useRef();

  const { positions, seeds } = useMemo(() => {
    const pos = new Float32Array(PARTICLE_COUNT * 3);
    const seed = new Float32Array(PARTICLE_COUNT * 4);
    for (let i = 0; i < PARTICLE_COUNT; i++) {
      // Random direction on a sphere, random phase and speed.
      const u = Math.random() * 2 - 1;
      const t = Math.random() * Math.PI * 2;
      const s = Math.sqrt(1 - u * u);
      seed[i * 4] = s * Math.cos(t);
      seed[i * 4 + 1] = u;
      seed[i * 4 + 2] = s * Math.sin(t);
      seed[i * 4 + 3] = Math.random();
    }
    return { positions: pos, seeds: seed };
  }, []);

  useFrame((state) => {
    const points = ref.current;
    if (!points) return;
    const time = state.clock.elapsedTime;
    const complete = stage >= COMPLETE_STAGE;
    const speed = 0.25 + stage * 0.06;
    const attr = points.geometry.attributes.position;

    for (let i = 0; i < PARTICLE_COUNT; i++) {
      const phase = (seeds[i * 4 + 3] + time * speed) % 1;
      // Inbound while analysing, outward burst once complete.
      const r = complete ? 0.9 + phase * 2.4 : 3.2 - phase * 2.4;
      const swirl = phase * 1.4;
      const x = seeds[i * 4];
      const z = seeds[i * 4 + 2];
      attr.array[i * 3] = (x * Math.cos(swirl) - z * Math.sin(swirl)) * r;
      attr.array[i * 3 + 1] = seeds[i * 4 + 1] * r;
      attr.array[i * 3 + 2] = (x * Math.sin(swirl) + z * Math.cos(swirl)) * r;
    }
    attr.needsUpdate = true;

    const target = complete ? MINT : BLUE;
    points.material.color.lerp(target, 0.06);
  });

  return (
    <points ref={ref}>
      <bufferGeometry>
        <bufferAttribute
          attach="attributes-position"
          args={[positions, 3]}
        />
      </bufferGeometry>
      <pointsMaterial
        size={0.045}
        color={BLUE}
        transparent
        opacity={0.75}
        depthWrite={false}
        blending={THREE.AdditiveBlending}
        sizeAttenuation
      />
    </points>
  );
}

function Core({ stage }) {
  const shell = useRef();
  const inner = useRef();
  const ringA = useRef();
  const ringB = useRef();
  const ringC = useRef();

  useFrame((state, delta) => {
    const time = state.clock.elapsedTime;
    const complete = stage >= COMPLETE_STAGE;
    const energy = 0.6 + stage * 0.12;

    shell.current.rotation.x += delta * 0.18 * energy;
    shell.current.rotation.y += delta * 0.32 * energy;

    const pulse = 1 + Math.sin(time * (2 + stage * 0.5)) * 0.06;
    const targetScale = complete ? 1.18 : pulse;
    inner.current.scale.setScalar(
      THREE.MathUtils.lerp(inner.current.scale.x, targetScale, 0.12)
    );

    ringA.current.rotation.z += delta * 0.9 * energy;
    ringB.current.rotation.z -= delta * 0.65 * energy;
    ringC.current.rotation.z += delta * 0.45 * energy;

    // Stages light up rings one by one; all turn mint on completion.
    const rings = [ringA, ringB, ringC];
    rings.forEach((ring, i) => {
      const lit = complete || stage > i + 1;
      ring.current.material.color.lerp(
        complete ? MINT : lit ? BLUE : VIOLET,
        0.08
      );
      ring.current.material.opacity = THREE.MathUtils.lerp(
        ring.current.material.opacity,
        lit ? 0.85 : 0.35,
        0.08
      );
    });

    shell.current.material.color.lerp(complete ? MINT : VIOLET, 0.06);
    inner.current.material.color.lerp(complete ? MINT : VIOLET, 0.06);
  });

  return (
    <group rotation={[0.35, 0, 0.15]}>
      <mesh ref={shell}>
        <icosahedronGeometry args={[1.05, 1]} />
        <meshBasicMaterial
          color={VIOLET}
          wireframe
          transparent
          opacity={0.45}
        />
      </mesh>

      <mesh ref={inner}>
        <sphereGeometry args={[0.42, 32, 32]} />
        <meshBasicMaterial color={VIOLET} transparent opacity={0.9} />
      </mesh>

      {/* Soft halo */}
      <mesh>
        <sphereGeometry args={[0.62, 32, 32]} />
        <meshBasicMaterial
          color={VIOLET}
          transparent
          opacity={0.12}
          depthWrite={false}
          blending={THREE.AdditiveBlending}
        />
      </mesh>

      <mesh ref={ringA} rotation={[Math.PI / 2, 0, 0]}>
        <torusGeometry args={[1.45, 0.012, 8, 120]} />
        <meshBasicMaterial color={VIOLET} transparent opacity={0.35} />
      </mesh>
      <mesh ref={ringB} rotation={[Math.PI / 3, Math.PI / 4, 0]}>
        <torusGeometry args={[1.62, 0.01, 8, 120]} />
        <meshBasicMaterial color={VIOLET} transparent opacity={0.35} />
      </mesh>
      <mesh ref={ringC} rotation={[-Math.PI / 3, Math.PI / 5, 0]}>
        <torusGeometry args={[1.78, 0.008, 8, 120]} />
        <meshBasicMaterial color={VIOLET} transparent opacity={0.35} />
      </mesh>
    </group>
  );
}

export default function AnalysisCore3D({ stage }) {
  return (
    <div className="analysis-core-3d" aria-hidden="true">
      <Canvas
        camera={{ position: [0, 0, 5.2], fov: 45 }}
        dpr={[1, 2]}
        gl={{ antialias: true, alpha: true, powerPreference: "low-power" }}
      >
        <Core stage={stage} />
        <DataStream stage={stage} />
      </Canvas>
    </div>
  );
}
