import * as THREE from '/vendor/three.module.js';

const SIDE = 8;
const SPACING = .91;
const EDGE = (SIDE - 1) * SPACING / 2;
const CAGE = 7.36;
const MIDPOINT = (SIDE - 1) / 2;
const HASH = /^[0-9a-f]{64}$/;
const restingRotation = { x: .43, y: -.76 };
const palette = [0x456377, 0x476c83, 0x47768e, 0x5fb4d6, 0x87cbea, 0xf1882a, 0xffa140, 0xffe0ad].map((color) => new THREE.Color(color));
const brightness = [0, 0, .035, .13, .2, .27, .33, .34];
const lerp = THREE.MathUtils.lerp;

function lattice() {
  const surface = [], interior = [];
  for (let z = 0; z < SIDE; z++) {
    for (let y = 0; y < SIDE; y++) {
      for (let x = 0; x < SIDE; x++) {
        const center = new THREE.Vector3(x - MIDPOINT, y - MIDPOINT, z - MIDPOINT).multiplyScalar(SPACING);
        const sort = (Math.imul(x + 1, 73856093) ^ Math.imul(y + 1, 19349663) ^ Math.imul(z + 1, 83492791)) >>> 0;
        const cell = { center, sort, layer: z / (SIDE - 1) };
        if ([x, y, z].some((coordinate) => coordinate === 0 || coordinate === SIDE - 1)) surface.push(cell);
        else if (sort % 3 === 0) interior.push(cell);
      }
    }
  }
  // Spread the 256 indexed bits across all six faces. The remaining voxels
  // form the structure and never display a hash bit.
  surface.sort((a, b) => a.sort - b.sort);
  return [...surface, ...interior];
}

function voxelGeometry() {
  const half = .25;
  const face = new THREE.Shape();
  face.moveTo(-half, -half);
  face.lineTo(half, -half);
  face.lineTo(half, half);
  face.lineTo(-half, half);
  face.closePath();
  return new THREE.ExtrudeGeometry(face, {
    depth: half * 2, steps: 1, bevelEnabled: true, bevelSegments: 1, bevelThickness: .042, bevelSize: .033,
  }).translate(0, 0, -half);
}

function cageCorners() {
  const points = [];
  for (const x of [-1, 1]) for (const y of [-1, 1]) for (const z of [-1, 1]) {
    const center = new THREE.Vector3(x, y, z).multiplyScalar(CAGE / 2);
    points.push(center, center.clone().add(new THREE.Vector3(-x * .36, 0, 0)));
    points.push(center, center.clone().add(new THREE.Vector3(0, -y * .36, 0)));
    points.push(center, center.clone().add(new THREE.Vector3(0, 0, -z * .36)));
  }
  return new THREE.BufferGeometry().setFromPoints(points);
}

function glowTexture() {
  const source = document.createElement('canvas');
  source.width = source.height = 64;
  const context = source.getContext('2d');
  const falloff = context.createRadialGradient(32, 32, 0, 32, 32, 32);
  falloff.addColorStop(0, '#fff');
  falloff.addColorStop(.23, '#fffc');
  falloff.addColorStop(.53, '#fff3');
  falloff.addColorStop(1, '#fff0');
  context.fillStyle = falloff;
  context.fillRect(0, 0, 64, 64);
  return new THREE.CanvasTexture(source);
}

export class BitcoinCube {
  constructor(canvas) {
    this.canvas = canvas;
    this.active = false;
    this.motion = false;
    this.disposed = false;
    this.frame = 0;
    this.lastFrame = null;
    this.elapsed = 0;
    this.pointer = { x: 0, y: 0 };
    this.scanAge = 0;
    this.scanDuration = 0;
    this.bits = new Uint8Array(256);
    this.renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: 'low-power' });
    this.renderer.setClearColor(0x111315, 0);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
    this.scene = new THREE.Scene();
    this.camera = new THREE.OrthographicCamera(-8, 8, 6, -6, .1, 60);
    this.camera.position.z = 22;
    this.volume = new THREE.Group();
    this.volume.rotation.set(restingRotation.x, restingRotation.y, 0);
    this.scene.add(this.volume);

    this.cells = lattice();
    this.voxels = new THREE.InstancedMesh(voxelGeometry(), new THREE.MeshLambertMaterial(), this.cells.length);
    const matrix = new THREE.Matrix4();
    for (const [index, cell] of this.cells.entries()) {
      this.voxels.setMatrixAt(index, matrix.makeTranslation(cell.center.x, cell.center.y, cell.center.z));
      cell.dark = new THREE.Color(index < 256 ? (cell.sort % 2 ? 0x25323b : 0x2c3a44) : 0x1b242b);
    }
    this.volume.add(this.voxels);

    const glowPositions = this.cells.slice(0, 256).flatMap(({ center }) => center.toArray().map((coordinate) => (
      Math.abs(coordinate) === EDGE ? coordinate + Math.sign(coordinate) * .33 : coordinate
    )));
    const glowGeometry = new THREE.BufferGeometry();
    glowGeometry.setAttribute('position', new THREE.Float32BufferAttribute(glowPositions, 3));
    glowGeometry.setAttribute('color', new THREE.Float32BufferAttribute(new Float32Array(256 * 3), 3));
    this.glow = new THREE.Points(glowGeometry, new THREE.PointsMaterial({
      map: glowTexture(), size: 30, sizeAttenuation: false, vertexColors: true,
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    }));
    this.volume.add(this.glow);

    const box = new THREE.BoxGeometry(CAGE, CAGE, CAGE);
    const cage = new THREE.LineSegments(new THREE.EdgesGeometry(box), new THREE.LineBasicMaterial({
      color: 0xb8793d, transparent: true, opacity: .45,
    }));
    box.dispose();
    const corners = new THREE.LineSegments(cageCorners(), new THREE.LineBasicMaterial({ color: 0xf7a756 }));
    const border = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([x, y]) => (
      new THREE.Vector3(x * CAGE / 2, y * CAGE / 2, 0)
    ));
    this.scan = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(border), new THREE.LineBasicMaterial({
      transparent: true, color: 0xffb356, depthTest: false, depthWrite: false,
    }));
    this.scan.visible = false;
    this.volume.add(cage, corners, this.scan);
    this.scene.add(new THREE.HemisphereLight(0xcce5ff, 0x725247, 1.53));
    const keyLight = new THREE.DirectionalLight(0xdbeeff, 1.75);
    keyLight.position.set(1, 10, 5);
    const rimLight = new THREE.DirectionalLight(0xff9a4c, .9);
    rimLight.position.set(-6, -1, -3);
    this.scene.add(keyLight, rimLight);

    this.paint();
    this.voxels.instanceColor.setUsage(THREE.DynamicDrawUsage);
    this.glow.geometry.attributes.color.setUsage(THREE.DynamicDrawUsage);
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(canvas);
    this.onContextLost = () => this.fail();
    this.onPointerMove = (event) => {
      if (!this.motion || event.pointerType === 'touch') return;
      const bounds = canvas.getBoundingClientRect();
      this.pointer.x = (event.clientX - bounds.left) / bounds.width - .5;
      this.pointer.y = (event.clientY - bounds.top) / bounds.height - .5;
    };
    this.onPointerLeave = () => { this.pointer.x = this.pointer.y = 0; };
    canvas.addEventListener('webglcontextlost', this.onContextLost);
    canvas.addEventListener('pointermove', this.onPointerMove);
    canvas.addEventListener('pointerleave', this.onPointerLeave);
    this.resize();
  }

  setBlock(hash, { newTip = false } = {}) {
    if (this.disposed || typeof hash !== 'string' || !HASH.test(hash) || this.hash === hash) return;
    this.hash = hash;
    for (let index = 0; index < this.bits.length; index++) {
      const digit = parseInt(hash[Math.floor(index / 4)], 16);
      this.bits[index] = (digit >> (3 - index % 4)) & 1;
    }
    this.tip = newTip;
    this.scanAge = 0;
    this.scanDuration = this.motion ? (newTip ? 1.7 : 1.05) : 0;
    this.paint();
    if (this.active) this.render();
  }

  setActive(active) {
    if (this.disposed || this.active === active) return;
    this.active = active;
    if (active) {
      this.render();
      this.schedule();
    } else this.cancel();
  }

  setMotion(enabled) {
    if (this.disposed || this.motion === enabled) return;
    this.motion = enabled;
    if (enabled) this.schedule();
    else {
      this.cancel();
      this.scanDuration = 0;
      this.paint();
      if (this.active) this.render();
    }
  }

  paint() {
    const progress = this.scanDuration ? this.scanAge / this.scanDuration : 1;
    const color = new THREE.Color();
    const glow = this.glow.geometry.attributes.color;
    for (const [index, cell] of this.cells.entries()) {
      color.copy(cell.dark);
      const tint = (cell.sort >>> 8) % palette.length;
      const sweep = Math.max(0, 1 - Math.abs(progress * 1.24 - .12 - cell.layer) * 8);
      const revealed = progress >= 1 || cell.layer <= progress;
      if (this.bits[index]) {
        color.lerp(palette[tint], revealed ? .76 + sweep * .24 : .28);
        const strength = brightness[tint] * (revealed ? 1 + sweep * (this.tip ? 1.9 : .8) : .14);
        const { r, g, b } = palette[tint];
        glow.setXYZ(index, r * strength, g * strength, b * strength);
      } else if (index < 256) glow.setXYZ(index, 0, 0, 0);
      this.voxels.setColorAt(index, color);
    }
    this.voxels.instanceColor.needsUpdate = true;
    glow.needsUpdate = true;
    this.scan.visible = progress < 1;
    this.scan.position.z = CAGE * (progress - .5);
    this.scan.material.opacity = Math.sin(progress * Math.PI) * (this.tip ? .77 : .42);
  }

  resize() {
    if (this.disposed) return;
    const { clientWidth: width, clientHeight: height } = this.canvas;
    if (!width || !height) return;
    const aspect = width / height;
    const halfHeight = Math.max(6.5, 6.35 / aspect);
    this.camera.left = -halfHeight * aspect;
    this.camera.right = halfHeight * aspect;
    this.camera.top = halfHeight;
    this.camera.bottom = -halfHeight;
    this.camera.updateProjectionMatrix();
    this.glow.material.size = Math.min(40, Math.max(18, height * .097));
    this.renderer.setSize(width, height, false);
    this.render();
  }

  cancel() {
    if (this.frame) cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.lastFrame = null;
  }

  schedule() {
    if (this.frame || !this.active || !this.motion || this.disposed) return;
    this.frame = requestAnimationFrame((time) => {
      const delta = this.lastFrame === null ? 0 : Math.min(.045, (time - this.lastFrame) / 1000);
      this.frame = 0;
      this.lastFrame = time;
      this.elapsed += delta;
      const targetX = restingRotation.x + Math.sin(this.elapsed * .57) * .11 + this.pointer.y * .19;
      const targetY = restingRotation.y + Math.sin(this.elapsed * .68) * .49 + this.pointer.x * .28;
      this.volume.rotation.x = lerp(this.volume.rotation.x, targetX, .09);
      this.volume.rotation.y = lerp(this.volume.rotation.y, targetY, .09);
      this.volume.position.y = Math.sin(this.elapsed * 1.05) * .16;
      if (this.scanAge < this.scanDuration) {
        this.scanAge = Math.min(this.scanDuration, this.scanAge + delta);
        this.paint();
      }
      this.render();
      this.schedule();
    });
  }

  render() {
    try { this.renderer.render(this.scene, this.camera); }
    catch { this.fail(); }
  }

  fail() {
    this.dispose();
    this.canvas.dispatchEvent(new Event('cube-unavailable'));
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.cancel();
    this.resizeObserver.disconnect();
    this.canvas.removeEventListener('webglcontextlost', this.onContextLost);
    this.canvas.removeEventListener('pointermove', this.onPointerMove);
    this.canvas.removeEventListener('pointerleave', this.onPointerLeave);
    this.scene.traverse((object) => {
      if (object.isInstancedMesh) object.dispose();
      object.geometry?.dispose();
      object.material?.map?.dispose();
      object.material?.dispose();
    });
    this.renderer.dispose();
  }
}
