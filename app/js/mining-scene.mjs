import * as THREE from '/vendor/three.module.js';

// Cosmetic renderer only. State arrives from the controller; nothing here draws
// a game result, evaluates a bet, predicts collapse, or changes a payout.
const TAU = Math.PI * 2;
const CUT_Y = -2.37;
const DRILL_Z = .73;
const PHASES = new Set(['ready', 'queued', 'active', 'extracted', 'settling', 'paid', 'collapsed', 'void']);
const clamp = THREE.MathUtils.clamp;
const lerp = THREE.MathUtils.lerp;
let instanceId = 0;

function randomSource(seed = 71237) {
  return () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
}

function valueNoise(x, y, salt = 0) {
  const ix = Math.floor(x), iy = Math.floor(y);
  let u = x - ix, v = y - iy;
  u *= u * (3 - 2 * u); v *= v * (3 - 2 * v);
  const sample = (a, b) => {
    let h = Math.imul(a + salt, 374761393) + Math.imul(b, 668265263);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
  };
  return lerp(lerp(sample(ix, iy), sample(ix + 1, iy), u), lerp(sample(ix, iy + 1), sample(ix + 1, iy + 1), u), v);
}

function rockTexture() {
  const width = 960, height = 576;
  const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const pixels = ctx.createImageData(width, height), data = pixels.data, grain = randomSource(113);
  for (let j = 0; j < height; j++) {
    const y = (1 - j / height) * 10 - 5;
    for (let i = 0; i < width; i++) {
      const x = i / width * 24 - 12;
      const large = valueNoise(x * .61, y * .9, 4), medium = valueNoise(x * 2.6, y * 3.3, 9);
      const chips = valueNoise(x * 10.4, y * 11.3, 14);
      const displacement = valueNoise(x * .56, y * .74, 5) * 1.9 + medium * .27 + chips * .09;
      const bedding = y - .49 * x + displacement + .86 * Math.sin(x * .44 + y * .29);
      const mainVein = Math.abs(Math.sin(bedding * 1.57 + .9));
      const branches = Math.abs(Math.sin(bedding * 3.03 - x * .28 + large));
      const oxidation = clamp((.16 - mainVein) * 5, 0, 1) + clamp((.074 - branches) * 5, 0, .27);
      const flecks = clamp((chips + medium - 1.1) * 1.5, .02, .82);
      const mineral = oxidation * (.28 + large * .66) * (.41 + flecks);
      const fault = Math.abs(Math.sin(1.8 * x + .91 * y + 4.6 * large + .36 * medium));
      const seam = clamp((.094 - fault) * 190, 0, 16) * clamp((medium - .23) * 3, 0, 1);
      const tone = 31 + large * 46 + medium * 34 + chips * 25 + grain() * 20 - seam;
      const n = (j * width + i) * 4;
      data[n] = tone * .95 + mineral * 139;
      data[n + 1] = tone * .94 + mineral * 83;
      data[n + 2] = tone * .91 + mineral * 38;
      data[n + 3] = 255;
    }
  }
  ctx.putImageData(pixels, 0, 0);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  return texture;
}

function rockMesh(rows, columns, point, material) {
  const random = randomSource(461), vertices = [], colors = [], uv = [], normals = [];
  const grid = Array.from({ length: rows }, (_, j) => Array.from({ length: columns }, (_, i) => {
    const [x, y, z, shade] = point(i, j, random);
    return { position: new THREE.Vector3(x, y, z), normal: new THREE.Vector3(), shade };
  }));
  const faces = [], edge1 = new THREE.Vector3(), edge2 = new THREE.Vector3(), normal = new THREE.Vector3();
  function triangle(a, b, c) {
    const faceNormal = new THREE.Vector3().crossVectors(edge1.subVectors(b.position, a.position), edge2.subVectors(c.position, a.position));
    a.normal.add(faceNormal); b.normal.add(faceNormal); c.normal.add(faceNormal);
    faces.push({ corners: [a, b, c], normal: faceNormal.normalize() });
  }
  for (let row = 0; row < rows - 1; row++) {
    for (let column = 0; column < columns - 1; column++) {
      const a = grid[row][column], b = grid[row][column + 1];
      const c = grid[row + 1][column], d = grid[row + 1][column + 1];
      if (random() < .5) {
        triangle(a, b, c); triangle(b, d, c);
      } else {
        triangle(a, b, d); triangle(a, d, c);
      }
    }
  }
  for (const row of grid) for (const corner of row) corner.normal.normalize();
  for (const face of faces) {
    const facetShade = .89 + random() * .19;
    for (const corner of face.corners) {
      const { x, y, z } = corner.position;
      const blend = .59 * clamp((face.normal.dot(corner.normal) + .2) * 1.25, 0, 1);
      normal.copy(face.normal).lerp(corner.normal, blend).normalize();
      vertices.push(x, y, z); normals.push(normal.x, normal.y, normal.z);
      uv.push((x + z * .64 + 12) / 24, (y + z * .22 + 5) / 10);
      const light = corner.shade * facetShade;
      colors.push(light, light, light);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  return new THREE.Mesh(geometry, material);
}

function wallProfile(side, y) {
  const shoulder = Math.max(.0, y - 2.42), foot = Math.max(0, -y - 1.6);
  const edge = 2.37 - shoulder * shoulder * .41 - foot * .37 + .29 * Math.sin(y * 1.51 + side);
  return side * (edge + (valueNoise(y * 1.96, side, 2) - .5) * .64);
}

function rockWall(side, material) {
  const rows = 30, columns = 31;
  return rockMesh(rows, columns, (i, j, random) => {
    const across = (i - 8) / (columns - 9), y = j * .341 - 4.65 + (random() - .5) * .26;
    let x = wallProfile(side, y), z;
    if (across < 0) {
      const step = -across * 2.5;
      x += side * (-.98 * step + (random() - .5) * .49 * step);
      z = 1.04 - step * 6.8 + (random() - .5) * .57;
    } else {
      x += side * (across * 15 + (random() - .5) * .46);
      z = 1.04 + Math.sin(y * 1.31 + x * .72) * .22 + valueNoise(x * 1.53, y * 1.21, 12) * .81;
      z += (random() - .5) * .49 - across * .38;
    }
    const highlight = side < 0 ? .83 : .56 - Math.min(.47, Math.max(0, x - 1.3) * .115);
    return [x, y, z, highlight * (across >= 0 ? 1 : 1 + across * .82)];
  }, material);
}

function quarryHeight(x, z) {
  const radius = Math.hypot(x, z - DRILL_Z);
  const roughness = valueNoise(x * 1.5, z * 2.45, 73) * .6;
  const mound = (1 - clamp((radius - .68) / 3.25, 0, 1)) * 1.1;
  const hole = Math.max(0, 1 - radius / .69) * .97;
  return -3.59 + mound + roughness - hole;
}

function quarryFloor(material) {
  return rockMesh(20, 33, (i, j, random) => {
    const x = (i - 16) * .51 + (random() - .5) * .35;
    const z = (j - 8) * .56 + .67 + (random() - .5) * .39;
    return [x, quarryHeight(x, z) + random() * .16, z, clamp(.53 + z * .097, .27, .79)];
  }, material);
}

function chipGeometry() {
  const geometry = new THREE.IcosahedronGeometry(1, 0), points = geometry.attributes.position;
  for (let i = 0; i < points.count; i++) {
    const x = points.getX(i), y = points.getY(i), z = points.getZ(i);
    const size = .69 + valueNoise(x * 2 + y, z * 3, 45) * .55;
    points.setXYZ(i, x * size, y * size, z * size);
  }
  geometry.computeVertexNormals();
  return geometry;
}

function studioEnvironment(renderer) {
  const stage = new THREE.Scene(); stage.background = new THREE.Color(0x343b43);
  const resources = [];
  const panel = (color, width, height, x, y, z) => {
    const geometry = new THREE.PlaneGeometry(width, height);
    const material = new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.set(x, y, z); mesh.lookAt(0, 0, 0); stage.add(mesh);
    resources.push(geometry, material);
  };
  panel(0xffffff, 2.6, 9, -4, 1, 4);
  panel(0xc7d5df, .8, 9, 4, 0, 3);
  panel(0xfaf2df, 6, 2, 0, 5, 0);
  panel(0x090d13, 3, 8, 0, 0, 5);
  panel(0xe4e6df, .65, 7, -1.1, 1, -4);
  const generator = new THREE.PMREMGenerator(renderer);
  const target = generator.fromScene(stage, .04, .1, 30);
  generator.dispose(); resources.forEach((resource) => resource.dispose());
  return target;
}

// A solid helicoid, with continuous top/bottom faces and closed inner/outer
// edges. It is a machined ribbon around the spindle, not stacked rotated boxes.
function augerFlight(height = 3.13, turns = 3.72, segments = 280) {
  const vertices = [], indices = [];
  for (let i = 0; i <= segments; i++) {
    const t = i / segments, angle = turns * TAU * t;
    const taper = Math.pow(Math.min(t / .34, 1), .64);
    const inner = .105 + .237 * Math.pow(t, .64);
    const outer = inner + .52 * taper;
    const thickness = .047 + .088 * taper;
    for (const [radius, edge] of [[inner, -1], [outer, -1], [inner, 1], [outer, 1]]) {
      vertices.push(Math.cos(angle) * radius, t * height + edge * thickness / 2, Math.sin(angle) * radius);
    }
    if (i < segments) {
      const n = i * 4;
      for (const [a, b, c, d] of [[0, 1, 4, 5], [3, 2, 7, 6], [2, 0, 6, 4], [1, 3, 5, 7]]) {
        indices.push(n + a, n + b, n + c, n + b, n + d, n + c);
      }
    }
  }
  indices.push(0, 2, 1, 1, 2, 3);
  const end = segments * 4; indices.push(end, end + 1, end + 2, end + 1, end + 3, end + 2);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
  geometry.setIndex(indices); geometry.computeVertexNormals();
  return geometry;
}

function bitcoinTexture() {
  const canvas = document.createElement('canvas'); canvas.width = canvas.height = 256;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.fillStyle = '#fff8e9';
  ctx.font = 'bold 185px Arial, sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillText('B', 125, 137);
  ctx.fillRect(101, 28, 9, 26); ctx.fillRect(126, 28, 9, 26);
  ctx.fillRect(101, 210, 9, 20); ctx.fillRect(126, 210, 9, 20);
  const texture = new THREE.CanvasTexture(canvas); texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

function glowTexture() {
  const canvas = document.createElement('canvas'); canvas.width = canvas.height = 128;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const gradient = ctx.createRadialGradient(64, 64, 2, 64, 64, 64);
  gradient.addColorStop(0, 'rgba(255,213,153,.75)');
  gradient.addColorStop(.2, 'rgba(255,126,31,.3)'); gradient.addColorStop(1, 'rgba(255,95,10,0)');
  ctx.fillStyle = gradient; ctx.fillRect(0, 0, 128, 128);
  return new THREE.CanvasTexture(canvas);
}

function fallbackMarkup(id) {
  return `<svg viewBox="0 0 960 700" role="img" aria-label="Steel drilling rig in a cutaway of a rock shaft" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="steel-${id}"><stop stop-color="#333d44"/><stop offset=".37" stop-color="#8f9ca4"/><stop offset=".51" stop-color="#c8d3d5"/><stop offset=".62" stop-color="#65727a"/><stop offset="1" stop-color="#293137"/></linearGradient>
    <linearGradient id="teeth-${id}" x2="0" y2="1"><stop stop-color="#d3dbdd"/><stop offset=".44" stop-color="#858f94"/><stop offset="1" stop-color="#293238"/></linearGradient>
    <linearGradient id="enamel-${id}"><stop stop-color="#83431d"/><stop offset=".32" stop-color="#d97729"/><stop offset=".66" stop-color="#f6a044"/><stop offset="1" stop-color="#8d4c25"/></linearGradient>
    <linearGradient id="rock-${id}" x2=".84" y2="1"><stop stop-color="#1a2125"/><stop offset=".56" stop-color="#30383a"/><stop offset="1" stop-color="#151b1e"/></linearGradient>
    <radialGradient id="chamber-${id}" cx=".49" cy=".46" r=".61"><stop stop-color="#414850"/><stop offset=".56" stop-color="#20262c"/><stop offset="1" stop-color="#101517" stop-opacity=".01"/></radialGradient>
    <radialGradient id="worklight-${id}"><stop stop-color="#ffb151" stop-opacity=".66"/><stop offset=".28" stop-color="#cc7032" stop-opacity=".42"/><stop offset="1" stop-color="#a15026" stop-opacity="0"/></radialGradient>
    <filter id="grain-${id}" x="0" y="0" width="100%" height="100%"><feTurbulence baseFrequency=".12" numOctaves="3" seed="23" stitchTiles="stitch"/><feColorMatrix type="saturate" values="0"/><feComposite in2="SourceGraphic" operator="in"/><feBlend in2="SourceGraphic" mode="soft-light"/></filter>
  </defs>
  <path d="M107 0H861V700H107Z" fill="url(#chamber-${id})"/>
  <g fill="url(#rock-${id})" filter="url(#grain-${id})">
    <path d="M-250 0H339L377 27 353 66 371 91 333 141 341 163 298 190 321 222 298 258 325 268 314 303 336 349 317 398 353 423 328 464 371 476 358 528 384 542 363 590 424 631 379 700H-250Z"/>
    <path d="M1620 0H617L590 35 609 77 570 109 592 145 558 181 586 220 566 256 602 300 581 356 612 378 586 422 607 455 577 480 589 528 552 564 588 606 552 643 588 700H1620Z" opacity=".72"/>
    <path d="M-250 643L0 632 135 620 212 640 281 615 335 613 370 590 410 603 432 579 477 587 504 584 527 609 565 576 598 600 646 612 716 637 794 624 960 643H1620V700H-250Z"/>
  </g>
  <g fill="none" stroke-linejoin="round">
    <path d="M0 430L75 383 106 392 151 349 187 347 221 298 258 302 317 269M0 460L134 395 159 395 207 365 244 356 290 312 315 307M96 388L72 333 96 305 108 261 77 206 97 184 84 146M180 346L171 305 186 279 171 239 199 220 225 181 227 155M292 75L263 103 287 119 252 148 228 155 199 150 190 164 154 177M334 469L296 481 250 469 222 508 174 503 152 543 75 536 41 565M579 436L635 463 650 493 701 508 716 526 782 547 832 577 892 570 960 602" stroke="#0b0f11" stroke-opacity=".67" stroke-width="6"/>
    <path d="M0 426L75 379 106 388 151 345 187 343 221 294 258 298 317 265M180 342L171 301 186 275 171 235 199 216 225 177 227 151M334 465L296 477 250 465 222 504 174 499 152 539 75 532 41 561M579 432L635 459 650 489 701 504 716 522 782 543 832 573 892 566 960 598" stroke="#b37b43" stroke-opacity=".42" stroke-width="2"/>
    <path d="M266 155L286 174 265 198 277 224 298 242M313 358L282 373 277 414 245 435M187 542L200 579 166 608M604 172L642 194 648 241 689 260 677 302 724 341 713 398M610 376L641 387 668 378 700 396 713 398 757 412 808 398" stroke="#77827c" stroke-opacity=".32" stroke-width="2"/>
  </g>
  <path d="M347 0H613V40L583 59H376L347 42Z" fill="#252f35" stroke="#53616b" stroke-width="3"/>
  <path d="M392 0V241M568 0V241" stroke="#20272b" stroke-width="27"/><path d="M389 0V233M565 0V233" stroke="url(#steel-${id})" stroke-width="6"/>
  <ellipse data-fallback-glow cx="479" cy="586" rx="171" ry="100" fill="url(#worklight-${id})"/>
  <g data-fallback-auger>
    <path d="M460 -55H500V213H460Z" fill="url(#steel-${id})"/>
    <path d="M417 179L432 155H528L544 179V253L530 278H430L416 253Z" fill="#263035" stroke="#667079" stroke-width="2"/>
    <path d="M418 184L437 171H524L542 186V246L526 257H434L418 245Z" fill="url(#enamel-${id})"/>
    <path d="M405 190H417V244H405ZM543 190H555V244H543Z" fill="#282f35"/>
    <rect x="448" y="181" width="64" height="64" rx="5" fill="#1a2023" stroke="#b1672f"/>
    <path d="M468 199h16c12 0 12 14 0 14h-16m0 0h17c13 0 13 15 0 15h-17v-29m7-7v7m9-7v7m-9 29v7m9-7v7" fill="none" stroke="#ffb85e" stroke-width="3"/>
    <path d="M437 272H523L502 307H458Z" fill="url(#steel-${id})" stroke="#737e82" stroke-width="2"/>
    <path d="M458 300H502L495 523 481 581 468 523Z" fill="url(#steel-${id})"/>
    <g fill="url(#teeth-${id})" stroke="#8e999e" stroke-width="1.25">
      <path d="M441 304Q498 300 535 323L550 339Q540 356 467 377L421 371Q422 360 457 347 520 337 521 327Q488 313 441 310Z"/>
      <path d="M427 369Q478 363 533 387L546 397Q539 416 464 438L426 431Q426 419 463 409 518 397 518 390Q484 378 427 375Z"/>
      <path d="M432 428Q485 424 526 446L539 454Q529 471 468 492L438 487Q437 478 467 468 508 459 507 449Q475 436 432 434Z"/>
      <path d="M441 485Q484 478 515 496L523 504Q513 520 472 540L452 535Q452 526 475 517 501 507 497 501Q472 493 441 491Z"/>
      <path d="M453 534Q487 529 502 544L500 552 480 578 469 570 486 550Q475 541 453 540Z"/>
    </g>
  </g>
  <g data-fallback-debris opacity="0" fill="#514237" stroke="#7c6247" stroke-width="1.4">
    <path d="M384 610L399 574 436 568 447 602 433 622Z M426 605L451 552 486 546 510 601 464 623Z M488 618L513 572 552 579 569 611 534 634Z M531 620L550 596 581 600 592 624 559 642Z"/>
  </g>
  <path d="M-250 684L0 684 91 656 130 663 180 634 237 652 257 637 294 654 336 648 382 674 429 669 464 683 549 661 606 682 675 647 743 669 809 661 869 678 960 664H1620V700H-250Z" fill="#151b1d" stroke="#303332" stroke-width="2"/>
  </svg>`;
}

export class MiningScene {
  constructor({ canvas, host, fallback, centered = false, travel = 0 } = {}) {
    this.canvas = canvas || document.getElementById('mining-canvas');
    this.host = host || document.getElementById('scene-host');
    this.fallback = fallback || document.getElementById('scene-fallback');
    this.centered = centered;
    this.travel = travel;
    this.state = { phase: 'ready', multiplier: 1, depth: 0 };
    this.paused = false;
    this.disposed = false; this.raf = 0; this.lastTime = 0; this.elapsed = 0;
    this.angle = .37; this.heat = 0; this.tipY = -2.17; this.transitionUntil = 0; this.phaseStartedAt = 0;
    this.tilt = 0;
    this.visible = !document.hidden; this.intersecting = true;
    this.media = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    this.reduced = this.media?.matches || false;
    this._frame = (time) => this.frame(time);
    this._onVisibility = () => {
      this.visible = !document.hidden; this.lastTime = 0;
      if (this.visible && this.intersecting) this.renderOnce();
      this.schedule();
    };
    this._onMotion = (event) => { this.reduced = event.matches; this.lastTime = 0; this.renderOnce(); this.schedule(); };
    this._onResize = () => this.resize();
    this._onContextLost = (event) => { event.preventDefault(); this.showFallback(); };
    document.addEventListener('visibilitychange', this._onVisibility);
    this.media?.addEventListener?.('change', this._onMotion);
    if (typeof ResizeObserver !== 'undefined' && this.host) {
      this.resizeObserver = new ResizeObserver(this._onResize); this.resizeObserver.observe(this.host);
    } else window.addEventListener('resize', this._onResize);
    if (typeof IntersectionObserver !== 'undefined' && this.host) {
      this.intersectionObserver = new IntersectionObserver(([entry]) => {
        const wasIntersecting = this.intersecting;
        this.intersecting = entry.isIntersecting; this.lastTime = 0;
        if (!wasIntersecting && this.intersecting && this.visible) this.renderOnce();
        this.schedule();
      }); this.intersectionObserver.observe(this.host);
    }
    try {
      if (!this.canvas || !this.host) throw new Error('Scene host unavailable');
      const attributes = { alpha: true, antialias: true, depth: true, stencil: false, powerPreference: 'high-performance' };
      const context = this.canvas.getContext('webgl2', attributes) || this.canvas.getContext('webgl', attributes);
      if (!context) throw new Error('WebGL unavailable');
      this.renderer = new THREE.WebGLRenderer({ canvas: this.canvas, context, ...attributes });
      this.renderer.outputColorSpace = THREE.SRGBColorSpace;
      this.renderer.toneMapping = THREE.ACESFilmicToneMapping; this.renderer.toneMappingExposure = 1.1;
      this.renderer.setClearColor(0x101419, 0);
      this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, this.host.clientWidth < 600 ? 1.5 : 2));
      this.scene = new THREE.Scene(); this.scene.fog = new THREE.Fog(0x141a1e, 11.75, 24);
      this.camera = new THREE.OrthographicCamera(-4, 4, 4, -4, .1, 50);
      this.camera.position.set(1.95, 1.92, 12); this.camera.lookAt(0, .21, 0);
      this.environment = studioEnvironment(this.renderer); this.scene.environment = this.environment.texture;
      const key = new THREE.DirectionalLight(0xc7d9ed, 2.65); key.position.set(-5, 4, 6); this.scene.add(key);
      const rim = new THREE.DirectionalLight(0xa6bace, 2.1); rim.position.set(3, 4, -4); this.scene.add(rim);
      this.scene.add(new THREE.HemisphereLight(0x9babbb, 0x292328, .97));
      this.cutLight = new THREE.PointLight(0xff8d39, 12, 6.4, 2);
      this.cutLight.position.set(-.22, CUT_Y + .29, DRILL_Z + .37); this.scene.add(this.cutLight);
      this.boreLight = new THREE.PointLight(0x879bab, 12, 5.4, 2);
      this.boreLight.position.set(-.3, 2.52, -1.8); this.scene.add(this.boreLight);
      this.extraTextures = [];
      this.buildEarth(); this.buildDrill(); this.buildDust();
      this.canvas.addEventListener('webglcontextlost', this._onContextLost, false);
      this.host.dataset.renderer = 'webgl'; this.canvas.hidden = false; this.canvas.style.removeProperty('display');
      if (this.fallback) { this.fallback.hidden = true; this.fallback.style.display = 'none'; }
      this.resize();
    } catch {
      this.showFallback();
    }
  }

  buildEarth() {
    const random = randomSource(1523), texture = rockTexture();
    const rock = new THREE.MeshStandardMaterial({ map: texture, bumpMap: texture, bumpScale: .11,
      roughness: .93, envMapIntensity: .12, vertexColors: true, side: THREE.DoubleSide });
    if (texture) this.extraTextures.push(texture);
    for (const side of [-1, 1]) this.scene.add(rockWall(side, rock));
    this.scene.add(quarryFloor(rock));
    this.scene.add(rockMesh(17, 21, (i, j, jitter) => [
      (i - 10) * .41 + (jitter() - .5) * .46,
      j * .54 - 4.3 + (jitter() - .5) * .21,
      -5.19 + jitter() * .62,
      .31 + jitter() * .2,
    ], rock));

    const geometry = chipGeometry();
    const looseRock = new THREE.MeshStandardMaterial({ roughness: .94, envMapIntensity: .18 });
    const rubble = new THREE.InstancedMesh(geometry, looseRock, 95);
    const dummy = new THREE.Object3D(), color = new THREE.Color();
    for (let i = 0; i < rubble.count; i++) {
      const distance = .78 + random() ** 1.56 * 6.2;
      const bearing = random() * TAU;
      const x = Math.cos(bearing) * distance, z = DRILL_Z + Math.sin(bearing) * distance;
      const size = .056 + random() ** 2 * (distance > 2.1 ? .51 : .26);
      dummy.position.set(x, quarryHeight(x, z) + size * .18, z);
      dummy.rotation.set(random() * TAU, random() * TAU, random() * TAU);
      dummy.scale.set(size * 1.42, size * .78, size * .89); dummy.updateMatrix();
      color.set(i % 15 === 0 && distance < 2.5 ? 0x775331 : i % 4 === 0 ? 0x474847 : 0x343535);
      color.multiplyScalar(.57 + random() * .58);
      rubble.setMatrixAt(i, dummy.matrix); rubble.setColorAt(i, color);
    }
    this.scene.add(rubble);

    const backGlowMap = glowTexture();
    if (backGlowMap) this.extraTextures.push(backGlowMap);
    this.glowMaterial = new THREE.SpriteMaterial({ map: backGlowMap, transparent: true, opacity: .2, depthWrite: false, blending: THREE.AdditiveBlending });
    this.glow = new THREE.Sprite(this.glowMaterial);
    this.glow.position.set(0, CUT_Y + .11, DRILL_Z + .46);
    this.glow.scale.set(3.7, 2.9, 1); this.scene.add(this.glow);
  }

  buildDrill() {
    // Move the complete assembly independently of the rotor and its vibration.
    this.carriage = new THREE.Group(); this.scene.add(this.carriage);
    this.rig = new THREE.Group(); this.carriage.add(this.rig);
    this.rotor = new THREE.Group(); this.rig.add(this.rotor);
    const steel = new THREE.MeshStandardMaterial({ color: 0xc9d0d1, metalness: .86, roughness: .3, envMapIntensity: 1.22 });
    const machined = new THREE.MeshStandardMaterial({ color: 0x758087, metalness: .89, roughness: .31, envMapIntensity: 1.17 });
    const gunmetal = new THREE.MeshStandardMaterial({ color: 0x292f32, metalness: .79, roughness: .39, envMapIntensity: 1.05 });
    const enamel = new THREE.MeshStandardMaterial({ color: 0xe08227, metalness: .37, roughness: .34, envMapIntensity: .8 });
    const plate = new THREE.MeshStandardMaterial({ color: 0x171b1b, metalness: .42, roughness: .49 });
    const rubber = new THREE.MeshStandardMaterial({ color: 0x171c1e, roughness: .73 });
    const add = (parent, geometry, material, x, y, z) => {
      const mesh = new THREE.Mesh(geometry, material); mesh.position.set(x, y, z); parent.add(mesh); return mesh;
    };
    const cylinder = (parent, top, bottom, height, segments, material, x, y, z) =>
      add(parent, new THREE.CylinderGeometry(top, bottom, height, segments), material, x, y, z);
    const box = (parent, width, height, depth, material, x, y, z) =>
      add(parent, new THREE.BoxGeometry(width, height, depth), material, x, y, z);

    const profile = [new THREE.Vector2(0, -.17)];
    for (let i = 0; i <= 16; i++) {
      const t = i / 16; profile.push(new THREE.Vector2(.09 + .25 * Math.pow(t, .65), t * 3.13));
    }
    profile.push(new THREE.Vector2(0, 3.13));
    add(this.rotor, new THREE.LatheGeometry(profile, 40), machined, 0, 0, 0);
    add(this.rotor, augerFlight(), steel, 0, 0, 0);
    cylinder(this.rotor, .46, .29, .24, 12, steel, 0, 3.11, 0);
    const tooth = new THREE.BoxGeometry(.126, .114, .235);
    for (let i = 0; i < 22; i++) {
      const t = .164 + i / 29, a = 3.72 * TAU * t;
      const radius = .1 + .235 * t ** .64 + .525 * Math.min(t / .34, 1) ** .64;
      const tip = add(this.rotor, tooth, i % 3 === 0 ? machined : steel, Math.cos(a) * radius, t * 3.13, Math.sin(a) * radius);
      tip.rotation.y = -a; tip.rotation.z = -.17;
    }

    const motor = new THREE.Group(); motor.rotation.y = Math.PI / 8; this.rig.add(motor);
    cylinder(motor, .76, .54, .31, 8, machined, 0, 3.3, 0);
    cylinder(motor, .94, .94, .16, 8, gunmetal, 0, 3.51, 0);
    cylinder(motor, .91, .93, .84, 8, enamel, 0, 4.0, 0);
    cylinder(motor, .77, .94, .16, 8, gunmetal, 0, 4.49, 0);
    cylinder(motor, .62, .76, .19, 8, machined, 0, 4.62, 0);
    cylinder(motor, .43, .51, .34, 20, gunmetal, 0, 4.83, 0);
    // Keep the shafts anchored above the frame throughout the carriage travel.
    const lift = this.travel / 2;
    cylinder(motor, .3, .33, 3.87 + this.travel, 28, steel, 0, 6.78 + lift, 0);

    const face = new THREE.Group(); this.rig.add(face);
    face.rotation.y = .13;
    const cover = box(face, .84, .64, .054, plate, 0, 4, .913);
    cover.rotation.z = -.02;
    const emblem = bitcoinTexture(); if (emblem) this.extraTextures.push(emblem);
    add(face, new THREE.PlaneGeometry(.44, .43), new THREE.MeshBasicMaterial({ map: emblem, transparent: true, color: 0xffb857, depthWrite: false }), 0, 4.012, .945);
    const bolt = new THREE.CylinderGeometry(.046, .046, .034, 6);
    for (const x of [-.32, .32]) {
      for (const y of [3.77, 4.24]) add(face, bolt, steel, x, y, .949).rotation.x = Math.PI / 2;
    }
    for (const side of [-1, 1]) {
      const vents = new THREE.Group(); vents.rotation.y = side * 1.04; this.rig.add(vents);
      for (let i = 0; i < 4; i++) box(vents, .35, .033, .07, plate, 0, 3.82 + i * .108, .855);
      const sidePlate = box(this.rig, .16, .64, .58, gunmetal, side * .84, 4.08, .04);
      sidePlate.rotation.z = side * .08;
    }

    const support = new THREE.Group(); support.position.z = DRILL_Z; this.carriage.add(support);
    box(support, 2.78, .47, .92, gunmetal, 0, 3.58, -.03);
    box(support, 2.82, .077, .96, machined, 0, 3.34, -.03);
    cylinder(support, .58, .58, .54, 12, gunmetal, 0, 3.76, 0);
    cylinder(support, .53, .62, .13, 12, enamel, 0, 3.4, 0);
    const pistonCollar = new THREE.CylinderGeometry(.17, .17, .19, 12);
    for (const side of [-1, 1]) {
      const x = side * 1.05;
      box(support, .25, 3.46 + this.travel, .32, gunmetal, x, 3.76 + lift, -.31);
      box(support, .073, 2.94 + this.travel, .054, machined, x - side * .042, 3.79 + lift, -.129);
      cylinder(support, .086, .086, 2.52 + this.travel, 16, steel, x, 3.81 + lift, .14);
      add(support, pistonCollar, enamel, x, 3.55, .14);
      box(this.rig, .33, .27, .64, gunmetal, x, 4.46, -.05);
      const hose = new THREE.CatmullRomCurve3([
        new THREE.Vector3(x * .62, 2.1, -.44), new THREE.Vector3(x * 1.32, 2.21, -.72),
        new THREE.Vector3(x * 1.51, 3.53, -.57), new THREE.Vector3(this.travel ? x : x * 1.26, 4.32, -.25),
      ]);
      add(support, new THREE.TubeGeometry(hose, 20, .076, 8, false), rubber, 0, 0, 0);
    }

    this.lampMaterial = new THREE.MeshBasicMaterial({ color: 0xfeb25e, toneMapped: false });
    for (const x of [-.54, .54]) {
      box(face, .085, .04, .05, this.lampMaterial, x, 3.55, .732);
    }
    this.rig.position.set(0, this.tipY, DRILL_Z);
  }

  buildDust() {
    const random = randomSource(422), count = 96;
    this.motes = Array.from({ length: count }, () => ({
      phase: random(), bearing: random() * TAU, speed: .55 + random(), reach: .35 + random() * 1.2,
    }));
    const positions = new Float32Array(count * 3), shades = new Float32Array(count * 3);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3).setUsage(THREE.DynamicDrawUsage));
    geometry.setAttribute('color', new THREE.BufferAttribute(shades, 3).setUsage(THREE.DynamicDrawUsage));
    this.dustMaterial = new THREE.PointsMaterial({ color: 0xdcb589, size: .045, transparent: true, opacity: 0,
      depthWrite: false, sizeAttenuation: true, vertexColors: true });
    this.dust = new THREE.Points(geometry, this.dustMaterial); this.dust.frustumCulled = false; this.scene.add(this.dust);

    const streaks = new THREE.BufferGeometry();
    streaks.setAttribute('position', new THREE.BufferAttribute(new Float32Array(22 * 6), 3).setUsage(THREE.DynamicDrawUsage));
    streaks.setAttribute('color', new THREE.BufferAttribute(new Float32Array(22 * 6), 3).setUsage(THREE.DynamicDrawUsage));
    this.sparks = new THREE.LineSegments(streaks, new THREE.LineBasicMaterial({ color: 0xffad50,
      transparent: true, opacity: .75, blending: THREE.AdditiveBlending, vertexColors: true, depthWrite: false }));
    this.sparks.frustumCulled = false; this.scene.add(this.sparks);

    this.debris = new THREE.InstancedMesh(chipGeometry(), new THREE.MeshStandardMaterial({ color: 0x52463b, roughness: .93, envMapIntensity: .22 }), 19);
    this.debris.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.debris.frustumCulled = false; this.scene.add(this.debris);
    this.chip = new THREE.Object3D();
  }

  setState(next = {}) {
    if (this.disposed) return;
    const phase = ({ idle: 'ready', extractionsealed: 'extracted', paymentpending: 'settling' })[next.phase] || next.phase;
    const changed = PHASES.has(phase) && phase !== this.state.phase;
    if (changed) {
      this.state.phase = phase;
      this.phaseStartedAt = performance.now(); this.lastTime = 0;
      this.transitionUntil = this.phaseStartedAt + (phase === 'collapsed' ? 1790 : 820);
    }
    const multiplier = Number(next.multiplier ?? next.mult ?? this.state.multiplier);
    const depth = Number(next.depth ?? this.state.depth);
    this.paused = next.paused ?? this.paused;
    this.state.multiplier = Number.isFinite(multiplier) ? clamp(multiplier, 1, 100) : 1;
    this.state.depth = Number.isFinite(depth) ? Math.max(depth, 0) : 0;
    if (this.host) this.host.dataset.phase = this.state.phase;
    if (this.host?.dataset.renderer === 'fallback') this.updateFallback();
    if ((changed || this.reduced || this.paused) && this.visible && this.intersecting) this.renderOnce();
    this.schedule();
  }

  resize() {
    if (this.disposed || !this.host) return;
    if (this.host.dataset.renderer === 'fallback') { this.updateFallback(); return; }
    if (!this.renderer) return;
    const width = Math.max(1, this.host.clientWidth), height = Math.max(1, this.host.clientHeight);
    const dpr = Math.min(window.devicePixelRatio || 1, width < 600 ? 1.5 : 2, this.adaptiveDpr || 2);
    this.renderer.setPixelRatio(dpr); this.renderer.setSize(width, height, false);
    const halfHeight = this.centered || width >= 700 ? 3.85 : 4.13;
    const halfWidth = halfHeight * width / height;
    const focus = this.centered ? .5 : width < 700 ? .29 : .36;
    this.camera.left = -2 * halfWidth * focus; this.camera.right = 2 * halfWidth * (1 - focus);
    this.camera.top = halfHeight; this.camera.bottom = -halfHeight; this.camera.updateProjectionMatrix();
    this.renderOnce();
  }

  canAnimate() {
    return !this.disposed && this.renderer && this.host?.dataset.renderer === 'webgl' && this.visible && this.intersecting && !this.reduced && !this.paused;
  }

  schedule() {
    if (!this.canAnimate()) { if (this.raf) cancelAnimationFrame(this.raf); this.raf = 0; return; }
    if ((this.state.phase === 'active' || performance.now() < this.transitionUntil) && !this.raf) this.raf = requestAnimationFrame(this._frame);
  }

  frame(time) {
    this.raf = 0;
    if (!this.canAnimate()) return;
    const elapsedMs = this.lastTime ? time - this.lastTime : 16;
    const dt = Math.min(elapsedMs / 1000, .05); this.lastTime = time; this.elapsed += dt;
    this.slowFrames = elapsedMs > 35 ? (this.slowFrames || 0) + 1 : Math.max(0, (this.slowFrames || 0) - 1);
    if (this.slowFrames > 80 && !this.adaptiveDpr) { this.adaptiveDpr = 1.25; this.resize(); }
    this.updateScene(dt);
    try { this.renderer.render(this.scene, this.camera); } catch { this.showFallback(); return; }
    this.schedule();
  }

  updateScene(dt) {
    if (!this.rig) return;
    const { phase, multiplier, depth } = this.state;
    const active = phase === 'active', queued = phase === 'queued', collapsed = phase === 'collapsed';
    const extracted = phase === 'extracted' || phase === 'settling' || phase === 'paid';
    const load = active ? Math.log(multiplier) / Math.log(100) : 0;
    const travel = clamp(depth > 1 ? depth / 1200 : depth, 0, 1);
    const still = this.reduced || this.paused;
    const t = still ? 2 : (performance.now() - this.phaseStartedAt) / 1000;
    const smoothing = still || (!active && t >= .72) ? 1 : 1 - Math.exp(-dt * 8);
    const targetY = extracted ? -1.66 : active ? CUT_Y - .02 - .35 * travel : collapsed ? -2.55 : -2.17;
    const shock = collapsed ? Math.exp(-t * 4) : 0;
    this.heat = lerp(this.heat, load, smoothing);
    this.tipY = lerp(this.tipY, targetY, smoothing);
    this.tilt = lerp(this.tilt, collapsed ? -.1 : 0, smoothing);
    if (!still && active) this.angle = (this.angle - dt * (5.5 + this.heat * 10)) % TAU;
    this.rotor.rotation.y = this.reduced ? .37 : this.angle;
    this.rig.position.y = this.tipY + (still ? 0 : Math.sin(this.elapsed * 93) * (active ? .012 + this.heat * .04 : shock * .085));
    this.rig.position.x = still ? 0 : Math.sin(this.elapsed * 66) * (active ? .009 + this.heat * .032 : shock * .13);
    this.rig.rotation.z = this.tilt;
    this.lampMaterial.color.set(collapsed ? 0x642b15 : active || queued ? 0xffb25e : 0xc27b39);
    const flicker = still ? 0 : Math.sin(this.elapsed * 46) * .7 + Math.sin(this.elapsed * 78) * .45;
    this.cutLight.intensity = active ? 18 + this.heat * 19 + flicker * (2 + this.heat) : collapsed ? 3 + shock * 38 : extracted ? 6 : 12;
    this.glowMaterial.opacity = active ? .36 + this.heat * .56 + flicker * .045 : collapsed ? .045 + shock * .55 : extracted ? .1 : .22;
    this.updateParticles(active, collapsed, t);
  }

  updateParticles(active, collapsed, time) {
    this.dust.visible = !this.reduced && (active || (collapsed && time < 1.66));
    this.sparks.visible = !this.reduced && active;
    this.debris.visible = (active && !this.reduced) || collapsed;
    if (!this.dust.visible && !this.debris.visible) return;
    let position, color;
    if (this.dust.visible) {
      ({ position, color } = this.dust.geometry.attributes);
      this.dustMaterial.opacity = active ? .27 + this.heat * .28 : (1 - time / 1.66) * .58;
      this.dustMaterial.size = active ? .049 + this.heat * .013 : .071;
    }
    const heat = this.heat, chip = this.chip, releaseHeight = CUT_Y + 2.95;
    for (let i = 0; i < this.motes.length; i++) {
      const { phase, bearing, speed, reach } = this.motes[i];
      const age = active ? (phase + this.elapsed * speed * (.65 + heat * .73)) % 1 : Math.min(time / (.7 + phase * .53), 1);
      const spread = active ? .14 + age * reach * (1 + heat * .62) : .28 + age * reach * 1.19;
      const dx = Math.cos(bearing), dz = Math.sin(bearing);
      const x = dx * spread;
      const z = DRILL_Z + dz * spread + .05;
      const y = active ? CUT_Y + .09 + Math.sin(age * Math.PI) * (.25 + reach * .52) + age * .32
        : releaseHeight - age * age * (3.12 + phase * .51);
      if (this.dust.visible) {
        position.setXYZ(i, x, y, z);
        const shade = (1 - age * .81) * (.28 + phase * .72);
        color.setXYZ(i, shade, shade, shade);
      }
      if (this.sparks.visible && i < 22) {
        const { position: line, color: tint } = this.sparks.geometry.attributes;
        const flare = (1 - age) ** 1.5;
        line.setXYZ(i * 2, x, y, z);
        line.setXYZ(i * 2 + 1, x - dx * .18, y - .09 * Math.cos(age * Math.PI), z - dz * .18);
        tint.setXYZ(i * 2, flare, flare * .88, flare * .53);
        tint.setXYZ(i * 2 + 1, flare * .22, flare * .12, flare * .03);
      }
      if (i < this.debris.count && this.debris.visible) {
        const size = active ? (.022 + phase * .11) * (1 - age * .7) : .09 + phase ** 1.5 * .43;
        const height = collapsed ? lerp(releaseHeight, quarryHeight(x, z) + size * .48, age * age) : y;
        chip.position.set(x, height, z);
        chip.rotation.set(age * 4.9 + bearing, age * 4 + phase, age * 5.3);
        chip.scale.set(size * 1.28, size * .75, size); chip.updateMatrix();
        this.debris.setMatrixAt(i, chip.matrix);
      }
    }
    if (this.dust.visible) { position.needsUpdate = true; color.needsUpdate = true; }
    if (this.sparks.visible) {
      this.sparks.geometry.attributes.position.needsUpdate = true;
      this.sparks.geometry.attributes.color.needsUpdate = true;
    }
    if (this.debris.visible) this.debris.instanceMatrix.needsUpdate = true;
  }

  renderOnce() {
    if (this.disposed || !this.renderer || this.host?.dataset.renderer !== 'webgl') return;
    this.updateScene(this.reduced ? 1 : .016);
    try { this.renderer.render(this.scene, this.camera); } catch { this.showFallback(); }
  }

  showFallback() {
    if (this.disposed) return;
    if (this.raf) cancelAnimationFrame(this.raf); this.raf = 0;
    if (this.host) this.host.dataset.renderer = 'fallback';
    if (this.canvas) { this.canvas.hidden = true; this.canvas.style.display = 'none'; }
    if (this.fallback) {
      if (!this.fallback.dataset.sceneReady) {
        this.fallback.innerHTML = fallbackMarkup(++instanceId); this.fallback.dataset.sceneReady = 'true';
        Object.assign(this.fallback.style, { position: 'absolute', inset: '0', display: 'grid', placeItems: 'center', pointerEvents: 'none' });
        const svg = this.fallback.querySelector('svg');
        if (svg) Object.assign(svg.style, { width: '100%', height: '100%', maxWidth: 'none', maxHeight: '100%', left: '0', top: '0', objectFit: 'contain' });
      }
      this.fallback.hidden = false; this.updateFallback();
    }
  }

  updateFallback() {
    if (!this.fallback) return;
    if (!this.fallback) return;
    const svg = this.fallback.querySelector('svg');
    if (svg && this.host?.clientHeight) {
      const width = this.host.clientWidth;
      const viewWidth = 700 * width / this.host.clientHeight;
      const focus = width < 700 ? .29 : .36;
      svg.setAttribute('viewBox', `${480 - viewWidth * focus} 0 ${viewWidth} 700`);
    }
    const { phase, multiplier } = this.state;
    const active = phase === 'active', collapsed = phase === 'collapsed';
    const extracted = phase === 'extracted' || phase === 'settling' || phase === 'paid';
    const heat = active ? Math.log(multiplier) / Math.log(100) : 0;
    const glow = this.fallback.querySelector('[data-fallback-glow]');
    if (glow) glow.setAttribute('opacity', String(active ? .68 + heat * .32 : collapsed ? .16 : .62));
    const auger = this.fallback.querySelector('[data-fallback-auger]');
    if (auger) auger.setAttribute('transform', collapsed ? 'rotate(-6 480 460) translate(0 14)' : `translate(0 ${extracted ? -36 : active ? 13 : 0})`);
    const debris = this.fallback.querySelector('[data-fallback-debris]');
    if (debris) debris.setAttribute('opacity', collapsed ? '1' : '0');
  }

  dispose() {
    if (this.disposed) return; this.disposed = true;
    if (this.raf) cancelAnimationFrame(this.raf); this.raf = 0;
    document.removeEventListener('visibilitychange', this._onVisibility);
    this.media?.removeEventListener?.('change', this._onMotion);
    window.removeEventListener('resize', this._onResize);
    this.canvas?.removeEventListener('webglcontextlost', this._onContextLost);
    this.resizeObserver?.disconnect(); this.intersectionObserver?.disconnect();
    const geometries = new Set(), materials = new Set();
    this.scene?.traverse((object) => {
      if (object.isInstancedMesh) object.dispose();
      if (object.geometry) geometries.add(object.geometry);
      if (Array.isArray(object.material)) object.material.forEach((material) => materials.add(material));
      else if (object.material) materials.add(object.material);
    });
    geometries.forEach((geometry) => geometry.dispose()); materials.forEach((material) => material.dispose());
    this.extraTextures?.forEach((texture) => texture.dispose()); this.environment?.dispose();
    this.renderer?.dispose();
  }
}

export default MiningScene;
