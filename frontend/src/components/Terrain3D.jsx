// import React, { useRef, useEffect, useState, useMemo, Suspense, forwardRef } from "react";
// import { Canvas, useFrame, useThree } from "@react-three/fiber";
// import { OrbitControls, Html, useGLTF, Line } from "@react-three/drei";
// import * as THREE from "three";
// import { useTerrainData, elevationAt } from "../data/terrainData";

// /* ═══════════════════════════════════════════════════════════════════════════
//    TERRAIN 3D — mission fly-through
//    • Planned route flown over the real terrain at its true altitude
//    • Route coloured by terrain clearance; impact point + crash effect
//    • Drag waypoints / start / end directly on the terrain
//    • Chase, FPV, orbit and top-down cameras
//    • Glowing border around the terrain-data coverage area
//    • Cruise-altitude plane: peaks poking through it are collision risks
//    Default export = standalone page (demo flyover), MissionTerrain3D = planner view.
//    ═══════════════════════════════════════════════════════════════════════════ */

// const ENV = (typeof import.meta !== "undefined" && import.meta.env) || {};
// const TERRAIN_URL = ENV.VITE_TERRAIN_GLB_URL || "/jammu_terrain.glb";
// const ENABLE_3D = ENV.VITE_ENABLE_3D !== "false";
// const VERT_EXAG = Number(ENV.VITE_TERRAIN_VERT_EXAG || 1); // only used when no heightmap is available

// const V3 = THREE.Vector3;
// const CLEAR_COLORS = { ok: "#22c55e", low: "#f59e0b", hit: "#ef4444", none: "#64748b" };

// /* ── projection (same convention as the original page) ── */
// const project = (b, lat, lng) => ({
//   x: ((lng - b.west) / (b.east - b.west) - 0.5) * b.size,
//   z: -((lat - b.south) / (b.north - b.south) - 0.5) * b.size,
// });
// const unproject = (b, x, z) => ({
//   lng: b.west + (x / b.size + 0.5) * (b.east - b.west),
//   lat: b.south + (-(z / b.size) + 0.5) * (b.north - b.south),
// });
// const inBounds = (b, ll) => ll.lat >= b.south && ll.lat <= b.north && ll.lng >= b.west && ll.lng <= b.east;
// const lerpAngle = (a, b, t) => { let d = b - a; while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI; return a + d * t; };
// const fmtM = (v) => (v == null ? "—" : `${Math.round(v).toLocaleString("en-IN")} m`);

// function makeGroundSampler(root) {
//   const rc = new THREE.Raycaster();
//   const o = new V3(), dn = new V3(0, -1, 0);
//   return (x, z) => {
//     o.set(x, 1e4, z);
//     rc.set(o, dn);
//     const h = rc.intersectObject(root, true);
//     return h.length ? h[0].point.y : null;
//   };
// }

// // Fit scene-Y = a · metres + b by comparing mesh heights with heightmap elevations.
// function fitVertical(bounds, sampleY, hasHeightmap) {
//   const midLat = (bounds.north + bounds.south) / 2;
//   const widthM = (bounds.east - bounds.west) * 111320 * Math.cos((midLat * Math.PI) / 180);
//   const fallbackA = (bounds.size / widthM) * VERT_EXAG;
//   const pts = [];
//   let minY = Infinity;
//   for (let i = 0; i < 7; i++) {
//     for (let j = 0; j < 7; j++) {
//       const lat = bounds.south + (bounds.north - bounds.south) * (0.08 + 0.84 * (i / 6));
//       const lng = bounds.west + (bounds.east - bounds.west) * (0.08 + 0.84 * (j / 6));
//       const { x, z } = project(bounds, lat, lng);
//       const y = sampleY(x, z);
//       if (y == null) continue;
//       minY = Math.min(minY, y);
//       const m = hasHeightmap ? elevationAt(lat, lng) : null;
//       if (m != null) pts.push([m, y]);
//     }
//   }
//   if (pts.length >= 6) {
//     const N = pts.length;
//     const sx = pts.reduce((s, p) => s + p[0], 0), sy = pts.reduce((s, p) => s + p[1], 0);
//     const sxx = pts.reduce((s, p) => s + p[0] * p[0], 0), sxy = pts.reduce((s, p) => s + p[0] * p[1], 0);
//     const den = N * sxx - sx * sx;
//     if (Math.abs(den) > 1e-9) {
//       const a = (N * sxy - sx * sy) / den;
//       const b = (sy - a * sx) / N;
//       if (a > 0) return { a, b, fitted: true };
//     }
//   }
//   return { a: fallbackA, b: Number.isFinite(minY) ? minY : 0, fitted: false };
// }

// /* ── Error boundary so a missing GLB never takes down the planner ── */
// class ErrorBoundary extends React.Component {
//   constructor(p) { super(p); this.state = { err: null }; }
//   static getDerivedStateFromError(err) { return { err }; }
//   render() {
//     if (this.state.err) {
//       return (
//         <div className="absolute inset-0 grid place-items-center text-center p-6">
//           <div>
//             <div className="text-3xl mb-2">⛰</div>
//             <div className="text-[12px] text-bad font-bold">3D terrain failed to load</div>
//             <div className="text-[11px] text-slate-400 mt-1 font-mono">{String(this.state.err.message || this.state.err)}</div>
//             <div className="text-[10px] text-slate-500 mt-2">Check {TERRAIN_URL} is in /public (or set VITE_TERRAIN_GLB_URL)</div>
//           </div>
//         </div>
//       );
//     }
//     return this.props.children;
//   }
// }

// /* ── Brighter hypsometric relief colouring: valleys → foothills → slopes → rock → snow ── */
// const RELIEF_STOPS = [
//   [0.0, "#4ea85e"],
//   [0.18, "#7ec45a"],
//   [0.36, "#c4be6a"],
//   [0.54, "#d1a670"],
//   [0.72, "#b8a99c"],
//   [0.86, "#ded9d0"],
//   [1.0, "#ffffff"],
// ];
// const RELIEF_COLS = RELIEF_STOPS.map(([t, c]) => [t, new THREE.Color(c)]);
// function reliefColor(t, out) {
//   for (let i = 1; i < RELIEF_COLS.length; i++) {
//     if (t <= RELIEF_COLS[i][0]) {
//       const [t0, c0] = RELIEF_COLS[i - 1], [t1, c1] = RELIEF_COLS[i];
//       return out.copy(c0).lerp(c1, (t - t0) / (t1 - t0 || 1));
//     }
//   }
//   return out.copy(RELIEF_COLS[RELIEF_COLS.length - 1][1]);
// }
// function applyReliefColors(root) {
//   let minY = Infinity, maxY = -Infinity;
//   root.traverse((c) => {
//     if (!c.isMesh) return;
//     c.geometry.computeBoundingBox();
//     minY = Math.min(minY, c.geometry.boundingBox.min.y);
//     maxY = Math.max(maxY, c.geometry.boundingBox.max.y);
//   });
//   const span = maxY - minY || 1;
//   const col = new THREE.Color();
//   root.traverse((c) => {
//     if (!c.isMesh || c.geometry.userData.reliefDoneV2) return;
//     const g = c.geometry, pos = g.attributes.position;
//     const colors = new Float32Array(pos.count * 3);
//     for (let i = 0; i < pos.count; i++) {
//       reliefColor(Math.max(0, Math.min(1, (pos.getY(i) - minY) / span)), col);
//       colors[i * 3] = col.r; colors[i * 3 + 1] = col.g; colors[i * 3 + 2] = col.b;
//     }
//     g.setAttribute("color", new THREE.BufferAttribute(colors, 3));
//     if (!g.attributes.normal) g.computeVertexNormals();
//     g.userData.reliefDoneV2 = true;
//   });
// }

// /* Brightness control (tone-mapping exposure) */
// function Exposure({ value }) {
//   const { gl } = useThree();
//   useEffect(() => {
//     gl.toneMapping = THREE.ACESFilmicToneMapping;
//     gl.toneMappingExposure = value;
//   }, [gl, value]);
//   return null;
// }

// /* ── Terrain mesh with map-style texture swap ── */
// function TerrainMesh({ mapStyle, bounds, night, onReady, onTerrainClick }) {
//   const { scene } = useGLTF(TERRAIN_URL);
//   const [texture, setTexture] = useState(null);
//   const originalMaterialMap = useRef(new Map());
//   const clonedScene = useMemo(() => scene.clone(true), [scene]);

//   useEffect(() => {
//     clonedScene.updateMatrixWorld(true);
//     onReady?.(clonedScene);
//     // eslint-disable-next-line react-hooks/exhaustive-deps
//   }, [clonedScene]);

//   useEffect(() => {
//     if (mapStyle === "terrain" || mapStyle === "relief") { setTexture(null); return; }
//     let cancelled = false;
//     const urlTemplate = mapStyle === "street"
//       ? "https://tile.openstreetmap.org/{z}/{x}/{y}.png"
//       : "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}";
//     const canvas = document.createElement("canvas");
//     canvas.width = canvas.height = 1024;
//     const ctx = canvas.getContext("2d");
//     ctx.fillStyle = "#2b3a4a";
//     ctx.fillRect(0, 0, 1024, 1024);
//     const span = Math.max(bounds.east - bounds.west, bounds.north - bounds.south);
//     const zoom = span > 2 ? 9 : span > 0.5 ? 11 : 13;
//     const n = Math.pow(2, zoom);
//     const lon2tile = (lon) => Math.floor(((lon + 180) / 360) * n);
//     const lat2tile = (lat) => Math.floor(((1 - Math.log(Math.tan((lat * Math.PI) / 180) + 1 / Math.cos((lat * Math.PI) / 180)) / Math.PI) / 2) * n);
//     const minX = lon2tile(bounds.west), maxX = lon2tile(bounds.east);
//     const minY = lat2tile(bounds.north), maxY = lat2tile(bounds.south);
//     const tilesX = maxX - minX + 1, tilesY = maxY - minY + 1;
//     const tileW = 1024 / tilesX, tileH = 1024 / tilesY;
//     let loaded = 0;
//     const total = tilesX * tilesY;
//     const done = () => {
//       if (++loaded === total && !cancelled) {
//         const tex = new THREE.CanvasTexture(canvas);
//         tex.colorSpace = THREE.SRGBColorSpace;
//         setTexture(tex);
//       }
//     };
//     for (let x = minX; x <= maxX; x++) {
//       for (let y = minY; y <= maxY; y++) {
//         const img = new Image();
//         img.crossOrigin = "Anonymous";
//         img.onload = () => { if (!cancelled) ctx.drawImage(img, (x - minX) * tileW, (y - minY) * tileH, tileW, tileH); done(); };
//         img.onerror = done;
//         img.src = urlTemplate.replace("{z}", zoom).replace("{x}", x).replace("{y}", y);
//       }
//     }
//     return () => { cancelled = true; };
//   }, [mapStyle, bounds]);

//   const reliefMat = useMemo(
//     () => new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.88, metalness: 0.0, side: THREE.DoubleSide }),
//     []
//   );

//   useEffect(() => {
//     const wantRelief = mapStyle === "relief" && !texture;
//     if (wantRelief) applyReliefColors(clonedScene);
//     clonedScene.traverse((child) => {
//       if (!child.isMesh) return;
//       child.raycast = THREE.Mesh.prototype.raycast;
//       if (!originalMaterialMap.current.has(child.uuid)) {
//         // Clone original GLB material and clamp high metalness so it never renders black without an envMap
//         const orig = child.material?.clone ? child.material.clone() : child.material;
//         if (orig) {
//           if (typeof orig.metalness === "number") orig.metalness = Math.min(orig.metalness, 0.08);
//           if (typeof orig.roughness === "number") orig.roughness = Math.max(orig.roughness, 0.75);
//           orig.side = THREE.DoubleSide;
//         }
//         originalMaterialMap.current.set(child.uuid, orig);
//       }
//       child.castShadow = false;
//       child.receiveShadow = false;
//       if (texture) {
//         child.material = new THREE.MeshStandardMaterial({
//           map: texture,
//           emissiveMap: texture,
//           emissive: new THREE.Color("#ffffff"),
//           emissiveIntensity: night ? 0.16 : 0.28,
//           roughness: 0.94,
//           metalness: 0.0,
//           side: THREE.DoubleSide,
//         });
//         if (!child.geometry.attributes.uv) {
//           const pos = child.geometry.attributes.position;
//           const uvs = new Float32Array(pos.count * 2);
//           child.geometry.computeBoundingBox();
//           const bb = child.geometry.boundingBox;
//           const sx = bb.max.x - bb.min.x || 1;
//           const sz = bb.max.z - bb.min.z || 1;
//           for (let i = 0; i < pos.count; i++) {
//             uvs[i * 2] = (pos.getX(i) - bb.min.x) / sx;
//             uvs[i * 2 + 1] = 1 - (pos.getZ(i) - bb.min.z) / sz;
//           }
//           child.geometry.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
//         }
//       } else if (wantRelief) {
//         child.material = reliefMat;
//       } else {
//         child.material = originalMaterialMap.current.get(child.uuid);
//       }
//       child.material.needsUpdate = true;
//     });
//   }, [texture, clonedScene, mapStyle, reliefMat, night]);

//   return <primitive object={clonedScene} onClick={onTerrainClick} />;
// }

// /* ── Cursor readout (terrain only) ── */
// function CursorReadout({ root, bounds, onMove }) {
//   const { camera, gl } = useThree();
//   useEffect(() => {
//     if (!root) return;
//     const el = gl.domElement;
//     const rc = new THREE.Raycaster();
//     const ndc = new THREE.Vector2();
//     let raf = 0, last = null;
//     const run = () => {
//       raf = 0;
//       if (!last) return;
//       const rect = el.getBoundingClientRect();
//       ndc.set(((last.clientX - rect.left) / rect.width) * 2 - 1, -((last.clientY - rect.top) / rect.height) * 2 + 1);
//       rc.setFromCamera(ndc, camera);
//       const hit = rc.intersectObject(root, true)[0];
//       if (!hit) { onMove(null); return; }
//       const ll = unproject(bounds, hit.point.x, hit.point.z);
//       onMove({ ...ll, alt: elevationAt(ll.lat, ll.lng) });
//     };
//     const handleMove = (e) => { last = e; if (!raf) raf = requestAnimationFrame(run); };
//     const handleLeave = () => { last = null; onMove(null); };
//     el.addEventListener("pointermove", handleMove);
//     el.addEventListener("pointerleave", handleLeave);
//     return () => { el.removeEventListener("pointermove", handleMove); el.removeEventListener("pointerleave", handleLeave); if (raf) cancelAnimationFrame(raf); };
//   }, [root, bounds, camera, gl, onMove]);
//   return null;
// }

// /* ── Drag controller: move waypoints / start / end over the terrain ── */
// function DragController({ dragging, setDragging, root, bounds, controlsRef, onDrag }) {
//   const { camera, gl } = useThree();
//   useEffect(() => {
//     if (!dragging || !root) return;
//     const el = gl.domElement;
//     const rc = new THREE.Raycaster();
//     const ndc = new THREE.Vector2();
//     const prevEnabled = controlsRef.current?.enabled;
//     if (controlsRef.current) controlsRef.current.enabled = false;
//     document.body.style.cursor = "grabbing";
//     let raf = 0, last = null;
//     const run = () => {
//       raf = 0;
//       if (!last) return;
//       const rect = el.getBoundingClientRect();
//       ndc.set(((last.clientX - rect.left) / rect.width) * 2 - 1, -((last.clientY - rect.top) / rect.height) * 2 + 1);
//       rc.setFromCamera(ndc, camera);
//       const hit = rc.intersectObject(root, true)[0];
//       if (!hit) return;
//       const ll = unproject(bounds, hit.point.x, hit.point.z);
//       if (inBounds(bounds, ll)) onDrag(dragging, { lat: +ll.lat.toFixed(6), lng: +ll.lng.toFixed(6) });
//     };
//     const move = (e) => { last = e; if (!raf) raf = requestAnimationFrame(run); };
//     const up = () => setDragging(null);
//     window.addEventListener("pointermove", move);
//     window.addEventListener("pointerup", up);
//     return () => {
//       window.removeEventListener("pointermove", move);
//       window.removeEventListener("pointerup", up);
//       if (raf) cancelAnimationFrame(raf);
//       document.body.style.cursor = "";
//       if (controlsRef.current) controlsRef.current.enabled = prevEnabled ?? true;
//     };
//   }, [dragging, root, bounds, camera, gl, controlsRef, onDrag, setDragging]);
//   return null;
// }

// /* ── Quadcopter model ── */
// const Quad = forwardRef(function Quad({ crashed, playing, size = 0.15 }, ref) {
//   const rotors = useRef([]);
//   const strobe = useRef();
//   const cone = useRef();
//   useEffect(() => { if (ref?.current) ref.current.rotation.order = "YXZ"; }, [ref]);
//   useFrame(({ clock }, dt) => {
//     if (!crashed) rotors.current.forEach((r) => r && (r.rotation.y += dt * (playing ? 60 : 22)));
//     if (strobe.current) strobe.current.visible = !crashed && Math.floor(clock.elapsedTime * 2.2) % 2 === 0;
//     if (cone.current) {
//       const agl = ref?.current?.userData?.agl;
//       const h = Math.max(0.2, Math.min(60, (agl != null ? agl : size * 1.8) / size));
//       cone.current.scale.set(h * 0.32, h, h * 0.32);
//       cone.current.position.y = -h / 2;
//     }
//   });
//   const arms = [[0.33, 0.33], [-0.33, 0.33], [0.33, -0.33], [-0.33, -0.33]];
//   return (
//     <group ref={ref}>
//       <group scale={size}>
//         <mesh><boxGeometry args={[0.34, 0.1, 0.42]} /><meshStandardMaterial color="#1e293b" metalness={0.7} roughness={0.3} /></mesh>
//         <mesh position={[0, 0.06, 0.04]}><sphereGeometry args={[0.12, 16, 8, 0, Math.PI * 2, 0, Math.PI / 2]} /><meshStandardMaterial color="#0ea5e9" emissive="#0ea5e9" emissiveIntensity={0.6} metalness={0.4} roughness={0.2} /></mesh>
//         <mesh position={[0, -0.07, 0.2]}><sphereGeometry args={[0.05, 12, 12]} /><meshStandardMaterial color="#0f172a" emissive="#38bdf8" emissiveIntensity={0.4} /></mesh>
//         <mesh rotation={[0, Math.PI / 4, 0]}><boxGeometry args={[0.95, 0.035, 0.05]} /><meshStandardMaterial color="#334155" metalness={0.5} /></mesh>
//         <mesh rotation={[0, -Math.PI / 4, 0]}><boxGeometry args={[0.95, 0.035, 0.05]} /><meshStandardMaterial color="#334155" metalness={0.5} /></mesh>
//         {arms.map(([x, z], i) => (
//           <group key={i} position={[x, 0.05, z]}>
//             <mesh><cylinderGeometry args={[0.035, 0.035, 0.06, 10]} /><meshStandardMaterial color="#0f172a" /></mesh>
//             <mesh ref={(el) => (rotors.current[i] = el)} position={[0, 0.035, 0]}>
//               <cylinderGeometry args={[0.19, 0.19, 0.006, 24]} />
//               <meshBasicMaterial color="#cbd5e1" transparent opacity={crashed ? 0.6 : 0.22} />
//             </mesh>
//           </group>
//         ))}
//         <mesh position={[-0.33, 0.02, 0.36]}><sphereGeometry args={[0.03, 8, 8]} /><meshBasicMaterial color="#ef4444" /></mesh>
//         <mesh position={[0.33, 0.02, 0.36]}><sphereGeometry args={[0.03, 8, 8]} /><meshBasicMaterial color="#22c55e" /></mesh>
//         <mesh ref={strobe} position={[0, 0.13, -0.1]}><sphereGeometry args={[0.035, 8, 8]} /><meshBasicMaterial color="#ffffff" /></mesh>
//         {!crashed && (
//           <mesh ref={cone} position={[0, -0.9, 0]}>
//             <coneGeometry args={[1, 1, 28, 1, true]} />
//             <meshBasicMaterial color="#38bdf8" transparent opacity={0.05} side={THREE.DoubleSide} depthWrite={false} />
//           </mesh>
//         )}
//       </group>
//       <pointLight color={crashed ? "#ef4444" : "#38bdf8"} intensity={0.8} distance={size * 6} />
//     </group>
//   );
// });

// function trackAt(track, d) {
//   if (d <= track[0].d) return track[0].p.clone();
//   const last = track[track.length - 1];
//   if (d >= last.d) return last.p.clone();
//   let lo = 0, hi = track.length - 1;
//   while (hi - lo > 1) { const m = (lo + hi) >> 1; if (track[m].d < d) lo = m; else hi = m; }
//   const a = track[lo], b = track[hi];
//   return a.p.clone().lerp(b.p, (d - a.d) / (b.d - a.d || 1));
// }

// function trackGroundAt(track, d) {
//   if (d <= track[0].d) return track[0].gy ?? track[0].p.y;
//   const last = track[track.length - 1];
//   if (d >= last.d) return last.gy ?? last.p.y;
//   let lo = 0, hi = track.length - 1;
//   while (hi - lo > 1) { const m = (lo + hi) >> 1; if (track[m].d < d) lo = m; else hi = m; }
//   const a = track[lo], b = track[hi], k = (d - a.d) / (b.d - a.d || 1);
//   return (a.gy ?? a.p.y) + ((b.gy ?? b.p.y) - (a.gy ?? a.p.y)) * k;
// }

// function DroneRig({ droneRef, track, simFrac, playing, crashed, strikePos }) {
//   const yaw = useRef(0);
//   const placed = useRef(false);
//   useFrame(() => {
//     const g = droneRef.current;
//     if (!g) return;
//     if (crashed && strikePos) {
//       g.userData.agl = 0;
//       g.position.lerp(strikePos, 0.2);
//       g.rotation.x = THREE.MathUtils.lerp(g.rotation.x, 1.05, 0.08);
//       g.rotation.z = THREE.MathUtils.lerp(g.rotation.z, 0.7, 0.08);
//       return;
//     }
//     if (!track || track.length < 2) return;
//     const total = track[track.length - 1].d;
//     const d = Math.max(0, Math.min(1, simFrac)) * total;
//     const p = trackAt(track, d);
//     const ahead = trackAt(track, Math.min(total, d + Math.max(30, total * 0.01)));
//     if (!placed.current) { g.position.copy(p); placed.current = true; } else g.position.lerp(p, 0.25);
//     g.userData.agl = Math.max(0, g.position.y - trackGroundAt(track, d));
//     const dx = ahead.x - p.x, dz = ahead.z - p.z;
//     if (dx * dx + dz * dz > 1e-8) yaw.current = lerpAngle(yaw.current, Math.atan2(dx, dz), 0.12);
//     g.rotation.y = yaw.current;
//     g.rotation.x = THREE.MathUtils.lerp(g.rotation.x, playing ? 0.2 : 0, 0.1);
//     g.rotation.z = THREE.MathUtils.lerp(g.rotation.z, 0, 0.1);
//   });
//   return null;
// }

// function CameraRig({ mode, droneRef, controlsRef, center, size, s = 0.15 }) {
//   const { camera } = useThree();
//   const look = useRef(new V3());
//   useEffect(() => {
//     const c = controlsRef.current;
//     if (c) c.enabled = mode === "orbit";
//     camera.fov = mode === "fpv" ? 78 : 50;
//     camera.updateProjectionMatrix();
//     if (mode === "orbit" && c) { c.target.copy(droneRef.current?.position || center); c.update(); }
//     if (droneRef.current) look.current.copy(droneRef.current.position);
//   }, [mode, camera, controlsRef, droneRef, center]);
//   useFrame(() => {
//     const g = droneRef.current;
//     if (mode === "orbit") return;
//     if (mode === "top") {
//       camera.position.lerp(new V3(center.x, size * 1.15, center.z + 0.01), 0.06);
//       look.current.lerp(center, 0.1);
//       camera.lookAt(look.current);
//       return;
//     }
//     if (!g) return;
//     const yaw = g.rotation.y;
//     const fwd = new V3(Math.sin(yaw), 0, Math.cos(yaw));
//     if (mode === "chase") {
//       camera.position.lerp(g.position.clone().addScaledVector(fwd, -s * 9).add(new V3(0, s * 3.5, 0)), 0.08);
//       look.current.lerp(g.position.clone().addScaledVector(fwd, s * 6), 0.15);
//     } else if (mode === "fpv") {
//       camera.position.lerp(g.position.clone().addScaledVector(fwd, s * 0.6).add(new V3(0, s * 0.05, 0)), 0.5);
//       look.current.lerp(g.position.clone().addScaledVector(fwd, s * 20).add(new V3(0, -s * 3, 0)), 0.2);
//     }
//     camera.lookAt(look.current);
//   });
//   return null;
// }

// /* ── Crash effect ── */
// function Explosion({ position, size = 0.15 }) {
//   const flash = useRef();
//   const smoke = useRef();
//   const meshes = useRef([]);
//   const t = useRef(0);
//   const parts = useMemo(() => Array.from({ length: 40 }, () => ({
//     v: new V3((Math.random() - 0.5) * 2.4, Math.random() * 2.2 + 0.4, (Math.random() - 0.5) * 2.4),
//     s: 0.025 + Math.random() * 0.05,
//     c: Math.random() < 0.5 ? "#f97316" : Math.random() < 0.5 ? "#ef4444" : "#fde047",
//   })), []);
//   useFrame((_, dt) => {
//     t.current += dt;
//     const T = t.current;
//     meshes.current.forEach((m, i) => {
//       if (!m) return;
//       const p = parts[i];
//       m.position.set(p.v.x * T, Math.max(-0.05, p.v.y * T - 1.8 * T * T), p.v.z * T);
//       m.material.opacity = Math.max(0, 1 - T / 1.8);
//     });
//     if (flash.current) { flash.current.scale.setScalar(0.2 + T * 2.6); flash.current.material.opacity = Math.max(0, 0.9 - T * 1.1); }
//     if (smoke.current) {
//       smoke.current.position.y = 0.3 + T * 0.25;
//       smoke.current.scale.setScalar(0.4 + Math.min(T, 6) * 0.25);
//       smoke.current.material.opacity = 0.35 * Math.min(1, T) * Math.max(0.15, 1 - T / 12);
//     }
//   });
//   return (
//     <group position={position} scale={size * 2.2}>
//       <mesh ref={flash}><sphereGeometry args={[0.3, 24, 16]} /><meshBasicMaterial color="#fb923c" transparent opacity={0.9} depthWrite={false} /></mesh>
//       {parts.map((p, i) => (
//         <mesh key={i} ref={(el) => (meshes.current[i] = el)}><sphereGeometry args={[p.s, 6, 6]} /><meshBasicMaterial color={p.c} transparent /></mesh>
//       ))}
//       <mesh ref={smoke}><sphereGeometry args={[0.6, 16, 12]} /><meshBasicMaterial color="#1f2937" transparent opacity={0} depthWrite={false} /></mesh>
//       <pointLight color="#f97316" intensity={4} distance={size * 14} />
//     </group>
//   );
// }

// function PulseRing({ position, color = "#ef4444", r = 0.35 }) {
//   const ref = useRef();
//   useFrame(({ clock }) => {
//     if (!ref.current) return;
//     const k = (clock.elapsedTime * 0.9) % 1;
//     ref.current.scale.setScalar(0.6 + k * 1.6);
//     ref.current.material.opacity = 0.8 * (1 - k);
//   });
//   return (
//     <mesh ref={ref} position={position} rotation={[-Math.PI / 2, 0, 0]}>
//       <ringGeometry args={[r * 0.8, r, 40]} />
//       <meshBasicMaterial color={color} transparent side={THREE.DoubleSide} depthWrite={false} />
//     </mesh>
//   );
// }

// /* ── Terrain-data coverage border (glowing fence) ── */
// function CoverageBorder({ bounds, sampleY, showLabels }) {
//   const wallRef = useRef();
//   const geo = useMemo(() => {
//     const per = 48, inset = 0.002;
//     const w = bounds.west + (bounds.east - bounds.west) * inset, e = bounds.east - (bounds.east - bounds.west) * inset;
//     const s = bounds.south + (bounds.north - bounds.south) * inset, n = bounds.north - (bounds.north - bounds.south) * inset;
//     const corners = [[n, w], [n, e], [s, e], [s, w], [n, w]];
//     const pts = [];
//     for (let c = 0; c < 4; c++) {
//       const [la0, lo0] = corners[c], [la1, lo1] = corners[c + 1];
//       for (let i = 0; i < per; i++) {
//         const t = i / per;
//         const { x, z } = project(bounds, la0 + (la1 - la0) * t, lo0 + (lo1 - lo0) * t);
//         pts.push(new V3(x, (sampleY(x, z) ?? 0) + 0.03, z));
//       }
//     }
//     pts.push(pts[0].clone());
//     const H = bounds.size * 0.035;
//     const pos = [];
//     for (let i = 0; i < pts.length - 1; i++) {
//       const a = pts[i], b = pts[i + 1];
//       pos.push(a.x, a.y, a.z, b.x, b.y, b.z, b.x, b.y + H, b.z, a.x, a.y, a.z, b.x, b.y + H, b.z, a.x, a.y + H, a.z);
//     }
//     const g = new THREE.BufferGeometry();
//     g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
//     return { pts, wall: g, H, corners: corners.slice(0, 4).map(([la, lo]) => ({ la, lo, ...project(bounds, la, lo) })) };
//   }, [bounds, sampleY]);
//   useFrame(({ clock }) => { if (wallRef.current) wallRef.current.material.opacity = 0.07 + Math.sin(clock.elapsedTime * 1.6) * 0.035; });
//   return (
//     <group>
//       <Line points={geo.pts} color="#22d3ee" lineWidth={2.5} />
//       <Line points={geo.pts.map((p) => [p.x, p.y + geo.H, p.z])} color="#22d3ee" lineWidth={1} transparent opacity={0.35} />
//       <mesh ref={wallRef} geometry={geo.wall}>
//         <meshBasicMaterial color="#22d3ee" transparent opacity={0.1} side={THREE.DoubleSide} depthWrite={false} />
//       </mesh>
//       {showLabels && geo.corners.map((c, i) => (
//         <Html key={i} position={[c.x, (sampleY(c.x, c.z) ?? 0) + geo.H + 0.15, c.z]} center zIndexRange={[10, 0]} style={{ pointerEvents: "none" }}>
//           <div className="text-[9px] font-mono text-cyan-300 bg-black/60 px-1.5 py-0.5 rounded border border-cyan-400/30 whitespace-nowrap">
//             {c.la.toFixed(2)}°N {c.lo.toFixed(2)}°E
//           </div>
//         </Html>
//       ))}
//     </group>
//   );
// }

// function CruisePlane({ bounds, y, amsl, showLabels, hx = 1 }) {
//   const grid = useMemo(() => {
//     const g = new THREE.GridHelper(bounds.size, 40, "#22d3ee", "#22d3ee");
//     g.material.transparent = true;
//     g.material.opacity = 0.12;
//     g.material.depthWrite = false;
//     return g;
//   }, [bounds.size]);
//   return (
//     <group position={[0, y, 0]}>
//       <mesh rotation={[-Math.PI / 2, 0, 0]}>
//         <planeGeometry args={[bounds.size, bounds.size]} />
//         <meshBasicMaterial color="#22d3ee" transparent opacity={0.06} side={THREE.DoubleSide} depthWrite={false} />
//       </mesh>
//       <primitive object={grid} />
//       {showLabels && (
//         <Html position={[-bounds.size / 2, 0.05, -bounds.size / 2]} zIndexRange={[10, 0]} style={{ pointerEvents: "none" }}>
//           <div className="text-[9px] font-mono text-cyan-200 bg-black/60 px-2 py-0.5 rounded border border-cyan-400/30 whitespace-nowrap">
//             CRUISE PLANE · {fmtM(amsl)} AMSL (true scale) — peaks through it = collision risk{hx > 1 ? ` · drone heights drawn ×${hx}` : ""}
//           </div>
//         </Html>
//       )}
//     </group>
//   );
// }

// /* ── Waypoint marker (draggable) ── */
// function WaypointMarker({ position, groundY, label, sub, color, draggable, onGrab, showLabel, danger, size }) {
//   const [hover, setHover] = useState(false);
//   return (
//     <group>
//       <Line points={[position, [position[0], groundY, position[2]]]} color={color} lineWidth={1} dashed dashSize={size * 0.25} gapSize={size * 0.2} transparent opacity={0.6} />
//       <mesh position={[position[0], groundY + 0.01, position[2]]} rotation={[-Math.PI / 2, 0, 0]}>
//         <ringGeometry args={[size * 0.25, size * 0.38, 24]} /><meshBasicMaterial color={color} transparent opacity={0.6} side={THREE.DoubleSide} />
//       </mesh>
//       <mesh position={position}>
//         <sphereGeometry args={[size * (hover ? 0.42 : 0.3), 18, 18]} />
//         <meshStandardMaterial color={color} emissive={color} emissiveIntensity={hover ? 1.2 : 0.7} />
//       </mesh>
//       {hover && draggable && (
//         <mesh position={position}>
//           <sphereGeometry args={[size * 0.75, 20, 20]} />
//           <meshBasicMaterial color="#ffffff" transparent opacity={0.12} depthWrite={false} />
//         </mesh>
//       )}
//       <mesh position={position}
//         onPointerDown={draggable ? (e) => { e.stopPropagation(); onGrab(); } : undefined}
//         onPointerOver={(e) => { e.stopPropagation(); setHover(true); document.body.style.cursor = draggable ? "grab" : "pointer"; }}
//         onPointerOut={() => { setHover(false); document.body.style.cursor = ""; }}>
//         <sphereGeometry args={[size * 0.95, 12, 12]} />
//         <meshBasicMaterial transparent opacity={0} depthWrite={false} />
//       </mesh>
//       {(showLabel || hover) && (
//         <Html position={[position[0], position[1] + size * 0.9, position[2]]} center zIndexRange={[20, 0]} style={{ pointerEvents: "none" }}>
//           <div className={`text-[8px] leading-none font-mono px-1 py-0.5 rounded whitespace-nowrap border ${danger ? "bg-red-950/80 border-red-500/60 text-red-200" : "bg-black/60 border-white/10 text-white"}`}>
//             <b style={{ color }}>{label}</b>{(hover || danger) && <span className="text-slate-300"> {sub}</span>}
//           </div>
//         </Html>
//       )}
//     </group>
//   );
// }

// function DemoFlyover() {
//   const ref = useRef();
//   useFrame(({ clock }) => {
//     const t = clock.getElapsedTime();
//     if (!ref.current) return;
//     ref.current.position.set(Math.sin(t * 0.4) * 6, 4.2 + Math.sin(t * 1.2) * 0.3, Math.cos(t * 0.4) * 6);
//     ref.current.rotation.y = -t * 0.4 + Math.PI / 2;
//   });
//   return <Quad ref={ref} playing crashed={false} size={0.6} />;
// }

// /* ═══ Scene ═══ */
// function MissionScene({ bounds, hasHeightmap, path, analysis, simFrac, playing, crashed, altitudeM, night, mapStyle, cameraMode,
//   showPlane, showBorder, showLabels, addMode, onAddPoint, onMovePoint, onMoveStart, onMoveEnd, onCursor, autoRotate, sizeMul = 1, heightMul = "auto", onHx }) {
//   const [root, setRoot] = useState(null);
//   const [dragging, setDragging] = useState(null);
//   const controlsRef = useRef();
//   const droneRef = useRef();

//   const sampleY = useMemo(() => (root ? makeGroundSampler(root) : null), [root]);
//   const fit = useMemo(() => (sampleY ? fitVertical(bounds, sampleY, hasHeightmap) : null), [sampleY, bounds, hasHeightmap]);
//   const useAnalysis = !!(fit?.fitted && analysis?.available && analysis.samples.length > 1);

//   const fitY = (m) => fit.a * m + fit.b;
//   const meshY = (lat, lng) => { const { x, z } = project(bounds, lat, lng); return sampleY ? sampleY(x, z) : null; };

//   const raw = useMemo(() => {
//     if (!fit || !sampleY || path.length < 2) return null;
//     const out = [];
//     if (useAnalysis) {
//       const all = analysis.samples;
//       const step = Math.max(1, Math.ceil(all.length / 320));
//       all.forEach((p, i) => {
//         if (i % step !== 0 && i !== all.length - 1) return;
//         const { x, z } = project(bounds, p.lat, p.lng);
//         const gy = sampleY(x, z) ?? (p.ground != null ? fitY(p.ground) : 0);
//         const clear = p.clear ?? null;
//         out.push({ d: p.d, x, z, gy, clear, ramp: p.inRamp });
//       });
//     } else {
//       let cum = 0;
//       for (let i = 0; i < path.length - 1; i++) {
//         const A = path[i], B = path[i + 1];
//         const L = Math.hypot((B.lat - A.lat) * 111320, (B.lng - A.lng) * 111320 * Math.cos((A.lat * Math.PI) / 180));
//         for (let j = i === 0 ? 0 : 1; j <= 24; j++) {
//           const tt = j / 24;
//           const lat = A.lat + (B.lat - A.lat) * tt, lng = A.lng + (B.lng - A.lng) * tt;
//           const { x, z } = project(bounds, lat, lng);
//           const altA = A.id === "START" ? 0 : A.alt ?? altitudeM, altB = B.id === "END" ? 0 : B.alt ?? altitudeM;
//           out.push({ d: cum + L * tt, x, z, gy: sampleY(x, z) ?? 0, clear: altA + (altB - altA) * tt, ramp: false });
//         }
//         cum += L;
//       }
//     }
//     return out.length > 1 ? out : null;
//     // eslint-disable-next-line react-hooks/exhaustive-deps
//   }, [fit, sampleY, useAnalysis, analysis, path, bounds, altitudeM]);

//   const { center, span } = useMemo(() => {
//     if (raw) {
//       let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity, ys = 0;
//       raw.forEach((r) => { x0 = Math.min(x0, r.x); x1 = Math.max(x1, r.x); z0 = Math.min(z0, r.z); z1 = Math.max(z1, r.z); ys += r.gy; });
//       return { center: new V3((x0 + x1) / 2, ys / raw.length, (z0 + z1) / 2), span: Math.hypot(x1 - x0, z1 - z0) };
//     }
//     return { center: new V3(0, 0, 0), span: bounds.size * 0.5 };
//   }, [raw, bounds.size]);
//   const S = Math.min(0.3, Math.max(0.025, span * 0.011)) * sizeMul;

//   const hx = useMemo(() => {
//     if (heightMul !== "auto") return heightMul;
//     if (!raw || !fit) return 1;
//     const c = raw.filter((r) => r.clear != null && r.clear > 0 && !r.ramp).map((r) => r.clear).sort((p, q) => p - q);
//     if (!c.length) return 1;
//     const med = c[Math.floor(c.length / 2)];
//     return Math.min(25, Math.max(1, Math.ceil((S * 4) / (med * fit.a))));
//   }, [heightMul, raw, fit, S]);
//   useEffect(() => { onHx?.(hx); }, [hx, onHx]);

//   const minOff = S * 0.6;
//   const lift = (gy, clear) => (clear == null ? gy + minOff : clear <= 0 ? gy + S * 0.15 : gy + Math.max(clear * fit.a * hx, minOff));

//   const route = useMemo(() => {
//     if (!raw) return null;
//     const pts = raw.map((r) => [r.x, lift(r.gy, r.clear), r.z]);
//     const colors = raw.map((r) => new THREE.Color(
//       r.clear == null ? CLEAR_COLORS.none : r.clear < 0 ? CLEAR_COLORS.hit : useAnalysis && r.clear < analysis.minClearM ? CLEAR_COLORS.low : CLEAR_COLORS.ok));
//     const ground = raw.map((r) => [r.x, r.gy + S * 0.05, r.z]);
//     const track = raw.map((r, i) => ({ d: r.d, p: new V3(...pts[i]), gy: r.gy }));
//     return { pts, colors, ground, track };
//     // eslint-disable-next-line react-hooks/exhaustive-deps
//   }, [raw, hx, S, useAnalysis, analysis]);

//   const strikePos = useMemo(() => {
//     if (!useAnalysis || !analysis.strike || !fit) return null;
//     const { x, z } = project(bounds, analysis.strike.lat, analysis.strike.lng);
//     const gy = meshY(analysis.strike.lat, analysis.strike.lng) ?? fitY(analysis.strike.ground);
//     return new V3(x, gy + S * 0.1, z);
//     // eslint-disable-next-line react-hooks/exhaustive-deps
//   }, [useAnalysis, analysis, fit, sampleY, S]);

//   const markers = useMemo(() => {
//     if (!fit) return [];
//     return path.map((p, i) => {
//       const info = useAnalysis ? analysis.points.find((q) => q.index === i) : null;
//       const { x, z } = project(bounds, p.lat, p.lng);
//       const gy = meshY(p.lat, p.lng) ?? (info?.ground != null ? fitY(info.ground) : 0);
//       const clear = useAnalysis ? info?.clear ?? null : p.alt ?? altitudeM;
//       const isEnd = p.id === "START" || p.id === "END";
//       return { p, i, pos: [x, isEnd ? gy : lift(gy, clear), z], gy, clear: useAnalysis ? clear : null };
//     });
//     // eslint-disable-next-line react-hooks/exhaustive-deps
//   }, [fit, path, useAnalysis, analysis, bounds, sampleY, hx, S, altitudeM]);

//   const framed = useRef(false);
//   const { camera } = useThree();
//   useEffect(() => {
//     if (!route || framed.current || cameraMode !== "orbit") return;
//     framed.current = true;
//     const b = new THREE.Box3(); route.track.forEach((t) => b.expandByPoint(t.p));
//     const spanLen = Math.max(2, b.getSize(new V3()).length());
//     camera.position.set(center.x + spanLen * 0.7, center.y + spanLen * 0.8, center.z + spanLen * 0.7);
//     controlsRef.current?.target.copy(center);
//     controlsRef.current?.update();
//   }, [route, center, camera, cameraMode]);

//   const onDrag = (target, ll) => {
//     if (target.type === "wp") onMovePoint?.(target.uid, ll);
//     else if (target.type === "start") onMoveStart?.(ll);
//     else if (target.type === "end") onMoveEnd?.(ll);
//   };
//   const onTerrainClick = (e) => {
//     if (!addMode || e.delta > 5) return;
//     e.stopPropagation();
//     const ll = unproject(bounds, e.point.x, e.point.z);
//     if (inBounds(bounds, ll)) onAddPoint?.({ lat: +ll.lat.toFixed(6), lng: +ll.lng.toFixed(6) });
//   };

//   const hasRoute = !!route;
//   const cruiseY = useAnalysis && analysis.cruisePlaneAMSL != null ? fit.a * analysis.cruisePlaneAMSL + fit.b : null;

//   return (
//     <>
//       <TerrainMesh mapStyle={mapStyle} bounds={bounds} night={night} onReady={setRoot} onTerrainClick={onTerrainClick} />
//       {root && <CursorReadout root={root} bounds={bounds} onMove={onCursor} />}
//       {sampleY && showBorder && <CoverageBorder bounds={bounds} sampleY={sampleY} showLabels={showLabels} />}
//       {showPlane && cruiseY != null && <CruisePlane bounds={bounds} y={cruiseY} amsl={analysis.cruisePlaneAMSL} showLabels={showLabels} hx={hx} />}

//       {route && (
//         <>
//           {route.ground.length > 1 && <Line points={route.ground} color="#94a3b8" lineWidth={1} dashed dashSize={0.1} gapSize={0.08} transparent opacity={0.5} />}
//           <Line points={route.pts} vertexColors={route.colors} lineWidth={2.5} />
//           <Line points={route.pts} vertexColors={route.colors} lineWidth={7} transparent opacity={0.12} />
//         </>
//       )}

//       {markers.map(({ p, i, pos, gy, clear }) => {
//         if (p.id === "START" || p.id === "END") {
//           const isStart = p.id === "START";
//           const c = isStart ? "#22c55e" : "#38bdf8";
//           return (
//             <group key={p.id}>
//               <mesh position={[pos[0], gy + S * 0.06, pos[2]]}>
//                 <cylinderGeometry args={[S * 0.55, S * 0.55, S * 0.12, 32]} />
//                 <meshStandardMaterial color={c} emissive={c} emissiveIntensity={0.8} />
//               </mesh>
//               <mesh position={[pos[0], gy + S * 0.4, pos[2]]}
//                 onPointerDown={(e) => { e.stopPropagation(); setDragging({ type: isStart ? "start" : "end" }); }}
//                 onPointerOver={() => (document.body.style.cursor = "grab")} onPointerOut={() => (document.body.style.cursor = "")}>
//                 <cylinderGeometry args={[S * 1.2, S * 1.2, S * 0.9, 16]} />
//                 <meshBasicMaterial transparent opacity={0} depthWrite={false} />
//               </mesh>
//               <PulseRing position={[pos[0], gy + S * 0.1, pos[2]]} color={c} r={S * 0.8} />
//               {showLabels && (
//                 <Html position={[pos[0], gy + S * 1.2, pos[2]]} center zIndexRange={[20, 0]} style={{ pointerEvents: "none" }}>
//                   <div className="text-[8px] leading-none font-mono px-1 py-0.5 rounded bg-black/60 border whitespace-nowrap" style={{ borderColor: `${c}80`, color: c }}>
//                     {isStart ? "S" : "E"} {useAnalysis && <span className="text-white">{fmtM(isStart ? analysis.launchElev : analysis.endGround)}</span>}
//                   </div>
//                 </Html>
//               )}
//             </group>
//           );
//         }
//         const isDetour = p.source === "detour" && p.uid == null;
//         const danger = clear != null && clear < 0;
//         const color = danger ? "#ef4444" : isDetour ? "#f59e0b" : p.locked ? "#22c55e" : "#4ade80";
//         const why = p.why ? ` · ${p.why.length > 70 ? p.why.slice(0, 68) + "…" : p.why}` : "";
//         const sub = `${p.alt} m${clear != null ? ` · ${clear < 0 ? "✕ below terrain" : `clr ${Math.round(clear)} m`}` : ""}${why}`;
//         return (
//           <WaypointMarker key={p.uid != null ? `u${p.uid}` : `${p.id}-${i}`} position={pos} groundY={gy} label={p.id} sub={sub} color={color}
//             draggable={p.uid != null} onGrab={() => setDragging({ type: "wp", uid: p.uid })} showLabel={showLabels} danger={danger} size={S} />
//         );
//       })}

//       {strikePos && (
//         <>
//           <PulseRing position={[strikePos.x, strikePos.y + S * 0.1, strikePos.z]} r={S * 1.2} />
//           {showLabels && (
//             <Html position={[strikePos.x, strikePos.y + S * 2.2, strikePos.z]} center zIndexRange={[30, 0]} style={{ pointerEvents: "none" }}>
//               <div className="text-[9px] leading-tight font-mono px-1.5 py-0.5 rounded bg-red-950/85 border border-red-500/70 text-red-100 whitespace-nowrap shadow-lg">
//                 <b className="text-red-400">⚠ TERRAIN IMPACT</b> {analysis.strike.from}→{analysis.strike.to}<br />
//                 ridge {fmtM(analysis.strike.ridge)} · contact {fmtM(analysis.strike.flight)}
//               </div>
//             </Html>
//           )}
//         </>
//       )}
//       {crashed && strikePos && <Explosion key={`${strikePos.x}-${strikePos.z}`} position={strikePos} size={S} />}

//       {hasRoute ? (
//         <>
//           <Quad ref={droneRef} crashed={crashed} playing={playing} size={S * 1.1} />
//           <DroneRig droneRef={droneRef} track={route.track} simFrac={simFrac} playing={playing} crashed={crashed} strikePos={strikePos} />
//         </>
//       ) : (
//         <DemoFlyover />
//       )}

//       {root && dragging && <DragController dragging={dragging} setDragging={setDragging} root={root} bounds={bounds} controlsRef={controlsRef} onDrag={onDrag} />}
//       <CameraRig mode={hasRoute ? cameraMode : "orbit"} droneRef={droneRef} controlsRef={controlsRef} center={center} size={bounds.size} s={S} />
//       <OrbitControls ref={controlsRef} makeDefault enablePan autoRotate={autoRotate && !hasRoute} autoRotateSpeed={0.4}
//         minDistance={S * 4} maxDistance={45} maxPolarAngle={Math.PI / 2.05} />
//     </>
//   );
// }

// /* ═══ Public components ═══ */
// export function MissionTerrain3D({
//   path = [], analysis = null, simFrac = 0, playing = false, crashed = false, altitudeM = 400, night = false,
//   onMovePoint, onMoveStart, onMoveEnd, onAddPoint,
// }) {
//   const terrain = useTerrainData();
//   const [mapStyle, setMapStyle] = useState("relief");
//   const [brightness, setBrightness] = useState(1.35);
//   const [cameraMode, setCameraMode] = useState("orbit");
//   const [showPlane, setShowPlane] = useState(true);
//   const [showBorder, setShowBorder] = useState(true);
//   const [showLabels, setShowLabels] = useState(true);
//   const [sizeMul, setSizeMul] = useState(1);
//   const [heightMul, setHeightMul] = useState("auto");
//   const [hxShown, setHxShown] = useState(1);
//   const [addMode, setAddMode] = useState(false);
//   const [cursor, setCursor] = useState(null);
//   const hasMission = path.length >= 2;

//   if (!ENABLE_3D) return <div className="grid place-items-center h-full text-slate-500">3D view disabled</div>;

//   const cursorDiff = cursor && cursor.alt != null && analysis?.cruisePlaneAMSL != null ? analysis.cruisePlaneAMSL - cursor.alt : null;
//   const Btn = ({ on, onClick, children, title }) => (
//     <button onClick={onClick} title={title}
//       className={`px-2 py-1 rounded-md text-[10px] font-bold transition ${on ? "bg-accent text-slatebase" : "text-slate-300 hover:bg-white/10"}`}>{children}</button>
//   );

//   return (
//     <div className="w-full h-full relative bg-[#101c30] rounded-xl overflow-hidden">
//       {/* Toolbar */}
//       <div className="absolute top-3 left-3 z-10 flex flex-col gap-1.5 items-start">
//         <div className="glass rounded-lg p-1 flex gap-0.5 border border-white/10">
//           {[["relief", "Relief"], ["terrain", "Original"], ["street", "Street"], ["satellite", "Satellite"]].map(([s, l]) => (
//             <Btn key={s} on={mapStyle === s} onClick={() => setMapStyle(s)} title={s === "relief" ? "Height colours with hill shading" : undefined}>{l}</Btn>
//           ))}
//           <span className="flex items-center gap-1 px-1.5 text-[10px] text-slate-400" title="Brightness">
//             ☀<input type="range" min={0.8} max={2.6} step={0.05} value={brightness} onChange={(e) => setBrightness(parseFloat(e.target.value))} className="w-16 accent-green-500" aria-label="Brightness" />
//           </span>
//         </div>
//         {hasMission && (
//           <div className="glass rounded-lg p-1 flex gap-0.5 border border-white/10">
//             {[["orbit", "⟳ Orbit"], ["chase", "◎ Chase"], ["fpv", "◉ FPV"], ["top", "⊤ Top"]].map(([m, l]) => (
//               <Btn key={m} on={cameraMode === m} onClick={() => setCameraMode(m)} title={`${m} camera`}>{l}</Btn>
//             ))}
//           </div>
//         )}
//         <div className="glass rounded-lg p-1 flex gap-0.5 border border-white/10">
//           <Btn on={showBorder} onClick={() => setShowBorder((v) => !v)} title="Terrain data coverage border">▢ Border</Btn>
//           {hasMission && <Btn on={showPlane} onClick={() => setShowPlane((v) => !v)} title="Cruise altitude plane">▭ Plane</Btn>}
//           <Btn on={showLabels} onClick={() => setShowLabels((v) => !v)}>Aa Labels</Btn>
//           {hasMission && (
//             <span className="flex items-center gap-1 px-1.5 text-[10px] text-slate-400" title="Stretch flight height above the ground so it is visible. Terrain itself is not stretched; impacts still show.">
//               ↕
//               <select value={String(heightMul)} onChange={(e) => setHeightMul(e.target.value === "auto" ? "auto" : Number(e.target.value))}
//                 className="bg-transparent border border-white/10 rounded px-1 py-0.5 text-[10px] text-slate-200">
//                 <option value="auto" className="bg-slate-900">Auto ×{hxShown}</option>
//                 {[1, 2, 5, 10, 20].map((n) => <option key={n} value={n} className="bg-slate-900">{n === 1 ? "True scale" : `×${n}`}</option>)}
//               </select>
//             </span>
//           )}
//           {hasMission && (
//             <span className="flex items-center gap-1 px-1.5 text-[10px] text-slate-400" title="Drone & marker size">
//               ◦<input type="range" min={0.4} max={2} step={0.1} value={sizeMul} onChange={(e) => setSizeMul(parseFloat(e.target.value))} className="w-16 accent-green-500" aria-label="Marker size" />●
//             </span>
//           )}
//           {onAddPoint && <Btn on={addMode} onClick={() => setAddMode((v) => !v)} title="Click terrain to add a waypoint">+ Waypoint</Btn>}
//         </div>
//         {hasMission && cameraMode === "orbit" && (
//           <div className="text-[9px] text-slate-400 bg-black/50 rounded px-2 py-1">
//             Drag ● waypoints / S / E pads across the terrain{addMode ? " · click terrain to add" : ""}
//           </div>
//         )}
//       </div>

//       {/* Legend */}
//       {hasMission && analysis?.available && (
//         <div className="absolute bottom-16 left-3 z-10 glass rounded-lg px-2.5 py-2 border border-white/10 text-[9px] font-mono text-slate-300 space-y-0.5 pointer-events-none">
//           <div className="text-slate-400 font-bold mb-0.5">CLEARANCE</div>
//           <div><span style={{ color: CLEAR_COLORS.ok }}>━━</span> ≥ {analysis.minClearM} m</div>
//           <div><span style={{ color: CLEAR_COLORS.low }}>━━</span> &lt; {analysis.minClearM} m</div>
//           <div><span style={{ color: CLEAR_COLORS.hit }}>━━</span> terrain impact</div>
//           <div><span style={{ color: "#94a3b8" }}>┄┄</span> ground track</div>
//           {hxShown > 1 && <div className="text-amber-300 pt-0.5">↕ flight height drawn ×{hxShown} (not to scale)</div>}
//         </div>
//       )}

//       {/* Cursor readout */}
//       <div className="absolute bottom-16 right-3 z-10 pointer-events-none">
//         <div className="glass rounded-lg px-3 py-1.5 text-[10px] font-mono text-accent border border-accent/30 whitespace-nowrap">
//           {cursor
//             ? <>Lat {cursor.lat.toFixed(5)} · Lng {cursor.lng.toFixed(5)} · Elev {cursor.alt != null ? `${Math.round(cursor.alt)} m` : "—"}
//               {cursorDiff != null && <span style={{ color: cursorDiff < 0 ? "#ef4444" : "#94a3b8" }}> · {cursorDiff < 0 ? `${Math.round(-cursorDiff)} m ABOVE cruise` : `${Math.round(cursorDiff)} m below cruise`}</span>}</>
//             : terrain.ready ? "Move cursor over terrain" : "Loading terrain data…"}
//         </div>
//       </div>

//       {crashed && (
//         <div className="absolute top-3 left-1/2 -translate-x-1/2 z-10 pointer-events-none">
//           <div className="glass rounded-full px-3 py-1 border border-red-500/60 text-[10px] font-mono text-red-200 whitespace-nowrap">
//             <b className="text-red-400 animate-pulse">💥 TERRAIN IMPACT</b> · enable ⛰ Terrain bypass or raise altitude
//           </div>
//         </div>
//       )}

//       {!terrain.ready && <div className="absolute inset-0 z-10 grid place-items-center text-[12px] text-slate-400 pointer-events-none">Loading terrain…</div>}

//       <ErrorBoundary>
//         <Canvas camera={{ position: [12, 14, 12], fov: 50, near: 0.05 }}>
//           <Exposure value={brightness} />
//           <color attach="background" args={[night ? "#0d162e" : "#16253d"]} />
//           {/* Distant fog only so nearby mountains stay crisp and bright */}
//           <fog attach="fog" args={[night ? "#0d162e" : "#16253d", night ? 65 : 75, night ? 165 : 190]} />
//           {/* Strong sky + warm earth bounce fill so shaded slopes never go black */}
//           <hemisphereLight args={[night ? "#a5c4ff" : "#f0f9ff", night ? "#374166" : "#7a7262", night ? 1.05 : 1.35]} />
//           <ambientLight intensity={night ? 0.65 : 0.9} color={night ? "#bfd4ff" : "#ffffff"} />
//           {/* NW key sun / moonlight for crisp 3D hill-shading */}
//           <directionalLight position={[-12, 18, -8]} intensity={night ? 1.75 : 2.6} color={night ? "#dbeafe" : "#fff9ed"} />
//           {/* Opposing SE fill light so back-facing slopes remain clearly visible */}
//           <directionalLight position={[14, 12, 14]} intensity={night ? 0.75 : 1.1} color={night ? "#93c5fd" : "#dbeafe"} />
//           <Suspense fallback={null}>
//             {terrain.ready && (
//               <MissionScene bounds={terrain.bounds} hasHeightmap={!!terrain.heightmap} path={path} analysis={analysis}
//                 simFrac={simFrac} playing={playing} crashed={crashed} altitudeM={altitudeM} night={night} mapStyle={mapStyle}
//                 cameraMode={cameraMode} showPlane={showPlane} showBorder={showBorder} showLabels={showLabels}
//                 addMode={addMode} onAddPoint={onAddPoint} onMovePoint={onMovePoint} onMoveStart={onMoveStart} onMoveEnd={onMoveEnd}
//                 onCursor={setCursor} autoRotate={!hasMission} sizeMul={sizeMul} heightMul={heightMul} onHx={setHxShown} />
//             )}
//           </Suspense>
//         </Canvas>
//       </ErrorBoundary>
//     </div>
//   );
// }

// useGLTF.preload(TERRAIN_URL);

// /** Standalone page (unchanged route): terrain + border + demo flyover. */
// export default function Terrain3D() {
//   return <MissionTerrain3D />;
// }
import React, { useRef, useEffect, useState, useMemo, Suspense, forwardRef } from "react";
import { Canvas, useFrame, useThree } from "@react-three/fiber";
import { OrbitControls, Html, useGLTF, Line } from "@react-three/drei";
import * as THREE from "three";
import { useTerrainData, elevationAt } from "../data/terrainData";
import GoogleEarthView, { getStoredGoogleKey, ROUTE_COLORS } from "./GoogleEarthView";

/* ═══════════════════════════════════════════════════════════════════════════
   TERRAIN 3D — Google Earth 3D + Google Earth 2D + Local 3D GLB Mesh
   • Switch live between Google Earth 3D (Map3DElement), Google Earth 2D, and
     Local Three.js GLB terrain (offline fallback)
   • Planned route + all 3 colored candidate routes (Blue / Green / Magenta)
   • Route coloured by terrain clearance; impact point + crash effect
   • Drag waypoints / start / end directly on the terrain or Google Earth 2D
   • Orbit, Chase, FPV and Top-Down cameras synced to drone flight
   • Glowing border around the terrain-data coverage area + cruise plane
   Default export = standalone page, MissionTerrain3D = planner view.
   ═══════════════════════════════════════════════════════════════════════════ */

const ENV = (typeof import.meta !== "undefined" && import.meta.env) || {};
const TERRAIN_URL = ENV.VITE_TERRAIN_GLB_URL || "/jammu_terrain.glb";
const ENABLE_3D = ENV.VITE_ENABLE_3D !== "false";
const VERT_EXAG = Number(ENV.VITE_TERRAIN_VERT_EXAG || 1); // only used when no heightmap is available

const V3 = THREE.Vector3;
const CLEAR_COLORS = { ok: "#22c55e", low: "#f59e0b", hit: "#ef4444", none: "#64748b" };

/* ── projection (same convention as the original page) ── */
const project = (b, lat, lng) => ({
  x: ((lng - b.west) / (b.east - b.west) - 0.5) * b.size,
  z: -((lat - b.south) / (b.north - b.south) - 0.5) * b.size,
});
const unproject = (b, x, z) => ({
  lng: b.west + (x / b.size + 0.5) * (b.east - b.west),
  lat: b.south + (-(z / b.size) + 0.5) * (b.north - b.south),
});
const inBounds = (b, ll) => ll.lat >= b.south && ll.lat <= b.north && ll.lng >= b.west && ll.lng <= b.east;
const lerpAngle = (a, b, t) => { let d = b - a; while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI; return a + d * t; };
const fmtM = (v) => (v == null ? "—" : `${Math.round(v).toLocaleString("en-IN")} m`);

function makeGroundSampler(root) {
  const rc = new THREE.Raycaster();
  const o = new V3(), dn = new V3(0, -1, 0);
  return (x, z) => {
    o.set(x, 1e4, z);
    rc.set(o, dn);
    const h = rc.intersectObject(root, true);
    return h.length ? h[0].point.y : null;
  };
}

// Fit scene-Y = a · metres + b by comparing mesh heights with heightmap elevations.
function fitVertical(bounds, sampleY, hasHeightmap) {
  const midLat = (bounds.north + bounds.south) / 2;
  const widthM = (bounds.east - bounds.west) * 111320 * Math.cos((midLat * Math.PI) / 180);
  const fallbackA = (bounds.size / widthM) * VERT_EXAG;
  const pts = [];
  let minY = Infinity;
  for (let i = 0; i < 7; i++) {
    for (let j = 0; j < 7; j++) {
      const lat = bounds.south + (bounds.north - bounds.south) * (0.08 + 0.84 * (i / 6));
      const lng = bounds.west + (bounds.east - bounds.west) * (0.08 + 0.84 * (j / 6));
      const { x, z } = project(bounds, lat, lng);
      const y = sampleY(x, z);
      if (y == null) continue;
      minY = Math.min(minY, y);
      const m = hasHeightmap ? elevationAt(lat, lng) : null;
      if (m != null) pts.push([m, y]);
    }
  }
  if (pts.length >= 6) {
    const N = pts.length;
    const sx = pts.reduce((s, p) => s + p[0], 0), sy = pts.reduce((s, p) => s + p[1], 0);
    const sxx = pts.reduce((s, p) => s + p[0] * p[0], 0), sxy = pts.reduce((s, p) => s + p[0] * p[1], 0);
    const den = N * sxx - sx * sx;
    if (Math.abs(den) > 1e-9) {
      const a = (N * sxy - sx * sy) / den;
      const b = (sy - a * sx) / N;
      if (a > 0) return { a, b, fitted: true };
    }
  }
  return { a: fallbackA, b: Number.isFinite(minY) ? minY : 0, fitted: false };
}

/* ── Error boundary so a missing GLB never takes down the planner ── */
class ErrorBoundary extends React.Component {
  constructor(p) { super(p); this.state = { err: null }; }
  static getDerivedStateFromError(err) { return { err }; }
  render() {
    if (this.state.err) {
      return (
        <div className="absolute inset-0 grid place-items-center text-center p-6">
          <div>
            <div className="text-3xl mb-2">⛰</div>
            <div className="text-[12px] text-bad font-bold">3D terrain failed to load</div>
            <div className="text-[11px] text-slate-400 mt-1 font-mono">{String(this.state.err.message || this.state.err)}</div>
            <div className="text-[10px] text-slate-500 mt-2">Check {TERRAIN_URL} is in /public (or switch to Google Earth 3D / 2D above)</div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

/* ── Brighter hypsometric relief colouring: valleys → foothills → slopes → rock → snow ── */
const RELIEF_STOPS = [
  [0.0, "#4ea85e"],
  [0.18, "#7ec45a"],
  [0.36, "#c4be6a"],
  [0.54, "#d1a670"],
  [0.72, "#b8a99c"],
  [0.86, "#ded9d0"],
  [1.0, "#ffffff"],
];
const RELIEF_COLS = RELIEF_STOPS.map(([t, c]) => [t, new THREE.Color(c)]);
function reliefColor(t, out) {
  for (let i = 1; i < RELIEF_COLS.length; i++) {
    if (t <= RELIEF_COLS[i][0]) {
      const [t0, c0] = RELIEF_COLS[i - 1], [t1, c1] = RELIEF_COLS[i];
      return out.copy(c0).lerp(c1, (t - t0) / (t1 - t0 || 1));
    }
  }
  return out.copy(RELIEF_COLS[RELIEF_COLS.length - 1][1]);
}
function applyReliefColors(root) {
  let minY = Infinity, maxY = -Infinity;
  root.traverse((c) => {
    if (!c.isMesh) return;
    c.geometry.computeBoundingBox();
    minY = Math.min(minY, c.geometry.boundingBox.min.y);
    maxY = Math.max(maxY, c.geometry.boundingBox.max.y);
  });
  const span = maxY - minY || 1;
  const col = new THREE.Color();
  root.traverse((c) => {
    if (!c.isMesh || c.geometry.userData.reliefDoneV2) return;
    const g = c.geometry, pos = g.attributes.position;
    const colors = new Float32Array(pos.count * 3);
    for (let i = 0; i < pos.count; i++) {
      reliefColor(Math.max(0, Math.min(1, (pos.getY(i) - minY) / span)), col);
      colors[i * 3] = col.r; colors[i * 3 + 1] = col.g; colors[i * 3 + 2] = col.b;
    }
    g.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    if (!g.attributes.normal) g.computeVertexNormals();
    g.userData.reliefDoneV2 = true;
  });
}

/* Brightness control (tone-mapping exposure) */
function Exposure({ value }) {
  const { gl } = useThree();
  useEffect(() => {
    gl.toneMapping = THREE.ACESFilmicToneMapping;
    gl.toneMappingExposure = value;
  }, [gl, value]);
  return null;
}

/* ── Terrain mesh with map-style texture swap ── */
function TerrainMesh({ mapStyle, bounds, night, onReady, onTerrainClick }) {
  const { scene } = useGLTF(TERRAIN_URL);
  const [texture, setTexture] = useState(null);
  const originalMaterialMap = useRef(new Map());
  const clonedScene = useMemo(() => scene.clone(true), [scene]);

  useEffect(() => {
    clonedScene.updateMatrixWorld(true);
    onReady?.(clonedScene);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clonedScene]);

  useEffect(() => {
    if (mapStyle === "terrain" || mapStyle === "relief") { setTexture(null); return; }
    let cancelled = false;
    const urlTemplate = mapStyle === "street"
      ? "https://tile.openstreetmap.org/{z}/{x}/{y}.png"
      : "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}";
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1024;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#2b3a4a";
    ctx.fillRect(0, 0, 1024, 1024);
    const span = Math.max(bounds.east - bounds.west, bounds.north - bounds.south);
    const zoom = span > 2 ? 9 : span > 0.5 ? 11 : 13;
    const n = Math.pow(2, zoom);
    const lon2tile = (lon) => Math.floor(((lon + 180) / 360) * n);
    const lat2tile = (lat) => Math.floor(((1 - Math.log(Math.tan((lat * Math.PI) / 180) + 1 / Math.cos((lat * Math.PI) / 180)) / Math.PI) / 2) * n);
    const minX = lon2tile(bounds.west), maxX = lon2tile(bounds.east);
    const minY = lat2tile(bounds.north), maxY = lat2tile(bounds.south);
    const tilesX = maxX - minX + 1, tilesY = maxY - minY + 1;
    const tileW = 1024 / tilesX, tileH = 1024 / tilesY;
    let loaded = 0;
    const total = tilesX * tilesY;
    const done = () => {
      if (++loaded === total && !cancelled) {
        const tex = new THREE.CanvasTexture(canvas);
        tex.colorSpace = THREE.SRGBColorSpace;
        setTexture(tex);
      }
    };
    for (let x = minX; x <= maxX; x++) {
      for (let y = minY; y <= maxY; y++) {
        const img = new Image();
        img.crossOrigin = "Anonymous";
        img.onload = () => { if (!cancelled) ctx.drawImage(img, (x - minX) * tileW, (y - minY) * tileH, tileW, tileH); done(); };
        img.onerror = done;
        img.src = urlTemplate.replace("{z}", zoom).replace("{x}", x).replace("{y}", y);
      }
    }
    return () => { cancelled = true; };
  }, [mapStyle, bounds]);

  const reliefMat = useMemo(
    () => new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.88, metalness: 0.0, side: THREE.DoubleSide }),
    []
  );

  useEffect(() => {
    const wantRelief = mapStyle === "relief" && !texture;
    if (wantRelief) applyReliefColors(clonedScene);
    clonedScene.traverse((child) => {
      if (!child.isMesh) return;
      child.raycast = THREE.Mesh.prototype.raycast;
      if (!originalMaterialMap.current.has(child.uuid)) {
        const orig = child.material?.clone ? child.material.clone() : child.material;
        if (orig) {
          if (typeof orig.metalness === "number") orig.metalness = Math.min(orig.metalness, 0.08);
          if (typeof orig.roughness === "number") orig.roughness = Math.max(orig.roughness, 0.75);
          orig.side = THREE.DoubleSide;
        }
        originalMaterialMap.current.set(child.uuid, orig);
      }
      child.castShadow = false;
      child.receiveShadow = false;
      if (texture) {
        child.material = new THREE.MeshStandardMaterial({
          map: texture,
          emissiveMap: texture,
          emissive: new THREE.Color("#ffffff"),
          emissiveIntensity: night ? 0.16 : 0.28,
          roughness: 0.94,
          metalness: 0.0,
          side: THREE.DoubleSide,
        });
        if (!child.geometry.attributes.uv) {
          const pos = child.geometry.attributes.position;
          const uvs = new Float32Array(pos.count * 2);
          child.geometry.computeBoundingBox();
          const bb = child.geometry.boundingBox;
          const sx = bb.max.x - bb.min.x || 1;
          const sz = bb.max.z - bb.min.z || 1;
          for (let i = 0; i < pos.count; i++) {
            uvs[i * 2] = (pos.getX(i) - bb.min.x) / sx;
            uvs[i * 2 + 1] = 1 - (pos.getZ(i) - bb.min.z) / sz;
          }
          child.geometry.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
        }
      } else if (wantRelief) {
        child.material = reliefMat;
      } else {
        child.material = originalMaterialMap.current.get(child.uuid);
      }
      child.material.needsUpdate = true;
    });
  }, [texture, clonedScene, mapStyle, reliefMat, night]);

  return <primitive object={clonedScene} onClick={onTerrainClick} />;
}

/* ── Cursor readout (terrain only) ── */
function CursorReadout({ root, bounds, onMove }) {
  const { camera, gl } = useThree();
  useEffect(() => {
    if (!root) return;
    const el = gl.domElement;
    const rc = new THREE.Raycaster();
    const ndc = new THREE.Vector2();
    let raf = 0, last = null;
    const run = () => {
      raf = 0;
      if (!last) return;
      const rect = el.getBoundingClientRect();
      ndc.set(((last.clientX - rect.left) / rect.width) * 2 - 1, -((last.clientY - rect.top) / rect.height) * 2 + 1);
      rc.setFromCamera(ndc, camera);
      const hit = rc.intersectObject(root, true)[0];
      if (!hit) { onMove(null); return; }
      const ll = unproject(bounds, hit.point.x, hit.point.z);
      onMove({ ...ll, alt: elevationAt(ll.lat, ll.lng) });
    };
    const handleMove = (e) => { last = e; if (!raf) raf = requestAnimationFrame(run); };
    const handleLeave = () => { last = null; onMove(null); };
    el.addEventListener("pointermove", handleMove);
    el.addEventListener("pointerleave", handleLeave);
    return () => { el.removeEventListener("pointermove", handleMove); el.removeEventListener("pointerleave", handleLeave); if (raf) cancelAnimationFrame(raf); };
  }, [root, bounds, camera, gl, onMove]);
  return null;
}

/* ── Drag controller: move waypoints / start / end over the terrain ── */
function DragController({ dragging, setDragging, root, bounds, controlsRef, onDrag }) {
  const { camera, gl } = useThree();
  useEffect(() => {
    if (!dragging || !root) return;
    const el = gl.domElement;
    const rc = new THREE.Raycaster();
    const ndc = new THREE.Vector2();
    const prevEnabled = controlsRef.current?.enabled;
    if (controlsRef.current) controlsRef.current.enabled = false;
    document.body.style.cursor = "grabbing";
    let raf = 0, last = null;
    const run = () => {
      raf = 0;
      if (!last) return;
      const rect = el.getBoundingClientRect();
      ndc.set(((last.clientX - rect.left) / rect.width) * 2 - 1, -((last.clientY - rect.top) / rect.height) * 2 + 1);
      rc.setFromCamera(ndc, camera);
      const hit = rc.intersectObject(root, true)[0];
      if (!hit) return;
      const ll = unproject(bounds, hit.point.x, hit.point.z);
      if (inBounds(bounds, ll)) onDrag(dragging, { lat: +ll.lat.toFixed(6), lng: +ll.lng.toFixed(6) });
    };
    const move = (e) => { last = e; if (!raf) raf = requestAnimationFrame(run); };
    const up = () => setDragging(null);
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      if (raf) cancelAnimationFrame(raf);
      document.body.style.cursor = "";
      if (controlsRef.current) controlsRef.current.enabled = prevEnabled ?? true;
    };
  }, [dragging, root, bounds, camera, gl, controlsRef, onDrag, setDragging]);
  return null;
}

/* ── Quadcopter model ── */
const Quad = forwardRef(function Quad({ crashed, playing, size = 0.15 }, ref) {
  const rotors = useRef([]);
  const strobe = useRef();
  const cone = useRef();
  useEffect(() => { if (ref?.current) ref.current.rotation.order = "YXZ"; }, [ref]);
  useFrame(({ clock }, dt) => {
    if (!crashed) rotors.current.forEach((r) => r && (r.rotation.y += dt * (playing ? 60 : 22)));
    if (strobe.current) strobe.current.visible = !crashed && Math.floor(clock.elapsedTime * 2.2) % 2 === 0;
    if (cone.current) {
      const agl = ref?.current?.userData?.agl;
      const h = Math.max(0.2, Math.min(60, (agl != null ? agl : size * 1.8) / size));
      cone.current.scale.set(h * 0.32, h, h * 0.32);
      cone.current.position.y = -h / 2;
    }
  });
  const arms = [[0.33, 0.33], [-0.33, 0.33], [0.33, -0.33], [-0.33, -0.33]];
  return (
    <group ref={ref}>
      <group scale={size}>
        <mesh><boxGeometry args={[0.34, 0.1, 0.42]} /><meshStandardMaterial color="#1e293b" metalness={0.7} roughness={0.3} /></mesh>
        <mesh position={[0, 0.06, 0.04]}><sphereGeometry args={[0.12, 16, 8, 0, Math.PI * 2, 0, Math.PI / 2]} /><meshStandardMaterial color="#0ea5e9" emissive="#0ea5e9" emissiveIntensity={0.6} metalness={0.4} roughness={0.2} /></mesh>
        <mesh position={[0, -0.07, 0.2]}><sphereGeometry args={[0.05, 12, 12]} /><meshStandardMaterial color="#0f172a" emissive="#38bdf8" emissiveIntensity={0.4} /></mesh>
        <mesh rotation={[0, Math.PI / 4, 0]}><boxGeometry args={[0.95, 0.035, 0.05]} /><meshStandardMaterial color="#334155" metalness={0.5} /></mesh>
        <mesh rotation={[0, -Math.PI / 4, 0]}><boxGeometry args={[0.95, 0.035, 0.05]} /><meshStandardMaterial color="#334155" metalness={0.5} /></mesh>
        {arms.map(([x, z], i) => (
          <group key={i} position={[x, 0.05, z]}>
            <mesh><cylinderGeometry args={[0.035, 0.035, 0.06, 10]} /><meshStandardMaterial color="#0f172a" /></mesh>
            <mesh ref={(el) => (rotors.current[i] = el)} position={[0, 0.035, 0]}>
              <cylinderGeometry args={[0.19, 0.19, 0.006, 24]} />
              <meshBasicMaterial color="#cbd5e1" transparent opacity={crashed ? 0.6 : 0.22} />
            </mesh>
          </group>
        ))}
        <mesh position={[-0.33, 0.02, 0.36]}><sphereGeometry args={[0.03, 8, 8]} /><meshBasicMaterial color="#ef4444" /></mesh>
        <mesh position={[0.33, 0.02, 0.36]}><sphereGeometry args={[0.03, 8, 8]} /><meshBasicMaterial color="#22c55e" /></mesh>
        <mesh ref={strobe} position={[0, 0.13, -0.1]}><sphereGeometry args={[0.035, 8, 8]} /><meshBasicMaterial color="#ffffff" /></mesh>
        {!crashed && (
          <mesh ref={cone} position={[0, -0.9, 0]}>
            <coneGeometry args={[1, 1, 28, 1, true]} />
            <meshBasicMaterial color="#38bdf8" transparent opacity={0.05} side={THREE.DoubleSide} depthWrite={false} />
          </mesh>
        )}
      </group>
      <pointLight color={crashed ? "#ef4444" : "#38bdf8"} intensity={0.8} distance={size * 6} />
    </group>
  );
});

function trackAt(track, d) {
  if (d <= track[0].d) return track[0].p.clone();
  const last = track[track.length - 1];
  if (d >= last.d) return last.p.clone();
  let lo = 0, hi = track.length - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (track[m].d < d) lo = m; else hi = m; }
  const a = track[lo], b = track[hi];
  return a.p.clone().lerp(b.p, (d - a.d) / (b.d - a.d || 1));
}

function trackGroundAt(track, d) {
  if (d <= track[0].d) return track[0].gy ?? track[0].p.y;
  const last = track[track.length - 1];
  if (d >= last.d) return last.gy ?? last.p.y;
  let lo = 0, hi = track.length - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (track[m].d < d) lo = m; else hi = m; }
  const a = track[lo], b = track[hi], k = (d - a.d) / (b.d - a.d || 1);
  return (a.gy ?? a.p.y) + ((b.gy ?? b.p.y) - (a.gy ?? a.p.y)) * k;
}

function DroneRig({ droneRef, track, simFrac, playing, crashed, strikePos }) {
  const yaw = useRef(0);
  const placed = useRef(false);
  useFrame(() => {
    const g = droneRef.current;
    if (!g) return;
    if (crashed && strikePos) {
      g.userData.agl = 0;
      g.position.lerp(strikePos, 0.2);
      g.rotation.x = THREE.MathUtils.lerp(g.rotation.x, 1.05, 0.08);
      g.rotation.z = THREE.MathUtils.lerp(g.rotation.z, 0.7, 0.08);
      return;
    }
    if (!track || track.length < 2) return;
    const total = track[track.length - 1].d;
    const d = Math.max(0, Math.min(1, simFrac)) * total;
    const p = trackAt(track, d);
    const ahead = trackAt(track, Math.min(total, d + Math.max(30, total * 0.01)));
    if (!placed.current) { g.position.copy(p); placed.current = true; } else g.position.lerp(p, 0.25);
    g.userData.agl = Math.max(0, g.position.y - trackGroundAt(track, d));
    const dx = ahead.x - p.x, dz = ahead.z - p.z;
    if (dx * dx + dz * dz > 1e-8) yaw.current = lerpAngle(yaw.current, Math.atan2(dx, dz), 0.12);
    g.rotation.y = yaw.current;
    g.rotation.x = THREE.MathUtils.lerp(g.rotation.x, playing ? 0.2 : 0, 0.1);
    g.rotation.z = THREE.MathUtils.lerp(g.rotation.z, 0, 0.1);
  });
  return null;
}

function CameraRig({ mode, droneRef, controlsRef, center, size, s = 0.15 }) {
  const { camera } = useThree();
  const look = useRef(new V3());
  useEffect(() => {
    const c = controlsRef.current;
    if (c) c.enabled = mode === "orbit";
    camera.fov = mode === "fpv" ? 78 : 50;
    camera.updateProjectionMatrix();
    if (mode === "orbit" && c) { c.target.copy(droneRef.current?.position || center); c.update(); }
    if (droneRef.current) look.current.copy(droneRef.current.position);
  }, [mode, camera, controlsRef, droneRef, center]);
  useFrame(() => {
    const g = droneRef.current;
    if (mode === "orbit") return;
    if (mode === "top") {
      camera.position.lerp(new V3(center.x, size * 1.15, center.z + 0.01), 0.06);
      look.current.lerp(center, 0.1);
      camera.lookAt(look.current);
      return;
    }
    if (!g) return;
    const yaw = g.rotation.y;
    const fwd = new V3(Math.sin(yaw), 0, Math.cos(yaw));
    if (mode === "chase") {
      camera.position.lerp(g.position.clone().addScaledVector(fwd, -s * 9).add(new V3(0, s * 3.5, 0)), 0.08);
      look.current.lerp(g.position.clone().addScaledVector(fwd, s * 6), 0.15);
    } else if (mode === "fpv") {
      camera.position.lerp(g.position.clone().addScaledVector(fwd, s * 0.6).add(new V3(0, s * 0.05, 0)), 0.5);
      look.current.lerp(g.position.clone().addScaledVector(fwd, s * 20).add(new V3(0, -s * 3, 0)), 0.2);
    }
    camera.lookAt(look.current);
  });
  return null;
}

/* ── Crash effect ── */
function Explosion({ position, size = 0.15 }) {
  const flash = useRef();
  const smoke = useRef();
  const meshes = useRef([]);
  const t = useRef(0);
  const parts = useMemo(() => Array.from({ length: 40 }, () => ({
    v: new V3((Math.random() - 0.5) * 2.4, Math.random() * 2.2 + 0.4, (Math.random() - 0.5) * 2.4),
    s: 0.025 + Math.random() * 0.05,
    c: Math.random() < 0.5 ? "#f97316" : Math.random() < 0.5 ? "#ef4444" : "#fde047",
  })), []);
  useFrame((_, dt) => {
    t.current += dt;
    const T = t.current;
    meshes.current.forEach((m, i) => {
      if (!m) return;
      const p = parts[i];
      m.position.set(p.v.x * T, Math.max(-0.05, p.v.y * T - 1.8 * T * T), p.v.z * T);
      m.material.opacity = Math.max(0, 1 - T / 1.8);
    });
    if (flash.current) { flash.current.scale.setScalar(0.2 + T * 2.6); flash.current.material.opacity = Math.max(0, 0.9 - T * 1.1); }
    if (smoke.current) {
      smoke.current.position.y = 0.3 + T * 0.25;
      smoke.current.scale.setScalar(0.4 + Math.min(T, 6) * 0.25);
      smoke.current.material.opacity = 0.35 * Math.min(1, T) * Math.max(0.15, 1 - T / 12);
    }
  });
  return (
    <group position={position} scale={size * 2.2}>
      <mesh ref={flash}><sphereGeometry args={[0.3, 24, 16]} /><meshBasicMaterial color="#fb923c" transparent opacity={0.9} depthWrite={false} /></mesh>
      {parts.map((p, i) => (
        <mesh key={i} ref={(el) => (meshes.current[i] = el)}><sphereGeometry args={[p.s, 6, 6]} /><meshBasicMaterial color={p.c} transparent /></mesh>
      ))}
      <mesh ref={smoke}><sphereGeometry args={[0.6, 16, 12]} /><meshBasicMaterial color="#1f2937" transparent opacity={0} depthWrite={false} /></mesh>
      <pointLight color="#f97316" intensity={4} distance={size * 14} />
    </group>
  );
}

function PulseRing({ position, color = "#ef4444", r = 0.35 }) {
  const ref = useRef();
  useFrame(({ clock }) => {
    if (!ref.current) return;
    const k = (clock.elapsedTime * 0.9) % 1;
    ref.current.scale.setScalar(0.6 + k * 1.6);
    ref.current.material.opacity = 0.8 * (1 - k);
  });
  return (
    <mesh ref={ref} position={position} rotation={[-Math.PI / 2, 0, 0]}>
      <ringGeometry args={[r * 0.8, r, 40]} />
      <meshBasicMaterial color={color} transparent side={THREE.DoubleSide} depthWrite={false} />
    </mesh>
  );
}

/* ── Terrain-data coverage border (glowing fence) ── */
function CoverageBorder({ bounds, sampleY, showLabels }) {
  const wallRef = useRef();
  const geo = useMemo(() => {
    const per = 48, inset = 0.002;
    const w = bounds.west + (bounds.east - bounds.west) * inset, e = bounds.east - (bounds.east - bounds.west) * inset;
    const s = bounds.south + (bounds.north - bounds.south) * inset, n = bounds.north - (bounds.north - bounds.south) * inset;
    const corners = [[n, w], [n, e], [s, e], [s, w], [n, w]];
    const pts = [];
    for (let c = 0; c < 4; c++) {
      const [la0, lo0] = corners[c], [la1, lo1] = corners[c + 1];
      for (let i = 0; i < per; i++) {
        const t = i / per;
        const { x, z } = project(bounds, la0 + (la1 - la0) * t, lo0 + (lo1 - lo0) * t);
        pts.push(new V3(x, (sampleY(x, z) ?? 0) + 0.03, z));
      }
    }
    pts.push(pts[0].clone());
    const H = bounds.size * 0.035;
    const pos = [];
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i], b = pts[i + 1];
      pos.push(a.x, a.y, a.z, b.x, b.y, b.z, b.x, b.y + H, b.z, a.x, a.y, a.z, b.x, b.y + H, b.z, a.x, a.y + H, a.z);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
    return { pts, wall: g, H, corners: corners.slice(0, 4).map(([la, lo]) => ({ la, lo, ...project(bounds, la, lo) })) };
  }, [bounds, sampleY]);
  useFrame(({ clock }) => { if (wallRef.current) wallRef.current.material.opacity = 0.07 + Math.sin(clock.elapsedTime * 1.6) * 0.035; });
  return (
    <group>
      <Line points={geo.pts} color="#22d3ee" lineWidth={2.5} />
      <Line points={geo.pts.map((p) => [p.x, p.y + geo.H, p.z])} color="#22d3ee" lineWidth={1} transparent opacity={0.35} />
      <mesh ref={wallRef} geometry={geo.wall}>
        <meshBasicMaterial color="#22d3ee" transparent opacity={0.1} side={THREE.DoubleSide} depthWrite={false} />
      </mesh>
      {showLabels && geo.corners.map((c, i) => (
        <Html key={i} position={[c.x, (sampleY(c.x, c.z) ?? 0) + geo.H + 0.15, c.z]} center zIndexRange={[10, 0]} style={{ pointerEvents: "none" }}>
          <div className="text-[9px] font-mono text-cyan-300 bg-black/60 px-1.5 py-0.5 rounded border border-cyan-400/30 whitespace-nowrap">
            {c.la.toFixed(2)}°N {c.lo.toFixed(2)}°E
          </div>
        </Html>
      ))}
    </group>
  );
}

function CruisePlane({ bounds, y, amsl, showLabels, hx = 1 }) {
  const grid = useMemo(() => {
    const g = new THREE.GridHelper(bounds.size, 40, "#22d3ee", "#22d3ee");
    g.material.transparent = true;
    g.material.opacity = 0.12;
    g.material.depthWrite = false;
    return g;
  }, [bounds.size]);
  return (
    <group position={[0, y, 0]}>
      <mesh rotation={[-Math.PI / 2, 0, 0]}>
        <planeGeometry args={[bounds.size, bounds.size]} />
        <meshBasicMaterial color="#22d3ee" transparent opacity={0.06} side={THREE.DoubleSide} depthWrite={false} />
      </mesh>
      <primitive object={grid} />
      {showLabels && (
        <Html position={[-bounds.size / 2, 0.05, -bounds.size / 2]} zIndexRange={[10, 0]} style={{ pointerEvents: "none" }}>
          <div className="text-[9px] font-mono text-cyan-200 bg-black/60 px-2 py-0.5 rounded border border-cyan-400/30 whitespace-nowrap">
            CRUISE PLANE · {fmtM(amsl)} AMSL (true scale) — peaks through it = collision risk{hx > 1 ? ` · drone heights drawn ×${hx}` : ""}
          </div>
        </Html>
      )}
    </group>
  );
}

/* ── Waypoint marker (draggable) ── */
function WaypointMarker({ position, groundY, label, sub, color, draggable, onGrab, showLabel, danger, size }) {
  const [hover, setHover] = useState(false);
  return (
    <group>
      <Line points={[position, [position[0], groundY, position[2]]]} color={color} lineWidth={1} dashed dashSize={size * 0.25} gapSize={size * 0.2} transparent opacity={0.6} />
      <mesh position={[position[0], groundY + 0.01, position[2]]} rotation={[-Math.PI / 2, 0, 0]}>
        <ringGeometry args={[size * 0.25, size * 0.38, 24]} /><meshBasicMaterial color={color} transparent opacity={0.6} side={THREE.DoubleSide} />
      </mesh>
      <mesh position={position}>
        <sphereGeometry args={[size * (hover ? 0.42 : 0.3), 18, 18]} />
        <meshStandardMaterial color={color} emissive={color} emissiveIntensity={hover ? 1.2 : 0.7} />
      </mesh>
      {hover && draggable && (
        <mesh position={position}>
          <sphereGeometry args={[size * 0.75, 20, 20]} />
          <meshBasicMaterial color="#ffffff" transparent opacity={0.12} depthWrite={false} />
        </mesh>
      )}
      <mesh position={position}
        onPointerDown={draggable ? (e) => { e.stopPropagation(); onGrab(); } : undefined}
        onPointerOver={(e) => { e.stopPropagation(); setHover(true); document.body.style.cursor = draggable ? "grab" : "pointer"; }}
        onPointerOut={() => { setHover(false); document.body.style.cursor = ""; }}>
        <sphereGeometry args={[size * 0.95, 12, 12]} />
        <meshBasicMaterial transparent opacity={0} depthWrite={false} />
      </mesh>
      {(showLabel || hover) && (
        <Html position={[position[0], position[1] + size * 0.9, position[2]]} center zIndexRange={[20, 0]} style={{ pointerEvents: "none" }}>
          <div className={`text-[8px] leading-none font-mono px-1 py-0.5 rounded whitespace-nowrap border ${danger ? "bg-red-950/80 border-red-500/60 text-red-200" : "bg-black/60 border-white/10 text-white"}`}>
            <b style={{ color }}>{label}</b>{(hover || danger) && <span className="text-slate-300"> {sub}</span>}
          </div>
        </Html>
      )}
    </group>
  );
}

function DemoFlyover() {
  const ref = useRef();
  useFrame(({ clock }) => {
    const t = clock.getElapsedTime();
    if (!ref.current) return;
    ref.current.position.set(Math.sin(t * 0.4) * 6, 4.2 + Math.sin(t * 1.2) * 0.3, Math.cos(t * 0.4) * 6);
    ref.current.rotation.y = -t * 0.4 + Math.PI / 2;
  });
  return <Quad ref={ref} playing crashed={false} size={0.6} />;
}

/* ═══ Local 3D Scene (Three.js GLB) ═══ */
function MissionScene({ bounds, hasHeightmap, path, allRoutes = [], activeRouteId = "shortest", showAllRoutes = true, analysis, simFrac, playing, crashed, altitudeM, night, mapStyle, cameraMode,
  showPlane, showBorder, showLabels, addMode, onAddPoint, onMovePoint, onMoveStart, onMoveEnd, onCursor, autoRotate, sizeMul = 1, heightMul = "auto", onHx }) {
  const [root, setRoot] = useState(null);
  const [dragging, setDragging] = useState(null);
  const controlsRef = useRef();
  const droneRef = useRef();

  const sampleY = useMemo(() => (root ? makeGroundSampler(root) : null), [root]);
  const fit = useMemo(() => (sampleY ? fitVertical(bounds, sampleY, hasHeightmap) : null), [sampleY, bounds, hasHeightmap]);
  const useAnalysis = !!(fit?.fitted && analysis?.available && analysis.samples.length > 1);

  const fitY = (m) => fit.a * m + fit.b;
  const meshY = (lat, lng) => { const { x, z } = project(bounds, lat, lng); return sampleY ? sampleY(x, z) : null; };

  const raw = useMemo(() => {
    if (!fit || !sampleY || path.length < 2) return null;
    const out = [];
    if (useAnalysis) {
      const all = analysis.samples;
      const step = Math.max(1, Math.ceil(all.length / 320));
      all.forEach((p, i) => {
        if (i % step !== 0 && i !== all.length - 1) return;
        const { x, z } = project(bounds, p.lat, p.lng);
        const gy = sampleY(x, z) ?? (p.ground != null ? fitY(p.ground) : 0);
        const clear = p.clear ?? null;
        out.push({ d: p.d, x, z, gy, clear, ramp: p.inRamp });
      });
    } else {
      let cum = 0;
      for (let i = 0; i < path.length - 1; i++) {
        const A = path[i], B = path[i + 1];
        const L = Math.hypot((B.lat - A.lat) * 111320, (B.lng - A.lng) * 111320 * Math.cos((A.lat * Math.PI) / 180));
        for (let j = i === 0 ? 0 : 1; j <= 24; j++) {
          const tt = j / 24;
          const lat = A.lat + (B.lat - A.lat) * tt, lng = A.lng + (B.lng - A.lng) * tt;
          const { x, z } = project(bounds, lat, lng);
          const altA = A.id === "START" ? 0 : A.alt ?? altitudeM, altB = B.id === "END" ? 0 : B.alt ?? altitudeM;
          out.push({ d: cum + L * tt, x, z, gy: sampleY(x, z) ?? 0, clear: altA + (altB - altA) * tt, ramp: false });
        }
        cum += L;
      }
    }
    return out.length > 1 ? out : null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fit, sampleY, useAnalysis, analysis, path, bounds, altitudeM]);

  const { center, span } = useMemo(() => {
    if (raw) {
      let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity, ys = 0;
      raw.forEach((r) => { x0 = Math.min(x0, r.x); x1 = Math.max(x1, r.x); z0 = Math.min(z0, r.z); z1 = Math.max(z1, r.z); ys += r.gy; });
      return { center: new V3((x0 + x1) / 2, ys / raw.length, (z0 + z1) / 2), span: Math.hypot(x1 - x0, z1 - z0) };
    }
    return { center: new V3(0, 0, 0), span: bounds.size * 0.5 };
  }, [raw, bounds.size]);
  const S = Math.min(0.3, Math.max(0.025, span * 0.011)) * sizeMul;

  const hx = useMemo(() => {
    if (heightMul !== "auto") return heightMul;
    if (!raw || !fit) return 1;
    const c = raw.filter((r) => r.clear != null && r.clear > 0 && !r.ramp).map((r) => r.clear).sort((p, q) => p - q);
    if (!c.length) return 1;
    const med = c[Math.floor(c.length / 2)];
    return Math.min(25, Math.max(1, Math.ceil((S * 4) / (med * fit.a))));
  }, [heightMul, raw, fit, S]);
  useEffect(() => { onHx?.(hx); }, [hx, onHx]);

  const minOff = S * 0.6;
  const lift = (gy, clear) => (clear == null ? gy + minOff : clear <= 0 ? gy + S * 0.15 : gy + Math.max(clear * fit.a * hx, minOff));

  const route = useMemo(() => {
    if (!raw) return null;
    const pts = raw.map((r) => [r.x, lift(r.gy, r.clear), r.z]);
    const colors = raw.map((r) => new THREE.Color(
      r.clear == null ? CLEAR_COLORS.none : r.clear < 0 ? CLEAR_COLORS.hit : useAnalysis && r.clear < analysis.minClearM ? CLEAR_COLORS.low : CLEAR_COLORS.ok));
    const ground = raw.map((r) => [r.x, r.gy + S * 0.05, r.z]);
    const track = raw.map((r, i) => ({ d: r.d, p: new V3(...pts[i]), gy: r.gy }));
    return { pts, colors, ground, track };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [raw, hx, S, useAnalysis, analysis]);

  const alt3DLines = useMemo(() => {
    if (!showAllRoutes || !fit || !sampleY || !Array.isArray(allRoutes) || !allRoutes.length) return [];
    return allRoutes
      .filter((r) => r && r.id !== activeRouteId && r.path && r.path.length >= 2)
      .map((r) => {
        const pts = [];
        for (let i = 0; i < r.path.length - 1; i++) {
          const A = r.path[i], B = r.path[i + 1];
          for (let j = i === 0 ? 0 : 1; j <= 14; j++) {
            const tt = j / 14;
            const lat = A.lat + (B.lat - A.lat) * tt, lng = A.lng + (B.lng - A.lng) * tt;
            const { x, z } = project(bounds, lat, lng);
            const gy = sampleY(x, z) ?? 0;
            const altA = A.id === "START" ? 0 : (A.alt ?? r.cruiseAlt ?? altitudeM);
            const altB = B.id === "END" ? 0 : (B.alt ?? r.cruiseAlt ?? altitudeM);
            pts.push([x, lift(gy, altA + (altB - altA) * tt), z]);
          }
        }
        return { id: r.id, color: ROUTE_COLORS[r.id] || r.color || "#94a3b8", pts };
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showAllRoutes, fit, sampleY, allRoutes, activeRouteId, bounds, hx, S, altitudeM]);

  const strikePos = useMemo(() => {
    if (!useAnalysis || !analysis.strike || !fit) return null;
    const { x, z } = project(bounds, analysis.strike.lat, analysis.strike.lng);
    const gy = meshY(analysis.strike.lat, analysis.strike.lng) ?? fitY(analysis.strike.ground);
    return new V3(x, gy + S * 0.1, z);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [useAnalysis, analysis, fit, sampleY, S]);

  const markers = useMemo(() => {
    if (!fit) return [];
    return path.map((p, i) => {
      const info = useAnalysis ? analysis.points.find((q) => q.index === i) : null;
      const { x, z } = project(bounds, p.lat, p.lng);
      const gy = meshY(p.lat, p.lng) ?? (info?.ground != null ? fitY(info.ground) : 0);
      const clear = useAnalysis ? info?.clear ?? null : p.alt ?? altitudeM;
      const isEnd = p.id === "START" || p.id === "END";
      return { p, i, pos: [x, isEnd ? gy : lift(gy, clear), z], gy, clear: useAnalysis ? clear : null };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fit, path, useAnalysis, analysis, bounds, sampleY, hx, S, altitudeM]);

  const framed = useRef(false);
  const { camera } = useThree();
  useEffect(() => {
    if (!route || framed.current || cameraMode !== "orbit") return;
    framed.current = true;
    const b = new THREE.Box3(); route.track.forEach((t) => b.expandByPoint(t.p));
    const spanLen = Math.max(2, b.getSize(new V3()).length());
    camera.position.set(center.x + spanLen * 0.7, center.y + spanLen * 0.8, center.z + spanLen * 0.7);
    controlsRef.current?.target.copy(center);
    controlsRef.current?.update();
  }, [route, center, camera, cameraMode]);

  const onDrag = (target, ll) => {
    if (target.type === "wp") onMovePoint?.(target.uid, ll);
    else if (target.type === "start") onMoveStart?.(ll);
    else if (target.type === "end") onMoveEnd?.(ll);
  };
  const onTerrainClick = (e) => {
    if (!addMode || e.delta > 5) return;
    e.stopPropagation();
    const ll = unproject(bounds, e.point.x, e.point.z);
    if (inBounds(bounds, ll)) onAddPoint?.({ lat: +ll.lat.toFixed(6), lng: +ll.lng.toFixed(6) });
  };

  const hasRoute = !!route;
  const cruiseY = useAnalysis && analysis.cruisePlaneAMSL != null ? fit.a * analysis.cruisePlaneAMSL + fit.b : null;

  return (
    <>
      <TerrainMesh mapStyle={mapStyle} bounds={bounds} night={night} onReady={setRoot} onTerrainClick={onTerrainClick} />
      {root && <CursorReadout root={root} bounds={bounds} onMove={onCursor} />}
      {sampleY && showBorder && <CoverageBorder bounds={bounds} sampleY={sampleY} showLabels={showLabels} />}
      {showPlane && cruiseY != null && <CruisePlane bounds={bounds} y={cruiseY} amsl={analysis.cruisePlaneAMSL} showLabels={showLabels} hx={hx} />}

      {alt3DLines.map((al) => (
        <Line key={al.id} points={al.pts} color={al.color} lineWidth={2} dashed dashSize={0.18} gapSize={0.1} transparent opacity={0.85} />
      ))}

      {route && (
        <>
          {route.ground.length > 1 && <Line points={route.ground} color="#94a3b8" lineWidth={1} dashed dashSize={0.1} gapSize={0.08} transparent opacity={0.5} />}
          <Line points={route.pts} vertexColors={route.colors} lineWidth={2.5} />
          <Line points={route.pts} vertexColors={route.colors} lineWidth={7} transparent opacity={0.12} />
        </>
      )}

      {markers.map(({ p, i, pos, gy, clear }) => {
        if (p.id === "START" || p.id === "END") {
          const isStart = p.id === "START";
          const c = isStart ? "#22c55e" : "#38bdf8";
          return (
            <group key={p.id}>
              <mesh position={[pos[0], gy + S * 0.06, pos[2]]}>
                <cylinderGeometry args={[S * 0.55, S * 0.55, S * 0.12, 32]} />
                <meshStandardMaterial color={c} emissive={c} emissiveIntensity={0.8} />
              </mesh>
              <mesh position={[pos[0], gy + S * 0.4, pos[2]]}
                onPointerDown={(e) => { e.stopPropagation(); setDragging({ type: isStart ? "start" : "end" }); }}
                onPointerOver={() => (document.body.style.cursor = "grab")} onPointerOut={() => (document.body.style.cursor = "")}>
                <cylinderGeometry args={[S * 1.2, S * 1.2, S * 0.9, 16]} />
                <meshBasicMaterial transparent opacity={0} depthWrite={false} />
              </mesh>
              <PulseRing position={[pos[0], gy + S * 0.1, pos[2]]} color={c} r={S * 0.8} />
              {showLabels && (
                <Html position={[pos[0], gy + S * 1.2, pos[2]]} center zIndexRange={[20, 0]} style={{ pointerEvents: "none" }}>
                  <div className="text-[8px] leading-none font-mono px-1 py-0.5 rounded bg-black/60 border whitespace-nowrap" style={{ borderColor: `${c}80`, color: c }}>
                    {isStart ? "S" : "E"} {useAnalysis && <span className="text-white">{fmtM(isStart ? analysis.launchElev : analysis.endGround)}</span>}
                  </div>
                </Html>
              )}
            </group>
          );
        }
        const isDetour = p.source === "detour" && p.uid == null;
        const danger = clear != null && clear < 0;
        const color = danger ? "#ef4444" : isDetour ? "#f59e0b" : p.locked ? "#22c55e" : "#4ade80";
        const why = p.why ? ` · ${p.why.length > 70 ? p.why.slice(0, 68) + "…" : p.why}` : "";
        const sub = `${p.alt} m${clear != null ? ` · ${clear < 0 ? "✕ below terrain" : `clr ${Math.round(clear)} m`}` : ""}${why}`;
        return (
          <WaypointMarker key={p.uid != null ? `u${p.uid}` : `${p.id}-${i}`} position={pos} groundY={gy} label={p.id} sub={sub} color={color}
            draggable={p.uid != null} onGrab={() => setDragging({ type: "wp", uid: p.uid })} showLabel={showLabels} danger={danger} size={S} />
        );
      })}

      {strikePos && (
        <>
          <PulseRing position={[strikePos.x, strikePos.y + S * 0.1, strikePos.z]} r={S * 1.2} />
          {showLabels && (
            <Html position={[strikePos.x, strikePos.y + S * 2.2, strikePos.z]} center zIndexRange={[30, 0]} style={{ pointerEvents: "none" }}>
              <div className="text-[9px] leading-tight font-mono px-1.5 py-0.5 rounded bg-red-950/85 border border-red-500/70 text-red-100 whitespace-nowrap shadow-lg">
                <b className="text-red-400">⚠ TERRAIN IMPACT</b> {analysis.strike.from}→{analysis.strike.to}<br />
                ridge {fmtM(analysis.strike.ridge)} · contact {fmtM(analysis.strike.flight)}
              </div>
            </Html>
          )}
        </>
      )}
      {crashed && strikePos && <Explosion key={`${strikePos.x}-${strikePos.z}`} position={strikePos} size={S} />}

      {hasRoute ? (
        <>
          <Quad ref={droneRef} crashed={crashed} playing={playing} size={S * 1.1} />
          <DroneRig droneRef={droneRef} track={route.track} simFrac={simFrac} playing={playing} crashed={crashed} strikePos={strikePos} />
        </>
      ) : (
        <DemoFlyover />
      )}

      {root && dragging && <DragController dragging={dragging} setDragging={setDragging} root={root} bounds={bounds} controlsRef={controlsRef} onDrag={onDrag} />}
      <CameraRig mode={hasRoute ? cameraMode : "orbit"} droneRef={droneRef} controlsRef={controlsRef} center={center} size={bounds.size} s={S} />
      <OrbitControls ref={controlsRef} makeDefault enablePan autoRotate={autoRotate && !hasRoute} autoRotateSpeed={0.4}
        minDistance={S * 4} maxDistance={45} maxPolarAngle={Math.PI / 2.05} />
    </>
  );
}

/* ═══ Public components ═══ */
export function MissionTerrain3D({
  path = [], allRoutes = [], activeRouteId = "shortest",
  analysis = null, simFrac = 0, playing = false, crashed = false, altitudeM = 400, night = false,
  initialEngine = null, // optional: "google3d" | "google2d" | "glb"
  onMovePoint, onMoveStart, onMoveEnd, onAddPoint, onSelectRoute,
}) {
  const terrain = useTerrainData();
  const [engine, setEngine] = useState(() => initialEngine || (getStoredGoogleKey() ? "google3d" : "glb"));
  const [google3DMode, setGoogle3DMode] = useState("HYBRID");
  const [google2DMode, setGoogle2DMode] = useState("hybrid");
  const [showKeyModal, setShowKeyModal] = useState(false);

  const [mapStyle, setMapStyle] = useState("relief");
  const [brightness, setBrightness] = useState(1.35);
  const [cameraMode, setCameraMode] = useState("orbit");
  const [showPlane, setShowPlane] = useState(true);
  const [showBorder, setShowBorder] = useState(true);
  const [showLabels, setShowLabels] = useState(true);
  const [showAllRoutes, setShowAllRoutes] = useState(true);
  const [sizeMul, setSizeMul] = useState(1);
  const [heightMul, setHeightMul] = useState("auto");
  const [hxShown, setHxShown] = useState(1);
  const [addMode, setAddMode] = useState(false);
  const [cursor, setCursor] = useState(null);
  const hasMission = path.length >= 2;
  const isGoogle = engine === "google3d" || engine === "google2d";

  if (!ENABLE_3D) return <div className="grid place-items-center h-full text-slate-500">3D view disabled</div>;

  const cursorDiff = cursor && cursor.alt != null && analysis?.cruisePlaneAMSL != null ? analysis.cruisePlaneAMSL - cursor.alt : null;
  const Btn = ({ on, onClick, children, title }) => (
    <button onClick={onClick} title={title}
      className={`px-2 py-1 rounded-md text-[10px] font-bold transition ${on ? "bg-accent text-slatebase" : "text-slate-300 hover:bg-white/10"}`}>{children}</button>
  );

  return (
    <div className="w-full h-full relative bg-[#101c30] rounded-xl overflow-hidden">
      {/* Toolbar */}
      <div className="absolute top-3 left-3 z-20 flex flex-col gap-1.5 items-start">
        {/* Engine Switcher: Google Earth 3D · Google Earth 2D · Local 3D */}
        <div className="glass rounded-lg p-1 flex gap-0.5 border border-sky-400/35 bg-[#06101f]/90">
          <Btn on={engine === "google3d"} onClick={() => setEngine("google3d")} title="Photorealistic Google Earth 3D">🌍 Google Earth 3D</Btn>
          <Btn on={engine === "google2d"} onClick={() => setEngine("google2d")} title="Google Earth 2D Satellite / Hybrid / Terrain">🗺 Google Earth 2D</Btn>
          <Btn on={engine === "glb"} onClick={() => setEngine("glb")} title="Local Three.js GLB Terrain">⛰ Local 3D</Btn>
          {isGoogle && (
            <button onClick={() => setShowKeyModal(true)} className="px-2 py-1 rounded-md text-[10px] font-bold text-amber-300 hover:bg-white/10 border-l border-white/10 ml-0.5" title="Google Maps API Key">
              🔑 Key
            </button>
          )}
        </div>

        {/* Layer switcher for active engine */}
        {engine === "google3d" && (
          <div className="glass rounded-lg p-1 flex gap-0.5 border border-white/10 bg-[#06101f]/85">
            {[["HYBRID", "Hybrid (Labels)"], ["SATELLITE", "Satellite"], ["ROADMAP", "Roadmap"]].map(([m, l]) => (
              <Btn key={m} on={google3DMode === m} onClick={() => setGoogle3DMode(m)}>{l}</Btn>
            ))}
          </div>
        )}
        {engine === "google2d" && (
          <div className="glass rounded-lg p-1 flex gap-0.5 border border-white/10 bg-[#06101f]/85">
            {[["hybrid", "Hybrid"], ["satellite", "Satellite"], ["terrain", "Terrain"], ["roadmap", "Road"]].map(([m, l]) => (
              <Btn key={m} on={google2DMode === m} onClick={() => setGoogle2DMode(m)}>{l}</Btn>
            ))}
          </div>
        )}
        {engine === "glb" && (
          <div className="glass rounded-lg p-1 flex gap-0.5 border border-white/10">
            {[["relief", "Relief"], ["terrain", "Original"], ["street", "Street"], ["satellite", "Satellite"]].map(([s, l]) => (
              <Btn key={s} on={mapStyle === s} onClick={() => setMapStyle(s)} title={s === "relief" ? "Height colours with hill shading" : undefined}>{l}</Btn>
            ))}
            <span className="flex items-center gap-1 px-1.5 text-[10px] text-slate-400" title="Brightness">
              ☀<input type="range" min={0.8} max={2.6} step={0.05} value={brightness} onChange={(e) => setBrightness(parseFloat(e.target.value))} className="w-16 accent-green-500" aria-label="Brightness" />
            </span>
          </div>
        )}

        {/* Camera modes (Google Earth 3D & Local 3D) */}
        {hasMission && engine !== "google2d" && (
          <div className="glass rounded-lg p-1 flex gap-0.5 border border-white/10 bg-[#06101f]/85">
            {[["orbit", "⟳ Orbit"], ["chase", "◎ Chase"], ["fpv", "◉ FPV"], ["top", "⊤ Top"]].map(([m, l]) => (
              <Btn key={m} on={cameraMode === m} onClick={() => setCameraMode(m)} title={`${m} camera`}>{l}</Btn>
            ))}
          </div>
        )}

        {/* Overlays & Add Waypoint */}
        <div className="glass rounded-lg p-1 flex gap-0.5 flex-wrap border border-white/10 bg-[#06101f]/85">
          {allRoutes.length > 1 && <Btn on={showAllRoutes} onClick={() => setShowAllRoutes((v) => !v)}>● 3 Routes</Btn>}
          <Btn on={showLabels} onClick={() => setShowLabels((v) => !v)}>Aa Labels</Btn>
          {engine === "glb" && (
            <>
              <Btn on={showBorder} onClick={() => setShowBorder((v) => !v)} title="Terrain data coverage border">▢ Border</Btn>
              {hasMission && <Btn on={showPlane} onClick={() => setShowPlane((v) => !v)} title="Cruise altitude plane">▭ Plane</Btn>}
              {hasMission && (
                <span className="flex items-center gap-1 px-1.5 text-[10px] text-slate-400" title="Stretch flight height above the ground so it is visible. Terrain itself is not stretched; impacts still show.">
                  ↕
                  <select value={String(heightMul)} onChange={(e) => setHeightMul(e.target.value === "auto" ? "auto" : Number(e.target.value))}
                    className="bg-transparent border border-white/10 rounded px-1 py-0.5 text-[10px] text-slate-200">
                    <option value="auto" className="bg-slate-900">Auto ×{hxShown}</option>
                    {[1, 2, 5, 10, 20].map((n) => <option key={n} value={n} className="bg-slate-900">{n === 1 ? "True scale" : `×${n}`}</option>)}
                  </select>
                </span>
              )}
              {hasMission && (
                <span className="flex items-center gap-1 px-1.5 text-[10px] text-slate-400" title="Drone & marker size">
                  ◦<input type="range" min={0.4} max={2} step={0.1} value={sizeMul} onChange={(e) => setSizeMul(parseFloat(e.target.value))} className="w-16 accent-green-500" aria-label="Marker size" />●
                </span>
              )}
            </>
          )}
          {onAddPoint && <Btn on={addMode} onClick={() => setAddMode((v) => !v)} title="Click terrain/map to add a waypoint">+ Waypoint</Btn>}
        </div>

        {/* 3-Route Color Legend (click to switch) */}
        {showAllRoutes && allRoutes.length > 0 && (
          <div className="glass rounded-lg px-2 py-1 border border-white/15 bg-[#06101f]/90 flex items-center gap-2 flex-wrap">
            {allRoutes.map((r) => {
              const col = ROUTE_COLORS[r.id] || r.color || "#38bdf8";
              const act = r.id === activeRouteId;
              return (
                <button key={r.id} onClick={() => onSelectRoute?.(r)}
                  className={`flex items-center gap-1.5 text-[9.5px] font-bold px-1.5 py-0.5 rounded transition ${act ? "bg-white/15 text-white" : "text-slate-300 hover:bg-white/10"}`}>
                  <span className="w-3.5 inline-block" style={{ borderTop: act ? `3px solid ${col}` : `2.5px dashed ${col}` }} />
                  <span style={{ color: col }}>{r.shortLabel || r.id}</span>
                </button>
              );
            })}
          </div>
        )}

        {engine === "glb" && hasMission && cameraMode === "orbit" && (
          <div className="text-[9px] text-slate-400 bg-black/50 rounded px-2 py-1">
            Drag ● waypoints / S / E pads across the terrain{addMode ? " · click terrain to add" : ""}
          </div>
        )}
      </div>

      {/* Clearance Legend (Local 3D) */}
      {engine === "glb" && hasMission && analysis?.available && (
        <div className="absolute bottom-16 left-3 z-10 glass rounded-lg px-2.5 py-2 border border-white/10 text-[9px] font-mono text-slate-300 space-y-0.5 pointer-events-none">
          <div className="text-slate-400 font-bold mb-0.5">CLEARANCE</div>
          <div><span style={{ color: CLEAR_COLORS.ok }}>━━</span> ≥ {analysis.minClearM} m</div>
          <div><span style={{ color: CLEAR_COLORS.low }}>━━</span> &lt; {analysis.minClearM} m</div>
          <div><span style={{ color: CLEAR_COLORS.hit }}>━━</span> terrain impact</div>
          <div><span style={{ color: "#94a3b8" }}>┄┄</span> ground track</div>
          {hxShown > 1 && <div className="text-amber-300 pt-0.5">↕ flight height drawn ×{hxShown} (not to scale)</div>}
        </div>
      )}

      {/* Cursor Readout (Google Earth 2D & Local 3D) */}
      {engine !== "google3d" && (
        <div className="absolute bottom-16 right-3 z-10 pointer-events-none">
          <div className="glass rounded-lg px-3 py-1.5 text-[10px] font-mono text-accent border border-accent/30 whitespace-nowrap bg-[#06101f]/85">
            {cursor
              ? <>Lat {cursor.lat.toFixed(5)} · Lng {cursor.lng.toFixed(5)} · Elev {cursor.alt != null ? `${Math.round(cursor.alt)} m` : "—"}
                {cursorDiff != null && <span style={{ color: cursorDiff < 0 ? "#ef4444" : "#94a3b8" }}> · {cursorDiff < 0 ? `${Math.round(-cursorDiff)} m ABOVE cruise` : `${Math.round(cursorDiff)} m below cruise`}</span>}</>
              : engine === "google2d" ? "Move cursor over Google Earth 2D" : (terrain.ready ? "Move cursor over terrain" : "Loading terrain data…")}
          </div>
        </div>
      )}

      {crashed && (
        <div className="absolute top-3 left-1/2 -translate-x-1/2 z-20 pointer-events-none">
          <div className="glass rounded-full px-3 py-1 border border-red-500/60 text-[10px] font-mono text-red-200 whitespace-nowrap bg-red-950/75">
            <b className="text-red-400 animate-pulse">💥 TERRAIN IMPACT</b> · enable ⛰ Terrain bypass or raise altitude
          </div>
        </div>
      )}

      {/* Active Engine Viewport */}
      {isGoogle ? (
        <GoogleEarthView
          mode={engine}
          path={path}
          allRoutes={allRoutes}
          activeRouteId={activeRouteId}
          analysis={analysis}
          simFrac={simFrac}
          crashed={crashed}
          altitudeM={altitudeM}
          cameraMode={cameraMode}
          mapStyle3D={google3DMode}
          mapStyle2D={google2DMode}
          showLabels={showLabels}
          showAllRoutes={showAllRoutes}
          addMode={addMode}
          showKeyModal={showKeyModal}
          onCloseKeyModal={() => setShowKeyModal(false)}
          onFallbackLocal={() => setEngine("glb")}
          onMovePoint={onMovePoint}
          onMoveStart={onMoveStart}
          onMoveEnd={onMoveEnd}
          onAddPoint={onAddPoint}
          onSelectRoute={onSelectRoute}
          onCursor={setCursor}
        />
      ) : (
        <>
          {!terrain.ready && <div className="absolute inset-0 z-10 grid place-items-center text-[12px] text-slate-400 pointer-events-none">Loading terrain…</div>}
          <ErrorBoundary>
            <Canvas camera={{ position: [12, 14, 12], fov: 50, near: 0.05 }}>
              <Exposure value={brightness} />
              <color attach="background" args={[night ? "#0d162e" : "#16253d"]} />
              {/* Distant fog only so nearby mountains stay crisp and bright */}
              <fog attach="fog" args={[night ? "#0d162e" : "#16253d", night ? 65 : 75, night ? 165 : 190]} />
              {/* Strong sky + warm earth bounce fill so shaded slopes never go black */}
              <hemisphereLight args={[night ? "#a5c4ff" : "#f0f9ff", night ? "#374166" : "#7a7262", night ? 1.05 : 1.35]} />
              <ambientLight intensity={night ? 0.65 : 0.9} color={night ? "#bfd4ff" : "#ffffff"} />
              {/* NW key sun / moonlight for crisp 3D hill-shading */}
              <directionalLight position={[-12, 18, -8]} intensity={night ? 1.75 : 2.6} color={night ? "#dbeafe" : "#fff9ed"} />
              {/* Opposing SE fill light so back-facing slopes remain clearly visible */}
              <directionalLight position={[14, 12, 14]} intensity={night ? 0.75 : 1.1} color={night ? "#93c5fd" : "#dbeafe"} />
              <Suspense fallback={null}>
                {terrain.ready && (
                  <MissionScene
                    bounds={terrain.bounds}
                    hasHeightmap={!!terrain.heightmap}
                    path={path}
                    allRoutes={allRoutes}
                    activeRouteId={activeRouteId}
                    showAllRoutes={showAllRoutes}
                    analysis={analysis}
                    simFrac={simFrac}
                    playing={playing}
                    crashed={crashed}
                    altitudeM={altitudeM}
                    night={night}
                    mapStyle={mapStyle}
                    cameraMode={cameraMode}
                    showPlane={showPlane}
                    showBorder={showBorder}
                    showLabels={showLabels}
                    addMode={addMode}
                    onAddPoint={onAddPoint}
                    onMovePoint={onMovePoint}
                    onMoveStart={onMoveStart}
                    onMoveEnd={onMoveEnd}
                    onCursor={setCursor}
                    autoRotate={!hasMission}
                    sizeMul={sizeMul}
                    heightMul={heightMul}
                    onHx={setHxShown}
                  />
                )}
              </Suspense>
            </Canvas>
          </ErrorBoundary>
        </>
      )}
    </div>
  );
}

useGLTF.preload(TERRAIN_URL);

/** Standalone page (unchanged route): Google Earth 3D / 2D + Local 3D terrain. */
export default function Terrain3D() {
  return <MissionTerrain3D />;
}