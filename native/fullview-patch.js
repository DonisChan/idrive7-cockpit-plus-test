#!/usr/bin/env node
/**
 * Applies deterministic FullView (1632x720) & Cockpit+ ecosystem patches to pinned
 * upstream open-source trees (`robertnisipeanu/idrive-apps`)
 * during cloud CI/Release builds so the repository stays compact (<100 files) while
 * compiling authentic GPL-3.0 / MPL-2.0 native MGU binaries.
 *
 * Usage:
 *   node native/fullview-patch.js --idrive-apps <dir>
 */
'use strict';

const fs = require('fs');
const path = require('path');

const UPSTREAM_PINS = {
  idriveAppsRepo: 'robertnisipeanu/idrive-apps',
  idriveAppsCommit: '2cafdd61153b2b285aa34c2ba6c79347f2b53926',
  clusterRenderVersion: '2.9.14',
  wazeOnClusterVersion: '2.9.15',
  robertnWazeAppVersion: '0.7.1'
};

function replaceExactOrThrow(text, target, replacement, label) {
  if (text.indexOf(target) === -1) {
    throw new Error('fullview-patch: expected snippet not found in ' + label);
  }
  return text.split(target).join(replacement);
}

function setIniLine(text, key, newValue) {
  const re = new RegExp('^(' + key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*=).*$', 'm');
  if (!re.test(text)) {
    throw new Error('fullview-patch: INI key not found: ' + key);
  }
  return text.replace(re, '$1 ' + newValue);
}

function patchMapGeometry(crDir) {
  const hPath = path.join(crDir, 'kit', 'map_geometry.h');
  const cppPath = path.join(crDir, 'kit', 'map_geometry.cpp');

  let hText = fs.readFileSync(hPath, 'utf8');
  if (hText.indexOf('kMaxMapTexWidth') === -1) {
    hText = replaceExactOrThrow(
      hText,
      'constexpr uint32_t kMapAreaHeight = 480;',
      'constexpr uint32_t kMapAreaHeight = 480;\nconstexpr uint32_t kMaxMapTexWidth = 1632;\nconstexpr uint32_t kMaxMapTexHeight = 720;',
      'kit/map_geometry.h'
    );
    fs.writeFileSync(hPath, hText, 'utf8');
  }

  let cppText = fs.readFileSync(cppPath, 'utf8');
  if (cppText.indexOf('kMaxMapTexWidth') === -1) {
    cppText = replaceExactOrThrow(
      cppText,
      'if (tex_w > kMapAreaWidth || tex_h > kMapAreaHeight)\n        return "texture larger than the 1088x480 map area";',
      'if (tex_w > kMaxMapTexWidth || tex_h > kMaxMapTexHeight)\n        return "texture larger than 1632x720";',
      'kit/map_geometry.cpp'
    );
    fs.writeFileSync(cppPath, cppText, 'utf8');
  }
}

const MASK_VIDEO_SHADERS_CPP = [
  'const char *const kMaskAtlasFragmentShader = R"(#version 100',
  'precision highp float;',
  'uniform sampler2D u_image;',
  'uniform vec2 u_size;',
  'uniform float u_opacity;',
  'uniform vec4 u_mask;',
  'uniform vec3 u_mask_sz;',
  'varying vec2 v_uv;',
  'float smin_m(float a, float b, float k) {',
  '    float h = clamp(0.5 + 0.5 * (b - a) / k, 0.0, 1.0);',
  '    return mix(b, a, h) - k * h * (1.0 - h);',
  '}',
  'void main() {',
  '    vec2 l = v_uv * u_size;',
  '    float th = u_size.y * 1.5;',
  '    vec2 c = clamp(vec2(l.x * 0.5 + 0.25, l.y * 0.5), vec2(0.5), u_size * 0.5 - 0.5);',
  '    float y = texture2D(u_image, vec2(v_uv.x, clamp(l.y, 0.5, u_size.y - 0.5) / th)).r;',
  '    float u = texture2D(u_image, vec2(c.x / u_size.x, (u_size.y + c.y) / th)).r - 128.0 / 255.0;',
  '    float v = texture2D(u_image, vec2((u_size.x * 0.5 + c.x) / u_size.x, (u_size.y + c.y) / th)).r - 128.0 / 255.0;',
  '    vec3 rgb = vec3(y + 1.402 * v, y - 0.344136 * u - 0.714136 * v, y + 1.772 * u);',
  '    float ma = 1.0;',
  '    if (u_mask.x > 0.5) {',
  '        float wx = u_mask.z + v_uv.x * u_mask_sz.x;',
  '        float wy = u_mask.w + v_uv.y * u_mask_sz.y;',
  '        float ax = abs(wx - 960.0);',
  '        float fPx = clamp(u_mask.y > 1.0 ? u_mask.y : 52.0, 20.0, 160.0);',
  '        if (u_mask.x < 1.5 || u_mask.x > 2.5) {',
  '            bool tightTicks = (u_mask.x > 2.5);',
  '            if (!tightTicks && ax < 620.0 - fPx * 1.4 && wy > 112.0 + fPx * 1.2 && wy < 598.0 - fPx) {',
  '                ma = 1.0;',
  '            } else {',
  '                float halfW;',
  '                float invSec;',
  '                if (wy <= 360.0) {',
  '                    float u = clamp((360.0 - wy) * (1.0 / 237.0), 0.0, 1.4);',
  '                    halfW = 808.0 + u * (-42.11 + u * (-230.84 + u * (172.68 - 157.64 * u)));',
  '                    invSec = clamp(0.9935 + u * (-0.4654 - 0.1617 * u), 0.25, 1.0);',
  '                } else {',
  '                    float v = clamp((wy - 360.0) * (1.0 / 239.0), 0.0, 1.4);',
  '                    halfW = 808.0 + v * (-30.44 + v * (-144.06 + 18.44 * v));',
  '                    invSec = clamp(1.0045 + v * (-0.3488 + 0.0061 * v), 0.60, 1.0);',
  '                }',
  '                float sdSide = (ax - halfW) * invSec;',
  '                float tTop = clamp(ax * (1.0 / 560.0), 0.0, 1.4);',
  '                float topY = 86.0 + 26.0 * tTop * tTop;',
  '                if (tightTicks) topY = 96.0 + 18.0 * tTop * tTop;',
  '                float sdTop = topY - wy;',
  '                float tBot = clamp(ax * (1.0 / 560.0), 0.0, 1.0);',
  '                float botY = 606.0 - 8.0 * tBot * tBot;',
  '                if (tightTicks) botY = 602.0 - 6.0 * tBot * tBot;',
  '                float sdBot = wy - botY;',
  '                float luma = dot(rgb, vec3(0.299, 0.587, 0.114));',
  '                float dayBoost = smoothstep(0.60, 0.90, luma);',
  '                float fTight = clamp(u_mask.y > 1.0 ? u_mask.y : 26.0, 18.0, 64.0);',
  '                float fSide = tightTicks ? (fTight * (1.0 + 0.18 * dayBoost)) : (fPx * (1.0 + 0.35 * dayBoost));',
  '                float fTop = tightTicks ? 36.0 : clamp(fPx * (0.85 + 0.25 * dayBoost), 24.0, 92.0);',
  '                float fBot = tightTicks ? 38.0 : clamp(fPx * 0.85, 28.0, 64.0);',
  '                float nd = -smin_m(-(sdSide / fSide), -(sdTop / fTop), 0.45);',
  '                nd = -smin_m(-nd, -(sdBot / fBot), 0.45);',
  '                float tFade = 1.0 - smoothstep(-1.0, 0.0, nd);',
  '                float aPct = clamp(u_mask_sz.z >= 1.0 ? u_mask_sz.z : 50.0, 1.0, 100.0) * 0.01;',
  '                float gamma = aPct <= 0.5 ? mix(5.0, 1.0, clamp((aPct - 0.01) / 0.49, 0.0, 1.0)) : mix(1.0, 0.22, clamp((aPct - 0.50) * 2.0, 0.0, 1.0));',
  '                ma = (tFade <= 0.001) ? 0.0 : ((tFade >= 0.999) ? 1.0 : pow(tFade, gamma));',
  '                ma = ma * (1.0 - (tightTicks ? 0.18 : 0.35) * dayBoost * (1.0 - ma));',
  '            }',
  '        } else {',
  '            float dy = (wy - 360.0) / 248.0;',
  '            float sdTop = 112.0 - wy;',
  '            float sdBot = wy - 608.0;',
  '            float fC = clamp(fPx * 0.85, 24.0, 88.0);',
  '            float aDy = sqrt(dy * dy + 0.025);',
  '            float halfW = 560.0 - 220.0 * aDy;',
  '            float dHalf = (-220.0 * (dy / aDy)) / 248.0;',
  '            float sdSide = (ax - halfW) / sqrt(1.0 + dHalf * dHalf);',
  '            float sd = -smin_m(-sdSide, -sdTop, 30.0);',
  '            sd = -smin_m(-sd, -sdBot, 30.0);',
  '            ma = 1.0 - smoothstep(-fC, 0.0, sd);',
  '        }',
  '        if (ma <= 0.002) discard;',
  '    }',
  '    gl_FragColor = vec4(clamp(rgb, 0.0, 1.0), u_opacity * ma);',
  '})";',
  ''
].join('\n') + `
static const char *const kFullviewMapLookup = R"(
uniform float u_indexed;
vec2 map_block(vec2 blk) {
    if (u_indexed < 0.5) return blk;
    vec2 grid = u_size * 0.25;
    float x = mod(blk.y, 4.0) * (grid.x * 0.5) + floor(blk.x * 0.5);
    vec2 uv = (vec2(x, floor(blk.y * 0.25)) + 0.5) / vec2(grid.x * 2.0, grid.y);
    vec4 ids = texture2D(u_image, uv);
    vec2 id = mod(blk.x, 2.0) < 0.5 ? ids.rg : ids.ba;
    float ix = byte_of(id.x) + 256.0 * byte_of(id.y);
    float row = floor((ix + 0.5) / grid.x);
    return vec2(ix - row * grid.x, grid.y * 0.25 + row);
}
)";

std::string fullview_map_block_shader()
{
    return std::string(R"(#version 100
precision highp float;
uniform sampler2D u_image;
uniform vec2 u_size;
uniform float u_opacity;
varying vec2 v_uv;
float byte_of(float s) { return floor(s * 255.0 + 0.5); }
vec3 rgb565(float lo, float hi) {
    float v = hi * 256.0 + lo;
    float r = floor(v / 2048.0);
    float g = floor(mod(v, 2048.0) / 32.0);
    float b = mod(v, 32.0);
    return vec3(r / 31.0, g / 63.0, b / 31.0);
}
)") + kFullviewMapLookup + R"(
void main() {
    vec2 p = clamp(floor(v_uv * u_size), vec2(0.0), u_size - 1.0);
    vec2 blk = floor(p * 0.25);
    vec2 q = p - blk * 4.0;
    blk = map_block(blk);
    vec2 inv_tex = vec2(2.0, 4.0) / u_size;
    float ty = (blk.y + 0.5) * inv_tex.y;
    vec4 e = texture2D(u_image, vec2((blk.x * 2.0 + 0.5) * inv_tex.x, ty));
    vec4 s = texture2D(u_image, vec2((blk.x * 2.0 + 1.5) * inv_tex.x, ty));
    vec3 c0 = rgb565(byte_of(e.r), byte_of(e.g));
    vec3 c1 = rgb565(byte_of(e.b), byte_of(e.a));
    float row = byte_of(q.y < 1.0 ? s.r : q.y < 2.0 ? s.g : q.y < 3.0 ? s.b : s.a);
    float div = q.x < 1.0 ? 1.0 : q.x < 2.0 ? 4.0 : q.x < 3.0 ? 16.0 : 64.0;
    float sel = mod(floor(row / div), 4.0);
    vec3 c = sel < 0.5 ? c0 : sel < 1.5 ? c1 : sel < 2.5 ? (2.0 * c0 + c1) / 3.0 : (c0 + 2.0 * c1) / 3.0;
    gl_FragColor = vec4(c, u_opacity);
})";
}

std::string mask_block_shader(bool indexed)
{
    return std::string(R"(#version 100
precision highp float;
uniform sampler2D u_image;
uniform vec2 u_size;
uniform float u_opacity;
uniform vec4 u_mask;
uniform vec3 u_mask_sz;
varying vec2 v_uv;
float byte_of(float s) { return floor(s * 255.0 + 0.5); }
float smin_m(float a, float b, float k) {
    float h = clamp(0.5 + 0.5 * (b - a) / k, 0.0, 1.0);
    return mix(b, a, h) - k * h * (1.0 - h);
}
vec3 rgb565(float lo, float hi) {
    float v = hi * 256.0 + lo;
    float r = floor(v / 2048.0);
    float g = floor(mod(v, 2048.0) / 32.0);
    float b = mod(v, 32.0);
    return vec3(r / 31.0, g / 63.0, b / 31.0);
}
)") + (indexed ? kFullviewMapLookup : "vec2 map_block(vec2 b) { return b; }") + R"(
void main() {
    vec2 p = clamp(floor(v_uv * u_size), vec2(0.0), u_size - 1.0);
    vec2 blk = floor(p * 0.25);
    vec2 q = p - blk * 4.0;
    blk = map_block(blk);
    vec2 inv_tex = vec2(2.0, 4.0) / u_size;
    float ty = (blk.y + 0.5) * inv_tex.y;
    vec4 e = texture2D(u_image, vec2((blk.x * 2.0 + 0.5) * inv_tex.x, ty));
    vec4 s = texture2D(u_image, vec2((blk.x * 2.0 + 1.5) * inv_tex.x, ty));
    vec3 c0 = rgb565(byte_of(e.r), byte_of(e.g));
    vec3 c1 = rgb565(byte_of(e.b), byte_of(e.a));
    float row = byte_of(q.y < 1.0 ? s.r : q.y < 2.0 ? s.g : q.y < 3.0 ? s.b : s.a);
    float div = q.x < 1.0 ? 1.0 : q.x < 2.0 ? 4.0 : q.x < 3.0 ? 16.0 : 64.0;
    float sel = mod(floor(row / div), 4.0);
    vec3 c = sel < 0.5 ? c0 : sel < 1.5 ? c1 : sel < 2.5 ? (2.0 * c0 + c1) / 3.0 : (c0 + 2.0 * c1) / 3.0;
    float ma = 1.0;
    if (u_mask.x > 0.5) {
        float wx = u_mask.z + v_uv.x * u_mask_sz.x;
        float wy = u_mask.w + v_uv.y * u_mask_sz.y;
        float ax = abs(wx - 960.0);
        float fPx = clamp(u_mask.y > 1.0 ? u_mask.y : 52.0, 20.0, 160.0);
        if (u_mask.x < 1.5 || u_mask.x > 2.5) {
            bool tightTicks = (u_mask.x > 2.5);
            if (!tightTicks && ax < 620.0 - fPx * 1.4 && wy > 112.0 + fPx * 1.2 && wy < 598.0 - fPx) {
                ma = 1.0;
            } else {
                float halfW;
                float invSec;
                if (wy <= 360.0) {
                    float u = clamp((360.0 - wy) * (1.0 / 237.0), 0.0, 1.4);
                    halfW = 808.0 + u * (-42.11 + u * (-230.84 + u * (172.68 - 157.64 * u)));
                    invSec = clamp(0.9935 + u * (-0.4654 - 0.1617 * u), 0.25, 1.0);
                } else {
                    float v = clamp((wy - 360.0) * (1.0 / 239.0), 0.0, 1.4);
                    halfW = 808.0 + v * (-30.44 + v * (-144.06 + 18.44 * v));
                    invSec = clamp(1.0045 + v * (-0.3488 + 0.0061 * v), 0.60, 1.0);
                }
                float sdSide = (ax - halfW) * invSec;
                float tTop = clamp(ax * (1.0 / 560.0), 0.0, 1.4);
                float topY = 86.0 + 26.0 * tTop * tTop;
                if (tightTicks) topY = 96.0 + 18.0 * tTop * tTop;
                float sdTop = topY - wy;
                float tBot = clamp(ax * (1.0 / 560.0), 0.0, 1.0);
                float botY = 606.0 - 8.0 * tBot * tBot;
                if (tightTicks) botY = 602.0 - 6.0 * tBot * tBot;
                float sdBot = wy - botY;
                float luma = dot(c, vec3(0.299, 0.587, 0.114));
                float dayBoost = smoothstep(0.60, 0.90, luma);
                float fTight = clamp(u_mask.y > 1.0 ? u_mask.y : 26.0, 18.0, 64.0);
                float fSide = tightTicks ? (fTight * (1.0 + 0.18 * dayBoost)) : (fPx * (1.0 + 0.35 * dayBoost));
                float fTop = tightTicks ? 36.0 : clamp(fPx * (0.85 + 0.25 * dayBoost), 24.0, 92.0);
                float fBot = tightTicks ? 38.0 : clamp(fPx * 0.85, 28.0, 64.0);
                float nd = -smin_m(-(sdSide / fSide), -(sdTop / fTop), 0.45);
                nd = -smin_m(-nd, -(sdBot / fBot), 0.45);
                float tFade = 1.0 - smoothstep(-1.0, 0.0, nd);
                float aPct = clamp(u_mask_sz.z >= 1.0 ? u_mask_sz.z : 50.0, 1.0, 100.0) * 0.01;
                float gamma = aPct <= 0.5 ? mix(5.0, 1.0, clamp((aPct - 0.01) / 0.49, 0.0, 1.0)) : mix(1.0, 0.22, clamp((aPct - 0.50) * 2.0, 0.0, 1.0));
                ma = (tFade <= 0.001) ? 0.0 : ((tFade >= 0.999) ? 1.0 : pow(tFade, gamma));
                ma = ma * (1.0 - (tightTicks ? 0.18 : 0.35) * dayBoost * (1.0 - ma));
            }
        } else {
            float dy = (wy - 360.0) / 248.0;
            float sdTop = 112.0 - wy;
            float sdBot = wy - 608.0;
            float fC = clamp(fPx * 0.85, 24.0, 88.0);
            float aDy = sqrt(dy * dy + 0.025);
            float halfW = 560.0 - 220.0 * aDy;
            float dHalf = (-220.0 * (dy / aDy)) / 248.0;
            float sdSide = (ax - halfW) / sqrt(1.0 + dHalf * dHalf);
            float sd = -smin_m(-sdSide, -sdTop, 30.0);
            sd = -smin_m(-sd, -sdBot, 30.0);
            ma = 1.0 - smoothstep(-fC, 0.0, sd);
        }
        if (ma <= 0.002) discard;
    }
    gl_FragColor = vec4(c, u_opacity * ma);
})";
}
`;

function patchFullviewMapUpload(crDir) {
  // Generalize upstream #385 MapUpload (block dictionary deduplication + bank-to-bank delta)
  // to support both 1088x480 and 1632x720 (408x180 blocks = 45 index rows + 135 dict rows = 55,080 < 65,535),
  // while keeping kit/block_pack.cpp 100% untouched so upstream TraceGpu golden shader hashes match byte-for-byte!

  // 1. src/map_upload.h: parameterized MapUpload(w, h) keeping 1088x480 static constants intact
  const muhPath = path.join(crDir, 'src', 'map_upload.h');
  if (fs.existsSync(muhPath)) {
    let muh = fs.readFileSync(muhPath, 'utf8');
    if (muh.indexOf('frame_bytes(') === -1) {
      muh = replaceExactOrThrow(
        muh,
        '    static constexpr size_t kBytes = 120 * kRow;',
        [
          '    static constexpr size_t kBytes = 120 * kRow;',
          '    static size_t frame_bytes(uint32_t w, uint32_t h) { return (size_t)(w / 2) * (h / 4) * 4; }',
          '    static size_t table_size(uint32_t w, uint32_t h) { return frame_bytes(w, h) > kBytes ? 131072u : kTable; }',
          '    explicit MapUpload(uint32_t w = 1088, uint32_t h = 480);'
        ].join('\n'),
        'src/map_upload.h ctor'
      );
      muh = replaceExactOrThrow(
        muh,
        '    size_t encode(const Bytes &blocks, size_t limit);',
        [
          '    uint32_t cols_, rows_, tex_w_;',
          '    size_t row_bytes_, idx_bytes_, total_bytes_, table_size_;',
          '    size_t encode(const Bytes &blocks, size_t limit);'
        ].join('\n'),
        'src/map_upload.h members'
      );
      fs.writeFileSync(muhPath, muh, 'utf8');
    }
  }

  // 3. src/map_upload.cpp: generalized encode(), changes(), plan() for both 1088x480 and 1632x720
  const mucPath = path.join(crDir, 'src', 'map_upload.cpp');
  if (fs.existsSync(mucPath)) {
    let muc = fs.readFileSync(mucPath, 'utf8');
    if (muc.indexOf('MapUpload::MapUpload(') === -1) {
      muc = replaceExactOrThrow(
        muc,
        [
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
        ].join('\n'),
        [
          'MapUpload::MapUpload(uint32_t w, uint32_t h)',
          '    : cols_(w / 4), rows_(h / 4), tex_w_(w / 2), row_bytes_((size_t)tex_w_ * 4),',
          '      idx_bytes_((size_t)(rows_ / 4) * row_bytes_), total_bytes_((size_t)rows_ * row_bytes_),',
          '      table_size_(table_size(w, h)) {}',
          '',
          'size_t MapUpload::encode(const Bytes &blocks, size_t limit)',
          '{',
          '    dictionary_.resize(total_bytes_);',
          '    lookup_.assign(table_size_, 0);',
          '    const uint32_t mask = (uint32_t)(table_size_ - 1);',
          '    const unsigned shift = table_size_ == 131072u ? 47u : 48u;',
          '    size_t end = idx_bytes_;',
          '    for (size_t i = 0; i < total_bytes_; i += 8) {',
          '        uint64_t key;',
          '        std::memcpy(&key, &blocks[i], 8);',
          '        uint32_t pos = (uint32_t)(((key ^ (key >> 31)) * 11400714819323198485ull) >> shift) & mask;',
          '        unsigned probes = 0;',
          '        while (lookup_[pos] && std::memcmp(&dictionary_[idx_bytes_ + (size_t)(lookup_[pos] - 1) * 8], &blocks[i], 8)) {',
          '            if (++probes == 32)',
          '                return 0;',
          '            pos = (pos + 1u) & mask;',
          '        }',
          '        if (!lookup_[pos]) {',
          '            if (end + 8 > limit)',
          '                return 0;',
          '            lookup_[pos] = (uint16_t)((end - idx_bytes_) / 8 + 1);',
          '            std::memcpy(&dictionary_[end], &blocks[i], 8);',
          '            end += 8;',
          '        }',
          '        const unsigned id = lookup_[pos] - 1;',
          '        dictionary_[i / 4] = (uint8_t)id;',
          '        dictionary_[i / 4 + 1] = (uint8_t)(id >> 8);',
          '    }',
          '    const size_t padded = (end + row_bytes_ - 1) / row_bytes_ * row_bytes_;',
          '    std::fill(dictionary_.begin() + end, dictionary_.begin() + padded, 0);',
          '    return padded;',
          '}',
          '',
          '// A partial write addresses 8-byte blocks in the destination bank. An',
          '// indexed image can use a shorter prefix than its predecessor.',
          'static UploadPlan changes(const MapUpload::Bytes &before, const MapUpload::Bytes &after, size_t bytes,',
          '                          uint32_t cols, uint32_t tex_w, size_t row_bytes)',
          '{',
          '    const uint32_t rows = (uint32_t)(bytes / row_bytes);',
          '    if (before.size() >= bytes) {',
          '        for (unsigned tile : {4u, 8u, 16u, 32u}) {',
          '            crk::UploadPlanner planner(cols, rows, 8, tile, tile);',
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
          '    p.rects.push_back({0, 0, tex_w, rows});',
          '    return p;',
          '}',
          '',
          'UploadPlan MapUpload::plan(Bytes &blocks, unsigned bank, bool index)',
          '{',
          '    Bank &dst = banks_[bank];',
          '    UploadPlan p = changes(dst.bytes, blocks, total_bytes_, cols_, tex_w_, row_bytes_);',
          '    const size_t cost = p.bytes + kRectCost * p.rects.size();',
          '    const size_t limit = std::min(cost - cost / 16, total_bytes_ - row_bytes_);',
          '    const size_t n = index && limit > idx_bytes_ ? encode(blocks, limit) : 0;',
          '    dst.indexed = n && n <= limit;',
          '    if (dst.indexed) {',
          '        p = changes(dst.bytes, dictionary_, n, cols_, tex_w_, row_bytes_);'
        ].join('\n'),
        'src/map_upload.cpp'
      );
      fs.writeFileSync(mucPath, muc, 'utf8');
    }
  }

  // 4. src/video_layer.h: enable map_banks() for both 1088x480 and 1632x720
  const vlHPath = path.join(crDir, 'src', 'video_layer.h');
  let vlH = fs.readFileSync(vlHPath, 'utf8');
  if (vlH.indexOf('p_.w == 1632 && p_.h == 720') === -1 && vlH.indexOf('map_banks()') !== -1) {
    vlH = replaceExactOrThrow(
      vlH,
      '    bool map_banks() const { return p_.map_updates && p_.w == 1088 && p_.h == 480; }',
      '    bool map_banks() const { return p_.map_updates && p_.pan_blocks && !p_.always_packed && ((p_.w == 1088 && p_.h == 480) || (p_.w == 1632 && p_.h == 720)); }',
      'src/video_layer.h map_banks'
    );
    fs.writeFileSync(vlHPath, vlH, 'utf8');
  }

  // 5. src/video_layer.cpp: pass (p.w, p.h) to map_ and dynamic block_texels_w(p_.w) to write_rects
  const vlCPath = path.join(crDir, 'src', 'video_layer.cpp');
  let vlC = fs.readFileSync(vlCPath, 'utf8');
  if (vlC.indexOf('map_(p.w, p.h)') === -1 && vlC.indexOf('dictionary_(dictionary)') !== -1) {
    vlC = replaceExactOrThrow(
      vlC,
      'dictionary_(dictionary)',
      'dictionary_(dictionary), map_(p.w, p.h)',
      'src/video_layer.cpp map_ init'
    );
    vlC = replaceExactOrThrow(
      vlC,
      'map_.pixels(staged_.next_bank).data(), 544, 4, plan.rects,',
      'map_.pixels(staged_.next_bank).data(), crk::block_texels_w(p_.w), 4, plan.rects,',
      'src/video_layer.cpp write_rects stride'
    );
    fs.writeFileSync(vlCPath, vlC, 'utf8');
  }

  // 5. src/service.cpp: raise daemon pixel_bytes cap 16 MiB -> 24 MiB (leaving CompositorLimits default 16 MiB intact for upstream unit tests)
  const svcPath = path.join(crDir, 'src', 'service.cpp');
  if (fs.existsSync(svcPath)) {
    let svc = fs.readFileSync(svcPath, 'utf8');
    if (svc.indexOf('lim.pixel_bytes = 24u << 20;') === -1 && svc.indexOf('new Compositor(gpu, &slots_, budget, cfg_.upload_burst_ms)') !== -1) {
      svc = replaceExactOrThrow(
        svc,
        '    comp_.reset(new Compositor(gpu, &slots_, budget, cfg_.upload_burst_ms));',
        '    CompositorLimits lim;\n    lim.pixel_bytes = 24u << 20;\n    comp_.reset(new Compositor(gpu, &slots_, budget, cfg_.upload_burst_ms, lim));',
        'src/service.cpp pixel_bytes'
      );
      fs.writeFileSync(svcPath, svc, 'utf8');
    }
  }

  // 6. src/compositor.h: add dedicated fv_map_fx_ for 1632x720 dictionary shader
  const compHPath = path.join(crDir, 'src', 'compositor.h');
  let compH = fs.readFileSync(compHPath, 'utf8');
  if (compH.indexOf('fv_map_fx_') === -1 && compH.indexOf('int map_fx_ = 0;') !== -1) {
    compH = replaceExactOrThrow(
      compH,
      '    int map_fx_ = 0;\n    bool map_tried_ = false;',
      '    int map_fx_ = 0;\n    bool map_tried_ = false;\n    int fv_map_fx_ = 0;\n    bool fv_map_tried_ = false;',
      'src/compositor.h fv_map_fx'
    );
    fs.writeFileSync(compHPath, compH, 'utf8');
  }

  // 7. src/compositor.cpp: admit MapUpload for both 1088x480 (untouched upstream shaders) and 1632x720 (fv_map_fx_)
  const compCPath = path.join(crDir, 'src', 'compositor.cpp');
  let compC = fs.readFileSync(compCPath, 'utf8');
  if (compC.indexOf('MapUpload::frame_bytes(') === -1 && compC.indexOf('MapUpload::kBytes') !== -1) {
    compC = replaceExactOrThrow(
      compC,
      '    if (map_fx_) gpu_->drop_effect(map_fx_);',
      '    if (map_fx_) gpu_->drop_effect(map_fx_);\n    if (fv_map_fx_) gpu_->drop_effect(fv_map_fx_);',
      'src/compositor.cpp dtor fv_map_fx'
    );
    compC = replaceExactOrThrow(
      compC,
      [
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
        '                                 vp, now_ms, indexed));'
      ].join('\n'),
      [
        '    const bool is_fv = (vp.w == 1632 && vp.h == 720);',
        '    const bool map = vp.map_updates && pan && !packed_only && ((vp.w == 1088 && vp.h == 480) || is_fv);',
        '    const size_t bytes = atlas * (packed_only ? 3 : 4) + (pan ? crk::block_bytes(vp.w, vp.h) : 0) +',
        '                         (map ? 3 * MapUpload::frame_bytes(vp.w, vp.h) + 2 * MapUpload::table_size(vp.w, vp.h) : 0);',
        '    const uint32_t id = admit(owner, target, (int64_t)bytes + (int64_t)composites - (int64_t)now_composites, err);',
        '    if (!id)',
        '        return 0;',
        '    Entry &e = layers_[id];',
        '    if (map && !is_fv && !map_tried_) {',
        '        map_tried_ = true;',
        '        std::string why;',
        '        map_fx_ = gpu_->effect(kQuadVertexShader, crk::map_block_shader().c_str(), &why);',
        '        if (map_fx_)',
        '            edge_fx_[2] = gpu_->effect(kQuadVertexShader, edge_block_shader(true).c_str(), &why);',
        '        if (!edge_fx_[2])',
        '            log_warn("map dictionary unavailable: %s", why.c_str());',
        '    }',
        '    if (map && is_fv && !fv_map_tried_) {',
        '        fv_map_tried_ = true;',
        '        std::string why;',
        '        if (!(fv_map_fx_ = gpu_->effect(kQuadVertexShader, fullview_map_block_shader().c_str(), &why)))',
        '            log_warn("fullview map dictionary unavailable: %s", why.c_str());',
        '    }',
        '    const bool indexed = map && (is_fv ? (fv_map_fx_ != 0) : (map_fx_ != 0 && edge_fx_[2] != 0));',
        '    const int blk_fx = indexed ? (is_fv ? fv_map_fx_ : map_fx_) : block_fx_;',
        '    e.layer.reset(new VideoLayer(id, target, ++seq_, pacer_for(target), atlas_fx_, blk_fx,',
        '                                 vp, now_ms, indexed));'
      ].join('\n'),
      'src/compositor.cpp add_video map'
    );
    fs.writeFileSync(compCPath, compC, 'utf8');
  }
}

function patchHostVideoMask(crDir) {
  // Keep kit/yuv_atlas.cpp and kit/block_pack.cpp 100% untouched so upstream TraceGpu
  // golden shader/call hashes match byte-for-byte; lazily compile dedicated mask shaders
  // only when a host requests mask_mode > 0 (matching Compositor::edge_effects()).

  // 1. src/video_layer.h: mask_mode & mask_feather + dedicated mask shaders + set_mask()
  const vlHPath = path.join(crDir, 'src', 'video_layer.h');
  let vlH = fs.readFileSync(vlHPath, 'utf8');
  if (vlH.indexOf('kMaskAtlasFragmentShader') === -1) {
    vlH = replaceExactOrThrow(
      vlH,
      [
        'struct VideoEdge {',
        '    uint32_t top = 0, bottom = 0, fade = 0, dim = 0, blur = 0;',
        '    bool on() const { return top || bottom; }',
        '    bool operator==(const VideoEdge &o) const',
        '    {',
        '        return top == o.top && bottom == o.bottom && fade == o.fade && dim == o.dim && blur == o.blur;',
        '    }',
        '    bool operator!=(const VideoEdge &o) const { return !(*this == o); }',
        '};'
      ].join('\n'),
      [
        'struct VideoEdge {',
        '    uint32_t top = 0, bottom = 0, fade = 0, dim = 0, blur = 0, mask_mode = 0, mask_feather = 52, mask_alpha = 50;',
        '    bool on() const { return top || bottom; }',
        '    bool has_mask() const { return mask_mode > 0; }',
        '    bool any() const { return on() || has_mask(); }',
        '    bool operator==(const VideoEdge &o) const',
        '    {',
        '        return top == o.top && bottom == o.bottom && fade == o.fade && dim == o.dim && blur == o.blur &&',
        '               mask_mode == o.mask_mode && mask_feather == o.mask_feather && mask_alpha == o.mask_alpha;',
        '    }',
        '    bool operator!=(const VideoEdge &o) const { return !(*this == o); }',
        '};'
      ].join('\n'),
      'src/video_layer.h VideoEdge'
    );
    vlH = replaceExactOrThrow(
      vlH,
      'extern const char *const kEdgeAtlasFragmentShader;\nstd::string edge_block_shader(bool indexed);',
      'extern const char *const kEdgeAtlasFragmentShader;\nstd::string edge_block_shader(bool indexed);\nextern const char *const kMaskAtlasFragmentShader;\nstd::string fullview_map_block_shader();\nstd::string mask_block_shader(bool indexed);',
      'src/video_layer.h mask shader decls'
    );
    vlH = replaceExactOrThrow(
      vlH,
      'bool set_edge(const VideoEdge &e, int atlas_effect, int block_effect);',
      'bool set_edge(const VideoEdge &e, int atlas_effect, int block_effect, int mask_atlas = 0, int mask_block = 0);',
      'src/video_layer.h set_edge decl'
    );
    vlH = replaceExactOrThrow(
      vlH,
      '    void make_edge_quads();\n    void drop_edge_quads();',
      '    void make_edge_quads();\n    void drop_edge_quads();\n    int mask_fx_[2] = {0, 0};\n    bool masked_quads_ = false;\n    void set_mask();',
      'src/video_layer.h set_mask'
    );
    fs.writeFileSync(vlHPath, vlH, 'utf8');
  }

  // 2. src/video_layer.cpp: define mask shaders, swap quads lazily on mask_mode > 0, skip occlude() when masked
  const vlCppPath = path.join(crDir, 'src', 'video_layer.cpp');
  let vlCpp = fs.readFileSync(vlCppPath, 'utf8');
  if (vlCpp.indexOf('kMaskAtlasFragmentShader') === -1) {
    vlCpp = replaceExactOrThrow(
      vlCpp,
      'VideoLayer::VideoLayer(uint32_t id, int target, uint64_t seq, crk::UploadPacer &pacer, int atlas_effect,',
      MASK_VIDEO_SHADERS_CPP + '\nVideoLayer::VideoLayer(uint32_t id, int target, uint64_t seq, crk::UploadPacer &pacer, int atlas_effect,',
      'src/video_layer.cpp mask shaders'
    );
    vlCpp = replaceExactOrThrow(
      vlCpp,
      'if (g_ && s.drawn && opaque_ && s.opacity * s.fade >= 1.0f && !s.turned)',
      'if (g_ && s.drawn && opaque_ && s.opacity * s.fade >= 1.0f && !s.turned && !edge_.has_mask())',
      'src/video_layer.cpp occlude'
    );
    vlCpp = replaceExactOrThrow(
      vlCpp,
      [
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
        '}'
      ].join('\n'),
      [
        'bool VideoLayer::make_atlas_quads(Graph *g)',
        '{',
        '    const Rect r = drawn_params().rect;',
        '    const float size[2] = {(float)p_.w, (float)p_.h}, zero = 0.0f;',
        '    const bool masked = edge_.has_mask() && mask_fx_[0] && (!p_.pan_blocks || mask_fx_[1]);',
        '    atlas_quad_ = g->quad(masked ? mask_fx_[0] : atlas_effect_, r);',
        '    bool ok = atlas_quad_ && g->turn(atlas_quad_, drawn_params().turn()) && g->texture(atlas_quad_, "u_image", atlas_buf_) &&',
        '              g->uniform(atlas_quad_, "u_size", size, 2) && g->uniform(atlas_quad_, "u_opacity", &zero, 1) &&',
        '              g->show(atlas_quad_, false) && g->order(atlas_quad_, order_);',
        '    if (ok && masked) {',
        '        const float mask[4] = {(float)edge_.mask_mode, (float)edge_.mask_feather, (float)r.x, (float)r.y};',
        '        const float mask_sz[3] = {(float)r.w, (float)r.h, (float)edge_.mask_alpha};',
        '        ok = g->uniform(atlas_quad_, "u_mask", mask, 4) && g->uniform(atlas_quad_, "u_mask_sz", mask_sz, 3);',
        '    }',
        '    masked_quads_ = ok && masked;',
        '    return ok;',
        '}',
        '',
        'bool VideoLayer::make_block_quads(Graph *g)',
        '{',
        '    const Rect r = drawn_params().rect;',
        '    const float size[2] = {(float)p_.w, (float)p_.h}, zero = 0.0f;',
        '    const bool masked = edge_.has_mask() && mask_fx_[1] && (p_.always_packed || mask_fx_[0]);',
        '    block_quad_ = g->quad(masked ? mask_fx_[1] : block_effect_, r);',
        '    bool ok = block_quad_ && g->turn(block_quad_, drawn_params().turn()) && g->texture(block_quad_, "u_image", block_buf_[0]) &&',
        '              (!dictionary_ || g->uniform(block_quad_, "u_indexed", &zero, 1)) &&',
        '              g->uniform(block_quad_, "u_size", size, 2) && g->uniform(block_quad_, "u_opacity", &zero, 1) &&',
        '              g->show(block_quad_, false) && g->order(block_quad_, order_ + 1);',
        '    if (ok && masked) {',
        '        const float mask[4] = {(float)edge_.mask_mode, (float)edge_.mask_feather, (float)r.x, (float)r.y};',
        '        const float mask_sz[3] = {(float)r.w, (float)r.h, (float)edge_.mask_alpha};',
        '        ok = g->uniform(block_quad_, "u_mask", mask, 4) && g->uniform(block_quad_, "u_mask_sz", mask_sz, 3);',
        '    }',
        '    if (p_.always_packed)',
        '        masked_quads_ = ok && masked;',
        '    return ok;',
        '}',
        '',
        'void VideoLayer::set_mask()',
        '{',
        '    if (!g_ || (!atlas_quad_ && !block_quad_) || !masked_quads_)',
        '        return;',
        '    const Rect r = drawn_params().rect;',
        '    const float mask[4] = {(float)edge_.mask_mode, (float)edge_.mask_feather, (float)r.x, (float)r.y};',
        '    const float mask_sz[3] = {(float)r.w, (float)r.h, (float)edge_.mask_alpha};',
        '    if (atlas_quad_) {',
        '        g_->uniform(atlas_quad_, "u_mask", mask, 4);',
        '        g_->uniform(atlas_quad_, "u_mask_sz", mask_sz, 3);',
        '    }',
        '    if (block_quad_) {',
        '        g_->uniform(block_quad_, "u_mask", mask, 4);',
        '        g_->uniform(block_quad_, "u_mask_sz", mask_sz, 3);',
        '    }',
        '}',
        '',
        'void VideoLayer::drop_quads()',
        '{',
        '    if (atlas_quad_) g_->drop_quad(atlas_quad_);',
        '    if (block_quad_) g_->drop_quad(block_quad_);',
        '    drop_edge_quads();',
        '}',
        '',
        'bool VideoLayer::set_edge(const VideoEdge &e, int atlas_effect, int block_effect, int mask_atlas, int mask_block)',
        '{',
        '    if (e == edge_ && (!e.on() || (atlas_effect == edge_fx_[0] && block_effect == edge_fx_[1])) &&',
        '        (!e.has_mask() || (mask_atlas == mask_fx_[0] && mask_block == mask_fx_[1])))',
        '        return false;',
        '    edge_ = e;',
        '    edge_fx_[0] = atlas_effect;',
        '    edge_fx_[1] = block_effect;',
        '    mask_fx_[0] = mask_atlas;',
        '    mask_fx_[1] = mask_block;',
        '    if (g_) {',
        '        const bool want_mask = edge_.has_mask() && (p_.always_packed ? (mask_fx_[1] != 0) : (mask_fx_[0] != 0 && (!p_.pan_blocks || mask_fx_[1] != 0)));',
        '        if (want_mask != masked_quads_ && (atlas_quad_ || block_quad_)) {',
        '            if (atlas_quad_) {',
        '                g_->drop_quad(atlas_quad_);',
        '                atlas_quad_ = 0;',
        '            }',
        '            if (block_quad_) {',
        '                g_->drop_quad(block_quad_);',
        '                block_quad_ = 0;',
        '            }',
        '            if (!p_.always_packed && atlas_buf_)',
        '                make_atlas_quads(g_);',
        '            if ((p_.always_packed || p_.pan_blocks) && block_buf_[0]) {',
        '                make_block_quads(g_);',
        '                if (block_quad_ && block_bank_)',
        '                    g_->texture(block_quad_, "u_image", block_buf_[block_bank_]);',
        '                if (block_quad_ && dictionary_) {',
        '                    const float idx = map_.indexed(block_bank_) ? 1.f : 0.f;',
        '                    g_->uniform(block_quad_, "u_indexed", &idx, 1);',
        '                }',
        '            }',
        '            show_quads(blocks_shown_);',
        '            set_opacity();',
        '        } else if (masked_quads_) {',
        '            set_mask();',
        '        }',
        '        drop_edge_quads();',
        '        make_edge_quads();',
        '    }',
        '    return true;',
        '}'
      ].join('\n'),
      'src/video_layer.cpp quads/set_edge'
    );
    vlCpp = replaceExactOrThrow(
      vlCpp,
      '    blocks_shown_ = parked_ = false;',
      '    blocks_shown_ = parked_ = masked_quads_ = false;',
      'src/video_layer.cpp detach'
    );
    vlCpp = replaceExactOrThrow(
      vlCpp,
      '    if (edge_.on() && drawn_params().rect != edge_at_) {   /* the edge\'s quads and blur follow the rect */\n        drop_edge_quads();\n        make_edge_quads();\n    }\n    set_opacity();',
      '    if (edge_.on() && drawn_params().rect != edge_at_) {   /* the edge\'s quads and blur follow the rect */\n        drop_edge_quads();\n        make_edge_quads();\n    }\n    set_mask();\n    set_opacity();',
      'src/video_layer.cpp place'
    );
    fs.writeFileSync(vlCppPath, vlCpp, 'utf8');
  }

  // 3. src/compositor.h: lazy mask_fx_[3] & mask_effects() declaration
  const compHPath = path.join(crDir, 'src', 'compositor.h');
  let compH = fs.readFileSync(compHPath, 'utf8');
  if (compH.indexOf('mask_effects()') === -1) {
    compH = replaceExactOrThrow(
      compH,
      '    int edge_fx_[3] = {};   /* atlas, direct blocks, indexed blocks */\n    bool edge_tried_ = false;\n    bool edge_effects();',
      '    int edge_fx_[3] = {};   /* atlas, direct blocks, indexed blocks */\n    bool edge_tried_ = false;\n    bool edge_effects();\n    int mask_fx_[3] = {};   /* atlas, direct blocks, indexed blocks */\n    bool mask_tried_ = false;\n    bool mask_effects();',
      'src/compositor.h mask_effects'
    );
    fs.writeFileSync(compHPath, compH, 'utf8');
  }

  // 4. src/compositor.cpp: lazy mask_effects() compile/drop & propagate mask_mode/mask_feather
  const compPath = path.join(crDir, 'src', 'compositor.cpp');
  let comp = fs.readFileSync(compPath, 'utf8');
  if (comp.indexOf('Compositor::mask_effects()') === -1) {
    comp = replaceExactOrThrow(
      comp,
      '    for (int fx : edge_fx_)\n        if (fx) gpu_->drop_effect(fx);',
      '    for (int fx : edge_fx_)\n        if (fx) gpu_->drop_effect(fx);\n    for (int fx : mask_fx_)\n        if (fx) gpu_->drop_effect(fx);',
      'src/compositor.cpp dtor'
    );
    comp = replaceExactOrThrow(
      comp,
      '    return edge_fx_[0] != 0;\n}',
      [
        '    return edge_fx_[0] != 0;',
        '}',
        '',
        'bool Compositor::mask_effects()',
        '{',
        '    if (!mask_tried_) {',
        '        mask_tried_ = true;',
        '        std::string why;',
        '        if (!(mask_fx_[0] = gpu_->effect(kQuadVertexShader, kMaskAtlasFragmentShader, &why)))',
        '            log_warn("compositor: no mask for hosts: %s", why.c_str());',
        '        else {',
        '            if (!(mask_fx_[1] = gpu_->effect(kQuadVertexShader, mask_block_shader(false).c_str(), &why)))',
        '                log_warn("compositor: no mask for hosts\' packed videos: %s", why.c_str());',
        '            if (!(mask_fx_[2] = gpu_->effect(kQuadVertexShader, mask_block_shader(true).c_str(), &why)))',
        '                log_warn("compositor: no mask for hosts\' indexed map videos: %s", why.c_str());',
        '        }',
        '    }',
        '    return mask_fx_[0] != 0 && mask_fx_[1] != 0;',
        '}'
      ].join('\n'),
      'src/compositor.cpp mask_effects'
    );
    comp = replaceExactOrThrow(
      comp,
      [
        '                if (ed.on() && !edge_effects())',
        '                    ed = VideoEdge();',
        '                auto *video = static_cast<VideoLayer *>(e.layer.get());',
        '                if (video->set_edge(ed, edge_fx_[0], edge_fx_[video->dictionary() ? 2 : 1])) {'
      ].join('\n'),
      [
        '                auto *video = static_cast<VideoLayer *>(e.layer.get());',
        '                if (ed.on() && !edge_effects())',
        '                    ed.top = ed.bottom = ed.fade = ed.dim = ed.blur = 0;',
        '                int mask_blk = 0;',
        '                if (ed.has_mask()) {',
        '                    if (!mask_effects() || !(mask_blk = video->dictionary() ? mask_fx_[2] : mask_fx_[1]))',
        '                        ed.mask_mode = 0;',
        '                }',
        '                if (video->set_edge(ed, edge_fx_[0], edge_fx_[video->dictionary() ? 2 : 1], mask_fx_[0], mask_blk)) {'
      ].join('\n'),
      'src/compositor.cpp arrange'
    );
    comp = replaceExactOrThrow(
      comp,
      'if (!h.shown || !h.edge.on() || x0 < h.rect.x',
      'if (!h.shown || !h.edge.any() || x0 < h.rect.x',
      'src/compositor.cpp scene host'
    );
    comp = replaceExactOrThrow(
      comp,
      'return lh && lh->host.edge.on() ? clamped(lh->host.edge) : VideoEdge();',
      'return lh && lh->host.edge.any() ? clamped(lh->host.edge) : VideoEdge();',
      'src/compositor.cpp layer host'
    );
    fs.writeFileSync(compPath, comp, 'utf8');
  }

  // 5. src/server.cpp: advertise host_mask=1 & parse mask_mode / mask_feather in op_host()
  const srvPath = path.join(crDir, 'src', 'server.cpp');
  let srv = fs.readFileSync(srvPath, 'utf8');
  if (srv.indexOf('"host_mask"') === -1) {
    srv = replaceExactOrThrow(
      srv,
      '{"host_edge", "1"},',
      '{"host_edge", "1"},\n                                 {"host_mask", "1"},',
      'src/server.cpp hello'
    );
    srv = replaceExactOrThrow(
      srv,
      [
        '    static const char *const edge_keys[] = {"edge_top", "edge_bottom", "edge_fade", "edge_dim", "edge_blur"};',
        '    static const double edge_max[] = {720, 720, 360, 4096, 32};',
        '    double ev[5] = {0, 0, 0, 0, 0};',
        '    for (size_t i = 0; i < 5; i++)'
      ].join('\n'),
      [
        '    static const char *const edge_keys[] = {"edge_top", "edge_bottom", "edge_fade", "edge_dim", "edge_blur", "mask_mode", "mask_feather", "mask_alpha"};',
        '    static const double edge_max[] = {720, 720, 360, 4096, 32, 5, 160, 100};',
        '    double ev[8] = {0, 0, 0, 0, 0, 0, 52, 50};',
        '    for (size_t i = 0; i < 8; i++)'
      ].join('\n'),
      'src/server.cpp edge_keys'
    );
    srv = replaceExactOrThrow(
      srv,
      '    h.edge.dim = (uint32_t)ev[3];\n    h.edge.blur = (uint32_t)ev[4];',
      '    h.edge.dim = (uint32_t)ev[3];\n    h.edge.blur = (uint32_t)ev[4];\n    h.edge.mask_mode = (uint32_t)ev[5];\n    h.edge.mask_feather = (uint32_t)ev[6];\n    h.edge.mask_alpha = (uint32_t)ev[7];',
      'src/server.cpp host edge assign'
    );
    fs.writeFileSync(srvPath, srv, 'utf8');
  }
}

function patchCarplayPhysicalSize(wocDir) {
  const cpPath = path.join(wocDir, 'patch', 'carplay_patch.js');
  if (!fs.existsSync(cpPath)) return;
  let cp = fs.readFileSync(cpPath, 'utf8');
  if (cp.indexOf('COCKPIT_PROPORTIONAL_MM') === -1) {
    cp = replaceExactOrThrow(
      cp,
      '    var g = { w: w, h: h, mmw: RES_DEFAULT.mmw, mmh: RES_DEFAULT.mmh, safew: d.safew, safeh: d.safeh, safex: d.safex, safey: d.safey };',
      [
        '    /* COCKPIT_PROPORTIONAL_MM: keep ~200 PPI at 1632x720 (207x92mm) so iOS stays on @2x instead of @3x */',
        '    var mmw = (w === 1632 && h === 720) ? 207 : RES_DEFAULT.mmw;',
        '    var mmh = (w === 1632 && h === 720) ? 92 : RES_DEFAULT.mmh;',
        '    var g = { w: w, h: h, mmw: mmw, mmh: mmh, safew: d.safew, safeh: d.safeh, safex: d.safex, safey: d.safey };'
      ].join('\n'),
      'patch/carplay_patch.js resFor'
    );
    cp = replaceExactOrThrow(
      cp,
      '    var ours = g.mmw === RES_DEFAULT.mmw && g.mmh === RES_DEFAULT.mmh;',
      [
        '    var ours = (g.mmw === RES_DEFAULT.mmw && g.mmh === RES_DEFAULT.mmh) ||',
        '        (g.w === 1632 && g.h === 720 && g.mmw === 207 && g.mmh === 92);'
      ].join('\n'),
      'patch/carplay_patch.js resState'
    );
    fs.writeFileSync(cpPath, cp, 'utf8');
  }
}

function patchNativeMapZoom(wocDir) {
  const mfhPath = path.join(wocDir, 'src', 'map_feed.h');
  if (fs.existsSync(mfhPath)) {
    let mfh = fs.readFileSync(mfhPath, 'utf8');
    if (mfh.indexOf('COCKPIT_NATIVE_MAP_ZOOM') === -1) {
      mfh = replaceExactOrThrow(
        mfh,
        '    const char *unpacked_why_ = nullptr;   /* why always_packed did not apply, as last logged */',
        [
          '    const char *unpacked_why_ = nullptr;   /* why always_packed did not apply, as last logged */',
          '    /* COCKPIT_NATIVE_MAP_ZOOM */',
          '    uint32_t native_zoom_pct_ = 140;',
          '    int64_t last_zoom_check_ms_ = 0;'
        ].join('\n'),
        'waze-on-cluster/src/map_feed.h'
      );
      fs.writeFileSync(mfhPath, mfh, 'utf8');
    }
  }
  const mfPath = path.join(wocDir, 'src', 'map_feed.cpp');
  if (!fs.existsSync(mfPath)) return;
  let mf = fs.readFileSync(mfPath, 'utf8');
  if (mf.indexOf('COCKPIT_NATIVE_MAP_ZOOM') === -1) {
    mf = replaceExactOrThrow(
      mf,
      'const char *const kNotTaken = "the cluster renderer does not take it";\n\n}  // namespace',
      [
        'const char *const kNotTaken = "the cluster renderer does not take it";',
        '',
        'uint32_t read_cockpit_native_zoom_pct()',
        '{',
        '    static const char *const kPaths[] = {"/dev/shm/cockpit-native-zoom", "/tmp/cockpit-native-zoom"};',
        '    for (size_t i = 0; i < 2; i++) {',
        '        FILE *fp = std::fopen(kPaths[i], "r");',
        '        if (!fp)',
        '            continue;',
        '        unsigned val = 0;',
        '        const int ok = std::fscanf(fp, "%u", &val);',
        '        std::fclose(fp);',
        '        if (ok == 1 && val >= 100 && val <= 150)',
        '            return (uint32_t)val;',
        '    }',
        '    return 140;',
        '}',
        '',
        '}  // namespace'
      ].join('\n'),
      'waze-on-cluster/src/map_feed.cpp helper'
    );
    mf = replaceExactOrThrow(
      mf,
      [
        '        shape_.radius = cfg_.hud_round_corners ? (sh / 12 > 6 ? sh / 12 : 6) : 0;',
        '        shape_.black = cfg_.hud_black_background;',
        '    }'
      ].join('\n'),
      [
        '        shape_.radius = cfg_.hud_round_corners ? (sh / 12 > 6 ? sh / 12 : 6) : 0;',
        '        shape_.black = cfg_.hud_black_background;',
        '    /* COCKPIT_NATIVE_MAP_ZOOM */',
        '    } else if (cfg_.target == "map" && !cfg_.rect.set() && cfg_.video.w > sw && cfg_.video.h > sh && sw >= 64 && sh >= 32) {',
        '        native_zoom_pct_ = read_cockpit_native_zoom_pct();',
        '        const uint32_t raw_cw = (uint32_t)(((uint64_t)cfg_.video.w * 100u + native_zoom_pct_ / 2u) / native_zoom_pct_);',
        '        const uint32_t cw = std::min(cfg_.video.w, std::max(sw, raw_cw & ~3u));',
        '        const uint32_t ch = std::min(cfg_.video.h, std::max(sh, (uint32_t)(((uint64_t)cw * sh + sw / 2u) / sw) & ~1u));',
        '        const uint32_t cx = ((cfg_.video.w - cw) / 2u) & ~1u;',
        '        const uint32_t cy = ((cfg_.video.h - ch) / 2u) & ~1u;',
        '        q.x += (q.w - sw) / 2;',
        '        q.y += (q.h - sh) / 2;',
        '        q.w = sw;',
        '        q.h = sh;',
        '        vo.w = sw;',
        '        vo.h = sh;',
        '        scaling_ = true;',
        '        shape_ = ScaleShape();',
        '        shape_.w = cfg_.video.w;',
        '        shape_.h = cfg_.video.h;',
        '        shape_.dw = sw;',
        '        shape_.dh = sh;',
        '        shape_.crop_x = cx;',
        '        shape_.crop_y = cy;',
        '        shape_.crop_w = cw;',
        '        shape_.crop_h = ch;',
        '        shape_.level_bits = cfg_.video.level_bits;',
        '        if (cfg_.vpp_scale)',
        '            part_ = OutputPart{cx, cy, cw, ch, sw, sh};',
        '    }'
      ].join('\n'),
      'waze-on-cluster/src/map_feed.cpp'
    );
    mf = replaceExactOrThrow(
      mf,
      '    send_pending(now_ms);\n    if (connected_ && !client_.connected()) {',
      [
        '    if (cfg_.target == "map" && !hosted() && layer_ && client_.connected() && now_ms - last_zoom_check_ms_ >= 500) {',
        '        last_zoom_check_ms_ = now_ms;',
        '        const uint32_t zpct = read_cockpit_native_zoom_pct();',
        '        if (zpct != native_zoom_pct_) {',
        '            log_info("render: native map zoom %u%% -> %u%%", native_zoom_pct_, zpct);',
        '            remake_layer();',
        '        }',
        '    }',
        '    send_pending(now_ms);',
        '    if (connected_ && !client_.connected()) {'
      ].join('\n'),
      'waze-on-cluster/src/map_feed.cpp poll'
    );
    fs.writeFileSync(mfPath, mf, 'utf8');
  }
}

function patchHudJunctionOverlay(wocDir) {
  const mfhPath = path.join(wocDir, 'src', 'map_feed.h');
  if (fs.existsSync(mfhPath)) {
    let mfh = fs.readFileSync(mfhPath, 'utf8');
    if (mfh.indexOf('COCKPIT_HUD_JUNCTION') === -1) {
      mfh = replaceExactOrThrow(
        mfh,
        'struct FeedConfig {',
        [
          '/* COCKPIT_HUD_JUNCTION: dynamic non-destructive CarPlay HUD junction crop controlled via /dev/shm/cockpit-hud-junction */',
          'struct HudJunctionSpec {',
          '    bool on = false;',
          '    int x = 442;',
          '    int y = 104;',
          '    uint32_t w = 224;',
          '    uint32_t h = 192;',
          '    uint32_t cx = 320;',
          '    uint32_t cy = 220;',
          '    uint32_t cw = 360;',
          '    uint32_t ch = 560;',
          '    bool preview = false;',
          '    bool operator==(const HudJunctionSpec &o) const {',
          '        return on == o.on && x == o.x && y == o.y && w == o.w && h == o.h &&',
          '               cx == o.cx && cy == o.cy && cw == o.cw && ch == o.ch && preview == o.preview;',
          '    }',
          '    bool operator!=(const HudJunctionSpec &o) const { return !(*this == o); }',
          '};',
          '',
          'struct FeedConfig {'
        ].join('\n'),
        'waze-on-cluster/src/map_feed.h HudJunctionSpec'
      );
      mfh = replaceExactOrThrow(
        mfh,
        '    void set_hud_width(unsigned pct);',
        [
          '    void set_hud_width(unsigned pct);',
          '    void set_hud_junction(const HudJunctionSpec &spec);'
        ].join('\n'),
        'waze-on-cluster/src/map_feed.h set_hud_junction'
      );
      mfh = replaceExactOrThrow(
        mfh,
        '    uint32_t native_zoom_pct_ = 140;\n    int64_t last_zoom_check_ms_ = 0;',
        [
          '    uint32_t native_zoom_pct_ = 140;',
          '    int64_t last_zoom_check_ms_ = 0;',
          '    HudJunctionSpec hud_junc_;'
        ].join('\n'),
        'waze-on-cluster/src/map_feed.h member'
      );
      fs.writeFileSync(mfhPath, mfh, 'utf8');
    }
  }

  const mfPath = path.join(wocDir, 'src', 'map_feed.cpp');
  if (fs.existsSync(mfPath)) {
    let mf = fs.readFileSync(mfPath, 'utf8');
    if (mf.indexOf('COCKPIT_HUD_JUNCTION') === -1) {
      mf = replaceExactOrThrow(
        mf,
        '    } else if (cfg_.target == "hud" && cfg_.scale_down && (sw < cfg_.video.w || sh < cfg_.video.h) && sw >= 64 &&\n               sh >= 32 && sw <= cfg_.video.w && sh <= cfg_.video.h) {',
        [
          '    /* COCKPIT_HUD_JUNCTION */',
          '    } else if (cfg_.target == "hud" && hud_junc_.on && cfg_.video.w >= 64 && cfg_.video.h >= 32) {',
          '        uint32_t jw = (hud_junc_.w < 64u ? 64u : hud_junc_.w) & ~3u;',
          '        uint32_t jh = (hud_junc_.h < 32u ? 32u : hud_junc_.h) & ~3u;',
          '        if (jw > tw) jw = tw & ~3u;',
          '        if (jh > th) jh = th & ~3u;',
          '        if (jw > cfg_.video.w) jw = cfg_.video.w & ~3u;',
          '        if (jh > cfg_.video.h) jh = cfg_.video.h & ~3u;',
          '        int jx = hud_junc_.x < 0 ? 0 : hud_junc_.x;',
          '        int jy = hud_junc_.y < 0 ? 0 : hud_junc_.y;',
          '        if ((uint32_t)jx + jw > tw) jx = (int)(tw - jw);',
          '        if ((uint32_t)jy + jh > th) jy = (int)(th - jh);',
          '        uint32_t cw = (uint32_t)(((uint64_t)cfg_.video.w * std::min<uint32_t>(1000u, std::max<uint32_t>(100u, hud_junc_.cw)) + 500u) / 1000u) & ~3u;',
          '        uint32_t ch = (uint32_t)(((uint64_t)cfg_.video.h * std::min<uint32_t>(1000u, std::max<uint32_t>(100u, hud_junc_.ch)) + 500u) / 1000u) & ~1u;',
          '        if (cw < jw) cw = jw;',
          '        if (ch < jh) ch = jh;',
          '        if (cw > cfg_.video.w) cw = cfg_.video.w & ~3u;',
          '        if (ch > cfg_.video.h) ch = cfg_.video.h & ~1u;',
          '        uint32_t cx = (uint32_t)(((uint64_t)cfg_.video.w * std::min<uint32_t>(900u, hud_junc_.cx) + 500u) / 1000u) & ~1u;',
          '        uint32_t cy = (uint32_t)(((uint64_t)cfg_.video.h * std::min<uint32_t>(900u, hud_junc_.cy) + 500u) / 1000u) & ~1u;',
          '        if (cx + cw > cfg_.video.w) cx = (cfg_.video.w - cw) & ~1u;',
          '        if (cy + ch > cfg_.video.h) cy = (cfg_.video.h - ch) & ~1u;',
          '        q = crk::QuadRect{(uint32_t)jx, (uint32_t)jy, jw, jh};',
          '        vo.w = jw;',
          '        vo.h = jh;',
          '        scaling_ = true;',
          '        shape_ = ScaleShape();',
          '        shape_.w = cfg_.video.w;',
          '        shape_.h = cfg_.video.h;',
          '        shape_.dw = jw;',
          '        shape_.dh = jh;',
          '        shape_.crop_x = cx;',
          '        shape_.crop_y = cy;',
          '        shape_.crop_w = cw;',
          '        shape_.crop_h = ch;',
          '        shape_.level_bits = cfg_.scaled_level_bits;',
          '        shape_.radius = jh / 14 > 6 ? jh / 14 : 6;',
          '        shape_.black = true;',
          '    } else if (cfg_.target == "hud" && cfg_.scale_down && (sw < cfg_.video.w || sh < cfg_.video.h) && sw >= 64 &&\n               sh >= 32 && sw <= cfg_.video.w && sh <= cfg_.video.h) {'
        ].join('\n'),
        'waze-on-cluster/src/map_feed.cpp make_layer junction'
      );
      mf = replaceExactOrThrow(
        mf,
        [
          '    lo_.klass = "content";',
          '    /* the map takes the slot back from the stock map; in a host\'s scene',
          '     * the scene\'s owner decides that */',
          '    lo_.contend = !hosted();',
          '    lo_.guide_hold = cfg_.guide_hold;',
          '    lo_.yield = hosted() || cfg_.target != "hud" || !cfg_.hud_keep_shown;'
        ].join('\n'),
        [
          '    const bool junc_overlay = (cfg_.target == "hud" && !hosted() && hud_junc_.on);',
          '    lo_.klass = junc_overlay ? "overlay" : "content";',
          '    /* the map takes the slot back from the stock map; in a host\'s scene',
          '     * the scene\'s owner decides that; in HUD junction overlay mode never contend */',
          '    lo_.contend = !hosted() && !junc_overlay;',
          '    lo_.guide_hold = junc_overlay ? false : cfg_.guide_hold;',
          '    lo_.yield = junc_overlay || hosted() || cfg_.target != "hud" || !cfg_.hud_keep_shown;',
          '    if (junc_overlay) lo_.z = 14;'
        ].join('\n'),
        'waze-on-cluster/src/map_feed.cpp layer options'
      );
      mf = replaceExactOrThrow(
        mf,
        'void MapFeed::set_hud_width(unsigned pct)',
        [
          'void MapFeed::set_hud_junction(const HudJunctionSpec &spec)',
          '{',
          '    if (spec == hud_junc_)',
          '        return;',
          '    hud_junc_ = spec;',
          '    if (cfg_.target != "hud" || !layer_ || hosted() || !client_.connected())',
          '        return;',
          '    remake_layer();',
          '}',
          '',
          'void MapFeed::set_hud_width(unsigned pct)'
        ].join('\n'),
        'waze-on-cluster/src/map_feed.cpp set_hud_junction'
      );
      fs.writeFileSync(mfPath, mf, 'utf8');
    }
  }

  const mfshPath = path.join(wocDir, 'src', 'map_feeds.h');
  if (fs.existsSync(mfshPath)) {
    let mfsh = fs.readFileSync(mfshPath, 'utf8');
    if (mfsh.indexOf('COCKPIT_HUD_JUNCTION') === -1) {
      mfsh = replaceExactOrThrow(
        mfsh,
        '    bool cluster_on_, hud_on_;',
        [
          '    /* COCKPIT_HUD_JUNCTION */',
          '    void poll_hud_junction(int64_t now_ms);',
          '    void maybe_export_preview(int64_t now_ms);',
          '    bool cluster_on_, hud_on_;',
          '    bool sport_pause_ = false;',
          '    bool user_hud_on_ = false;',
          '    HudJunctionSpec hud_junc_;',
          '    int64_t last_hud_junc_ms_ = 0;',
          '    int64_t last_preview_ms_ = 0;'
        ].join('\n'),
        'waze-on-cluster/src/map_feeds.h'
      );
      fs.writeFileSync(mfshPath, mfsh, 'utf8');
    }
  }

  const mfscPath = path.join(wocDir, 'src', 'map_feeds.cpp');
  if (fs.existsSync(mfscPath)) {
    let mfsc = fs.readFileSync(mfscPath, 'utf8');
    if (mfsc.indexOf('COCKPIT_HUD_JUNCTION') === -1) {
      if (mfsc.indexOf('#include <cstdio>') !== -1) {
        mfsc = replaceExactOrThrow(
          mfsc,
          '#include <algorithm>\n#include <cstdio>\n',
          '#include <algorithm>\n#include <cstdio>\n#include <cstring>\n#include <sys/stat.h>\n',
          'waze-on-cluster/src/map_feeds.cpp includes'
        );
      } else {
        mfsc = replaceExactOrThrow(
          mfsc,
          '#include <algorithm>\n',
          '#include <algorithm>\n#include <cstdio>\n#include <cstring>\n#include <sys/stat.h>\n',
          'waze-on-cluster/src/map_feeds.cpp includes'
        );
      }
      mfsc = replaceExactOrThrow(
        mfsc,
        'MapFeeds::MapFeeds(const FeedConfig &base, bool cluster, bool hud, unsigned hud_fps)\n    : base_(base), hud_fps_(hud_fps), cluster_on_(cluster), hud_on_(hud)',
        [
          '/* COCKPIT_HUD_JUNCTION */',
          'static HudJunctionSpec read_cockpit_hud_junction()',
          '{',
          '    HudJunctionSpec s;',
          '    static const char *const kPaths[] = {"/dev/shm/cockpit-hud-junction", "/tmp/cockpit-hud-junction"};',
          '    FILE *fp = nullptr;',
          '    for (size_t i = 0; i < 2 && !fp; i++)',
          '        fp = std::fopen(kPaths[i], "r");',
          '    if (!fp)',
          '        return s;',
          '    char buf[256];',
          '    const size_t n = std::fread(buf, 1, sizeof(buf) - 1, fp);',
          '    std::fclose(fp);',
          '    buf[n] = 0;',
          '    char *p = buf;',
          '    while (*p) {',
          '        while (*p == \' \' || *p == \'\\t\' || *p == \'\\r\' || *p == \'\\n\') p++;',
          '        if (!*p) break;',
          '        char key[32] = {0};',
          '        int val = 0;',
          '        int consumed = 0;',
          '        if (std::sscanf(p, "%31[^=\\r\\n ]=%d%n", key, &val, &consumed) == 2 && consumed > 0) {',
          '            if (std::strcmp(key, "on") == 0) s.on = (val != 0);',
          '            else if (std::strcmp(key, "x") == 0) s.x = val;',
          '            else if (std::strcmp(key, "y") == 0) s.y = val;',
          '            else if (std::strcmp(key, "w") == 0 && val > 0) s.w = (uint32_t)val;',
          '            else if (std::strcmp(key, "h") == 0 && val > 0) s.h = (uint32_t)val;',
          '            else if (std::strcmp(key, "cx") == 0 && val >= 0) s.cx = (uint32_t)val;',
          '            else if (std::strcmp(key, "cy") == 0 && val >= 0) s.cy = (uint32_t)val;',
          '            else if (std::strcmp(key, "cw") == 0 && val > 0) s.cw = (uint32_t)val;',
          '            else if (std::strcmp(key, "ch") == 0 && val > 0) s.ch = (uint32_t)val;',
          '            else if (std::strcmp(key, "preview") == 0) s.preview = (val != 0);',
          '            p += consumed;',
          '        } else {',
          '            while (*p && *p != \' \' && *p != \'\\n\') p++;',
          '        }',
          '    }',
          '    return s;',
          '}',
          '',
          'MapFeeds::MapFeeds(const FeedConfig &base, bool cluster, bool hud, unsigned hud_fps)',
          '    : base_(base), hud_fps_(hud_fps), cluster_on_(cluster), hud_on_(hud), user_hud_on_(hud)'
        ].join('\n'),
        'waze-on-cluster/src/map_feeds.cpp ctor'
      );
      mfsc = replaceExactOrThrow(
        mfsc,
        '    if (hud_on_ && !hud_) {\n        FeedConfig fc = base_;\n        fc.target = "hud";\n        fc.rect = MapRect();   /* map_rect is the cluster\'s */\n        fc.video.fps = hud_fps_;',
        [
          '    const bool eff_hud = user_hud_on_ || hud_junc_.on;',
          '    hud_on_ = eff_hud;',
          '    if (hud_on_ && !hud_) {',
          '        FeedConfig fc = base_;',
          '        fc.target = "hud";',
          '        fc.rect = MapRect();   /* map_rect is the cluster\'s */',
          '        fc.video.fps = (!user_hud_on_ && hud_junc_.on) ? (hud_fps_ > 0 ? hud_fps_ : 4u) : hud_fps_;'
        ].join('\n'),
        'waze-on-cluster/src/map_feeds.cpp follow start'
      );
      mfsc = replaceExactOrThrow(
        mfsc,
        '        hud_.reset(new MapFeed(fc));\n        hud_->set_stream(live_, frozen_, picture_);',
        [
          '        hud_.reset(new MapFeed(fc));',
          '        if (!user_hud_on_ && hud_junc_.on)',
          '            hud_->set_hud_junction(hud_junc_);',
          '        hud_->set_stream(live_, frozen_, picture_);'
        ].join('\n'),
        'waze-on-cluster/src/map_feeds.cpp follow hud init'
      );
      mfsc = replaceExactOrThrow(
        mfsc,
        'void MapFeeds::set_hud(bool on)\n{\n    hud_on_ = on;\n    follow();\n}',
        [
          'void MapFeeds::set_hud(bool on)',
          '{',
          '    user_hud_on_ = on;',
          '    follow();',
          '    if (hud_)',
          '        hud_->set_hud_junction(user_hud_on_ ? HudJunctionSpec() : hud_junc_);',
          '}',
          '',
          'void MapFeeds::poll_hud_junction(int64_t now_ms)',
          '{',
          '    if (now_ms - last_hud_junc_ms_ < 200)',
          '        return;',
          '    last_hud_junc_ms_ = now_ms;',
          '    const HudJunctionSpec next = read_cockpit_hud_junction();',
          '    struct stat st{};',
          '    const time_t t = std::time(nullptr);',
          '    bool paused = false;',
          '    for (const char *p : {"/dev/shm/cockpit-native-zoom-sport", "/tmp/cockpit-native-zoom-sport"})',
          '        if (::stat(p, &st) == 0 && t >= st.st_mtime && t - st.st_mtime < 6) paused = true;',
          '    if (next != hud_junc_ || paused != sport_pause_) {',
          '        sport_pause_ = paused;',
          '        hud_junc_ = next;',
          '        follow();',
          '        if (hud_ && !user_hud_on_)',
          '            hud_->set_hud_junction(hud_junc_);',
          '    }',
          '    if (hud_junc_.preview)',
          '        maybe_export_preview(now_ms);',
          '}',
          '',
          'void MapFeeds::maybe_export_preview(int64_t now_ms)',
          '{',
          '    if (now_ms - last_preview_ms_ < 1000 || !cluster_ || !base_.video.w || !base_.video.h)',
          '        return;',
          '    std::vector<uint8_t> atlas;',
          '    if (!cluster_->latest(&atlas))',
          '        return;',
          '    const uint32_t sw = base_.video.w, sh = base_.video.h;',
          '    if (atlas.size() < (size_t)sw * (sh + sh / 2))',
          '        return;',
          '    const uint32_t pw = 408, ph = 180;',
          '    std::vector<uint8_t> rgb((size_t)pw * ph * 3);',
          '    for (uint32_t dy = 0; dy < ph; dy++) {',
          '        const uint32_t sy = dy * sh / ph;',
          '        const uint32_t cy = sh + (sy >> 1);',
          '        for (uint32_t dx = 0; dx < pw; dx++) {',
          '            const uint32_t sx = dx * sw / pw;',
          '            const int Y = (int)atlas[(size_t)sy * sw + sx];',
          '            const int U = (int)atlas[(size_t)cy * sw + (sx >> 1)] - 128;',
          '            const int V = (int)atlas[(size_t)cy * sw + (sw >> 1) + (sx >> 1)] - 128;',
          '            int r = Y + ((359 * V) >> 8);',
          '            int g = Y - ((88 * U + 183 * V) >> 8);',
          '            int b = Y + ((454 * U) >> 8);',
          '            r = r < 0 ? 0 : (r > 255 ? 255 : r);',
          '            g = g < 0 ? 0 : (g > 255 ? 255 : g);',
          '            b = b < 0 ? 0 : (b > 255 ? 255 : b);',
          '            const size_t o = ((size_t)dy * pw + dx) * 3;',
          '            rgb[o] = (uint8_t)r; rgb[o + 1] = (uint8_t)g; rgb[o + 2] = (uint8_t)b;',
          '        }',
          '    }',
          '    ::mkdir("/dev/shm/cockpit-vision", 0755);',
          '    FILE *fp = std::fopen("/dev/shm/cockpit-vision/carplay_preview.rgb.tmp", "wb");',
          '    if (fp) {',
          '        const size_t written = std::fwrite(rgb.data(), 1, rgb.size(), fp);',
          '        std::fclose(fp);',
          '        if (written == rgb.size() &&',
          '            std::rename("/dev/shm/cockpit-vision/carplay_preview.rgb.tmp", "/dev/shm/cockpit-vision/carplay_preview.rgb") == 0)',
          '            last_preview_ms_ = now_ms;',
          '    }',
          '}'
        ].join('\n'),
        'waze-on-cluster/src/map_feeds.cpp set_hud and poll_hud_junction'
      );
      mfsc = replaceExactOrThrow(
        mfsc,
        'void MapFeeds::poll(int64_t now_ms)\n{\n    if (cluster_)',
        'void MapFeeds::poll(int64_t now_ms)\n{\n    poll_hud_junction(now_ms);\n    if (cluster_)',
        'waze-on-cluster/src/map_feeds.cpp poll(now_ms)'
      );
      mfsc = replaceExactOrThrow(
        mfsc,
        'bool MapFeeds::poll(int64_t now_ms, const std::vector<pollfd> &fds, size_t first)\n{\n    bool renderer_ev = false;',
        'bool MapFeeds::poll(int64_t now_ms, const std::vector<pollfd> &fds, size_t first)\n{\n    poll_hud_junction(now_ms);\n    bool renderer_ev = false;',
        'waze-on-cluster/src/map_feeds.cpp poll(fds)'
      );
      mfsc = replaceExactOrThrow(
        mfsc,
        '    s.cluster = cluster_on_;\n    s.hud = hud_on_;\n    if (!hud_) {',
        '    s.cluster = cluster_on_;\n    s.hud = user_hud_on_;\n    if (!hud_ || !user_hud_on_) {',
        'waze-on-cluster/src/map_feeds.cpp status'
      );
      // Keep the user's cluster request intact. follow() owns both feed lifetimes.
      mfsc = '#include <ctime>\n' + mfsc;
      mfsc = replaceExactOrThrow(mfsc, 'if (cluster_on_ != !!cluster_) {',
        'const bool show_cluster = cluster_on_ && !sport_pause_;\n    if (show_cluster != !!cluster_) {', 'sport gate');
      mfsc = replaceExactOrThrow(mfsc, 'if (cluster_on_) {', 'if (show_cluster) {', 'sport follow');
      mfsc = replaceExactOrThrow(mfsc, 's.cluster = cluster_on_;', 's.cluster = !!cluster_;', 'sport status');
      fs.writeFileSync(mfscPath, mfsc, 'utf8');
    }
  }
}

function patchCompositorFullviewTests(crDir) {
  const ctPath = path.join(crDir, 'test', 'compositor_test.cpp');
  if (!fs.existsSync(ctPath)) return;
  let ct = fs.readFileSync(ctPath, 'utf8');
  if (ct.indexOf('fullview_map_upload_and_mask') !== -1) return;
  ct = replaceExactOrThrow(
    ct,
    'static void packed_motion()',
    [
      'static void fullview_map_upload_and_mask()',
      '{',
      '    using Bytes = std::vector<uint8_t>;',
      '    const uint32_t FW = 1632, FH = 720, FAH = FH + FH / 2;',
      '    MapUpload m(FW, FH);',
      '    const size_t fBytes = MapUpload::frame_bytes(FW, FH);',
      '    Bytes blocks(fBytes), banks[2];',
      '    for (size_t i = 0; i < blocks.size(); i += 8) {',
      '        blocks[i] = (uint8_t)(i / 8);',
      '        blocks[i + 1] = (uint8_t)((i / 2048) & 3);',
      '    }',
      '    auto send = [&](int bank, bool commit) {',
      '        Bytes src = blocks;',
      '        const auto plan = m.plan(src, bank, true);',
      '        banks[bank].resize(fBytes);',
      '        crk::copy_rects(banks[bank].data(), m.pixels(bank).data(), crk::block_texels_w(FW), 4, plan.rects);',
      '        m.commit(bank, commit);',
      '        return plan.bytes;',
      '    };',
      '    const size_t packed = send(0, true);',
      '    bool match = m.indexed(0) && packed < fBytes / 2;',
      '    for (size_t i = 0; i < fBytes && match; i += 8) {',
      '        const size_t ix = (size_t)banks[0][i / 4] + 256u * (size_t)banks[0][i / 4 + 1];',
      '        const size_t offset = 146880u + 8u * ix;',
      '        match = offset + 8 <= packed && !std::memcmp(&banks[0][offset], &blocks[i], 8);',
      '    }',
      '    ok("1632x720 MapUpload dictionary compresses & reconstructs every block", match);',
      '    bool glslOk = true;',
      '    for (uint32_t ix = 0; ix < 55080u && glslOk; ++ix) {',
      '        const float fRow = std::floor(((float)ix + 0.5f) / 408.0f);',
      '        const uint32_t row = (uint32_t)fRow;',
      '        const uint32_t col = (uint32_t)((float)ix - fRow * 408.0f);',
      '        glslOk = (row == ix / 408u && col == ix % 408u && row < 135u);',
      '    }',
      '    ok("1632x720 GLSL highp float map_block math exact for all 55,080 indices", glslOk);',
      '',
      '    for (const char *failure : {"", "u_indexed"}) {',
      '        CompositorLimits lim;',
      '        lim.pixel_bytes = 24u << 20;',
      '        Rig r(2000 * 1024, lim);',
      '        const bool reject = *failure != 0;',
      '        r.gpu.reject = failure;',
      '        VideoParams vp;',
      '        vp.w = FW; vp.h = FH; vp.level_bits = 0; vp.map_updates = true;',
      '        std::string err;',
      '        const uint32_t img = r.comp->add_image(2, r.panel, params(Klass::Overlay, R(200, 100, 8, 8)), 8, 8, 30, Sampling::Nearest, r.now, &err);',
      '        std::vector<uint8_t> px(8 * 8 * 4, 255);',
      '        static_cast<ImageLayer *>(r.comp->layer(2, img))->update({}, px.data(), px.size(), &err);',
      '        r.step(10);',
      '        r.slots.on_shown(0x01000400, r.now);',
      '        r.step(10);',
      '        Host h;',
      '        h.rect = R(144, 76, 1632, 540);',
      '        h.src = R(0, 50, W, 360);',
      '        h.shown = true;',
      '        h.edge.mask_mode = 1;',
      '        h.edge.mask_feather = 52;',
      '        ok("1632x720 host_layers with mask_mode=1 accepted", r.comp->host_layers(2, r.panel, r.map, h, &err));',
      '        r.step(10);',
      '        LayerParams vlp = params(Klass::Content, R(144, 76, 1632, 540));',
      '        vlp.hosted = "map";',
      '        const uint32_t vid = r.comp->add_video(1, r.panel, vlp, vp, r.now, &err);',
      '        ok(reject ? "1632x720 video admitted under dictionary reject" : "1632x720 video admitted with MapUpload", vid != 0);',
      '        auto *v = static_cast<VideoLayer *>(r.comp->layer(1, vid));',
      '        ok(reject ? "1632x720 falls back when u_indexed rejected" : "1632x720 enables MapUpload dictionary", v->dictionary() == !reject);',
      '        Bytes a(FW * FAH, 120), b(FW * FAH, 180);',
      '        v->offer(a.data(), r.now);',
      '        r.step(10);',
      '        v->offer(b.data(), r.now);',
      '        FakeGraph *g = nullptr;',
      '        int atlas_quad = 0, block_quad = 0;',
      '        for (int i = 0; i < 100; ++i) {',
      '            r.step(10);',
      '            g = r.g("panel");',
      '            if (g) {',
      '                atlas_quad = block_quad = 0;',
      '                for (const auto &kv : g->shown.quads) {',
      '                    auto t = kv.second.textures.find("u_image");',
      '                    if (t == kv.second.textures.end()) continue;',
      '                    const FakeBuffer &fb = g->shown.buffers.at(t->second);',
      '                    if (fb.f == TexFormat::R8) atlas_quad = kv.first;',
      '                    else if (fb.w == crk::block_texels_w(FW) && fb.h == crk::block_texels_h(FH)) block_quad = kv.first;',
      '                }',
      '                if (block_quad && g->shown.quads.at(block_quad).visible)',
      '                    break;',
      '            }',
      '        }',
      '        const bool hasMaskOnAtlas = g && atlas_quad && g->shown.quads.count(atlas_quad) && g->shown.quads.at(atlas_quad).uniforms.count("u_mask");',
      '        const bool hasMaskOnBlk = g && block_quad && g->shown.quads.count(block_quad) && g->shown.quads.at(block_quad).uniforms.count("u_mask");',
      '        ok(reject ? "1632x720 host_mask stays active on fallback direct blocks" : "1632x720 host_mask active on both atlas and indexed dictionary blocks",',
      '           hasMaskOnAtlas && hasMaskOnBlk && (reject ? !g->shown.quads.at(block_quad).uniforms.count("u_indexed") : g->shown.quads.at(block_quad).uniforms.at("u_indexed")[0] == 1.0f));',
      '    }',
      '}',
      '',
      'static void packed_motion()'
    ].join('\n'),
    'test/compositor_test.cpp fullview test def'
  );
  ct = replaceExactOrThrow(
    ct,
    '    map_uploads();\n    map_stream();',
    '    map_uploads();\n    map_stream();\n    fullview_map_upload_and_mask();',
    'test/compositor_test.cpp fullview test call'
  );
  fs.writeFileSync(ctPath, ct, 'utf8');
}

function patchDisableDltAutoFollow(wocDir) {
  // Surgical backport of robertnisipeanu/idrive-apps PR #438 (90302d3, waze-on-cluster@0.20.1):
  // Reading DLT continuously during every wireless CarPlay/Android Auto session burns
  // ~14-30% of a core in dlt-receive and ~4-9% in patchd (1000-2900 lines/s).
  // Keep dlt-receive active ONLY while the owner opens an explicit capture window.
  const patchdPath = path.join(wocDir, 'patch', 'patchd.js');
  let patchd = fs.readFileSync(patchdPath, 'utf8');
  if (patchd.indexOf('COCKPIT_NO_DLT_FOLLOW') === -1) {
    patchd = replaceExactOrThrow(
      patchd,
      "function dltWanted() { return !quitting && (captureWindow || followState === 'open'); }",
      "/* COCKPIT_NO_DLT_FOLLOW */\nfunction dltWanted() { return !quitting && captureWindow; }",
      'patch/patchd.js dltWanted'
    );
    patchd = replaceExactOrThrow(
      patchd,
      [
        'function followSync() {',
        '    if (quitting) return;',
        '    var now = monoMs(), session = projection.poll(now);',
        '    if (session) {',
        '        /* a session begins when none ran, or another app\'s or process\'s does */',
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
      ].join('\n'),
      [
        'function followSync() {',
        '    if (quitting) return;',
        '    followApp = null;',
        "    if (followState !== 'off') {",
        "        captureCommand('unfollow', function (st) { if (st.state === 'unavailable') log('DLT follow: not ended yet (' + st.error + ')'); });",
        '    }',
        '}'
      ].join('\n'),
      'patch/patchd.js followSync'
    );
    fs.writeFileSync(patchdPath, patchd, 'utf8');
  }

  // Keep upstream patchd_dlt_test.js aligned with PR #438 so CI `make test` passes.
  const testPath = path.join(wocDir, 'patch', 'test', 'patchd_dlt_test.js');
  if (fs.existsSync(testPath)) {
    let t = fs.readFileSync(testPath, 'utf8');
    if (t.indexOf('COCKPIT_NO_DLT_FOLLOW') === -1) {
      t = replaceExactOrThrow(
        t,
        '    var until = Date.now() + 10000;\n    while (starts.length < 6 && Date.now() < until) {',
        '    var backoffDeadline = Date.now() + 10000;\n    while (starts.length < 6 && Date.now() < backoffDeadline) {',
        'patch/test/patchd_dlt_test.js backoffDeadline'
      );
      t = replaceExactOrThrow(
        t,
        "    ok('capture: asked for its follow while a session runs', fake.follows >= 2, fake.follows);",
        "    /* COCKPIT_NO_DLT_FOLLOW */\n    ok('capture: no automatic follow while a session runs', fake.follows === 0, fake.follows);",
        'patch/test/patchd_dlt_test.js capturePolls'
      );
      t = replaceExactOrThrow(
        t,
        '    var defaultCapture = fakeCapture(DEFAULT_CAPTURE_SOCK);',
        "    var defaultCapture = fakeCapture(DEFAULT_CAPTURE_SOCK);\n    defaultCapture.state = 'open';",
        'patch/test/patchd_dlt_test.js defaultCapture'
      );
      t = replaceExactOrThrow(
        t,
        [
          '    await capturePolls();',
          '    await sessionGates();',
          '    await followRaces();'
        ].join('\n'),
        [
          '    await capturePolls();',
          '    await (async function cockpitWindowGates() {',
          "        var fake = fakeCapture(path.join(dir, 'capture-w.sock'));",
          "        var d = path.join(dir, 'gate-w'), env = session(d, true);",
          "        setMode('hold');",
          "        var p = startPatchd('gw', FAKE, Object.assign({ WOC_CAPTURE_SOCK: path.join(dir, 'capture-w.sock') }, env));",
          "        await waitFor(p, 'patchd up', function (r) { return r; });",
          '        await sleep(600);',
          '        var r = await logs(p);',
          "        ok('session without capture window: no follow, no dlt-receive', fake.follows === 0 && r.dlt.runs === 0 && r.dlt.state === 'idle',",
          "            'follows=' + fake.follows + ' ' + JSON.stringify(r.dlt));",
          "        fake.state = 'open';",
          "        r = await waitFor(p, 'window opens dlt-receive', function (r) { return r.dlt.runs === 1; });",
          "        fake.state = 'closed';",
          "        await waitFor(p, 'patchd observes window closed', function (r) { return r.dlt.window && r.dlt.window.state === 'closed'; });",
          "        setMode('quit');",
          "        r = await waitFor(p, 'window closed: dlt-receive returns idle', function (r) { return r.dlt.state === 'idle'; });",
          '        await sleep(300);',
          '        r = await logs(p);',
          "        ok('window closed: dlt-receive stays idle', r.dlt.runs === 1 && r.dlt.state === 'idle', JSON.stringify(r.dlt));",
          "        fake.state = 'open';",
          '        fake.delay = 800;',
          '        var c = await client(p);',
          '        for (var wi = 0; wi < 100 && !fake.held; wi++) await sleep(20);',
          "        c.c.write('{\"cmd\":\"capture-stop\"}\\n');",
          '        for (wi = 0; wi < 100 && fake.held; wi++) await sleep(20);',
          '        await sleep(300);',
          '        r = await logs(p);',
          "        ok('stale status before stop does not start dlt-receive', r.dlt.runs === 1 && r.dlt.state === 'idle', JSON.stringify(r.dlt));",
          '        c.c.destroy();',
          "        p.child.kill('SIGTERM');",
          '        fake.server.close();',
          "        var f2 = fakeCapture(path.join(dir, 'capture-w2.sock'));",
          "        f2.follow = 'open';",
          '        f2.failUnfollow = 2;',
          "        var p2 = startPatchd('gw2', FAKE, Object.assign({ WOC_CAPTURE_SOCK: path.join(dir, 'capture-w2.sock') }, env));",
          "        await waitFor(p2, 'residual patchd up', function (r) { return r; });",
          "        await until(function () { return f2.follow === 'off'; });",
          '        await sleep(300);',
          '        var r2 = await logs(p2);',
          "        ok('residual follow unfollowed after retries without starting follow', f2.unfollows === 3 && f2.follows === 0 &&",
          "            count(r2.patchd, /DLT follow: off/) === 1 && r2.dlt.runs === 0,",
          "            'unfollows=' + f2.unfollows + ' follows=' + f2.follows + ' ' + JSON.stringify(r2.dlt));",
          "        f2.follow = 'open';",
          '        f2.delay = 800;',
          '        var c2 = await client(p2);',
          '        for (wi = 0; wi < 100 && !f2.held; wi++) await sleep(20);',
          "        c2.c.write('{\"cmd\":\"capture-status\"}\\n');",
          '        for (wi = 0; wi < 200 && f2.held; wi++) await sleep(20);',
          "        await until(function () { return f2.follow === 'off'; });",
          '        await sleep(300);',
          '        r2 = await logs(p2);',
          "        ok('late follow status does not restart follow or dlt-receive', f2.follow === 'off' && f2.follows === 0 && r2.dlt.runs === 0,",
          "            'follow=' + f2.follow + ' follows=' + f2.follows + ' ' + JSON.stringify(r2.dlt));",
          '        c2.c.destroy();',
          "        p2.child.kill('SIGTERM');",
          '        f2.server.close();',
          '    })();'
        ].join('\n'),
        'patch/test/patchd_dlt_test.js main'
      );
      fs.writeFileSync(testPath, t, 'utf8');
    }
  }
}

function patchIdriveApps(rootDir) {
  const crDir = path.join(rootDir, 'native', 'cluster-render');
  const wocDir = path.join(rootDir, 'native', 'waze-on-cluster');
  const wocAppDir = path.join(rootDir, 'apps', 'robertn_waze_cluster');

  // 1. Unlock native 1632x720 map texture ceiling while keeping 1088x480 map_quad default
  patchMapGeometry(crDir);
  // 1a. Extend #385 MapUpload (block dictionary deduplication + bank delta) to 1632x720 & raise pixel_bytes cap to 24 MiB
  patchFullviewMapUpload(crDir);
  // 1b. Embed alpha-cutout dial/bezel mask + discard directly in video shaders (atlas, direct & indexed blocks)
  patchHostVideoMask(crDir);
  // 1c. Inject 1632x720 MapUpload + host_mask C++ unit test into upstream compositor_test.cpp
  patchCompositorFullviewTests(crDir);

  // 2. Bump cluster-render SemVer cleanly (> 2.0.29 forks) & ensure uninstallable in MGU Store
  const crCompPath = path.join(crDir, 'component.json');
  const crComp = JSON.parse(fs.readFileSync(crCompPath, 'utf8'));
  crComp.version = UPSTREAM_PINS.clusterRenderVersion;
  crComp.uninstallable = true;
  fs.writeFileSync(crCompPath, JSON.stringify(crComp, null, 2) + '\n', 'utf8');

  // 3. Configure waze-on-cluster defaults for crisp 1632x720 hosted FullView & engine-off standby keep-alive (keep opt-in keys = 0 for opt_in_test)
  const wocConfPath = path.join(wocDir, 'waze-on-cluster.conf');
  let wocConf = fs.readFileSync(wocConfPath, 'utf8');
  wocConf = setIniLine(wocConf, 'tex_size', '1632x720');
  // Preserve explicit saved choices. Only change the fallback used on first install.
  wocConf = setIniLine(wocConf, 'turn_card', 'off');
  // The upstream test checks the shipped config separately from the library
  // default. Keep the latter test and all explicit mode tests intact.
  const keysTest = path.join(wocDir, 'test', 'keys_test.cpp');
  if (fs.existsSync(keysTest)) {
    const original = fs.readFileSync(keysTest, 'utf8');
    const expected = 'ok("Cockpit+ ships with the map turn card off", shipped.str("turn_card") == "off");';
    if (!original.includes(expected)) {
      fs.writeFileSync(keysTest, replaceExactOrThrow(original,
        'ok("the turn card at the top as shipped", shipped.str("turn_card") == "top");',
        expected, 'test/keys_test.cpp'), 'utf8');
    }
  }
  wocConf = setIniLine(wocConf, 'idle_ms', '120000');
  wocConf = setIniLine(wocConf, 'stall_ms', '60000');
  fs.writeFileSync(wocConfPath, wocConf, 'utf8');

  // 3b. Scale/crop unhosted 1632x720 frame with live 1.0x..1.5x centered zoom in native 1088x480 mode
  patchNativeMapZoom(wocDir);
  // 3b2. Zero-extra-decode dynamic HUD junction crop overlay via /dev/shm/cockpit-hud-junction
  patchHudJunctionOverlay(wocDir);
  // 3c. Scale CarPlay physical mm proportionally with --res so 1632x720 stays at ~200 PPI (@2x, never @3x)
  patchCarplayPhysicalSize(wocDir);

  // 4. Patch patchd.js so --panel high defaults to 1632x720 when waze-on-cluster.conf sets tex_size = 1632x720
  // (Leaving mock unit tests without that conf expecting 1088x480 passing 100%)
  const patchdPath = path.join(wocDir, 'patch', 'patchd.js');
  let patchd = fs.readFileSync(patchdPath, 'utf8');
  if (patchd.indexOf('COCKPIT_FULLVIEW_RES') === -1) {
    patchd = replaceExactOrThrow(
      patchd,
      'function planArgs(panel, mode) {',
      [
        'function cockpitFullviewResArgs() {',
        '    try {',
        "        var cf = fs.existsSync('/var/opt/waze-on-cluster/current/waze-on-cluster.conf')",
        "            ? '/var/opt/waze-on-cluster/current/waze-on-cluster.conf'",
        "            : '/var/opt/waze-on-cluster/waze-on-cluster.conf';",
        "        if (fs.existsSync(cf) && /^\\s*tex_size\\s*=\\s*1632x720\\b/m.test(fs.readFileSync(cf, 'utf8'))) {",
        "            return ['--res', '1632x720', '--safe', '560x500+536+110'];",
        '        }',
        '    } catch (e) {}',
        '    return [];',
        '}',
        'function cockpitMigrateKeepArgs(rawArgs) {',
        '    var out = rawArgs.slice();',
        '    var fv = cockpitFullviewResArgs();',
        '    if (!fv.length) return out;',
        '    var pi = out.indexOf(\'--panel\');',
        '    if (pi !== -1 && out[pi + 1] !== \'high\') return out;',
        '    var ri = out.indexOf(\'--res\');',
        '    if (ri === -1) { out.push(\'--res\', \'1632x720\'); }',
        '    else if (out[ri + 1] === \'1088x480\') { out[ri + 1] = \'1632x720\'; }',
        '    var si = out.indexOf(\'--safe\');',
        '    if (si === -1) {',
        '        out.push(\'--safe\', \'560x500+536+110\');',
        '    } else if (si + 1 < out.length && (',
        '        out[si + 1] === \'840x570+396+40\' ||',
        '        out[si + 1] === \'690x490+380+110\' ||',
        '        out[si + 1] === \'504x368+286+72\' ||',
        '        out[si + 1] === \'8x368+534+72\' ||',
        '        out[si + 1] === \'12x552+801+108\'',
        '    )) {',
        '        out[si + 1] = \'560x500+536+110\';',
        '    }',
        '    return out;',
        '}',
        '/* COCKPIT_FULLVIEW_RES */',
        'function planArgs(panel, mode) {'
      ].join('\n'),
      'patch/patchd.js'
    );
    patchd = replaceExactOrThrow(
      patchd,
      "    var args = ['--panel', panel];",
      "    var args = ['--panel', panel].concat(panel === 'high' ? cockpitFullviewResArgs() : []);",
      'patch/patchd.js args'
    );
    if (patchd.indexOf('var keep = rec && rec.enabled === true && Array.isArray(rec.args) && rec.args.length ? rec.args : null;') !== -1) {
      patchd = replaceExactOrThrow(
        patchd,
        'var keep = rec && rec.enabled === true && Array.isArray(rec.args) && rec.args.length ? rec.args : null;',
        'var keep = rec && rec.enabled === true && Array.isArray(rec.args) && rec.args.length ? cockpitMigrateKeepArgs(rec.args) : null;',
        'patch/patchd.js keep migration'
      );
    }
    fs.writeFileSync(patchdPath, patchd, 'utf8');
  }

  // 4b. Backport PR #438 (90302d3): disable continuous DLT auto-follow during wireless CarPlay/AA
  patchDisableDltAutoFollow(wocDir);

  // 5. Bump waze-on-cluster SemVer (> 2.0.29 forks), ensure uninstallable & align app release/UI
  const wocCompPath = path.join(wocDir, 'component.json');
  const wocComp = JSON.parse(fs.readFileSync(wocCompPath, 'utf8'));
  wocComp.version = UPSTREAM_PINS.wazeOnClusterVersion;
  wocComp.uninstallable = true;
  wocComp.requires = Object.assign({}, wocComp.requires || {}, {
    'cluster-render': UPSTREAM_PINS.clusterRenderVersion
  });
  fs.writeFileSync(wocCompPath, JSON.stringify(wocComp, null, 2) + '\n', 'utf8');

  const wocRelPath = path.join(wocAppDir, 'release.json');
  if (fs.existsSync(wocRelPath)) {
    const wocRel = JSON.parse(fs.readFileSync(wocRelPath, 'utf8'));
    wocRel.requires = Object.assign({}, wocRel.requires || {}, {
      'waze-on-cluster': UPSTREAM_PINS.wazeOnClusterVersion
    });
    fs.writeFileSync(wocRelPath, JSON.stringify(wocRel, null, 2) + '\n', 'utf8');
  }

  // 6. Patch Maps on cluster UI (_outdated) so 1632x720 + 560x500+536+110 shows "Patched" instead of "Update needed"
  const wocCtrlPath = path.join(wocAppDir, 'src', 'waze_cluster_control.js');
  if (fs.existsSync(wocCtrlPath)) {
    let wocCtrl = fs.readFileSync(wocCtrlPath, 'utf8');
    if (wocCtrl.indexOf("'1632x720'") === -1) {
      wocCtrl = replaceExactOrThrow(
        wocCtrl,
        "(ps.res && ps.res !== SIZE) || ps.safe || ps.mapurl === 'outdated'",
        "(ps.res && ps.res !== SIZE && ps.res !== '1632x720') || (ps.safe && ps.safe !== '560x500+536+110') || ps.mapurl === 'outdated'",
        'apps/robertn_waze_cluster/src/waze_cluster_control.js'
      );
      fs.writeFileSync(wocCtrlPath, wocCtrl, 'utf8');
    }
  }
  const wocAppMetaPaths = [
    path.join(wocAppDir, 'package', 'package.json'),
    path.join(wocAppDir, 'mgu-app.json')
  ];
  for (const mp of wocAppMetaPaths) {
    if (fs.existsSync(mp)) {
      const mj = JSON.parse(fs.readFileSync(mp, 'utf8'));
      mj.version = UPSTREAM_PINS.robertnWazeAppVersion;
      fs.writeFileSync(mp, JSON.stringify(mj, null, 2) + '\n', 'utf8');
    }
  }

  return {
    clusterRenderVersion: crComp.version,
    wazeOnClusterVersion: wocComp.version,
    robertnWazeAppVersion: UPSTREAM_PINS.robertnWazeAppVersion
  };
}

function parseCli(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--idrive-apps' && argv[i + 1]) out.idriveApps = argv[++i];
  }
  return out;
}

if (require.main === module) {
  const opts = parseCli(process.argv.slice(2));
  if (!opts.idriveApps) {
    process.stderr.write('Usage: node native/fullview-patch.js --idrive-apps <dir>\n');
    process.exit(2);
  }
  const summary = {
    idriveApps: patchIdriveApps(path.resolve(opts.idriveApps))
  };
  console.log('[fullview-patch]', JSON.stringify(summary));
}

module.exports = {
  UPSTREAM_PINS,
  patchMapGeometry,
  patchFullviewMapUpload,
  patchHostVideoMask,
  patchNativeMapZoom,
  patchHudJunctionOverlay,
  patchDisableDltAutoFollow,
  patchIdriveApps
};
