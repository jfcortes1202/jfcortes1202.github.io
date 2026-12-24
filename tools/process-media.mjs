/**
 * Turn Juan's raw `media/` folder into web-ready files under `public/`.
 *
 *   node tools/process-media.mjs            # process everything
 *   node tools/process-media.mjs research   # only jobs whose name starts with "research"
 *
 * - Images → WebP (q82), resized for their slot, metadata stripped (sharp drops
 *   EXIF/GPS by default).
 * - Videos → H.264 MP4 (yuv420p, +faststart), audio removed, plus a WebP poster.
 * - PDFs   → copied, or rebuilt lean when the source embeds video.
 * - CAD    → isometric renders / drawings pulled from the team's PDFs, and the
 *            preview bitmap SolidWorks stores inside .SLDDRW files.
 *
 * Writes src/data/media.json: every output's path, width and height, so pages
 * can set width/height attributes and avoid layout shift.
 * `media/` is gitignored; only the outputs in public/ are committed.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, copyFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { inflateRawSync, constants as zc } from 'node:zlib';
import sharp from 'sharp';
import * as mupdf from 'mupdf';
import ffmpeg from 'ffmpeg-static';
import ffprobeStatic from 'ffprobe-static';

const M = 'media';
const PUB = 'public';
const MANIFEST = 'src/data/media.json';
const only = process.argv[2] || '';
const manifest = existsSync(MANIFEST) ? JSON.parse(readFileSync(MANIFEST, 'utf8')) : {};
const log = (...a) => console.log(...a);

const ensure = (p) => mkdirSync(dirname(p), { recursive: true });
const kb = (p) => `${Math.round(statSync(p).size / 1024)} KB`;
const record = async (out, extra = {}) => {
  const key = '/' + out.slice(PUB.length + 1).replace(/\\/g, '/');
  if (/\.(webp|png|jpe?g)$/.test(out)) {
    const m = await sharp(out).metadata();
    manifest[key] = { w: m.width, h: m.height, ...extra };
  } else manifest[key] = { ...extra };
  return key;
};

// ---------- Images --------------------------------------------------------
/**
 * @param input  path or Buffer
 * @param out    public/... .webp
 * @param o.width  max width
 * @param o.trim   trim uniform border (white) first
 * @param o.canvas [w,h] pad onto a white canvas of this aspect after trimming
 */
async function image(input, out, o = {}) {
  ensure(out);
  let img = sharp(input, { animated: false }).rotate(); // apply EXIF orientation, then drop EXIF
  if (o.crop) { // fractional [x0, y0, x1, y1], e.g. to drop a stray axis triad
    const m = await sharp(await img.toBuffer()).metadata();
    const [x0, y0, x1, y1] = o.crop;
    img = sharp(await img.extract({ left: Math.round(x0 * m.width), top: Math.round(y0 * m.height), width: Math.round((x1 - x0) * m.width), height: Math.round((y1 - y0) * m.height) }).toBuffer());
  }
  if (o.swBackground) img = sharp(await whitenGradient(await img.toBuffer()));
  if (o.trim) {
    img = sharp(await img.flatten({ background: '#ffffff' }).trim({ background: '#ffffff', threshold: 12 }).toBuffer());
  }
  if (o.canvas) {
    const [cw, ch] = o.canvas;
    const pad = o.pad ?? 0.08;
    const inner = await img.resize({ width: Math.round(cw * (1 - 2 * pad)), height: Math.round(ch * (1 - 2 * pad)), fit: 'inside', withoutEnlargement: false }).toBuffer();
    img = sharp({ create: { width: cw, height: ch, channels: 3, background: o.bg || '#ffffff' } }).composite([{ input: inner, gravity: 'centre' }]);
    img = sharp(await img.png().toBuffer());
  } else if (o.width) {
    img = img.resize({ width: o.width, withoutEnlargement: true });
  }
  await img.webp({ quality: o.quality ?? 82, effort: 5 }).toFile(out);
  const key = await record(out, o.alt ? { alt: o.alt } : {});
  log('  img', key, kb(out));
  return key;
}

/**
 * SolidWorks screenshots sit on a vertical gradient background. Model each row's background
 * from its outer 3% columns, then fade pixels near that colour to white (soft edge, so
 * light-grey parts keep their dark outlines and shading).
 */
async function whitenGradient(buf) {
  // Flood-fill from the border through smoothly varying, light pixels: that is the
  // SolidWorks gradient (including its soft glow). "Shaded With Edges" outlines stop it.
  const { data, info } = await sharp(buf).flatten({ background: '#ffffff' }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width: W, height: H } = info;
  const bgMask = new Uint8Array(W * H);
  const lum = (i) => (data[i * 3] + data[i * 3 + 1] + data[i * 3 + 2]) / 3;
  const near = (a, b) => Math.abs(data[a * 3] - data[b * 3]) + Math.abs(data[a * 3 + 1] - data[b * 3 + 1]) + Math.abs(data[a * 3 + 2] - data[b * 3 + 2]) <= 9;
  const stack = [];
  for (let x = 0; x < W; x++) stack.push(x, (H - 1) * W + x);
  for (let y = 0; y < H; y++) stack.push(y * W, y * W + W - 1);
  for (const i of stack) bgMask[i] = 1;
  while (stack.length) {
    const i = stack.pop();
    const x = i % W, y = (i / W) | 0;
    for (const j of [x > 0 ? i - 1 : -1, x < W - 1 ? i + 1 : -1, y > 0 ? i - W : -1, y < H - 1 ? i + W : -1]) {
      if (j < 0 || bgMask[j] || lum(j) < 170 || !near(i, j)) continue;
      bgMask[j] = 1;
      stack.push(j);
    }
  }
  const out = Buffer.from(data);
  for (let i = 0; i < W * H; i++) if (bgMask[i]) out[i * 3] = out[i * 3 + 1] = out[i * 3 + 2] = 255;
  return sharp(out, { raw: { width: W, height: H, channels: 3 } }).png().toBuffer();
}

// ---------- Video ---------------------------------------------------------
const probe = (f) => {
  const j = JSON.parse(execFileSync(ffprobeStatic.path, ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', f]).toString());
  return { dur: Number(j.format.duration), v: j.streams.find((s) => s.codec_type === 'video') };
};
/**
 * @param o.width  output width (height auto, even)
 * @param o.crop   ffmpeg crop expression, applied before scaling
 * @param o.crf    quality (lower = better)
 * @param o.poster fraction of duration to grab the poster frame from
 */
async function video(src, out, o = {}) {
  ensure(out);
  const { dur } = probe(src);
  // Normalise to square pixels first (screen recordings can carry a non-1:1 SAR), then size.
  const vf = [o.crop && `crop=${o.crop}`, 'scale=trunc(iw*sar/2)*2:ih,setsar=1', `scale=${o.width || 1280}:-2:flags=lanczos`, 'format=yuv420p'].filter(Boolean).join(',');
  execFileSync(ffmpeg, ['-y', '-v', 'error', '-i', src, '-an', '-vf', vf, '-c:v', 'libx264', '-preset', 'slow', '-crf', String(o.crf ?? 26),
    '-profile:v', 'high', '-movflags', '+faststart', '-r', '30', out]);
  const posterPng = out.replace(/\.mp4$/, '.poster.png');
  execFileSync(ffmpeg, ['-y', '-v', 'error', '-ss', String(dur * (o.poster ?? 0.4)), '-i', out, '-frames:v', '1', posterPng]);
  const poster = await image(posterPng, out.replace(/\.mp4$/, '.webp'), {});
  execFileSync(process.platform === 'win32' ? 'cmd' : 'rm', process.platform === 'win32' ? ['/c', 'del', posterPng.replace(/\//g, '\\')] : [posterPng]);
  const m = await sharp(join(PUB, poster)).metadata();
  const key = await record(out, { w: m.width, h: m.height, poster, duration: Math.round(dur * 10) / 10 });
  log('  vid', key, kb(out), `${dur.toFixed(1)}s`);
  return key;
}

// ---------- PDF -----------------------------------------------------------
const openPdf = (f) => mupdf.Document.openDocument(readFileSync(f), 'application/pdf');

/** Largest (or n-th largest) raster image placed on a page, as PNG buffer. */
function pdfImage(doc, pageNo, rank = 0) {
  const imgs = [];
  doc.loadPage(pageNo - 1).run(new mupdf.Device({
    fillImage(img) { imgs.push(img); },
  }), mupdf.Matrix.identity);
  imgs.sort((a, b) => b.getWidth() * b.getHeight() - a.getWidth() * a.getHeight());
  if (!imgs[rank]) throw new Error(`no image #${rank} on page ${pageNo}`);
  return Buffer.from(imgs[rank].toPixmap().asPNG());
}

/** Render a page (optionally a fractional crop [x0,y0,x1,y1]) as PNG buffer. */
async function pdfRender(doc, pageNo, scale = 2.5, crop) {
  const pix = doc.loadPage(pageNo - 1).toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false, true);
  let buf = Buffer.from(pix.asPNG());
  if (crop) {
    const m = await sharp(buf).metadata();
    const [x0, y0, x1, y1] = crop;
    buf = await sharp(buf).extract({ left: Math.round(x0 * m.width), top: Math.round(y0 * m.height), width: Math.round((x1 - x0) * m.width), height: Math.round((y1 - y0) * m.height) }).png().toBuffer();
  }
  return buf;
}

function copyPdf(src, out) {
  ensure(out);
  copyFileSync(src, out);
  log('  pdf', out, kb(out));
  return record(out);
}

/** Rebuild a PDF from page renders (used when the source embeds video). */
async function rasterPdf(src, out, scale = 4, quality = 80) {
  ensure(out);
  const doc = openPdf(src);
  const pdf = new mupdf.PDFDocument();
  for (let i = 0; i < doc.countPages(); i++) {
    const page = doc.loadPage(i);
    const [x0, y0, x1, y1] = page.getBounds();
    const png = Buffer.from(page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false, true).asPNG());
    const jpg = await sharp(png).jpeg({ quality, mozjpeg: true }).toBuffer();
    const ref = pdf.addImage(new mupdf.Image(jpg));
    const res = pdf.addObject({ XObject: { I0: ref } });
    const w = x1 - x0, h = y1 - y0;
    pdf.insertPage(-1, pdf.addPage([0, 0, w, h], 0, res, `q ${w} 0 0 ${h} 0 0 cm /I0 Do Q`));
  }
  writeFileSync(out, pdf.saveToBuffer('compress,garbage').asUint8Array());
  log('  pdf', out, kb(out), `(rebuilt from ${doc.countPages()} page renders)`);
  return record(out);
}

// ---------- SolidWorks embedded preview ----------------------------------
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
function swPreview(file) {
  const buf = readFileSync(file);
  let best = null;
  for (let i = 0; i < buf.length - 2; i++) {
    let out;
    try { out = inflateRawSync(buf.subarray(i, i + 4_000_000), { finishFlush: zc.Z_SYNC_FLUSH }); } catch { continue; }
    if (out.length > 1000 && out.subarray(0, 8).equals(PNG_SIG)) {
      const end = out.indexOf('IEND');
      const png = out.subarray(0, end + 8);
      if (!best || png.length > best.length) best = png;
    }
  }
  if (!best) throw new Error('no preview in ' + file);
  return best;
}

// ---------- Office (zip) entry -------------------------------------------
function zipEntry(file, name) {
  const b = readFileSync(file);
  const eocd = b.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  let p = b.readUInt32LE(eocd + 16);
  for (let i = 0; i < b.readUInt16LE(eocd + 10); i++) {
    const method = b.readUInt16LE(p + 10), csize = b.readUInt32LE(p + 20);
    const nl = b.readUInt16LE(p + 28), xl = b.readUInt16LE(p + 30), cl = b.readUInt16LE(p + 32), off = b.readUInt32LE(p + 42);
    if (b.subarray(p + 46, p + 46 + nl).toString() === name) {
      const lnl = b.readUInt16LE(off + 26), lxl = b.readUInt16LE(off + 28);
      const data = b.subarray(off + 30 + lnl + lxl, off + 30 + lnl + lxl + csize);
      return method ? inflateRawSync(data) : data;
    }
    p += 46 + nl + xl + cl;
  }
  throw new Error(`${name} not in ${file}`);
}

// ======================================================================
// Jobs
// ======================================================================
const R = `${M}/Research (UTSI)`;
const API = `${M}/Accesible Prosthetic Initiative (API)`;
const OTV = `${M}/ENES100 - Over Terrain Vehicle Project`;
const TRUSS = `${M}/ENES102 Truss Team Project`;
const BEAM = `${M}/ENES220 - I-Beam Project`;
const GEO = `${M}/ENES232 - Geothermal Heat Pump Project`;
// PHYS375 lab report: Juan's raw copy if present, else the published PDF (same file).
const POL_RAW = `${M}/PHYS375 - Polarization of Light/Cort�s_Juan_Formal_Lab_Report_Exp5.pdf`;
const POL_PDF = join(PUB, 'docs/polarization-of-light/lab-report.pdf');
const CAD = `${M}/ENME272 - Introduction to Computer Aided Design`;
const TEAM = `${CAD}/Team Project/Section 0301 - Team 5-20251210T035036Z-3-001`;
const P = (s) => join(PUB, 'media', s);

const jobs = {
  async about() {
    await image(`${M}/Headshot/prom picture.jfif`, P('about/headshot.webp'), { width: 600 });
  },

  async research() {
    await image(`${R}/research presentation image.jfif`, P('research/utsi-presentation.webp'), { width: 800 });
    const deck = openPdf(`${R}/Juan_Cortes_Final_Research_Presentation.pdf`);
    await image(pdfImage(deck, 12), P('research/bat-wing-mesh.webp'), { width: 1200, trim: true });
    const clips = [
      ['slide06_2D_flows', 1280], ['slide07_vorticity_Re100_over_Re1000', 1000], ['slide09_flat_sheet', 1280],
      ['slide10_punctured_sheet', 1280], ['slide11_punctured_sheet_vorticity', 1280], ['slide13_bat_wing_overview', 1280],
      ['slide14_punctured_bat_wing', 1280], ['slide17_kinematics_mesh_and_wingtip', 1600], ['slide18_realistic_perforations', 1280],
      ['slide21_injury_severity_2x2', 1920],
    ];
    // Dense vector-glyph clips compress poorly; give them smaller frames and a higher CRF.
    const heavy = { slide11_punctured_sheet_vorticity: { width: 960, crf: 31 }, slide14_punctured_bat_wing: { width: 1100, crf: 30 } };
    for (const [name, width] of clips) {
      if (only.startsWith('research:') && !name.includes(only.split(':')[1])) continue;
      const slug = name.replace(/^slide\d+_/, '').replace(/_/g, '-').toLowerCase();
      await video(`${R}/${name}.mp4`, P(`research/video/${slug}.mp4`), { width, crf: 26, poster: 0.55, ...heavy[name] });
    }
  },

  async researchdeck() {
    await rasterPdf(`${R}/Juan_Cortes_Final_Research_Presentation.pdf`, join(PUB, 'cv/bat-flight-presentation.pdf'), 3.2, 78);
  },

  async prosthetics() {
    await video(`${API}/new_prosthetic_hand_prototype_test_1.MOV`, P('prosthetics/hand-test.mp4'), { width: 720, crf: 28, poster: 0.5 });
  },

  async otv() {
    await image(`${OTV}/ENES102 - Group Photo.png`, P('otv/team.webp'), { width: 1200 });
    await video(`${OTV}/OTV_TEST_2.mov`, P('otv/test-run.mp4'), { width: 720, crf: 28, poster: 0.3 });
    const briefs = openPdf(`${OTV}/Final Design Briefs ENES100.pdf`);
    await image(pdfImage(briefs, 3), P('otv/prototype-cad.webp'), { canvas: [1200, 900], trim: true });
    const ms2 = openPdf(`${OTV}/MS2 - Design Review Presentation-19-21-1-2 ENES100.pdf`);
    for (const n of [1, 2]) await image(await pdfRender(ms2, n, 2.2), P(`otv/magnet-detection-${n}.webp`), { width: 1400 });
    await copyPdf(`${OTV}/Final Design Briefs ENES100.pdf`, join(PUB, 'docs/otv/final-design-briefs.pdf'));
  },

  async ibeam() {
    const doc = openPdf(`${BEAM}/Final Design Report - The Beam Team - Team 6 ENES220.pdf`);
    const figs = [
      ['cross-section', 5, 0], ['drawing', 6, 0], ['shear-force', 7, 0], ['bending-moment', 7, 1],
      ['deflection', 10, 0], ['after-test-section', 11, 0], ['after-test', 12, 1],
    ];
    for (const [name, page, rank] of figs) await image(pdfImage(doc, page, rank), P(`i-beam/${name}.webp`), { canvas: [1200, 900], trim: true });
    await copyPdf(`${BEAM}/Final Design Report - The Beam Team - Team 6 ENES220.pdf`, join(PUB, 'docs/i-beam/final-design-report.pdf'));
    // Load-test video (a portrait phone clip, so 540 px wide is plenty).
    const testVid = [`${BEAM}/Deliverables/Media/Test Video.mp4`, ...readdirSync(BEAM).filter((f) => /\.(mp4|mov|m4v|avi)$/i.test(f)).map((f) => `${BEAM}/${f}`)].find((f) => existsSync(f));
    if (testVid) await video(testVid, P('i-beam/load-test.mp4'), { width: 540, crf: 26, poster: 0.5 });
    else log('  (no I-beam test video in media yet)');
  },

  async geothermal() {
    const pptx = `${GEO}/Deliverables/Geothermal Heat Pump Design Presentation.pptx`;
    const figs = [['cycle-summer', 'image5.jpg'], ['cycle-winter', 'image8.jpg'], ['ts-summer', 'image2.png'], ['ts-winter', 'image1.png']];
    for (const [name, file] of figs) await image(zipEntry(pptx, `ppt/media/${file}`), P(`geothermal/${name}.webp`), { canvas: [1200, 900], trim: true });
    await copyPdf(`${GEO}/Deliverables/Final Report - Team 4 ENES232.pdf`, join(PUB, 'docs/geothermal/final-report.pdf'));
  },

  /**
   * PHYS375 formal lab report, "The Polarization of Light". Each figure is a raster image
   * placed in the PDF; its page area is rendered at about the image's native resolution
   * (rendering, not extracting, keeps the schematics' transparency) and set on a white 4:3 sheet. Fig. 1(b), the Brewster-angle schematic, is the project tile.
   * Also renders every page for the in-page report viewer ('@report-polarization').
   */
  async polarization() {
    if (existsSync(POL_RAW)) await copyPdf(POL_RAW, POL_PDF);
    const doc = openPdf(POL_PDF);
    const imagesOn = async (pageNo) => {
      const page = doc.loadPage(pageNo - 1);
      const [, , W, H] = page.getBounds();
      const boxes = [];
      page.run(new mupdf.Device({ fillImage(img, [a, , , d, e, f]) { boxes.push({ x0: e, y0: Math.min(f, f + d), x1: e + a, y1: Math.max(f, f + d), px: img.getWidth() / a }); } }), mupdf.Matrix.identity);
      return Promise.all(boxes.map((b) => pdfRender(doc, pageNo, Math.min(b.px, 8), [b.x0 / W, b.y0 / H, b.x1 / W, b.y1 / H])));
    };
    const [p2, p3] = [await imagesOn(2), await imagesOn(3)];
    const figs = [
      ['transmission-setup', p2[0], [0, 0, 0.06, 0.25]], ['brewster-setup', p2[1], [0, 0, 0.13, 0.2]],
      ['calibration-scan', p2[2]], ['two-polarizers', p2[3]], ['three-polarizers', p2[4]],
      ['corn-syrup-scans', p3[0]], ['corn-syrup-fit', p3[1]], ['brewster-fit', p3[2]],
    ];
    // Blank a schematic's panel letter, (a) or (b): the site's captions name the panels.
    const hide = async (png, [x0, y0, x1, y1]) => {
      const { width: w, height: h } = await sharp(png).metadata();
      const box = Buffer.from(`<svg width="${w}" height="${h}"><rect x="${x0 * w}" y="${y0 * h}" width="${(x1 - x0) * w}" height="${(y1 - y0) * h}" fill="#fff"/></svg>`);
      return sharp(png).composite([{ input: box }]).png().toBuffer();
    };
    for (const [name, raw, label] of figs) await image(label ? await hide(raw, label) : raw, P(`polarization/${name}.webp`), { canvas: [1200, 900], trim: true, pad: 0.06 });
    const list = [];
    for (let i = 1; i <= doc.countPages(); i++) {
      const png = await pdfRender(doc, i, 2.0);
      const n = String(i).padStart(2, '0');
      const key = await image(png, P(`reports/polarization/p${n}.webp`), { width: 1100, quality: 78 });
      const thumb = await image(png, P(`reports/polarization/p${n}-thumb.webp`), { width: 120, quality: 70 });
      list.push({ key, thumb, page: i });
    }
    manifest['@report-polarization'] = list;
    await record(POL_PDF);
  },

  async truss() {
    const pptx = `${TRUSS}/Truss Projects.pptx`;
    for (const [name, file] of [['finished', 'image15.jpg'], ['testing', 'image16.jpg']]) { // team photo left out at Juan's request
      await image(zipEntry(pptx, `ppt/media/${file}`), P(`truss/${name}.webp`), { width: 1200 });
    }
    const dwgs = [['assembly', 'Truss Assembly Drawing'], ['horizontal-members', 'Horizontal Members Drawing'], ['vertical-members', 'Vertical Members Drawing'], ['diagonal-members', 'Diagonal Members Drawing'], ['gussets', 'Gussets Drawing']];
    for (const [name, file] of dwgs) await image(swPreview(`${TRUSS}/Truss CAD/${file}.SLDDRW`), P(`truss/drawing-${name}.webp`), {});
    await copyPdf(`${TRUSS}/Truss Analysis Group 9 0104.pdf`, join(PUB, 'docs/truss/truss-analysis.pdf'));
  },

  async arm() {
    const deck = openPdf(`${TEAM}/Project Presentation ENME272.pdf`);
    // Assembly-level views
    // The full-assembly render carries a stray edge line and the SolidWorks axis triad on its left; crop them off.
    for (const [name, page, crop] of [['assembly', 5, [0.14, 0, 1, 1]], ['exploded', 8], ['base-subassembly', 11], ['gripper-subassembly', 12]]) {
      await image(pdfImage(deck, page), P(`robotic-arm/assembly/${name}.webp`), { canvas: [1200, 900], trim: true, pad: 0.06, crop });
    }
    // One isometric render per part: even pages 14–62 (the following odd page is its drawing), plus p64.
    const parts = ['Bolt', 'Clip', 'Cross base motor', 'Cross base', 'Extrusion, horizontal 400 mm', 'Extrusion, horizontal 450 mm', 'Extrusion, vertical',
      'Fasteners', 'Gear', 'Gripper arm', 'Lego hand support', 'Motor', 'Screw for gear', 'Servo pin', 'Servo', 'Arch', 'Arm connector, long',
      'Arm connector, short', 'Cross base motor 2', 'External support, long', 'External support, straight', 'Inner middle bar', 'Middle bar',
      'Fastener and servo holder', 'Motor holder'];
    // From the Arch slide (p44) on, the largest embedded raster on a render slide is a
    // hidden drawing, so those slides are rendered and cropped to the content area instead.
    const renderSlide = async (page) => pdfRender(deck, page, 3.5, [0.2, 0.09, 0.8, 0.885]);
    const list = [];
    parts.push('Gripper mount');
    for (const [i, name] of parts.entries()) {
      const page = 14 + i * 2;
      const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/-$/, '');
      const src = page >= 44 ? await renderSlide(page) : pdfImage(deck, page);
      const key = await image(src, P(`robotic-arm/parts/${String(i + 1).padStart(2, '0')}-${slug}.webp`), { canvas: [1200, 900], trim: true, pad: 0.12 });
      list.push({ key, name });
    }
    manifest['@arm-parts'] = list;
    // Drawings (vector PDFs → render)
    const dir = `${TEAM}/Section 0301 - Team 5/Drawing PDFS`;
    const drawings = ['Isometric View', 'BOM', 'Arch', 'Arm Connector Long', 'Arm Connector Short', 'Bolt', 'Clip', 'Cross Base', 'Cross Base Motor', 'Cross Base Motor 2',
      'External Support Long', 'External Support Straight', 'Extrusion Horizontal 400', 'Extrusion Horizontal 450', 'Extrusion Vertical', 'Fastener and Servo Holder',
      'Fasteners', 'Gear', 'Gripper Arm', 'Gripper Mount', 'Inner Middle Bar', 'Lego Hand Support', 'Middle Bar', 'Motor', 'Motor Holder', 'Screw for Gear', 'Servo', 'Servo Pin'];
    const dl = [];
    for (const name of drawings) {
      const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
      const key = await image(await pdfRender(openPdf(`${dir}/${name}.pdf`), 1, 2.6), P(`robotic-arm/drawings/${slug}.webp`), { width: 1600 });
      dl.push({ key, name: name === 'BOM' ? 'Exploded view and bill of materials' : name === 'Isometric View' ? 'Assembly, four views' : name });
    }
    manifest['@arm-drawings'] = dl;
    // Motion study: crop to the arm's full swing (measured across all frames: x 947–1422, y 152–564) plus margin.
    await video(`${TEAM}/Section 0301 - Team 5.mp4`, P('robotic-arm/animation.mp4'), { crop: '620:560:875:78', width: 620, crf: 22, poster: 0.85 });
  },

  async stand() {
    const doc = openPdf(`${CAD}/Individual Design Project/Individual Design Project .pdf`);
    await image(pdfImage(doc, 1, 0), P('phone-stand/render-iso.webp'), { canvas: [1200, 900], trim: true });
    await image(pdfImage(doc, 1, 1), P('phone-stand/render-front.webp'), { canvas: [1200, 900], trim: true });
    // Drawing: Juan's own PDF export (vector, sharp); fall back to the image in the deck.
    const holderPdf = `${CAD}/Individual Design Project/Holder.pdf`;
    await image(existsSync(holderPdf) ? await pdfRender(openPdf(holderPdf), 1, 2.6) : pdfImage(doc, 3, 0), P('phone-stand/drawing.webp'), { width: 1600 });
    await image(pdfImage(doc, 5, 0), P('phone-stand/printed-front.webp'), { width: 900 });
    await image(pdfImage(doc, 5, 1), P('phone-stand/printed-side.webp'), { width: 900 });
    await image(pdfImage(doc, 6, 0), P('phone-stand/printed-hand-1.webp'), { width: 900 });
    await image(pdfImage(doc, 6, 1), P('phone-stand/printed-hand-2.webp'), { width: 900 });
    // In use, holding Juan's phone. Only shots where the screen is off or not visible
    // (the others show a video with people on screen).
    await image(pdfImage(doc, 9, 1), P('phone-stand/with-phone-landscape.webp'), { width: 900, trim: true });
    await image(pdfImage(doc, 10, 1), P('phone-stand/with-phone-portrait.webp'), { width: 900 });
  },

  /**
   * ENME272 coursework. Reads the piece list from src/data/coursework.json and finds each
   * export either in `media/CAD exports/<folder>/` or next to its SolidWorks source in the
   * course folder (where Juan saved them): `<name>.jpg|.png|…` = isometric image,
   * `<name>.pdf` or `<name> Drawing.pdf` = drawing, `<name>.mp4|.avi|.mov` = motion study.
   * Missing exports are skipped; the page shows a placeholder for them.
   * Homework 7's FEA screenshots come straight from Homework_7.pdf (page 1, the prompt, is skipped).
   */
  async coursework() {
    const EXP = `${M}/CAD exports`;
    const data = JSON.parse(readFileSync('src/data/coursework.json', 'utf8'));
    const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    // Course folder holding each assignment's sources (and Juan's exports beside them).
    const SRC = {
      HW2: 'Homeworks/Homework 2 Files', HW3: 'Homeworks/Homework 3', HW4: 'Homeworks/Homework 4',
      HW5: 'Homeworks/Homework 5', 'HW6 - Bearing': 'Homeworks/Homework 6/Bearing',
      'HW6 - Robot': 'Homeworks/Homework 6/Open Ended Design - Robot Assembly and Parts',
      HW8: 'Homeworks/Homework 8', HW9: 'Homeworks/Homework 9', HW10: 'Homeworks/Homework 10',
      'Exam 1 Practice': 'Exams/EXAM 1 PRACTICE', 'Exam 1': 'Exams/Exam 1 - Juan Cortés',
    };
    const ALIAS = { 'Robot Backpack': ['Robot Packpack'] }; // file names as saved
    const walk = (d) => (existsSync(d) ? readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === 'OldVersions' ? [] : walk(join(d, e.name))) : [join(d, e.name)])) : []);
    const index = Object.fromEntries(Object.entries(SRC).map(([k, d]) => [k, walk(`${CAD}/${d}`)]));
    const find = (folder, name, exts, { drawing = false } = {}) => {
      const names = [name, ...(ALIAS[name] ?? [])].flatMap((n) => (drawing ? [n, `${n} Drawing`] : [n]));
      const want = new Set(names.flatMap((n) => exts.map((e) => `${n}.${e}`.toLowerCase())));
      const inExports = names.flatMap((n) => exts.map((e) => `${EXP}/${folder}/${n}.${e}`)).find((p) => existsSync(p));
      return inExports ?? (index[folder] ?? []).find((p) => want.has(p.split(/[\\/]/).pop().toLowerCase()));
    };
    const IMG = ['png', 'jpg', 'jpeg', 'tif', 'tiff', 'webp'];
    let found = 0, missing = 0;
    const iso = async (folder, name) => {
      const src = find(folder, name, IMG);
      if (!src) { missing++; return; }
      found++;
      await image(src, P(`coursework/${slug(folder)}/${slug(name)}.webp`), { canvas: [1200, 900], trim: true, pad: 0.08, swBackground: true });
    };
    const drawing = async (folder, name) => {
      const src = find(folder, name, ['pdf'], { drawing: true });
      if (!src) { missing++; return; }
      found++;
      await image(await pdfRender(openPdf(src), 1, 2.6), P(`coursework/${slug(folder)}/${slug(name)}-drawing.webp`), { width: 1600 });
    };
    for (const g of data.groups) {
      for (const p of g.pieces) {
        await iso(p.folder, p.name);
        if (p.drawing) await drawing(p.folder, p.name);
      }
      for (const d of g.extraDrawings ?? []) await drawing(d.folder, d.name);
      if (g.animation) {
        const src = find(g.animation.folder, g.animation.name, ['mp4', 'avi', 'mov']);
        if (src) await video(src, P(`coursework/${slug(g.animation.folder)}/${slug(g.animation.name)}.mp4`), { width: 1000, crf: 25, poster: 0.5 });
      }
    }
    for (const f of data.fea) {
      const src = find(f.folder, f.name, IMG);
      if (!src) { missing++; continue; }
      found++;
      await image(src, P(`coursework/fea/${slug(f.folder)}-${slug(f.name)}.webp`), { width: 1400 });
    }
    // Homework 7: SolidWorks Simulation screenshots (pp. 2, 4, 5) and the convergence table (p. 3).
    const hw7 = openPdf(`${CAD}/Homeworks/Homework_7.pdf`);
    await image(pdfImage(hw7, 2), P('coursework/fea/hw7-beam-displacement.webp'), { width: 1400 });
    await image(pdfImage(hw7, 4), P('coursework/fea/hw7-piston-1060-alloy.webp'), { width: 1400 });
    await image(pdfImage(hw7, 5), P('coursework/fea/hw7-piston-7075-t6.webp'), { width: 1400 });
    await image(await pdfRender(hw7, 3, 3, [0.07, 0.06, 0.84, 0.545]), P('coursework/fea/hw7-convergence-table.webp'), { width: 1400, trim: true });
    log(`  coursework exports: ${found} found, ${missing} still pending`);
  },

  /**
   * Every page of each report/deck as WebP (for in-page reading) plus a 120 px thumbnail.
   * Lists go to the manifest as '@report-<id>'. The PDFs stay downloadable.
   */
  async reports() {
    const sets = [
      ['i-beam', `${BEAM}/Final Design Report - The Beam Team - Team 6 ENES220.pdf`, 2.0],
      ['geothermal', `${GEO}/Deliverables/Final Report - Team 4 ENES232.pdf`, 2.0],
      ['otv', `${OTV}/Final Design Briefs ENES100.pdf`, 2.0],
      ['truss', `${TRUSS}/Truss Analysis Group 9 0104.pdf`, 2.0],
      ['research-deck', `${R}/Juan_Cortes_Final_Research_Presentation.pdf`, 3.0],
    ];
    for (const [id, src, scale] of sets) {
      const doc = openPdf(src);
      const list = [];
      for (let i = 1; i <= doc.countPages(); i++) {
        const png = await pdfRender(doc, i, scale);
        const n = String(i).padStart(2, '0');
        const key = await image(png, P(`reports/${id}/p${n}.webp`), { width: id === 'research-deck' ? 1360 : 1100, quality: 78 });
        const thumb = await image(png, P(`reports/${id}/p${n}-thumb.webp`), { width: 120, quality: 70 });
        list.push({ key, thumb, page: i });
      }
      manifest[`@report-${id}`] = list;
    }
  },

  /** Rebuild width/height/poster entries for everything already in public/ (no re-encoding). */
  async scan() {
    const walk = (d) => (existsSync(d) ? readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)])) : []);
    for (const f of [...walk(join(PUB, 'media')), ...walk(join(PUB, 'docs')), ...walk(join(PUB, 'cv'))]) {
      if (f.endsWith('.mp4')) {
        const { dur, v } = probe(f);
        const poster = '/' + f.slice(PUB.length + 1).replace(/\\/g, '/').replace(/\.mp4$/, '.webp');
        await record(f, { w: v.width, h: v.height, poster, duration: Math.round(dur * 10) / 10 });
      } else if (/\.(webp|png|jpe?g|pdf)$/.test(f)) {
        const key = '/' + f.slice(PUB.length + 1).replace(/\\/g, '/');
        await record(f, manifest[key]?.alt ? { alt: manifest[key].alt } : {});
      }
    }
    log('  scanned', Object.keys(manifest).length, 'entries');
  },

  async site() {
    // Apple touch icon from the existing favicon (JC monogram), not from a photo.
    await sharp('public/favicon.svg', { density: 600 }).resize(180, 180).flatten({ background: '#0B1120' }).png().toFile('public/apple-touch-icon.png');
    log('  png /apple-touch-icon.png', kb('public/apple-touch-icon.png'));
  },
};

// Merge into the manifest on disk at write time, so two runs in parallel don't drop each other's entries.
const save = () => {
  ensure(MANIFEST);
  const onDisk = existsSync(MANIFEST) ? JSON.parse(readFileSync(MANIFEST, 'utf8')) : {};
  const merged = Object.fromEntries(Object.entries({ ...onDisk, ...manifest }).sort(([a], [b]) => a.localeCompare(b)));
  writeFileSync(MANIFEST, JSON.stringify(merged, null, 1) + '\n');
};
const target = only.split(':')[0];
for (const [name, job] of Object.entries(jobs)) {
  if (target ? !name.startsWith(target) : name === 'scan') continue;
  if (target === 'research' && name === 'researchdeck') continue;
  log(`\n▸ ${name}`);
  await job();
  save();
}
log('\nmanifest →', MANIFEST, Object.keys(manifest).length, 'entries');
