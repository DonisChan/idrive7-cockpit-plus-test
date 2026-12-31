#!/usr/bin/env node
/**
 * Unit & integration tests for cockpit-fullview companion tool,
 * Schema 2 catalog.json output, and dual-package MGU Store tarballs.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const childProcess = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const {
  PROFILE_NAME,
  buildCockpitProfileText,
  activate,
  deactivate
} = require(path.join(ROOT, 'tools', 'cockpit-fullview', 'files', 'cockpit_fullview.js'));
const { readTarEntries, verifyToolPackage, loadExtraCatalogEntries } = require(path.join(ROOT, 'release', 'build_catalog.js'));
const { patchIdriveApps } = require(path.join(ROOT, 'native', 'fullview-patch.js'));
const { EventEmitter } = require('events');

const SAMPLE_ID7_CONF = [
  '# FullView ID7 profile',
  'fullview_mode = panel-safe',
  'panel_pos = 144,0',
  'shape_bottom = 408x168',
  'shape_top = 374x354',
  '',
  '[waze-on-cluster]',
  'speed_pod = 1',
  'guidance_pod = 1',
  'trip_pod = 1',
  'alert = 1',
  'units = km/h',
  ''
].join('\n');

function mkTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-fv-test-'));
}

function testBuildCockpitProfileDisablesPodsOnly() {
  const out = buildCockpitProfileText(SAMPLE_ID7_CONF);
  assert.ok(out.includes('fullview_mode = panel-safe'), 'preserves fullview_mode');
  assert.ok(out.includes('shape_top = 374x354'), 'preserves KOMBI4 top contour mask');
  assert.ok(out.includes('shape_bottom = 408x168'), 'preserves KOMBI4 bottom contour mask');
  assert.ok(out.includes('alert = 1'), 'preserves overspeed red halo alert');
  assert.ok(/^\s*speed_pod\s*=\s*0\s*$/m.test(out), 'sets speed_pod = 0');
  assert.ok(/^\s*guidance_pod\s*=\s*0\s*$/m.test(out), 'sets guidance_pod = 0');
  assert.ok(/^\s*trip_pod\s*=\s*0\s*$/m.test(out), 'sets trip_pod = 0');
}

function testActivateAndDeactivateWithExistingLocalConf() {
  const tmp = mkTempDir();
  const wocDir = path.join(tmp, 'waze-on-cluster');
  const mockLog = path.join(tmp, 'systemctl.log');
  fs.mkdirSync(path.join(wocDir, 'vehicles'), { recursive: true });
  fs.writeFileSync(path.join(wocDir, 'vehicles', 'ID7.conf'), SAMPLE_ID7_CONF, 'utf8');
  const origLocal = '# User custom settings\nunits = km/h\nhud_width_pct = 85\n';
  fs.writeFileSync(path.join(wocDir, 'waze-on-cluster.local.conf'), origLocal, 'utf8');

  const actRes = activate({ wocDir, skipSystemctl: true, mockLog });
  assert.ok(actRes.status.includes(PROFILE_NAME));

  const generatedProfile = fs.readFileSync(path.join(wocDir, 'vehicles', `${PROFILE_NAME}.conf`), 'utf8');
  assert.ok(/^\s*speed_pod\s*=\s*0\s*$/m.test(generatedProfile));
  assert.ok(/^\s*guidance_pod\s*=\s*0\s*$/m.test(generatedProfile));
  assert.ok(/^\s*trip_pod\s*=\s*0\s*$/m.test(generatedProfile));

  const updatedLocal = fs.readFileSync(path.join(wocDir, 'waze-on-cluster.local.conf'), 'utf8');
  assert.ok(updatedLocal.includes('units = km/h'), 'preserves existing local.conf settings');
  assert.ok(updatedLocal.includes('hud_width_pct = 85'), 'preserves hud setting');
  assert.ok(/^\s*fullview_profile\s*=\s*ID7-cockpit\s*$/m.test(updatedLocal));
  assert.ok(/^\s*speed_pod\s*=\s*0\s*$/m.test(updatedLocal));
  const featuresOut = fs.readFileSync(path.join(wocDir, 'features.conf'), 'utf8');
  assert.ok(/^\s*hosted_vpp_scale\s*=\s*1\s*$/m.test(featuresOut), 'must enable hosted_vpp_scale in features.conf');
  assert.ok(/^\s*always_packed\s*=\s*1\s*$/m.test(featuresOut), 'must enable always_packed in features.conf');

  // Idempotent second activate must not overwrite .cockpit-bak backup
  fs.writeFileSync(path.join(wocDir, 'waze-on-cluster.local.conf'), updatedLocal + '\nspeed_pod = 0\n', 'utf8');
  activate({ wocDir, skipSystemctl: true, mockLog });
  assert.strictEqual(fs.readFileSync(path.join(wocDir, 'waze-on-cluster.local.conf.cockpit-bak'), 'utf8'), origLocal);

  const deactRes = deactivate({ wocDir, skipSystemctl: true, mockLog });
  assert.ok(deactRes.status.includes('Restored'));
  assert.strictEqual(fs.readFileSync(path.join(wocDir, 'waze-on-cluster.local.conf'), 'utf8'), origLocal);
  assert.strictEqual(fs.existsSync(path.join(wocDir, 'features.conf')), false, 'must remove generated features.conf on deactivate');
  assert.strictEqual(fs.existsSync(path.join(wocDir, 'vehicles', `${PROFILE_NAME}.conf`)), false);
  assert.strictEqual(fs.existsSync(path.join(wocDir, 'waze-on-cluster.local.conf.cockpit-bak')), false);
  assert.strictEqual(fs.existsSync(path.join(wocDir, 'cockpit-fullview.state.json')), false);

  const calls = fs.readFileSync(mockLog, 'utf8').trim().split(/\r?\n/);
  assert.ok(calls.length >= 2 && calls.every((c) => c === 'systemctl try-restart waze-on-cluster.service'));

  fs.rmSync(tmp, { recursive: true, force: true });
}

function testRepairAndRestoreStaleClusterRenderLocalConf() {
  const tmp = mkTempDir();
  const wocDir = path.join(tmp, 'waze-on-cluster');
  const crDir = path.join(tmp, 'cluster-render');
  const mockLog = path.join(tmp, 'systemctl.log');
  fs.mkdirSync(wocDir, { recursive: true }); // open-source woc: no vehicles/ID7.conf
  fs.mkdirSync(crDir, { recursive: true });
  const staleCr = 'panel_scene_id = 0x010004f0\npanel_fallback_scene_id = 0x01000400\n';
  fs.writeFileSync(path.join(crDir, 'cluster-render.local.conf'), staleCr, 'utf8');

  const actRes = activate({ wocDir, crDir, skipSystemctl: true, mockLog });
  assert.ok(actRes.status.includes('repaired stale cluster-render.local.conf'), 'must report stale cluster-render repair');
  const repaired = fs.readFileSync(path.join(crDir, 'cluster-render.local.conf'), 'utf8');
  assert.ok(/^\s*panel_scene_id\s*=\s*0x010004f8\s*$/m.test(repaired), 'must repair panel_scene_id to 0x010004f8');
  assert.ok(/^\s*panel_yield_slots\s*=\s*0x202\s*$/m.test(repaired), 'must configure panel_yield_slots = 0x202 for steering-wheel Phone/Media list');
  assert.ok(/^\s*hud_yield_slots\s*=\s*0x321,0x322\s*$/m.test(repaired), 'must configure hud_yield_slots = 0x321,0x322 for HUD calls/lists');
  assert.ok(/^\s*panel_linger_ms\s*=\s*300\s*$/m.test(repaired), 'must configure panel_linger_ms = 300 for fast call yield');
  assert.strictEqual(fs.readFileSync(path.join(crDir, 'cluster-render.local.conf.cockpit-bak'), 'utf8'), staleCr);
  const featOpen = fs.readFileSync(path.join(wocDir, 'features.conf'), 'utf8');
  assert.ok(/^\s*hosted_vpp_scale\s*=\s*1\s*$/m.test(featOpen) && /^\s*always_packed\s*=\s*1\s*$/m.test(featOpen), 'open-source woc without vehicles/ID7.conf must still get features.conf acceleration');

  // Idempotent second run must not clobber backup
  activate({ wocDir, crDir, skipSystemctl: true, mockLog });
  assert.strictEqual(fs.readFileSync(path.join(crDir, 'cluster-render.local.conf.cockpit-bak'), 'utf8'), staleCr);

  const deactRes = deactivate({ wocDir, crDir, skipSystemctl: true, mockLog });
  assert.ok(deactRes.status.includes('Restored'));
  assert.strictEqual(fs.readFileSync(path.join(crDir, 'cluster-render.local.conf'), 'utf8'), staleCr);
  assert.strictEqual(fs.existsSync(path.join(crDir, 'cluster-render.local.conf.cockpit-bak')), false);
  assert.strictEqual(fs.existsSync(path.join(wocDir, 'features.conf')), false, 'must remove generated features.conf on deactivate');

  // Fresh cluster-render dir without pre-existing cluster-render.local.conf: creates it and removes it cleanly on deactivate
  const crFreshDir = path.join(tmp, 'cluster-render-fresh');
  fs.mkdirSync(crFreshDir, { recursive: true });
  activate({ wocDir, crDir: crFreshDir, skipSystemctl: true, mockLog });
  const freshConf = fs.readFileSync(path.join(crFreshDir, 'cluster-render.local.conf'), 'utf8');
  assert.ok(/^\s*panel_yield_slots\s*=\s*0x202\s*$/m.test(freshConf), 'fresh crDir must get panel_yield_slots = 0x202');
  assert.ok(/^\s*hud_yield_slots\s*=\s*0x321,0x322\s*$/m.test(freshConf), 'fresh crDir must get hud_yield_slots = 0x321,0x322');
  assert.ok(/^\s*panel_linger_ms\s*=\s*300\s*$/m.test(freshConf), 'fresh crDir must get panel_linger_ms = 300');
  activate({ wocDir, crDir: crFreshDir, skipSystemctl: true, mockLog }); // idempotent second call
  deactivate({ wocDir, crDir: crFreshDir, skipSystemctl: true, mockLog });
  assert.strictEqual(fs.existsSync(path.join(crFreshDir, 'cluster-render.local.conf')), false, 'deactivate must remove newly generated cluster-render.local.conf');

  const calls = fs.readFileSync(mockLog, 'utf8').trim().split(/\r?\n/);
  assert.ok(calls.includes('systemctl try-restart cluster-render.service'), 'must try-restart cluster-render.service');
  fs.rmSync(tmp, { recursive: true, force: true });
}

function testActivateNoOpWhenWazeAbsent() {
  const tmp = mkTempDir();
  const missingWoc = path.join(tmp, 'does-not-exist');
  const missingCr = path.join(tmp, 'cr-absent');
  const res = activate({ wocDir: missingWoc, crDir: missingCr, skipSystemctl: true });
  assert.ok(res.status.includes('skipped'));
  assert.strictEqual(fs.existsSync(missingWoc), false);
  const deact = deactivate({ wocDir: missingWoc, crDir: missingCr, skipSystemctl: true });
  assert.ok(deact.status.includes('nothing to restore'));
  fs.rmSync(tmp, { recursive: true, force: true });
}

function testAppRequiresAndSchema2Catalog() {
  const appJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'apps', 'id7_cockpit_plus', 'app.json'), 'utf8'));
  const compJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'tools', 'cockpit-fullview', 'component.json'), 'utf8'));
  const { UPSTREAM_PINS } = require(path.join(ROOT, 'native', 'fullview-patch.js'));
  assert.strictEqual(appJson.requires['cluster-render'], UPSTREAM_PINS.clusterRenderVersion);
  assert.strictEqual(appJson.requires['waze-on-cluster'], UPSTREAM_PINS.wazeOnClusterVersion);
  assert.strictEqual(appJson.requires['cockpit-fullview'], compJson.version);

  const dryRes = childProcess.execFileSync(
    process.execPath,
    [path.join(ROOT, 'release', 'build_catalog.js'), '--repo', 'Hyperionism/idrive7-cockpit-plus', '--dry-run'],
    { cwd: ROOT, encoding: 'utf8' }
  );
  assert.ok(dryRes.includes('Schema 2 catalog.json'));

  const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'dist', 'catalog.json'), 'utf8'));
  assert.strictEqual(catalog.schema, 2);
  assert.ok(Array.isArray(catalog.components), 'Schema 2 catalog components must be an array');
  assert.strictEqual(catalog.components.length, 2);

  const toolEntry = catalog.components.find((c) => c.id === 'cockpit-fullview');
  const appEntry = catalog.components.find((c) => c.id === 'id7_cockpit_plus');
  assert.ok(toolEntry && toolEntry.kind === 'tool' && toolEntry.artifact && toolEntry.artifact.sha256);
  assert.ok(appEntry && appEntry.kind === 'app' && appEntry.artifact && appEntry.artifact.sha256);
  assert.ok(toolEntry.texts && toolEntry.texts['zh-CN'] && toolEntry.texts['zh-CN'].title, 'tool catalog entry must include zh-CN texts');
  assert.ok(appEntry.texts && appEntry.texts['zh-CN'] && appEntry.texts['zh-CN'].title, 'app catalog entry must include zh-CN texts');
  assert.ok(toolEntry.texts && toolEntry.texts['zh-TW'] && toolEntry.texts['zh-TW'].title, 'tool catalog entry must include zh-TW texts');
  assert.ok(appEntry.texts && appEntry.texts['zh-TW'] && appEntry.texts['zh-TW'].title, 'app catalog entry must include zh-TW texts');
  assert.strictEqual(appEntry.requires['cockpit-fullview'], toolEntry.version);

  const toolTgz = path.join(ROOT, 'dist', toolEntry.artifact.name);
  const verifiedTool = verifyToolPackage(toolTgz);
  assert.strictEqual(verifiedTool.id, 'cockpit-fullview');
  const entries = readTarEntries(toolTgz);
  assert.ok(entries.has('component.json'));
  assert.ok(entries.has('files/cockpit_fullview.js'));
  assert.ok(entries.has('files/cockpit_vision_web.js'));
  assert.ok(entries.has('files/cockpit_lane_inject.js'));
  assert.ok(entries.has('files/cockpit_logs.js'));
  assert.ok(entries.has('units/cockpit-lane-inject.service'));
  assert.ok(entries.has('units/cockpit-logs.socket'));
  assert.ok(entries.has('units/cockpit-logs.service'));
  assert.ok(Array.isArray(verifiedTool.enable), 'verifiedTool.enable must be an array');
  const enabledUnits = verifiedTool.enable.map((e) => e.unit);
  assert.ok(enabledUnits.includes('cockpit-lane-inject.service') && enabledUnits.includes('cockpit-logs.socket'),
    'cockpit-lane-inject.service and cockpit-logs.socket must be enabled: ' + JSON.stringify(enabledUnits));
  if (entries.has('files/cockpit-cid-vision')) {
    assert.ok(enabledUnits.includes('cockpit-cid-vision.service'), 'cockpit-cid-vision.service must be enabled when binary is bundled');
  }

  const mguStoreMeta = JSON.parse(fs.readFileSync(path.join(ROOT, 'dist', 'mgu-store.json'), 'utf8'));
  assert.ok(mguStoreMeta.apps && mguStoreMeta.apps.id7_cockpit_plus);
}

function testFullviewUpstreamPatcherAndExtraCatalog() {
  const tmp = mkTempDir();
  const idriveRoot = path.join(tmp, 'idrive-apps');
  const crDir = path.join(idriveRoot, 'native', 'cluster-render');
  const wocDir = path.join(idriveRoot, 'native', 'waze-on-cluster');
  const wocAppDir = path.join(idriveRoot, 'apps', 'robertn_waze_cluster');
  fs.mkdirSync(path.join(crDir, 'kit'), { recursive: true });
  fs.mkdirSync(path.join(crDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(wocDir, 'patch'), { recursive: true });
  fs.mkdirSync(path.join(wocDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(wocAppDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(wocAppDir, 'package'), { recursive: true });

  fs.writeFileSync(path.join(crDir, 'kit', 'map_geometry.h'), 'constexpr uint32_t kMapAreaWidth = 1088;\nconstexpr uint32_t kMapAreaHeight = 480;\n', 'utf8');
  fs.writeFileSync(path.join(crDir, 'kit', 'map_geometry.cpp'), 'if (tex_w > kMapAreaWidth || tex_h > kMapAreaHeight)\n        return "texture larger than the 1088x480 map area";\n', 'utf8');
  const origAtlas = 'const char *const kAtlasFragmentShader = R"(#version 100\nvoid main() { gl_FragColor = vec4(1.0); })";\n';
  const origBlock = [
    'const char *const kMapLookup = R"(',
    'uniform float u_indexed;',
    'vec2 map_block(vec2 blk) {',
    '    if (u_indexed < 0.5) return blk;',
    '    float x = mod(blk.y, 4.0) * 136.0 + floor(blk.x * 0.5);',
    '    vec2 uv = (vec2(x, floor(blk.y * 0.25)) + 0.5) / vec2(544.0, 120.0);',
    '    vec4 ids = texture2D(u_image, uv);',
    '    vec2 id = mod(blk.x, 2.0) < 0.5 ? ids.rg : ids.ba;',
    '    float ix = byte_of(id.x) + 256.0 * byte_of(id.y);',
    '    float row = floor((ix + 0.5) / 272.0);',
    '    return vec2(ix - row * 272.0, 30.0 + row);',
    '}',
    ')";',
    'const char *const kBlockFragmentShader = R"(#version 100\nvoid main() { gl_FragColor = vec4(1.0); })";'
  ].join('\n') + '\n';
  fs.writeFileSync(path.join(crDir, 'kit', 'yuv_atlas.cpp'), origAtlas, 'utf8');
  fs.writeFileSync(path.join(crDir, 'kit', 'block_pack.cpp'), origBlock, 'utf8');
  fs.writeFileSync(path.join(crDir, 'src', 'map_upload.h'), [
    'class MapUpload {',
    'public:',
    '    static constexpr size_t kTable = 65536;',
    '    static constexpr size_t kRow = 544 * 4;',
    '    static constexpr size_t kIndices = 30 * kRow;',
    '    static constexpr size_t kBytes = 120 * kRow;',
    'private:',
    '    size_t encode(const Bytes &blocks, size_t limit);',
    '};'
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(crDir, 'src', 'map_upload.cpp'), [
    'size_t MapUpload::encode(const Bytes &blocks, size_t limit)',
    '{',
    '    dictionary_.resize(kBytes);',
    '    lookup_.assign(kTable, 0);',
    '    size_t end = kIndices;',
    '    for (size_t i = 0; i < kBytes; i += 8) {',
    '        uint64_t key;',
    '        std::memcpy(&key, &blocks[i], 8);',
    '        uint16_t pos = (uint16_t)(((key ^ (key >> 31)) * 11400714819323198485ull) >> 48);',
    '        unsigned probes = 0;',
    '        while (lookup_[pos] && std::memcmp(&dictionary_[kIndices + (lookup_[pos] - 1) * 8], &blocks[i], 8)) {',
    '            if (++probes == 32)',
    '                return 0;',
    '            ++pos;',
    '        }',
    '        if (!lookup_[pos]) {',
    '            if (end + 8 > limit)',
    '                return 0;',
    '            lookup_[pos] = (uint16_t)((end - kIndices) / 8 + 1);',
    '            std::memcpy(&dictionary_[end], &blocks[i], 8);',
    '            end += 8;',
    '        }',
    '        const unsigned id = lookup_[pos] - 1;',
    '        dictionary_[i / 4] = (uint8_t)id;',
    '        dictionary_[i / 4 + 1] = (uint8_t)(id >> 8);',
    '    }',
    '    const size_t padded = (end + kRow - 1) / kRow * kRow;',
    '    std::fill(dictionary_.begin() + end, dictionary_.begin() + padded, 0);',
    '    return padded;',
    '}',
    '',
    '// A partial write addresses 8-byte blocks in the destination bank. An',
    '// indexed image can use a shorter prefix than its predecessor.',
    'static UploadPlan changes(const MapUpload::Bytes &before, const MapUpload::Bytes &after, size_t bytes)',
    '{',
    '    const uint32_t rows = (uint32_t)(bytes / MapUpload::kRow);',
    '    if (before.size() >= bytes) {',
    '        for (unsigned tile : {4u, 8u, 16u, 32u}) {',
    '            crk::UploadPlanner planner(272, rows, 8, tile, tile);',
    '            UploadPlan delta = planner.plan(before.data(), after.data(), 0, nullptr, nullptr, false);',
    '            if (delta.rects.size() > kMaxWrites)',
    '                continue;',
    '            for (PixelRect &r : delta.rects) {',
    '                r.x *= 2;',
    '                r.w *= 2;',
    '            }',
    '            if (delta.bytes + delta.rects.size() * kRectCost < bytes)',
    '                return delta;',
    '            break;',
    '        }',
    '    }',
    '    UploadPlan p;',
    '    p.bytes = bytes;',
    '    p.rects.push_back({0, 0, 544, rows});',
    '    return p;',
    '}',
    '',
    'UploadPlan MapUpload::plan(Bytes &blocks, unsigned bank, bool index)',
    '{',
    '    Bank &dst = banks_[bank];',
    '    UploadPlan p = changes(dst.bytes, blocks, kBytes);',
    '    const size_t cost = p.bytes + kRectCost * p.rects.size();',
    '    const size_t limit = std::min(cost - cost / 16, kBytes - kRow);',
    '    const size_t n = index && limit > kIndices ? encode(blocks, limit) : 0;',
    '    dst.indexed = n && n <= limit;',
    '    if (dst.indexed) {',
    '        p = changes(dst.bytes, dictionary_, n);'
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(crDir, 'src', 'video_layer.h'), [
    'struct VideoEdge {',
    '    uint32_t top = 0, bottom = 0, fade = 0, dim = 0, blur = 0;',
    '    bool on() const { return top || bottom; }',
    '    bool operator==(const VideoEdge &o) const',
    '    {',
    '        return top == o.top && bottom == o.bottom && fade == o.fade && dim == o.dim && blur == o.blur;',
    '    }',
    '    bool operator!=(const VideoEdge &o) const { return !(*this == o); }',
    '};',
    'extern const char *const kEdgeAtlasFragmentShader;',
    'std::string edge_block_shader(bool indexed);',
    'bool set_edge(const VideoEdge &e, int atlas_effect, int block_effect);',
    '    void make_edge_quads();',
    '    void drop_edge_quads();',
    '    bool map_banks() const { return p_.map_updates && p_.w == 1088 && p_.h == 480; }'
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(crDir, 'src', 'video_layer.cpp'), [
    'VideoLayer::VideoLayer(uint32_t id, int target, uint64_t seq, crk::UploadPacer &pacer, int atlas_effect,',
    '    dictionary_(dictionary)',
    'if (g_ && s.drawn && opaque_ && s.opacity * s.fade >= 1.0f && !s.turned)',
    'bool VideoLayer::make_atlas_quads(Graph *g)',
    '{',
    '    const float size[2] = {(float)p_.w, (float)p_.h}, zero = 0.0f;',
    '    atlas_quad_ = g->quad(atlas_effect_, drawn_params().rect);',
    '    return atlas_quad_ && g->turn(atlas_quad_, drawn_params().turn()) && g->texture(atlas_quad_, "u_image", atlas_buf_) &&',
    '           g->uniform(atlas_quad_, "u_size", size, 2) && g->uniform(atlas_quad_, "u_opacity", &zero, 1) &&',
    '           g->show(atlas_quad_, false) && g->order(atlas_quad_, order_);',
    '}',
    '',
    'bool VideoLayer::make_block_quads(Graph *g)',
    '{',
    '    const float size[2] = {(float)p_.w, (float)p_.h}, zero = 0.0f;',
    '    block_quad_ = g->quad(block_effect_, drawn_params().rect);',
    '    return block_quad_ && g->turn(block_quad_, drawn_params().turn()) && g->texture(block_quad_, "u_image", block_buf_[0]) &&',
    '           (!dictionary_ || g->uniform(block_quad_, "u_indexed", &zero, 1)) &&',
    '           g->uniform(block_quad_, "u_size", size, 2) && g->uniform(block_quad_, "u_opacity", &zero, 1) &&',
    '           g->show(block_quad_, false) && g->order(block_quad_, order_ + 1);',
    '}',
    '',
    'void VideoLayer::drop_quads()',
    '{',
    '    if (atlas_quad_) g_->drop_quad(atlas_quad_);',
    '    if (block_quad_) g_->drop_quad(block_quad_);',
    '    drop_edge_quads();',
    '}',
    '',
    'bool VideoLayer::set_edge(const VideoEdge &e, int atlas_effect, int block_effect)',
    '{',
    '    if (e == edge_ && (!e.on() || (atlas_effect == edge_fx_[0] && block_effect == edge_fx_[1])))',
    '        return false;',
    '    edge_ = e;',
    '    edge_fx_[0] = atlas_effect;',
    '    edge_fx_[1] = block_effect;',
    '    if (g_) {',
    '        drop_edge_quads();',
    '        make_edge_quads();',
    '    }',
    '    return true;',
    '}',
    '    blocks_shown_ = parked_ = false;',
    '    if (edge_.on() && drawn_params().rect != edge_at_) {   /* the edge\'s quads and blur follow the rect */',
    '        drop_edge_quads();',
    '        make_edge_quads();',
    '    }',
    '    set_opacity();',
    '    map_.pixels(staged_.next_bank).data(), 544, 4, plan.rects,'
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(crDir, 'src', 'service.cpp'), '    comp_.reset(new Compositor(gpu, &slots_, budget, cfg_.upload_burst_ms));\n', 'utf8');
  fs.writeFileSync(path.join(crDir, 'src', 'compositor.h'), [
    '    uint64_t pixel_bytes = 16u << 20;',
    '    int map_fx_ = 0;',
    '    bool map_tried_ = false;',
    '    int edge_fx_[3] = {};   /* atlas, direct blocks, indexed blocks */',
    '    bool edge_tried_ = false;',
    '    bool edge_effects();'
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(crDir, 'src', 'compositor.cpp'), [
    '    if (map_fx_) gpu_->drop_effect(map_fx_);',
    '    for (int fx : edge_fx_)',
    '        if (fx) gpu_->drop_effect(fx);',
    '    return edge_fx_[0] != 0;',
    '}',
    '    const bool map = vp.map_updates && pan && !packed_only && vp.w == 1088 && vp.h == 480;',
    '    const size_t bytes = atlas * (packed_only ? 3 : 4) + (pan ? crk::block_bytes(vp.w, vp.h) : 0) +',
    '                         (map ? 3 * MapUpload::kBytes + 2 * MapUpload::kTable : 0);',
    '    const uint32_t id = admit(owner, target, (int64_t)bytes + (int64_t)composites - (int64_t)now_composites, err);',
    '    if (!id)',
    '        return 0;',
    '    Entry &e = layers_[id];',
    '    if (map && !map_tried_) {',
    '        map_tried_ = true;',
    '        std::string why;',
    '        map_fx_ = gpu_->effect(kQuadVertexShader, crk::map_block_shader().c_str(), &why);',
    '        if (map_fx_)',
    '            edge_fx_[2] = gpu_->effect(kQuadVertexShader, edge_block_shader(true).c_str(), &why);',
    '        if (!edge_fx_[2])',
    '            log_warn("map dictionary unavailable: %s", why.c_str());',
    '    }',
    '    const bool indexed = map && map_fx_ && edge_fx_[2];',
    '    e.layer.reset(new VideoLayer(id, target, ++seq_, pacer_for(target), atlas_fx_, indexed ? map_fx_ : block_fx_,',
    '                                 vp, now_ms, indexed));',
    '                if (ed.on() && !edge_effects())',
    '                    ed = VideoEdge();',
    '                auto *video = static_cast<VideoLayer *>(e.layer.get());',
    '                if (video->set_edge(ed, edge_fx_[0], edge_fx_[video->dictionary() ? 2 : 1])) {',
    'if (!h.shown || !h.edge.on() || x0 < h.rect.x',
    'return lh && lh->host.edge.on() ? clamped(lh->host.edge) : VideoEdge();'
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(crDir, 'src', 'server.cpp'), [
    '{"host_edge", "1"},',
    '    static const char *const edge_keys[] = {"edge_top", "edge_bottom", "edge_fade", "edge_dim", "edge_blur"};',
    '    static const double edge_max[] = {720, 720, 360, 4096, 32};',
    '    double ev[5] = {0, 0, 0, 0, 0};',
    '    for (size_t i = 0; i < 5; i++)',
    '    h.edge.dim = (uint32_t)ev[3];',
    '    h.edge.blur = (uint32_t)ev[4];'
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(crDir, 'component.json'), JSON.stringify({ id: 'cluster-render', kind: 'tool', version: '0.8.13' }), 'utf8');
  fs.writeFileSync(path.join(wocDir, 'waze-on-cluster.conf'), 'tex_size = 1088x480\nturn_card = top\nhosted_vpp_scale = 0\nalways_packed = 0\nidle_ms = 60000\nstall_ms = 6000\n', 'utf8');
  fs.writeFileSync(
    path.join(wocDir, 'patch', 'patchd.js'),
    [
      'function planArgs(panel, mode) {',
      "    var args = ['--panel', panel];",
      '    return args;',
      '}',
      'var keep = rec && rec.enabled === true && Array.isArray(rec.args) && rec.args.length ? rec.args : null;',
      "function dltWanted() { return !quitting && (captureWindow || followState === 'open'); }",
      'function followSync() {',
      '    if (quitting) return;',
      '    var now = monoMs(), session = projection.poll(now);',
      '    if (session) {',
      "        /* a session begins when none ran, or another app's or process's does */",
      '        if (!followApp || followApp.name !== session.name || followApp.pid !== session.pid) followApp = { name: session.name, pid: session.pid, since: now };',
      '        sessionSeen = now;',
      '    }',
      '    if (followApp && now - sessionSeen < SESSION_END_MS) {',
      "        captureCommand({ cmd: 'follow', app: followApp.name, session: followApp.name + '-' + followApp.pid + '-' + followApp.since }, function () {});",
      "    } else if (followState !== 'off') {",
      '        followApp = null;',
      "        captureCommand('unfollow', function (st) { if (st.state === 'unavailable') log('DLT follow: not ended yet (' + st.error + ')'); });",
      '    } else followApp = null;',
      '}'
    ].join('\n') + '\n',
    'utf8'
  );
  fs.mkdirSync(path.join(wocDir, 'patch', 'test'), { recursive: true });
  fs.writeFileSync(
    path.join(wocDir, 'patch', 'test', 'patchd_dlt_test.js'),
    [
      "    ok('capture: asked for its follow while a session runs', fake.follows >= 2, fake.follows);",
      '    var defaultCapture = fakeCapture(DEFAULT_CAPTURE_SOCK);',
      '    var until = Date.now() + 10000;',
      '    while (starts.length < 6 && Date.now() < until) {',
      '    await capturePolls();',
      '    await sessionGates();',
      '    await followRaces();'
    ].join('\n') + '\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(wocDir, 'patch', 'carplay_patch.js'),
    [
      'var RES_DEFAULT = { w: 1088, h: 480, mmw: 138, mmh: 61 };',
      'function resState(buf, r) {',
      '    var g = readRes(buf, r);',
      '    var ours = g.mmw === RES_DEFAULT.mmw && g.mmh === RES_DEFAULT.mmh;',
      '    return ours;',
      '}',
      'function resFor(panel, res, safe) {',
      '    var w = 1632, h = 720, d = { safew: 100, safeh: 100, safex: 0, safey: 0 };',
      '    var g = { w: w, h: h, mmw: RES_DEFAULT.mmw, mmh: RES_DEFAULT.mmh, safew: d.safew, safeh: d.safeh, safex: d.safex, safey: d.safey };',
      '    return g;',
      '}'
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(
    path.join(wocDir, 'src', 'map_feed.h'),
    [
      'struct FeedConfig {',
      '    bool hud_black_background = true;',
      '};',
      'struct FeedStatus {',
      '    bool hud_keep_shown = false;   /* the HUD map kept shown over the stock HMI\'s pop-ups */',
      '};',
      'class MapFeed {',
      '    void set_hud_width(unsigned pct);',
      '    void set_hud_keep_shown(bool keep);',
      '    const char *unpacked_why_ = nullptr;   /* why always_packed did not apply, as last logged */',
      '};'
    ].join('\n') + '\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(wocDir, 'src', 'map_feed.cpp'),
    [
      'namespace {',
      'const char *const kNotTaken = "the cluster renderer does not take it";',
      '',
      '}  // namespace',
      '    } else if (cfg_.target == "hud" && cfg_.scale_down && (sw < cfg_.video.w || sh < cfg_.video.h) && sw >= 64 &&',
      '               sh >= 32 && sw <= cfg_.video.w && sh <= cfg_.video.h) {',
      '        shape_.radius = cfg_.hud_round_corners ? (sh / 12 > 6 ? sh / 12 : 6) : 0;',
      '        shape_.black = cfg_.hud_black_background;',
      '    }',
      '    lo_.klass = "content";',
      '    /* the map takes the slot back from the stock map; in a host\'s scene',
      '     * the scene\'s owner decides that */',
      '    lo_.contend = !hosted();',
      '    lo_.guide_hold = cfg_.guide_hold;',
      '    lo_.yield = hosted() || cfg_.target != "hud" || !cfg_.hud_keep_shown;',
      '    crk::QuadRect q;',
      '    const bool f_series = tw == kFSeriesHudWidth && th == kFSeriesHudHeight;',
      '    const unsigned pct = !cfg_.hud_width_pct && f_series ? kHudStandardPct : cfg_.hud_width_pct;',
      '    if (!pct) {',
      '        q = crk::map_quad(tw, th, cfg_.video.w, cfg_.video.h);',
      '    } else {',
      '        uint64_t w = (uint64_t)tw * (pct > kHudMaxPct ? kHudMaxPct : pct) / 100;',
      '        uint64_t h = (w * cfg_.video.h + cfg_.video.w / 2) / cfg_.video.w;',
      '        if (h > th) {',
      '            h = th;',
      '            w = (h * cfg_.video.w + cfg_.video.h / 2) / cfg_.video.h;',
      '        }',
      '        q = crk::QuadRect{(uint32_t)((tw - w) / 2), (uint32_t)((th - h) / 2), (uint32_t)w, (uint32_t)h};',
      '    }',
      'void MapFeed::set_hud_width(unsigned pct)',
      '{',
      '}',
      'void MapFeed::poll(int64_t now_ms) {',
      '    send_pending(now_ms);',
      '    if (connected_ && !client_.connected()) {',
      '    }',
      '}'
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(
    path.join(wocDir, 'src', 'map_feeds.h'),
    'class MapFeeds {\n    void set_hud_keep_shown(bool keep);\n    bool cluster_on_, hud_on_;\n};\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(wocDir, 'src', 'map_feeds.cpp'),
    [
      '#include <algorithm>',
      'MapFeeds::MapFeeds(const FeedConfig &base, bool cluster, bool hud, unsigned hud_fps)',
      '    : base_(base), hud_fps_(hud_fps), cluster_on_(cluster), hud_on_(hud) {}',
      'void MapFeeds::follow() {',
      '    if (cluster_on_ != !!cluster_) {',
      '        if (cluster_on_) {',
      '        }',
      '    }',
      '    if (hud_on_ && !hud_) {',
      '        FeedConfig fc = base_;',
      '        fc.target = "hud";',
      '        fc.rect = MapRect();   /* map_rect is the cluster\'s */',
      '        fc.video.fps = hud_fps_;',
      '        hud_.reset(new MapFeed(fc));',
      '        hud_->set_stream(live_, frozen_, picture_);',
      '    }',
      '}',
      'void MapFeeds::set_hud(bool on)',
      '{',
      '    hud_on_ = on;',
      '    follow();',
      '}',
      'void MapFeeds::set_hud_keep_shown(bool keep)',
      '{',
      '    base_.hud_keep_shown = keep;',
      '    if (hud_)',
      '        hud_->set_hud_keep_shown(keep);',
      '}',
      'void MapFeeds::poll(int64_t now_ms)',
      '{',
      '    if (cluster_)',
      '        cluster_->poll(now_ms);',
      '}',
      'bool MapFeeds::poll(int64_t now_ms, const std::vector<pollfd> &fds, size_t first)',
      '{',
      '    bool renderer_ev = false;',
      '    return renderer_ev;',
      '}',
      'FeedStatus MapFeeds::status() const {',
      '    FeedStatus s;',
      '    s.cluster = cluster_on_;',
      '    s.hud = hud_on_;',
      '    if (!hud_) {',
      '        s.hud_state = "off";',
      '    }',
      '    s.hud_keep_shown = base_.hud_keep_shown;',
      '    return s;',
      '}'
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(path.join(wocDir, 'component.json'), JSON.stringify({ id: 'waze-on-cluster', kind: 'tool', version: '0.14.15', requires: { 'cluster-render': '0.5.3' } }), 'utf8');
  fs.writeFileSync(path.join(wocAppDir, 'release.json'), JSON.stringify({ requires: { 'waze-on-cluster': '0.14.2' } }), 'utf8');
  fs.writeFileSync(path.join(wocAppDir, 'package', 'package.json'), JSON.stringify({ name: 'robertn_waze_cluster', version: '0.6.16' }), 'utf8');
  fs.writeFileSync(path.join(wocAppDir, 'mgu-app.json'), JSON.stringify({ id: 'robertn_waze_cluster', version: '0.6.16' }), 'utf8');
  fs.writeFileSync(
    path.join(wocAppDir, 'src', 'waze_cluster_control.js'),
    "const SIZE = '1088x480';\nconst SAFE = '504x368+286+72';\nfunction _outdated(ps) { return !!((ps.mode && ps.mode !== 'avb') || (ps.panel && ps.panel !== 'high') || (ps.res && ps.res !== SIZE) || ps.safe || ps.mapurl === 'outdated'); }\n",
    'utf8'
  );

  const { UPSTREAM_PINS: pins } = require(path.join(ROOT, 'native', 'fullview-patch.js'));
  const res = patchIdriveApps(idriveRoot);
  assert.strictEqual(res.clusterRenderVersion, pins.clusterRenderVersion);
  assert.strictEqual(res.wazeOnClusterVersion, pins.wazeOnClusterVersion);
  assert.strictEqual(res.robertnWazeAppVersion, '0.7.1');
  assert.strictEqual(fs.readFileSync(path.join(crDir, 'kit', 'yuv_atlas.cpp'), 'utf8'), origAtlas, 'kit/yuv_atlas.cpp must stay untouched for upstream TraceGpu shader hash parity');
  assert.strictEqual(fs.readFileSync(path.join(crDir, 'kit', 'block_pack.cpp'), 'utf8'), origBlock, 'kit/block_pack.cpp must stay untouched for upstream TraceGpu shader hash parity');
  assert.ok(fs.readFileSync(path.join(crDir, 'src', 'map_upload.h'), 'utf8').includes('frame_bytes(uint32_t w, uint32_t h)'));
  assert.ok(fs.readFileSync(path.join(crDir, 'src', 'map_upload.cpp'), 'utf8').includes('MapUpload::MapUpload(uint32_t w, uint32_t h)'));
  assert.ok(fs.readFileSync(path.join(crDir, 'src', 'service.cpp'), 'utf8').includes('lim.pixel_bytes = 24u << 20;'));
  assert.ok(fs.readFileSync(path.join(crDir, 'src', 'compositor.h'), 'utf8').includes('pixel_bytes = 16u << 20;') && fs.readFileSync(path.join(crDir, 'src', 'compositor.h'), 'utf8').includes('fv_map_fx_') && fs.readFileSync(path.join(crDir, 'src', 'compositor.h'), 'utf8').includes('mask_fx_[3]'));
  assert.ok(fs.readFileSync(path.join(crDir, 'src', 'video_layer.h'), 'utf8').includes('kMaskAtlasFragmentShader') && fs.readFileSync(path.join(crDir, 'src', 'video_layer.h'), 'utf8').includes('fullview_map_block_shader()') && fs.readFileSync(path.join(crDir, 'src', 'video_layer.h'), 'utf8').includes('mask_block_shader(bool indexed)'));
  assert.ok(fs.readFileSync(path.join(crDir, 'src', 'video_layer.h'), 'utf8').includes('masked_quads_'));
  const vlCppOut = fs.readFileSync(path.join(crDir, 'src', 'video_layer.cpp'), 'utf8');
  assert.ok(vlCppOut.includes('if (ma <= 0.002) discard;'));
  assert.ok(vlCppOut.includes('ax < 620.0 - fPx * 1.4') && vlCppOut.includes('-42.11') && vlCppOut.includes('topY = 86.0 + 26.0 * tTop * tTop') && vlCppOut.includes('botY = 606.0 - 8.0 * tBot * tBot') && vlCppOut.includes('dayBoost') && vlCppOut.includes('fSide') && vlCppOut.includes('fTop') && vlCppOut.includes('fBot'));
  assert.ok(vlCppOut.includes('halfW = 560.0 - 220.0 * aDy') && vlCppOut.includes('sqrt(dy * dy + 0.025)') && !vlCppOut.includes('leftX = 612.0') && vlCppOut.includes('112.0 - wy') && vlCppOut.includes('wy - 608.0'));
  assert.ok(vlCppOut.includes('VideoLayer::set_mask()'));
  assert.ok(vlCppOut.includes('(!atlas_quad_ && !block_quad_)'));
  assert.ok(vlCppOut.includes('(atlas_quad_ || block_quad_)'));
  assert.ok(vlCppOut.includes('if (p_.always_packed)\n        masked_quads_ = ok && masked;'));
  assert.ok(vlCppOut.includes('p_.always_packed ? (mask_fx_[1] != 0)'));
  const mfOut = fs.readFileSync(path.join(wocDir, 'src', 'map_feed.cpp'), 'utf8');
  assert.ok(mfOut.includes('lo_.yield = junc_overlay || hosted()'), 'HUD junction must yield to stock popups');
  assert.ok(mfOut.includes('COCKPIT_NATIVE_MAP_ZOOM') && mfOut.includes('read_cockpit_native_zoom_pct()') && mfOut.includes('remake_layer()'));
  const mfhOut = fs.readFileSync(path.join(wocDir, 'src', 'map_feed.h'), 'utf8');
  assert.ok(mfhOut.includes('native_zoom_pct_') && mfhOut.includes('last_zoom_check_ms_') && mfhOut.includes('COCKPIT_HUD_JUNCTION') && mfhOut.includes('HudJunctionSpec'));
  const mfscOut = fs.readFileSync(path.join(wocDir, 'src', 'map_feeds.cpp'), 'utf8');
  assert.ok(mfscOut.includes('#include <cstdio>') && mfscOut.includes('poll_hud_junction') && mfscOut.includes('/dev/shm/cockpit-hud-junction') && mfscOut.includes('carplay_preview.rgb') && mfscOut.includes('s.hud = user_hud_on_;'));
  const cpOut = fs.readFileSync(path.join(wocDir, 'patch', 'carplay_patch.js'), 'utf8');
  assert.ok(cpOut.includes('COCKPIT_PROPORTIONAL_MM') && cpOut.includes('w === 1632 && h === 720') && cpOut.includes('207') && cpOut.includes('92'));
  assert.ok(fs.readFileSync(path.join(crDir, 'src', 'compositor.h'), 'utf8').includes('mask_effects()'));
  assert.ok(fs.readFileSync(path.join(crDir, 'src', 'compositor.cpp'), 'utf8').includes('Compositor::mask_effects()'));
  assert.ok(fs.readFileSync(path.join(crDir, 'src', 'compositor.cpp'), 'utf8').includes('h.edge.any()'));
  assert.ok(fs.readFileSync(path.join(crDir, 'src', 'server.cpp'), 'utf8').includes('"host_mask"'));
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(crDir, 'component.json'), 'utf8')).uninstallable, true);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(wocDir, 'component.json'), 'utf8')).uninstallable, true);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(wocAppDir, 'package', 'package.json'), 'utf8')).version, '0.7.1');
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(wocAppDir, 'mgu-app.json'), 'utf8')).version, '0.7.1');
  assert.ok(fs.readFileSync(path.join(wocAppDir, 'src', 'waze_cluster_control.js'), 'utf8').includes("ps.res !== '1632x720'"));
  assert.ok(fs.readFileSync(path.join(wocAppDir, 'src', 'waze_cluster_control.js'), 'utf8').includes("ps.safe !== '560x500+536+110'"));
  const patchdOut = fs.readFileSync(path.join(wocDir, 'patch', 'patchd.js'), 'utf8');
  assert.ok(patchdOut.includes("560x500+536+110"));
  assert.ok(patchdOut.includes("'840x570+396+40'") && patchdOut.includes("'690x490+380+110'") && patchdOut.includes("'504x368+286+72'") && patchdOut.includes("'8x368+534+72'") && patchdOut.includes("'12x552+801+108'"));
  assert.ok(fs.readFileSync(path.join(crDir, 'kit', 'map_geometry.h'), 'utf8').includes('kMaxMapTexWidth = 1632'));
  assert.ok(fs.readFileSync(path.join(crDir, 'kit', 'map_geometry.cpp'), 'utf8').includes('tex_h > kMaxMapTexHeight'));
  assert.ok(/^turn_card = off$/m.test(fs.readFileSync(path.join(wocDir, 'waze-on-cluster.conf'), 'utf8')));
  assert.ok(/^\s*tex_size\s*=\s*1632x720\s*$/m.test(fs.readFileSync(path.join(wocDir, 'waze-on-cluster.conf'), 'utf8')));
  assert.ok(/^\s*idle_ms\s*=\s*120000\s*$/m.test(fs.readFileSync(path.join(wocDir, 'waze-on-cluster.conf'), 'utf8')));
  assert.ok(/^\s*stall_ms\s*=\s*60000\s*$/m.test(fs.readFileSync(path.join(wocDir, 'waze-on-cluster.conf'), 'utf8')));
  assert.ok(/^\s*hosted_vpp_scale\s*=\s*0\s*$/m.test(fs.readFileSync(path.join(wocDir, 'waze-on-cluster.conf'), 'utf8')));
  assert.ok(/^\s*always_packed\s*=\s*0\s*$/m.test(fs.readFileSync(path.join(wocDir, 'waze-on-cluster.conf'), 'utf8')));
  assert.ok(fs.readFileSync(path.join(wocDir, 'patch', 'patchd.js'), 'utf8').includes('cockpitFullviewResArgs'));
  assert.ok(fs.readFileSync(path.join(wocDir, 'patch', 'patchd.js'), 'utf8').includes('cockpitMigrateKeepArgs'));
  assert.ok(patchdOut.includes('COCKPIT_NO_DLT_FOLLOW'));
  assert.ok(patchdOut.includes('function dltWanted() { return !quitting && captureWindow; }'));
  assert.ok(!patchdOut.includes("cmd: 'follow'"));
  assert.ok(patchdOut.includes("captureCommand('unfollow'"));
  const dltTestOut = fs.readFileSync(path.join(wocDir, 'patch', 'test', 'patchd_dlt_test.js'), 'utf8');
  assert.ok(dltTestOut.includes('fake.follows === 0') && dltTestOut.includes("defaultCapture.state = 'open'") && dltTestOut.includes('cockpitWindowGates'));
  assert.ok(dltTestOut.includes('backoffDeadline') && !dltTestOut.includes('var until = Date.now() + 10000;'), 'patchd_dlt_test.js must rename shadowing var until');
  assert.ok(dltTestOut.includes("f2.follow === 'off' && f2.follows === 0"), 'late follow status check must verify follow returns off');

  // Verify loadExtraCatalogEntries merges upstream-built tool & app artifacts cleanly
  const upDir = path.join(tmp, 'upstream-out');
  const distTmp = path.join(tmp, 'dist-out');
  fs.mkdirSync(upDir, { recursive: true });
  fs.mkdirSync(distTmp, { recursive: true });
  fs.writeFileSync(path.join(upDir, 'cluster-render@2.9.0.tgz'), 'cr-tgz');
  fs.writeFileSync(path.join(upDir, 'extra.json'), JSON.stringify({
    components: [{
      id: 'cluster-render',
      kind: 'tool',
      title: 'Cluster renderer',
      description: 'FullView renderer',
      version: '2.9.0',
      artifact: { name: 'cluster-render@2.9.0.tgz' },
      mguHmi: ['ID7']
    }]
  }));
  const merged = loadExtraCatalogEntries([path.join(upDir, 'extra.json')], 'https://github.com/Hyperionism/idrive7-cockpit-plus/releases/download/v0.9.6', distTmp);
  assert.strictEqual(merged.entries.length, 1);
  assert.strictEqual(merged.entries[0].artifact.url, 'https://github.com/Hyperionism/idrive7-cockpit-plus/releases/download/v0.9.6/cluster-render@2.9.0.tgz');
  assert.strictEqual(fs.existsSync(path.join(distTmp, 'cluster-render@2.9.0.tgz')), true);

  fs.rmSync(tmp, { recursive: true, force: true });
}

function testOverlayRendererFullviewMapHost() {
  const builtJsDir = path.join(ROOT, 'dist', 'id7_cockpit_plus', 'source', 'javascript');
  assert.ok(fs.existsSync(path.join(builtJsDir, 'overlay_renderer.js')), 'run build.py --stub-sdk before fullview_companion_test.js');
  const { OverlayRenderer } = require(path.join(builtJsDir, 'overlay_renderer.js'));
  const { resolveUnits, decodeCarUnits } = require(path.join(builtJsDir, 'units.js'));

  const calls = { hosts: [], unhosts: [], effects: [], sets: [], uniforms: [] };
  class StubCR extends EventEmitter {
    constructor() { super(); this._next = 1; this.targets = 'map:1088x480,panel:1920x720,hud:800x480'; this.hostLayers = true; this.hostMask = true; this.renderState = true; }
    connect() { this.emit('ready'); }
    close() {}
    image() { return this._next++; }
    effect(opts) { const ref = this._next++; calls.effects.push(Object.assign({ ref }, opts)); return ref; }
    pixels() { return true; }
    set(ref, opts) { calls.sets.push({ ref, opts }); }
    uniform(ref, name, values) { calls.uniforms.push({ ref, name, values }); }
    host(into, opts) { calls.hosts.push({ into, opts }); }
    unhost(target) { calls.unhosts.push(target); }
  }

  const r = new OverlayRenderer({ ClusterRender: StubCR, allowPanel: true });
  r.connect();
  const units = resolveUnits({ unitSystem: 'metric' }, {});
  const profile = { kind: 'ice', isPhev: false, isCold: false };
  const model = { units, profile, telemetry: { speedKmh: 62, gear: 3 }, efficiency: {} };

  // 1a. Cold-boot guard: before hosting state reports 'live', auto redrawn speed stays hidden so OEM speed is not covered
  r.render(model, { enabled: true, clusterSlotMode: 'panel_only', mapHostMode: 'fullview_dials' }, 960);
  assert.strictEqual(r.lastSummary.showClusterSpeed, false, 'cold-boot guard must suppress auto speed before map hosting is live');

  // 1b. Once hosting reports live, default fullview_dials sends cropped 1632x540 (y=76..616) mask_mode: 1 and auto-enables speed overlay
  r.cr.emit('hosting', 'map', { state: 'live' });
  r.render(model, { enabled: true, clusterSlotMode: 'panel_only', mapHostMode: 'fullview_dials' }, 1000);
  assert.ok(calls.hosts.length >= 1);
  const lastHost = calls.hosts[calls.hosts.length - 1];
  assert.strictEqual(lastHost.into, 'panel');
  assert.deepStrictEqual(lastHost.opts, {
    target: 'map', x: 144, y: 76, w: 1632, h: 540, src_x: 0, src_y: 50, src_w: 1088, src_h: 360, shown: 1, mask_mode: 1, mask_feather: 52, mask_alpha: 50
  });
  assert.strictEqual(calls.effects.filter((e) => e && e.w >= 1000).length, 0, 'video-shader cutout must NOT create any separate effect mask layer');
  assert.strictEqual(r.lastSummary.bezelMaskMode, 'dials');
  assert.strictEqual(r.lastSummary.showClusterSpeed, true, 'speed overlay auto-enables in calibrated fullview_dials mode once map is live');

  // 2. Legacy fullview normalizes to fullview_dials (mask_mode: 1) and adjusts tight/wide feathering
  r.render(model, { enabled: true, clusterSlotMode: 'panel_only', mapHostMode: 'fullview', mapBezelFeather: 'tight' }, 1040);
  assert.strictEqual(calls.hosts[calls.hosts.length - 1].opts.mask_mode, 1);
  assert.strictEqual(calls.hosts[calls.hosts.length - 1].opts.mask_feather, 36);
  assert.strictEqual(r.lastSummary.hostModeActive, 'fullview_dials');
  assert.strictEqual(r.lastSummary.showClusterSpeed, true);

  r.render(model, { enabled: true, clusterSlotMode: 'panel_only', mapHostMode: 'fullview_dials', mapBezelFeather: 'wide' }, 1080);
  assert.strictEqual(calls.hosts[calls.hosts.length - 1].opts.mask_mode, 1);
  assert.strictEqual(calls.hosts[calls.hosts.length - 1].opts.mask_feather, 84);

  // 2b. Custom feather width ('custom' + mapBezelFeatherCustomPx = 44 -> sends mask_feather: 44)
  r.render(model, { enabled: true, clusterSlotMode: 'panel_only', mapHostMode: 'fullview_dials', mapBezelFeather: 'custom', mapBezelFeatherCustomPx: 44 }, 1090);
  assert.strictEqual(calls.hosts[calls.hosts.length - 1].opts.mask_mode, 1);
  assert.strictEqual(calls.hosts[calls.hosts.length - 1].opts.mask_feather, 44);

  // 3. Center Small Map ('center_panel' / legacy 'center') unhosts map to native 0x100 (authentic OEM trapezoid cutout)
  // while keeping panel 0x203 active (outer vitals + self-drawn BC right_widget) and NOT auto-enabling redrawn speed!
  const unhostsBeforeCenter = calls.unhosts.length;
  r.render(model, { enabled: true, mapHostMode: 'center_panel', mapBezelFeather: 'custom', mapBezelFeatherCustomPx: 72 }, 1100);
  assert.strictEqual(r.lastSummary.isCenterPanelMode, true);
  assert.strictEqual(r.lastSummary.panelAllowed, true);
  assert.strictEqual(r.lastSummary.hostModeActive, 'native');
  assert.strictEqual(r.lastSummary.bezelMaskMode, 'off');
  assert.ok(calls.unhosts.length > unhostsBeforeCenter && calls.unhosts[calls.unhosts.length - 1] === 'map', 'center_panel must unhost map to native 0x100');
  assert.strictEqual(r.lastSummary.showClusterSpeed, false, 'Center Small Map must use native OEM speed by default (auto)');
  assert.notStrictEqual(r.lastSummary.rightWidgetPage, 'off', 'center_panel keeps Cockpit+ BC right_widget active');

  // 3b. Engine-off in center_panel stays cleanly in native 0x100 + 0x203 right_widget (zero shader standby jump)
  const parkedCenterModel = { units, profile, telemetry: { speedKmh: 0, rpm: 0, stage: null, navRouteActive: true }, efficiency: {} };
  r.render(parkedCenterModel, { enabled: true, mapHostMode: 'center_panel' }, 1130);
  assert.strictEqual(r.lastSummary.panelAllowed, true);
  assert.strictEqual(r.lastSummary.hostModeActive, 'native');
  assert.strictEqual(r.lastSummary.bezelMaskMode, 'off');
  assert.strictEqual(r.lastSummary.showClusterSpeed, false);
  assert.notStrictEqual(r.lastSummary.rightWidgetPage, 'off');

  // 3c. Pure Stock Mode ('native' / legacy 'off') releases panel 0x203 and unhosts to 0x100 in BOTH driving & engine-off
  // so BMW KOMBI4 restores genuine stock 0x100 map + 0x200 right BC card!
  for (const mTest of [model, parkedCenterModel]) {
    r.render(mTest, { enabled: true, clusterSlotMode: 'panel_only', mapHostMode: 'native', clusterSpeedOverlay: 'on' }, 1160);
    assert.strictEqual(r.lastSummary.isPureNativeMode, true);
    assert.strictEqual(r.lastSummary.nativePanelReleased, true);
    assert.strictEqual(r.lastSummary.panelAllowed, false);
    assert.strictEqual(r.lastSummary.hostModeActive, 'native');
    assert.strictEqual(r.lastSummary.bezelMaskMode, 'off');
    assert.strictEqual(r.lastSummary.rightWidgetPage, 'off');
    assert.strictEqual(r.lastSummary.showClusterSpeed, false);
    assert.ok(calls.unhosts.includes('map'), 'Pure Stock Mode must unhost back to 0x100');
    for (const lname of ['corner_left', 'corner_right', 'below_speed', 'right_widget', 'speed']) {
      if (r.layers[lname]) assert.strictEqual(r.layers[lname].visible, false, `${lname} must be hidden in Pure Stock Mode`);
    }
  }

  // 4. Disabled unhost check
  r.render(model, { enabled: false, clusterSlotMode: 'panel_only', mapHostMode: 'native' }, 1200);
  assert.ok(calls.unhosts.length >= 1 && calls.unhosts.every((t) => t === 'map'), 'unhost must follow real ClusterRender.unhost(target) 1-arg signature');
  assert.strictEqual(r.lastSummary.hostModeActive, 'native');
  assert.strictEqual(calls.effects.filter((e) => e && e.w >= 1000).length, 0);

  // 4. Metric unit inference when car reports Celsius temperature without explicit distance enum
  const partialMetric = decodeCarUnits({ unitOfMeasurementTemperature: 1 });
  assert.strictEqual(partialMetric.tempUnit, 'C');
  assert.strictEqual(partialMetric.distUnit, 'km', 'Celsius-only car signal must infer km distance unit');
  assert.strictEqual(partialMetric.speedUnit, 'kmh', 'Celsius-only car signal must infer km/h speed unit');
  const resolvedPartial = resolveUnits({ unitSystem: 'auto' }, partialMetric);
  assert.strictEqual(resolvedPartial.speedUnit, 'kmh');
  assert.strictEqual(resolvedPartial.distUnit, 'km');
  r.close();
}

function testClusterWidgetPlateToggles() {
  const builtJsDir = path.join(ROOT, 'dist', 'id7_cockpit_plus', 'source', 'javascript');
  const { OverlayRenderer } = require(path.join(builtJsDir, 'overlay_renderer.js'));
  const { resolveUnits } = require(path.join(builtJsDir, 'units.js'));

  const r = new OverlayRenderer({ allowPanel: true });
  const units = resolveUnits({ unitSystem: 'metric' }, {});
  const profile = { kind: 'ice', isPhev: false, isCold: false };
  // Use real NavTracker.snapshot() shape: `guide` is the provider string ('CAR_PLAY'), `show` is the maneuver object!
  const routeHudNav = {
    routeActive: true,
    turnDistMeters: 180,
    guide: 'CAR_PLAY',
    lanes: { lanes: [{ follow: 'RIGHT', others: [], hi: true, info: 'NONE' }], markers: ['DASHED', 'DASHED'], rec: 0 },
    eta: { text: '14:20', remainSec: 600, remainMeters: 5400 },
    show: { kind: 'turn', dir: 'RIGHT', dist: '180', unit: 'm', road: 'Test Road', src: 'events' }
  };
  const model = {
    units,
    profile,
    telemetry: { speedKmh: 62, gear: 3, stage: 'D', navRouteActive: true, hudNav: routeHudNav },
    efficiency: {}
  };

  function pxAt(cv, x, y) {
    const o = (y * cv.w + x) * 4;
    return [cv.d[o], cv.d[o + 1], cv.d[o + 2], cv.d[o + 3]];
  }
  function countNonZero(cv) {
    let n = 0;
    for (let i = 3; i < cv.d.length; i += 4) if (cv.d[i] > 40) n++;
    return n;
  }

  // 1. Default plate configuration: speed frameless, nav widgets light translucent glass ('glass_light', neutral RGB)
  r.render(model, { enabled: true, mapHostMode: 'fullview_dials', clusterSpeedOverlay: 'on' }, 2000);
  assert.strictEqual(r.layers.guidance_turn_card.visible, true, 'turn card must read maneuver from hn.show when hn.guide is provider string');
  assert.strictEqual(r.layers.guidance_turn_card.rect.y, 12, 'turn card relocated into 5AU top-center pocket');
  assert.strictEqual(r.layers.lane_guidance, undefined, 'cluster lane_guidance layer must be removed (stock OEM cluster lanes used)');
  assert.strictEqual(pxAt(r.layers.speed.cv, 24, 10)[3], 0, 'speed default frameless body sample must be transparent');
  assert.strictEqual(pxAt(r.layers.guidance_turn_card.cv, 6, 10)[3], 0, 'auto_fit turn card outer left margin must stay transparent');
  for (const name of ['guidance_turn_card', 'eta_pill']) {
    const cv = r.layers[name].cv;
    const p = pxAt(cv, Math.round(cv.w / 2), 10);
    assert.ok(p[3] >= 80 && p[3] <= 130, `${name} glass_light plate must be lighter translucent (got alpha=${p[3]})`);
    assert.ok(Math.abs(p[2] - p[0]) <= 14, `${name} glass plate must be neutral charcoal without blue tint (rgb=${p.slice(0, 3).join(',')})`);
  }

  // 2. Test deep 'glass', frosted 'glass_frost', 'outline_only', and frameless 'none' plate styles
  r.render(model, {
    enabled: true,
    mapHostMode: 'fullview_dials',
    clusterSpeedOverlay: 'on',
    speedPlate: 'glass',
    turnCardPlate: 'glass_frost',
    etaPillPlate: 'outline_only'
  }, 2100);
  const spGlass = pxAt(r.layers.speed.cv, 24, 10);
  assert.ok(spGlass[3] >= 160 && Math.abs(spGlass[2] - spGlass[0]) <= 14, 'speed glass plate must render cleanly with neutral deep fill');
  const tcFrost = pxAt(r.layers.guidance_turn_card.cv, Math.round(r.layers.guidance_turn_card.cv.w / 2), 10);
  assert.ok(tcFrost[3] >= 105 && tcFrost[3] <= 165 && tcFrost[0] >= 20, `turnCardPlate=glass_frost must render smoky lighter plate (got rgba=${tcFrost.join(',')})`);
  const epOutline = pxAt(r.layers.eta_pill.cv, 40, 10);
  assert.ok(epOutline[3] <= 28, `etaPillPlate=outline_only interior must stay nearly transparent (got alpha=${epOutline[3]})`);
  assert.ok(countNonZero(r.layers.eta_pill.cv) > 200, 'etaPillPlate=outline_only must still render outline/glyphs');

  r.render(model, {
    enabled: true,
    mapHostMode: 'fullview_dials',
    clusterSpeedOverlay: 'on',
    speedPlate: 'none',
    turnCardPlate: 'none',
    etaPillPlate: 'none'
  }, 2200);
  for (const name of ['guidance_turn_card', 'eta_pill']) {
    const cv = r.layers[name].cv;
    assert.strictEqual(pxAt(cv, Math.round(cv.w / 2), 10)[3], 0, `${name} frameless background sample must be transparent`);
    assert.ok(countNonZero(cv) > 200, `${name} frameless mode must still render foreground glyphs`);
  }

  // 3. When hn.show is null (even though hn.guide === 'CAR_PLAY'), turn card MUST stay hidden instead of drawing placeholder '-- / Ahead'
  const noManeuverModel = Object.assign({}, model, {
    telemetry: Object.assign({}, model.telemetry, {
      hudNav: Object.assign({}, routeHudNav, { show: null })
    })
  });
  r.render(noManeuverModel, { enabled: true, clusterSlotMode: 'panel_only', turnCardTriggerM: 'always' }, 6000);
  assert.strictEqual(r.layers.guidance_turn_card.visible, false, 'turn card must hide cleanly when hn.show is null');
  r.close();
}

function testSimplifiedChineseLocaleAndPackage() {
  // After testAppRequiresAndSchema2Catalog ran build_catalog.js (default --language en with full multi-lang RHMI),
  // inspect the built package tarball & staged files for genuine en / zh-CN / zh-TW multi-language support.
  const appSpec = JSON.parse(fs.readFileSync(path.join(ROOT, 'apps', 'id7_cockpit_plus', 'app.json'), 'utf8'));
  const builtLocalePath = path.join(ROOT, 'dist', 'id7_cockpit_plus', 'source', 'javascript', 'kit', 'locale.json');
  assert.ok(fs.existsSync(builtLocalePath), 'release build must emit kit/locale.json');
  const builtLocale = JSON.parse(fs.readFileSync(builtLocalePath, 'utf8'));
  assert.strictEqual(builtLocale.language, 'en');

  const appTgz = path.join(ROOT, 'dist', `id7_cockpit_plus@${appSpec.version}.tgz`);
  const entries = readTarEntries(appTgz);
  const pkgJson = JSON.parse(entries.get('package/package.json').toString('utf8'));
  assert.strictEqual(pkgJson.version, appSpec.version, 'release package must preserve clean SemVer');
  assert.ok(entries.has('package/javascript/kit/locales/zh-CN.json'), 'package must bundle runtime zh-CN locale');
  assert.ok(entries.has('package/javascript/kit/locales/zh-TW.json'), 'package must bundle runtime zh-TW locale');
  assert.ok(entries.has('package/javascript/kit/rhmi-strings.json'), 'package must bundle rhmi-strings.json for submenu switching');

  const enBundleEntry = entries.get('package/rhmiData/variantGroups/Common/texts/en_US.json');
  const deBundleEntry = entries.get('package/rhmiData/variantGroups/Common/texts/de_DE.json');
  assert.ok(enBundleEntry && deBundleEntry, 'package must include en_US.json and de_DE.json');
  const enVals = Object.values(JSON.parse(enBundleEntry.toString('utf8')));
  const deVals = Object.values(JSON.parse(deBundleEntry.toString('utf8')));
  assert.ok(enVals.includes('General') && enVals.includes('Map & Navigation Layout'), 'en_US RHMI StringBundle must contain English titles');
  assert.ok(deVals.includes('General') && !deVals.includes('通用设置'), 'non-Chinese RHMI StringBundles must default to English, not Chinese');

  const zhBundleEntry = entries.get('package/rhmiData/variantGroups/Common/texts/zh_CN.json');
  assert.ok(zhBundleEntry, 'release package must include rhmiData/variantGroups/Common/texts/zh_CN.json');
  const bundleStrings = JSON.parse(zhBundleEntry.toString('utf8'));
  const vals = Object.values(bundleStrings);
  assert.ok(vals.includes('通用设置') && vals.includes('全屏地图与导航布局'), 'RHMI StringBundle must contain Simplified Chinese titles');
  assert.ok(Object.prototype.hasOwnProperty.call(bundleStrings, 'SID_CN_DYNAMIC_0000'), 'SID_CN_DYNAMIC pool must be pre-allocated');

  const twBundleEntry = entries.get('package/rhmiData/variantGroups/Common/texts/zh_TW.json');
  assert.ok(twBundleEntry, 'release package must also include rhmiData/variantGroups/Common/texts/zh_TW.json');
  const twBundleStrings = JSON.parse(twBundleEntry.toString('utf8'));
  const twVals = Object.values(twBundleStrings);
  assert.ok(twVals.includes('通用設定') && twVals.includes('全螢幕地圖與導航佈局'), 'zh_TW RHMI StringBundle must contain Traditional Chinese titles');

  // Verify 100% of app.json UI strings have zh-CN AND zh-TW translations
  const zhDict = JSON.parse(fs.readFileSync(path.join(ROOT, 'vendor', 'cauliflowermossgrape-idrive7-apps', 'kit', 'runtime', 'locales', 'zh-CN.json'), 'utf8'));
  const twDict = JSON.parse(fs.readFileSync(path.join(ROOT, 'vendor', 'cauliflowermossgrape-idrive7-apps', 'kit', 'runtime', 'locales', 'zh-TW.json'), 'utf8'));
  const missingAppKeys = [];
  const checkKey = (s) => { if (s && /[A-Za-z]/.test(s) && (!zhDict[s] || !twDict[s])) missingAppKeys.push(s); };
  checkKey(appSpec.title);
  for (const sc of appSpec.screens || []) {
    checkKey(sc.title);
    for (const it of sc.items || []) if (it[2]) checkKey(it[2]);
    for (const it of sc.settings || []) if (Array.isArray(it) && it[2]) checkKey(it[2]);
  }
  for (const st of appSpec.settings || []) {
    checkKey(st.label);
    for (const opt of st.options || []) checkKey(opt[1]);
  }
  assert.strictEqual(missingAppKeys.length, 0, 'Missing zh-CN/zh-TW translations for app.json keys: ' + missingAppKeys.join(', '));

  // Verify every Chinese translation character in zh-CN.json and zh-TW.json is covered by baked cjk_gothic.pack
  const { Canvas } = require(path.join(ROOT, 'vendor', 'cauliflowermossgrape-idrive7-apps', 'kit', 'runtime', 'canvas'));
  const fontsMod = require(path.join(ROOT, 'vendor', 'cauliflowermossgrape-idrive7-apps', 'kit', 'runtime', 'fonts'));
  const { installStockBmwFonts } = require(path.join(ROOT, 'apps', 'id7_cockpit_plus', 'bmw_font'));
  installStockBmwFonts(fontsMod, { cacheDir: os.tmpdir(), fontDir: path.join(ROOT, 'apps', 'id7_cockpit_plus') });
  const cv = new Canvas(400, 100);
  const missing = [];
  for (const dictObj of [zhDict, twDict]) {
    for (const val of Object.values(dictObj)) {
      for (const ch of val) {
        if (ch.charCodeAt(0) > 0x7f && cv.textWidth(ch, 22, { font: 'bold' }) <= 0) {
          missing.push(ch);
        }
      }
    }
  }
  assert.strictEqual(missing.length, 0, 'Missing CJK glyphs in cjk_gothic.pack: ' + missing.join(','));

  // Verify runtime setLanguage('zh-TW') switches translated terms dynamically
  const builtI18nPath = path.join(ROOT, 'dist', 'id7_cockpit_plus', 'source', 'javascript', 'kit', 'i18n.js');
  delete require.cache[require.resolve(builtLocalePath)];
  delete require.cache[require.resolve(builtI18nPath)];
  const builtI18n = require(builtI18nPath);
  builtI18n.setLanguage('zh-TW');
  assert.strictEqual(builtI18n.getLanguage(), 'zh-TW');
  assert.strictEqual(builtI18n.t('TIRE PRESSURE & TEMP'), '胎壓與胎溫');
  assert.strictEqual(builtI18n.t('Cluster'), '儀表板');
  builtI18n.setLanguage('zh-CN');
  assert.strictEqual(builtI18n.getLanguage(), 'zh-CN');
  assert.strictEqual(builtI18n.t('TIRE PRESSURE & TEMP'), '胎压与胎温');
  builtI18n.setSystemLanguage('zh_CN');
  builtI18n.setLanguage('auto');
  assert.strictEqual(builtI18n.getLanguage(), 'zh-CN');
  builtI18n.setSystemLanguage(null);
  builtI18n.setLanguage('auto');
  assert.strictEqual(builtI18n.getLanguage(), 'en');

  // Verify HUD road banner preserves Chinese road names instead of stripping via foldAscii
  const builtJsDir = path.join(ROOT, 'dist', 'id7_cockpit_plus', 'source', 'javascript');
  const { drawHudRoadBanner, cleanDisplayText, ROAD_W, ROAD_H } = require(path.join(builtJsDir, 'hud_nav_renderer.js'));
  assert.strictEqual(cleanDisplayText('进入 非机动车道'), '进入 非机动车道');
  const roadCv = new Canvas(ROAD_W, ROAD_H);
  assert.strictEqual(drawHudRoadBanner(roadCv, { road: '中环高架路' }), true, 'HUD road banner must render Chinese road names');
  let litPx = 0;
  for (let i = 3; i < roadCv.d.length; i += 4) if (roadCv.d[i] > 100) litPx++;
  assert.ok(litPx > 200, 'HUD Chinese road name must produce visible glyphs (got ' + litPx + ' px)');
}

async function testVisionCalibrationWebServer() {
  const http = require('http');
  const { createCalibrationServer, buildNftInsertArgs, sanitizeConfig } = require(path.join(ROOT, 'tools', 'cockpit-fullview', 'files', 'cockpit_vision_web.js'));
  const nftArgs = buildNftInsertArgs(18777, 'wlan_bridge');
  assert.ok(nftArgs.includes('"wlan_bridge"') && nftArgs.includes('18777') && nftArgs.includes('ip') && nftArgs.includes('filter'));
  const sc = sanitizeConfig({ junction3dDashboard: { x: 68.5, y: 11.5, w: 30.5, h: 48.0 } });
  assert.strictEqual(sc.junction3dDashboard.x, 68.5);
  const legacy = sanitizeConfig({ laneDashboard: { x: 71, y: 26, w: 22, h: 11 } });
  assert.deepStrictEqual(legacy.laneDashboard, { x: 65, y: 37.5, w: 32, h: 11 });
  assert.strictEqual(sanitizeConfig({ laneDashboard: { x: 66 } }).laneDashboard.x, 66);
  assert.strictEqual(sc.laneUpperShifted.y, 45);
  const tmp = mkTempDir();
  const cfgPath = path.join(tmp, 'vision_config.json');
  const shmDir = path.join(tmp, 'shm');
  fs.mkdirSync(shmDir, { recursive: true });
  const srv = createCalibrationServer({
    host: '127.0.0.1',
    port: 0,
    token: 'testtok1234',
    ttlSec: 30,
    configPath: cfgPath,
    shmDir,
    manageFirewall: false,
  });
  const info = await new Promise((resolve, reject) => srv.start((err, i) => (err ? reject(err) : resolve(i))));
  const req = (method, p, hdrs, body) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: info.port, path: p, method, headers: hdrs || {} }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, buf: Buffer.concat(chunks) }));
    });
    r.on('error', reject);
    if (body) r.write(body);
    r.end();
  });
  try {
    // 1. Unauthorized without token
    const r401 = await req('GET', '/api/config');
    assert.strictEqual(r401.status, 401);
    // 2. Authorized GET /api/config
    const rGet = await req('GET', '/api/config', { 'X-Cockpit-Token': 'testtok1234' });
    assert.strictEqual(rGet.status, 200);
    const cfg0 = JSON.parse(rGet.buf.toString('utf8'));
    assert.strictEqual(cfg0.laneUpper.x, 9.5);
    // 3. POST /api/config saves atomically
    cfg0.laneUpper.x = 12.5;
    const rPost = await req('POST', '/api/config', { 'X-Cockpit-Token': 'testtok1234', 'Content-Type': 'application/json' }, JSON.stringify(cfg0));
    assert.strictEqual(rPost.status, 200);
    assert.strictEqual(JSON.parse(fs.readFileSync(cfgPath, 'utf8')).laneUpper.x, 12.5);
    // 4. GET /api/preview/cid.png returns valid PNG
    const rPng = await req('GET', '/api/preview/cid.png?t=testtok1234');
    assert.strictEqual(rPng.status, 200);
    assert.strictEqual(rPng.buf.slice(0, 8).toString('hex'), '89504e470d0a1a0a');
    // 5. POST /api/reset restores default
    const rRes = await req('POST', '/api/reset', { 'X-Cockpit-Token': 'testtok1234' });
    assert.strictEqual(rRes.status, 200);
    assert.strictEqual(JSON.parse(rRes.buf.toString('utf8')).laneUpper.x, 9.5);
  } finally {
    await new Promise((resolve) => srv.stop(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function testAmapOemLaneInjectorLogic() {
  const {
    buildInterfaceSchema, findLaneEndpoint, summarizeLaneSchema,
    buildLanePayload, decideLaneAction, laneRecovery, connectSomeipProxy, sendLanesToProxy, laneJournal,
  } = require(path.join(ROOT, 'tools', 'cockpit-fullview', 'files', 'cockpit_lane_inject.js'));
  const mockIfaces = {
    datatypes: {
      TurnDirection: { type: 'enum', items: { NONE: 0, STRAIGHT_ON: 1, LEFT: 2, RIGHT: 3 } },
      LaneMarker: { type: 'enum', items: { NONE: 0, SOLID: 1, DASHED: 2 } },
      LaneItem: {
        type: 'struct',
        members: [
          { name: 'directionToFollow', dataRef: 'TurnDirection' },
          { name: 'directionsToFollow', dataRef: 'TurnDirection', dimension: 1 },
          { name: 'otherDirections', dataRef: 'TurnDirection', dimension: 1 },
          { name: 'isHighlighted', dataRef: 'Bool' },
        ],
      },
      LaneRow: {
        type: 'struct',
        members: [
          { name: 'uid', dataRef: 'UInt64' },
          { name: 'lanes', dataRef: 'LaneItem', dimension: 1 },
          { name: 'recommendedCarPositionLaneIndex', dataRef: 'UInt8' },
          { name: 'laneMarkers', dataRef: 'LaneMarker', dimension: 1 },
        ],
      },
      LaneGuiding: {
        type: 'struct',
        members: [{ name: 'rows', dataRef: 'LaneRow', dimension: 1 }, { name: 'carPositionLaneIndex', dataRef: 'UInt8' }],
      },
    },
    instanceIDs: { 'de.bmw.ProjectedModeGuiding': { Main_Instance: 1 } },
    interfaces: {
      'de.bmw.ProjectedModeGuiding': {
        name: 'ProjectedModeGuiding',
        serviceId: 0xfb35,
        version: { major: 1, minor: 0 },
        fields: {
          currentLaneGuiding: { dataRef: 'LaneGuiding', setter: { id: 0x1234 }, getter: { id: 0x1235 } },
        },
        methods: {},
        events: {},
      },
    },
  };
  const schema = buildInterfaceSchema(mockIfaces, 'de.bmw.ProjectedModeGuiding');
  const ep = findLaneEndpoint(schema);
  assert.ok(ep && ep.kind === 'setter' && ep.name === 'currentLaneGuiding');
  assert.ok(summarizeLaneSchema(schema).includes('f:currentLaneGuiding[GS]'), 'summarizeLaneSchema must list currentLaneGuiding flags');

  const lanes = [
    { hi: false, follows: [], others: ['STRAIGHT_ON'] },
    { hi: true, follows: ['RIGHT'], others: [] },
  ];
  const payload = buildLanePayload(ep, lanes, 7);
  assert.strictEqual(payload.rows.length, 1);
  assert.strictEqual(payload.rows[0].uid, '7');
  assert.strictEqual(payload.rows[0].recommendedCarPositionLaneIndex, 255);
  assert.strictEqual(payload.carPositionLaneIndex, 255);
  assert.deepStrictEqual(payload.rows[0].lanes.map(l => l.isHighlighted), [false, true]);
  const four = buildLanePayload(ep, [lanes[0], lanes[1], lanes[1], lanes[1]], 7);
  assert.deepStrictEqual(four.rows[0].lanes.map(l => l.isHighlighted), [false, true, true, true]);
  assert.strictEqual(four.rows[0].recommendedCarPositionLaneIndex, 255);
  assert.strictEqual(buildLanePayload(ep, [], 8).carPositionLaneIndex, 255);
  assert.strictEqual(payload.rows[0].lanes[1].directionToFollow, 'RIGHT');
  assert.strictEqual(payload.rows[0].lanes[1].isHighlighted, true);

  const blank = { hi: false, follows: [], others: [] };
  const mixed = [blank, lanes[0], blank, lanes[1], blank];
  const vehicle = JSON.parse(JSON.stringify(mockIfaces));
  vehicle.datatypes.AdditionalLaneInfo = { type: 'enum', items: { BLOCKED: 0, NONE: 1, ELLIPSIS: 2 } };
  vehicle.datatypes.LaneItem.members.push({ name: 'additionalLaneInfo', dataRef: 'AdditionalLaneInfo' });
  const vehicleEndpoint = () => findLaneEndpoint(buildInterfaceSchema(vehicle, 'de.bmw.ProjectedModeGuiding'));
  const arrows = JSON.parse(JSON.stringify(vehicle));
  Object.assign(arrows.datatypes.TurnDirection.items, { SLIGHT_LEFT: 4, SLIGHT_RIGHT: 5, UTURN_LEFT: 6, UTURN_RIGHT: 7 });
  arrows.datatypes.LaneItem.members = arrows.datatypes.LaneItem.members.filter(m => m.name !== 'directionsToFollow');
  const singleDir = findLaneEndpoint(buildInterfaceSchema(arrows, 'de.bmw.ProjectedModeGuiding'));
  for (const dir of ['SLIGHT_LEFT','SLIGHT_RIGHT','UTURN_LEFT','UTURN_RIGHT']) {
    const testLane = { hi: true, follows: [dir], others: ['STRAIGHT_ON'] };
    const item = buildLanePayload(singleDir, [testLane], 3).rows[0].lanes[0];
    assert.strictEqual(item.directionToFollow, dir);
    assert.deepStrictEqual(item.otherDirections, ['STRAIGHT_ON']);
    assert.strictEqual(buildLanePayload(singleDir, [{hi:true,follows:['STRAIGHT_ON',dir],others:[]}], 3), null);
  }
  const row = buildLanePayload(vehicleEndpoint(), mixed, 8).rows[0];
  const withLabel = mixed.map(l => l === blank ? Object.assign({glyphX:3, glyphW:12}, l) : l);
  assert.deepStrictEqual(buildLanePayload(vehicleEndpoint(), withLabel, 8).rows[0], row);
  // Log 1: a second empty notification 30 ms after an echoed restore.
  const paired = laneRecovery();
  paired.sent(0, false); paired.echo(5); paired.empty(1000);
  assert.strictEqual(paired.delay(1000), 0);
  paired.sent(1000, true); paired.echo(1006); paired.empty(1030);
  assert.strictEqual(paired.delay(1030), 2);
  assert.strictEqual(paired.empty(1031), false);
  paired.sent(1032, true); paired.echo(1035); paired.empty(1048);
  assert.strictEqual(paired.stats.fastRepairs, 1);
  assert.strictEqual(paired.delay(1048), 48, 'third echoed clear has bounded delay');
  const inject = require('../tools/cockpit-fullview/files/cockpit_lane_inject');
  const testRow = {rows:[{distanceToDestination:0,length:0}]};
  const ctl = {ts:1000,laneEpoch:3,laneRange:{epoch:3,total:6324,span:729}};
  inject.applyLaneRange(testRow,ctl,3000);
  assert.strictEqual(testRow.rows[0].length,0);
  inject.applyLaneRange(testRow,ctl,1100);
  assert.deepStrictEqual(testRow.rows[0],{distanceToDestination:6324,length:729});
  paired.echo(1050);
  assert.strictEqual(paired.delay(1051), null);
  paired.empty(2010); paired.sent(2010, true); paired.empty(2040);
  assert.strictEqual(paired.delay(2040), 210, 'silent writes do not get fast retries');
  paired.forget();
  assert.strictEqual(paired.delay(2041), null);
  assert.strictEqual(row.recommendedCarPositionLaneIndex, 255);
  assert.strictEqual(row.lanes[3].directionToFollow, 'RIGHT');
  assert.deepStrictEqual(row.lanes[1].otherDirections, ['STRAIGHT_ON']);
  assert.strictEqual(row.laneMarkers.length, mixed.length + 1);
  for (const i of [0, 2, 4]) {
    assert.deepStrictEqual(row.lanes[i], { directionToFollow: 'NONE', directionsToFollow: [],
      otherDirections: [], isHighlighted: false, additionalLaneInfo: 'NONE' });
  }
  assert.strictEqual(buildLanePayload(ep, [blank, lanes[0]], 8), null);
  assert.strictEqual(buildLanePayload(ep, mixed.concat(mixed), 8), null);
  assert.strictEqual(buildLanePayload(ep, [null], 8), null);
  delete vehicle.datatypes.AdditionalLaneInfo.items.NONE;
  assert.strictEqual(buildLanePayload(vehicleEndpoint(), mixed, 8), null);
  vehicle.datatypes.AdditionalLaneInfo.items.NONE = 1;
  delete vehicle.datatypes.TurnDirection.items.NONE;
  assert.strictEqual(buildLanePayload(vehicleEndpoint(), mixed, 8), null);
  assert.deepStrictEqual(buildLanePayload(vehicleEndpoint(), [], 8).rows, []);

  // Verify real MGU someip.node async buildProxy().then(p => p.init()) + setValue() transport
  let initCalled = false;
  let setValueArgs = null;
  const mockSomeip = {
    buildProxy(sc, inst) {
      return Promise.resolve({
        inst,
        init() { initCalled = true; return Promise.resolve(); },
        setValue(name, val, timeout) { setValueArgs = { name, val, timeout }; return Promise.resolve(); },
      });
    },
  };
  const px = await connectSomeipProxy(mockSomeip, schema, 'Main_Instance');
  assert.strictEqual(initCalled, true, 'connectSomeipProxy must await proxy.init()');
  const sendRes = await sendLanesToProxy(px, ep, lanes, 9);
  assert.strictEqual(sendRes.ok, true, 'sendLanesToProxy must use real someip.node setValue()');
  assert.strictEqual(setValueArgs.name, 'currentLaneGuiding');
  assert.strictEqual(setValueArgs.val.rows[0].uid, '9');

  // State machine: Amap-only + 2-frame stability guard + foreign yield + clean clear when switching to cutout
  const st = { injected: false, lastKey: '', pendingKey: '', pendingCount: 0, uid: 0 };
  const ctrlOem = { active: true, laneOutputMode: 'oem' };
  const ctrlCutout = { active: true, laneOutputMode: 'cutout' };
  assert.strictEqual(decideLaneAction(st, ctrlOem, { app: 'baidu', lane: { active: true, lanes } }, false).action, 'noop', 'Baidu must never trigger OEM lane injection');
  assert.strictEqual(decideLaneAction(st, ctrlOem, { app: 'amap', lane: { active: true, lanes } }, false).action, 'noop', 'First Amap lane frame must wait for 2-frame confirmation');
  const sample = { app: 'amap', frames: 11, rev: 4, lane: { active: true, lanes } };
  assert.strictEqual(decideLaneAction(st, ctrlOem, sample, false).action, 'noop');
  assert.strictEqual(decideLaneAction(st, ctrlOem, sample, false).action, 'noop');
  sample.rev++;
  assert.strictEqual(decideLaneAction(st, ctrlOem, sample, false).action, 'noop');
  sample.frames++;
  const handoff = {};
  const onPage = (screenSeq, frames, framePage) => decideLaneAction(handoff,
    Object.assign({}, ctrlOem, { screenSeq }),
    Object.assign({}, sample, { frames, screenSeq: framePage }), false).action;
  assert.strictEqual(onPage(1, 12, 1), 'noop');
  assert.strictEqual(onPage(3, 13, 3), 'noop', 'A new page cannot confirm an old pending row');
  assert.strictEqual(onPage(3, 14, 3), 'send');
  assert.strictEqual(onPage(4, 15, 3), 'clear', 'Discard the previous screen even in the same maneuver');
  assert.strictEqual(onPage(4, 16, 3), 'noop');
  assert.strictEqual(onPage(4, 17, 3), 'noop');
  const d1 = decideLaneAction(st, ctrlOem, sample, false);
  assert.strictEqual(d1.action, 'send', 'Second consecutive identical Amap lane frame must send');
  assert.strictEqual(decideLaneAction(st, ctrlOem, { app: 'amap', lane: { active: true, lanes } }, false).action, 'noop', 'Identical lanes must not re-send without forceReassert');
  const dRe = decideLaneAction(st, ctrlOem, { app: 'amap', lane: { active: true, lanes } }, false, { forceReassert: true });
  assert.strictEqual(dRe.action, 'send', 'Event-triggered forceReassert must re-send identical Amap lanes');
  assert.strictEqual(dRe.reassert, true);
  assert.strictEqual(dRe.uid, d1.uid);
  const fighting = Object.assign({}, st);
  const tFight = Date.now();
  assert.strictEqual(decideLaneAction(fighting, ctrlOem, sample, false, { now: tFight, exhausted: true }).action, 'clear');
  assert(fighting.cutoutOnly);
  decideLaneAction(fighting, Object.assign({}, ctrlOem, { laneEpoch: 1 }), sample, false, { now: tFight + 3000 });
  assert(fighting.cutoutOnly, 'cutoutOnly must hold during 15s anti-flap cooldown');
  decideLaneAction(fighting, Object.assign({}, ctrlOem, { laneEpoch: 1 }), sample, false, { now: tFight + 16000 });
  assert(!fighting.cutoutOnly);

  // Exercise the worker itself with independent field callbacks, setter ACKs and timers.
  const file = path.join(ROOT, 'tools/cockpit-fullview/files/cockpit_lane_inject.js');
  const fakeModule = {};
  const writes = [], statuses = [], reads = [];
  const session = '1234567890abcdef';
  const journalDir = mkTempDir();
  const journalFile = path.join(journalDir, 'lane_protocol.jsonl');
  const journal = laneJournal(journalDir);
  journal.event('disabled', {});
  journal.flush();
  assert(!fs.existsSync(journalFile));
  fs.writeFileSync(journalFile, Buffer.alloc(1024 * 1024));
  journal.sync({ laneTrace: session });
  journal.event('pmg.notify', payload);
  journal.sync(null);
  assert(fs.existsSync(journalFile + '.1'));
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(journalFile, 'utf8').trim().split('\n')[1]).data, payload);
  fs.rmSync(journalDir, {recursive:true,force:true});
  const recorded = [];
  const workerCtrl = Object.assign({}, ctrlOem, {laneTrace:session,laneOutputMode:'cutout'});
  const signals = {};
  let exited = false;
  let now = 10000, timer, receive, ack, frame = 1;
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const proxy = {
    subscribe(opts) { receive = opts.onReceive; },
    getValue() { return new Promise(resolve => reads.push(resolve)); },
    setValue(name, value) {
      assert.strictEqual(name, 'currentLaneGuiding');
      assert(!ack, 'never overlap setters');
      writes.push(value);
      return new Promise(resolve => { ack = () => { ack = null; resolve(); }; });
    }
  };
  const fakeFs = {
    constants: fs.constants, lstatSync: () => ({size:0}),
    appendFileSync(name, value) { recorded.push(...value.trim().split('\n').map(line => JSON.parse(line))); },
    existsSync: () => true, statSync: () => ({ mtimeMs: now }),
    readFileSync(name) {
      if (name.endsWith('interfaces.json')) return JSON.stringify(mockIfaces).split('de.bmw.ProjectedModeGuiding')
        .join('de.bmw.infotainment.navigation.projectedmodeguiding.ProjectedModeGuiding');
      if (name.endsWith('control.json')) return JSON.stringify(workerCtrl);
      return JSON.stringify({ app: 'amap', laneEpoch: workerCtrl.laneEpoch, frames: frame++, lane: { active: true,
        lanes: lanes.map(l => Object.assign({ confidence: frame }, l)) } });
    },
    writeFileSync(name, value) { statuses.push(JSON.parse(value)); },
    chmodSync() {}, renameSync() {}
  };
  const fakeRequire = name => name === 'fs' ? fakeFs :
    name.endsWith('someip.node') ? { buildProxy: () => proxy } : require(name);
  fakeRequire.main = fakeModule;
  require('vm').runInNewContext(fs.readFileSync(file, 'utf8'), {
    module: fakeModule, require: fakeRequire, Date: { now: () => now },
    Buffer, process: { hrtime: process.hrtime, argv: ['', '', '--worker', '/tmp'], on(k, fn) { signals[k] = fn; }, exit() { exited = true; } },
    setTimeout(fn, ms) { timer = { fn, due: now + ms }; return timer; },
    clearTimeout(t) { if (timer === t) timer = null; }
  });
  async function tick() {
    const t = timer;
    timer = null;
    now = Math.max(now, t.due);
    t.fn();
    await flush();
  }
  await tick(); await tick();
  assert.strictEqual(reads.length, 1);
  reads.shift()(payload);
  await flush();
  receive(payload);
  receive({rows:[]});
  await tick(); await tick();
  assert.strictEqual(writes.length, 0, 'observation must never write');
  assert(recorded.some(e => e.kind === 'pmg.snapshot' && e.mode === 'observe'));
  assert(recorded.some(e => e.kind === 'pmg.notify' && e.data.rows.length === 0));
  workerCtrl.laneOutputMode = 'oem';
  await tick(); await tick();
  reads.shift()(payload);
  await flush();
  assert.strictEqual(writes.length, 1, JSON.stringify(statuses));
  const empty = { rows: [] };
  receive(empty); receive(empty);
  await tick();
  assert.strictEqual(writes.length, 1);
  ack(); await flush(); await tick();
  assert.strictEqual(writes.length, 2);
  receive(writes[1]); ack(); await flush();
  // Synthetic cadence approximates the 17:08:41–56 snapshot window.
  for (let i = 0; i < 23; i++) {
    now += 660;
    receive(empty);
    assert.strictEqual(writes.length, i + 3);
    assert.strictEqual(writes[i + 2].rows[0].uid, writes[0].rows[0].uid);
    receive(writes[i + 2]);
    ack(); await flush();
  }
  const latest = () => statuses[statuses.length - 1];
  assert.strictEqual(latest().recovery.restores, 24);
  assert.strictEqual(latest().recovery.missed, 0);
  assert.strictEqual(latest().recovery.dispatchMs, 0);
  for (let i = 0; i < 8; i++) await tick();
  assert.strictEqual(writes.length, 25, 'no blind refresh or confidence-only writes');
  receive(empty); receive(empty); receive(writes[25]);
  ack(); await flush(); await tick();
  assert.strictEqual(writes.length, 26, 'late echo cancels queued restore');
  for (let i = 0; i < 3; i++) {
    now += 600;
    receive(empty);
    ack(); await flush();
  }
  now += 600;
  receive(empty);
  assert(latest().fallback && !latest().active);
  assert.strictEqual(writes.length, 29, 'no further writes to an already empty field');
  await tick();
  assert.strictEqual(writes.length, 29);
  assert.strictEqual(reads.length, 0);
  now += 16000;
  workerCtrl.laneEpoch = 2;
  await tick(); await tick();
  ack(); await flush(); await tick();
  assert.strictEqual(reads.length, 1, 'verify a silent setter once');
  receive(writes[29]);
  reads.shift()(empty);
  await flush(); await tick();
  assert.strictEqual(writes.length, 30, 'ignore readback overtaken by a notification');
  receive(empty);
  ack(); await flush(); await tick();
  reads.shift()(empty);
  await flush();
  assert.strictEqual(writes.length, 32, 'confirmed empty readback triggers recovery');
  receive({ rows: [{ uid: '99999' }] });
  await tick();
  ack(); await flush(); await tick();
  assert.strictEqual(latest().mode, 'yielded');
  assert.strictEqual(writes.length, 32, 'late ACK cannot reclaim a foreign row');
  receive(empty);
  await tick(); await tick();
  ack(); await flush(); await tick();
  assert.strictEqual(reads.length, 1);
  workerCtrl.laneEpoch++;
  await tick();
  assert.strictEqual(writes[33].rows.length, 0);
  reads.shift()(empty);
  ack(); await flush();
  assert.strictEqual(writes.length, 34, 'old readback cannot restore a previous maneuver');
  await tick(); await tick();
  assert.strictEqual(writes.length, 35);
  signals.SIGTERM();
  await flush();
  assert(!exited && writes.length === 35, 'shutdown waits for outstanding setter');
  ack(); await flush();
  assert(!exited && writes[35].rows.length === 0, 'shutdown waits for final clear');
  ack(); await flush();
  assert(exited);
  assert(recorded.every(e => e.session === session && e.monoUs > 0));
  assert(recorded.some(e => e.kind === 'pmg.write' && e.data.reason === 'shutdown' && !e.data.value.rows.length));
  assert(recorded.some(e => e.kind === 'pmg.verify'));
  assert(recorded.some(e => e.kind === 'pmg.result' && e.data.ok));
  // Single-frame glitch to different lanes must NOT immediately overwrite OEM lanes
  const glitchLanes = [{ hi: true, follows: ['STRAIGHT_ON'], others: [] }];
  assert.strictEqual(decideLaneAction(st, ctrlOem, { app: 'amap', lane: { active: true, lanes: glitchLanes } }, false).action, 'noop', 'Single-frame glitch must be debounced');
  assert.strictEqual(decideLaneAction(st, ctrlOem, { app: 'amap', lane: { active: true, lanes } }, false).action, 'noop', 'Returning to stable lanes clears pending glitch without re-send');
  assert.strictEqual(decideLaneAction(st, ctrlCutout, { app: 'amap', lane: { active: true, lanes } }, false).action, 'clear', 'Switching to cutout must clear OEM lanes');
  assert.strictEqual(decideLaneAction(st, ctrlOem, { app: 'amap', lane: { active: true, lanes } }, true).action, 'yield', 'Foreign active guidance must yield');

  // Recovery and turn isolation use capture counters, never polling frequency.
  const timeline = {};
  const observe = (frames, list, epoch, controlEpoch, foreign) => decideLaneAction(timeline,
    Object.assign({}, ctrlOem, { laneEpoch: controlEpoch || epoch }),
    { app: 'amap', frames, laneEpoch: epoch, lane: { active: !!list, lanes: list || [] } }, !!foreign).action;
  assert.strictEqual(observe(1, mixed, 1), 'noop');
  assert.strictEqual(observe(2, mixed, 1), 'send');
  assert.strictEqual(observe(3, [], 1), 'clear');
  assert.strictEqual(observe(4, mixed, 1), 'noop');
  assert.strictEqual(observe(5, mixed, 1), 'noop');
  assert.strictEqual(observe(5, mixed, 1), 'noop');
  assert.strictEqual(observe(6, mixed, 1), 'send');
  assert.strictEqual(observe(6, mixed, 1, 2), 'clear');
  assert.strictEqual(observe(7, mixed, 1, 2), 'noop');
  assert.strictEqual(observe(8, mixed, 2), 'noop');
  assert.strictEqual(observe(9, mixed, 2), 'send');
  assert.strictEqual(observe(10, null, 2), 'clear');
  assert.strictEqual(observe(11, mixed, 2), 'noop');
  assert.strictEqual(observe(12, mixed, 2), 'send');
  assert.strictEqual(observe(13, mixed, 2, 2, true), 'yield');
  assert.strictEqual(timeline.injected, false);
  assert.strictEqual(observe(14, mixed, 2), 'noop');

  // Verify cockpit-cid-vision.service uses real MGU groups (no video/mgu_wayland), Makefile sets MGU PT_INTERP, & main.cpp uses center.rgb + multi-res
  const cidSvc = fs.readFileSync(path.join(ROOT, 'tools', 'cockpit-fullview', 'units', 'cockpit-cid-vision.service'), 'utf8');
  assert.ok(cidSvc.includes('User=hmi_5000') && /^SupplementaryGroups=tm_oap_app\r?$/m.test(cidSvc) && !cidSvc.includes('mgu_wayland') && !cidSvc.includes('video'));
  const cidMake = fs.readFileSync(path.join(ROOT, 'native', 'cockpit-cid-vision', 'Makefile'), 'utf8');
  assert.ok(cidMake.includes('-Wl,--dynamic-linker=/lib/ld-linux-x86-64.so.2'));
  const cidMain = fs.readFileSync(path.join(ROOT, 'native', 'cockpit-cid-vision', 'main.cpp'), 'utf8');
  assert.ok(cidMain.includes('center.rgb') && cidMain.includes('1920, 720') && cidMain.includes('1440, 540'));
}

async function testProcessesSnapshotPrivacyAndPacking() {
  const { sampleProcesses, formatProcessesText, collectAndPack } = require(path.join(ROOT, 'tools', 'cockpit-fullview', 'files', 'cockpit_logs.js'));
  const tmp = mkTempDir();
  const procDir = path.join(tmp, 'proc');
  const statePath = path.join(tmp, 'state.json');
  fs.mkdirSync(path.join(procDir, '101'), { recursive: true });
  fs.mkdirSync(path.join(procDir, '202'), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify({ apps: { robertn_store: { uid: 15001 } } }), 'utf8');
  fs.writeFileSync(path.join(procDir, 'loadavg'), '12.34 14.56 15.78 4/400 999\n', 'utf8');
  fs.writeFileSync(path.join(procDir, 'meminfo'), 'MemTotal: 4000000 kB\nMemAvailable: 1200000 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n', 'utf8');
  // 20-field tail after ") ": [0]state [11]utime [12]stime [17]threads [19]starttime [21]rss
  const makeStat = (pid, comm, st, ut, stime, thr, start, rss) => {
    const f = new Array(22).fill('0');
    f[0] = st; f[11] = String(ut); f[12] = String(stime); f[17] = String(thr); f[19] = String(start); f[21] = String(rss);
    return pid + ' (' + comm + ') ' + f.join(' ') + '\n';
  };
  fs.writeFileSync(path.join(procDir, 'stat'), 'cpu  100 0 100 800 0 0 0 0\ncpu0 25 0 25 200 0 0 0 0\ncpu1 25 0 25 200 0 0 0 0\ncpu2 25 0 25 200 0 0 0 0\ncpu3 25 0 25 200 0 0 0 0\n', 'utf8');
  fs.writeFileSync(path.join(procDir, '101', 'stat'), makeStat(101, 'node', 'R', 10, 5, 4, 1000, 25600), 'utf8');
  fs.writeFileSync(path.join(procDir, '101', 'status'), 'Uid:\t15001\t15001\t15001\t15001\nVmSwap:\t2048 kB\n', 'utf8');
  fs.writeFileSync(path.join(procDir, '101', 'cgroup'), '1:name=systemd:/system.slice/oap.service\n', 'utf8');
  fs.writeFileSync(path.join(procDir, '101', 'cmdline'), 'node\0--secret=TOP_SECRET_CMDLINE_TOKEN\0', 'utf8');
  fs.writeFileSync(path.join(procDir, '202', 'stat'), makeStat(202, 'carplay', 'S', 50, 20, 8, 2000, 12800), 'utf8');
  fs.writeFileSync(path.join(procDir, '202', 'status'), 'Uid:\t13002\t13002\t13002\t13002\n', 'utf8');
  fs.writeFileSync(path.join(procDir, '202', 'cgroup'), '1:name=systemd:/system.slice/carplay.service\n', 'utf8');
  fs.writeFileSync(path.join(procDir, '202', 'cmdline'), 'carplay\0--vin=WBA12345678901234\0', 'utf8');
  const before = sampleProcesses(procDir);
  fs.writeFileSync(path.join(procDir, 'stat'), 'cpu  200 0 150 1050 0 0 0 0\ncpu0 50 0 38 262 0 0 0 0\ncpu1 50 0 38 262 0 0 0 0\ncpu2 50 0 37 263 0 0 0 0\ncpu3 50 0 37 263 0 0 0 0\n', 'utf8');
  fs.writeFileSync(path.join(procDir, '101', 'stat'), makeStat(101, 'node', 'R', 20, 5, 4, 1000, 25600), 'utf8');
  fs.writeFileSync(path.join(procDir, '202', 'stat'), makeStat(202, 'carplay', 'S', 110, 40, 8, 2000, 12800), 'utf8');
  const after = sampleProcesses(procDir);
  const text = formatProcessesText(before, after, 1.0, procDir, statePath);
  assert.ok(text.includes('robertn_store: node'), 'must map UID to app id from state.json');
  assert.ok(text.includes('carplay: carplay'), 'must map systemd unit name');
  assert.ok(text.includes('CPU1%') && text.includes('ALL%') && text.includes('no cmdline'), 'must label both CPU bases and no cmdline');
  assert.ok(text.indexOf('carplay: carplay') < text.indexOf('robertn_store: node'), 'must sort busiest process first');
  assert.ok(!text.includes('TOP_SECRET_CMDLINE_TOKEN') && !text.includes('WBA12345678901234'), 'must never read or emit cmdline');
  assert.ok(text.includes('MemAvailable: 1200000 kB') && text.includes('load 12.34'), 'must include loadavg and meminfo');

  // Verify collectAndPack embeds processes.txt and session-scoped frames_pre_crash/*.png ONLY for interrupted sessions
  const logsDir = path.join(tmp, 'logs');
  const diagDir = path.join(tmp, 'diag');
  const preCrashDir = path.join(diagDir, 'frames_pre_crash');
  fs.mkdirSync(preCrashDir, { recursive: true });
  const sidA = 'aaaaaaaaaaaaaaaa';
  const sidOther = 'bbbbbbbbbbbbbbbb';
  const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  fs.writeFileSync(path.join(preCrashDir, 'session'), sidA);
  fs.writeFileSync(path.join(preCrashDir, 'lane_100_' + sidA + '.png'), fakePng);
  fs.writeFileSync(path.join(preCrashDir, 'cid_101_' + sidA + '.png'), fakePng);
  fs.writeFileSync(path.join(preCrashDir, 'lane_102_' + sidOther + '.png'), fakePng);
  fs.writeFileSync(path.join(preCrashDir, 'ignore.txt'), 'skip');
  // 1) Clean session_state.json -> must NOT export stale frames_pre_crash files
  fs.writeFileSync(path.join(diagDir, 'session_state.json'), JSON.stringify({
    session: sidOther, active: false, stopReason: 'manual', recovered: false, preCrashSession: '',
  }));
  const resClean = collectAndPack({
    logsDir, shmDir: path.join(tmp, 'shm'), diagDir, framesDir: path.join(tmp, 'frames'),
    tracePath: path.join(tmp, 'trace.jsonl'), stageRoot: path.join(tmp, 'stage_clean'),
    version: '0.10.4', processesText: text,
  });
  if (!resClean.error && resClean.saved) {
    const tarClean = childProcess.spawnSync('tar', ['-tzf', path.join(resClean.archiveDir, resClean.saved)], { encoding: 'utf8' });
    if (tarClean.status === 0) {
      assert.ok(!String(tarClean.stdout).includes('frames_pre_crash/'), 'clean session must NOT export stale frames_pre_crash files');
    }
  }
  // 2) Interrupted session_state.json matching sidA -> exports ONLY sidA PNGs
  fs.writeFileSync(path.join(diagDir, 'session_state.json'), JSON.stringify({
    session: sidOther, active: true, stopReason: '', recovered: true, preCrashSession: sidA,
  }));
  const res = collectAndPack({
    logsDir,
    shmDir: path.join(tmp, 'shm'),
    diagDir,
    framesDir: path.join(tmp, 'frames'),
    tracePath: path.join(tmp, 'trace.jsonl'),
    stageRoot: path.join(tmp, 'stage'),
    version: '0.10.4',
    processesText: text,
  });
  if (!res.error && res.saved) {
    const tarList = childProcess.spawnSync('tar', ['-tzf', path.join(res.archiveDir, res.saved)], { encoding: 'utf8' });
    if (tarList.status === 0) {
      const listed = String(tarList.stdout);
      assert.ok(listed.includes('processes.txt'), 'exported archive must include processes.txt');
      assert.ok(listed.includes('frames_pre_crash/lane_100_' + sidA + '.png'), 'exported archive must include matching session lane_*.png');
      assert.ok(listed.includes('frames_pre_crash/cid_101_' + sidA + '.png'), 'exported archive must include matching session cid_*.png');
      assert.ok(!listed.includes('frames_pre_crash/lane_102_' + sidOther + '.png'), 'exported archive must NOT leak another session frame');
      assert.ok(!listed.includes('frames_pre_crash/ignore.txt'), 'exported archive must skip non-png files in frames_pre_crash');
    }
  }
  // 3) Just-stopped recovered chain (main.js exportLogs manual stop before pack) -> MUST still export sidA PNGs
  fs.writeFileSync(path.join(diagDir, 'session_state.json'), JSON.stringify({
    session: sidOther, active: false, stopReason: 'manual', recovered: false, preCrashSession: '', exportPreCrashSession: sidA,
  }));
  const resAfterStop = collectAndPack({
    logsDir, shmDir: path.join(tmp, 'shm'), diagDir, framesDir: path.join(tmp, 'frames'),
    tracePath: path.join(tmp, 'trace.jsonl'), stageRoot: path.join(tmp, 'stage_after_stop'),
    version: '0.10.4', processesText: text,
  });
  if (!resAfterStop.error && resAfterStop.saved) {
    const tarAfter = childProcess.spawnSync('tar', ['-tzf', path.join(resAfterStop.archiveDir, resAfterStop.saved)], { encoding: 'utf8' });
    if (tarAfter.status === 0) {
      const listed = String(tarAfter.stdout);
      assert.ok(listed.includes('frames_pre_crash/lane_100_' + sidA + '.png'), 'exportLogs manual stop of recovered chain must preserve sidA PNGs');
      assert.ok(!listed.includes('frames_pre_crash/lane_102_' + sidOther + '.png'), 'exportLogs must NOT leak unrelated session frame');
    }
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}

async function testExportLifecycleAndHotspotSelection() {
  const net = require('net');
  const logsMod = require(path.join(ROOT, 'tools', 'cockpit-fullview', 'files', 'cockpit_logs.js'));
  const tmp = mkTempDir();
  const sockPath = process.platform === 'win32'
    ? ('\\\\.\\pipe\\cockpit-logs-test-' + process.pid + '-' + Date.now())
    : path.join(tmp, 'logs.sock');

  // 1. Export lifecycle: parallel calibration + stop cancels sampling & stops late listen callback;
  //    state reports saving=true; repeated export coalesces; listen error cleans up exportBusy.
  let packCalls = 0;
  let sampleCbs = [];
  let sampleCancels = 0;
  let startCbs = [];
  let lateStopCalls = 0;
  let failNextListen = false;
  const daemon = logsMod.runDaemon({
    listenPath: sockPath,
    noProcessExit: true,
    manageFirewall: false,
    calibrationHost: { ip: '127.0.0.1', iface: 'wlan0' },
    calibrationPort: 0,
    exportHost: { ip: '127.0.0.1', iface: 'wlan0' },
    httpPort: 0,
    sampleProcessesAsync: (cb) => {
      sampleCbs.push(cb);
      return () => { sampleCancels++; };
    },
    packFn: () => {
      packCalls++;
      return {
        archiveDir: tmp,
        error: null,
        saved: 'cockpit-logs-20261223-120000-v0.10.3.tar.gz',
        savedSize: 1234,
        localTime: '2026-12-23 12:00:00',
        durationSec: 10,
        version: 'v0.10.3',
      };
    },
    createExportServerFn: () => ({
      start: (cb) => {
        if (failNextListen) {
          failNextListen = false;
          setImmediate(() => cb(Object.assign(new Error('EADDRINUSE'), { code: 'EADDRINUSE' }), null));
          return;
        }
        startCbs.push(cb);
      },
      stop: () => { lateStopCalls++; },
    }),
  });
  await new Promise((r) => daemon.once('listening', r));

  const connectClient = () => new Promise((resolve, reject) => {
    const c = net.createConnection(sockPath);
    const msgs = [];
    let buf = '';
    c.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) msgs.push(JSON.parse(line));
      }
    });
    c.once('connect', () => resolve({ c, msgs }));
    c.once('error', reject);
  });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const calib = await connectClient();
  const ctl = await connectClient();
  calib.c.write('{"cmd":"calibrate"}\n');
  await sleep(60);
  // Start export -> state must report saving: true
  ctl.c.write('{"cmd":"export","version":"0.10.3"}\n');
  await sleep(40);
  assert.strictEqual(sampleCbs.length, 1);
  ctl.c.write('{"cmd":"state"}\n');
  await sleep(40);
  const stateWhileSaving = ctl.msgs.find((m) => m.reason === 'state');
  assert.ok(stateWhileSaving && stateWhileSaving.saving === true, 'state must report saving=true while export is in flight');
  // Stop while calibration keeps daemon alive -> sampling cancelled and late callback ignored
  ctl.c.write('{"cmd":"stop"}\n');
  await sleep(40);
  assert.strictEqual(sampleCancels, 1, 'stop must cancel active process sampling timer');
  sampleCbs.shift()('');
  await sleep(40);
  assert.strictEqual(packCalls, 0, 'cancelled sampling callback must NOT pack');

  // Late listen callback arriving after stop must immediately stop the late server
  ctl.c.write('{"cmd":"export","version":"0.10.3"}\n');
  await sleep(30);
  const cb2 = sampleCbs.shift();
  cb2('');
  await sleep(30);
  assert.strictEqual(packCalls, 1);
  assert.strictEqual(startCbs.length, 1);
  const lateStartCb = startCbs.shift();
  ctl.c.write('{"cmd":"stop"}\n');
  await sleep(30);
  const stopsBeforeLate = lateStopCalls;
  lateStartCb(null, { url: 'http://127.0.0.1:18778/late/', port: 18778 });
  await sleep(30);
  assert.strictEqual(lateStopCalls, stopsBeforeLate + 1, 'late listen callback after stop must stop server immediately');
  assert.ok(!ctl.msgs.some((m) => m.url && m.url.indexOf('/late/') >= 0), 'cancelled export must never broadcast late URL');

  // Repeated export during busy must coalesce and run a follow-up export instead of dropping
  ctl.c.write('{"cmd":"export","version":"0.10.3"}\n');
  await sleep(30);
  ctl.c.write('{"cmd":"export","version":"0.10.3"}\n');
  await sleep(30);
  sampleCbs.shift()('');
  await sleep(30);
  startCbs.shift()(null, { url: 'http://127.0.0.1:18778/ok1/', port: 18778 });
  await sleep(40);
  assert.strictEqual(sampleCbs.length, 1, 'coalesced repeat export must kick off follow-up cycle');
  sampleCbs.shift()('');
  await sleep(40);
  assert.strictEqual(packCalls, 3, 'coalesced repeat export must pack follow-up recording');

  // Listen failure clears exportBusy cleanly and reports error
  ctl.c.write('{"cmd":"stop"}\n');
  await sleep(30);
  failNextListen = true;
  ctl.c.write('{"cmd":"export","version":"0.10.3"}\n');
  await sleep(30);
  sampleCbs.shift()('');
  await sleep(50);
  const errDone = ctl.msgs.filter((m) => m.reason === 'export_done').slice(-1)[0];
  assert.ok(errDone && errDone.saving === false && errDone.error === 'EADDRINUSE', 'listen failure must clear saving and report EADDRINUSE');

  calib.c.destroy();
  ctl.c.destroy();
  daemon.shutdownDaemon();
  await sleep(30);

  // 2. processes.txt sanitization, oversized state.json guard, and unknown delta marking
  const procDir = path.join(tmp, 'proc2');
  const bigState = path.join(tmp, 'big_state.json');
  fs.mkdirSync(path.join(procDir, '303'), { recursive: true });
  fs.writeFileSync(bigState, 'x'.repeat(300 * 1024), 'utf8');
  const mkStat = (pid, comm, st, ut, stime, thr, start, rss) => {
    const f = new Array(22).fill('0');
    f[0] = st; f[11] = String(ut); f[12] = String(stime); f[17] = String(thr); f[19] = String(start); f[21] = String(rss);
    return pid + ' (' + comm + ') ' + f.join(' ') + '\n';
  };
  fs.writeFileSync(path.join(procDir, 'stat'), 'cpu  100 0 0 900 0 0 0 0\ncpu0 100 0 0 900 0 0 0 0\n', 'utf8');
  fs.writeFileSync(path.join(procDir, '303', 'stat'), mkStat(303, 'bad$name/with spaces\tvery_long_proc_name_123456', 'S', 10, 0, 2, 500, 1024), 'utf8');
  fs.writeFileSync(path.join(procDir, '303', 'status'), 'Uid:\t15002\t15002\n', 'utf8');
  fs.writeFileSync(path.join(procDir, '303', 'cgroup'), '1:name=systemd:/system.slice/carplay@MyPhoneName.service\n', 'utf8');
  const sCur = logsMod.sampleProcesses(procDir);
  const pTxt = logsMod.formatProcessesText(null, sCur, 1.0, procDir, bigState);
  assert.ok(pTxt.includes('carplay@<inst>'), 'dynamic systemd unit must generalize instance name');
  assert.ok(!pTxt.includes('MyPhoneName'), 'instance name must not leak into processes.txt');
  assert.ok(pTxt.includes('unk'), 'missing baseline sample must report unk instead of 0.0');
  assert.ok(pTxt.includes('page=4096B') && pTxt.includes('fallback=100Hz') && pTxt.includes('sync scans'));
  assert.ok(!pTxt.includes('bad$name/with spaces'), 'COMM must be sanitized to allowlisted chars');

  // 3. detectHotspotInfo across dual-NIC, iPhone, Android/home Wi-Fi, active CarPlay, and no-IP
  const dualIfaces = {
    wlan_bridge: [{ family: 'IPv4', internal: false, address: '172.16.222.1' }],
    wlan0: [{ family: 'IPv4', internal: false, address: '192.168.43.88' }],
  };
  const androidHotspot = logsMod.detectHotspotInfo({
    platform: 'linux',
    interfaces: dualIfaces,
    operstates: { wlan_bridge: 'up', wlan0: 'up' },
    routeText: 'Iface\tDestination\tGateway\tFlags\nwlan0\t00000000\t012BA8C0\t0003\n',
    arpText: 'IP address HW type Flags HW address Mask Device\n',
    tcpText: 'sl local_address rem_address st\n',
  });
  assert.deepStrictEqual(androidHotspot, { ip: '192.168.43.88', iface: 'wlan0' }, 'active wlan0 default route must beat static wlan_bridge');

  const iphoneHotspot = logsMod.detectHotspotInfo({
    platform: 'linux',
    interfaces: {
      wlan_bridge: [{ family: 'IPv4', internal: false, address: '172.16.222.1' }],
      wlan0: [{ family: 'IPv4', internal: false, address: '172.20.10.2' }],
    },
    operstates: { wlan_bridge: 'up', wlan0: 'up' },
    routeText: '', arpText: '', tcpText: '',
  });
  assert.deepStrictEqual(iphoneHotspot, { ip: '172.20.10.2', iface: 'wlan0' });

  const carplayActive = logsMod.detectHotspotInfo({
    platform: 'linux',
    interfaces: dualIfaces,
    operstates: { wlan_bridge: 'up', wlan0: 'down' },
    routeText: '',
    arpText: 'IP address HW type Flags HW address Mask Device\n172.16.222.2 0x1 0x2 AA:BB:CC:DD:EE:FF * wlan_bridge\n',
    tcpText: '',
  });
  assert.deepStrictEqual(carplayActive, { ip: '172.16.222.1', iface: 'wlan_bridge' });

  const noIp = logsMod.detectHotspotInfo({
    platform: 'linux',
    interfaces: { lo: [{ family: 'IPv4', internal: true, address: '127.0.0.1' }] },
    operstates: {}, routeText: '', arpText: '', tcpText: '',
  });
  assert.deepStrictEqual(noIp, { ip: '', iface: '' }, 'no wireless IP must return empty instead of hardcoded 172.16.222.1');
  assert.deepStrictEqual(logsMod.buildNftInsertArgs(18778, 'wlan0', 'ip'), ['insert', 'rule', 'ip', 'filter', 'input', 'iifname', 'wlan0', 'tcp', 'dport', '18778', 'accept', 'comment', 'cockpit-logs']);

  // 4. Firewall partial nft failure rollback (both cockpit_logs.js and cockpit_vision_web.js)
  const webMod = require(path.join(ROOT, 'tools', 'cockpit-fullview', 'files', 'cockpit_vision_web.js'));
  const runFirewallScenario = (mod, comment, port, ipInsertOk, inetMode) => {
    const rules = { ip: [], inet: [] };
    let nextHandle = 1;
    const deletes = [];
    const runner = (cmd, args) => {
      if (cmd !== 'nft') return { status: 1, stdout: '' };
      if (args[0] === '-a' && args[1] === 'list') {
        const fam = args[3];
        if (fam === 'inet' && inetMode === 'throw_list') throw new Error('boom');
        return {
          status: 0,
          stdout: rules[fam].map((h) => 'iifname "wlan0" tcp dport ' + port + ' accept comment "' + comment + '" # handle ' + h).join('\n'),
        };
      }
      if (args[0] === 'insert') {
        const fam = args[2];
        if (fam === 'ip' && !ipInsertOk) return { status: 1, stdout: '' };
        if (fam === 'inet' && inetMode === 'fail') return { status: 1, stdout: '' };
        if (fam === 'inet' && inetMode === 'throw_insert') throw new Error('insert boom');
        rules[fam].push(nextHandle++);
        return { status: 0, stdout: '' };
      }
      if (args[0] === 'delete') {
        const fam = args[2];
        const h = Number(args[6]);
        deletes.push(fam + ':' + h);
        rules[fam] = rules[fam].filter((x) => x !== h);
        return { status: 0, stdout: '' };
      }
      return { status: 1, stdout: '' };
    };
    const ok = mod.manageFirewall(port, true, 'wlan0', runner);
    assert.strictEqual(ok, false, 'partial nft failure must return false');
    assert.strictEqual(rules.ip.length, 0, 'ip rule must be rolled back on partial failure');
    assert.strictEqual(rules.inet.length, 0, 'inet rule must be rolled back on partial failure');
    assert.ok(deletes.length >= 1, 'rollback must issue nft delete for inserted family');
  };
  for (const [mod, comment, port] of [[logsMod, 'cockpit-logs', 18778], [webMod, 'cockpit-vision-calib', 18777]]) {
    runFirewallScenario(mod, comment, port, true, 'fail');
    runFirewallScenario(mod, comment, port, false, 'ok');
    runFirewallScenario(mod, comment, port, true, 'throw_list');
    runFirewallScenario(mod, comment, port, true, 'throw_insert');
  }

  fs.rmSync(tmp, { recursive: true, force: true });
}

function testC047BootForensicsPrivacyAndBudget() {
  const logsMod = require(path.join(ROOT, 'tools', 'cockpit-fullview', 'files', 'cockpit_logs.js'));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cockpit-c047-comp-'));
  const procDir = path.join(tmp, 'proc');
  const pstoreDir = path.join(tmp, 'pstore');
  fs.mkdirSync(path.join(procDir, 'sys', 'kernel', 'random'), { recursive: true });
  fs.mkdirSync(pstoreDir, { recursive: true });
  const bootPrev = '11111111-2222-3333-4444-555555555555';
  const bootCur = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  fs.writeFileSync(path.join(procDir, 'sys', 'kernel', 'random', 'boot_id'), bootCur + '\n');
  fs.writeFileSync(path.join(procDir, 'uptime'), '300.1 600.2\n');
  fs.writeFileSync(path.join(pstoreDir, 'dmesg-ramoops-0'), 'Dec 24 12:00:01 mgu kernel: Out of memory: Killed process 123 PC=0xffff00001234 /home/secret/file\n');

  try {
    // 1. sanitizeBreadcrumbFile strips unknown fields & rejects oversize/bad JSON
    const crumbPath = path.join(tmp, 'crash_breadcrumb.json');
    fs.writeFileSync(crumbPath, JSON.stringify({
      schema: 1,
      prevExitKind: 'cross_boot_reboot',
      secretExtra: 'should_be_stripped',
      current: { bootId: bootCur, uptimeSec: 300, pid: 100, startTicks: '12345', session: '0123456789abcdef', appVersion: '0.10.5', stopReason: 'manual', cgroup: { status: 'ok', version: 2, usageMB: 100, limitMB: 'unlimited', events: { oom: 0 } }, events: [] },
      prior: { bootId: bootPrev, uptimeSec: 900, pid: 88, startTicks: '100', session: 'fedcba9876543210', appVersion: '0.10.4', stopReason: '', shutdownRequested: false, cgroup: { status: 'unavailable' }, events: [] },
    }));
    const crumb = logsMod.sanitizeBreadcrumbFile(crumbPath);
    assert.ok(crumb && crumb.prevExitKind === 'cross_boot_reboot');
    assert.strictEqual(crumb.secretExtra, undefined);

    const bigPath = path.join(tmp, 'big.json');
    fs.writeFileSync(bigPath, 'x'.repeat(70 * 1024));
    assert.strictEqual(logsMod.sanitizeBreadcrumbFile(bigPath), null, 'oversize breadcrumb must be rejected');

    const emptyObjPath = path.join(tmp, 'empty.json');
    fs.writeFileSync(emptyObjPath, '{}');
    assert.strictEqual(logsMod.sanitizeBreadcrumbFile(emptyObjPath), null, 'empty {} breadcrumb must be rejected');

    // 4b. C051: A crashed -> B crashed -> C booted (no new recording) must pick LATEST interrupted slot B (-1), NOT older A (-2)
    const bootC = 'cccccccc-dddd-eeee-ffff-000000000000';
    const procC = path.join(tmp, 'proc_c');
    fs.mkdirSync(path.join(procC, 'sys', 'kernel', 'random'), { recursive: true });
    fs.writeFileSync(path.join(procC, 'sys', 'kernel', 'random', 'boot_id'), bootC + '\n');
    fs.writeFileSync(path.join(procC, 'uptime'), '42.0 84.0\n');
    const abcCrumb = {
      schema: 1,
      prevExitKind: 'cross_boot_reboot',
      priorInterrupted: true,
      current: { bootId: bootCur, uptimeSec: 120, pid: 100, startTicks: '10', session: 'bbbbbbbbbbbbbbbb', appVersion: '0.10.5', stopReason: '', shutdownRequested: false, cgroup: { status: 'unavailable' }, events: [] },
      prior: { bootId: bootPrev, uptimeSec: 90, pid: 88, startTicks: '5', session: 'aaaaaaaaaaaaaaaa', appVersion: '0.10.4', stopReason: '', shutdownRequested: false, cgroup: { status: 'unavailable' }, events: [] },
    };
    const abcBoots = '-2 11111111222233334444555555555555 Thu\n-1 aaaaaaaabbbbccccddddeeeeeeeeeeee Thu\n 0 ccccccccddddeeeeffff000000000000 Thu\n';
    const abcSeen = [];
    const abcText = logsMod.buildBootForensics({
      procRoot: procC,
      pstoreDir,
      breadcrumb: abcCrumb,
      budgetMs: 3500,
      runProbe: (cmd, args) => {
        abcSeen.push(args.join(' '));
        if (args[0] === '--list-boots') return { status: 0, stdout: abcBoots };
        if (args[0] === '-b' && args[1] === '-1' && args[2] === '-t') return { status: 0, stdout: 'Dec 24 16:22:02 mgu oap: shutdown requested by MainApp\n' };
        return { status: 0, stdout: '' };
      },
    });
    assert.ok(abcText.indexOf('selected_slot: current') >= 0, 'must select latest interrupted current slot B');
    assert.ok(abcText.indexOf('selected_session: bbbbbbbbbbbbbbbb') >= 0);
    assert.ok(abcSeen.some((a) => a.indexOf('-b -1 -k') === 0), 'must query boot -1 (B), not -2 (A)');
    assert.ok(abcSeen.some((a) => a.indexOf('-b -1 -t OA7C') === 0), 'must summarize OA7C on matched boot');
    assert.ok(abcText.indexOf('prev_boot_oa7c_summary: mainapp_shutdown=1@16:22:02') >= 0);

    // T054 #6: A interrupted (priorInterrupted=true) -> B clean manual stop on cross-boot -> C export picks A (-2), NOT clean B (-1)
    const cleanBCrumb = {
      schema: 1,
      prevExitKind: 'clean',
      priorInterrupted: true,
      current: { bootId: bootCur, uptimeSec: 120, pid: 100, startTicks: '10', session: 'bbbbbbbbbbbbbbbb', appVersion: '0.10.5', stopReason: 'manual', shutdownRequested: false, cgroup: { status: 'unavailable' }, events: [] },
      prior: { bootId: bootPrev, uptimeSec: 90, pid: 88, startTicks: '5', session: 'aaaaaaaaaaaaaaaa', appVersion: '0.10.4', stopReason: '', shutdownRequested: false, cgroup: { status: 'unavailable' }, events: [] },
    };
    const pickSeen = [];
    const pickText = logsMod.buildBootForensics({
      procRoot: procC,
      pstoreDir,
      breadcrumb: cleanBCrumb,
      budgetMs: 3500,
      runProbe: (cmd, args) => {
        pickSeen.push(args.join(' '));
        if (args[0] === '--list-boots') return { status: 0, stdout: abcBoots };
        return { status: 0, stdout: '' };
      },
    });
    assert.ok(pickText.indexOf('selected_slot: prior') >= 0, 'must prefer interrupted prior A over clean cross-boot B');
    assert.ok(pickText.indexOf('selected_session: aaaaaaaaaaaaaaaa') >= 0);
    assert.ok(pickSeen.some((a) => a.indexOf('-b -2 -k') === 0), 'must query interrupted boot -2 (A), not clean -1 (B)');

    // T054 #5: expectedSession mismatch rejects stale staged breadcrumb
    assert.strictEqual(logsMod.sanitizeBreadcrumbFile(crumbPath, { expectedSession: '9999999999999999' }), null, 'stale session mismatch must reject staged breadcrumb');
    assert.ok(logsMod.sanitizeBreadcrumbFile(crumbPath, { expectedSession: '0123456789abcdef' }), 'matching session must accept staged breadcrumb');

    // 2. summarizeForensicKeywords never leaks raw addresses, paths, IPv6, or coords
    const rawLog = 'Dec 24 16:22:01 mgu kernel: Out of memory: Killed process 999 PC=0xffffff8008123456 /var/secret/user.txt fe80::1 lat=30.123,lon=104.456\nDec 24 16:22:02 mgu oap: shutdown requested by MainApp\n';
    const kw = logsMod.summarizeForensicKeywords(rawLog);
    assert.strictEqual(kw.counts.oom, 1);
    assert.strictEqual(kw.counts.mainapp_shutdown, 1);
    assert.strictEqual(kw.latest.oom, '16:22:01');
    assert.strictEqual(JSON.stringify(kw).indexOf('0xffffff'), -1);
    assert.strictEqual(JSON.stringify(kw).indexOf('/var/secret'), -1);

    // 3. matchJournalBootIndex matches exact boot_id and refuses missing boot_id
    const bootsTxt = '-2 11111111222233334444555555555555 Thu\n-1 99999999999999999999999999999999 Thu\n 0 aaaaaaaabbbbccccddddeeeeeeeeeeee Thu\n';
    assert.strictEqual(logsMod.matchJournalBootIndex(bootsTxt, bootPrev), '-2');
    assert.strictEqual(logsMod.matchJournalBootIndex(bootsTxt, '22222222-2222-2222-2222-222222222222'), null);

    // 4. buildBootForensics outputs whitelisted summaries, respects exact boot_id, and never leaks raw lines
    const seenArgs = [];
    const text = logsMod.buildBootForensics({
      procRoot: procDir,
      pstoreDir,
      breadcrumb: crumb,
      budgetMs: 3500,
      runProbe: (cmd, args) => {
        seenArgs.push(args.join(' '));
        if (args[0] === '--list-boots') return { status: 0, stdout: bootsTxt };
        if (args[0] === '-b' && args[1] === '-2' && args[2] === '-k') return { status: 0, stdout: rawLog };
        if (args[0] === '-b' && args[1] === '-2' && args[2] === '-u') return { status: 0, stdout: 'Dec 24 16:22:03 mgu systemd[1]: Failed with result\n' };
        return { status: 1, stdout: '' };
      },
    });
    assert.ok(seenArgs.some((a) => a.indexOf('-b -2 -k') === 0), 'must query matched boot index -2, not blindly -1');
    assert.ok(text.indexOf('prev_boot_kernel_summary: oom=1@16:22:01 mainapp_shutdown=1@16:22:02') >= 0);
    assert.ok(text.indexOf('prev_boot_units_summary: unit_fail=1@16:22:03') >= 0);
    assert.ok(text.indexOf('pstore: entry0(B=') >= 0 && text.indexOf('oom=1') >= 0);
    assert.strictEqual(text.indexOf('0xffffff'), -1, 'forensics must strip kernel addresses');
    assert.strictEqual(text.indexOf('/home/secret'), -1, 'forensics must strip pstore paths');
    assert.strictEqual(text.indexOf('fe80::1'), -1, 'forensics must strip IPv6');
    assert.ok(Buffer.byteLength(text, 'utf8') <= 64 * 1024);

    // 5. Missing boot_id in journalctl & zero budget cleanly emit unavailable without throwing
    const missText = logsMod.buildBootForensics({
      procRoot: procDir,
      pstoreDir: path.join(tmp, 'nonexistent'),
      breadcrumb: crumb,
      budgetMs: 3500,
      runProbe: () => ({ status: 0, stdout: ' 0 aaaaaaaabbbbccccddddeeeeeeeeeeee Thu\n' }),
    });
    assert.ok(missText.indexOf('prev_boot_journal: unavailable:boot_id_not_in_journal') >= 0);
    assert.ok(missText.indexOf('pstore: unavailable:missing') >= 0);
    const budgetText = logsMod.buildBootForensics({ procRoot: procDir, pstoreDir, breadcrumb: crumb, budgetMs: 0 });
    assert.ok(budgetText.indexOf('prev_boot_journal: unavailable:budget_exceeded') >= 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function testV01011Customizations() {
  const zlib = require('zlib');
  const cp = require('child_process');
  const builtJsDir = path.join(ROOT, 'dist', 'id7_cockpit_plus', 'source', 'javascript');
  const { OverlayRenderer } = require(path.join(builtJsDir, 'overlay_renderer.js'));
  const { resolveUnits } = require(path.join(builtJsDir, 'units.js'));
  const { NavTracker } = require(path.join(builtJsDir, 'nav_tracker.js'));
  const { CidVisionClient } = require(path.join(builtJsDir, 'cid_vision_client.js'));

  // 1. cockpit-fullview/component.json (1.2.27, includes cockpit_nav_bridge.js & all 5 units with 'from')
  const compPath = path.join(ROOT, 'tools', 'cockpit-fullview', 'component.json');
  const comp = JSON.parse(fs.readFileSync(compPath, 'utf8'));
  assert.strictEqual(comp.version, '1.2.27');
  const filesList = Array.isArray(comp.files) ? comp.files : [];
  assert.ok(filesList.some((f) => (f && f.path && String(f.path).indexOf('cockpit_nav_bridge.js') >= 0)), 'component.json must include cockpit_nav_bridge.js');
  const unitsList = Array.isArray(comp.units) ? comp.units : [];
  assert.strictEqual(unitsList.length, 5, 'component.json must declare all 5 systemd units');
  assert.ok(unitsList.every((u) => u && u.from && String(u.from).length > 0), 'every unit in component.json must specify from');

  // Helper: build minimal valid 4x2 RGBA PNG as base64
  function makeTinyPngB64(w, h) {
    function crc32(buf) {
      let c = 0xffffffff;
      for (let i = 0; i < buf.length; i++) {
        c ^= buf[i];
        for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
      }
      return (c ^ 0xffffffff) >>> 0;
    }
    function chunk(type, data) {
      const tb = Buffer.from(type, 'ascii');
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length, 0);
      const crc = Buffer.alloc(4);
      crc.writeUInt32BE(crc32(Buffer.concat([tb, data])), 0);
      return Buffer.concat([len, tb, data, crc]);
    }
    const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0);
    ihdr.writeUInt32BE(h, 4);
    ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
    const raw = Buffer.alloc((w * 4 + 1) * h);
    for (let y = 0; y < h; y++) {
      const row = y * (w * 4 + 1);
      raw[row] = 0;
      for (let x = 0; x < w; x++) {
        const p = row + 1 + x * 4;
        raw[p] = 255; raw[p + 1] = 255; raw[p + 2] = 255; raw[p + 3] = 255;
      }
    }
    const idat = zlib.deflateSync(raw);
    return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]).toString('base64');
  }

  // 2. laneDisplayPosition: 'above_eta' vs 'in_turn_card' + 3. turnCardPlate: 'blackbar_clean'
  const lanePng = makeTinyPngB64(64, 16);
  const units = resolveUnits({ unitSystem: 'metric' }, {});
  const profile = { kind: 'ice', isPhev: false, isCold: false };
  const navModel = {
    units,
    profile,
    efficiency: {},
    telemetry: {
      speedKmh: 50,
      gear: 3,
      stage: 'D',
      navRouteActive: true,
      hudNav: {
        routeActive: true,
        turnDistMeters: 120,
        guide: 'CAR_PLAY',
        eta: { text: '18:45', remainSec: 720, remainMeters: 6400 },
        show: {
          kind: 'turn',
          src: 'bridge',
          dir: 'LEFT',
          dist: '120',
          unit: 'm',
          road: 'Shennan Blvd',
          lanePng,
          laneHash: 'lane-test-1',
        },
      },
    },
  };
  const r = new OverlayRenderer({
    allowPanel: true,
    confDir: path.join(os.tmpdir(), 'cp-v01011-missing-conf'),
    wazeStatusPath: path.join(os.tmpdir(), 'cp-v01011-missing-waze.json'),
  });
  r.crHostMask = true;

  // above_eta (default)
  r.render(navModel, {
    enabled: true,
    mapHostMode: 'fullview_dials',
    clusterTurnCard: true,
    clusterEtaPill: true,
    laneDisplayPosition: 'above_eta',
    turnCardPlate: 'blackbar_clean',
  }, 3000);
  const tcAbove = r.layers.guidance_turn_card;
  const laneBarAbove = r.layers.cluster_cid_lane;
  assert.ok(tcAbove && tcAbove.visible, 'turn card must be visible in above_eta mode');
  assert.ok(laneBarAbove && laneBarAbove.visible, 'bridge lanePng must render in cluster_cid_lane when laneDisplayPosition=above_eta');
  assert.ok(tcAbove.rect.y + tcAbove.rect.h <= 106, `blackbar_clean bottom must stay <= 106 (got ${tcAbove.rect.y + tcAbove.rect.h})`);
  assert.ok(tcAbove.rect.w <= 380, `blackbar_clean compact width must stay <= 380 (got ${tcAbove.rect.w})`);
  // Pure black frameless fill on outer corner/border inside turn card rect
  const bgPxIdx = (10 * tcAbove.cv.w + Math.round(tcAbove.cv.w / 2)) * 4;
  assert.strictEqual(tcAbove.cv.d[bgPxIdx], 0, 'blackbar_clean R must be 0');
  assert.strictEqual(tcAbove.cv.d[bgPxIdx + 1], 0, 'blackbar_clean G must be 0');
  assert.strictEqual(tcAbove.cv.d[bgPxIdx + 2], 0, 'blackbar_clean B must be 0');

  // in_turn_card
  r.render(navModel, {
    enabled: true,
    mapHostMode: 'fullview_dials',
    clusterTurnCard: true,
    clusterEtaPill: true,
    laneDisplayPosition: 'in_turn_card',
    turnCardPlate: 'blackbar_clean',
  }, 3200);
  assert.ok(r.layers.guidance_turn_card && r.layers.guidance_turn_card.visible);
  assert.ok(!r.layers.cluster_cid_lane || !r.layers.cluster_cid_lane.visible, 'cluster_cid_lane must hide when laneDisplayPosition=in_turn_card');
  assert.ok(r.layers.guidance_turn_card.rect.y + r.layers.guidance_turn_card.rect.h <= 106);

  // 4. tickTripBoomerangSmooth(nowMs): 30 FPS exponential smoothing converges and returns false
  const fxCalls = [];
  r._canUseEffectGpu = () => true;
  r.cr = {
    effect: (spec) => { fxCalls.push({ op: 'effect', spec }); return 99; },
    uniform: (ref, name, val) => { fxCalls.push({ op: 'uniform', ref, name, val }); },
    set: (ref, props) => { fxCalls.push({ op: 'set', ref, props }); },
    drop: () => {},
    close: () => {},
  };
  r._tripBoomerangGpu = null;
  r._tripBoomerangGpuFailed = false;
  r._tripSmooth = {
    active: true,
    rwRect: { x: 1244, y: 88, w: 536, h: 520 },
    targetFill: 1.0,
    targetRegen: 0.0,
    curFill: 0.0,
    curRegen: 0.0,
    theme: 'orange',
    hasInst: true,
    lastMs: 1000,
  };
  let keepGoing = r.tickTripBoomerangSmooth(1033);
  assert.strictEqual(keepGoing, true, 'first 33ms tick should still be smoothing');
  assert.ok(r._tripSmooth.curFill > 0.1 && r._tripSmooth.curFill < 0.9, `expected intermediate fill, got ${r._tripSmooth.curFill}`);
  let steps = 0;
  let now = 1033;
  while (keepGoing && steps < 60) {
    now += 33;
    keepGoing = r.tickTripBoomerangSmooth(now);
    steps++;
  }
  assert.strictEqual(keepGoing, false, 'trip smoothing must converge and return false');
  assert.strictEqual(r._tripSmooth.curFill, 1.0);
  r.close();

  // 5. cockpit_nav_bridge.js ensureChainRule keeps single existing rule even when not at position 0
  const bridgeMod = require(path.join(ROOT, 'tools', 'cockpit-fullview', 'files', 'cockpit_nav_bridge.js'));
  const origExecFile = cp.execFile;
  const nftCalls = [];
  cp.execFile = (bin, args, opts, cb) => {
    const done = typeof opts === 'function' ? opts : cb;
    nftCalls.push([bin].concat(args));
    if (args.indexOf('list') >= 0) {
      done(null, [
        'table ip filter {',
        '  chain input {',
        '    udp dport 67 accept # handle 10',
        '    udp dport 39123 accept comment "cockpit-nav-bridge" # handle 42',
        '  }',
        '}',
      ].join('\n'), '');
      return;
    }
    done(null, '', '');
  };
  try {
    let ruleStatus = '';
    bridgeMod.ensureChainRule('input', ['udp', 'dport', '39123', 'accept', 'comment', '"cockpit-nav-bridge"'], (err, st) => {
      assert.ifError(err);
      ruleStatus = st;
    });
    assert.strictEqual(ruleStatus, 'kept', 'existing single rule must be kept even when not at index 0');
    assert.strictEqual(nftCalls.filter((c) => c.indexOf('delete') >= 0 || c.indexOf('insert') >= 0).length, 0, 'must not delete/re-insert existing single rule');
  } finally {
    cp.execFile = origExecFile;
  }

  // 6. cid_vision_client.js keeps active junction when raw.laneEpoch changes
  const tmpShm = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-junc-epoch-'));
  try {
    const vc = new CidVisionClient({ shmDir: tmpShm });
    const jW = 32, jH = 28;
    const t0 = Date.now();
    fs.writeFileSync(path.join(tmpShm, 'junction.rgba'), Buffer.alloc(jW * jH * 4, 180));
    const stPath = path.join(tmpShm, 'state.json');
    const writeState = (rev, epoch) => {
      fs.writeFileSync(stPath, JSON.stringify({
        rev,
        laneEpoch: epoch,
        ts: t0 + rev * 50,
        grabberAlive: true,
        lane: { active: false },
        junction: { active: true, w: jW, h: jH, hash: 'jh1', roi: 'junction3d' },
      }));
      const t = new Date(t0 + rev * 100);
      fs.utimesSync(stPath, t, t);
    };
    vc.updateControl({ active: true, needJunction: true, laneEpoch: 10 }, t0);
    writeState(1, 10);
    const s1 = vc.pollState(t0 + 500);
    assert.strictEqual(s1.junction.active, true);
    writeState(2, 11);
    const s2 = vc.pollState(t0 + 900);
    assert.strictEqual(s2.junction.active, true, 'junction must stay active across laneEpoch bump');
    vc.shutdown();
  } finally {
    fs.rmSync(tmpShm, { recursive: true, force: true });
  }

  // 7. Higher iOS compatibility: when bridge SHM is missing or stale, NavTracker uses native CarPlay route/turn
  const tmpBridge = path.join(os.tmpdir(), 'cp-bridge-missing-' + Date.now() + '.json');
  const tmpStale = path.join(os.tmpdir(), 'cp-bridge-stale-' + Date.now() + '.json');
  try {
    fs.writeFileSync(tmpStale, JSON.stringify({
      rxWallMs: Date.now() - 60000,
      turn: { maneuver: 'RIGHT', road: 'Stale Rd', distMeters: 50 },
    }));
    for (const bp of [tmpBridge, tmpStale]) {
      const nt = new NavTracker({ bridgeShmPath: bp });
      const wallNow = Date.now();
      nt.feedField('carplay', 'projectedGuidanceActive', true, 1000);
      nt.feedField('guidance', 'guidingProvider', 'CAR_PLAY', 1000);
      nt.feedField('guidance', 'guidanceState', 'ACTIVE', 1000);
      nt.feedEvents({
        GuidanceEventListError: 'NO_ERROR',
        viewContent: [{ eventsInView: [{ intersection: { direction: 'LEFT', formattedDistance: { distance: '250', unit: 'METER' }, description: { elements: [{ text: 'Native Ave' }] } } }] }],
      }, 1000, 980);
      nt.feedField('guidance', 'conclusiveDart', { maneuver: { intersection: { direction: 'LEFT', formattedDistance: { distance: '250', unit: 'METER' }, description: { elements: [{ text: 'Native Ave' }] } } } }, 1000);
      nt.feedField('guidance', 'nextIntersection', { distance: { distance: '250', unit: 'METER' } }, 1000);
      const snap = nt.snapshot(wallNow, 1050, 480);
      assert.strictEqual(snap.routeActive, true, 'native route must remain active when bridge missing/stale');
      assert.ok(snap.show, 'native show must populate when bridge missing/stale');
      assert.strictEqual(snap.show.road, 'Native Ave');
      assert.notStrictEqual(snap.show.src, 'bridge', 'stale/missing bridge must never override native CarPlay');
    }
  } finally {
    try { fs.unlinkSync(tmpStale); } catch (e) {}
  }

  // 8. v0.10.13: instant fuel cap at 30.0 L/100km & avg line layer z-order above GPU boomerang bar
  const { EfficiencyTracker } = require(path.join(builtJsDir, 'efficiency.js'));
  const effCap = new EfficiencyTracker();
  const capped = effCap.update({ speedKmh: 10, rpm: 2200, engineOn: true, dmeFuelLh: 12.0 }, 1000);
  assert.strictEqual(capped.fuelLPer100km, 30.0, 'instant fuel must cap at 30.0 L/100km');
  assert.strictEqual(capped.fuelInstLPer100km, 30.0, 'fuelInstLPer100km must cap at 30.0 L/100km');

  const zEffects = [];
  const zImages = [];
  const rZ = new OverlayRenderer({ allowPanel: true, log: { info() {}, warn() {}, error() {}, debug() {} } });
  rZ.cr = {
    ready: true, targets: 'panel,hud', hostLayers: true, hostMask: true, renderState: true, texts: true, blocked: false,
    on() {},
    image(spec) { zImages.push(spec); return 10 + zImages.length; },
    effect(spec) { zEffects.push(spec); return 100 + zEffects.length; },
    uniform() {},
    set() {},
    pixels() { return true; },
    drop() {},
    close() {},
  };
  rZ.ready = true; rZ.connected = true; rZ.crRenderState = true;
  rZ.render({
    units: resolveUnits({ unitSystem: 'metric' }, {}),
    profile: { vehicleType: 'ice', isEv: false, mode: 'gas_warm', isCold: false },
    efficiency: { fuelLPer100km: 12.0, fuelBarLPer100km: 12.0, isDfco: false },
    telemetry: { speedKmh: 60, rpm: 2000, gear: 4, stage: 'D', avgFuelL100: 8.5, media: { active: false }, tpms: {} },
  }, { enabled: true, rightWidgetMode: 'trip' }, 2000);
  assert.strictEqual(zEffects.length, 1, 'trip GPU boomerang effect must be created');
  assert.strictEqual(zEffects[0].z, 11, 'GPU boomerang bar must sit at z=11 below rw_trip');
  const rwTripSpec = zImages.find((sp) => sp && sp.w === 432 && sp.h === 408);
  assert.ok(rwTripSpec && rwTripSpec.z === 12, 'rw_trip (avg line + ticks) must sit at z=12 above GPU boomerang bar');
  rZ.close();
}

async function main() {
  const tests = [
    testBuildCockpitProfileDisablesPodsOnly,
    testActivateAndDeactivateWithExistingLocalConf,
    testRepairAndRestoreStaleClusterRenderLocalConf,
    testActivateNoOpWhenWazeAbsent,
    testOverlayRendererFullviewMapHost,
    testClusterWidgetPlateToggles,
    testAppRequiresAndSchema2Catalog,
    testFullviewUpstreamPatcherAndExtraCatalog,
    testSimplifiedChineseLocaleAndPackage,
    testVisionCalibrationWebServer,
    testAmapOemLaneInjectorLogic,
    testProcessesSnapshotPrivacyAndPacking,
    testExportLifecycleAndHotspotSelection,
    testC047BootForensicsPrivacyAndBudget,
    testV01011Customizations
  ];
  for (const fn of tests) {
    await fn();
    console.log(`PASS ${fn.name}`);
  }
  console.log(`All ${tests.length} fullview companion & Schema 2 catalog tests passed.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
