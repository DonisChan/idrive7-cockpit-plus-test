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
  clusterRenderVersion: '2.9.15',
  wazeOnClusterVersion: '2.9.19',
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

const PURE_HUD_FILTER_CPP = [
  '/* COCKPIT_HUD_PURE_FILTER: Experimental Day/Night YUV420 HUD Pure Background Filter (v5.1) */',
  'namespace {',
  '/* Bit-exact O(1)-per-pixel separable 2D min filter (specialized r=1 & cache-friendly vertical pass) */',
  'void pure_min_filter_2d(const uint8_t *src, uint8_t *tmp, uint8_t *dst, uint32_t w, uint32_t h, int rx, int ry) {',
  '    if (w == 0 || h == 0) return;',
  '    if (rx <= 0) {',
  '        std::memcpy(tmp, src, (size_t)w * h);',
  '    } else if (rx == 1) {',
  '        for (uint32_t y = 0; y < h; y++) {',
  '            const uint8_t *srow = src + (size_t)y * w;',
  '            uint8_t *trow = tmp + (size_t)y * w;',
  '            if (w == 1) { trow[0] = srow[0]; continue; }',
  '            trow[0] = srow[0] < srow[1] ? srow[0] : srow[1];',
  '            for (uint32_t x = 1; x + 1 < w; x++) {',
  '                uint8_t m = srow[x - 1];',
  '                if (srow[x] < m) m = srow[x];',
  '                if (srow[x + 1] < m) m = srow[x + 1];',
  '                trow[x] = m;',
  '            }',
  '            trow[w - 1] = srow[w - 2] < srow[w - 1] ? srow[w - 2] : srow[w - 1];',
  '        }',
  '    } else {',
  '        uint16_t dq_idx[1024];',
  '        uint8_t dq_val[1024];',
  '        const int iw = (int)w;',
  '        for (uint32_t y = 0; y < h; y++) {',
  '            const uint8_t *srow = src + (size_t)y * w;',
  '            uint8_t *trow = tmp + (size_t)y * w;',
  '            if (w <= 1024) {',
  '                int head = 0, tail = 0;',
  '                const int init_end = rx < iw - 1 ? rx : iw - 1;',
  '                for (int k = 0; k <= init_end; k++) {',
  '                    const uint8_t v = srow[k];',
  '                    while (tail > head && dq_val[tail - 1] >= v) tail--;',
  '                    dq_idx[tail] = (uint16_t)k; dq_val[tail] = v; tail++;',
  '                }',
  '                for (int x = 0; x < iw; x++) {',
  '                    const int x0 = x - rx;',
  '                    if (head < tail && (int)dq_idx[head] < x0) head++;',
  '                    trow[x] = dq_val[head];',
  '                    const int nxt = x + rx + 1;',
  '                    if (nxt < iw) {',
  '                        const uint8_t v = srow[nxt];',
  '                        while (tail > head && dq_val[tail - 1] >= v) tail--;',
  '                        dq_idx[tail] = (uint16_t)nxt; dq_val[tail] = v; tail++;',
  '                    }',
  '                }',
  '            } else {',
  '                for (uint32_t x = 0; x < w; x++) {',
  '                    const int x0 = (int)x > rx ? (int)x - rx : 0;',
  '                    const int x1 = (int)x + rx < iw ? (int)x + rx : iw - 1;',
  '                    uint8_t m = 255;',
  '                    for (int k = x0; k <= x1; k++) { if (srow[k] < m) m = srow[k]; }',
  '                    trow[x] = m;',
  '                }',
  '            }',
  '        }',
  '    }',
  '    if (ry <= 0) {',
  '        std::memcpy(dst, tmp, (size_t)w * h);',
  '    } else if (ry == 1) {',
  '        for (uint32_t y = 0; y < h; y++) {',
  '            const uint8_t *r0 = tmp + (size_t)(y > 0 ? y - 1 : 0) * w;',
  '            const uint8_t *r1 = tmp + (size_t)y * w;',
  '            const uint8_t *r2 = tmp + (size_t)(y + 1 < h ? y + 1 : h - 1) * w;',
  '            uint8_t *drow = dst + (size_t)y * w;',
  '            for (uint32_t x = 0; x < w; x++) {',
  '                uint8_t m = r0[x];',
  '                if (r1[x] < m) m = r1[x];',
  '                if (r2[x] < m) m = r2[x];',
  '                drow[x] = m;',
  '            }',
  '        }',
  '    } else {',
  '        for (uint32_t y = 0; y < h; y++) {',
  '            const int y0 = (int)y > ry ? (int)y - ry : 0;',
  '            const int y1 = (int)y + ry < (int)h ? (int)y + ry : (int)h - 1;',
  '            uint8_t *drow = dst + (size_t)y * w;',
  '            std::memcpy(drow, tmp + (size_t)y0 * w, w);',
  '            for (int k = y0 + 1; k <= y1; k++) {',
  '                const uint8_t *srow = tmp + (size_t)k * w;',
  '                for (uint32_t x = 0; x < w; x++) { if (srow[x] < drow[x]) drow[x] = srow[x]; }',
  '            }',
  '        }',
  '    }',
  '}',
  '/* Bit-exact O(1)-per-pixel separable 2D max filter (specialized r=1 & cache-friendly vertical pass) */',
  'void pure_max_filter_2d(const uint8_t *src, uint8_t *tmp, uint8_t *dst, uint32_t w, uint32_t h, int rx, int ry) {',
  '    if (w == 0 || h == 0) return;',
  '    if (rx <= 0) {',
  '        std::memcpy(tmp, src, (size_t)w * h);',
  '    } else if (rx == 1) {',
  '        for (uint32_t y = 0; y < h; y++) {',
  '            const uint8_t *srow = src + (size_t)y * w;',
  '            uint8_t *trow = tmp + (size_t)y * w;',
  '            if (w == 1) { trow[0] = srow[0]; continue; }',
  '            trow[0] = srow[0] > srow[1] ? srow[0] : srow[1];',
  '            for (uint32_t x = 1; x + 1 < w; x++) {',
  '                uint8_t m = srow[x - 1];',
  '                if (srow[x] > m) m = srow[x];',
  '                if (srow[x + 1] > m) m = srow[x + 1];',
  '                trow[x] = m;',
  '            }',
  '            trow[w - 1] = srow[w - 2] > srow[w - 1] ? srow[w - 2] : srow[w - 1];',
  '        }',
  '    } else {',
  '        uint16_t dq_idx[1024];',
  '        uint8_t dq_val[1024];',
  '        const int iw = (int)w;',
  '        for (uint32_t y = 0; y < h; y++) {',
  '            const uint8_t *srow = src + (size_t)y * w;',
  '            uint8_t *trow = tmp + (size_t)y * w;',
  '            if (w <= 1024) {',
  '                int head = 0, tail = 0;',
  '                const int init_end = rx < iw - 1 ? rx : iw - 1;',
  '                for (int k = 0; k <= init_end; k++) {',
  '                    const uint8_t v = srow[k];',
  '                    while (tail > head && dq_val[tail - 1] <= v) tail--;',
  '                    dq_idx[tail] = (uint16_t)k; dq_val[tail] = v; tail++;',
  '                }',
  '                for (int x = 0; x < iw; x++) {',
  '                    const int x0 = x - rx;',
  '                    if (head < tail && (int)dq_idx[head] < x0) head++;',
  '                    trow[x] = dq_val[head];',
  '                    const int nxt = x + rx + 1;',
  '                    if (nxt < iw) {',
  '                        const uint8_t v = srow[nxt];',
  '                        while (tail > head && dq_val[tail - 1] <= v) tail--;',
  '                        dq_idx[tail] = (uint16_t)nxt; dq_val[tail] = v; tail++;',
  '                    }',
  '                }',
  '            } else {',
  '                for (uint32_t x = 0; x < w; x++) {',
  '                    const int x0 = (int)x > rx ? (int)x - rx : 0;',
  '                    const int x1 = (int)x + rx < iw ? (int)x + rx : iw - 1;',
  '                    uint8_t m = 0;',
  '                    for (int k = x0; k <= x1; k++) { if (srow[k] > m) m = srow[k]; }',
  '                    trow[x] = m;',
  '                }',
  '            }',
  '        }',
  '    }',
  '    if (ry <= 0) {',
  '        std::memcpy(dst, tmp, (size_t)w * h);',
  '    } else if (ry == 1) {',
  '        for (uint32_t y = 0; y < h; y++) {',
  '            const uint8_t *r0 = tmp + (size_t)(y > 0 ? y - 1 : 0) * w;',
  '            const uint8_t *r1 = tmp + (size_t)y * w;',
  '            const uint8_t *r2 = tmp + (size_t)(y + 1 < h ? y + 1 : h - 1) * w;',
  '            uint8_t *drow = dst + (size_t)y * w;',
  '            for (uint32_t x = 0; x < w; x++) {',
  '                uint8_t m = r0[x];',
  '                if (r1[x] > m) m = r1[x];',
  '                if (r2[x] > m) m = r2[x];',
  '                drow[x] = m;',
  '            }',
  '        }',
  '    } else {',
  '        for (uint32_t y = 0; y < h; y++) {',
  '            const int y0 = (int)y > ry ? (int)y - ry : 0;',
  '            const int y1 = (int)y + ry < (int)h ? (int)y + ry : (int)h - 1;',
  '            uint8_t *drow = dst + (size_t)y * w;',
  '            std::memcpy(drow, tmp + (size_t)y0 * w, w);',
  '            for (int k = y0 + 1; k <= y1; k++) {',
  '                const uint8_t *srow = tmp + (size_t)k * w;',
  '                for (uint32_t x = 0; x < w; x++) { if (srow[x] > drow[x]) drow[x] = srow[x]; }',
  '            }',
  '        }',
  '    }',
  '}',
  'void pure_mark_large_cc(const uint8_t *grid, uint8_t *out, uint8_t *vis, std::vector<int32_t> &q, std::vector<int32_t> &comp, uint32_t gw, uint32_t gh, uint32_t min_cells) {',
  '    const size_t n = (size_t)gw * gh;',
  '    std::memset(out, 0, n);',
  '    std::memset(vis, 0, n);',
  '    for (size_t idx = 0; idx < n; idx++) {',
  '        if (!grid[idx] || vis[idx]) continue;',
  '        size_t qh = 0, qt = 0, cn = 0;',
  '        vis[idx] = 1;',
  '        q[qt++] = (int32_t)idx;',
  '        while (qh < qt) {',
  '            const int32_t cur = q[qh++];',
  '            comp[cn++] = cur;',
  '            const uint32_t gx = (uint32_t)cur % gw, gy = (uint32_t)cur / gw;',
  '            if (gx > 0 && grid[cur - 1] && !vis[cur - 1]) { vis[cur - 1] = 1; q[qt++] = cur - 1; }',
  '            if (gx + 1 < gw && grid[cur + 1] && !vis[cur + 1]) { vis[cur + 1] = 1; q[qt++] = cur + 1; }',
  '            if (gy > 0 && grid[cur - gw] && !vis[cur - gw]) { vis[cur - gw] = 1; q[qt++] = cur - (int32_t)gw; }',
  '            if (gy + 1 < gh && grid[cur + gw] && !vis[cur + gw]) { vis[cur + gw] = 1; q[qt++] = cur + (int32_t)gw; }',
  '        }',
  '        if (cn >= min_cells) { for (size_t i = 0; i < cn; i++) out[comp[i]] = 1; }',
  '    }',
  '}',
  'void pure_dilate_asym(const uint8_t *src, uint8_t *dst, uint32_t gw, uint32_t gh, int rxL, int rxR, int ryU, int ryD) {',
  '    std::memset(dst, 0, (size_t)gw * gh);',
  '    for (uint32_t gy = 0; gy < gh; gy++) {',
  '        for (uint32_t gx = 0; gx < gw; gx++) {',
  '            if (!src[(size_t)gy * gw + gx]) continue;',
  '            const int y0 = (int)gy > ryU ? (int)gy - ryU : 0;',
  '            const int y1 = (int)gy + ryD < (int)gh ? (int)gy + ryD : (int)gh - 1;',
  '            const int x0 = (int)gx > rxL ? (int)gx - rxL : 0;',
  '            const int x1 = (int)gx + rxR < (int)gw ? (int)gx + rxR : (int)gw - 1;',
  '            for (int ny = y0; ny <= y1; ny++) {',
  '                for (int nx = x0; nx <= x1; nx++) dst[(size_t)ny * gw + (size_t)nx] = 1;',
  '            }',
  '        }',
  '    }',
  '}',
  'void pure_enclosed_mask(const uint8_t *mask, uint8_t *out, uint8_t *ld, uint8_t *rd, uint8_t *ud, uint8_t *dd, uint32_t bw, uint32_t bh, uint8_t max_r, bool relaxed) {',
  '    const size_t n = (size_t)bw * bh;',
  '    std::memset(out, 0, n);',
  '    const uint8_t kInf = 255;',
  '    for (uint32_t y = 0; y < bh; y++) {',
  '        const size_t row = (size_t)y * bw;',
  '        uint8_t d = kInf;',
  '        for (uint32_t x = 0; x < bw; x++) { d = mask[row + x] ? 0 : (d < kInf ? (uint8_t)(d + 1) : kInf); ld[row + x] = d; }',
  '        d = kInf;',
  '        for (int x = (int)bw - 1; x >= 0; x--) { d = mask[row + (size_t)x] ? 0 : (d < kInf ? (uint8_t)(d + 1) : kInf); rd[row + (size_t)x] = d; }',
  '    }',
  '    for (uint32_t x = 0; x < bw; x++) {',
  '        uint8_t d = kInf;',
  '        for (uint32_t y = 0; y < bh; y++) { const size_t i = (size_t)y * bw + x; d = mask[i] ? 0 : (d < kInf ? (uint8_t)(d + 1) : kInf); ud[i] = d; }',
  '        d = kInf;',
  '        for (int y = (int)bh - 1; y >= 0; y--) { const size_t i = (size_t)y * bw + x; d = mask[i] ? 0 : (d < kInf ? (uint8_t)(d + 1) : kInf); dd[i] = d; }',
  '    }',
  '    const int max_span = (int)max_r * 2;',
  '    for (size_t i = 0; i < n; i++) {',
  '        const bool lr = ld[i] <= max_r && rd[i] <= max_r && ((int)ld[i] + (int)rd[i]) <= max_span;',
  '        const bool ud_ok = ud[i] <= max_r && dd[i] <= max_r && ((int)ud[i] + (int)dd[i]) <= max_span;',
  '        if (relaxed) {',
  '            if ((lr && ud_ok) || (lr && (ud[i] <= max_r || dd[i] <= max_r)) || (ud_ok && (ld[i] <= max_r || rd[i] <= max_r))) out[i] = 1;',
  '        } else if (lr && ud_ok) {',
  '            out[i] = 1;',
  '        }',
  '    }',
  '}',
  'static inline float pure_clampf(float v, float lo, float hi) { return v < lo ? lo : (v > hi ? hi : v); }',
  'static inline float pure_smoothstep(float t) { const float x = pure_clampf(t, 0.0f, 1.0f); return x * x * (3.0f - 2.0f * x); }',
  '}  // namespace',
  '',
  'bool AtlasScaler::pure_hud_filter(uint8_t *d, const uint8_t *rlut) {',
  '    const uint32_t w = dw_, h = dh_;',
  '    if (w < 16 || h < 16 || w > 800 || h > 480) return false;',
  '    const uint32_t bw = w >> 1, bh = h >> 1;',
  '    const uint32_t gw = (w + 7u) >> 3, gh = (h + 7u) >> 3;',
  '    const size_t n = (size_t)w * h, bn = (size_t)bw * bh, gn = (size_t)gw * gh;',
  '    if (pure_ws_.w != w || pure_ws_.h != h) {',
  '        try {',
  '            pure_ws_.w = w; pure_ws_.h = h;',
  '            pure_ws_.blk_red.assign(bn, 0); pure_ws_.blk_red_sealed.assign(bn, 0);',
  '            pure_ws_.blk_green.assign(bn, 0); pure_ws_.blk_green_sealed.assign(bn, 0);',
  '            pure_ws_.blk_yellow.assign(bn, 0); pure_ws_.blk_sem.assign(bn, 0);',
  '            pure_ws_.blk_cyan.assign(bn, 0); pure_ws_.blk_asphalt.assign(bn, 0);',
  '            pure_ws_.blk_route_gain.assign(bn, 0); pure_ws_.route_tmp.assign(bn, 0); pure_ws_.route_sm.assign(bn, 0);',
  '            pure_ws_.light_anchor.assign(bn, 0);',
  '            pure_ws_.enc_red.assign(bn, 0); pure_ws_.enc_green.assign(bn, 0); pure_ws_.enc_yellow.assign(bn, 0);',
  '            pure_ws_.tight_red.assign(bn, 0); pure_ws_.near_cyan.assign(bn, 0); pure_ws_.in_light_pill.assign(bn, 0);',
  '            pure_ws_.big_asphalt.assign(bn, 0); pure_ws_.road_dil.assign(bn, 0); pure_ws_.road_int_blk.assign(bn, 0);',
  '            pure_ws_.b_tmp.assign(bn, 0); pure_ws_.b_vis.assign(bn, 0);',
  '            pure_ws_.ld.assign(bn, 0); pure_ws_.rd.assign(bn, 0); pure_ws_.ud.assign(bn, 0); pure_ws_.dd.assign(bn, 0);',
  '            pure_ws_.q.assign(bn > gn ? bn : gn, 0); pure_ws_.comp.assign(bn > gn ? bn : gn, 0);',
  '            pure_ws_.cell_warm.assign(gn, 0); pure_ws_.cell_bright.assign(gn, 0);',
  '            pure_ws_.warm_grid.assign(gn, 0); pure_ws_.bright_grid.assign(gn, 0);',
  '            pure_ws_.raw_big_warm.assign(gn, 0); pure_ws_.big_warm.assign(gn, 0);',
  '            pure_ws_.under_warm.assign(gn, 0); pure_ws_.big_bright.assign(gn, 0);',
  '            pure_ws_.cell_nsky.assign(gn, 0); pure_ws_.nsky_grid.assign(gn, 0); pure_ws_.nsky_mask.assign(gn, 0);',
  '            pure_ws_.min_y3.assign(n, 0); pure_ws_.min_y4.assign(n, 0); pure_ws_.min_y6.assign(n, 0);',
  '            pure_ws_.p_tmp.assign(n, 0); pure_ws_.road_int.assign(n, 0);',
  '            pure_ws_.road_core.clear(); pure_ws_.dark_only.clear(); pure_ws_.dark_bound.clear(); pure_ws_.dark_enc.clear();',
  '            pure_ws_.pix_gain.assign(n, 0); pure_ws_.clean_gain.assign(n, 0); pure_ws_.final_gain.assign(n, 0);',
  '            pure_ws_.pix_flags.assign(n, 0);',
  '            pure_ws_.soft_gain.assign(n, 0.0f); pure_ws_.sky_mask.assign(n, 0.0f);',
  '        } catch (...) { pure_ws_.w = pure_ws_.h = 0; return false; }',
  '    }',
  '    uint8_t *Y = d;',
  '    uint8_t *Ubase = d + n;',
  '    uint8_t *Vbase = Ubase + bw;',
  '    const uint32_t sky_y = (uint32_t)((h * 27u + 50u) / 100u);',
  '    uint32_t hist[256] = {0};',
  '    uint32_t bright_cnt = 0, sub_tot = 0;',
  '    for (uint32_t y = 0; y < h; y += 2) {',
  '        const uint32_t cy = y >> 1;',
  '        const uint8_t *yr = Y + (size_t)y * w;',
  '        const uint8_t *ur = Ubase + (size_t)cy * w, *vr = Vbase + (size_t)cy * w;',
  '        for (uint32_t x = 0; x < w; x += 2) {',
  '            const uint8_t yv = yr[x];',
  '            hist[yv]++;',
  '            sub_tot++;',
  '            if (yv >= 165) {',
  '                const uint32_t cx = x >> 1;',
  '                const int ch = std::abs((int)ur[cx] - 128) + std::abs((int)vr[cx] - 128);',
  '                if (ch <= 32) bright_cnt++;',
  '            }',
  '        }',
  '    }',
  '    int mode = 0;',
  '    for (int v = 1; v < 256; v++) { if (hist[v] > hist[mode]) mode = v; }',
  '    const uint32_t bright_pct = (bright_cnt * 100u) / std::max<uint32_t>(1u, sub_tot);',
  '    const int64_t now_ms = (pure_clock_override_ms_ >= 0)',
  '        ? pure_clock_override_ms_',
  '        : std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now().time_since_epoch()).count();',
  '    /* C058-R1: bright_pct + steady_clock ms temporal hysteresis (immune to 3D dark asphalt mode jumps & 1-frame white flashes) */',
  '    if (pure_day_state_ < 0) {',
  '        pure_day_state_ = bright_pct >= 18u ? 1 : 0;',
  '        pure_day_streak_ = pure_night_streak_ = 0;',
  '        pure_day_since_ms_ = pure_night_since_ms_ = 0;',
  '    } else if (pure_day_state_ == 0) {',
  '        if (bright_pct >= 22u) {',
  '            if (pure_day_streak_ == 0) pure_day_since_ms_ = now_ms;',
  '            pure_day_streak_++;',
  '            if (pure_day_streak_ >= 4 && (now_ms - pure_day_since_ms_) >= 800) {',
  '                pure_day_state_ = 1;',
  '                pure_day_streak_ = 0;',
  '                pure_day_since_ms_ = 0;',
  '            }',
  '        } else {',
  '            pure_day_streak_ = 0;',
  '            pure_day_since_ms_ = 0;',
  '        }',
  '        pure_night_streak_ = 0;',
  '        pure_night_since_ms_ = 0;',
  '    } else {',
  '        if (bright_pct <= 9u) {',
  '            if (pure_night_streak_ == 0) pure_night_since_ms_ = now_ms;',
  '            pure_night_streak_++;',
  '            if (pure_night_streak_ >= 5 && (now_ms - pure_night_since_ms_) >= 1200) {',
  '                pure_day_state_ = 0;',
  '                pure_night_streak_ = 0;',
  '                pure_night_since_ms_ = 0;',
  '            }',
  '        } else {',
  '            pure_night_streak_ = 0;',
  '            pure_night_since_ms_ = 0;',
  '        }',
  '        pure_day_streak_ = 0;',
  '        pure_day_since_ms_ = 0;',
  '    }',
  '    const bool is_day = (pure_day_state_ == 1);',
  '    const uint32_t eff_sky_y = is_day ? sky_y : 0u;',
  '    auto &ws = pure_ws_;',
  '    /* HUD Visual Purity v5.1 Auto (mode 1) Daytime: Continuous Day Soft + Smooth 3D Sky + 2D Green Road vs Park Distinction */',
  '    if (hud_filter_ == 1 && is_day) {',
  '        const uint32_t top_h = std::max<uint32_t>(8u, (h * 14u + 50u) / 100u);',
  '        uint32_t top_sky = 0, top_rt = 0, top_tot = 0;',
  '        for (uint32_t y = 0; y < top_h; y += 2) {',
  '            const uint32_t cy = y >> 1;',
  '            const uint8_t *yr = Y + (size_t)y * w, *ur = Ubase + (size_t)cy * w, *vr = Vbase + (size_t)cy * w;',
  '            for (uint32_t x = 0; x < w; x += 2) {',
  '                const uint32_t cx = x >> 1;',
  '                const int yv = yr[x], uc = ur[cx], vc = vr[cx];',
  '                const int ch = std::abs(uc - 128) + std::abs(vc - 128);',
  '                top_tot++;',
  '                if ((uc >= 144 && vc <= 116 && yv >= 110) || (uc >= 136 && vc <= 136 && yv >= 175 && ch <= 34)) top_sky++;',
  '                if ((vc >= 160 && (vc - uc) >= 42) || (uc <= 134 && vc <= 104 && ch >= 30) || (uc <= 92 && vc >= 132)) top_rt++;',
  '            }',
  '        }',
  '        const float top_sky_ratio = (float)top_sky / (float)std::max<uint32_t>(1u, top_tot);',
  '        const float rt_gate = (top_rt * 100u < std::max<uint32_t>(1u, top_tot) * 2u) ? 1.0f : 0.0f;',
  '        const float sky_target = rt_gate * pure_smoothstep((top_sky_ratio - 0.25f) / 0.25f);',
  '        if (pure_sky_strength_ < 0.0f) pure_sky_strength_ = sky_target;',
  '        else pure_sky_strength_ = pure_sky_strength_ * 0.75f + sky_target * 0.25f;',
  '        /* C058-R1: 8x8 cell pastel-green coverage >=65% + 4-neighbor erosion + radius-1 dilation separates large parks from thin 2D green roads */',
  '        std::memset(ws.cell_bright.data(), 0, gn);',
  '        for (uint32_t y = 0; y < h; y++) {',
  '            const uint32_t cy = y >> 1, gy = y >> 3;',
  '            const size_t row = (size_t)y * w;',
  '            const uint8_t *ur = Ubase + (size_t)cy * w, *vr = Vbase + (size_t)cy * w;',
  '            for (uint32_t x = 0; x < w; x++) {',
  '                const uint32_t cx = x >> 1;',
  '                const int yv = Y[row + x], uc = ur[cx], vc = vr[cx];',
  '                const int ch = std::abs(uc - 128) + std::abs(vc - 128);',
  '                if (yv >= 155 && vc <= 116 && uc >= 106 && uc <= 140 && ch >= 12) {',
  '                    const size_t gi = (size_t)gy * gw + (x >> 3);',
  '                    if (ws.cell_bright[gi] < 255) ws.cell_bright[gi]++;',
  '                }',
  '            }',
  '        }',
  '        for (uint32_t gy = 0; gy < gh; gy++) {',
  '            const uint32_t ch_px = std::min<uint32_t>(8u, h - (gy << 3));',
  '            for (uint32_t gx = 0; gx < gw; gx++) {',
  '                const uint32_t cw_px = std::min<uint32_t>(8u, w - (gx << 3));',
  '                const uint32_t area = cw_px * ch_px;',
  '                const size_t gi = (size_t)gy * gw + gx;',
  '                ws.bright_grid[gi] = ((uint32_t)ws.cell_bright[gi] * 100u >= area * 65u) ? 1 : 0;',
  '            }',
  '        }',
  '        std::memset(ws.big_bright.data(), 0, gn);',
  '        for (uint32_t gy = 0; gy < gh; gy++) {',
  '            for (uint32_t gx = 0; gx < gw; gx++) {',
  '                const size_t gi = (size_t)gy * gw + gx;',
  '                if (!ws.bright_grid[gi]) continue;',
  '                const bool okL = (gx == 0) || ws.bright_grid[gi - 1] != 0;',
  '                const bool okR = (gx + 1 >= gw) || ws.bright_grid[gi + 1] != 0;',
  '                const bool okU = (gy == 0) || ws.bright_grid[gi - gw] != 0;',
  '                const bool okD = (gy + 1 >= gh) || ws.bright_grid[gi + gw] != 0;',
  '                if (okL && okR && okU && okD) ws.big_bright[gi] = 1;',
  '            }',
  '        }',
  '        pure_dilate_asym(ws.big_bright.data(), ws.warm_grid.data(), gw, gh, 1, 1, 1, 1);',
  '        const uint32_t top_f = std::max<uint32_t>(18u, (h * 12u + 50u) / 100u);',
  '        const uint32_t bot_f = std::max<uint32_t>(14u, (h * 8u + 50u) / 100u);',
  '        const uint32_t side_f = std::max<uint32_t>(18u, (w * 8u + 50u) / 100u);',
  '        pure_min_filter_2d(Y, ws.p_tmp.data(), ws.min_y4.data(), w, h, 4, 4);',
  '        const float sky_full = (float)h * 0.27f;',
  '        const float sky_end = (float)h * 0.35f;',
  '        for (uint32_t y = 0; y < h; y++) {',
  '            const uint32_t cy = y >> 1, gy = y >> 3;',
  '            const size_t row = (size_t)y * w;',
  '            const uint8_t *ur = Ubase + (size_t)cy * w, *vr = Vbase + (size_t)cy * w;',
  '            float vy = 1.0f;',
  '            if (y < top_f) vy *= pure_smoothstep((float)y / (float)top_f);',
  '            if (h - 1u - y < bot_f) vy *= pure_smoothstep((float)(h - 1u - y) / (float)bot_f);',
  '            const float sky_env = (pure_sky_strength_ > 0.005f && (float)y < sky_end)',
  '                ? pure_sky_strength_ * ((float)y <= sky_full ? 1.0f : (1.0f - pure_smoothstep(((float)y - sky_full) / (sky_end - sky_full))))',
  '                : 0.0f;',
  '            for (uint32_t x = 0; x < w; x++) {',
  '                const uint32_t cx = x >> 1;',
  '                const size_t pi = row + x;',
  '                const uint32_t dx = x < (w - 1u - x) ? x : (w - 1u - x);',
  '                const float vx = dx < side_f ? pure_smoothstep((float)dx / (float)side_f) : 1.0f;',
  '                const float vig = vx * vy;',
  '                const int yv = Y[pi], uc = ur[cx], vc = vr[cx];',
  '                const int ch = std::abs(uc - 128) + std::abs(vc - 128);',
  '                const float vivid = pure_smoothstep(((float)ch - 26.0f) / 24.0f);',
  '                float sm = 0.0f;',
  '                if (sky_env > 0.0f) {',
  '                    const float blue_m = pure_smoothstep(((float)uc - 134.0f) / 14.0f) * pure_smoothstep((124.0f - (float)vc) / 14.0f);',
  '                    const float pale_m = (1.0f - pure_smoothstep(((float)ch - 26.0f) / 12.0f)) * pure_smoothstep(((float)yv - 145.0f) / 30.0f);',
  '                    const float not_pill = pure_smoothstep(((float)ws.min_y4[pi] - 84.0f) / 24.0f);',
  '                    sm = sky_env * (blue_m > pale_m ? blue_m : pale_m) * not_pill;',
  '                }',
  '                const bool in_park = ws.warm_grid[(size_t)gy * gw + (x >> 3)] != 0;',
  '                const bool is_2d_green_road = !in_park && yv >= 155 && vc <= 114 && uc >= 114 && uc <= 138 && ch >= 14;',
  '                const float grass_m = is_2d_green_road ? 0.0f : (pure_smoothstep(((float)yv - 142.0f) / 24.0f) * pure_smoothstep(((float)vc - 92.0f) / 14.0f) *',
  '                    pure_smoothstep((138.0f - (float)uc) / 12.0f) * pure_smoothstep(((float)uc - 96.0f) / 12.0f));',
  '                float eff_vivid = vivid * (1.0f - sm) * (1.0f - grass_m * 0.75f);',
  '                if (is_2d_green_road) {',
  '                    const float road_g = pure_smoothstep(((float)ch - 14.0f) / 18.0f) * (1.0f - sm);',
  '                    if (road_g > eff_vivid) eff_vivid = road_g;',
  '                }',
  '                const float on_dark = 1.0f - pure_smoothstep(((float)ws.min_y4[pi] - 62.0f) / 36.0f);',
  '                const float road_fg = on_dark * pure_smoothstep(((float)yv - 80.0f) / 50.0f);',
  '                const float keep_fg = eff_vivid > road_fg ? eff_vivid : road_fg;',
  '                const float bright_bg = pure_smoothstep(((float)yv - 105.0f) / 65.0f);',
  '                const float bg_fac = 1.0f - (1.0f - keep_fg) * bright_bg * 0.92f;',
  '                const float sky_mul = 1.0f - sm * 0.97f;',
  '                const float g = bg_fac * sky_mul * vig;',
  '                ws.sky_mask[pi] = sm;',
  '                ws.soft_gain[pi] = g;',
  '                ws.pix_flags[pi] = is_2d_green_road ? 1 : 0;',
  '                int ny = (int)(yv * g + 0.5f);',
  '                if (ny < 0) ny = 0; else if (ny > 255) ny = 255;',
  '                Y[pi] = rlut ? rlut[(uint8_t)ny] : (uint8_t)ny;',
  '            }',
  '        }',
  '        for (uint32_t cy = 0; cy < bh; cy++) {',
  '            const size_t y0 = (size_t)(cy << 1) * w, y1 = y0 + w;',
  '            uint8_t *ur = Ubase + (size_t)cy * w, *vr = Vbase + (size_t)cy * w;',
  '            for (uint32_t cx = 0; cx < bw; cx++) {',
  '                const uint32_t x = cx << 1;',
  '                const size_t p0 = y0 + x, p1 = p0 + 1, p2 = y1 + x, p3 = p2 + 1;',
  '                const float gm = std::max(std::max(ws.soft_gain[p0], ws.soft_gain[p1]), std::max(ws.soft_gain[p2], ws.soft_gain[p3]));',
  '                const float sm = std::max(std::max(ws.sky_mask[p0], ws.sky_mask[p1]), std::max(ws.sky_mask[p2], ws.sky_mask[p3]));',
  '                const bool any_2d_road = (ws.pix_flags[p0] | ws.pix_flags[p1] | ws.pix_flags[p2] | ws.pix_flags[p3]) != 0;',
  '                const int uc = (int)ur[cx] - 128, vc = (int)vr[cx] - 128;',
  '                const int ch = std::abs(uc) + std::abs(vc);',
  '                const float boost = (sm < 0.25f) ? (any_2d_road ? 1.35f : (ch >= 28 ? 1.18f : 1.0f)) : 1.0f;',
  '                const float mul = gm * boost;',
  '                int nu = (int)(128.0f + (float)uc * mul + 0.5f);',
  '                int nv = (int)(128.0f + (float)vc * mul + 0.5f);',
  '                if (nu < 0) nu = 0; else if (nu > 255) nu = 255;',
  '                if (nv < 0) nv = 0; else if (nv > 255) nv = 255;',
  '                ur[cx] = rlut ? rlut[(uint8_t)nu] : (uint8_t)nu;',
  '                vr[cx] = rlut ? rlut[(uint8_t)nv] : (uint8_t)nv;',
  '            }',
  '        }',
  '        return true;',
  '    }',
  '    /* HUD Visual Purity v5.1 Pure (Night for Auto+Pure, Day for Pure mode 2) */',
  '    std::memset(ws.blk_red.data(), 0, bn); std::memset(ws.blk_green.data(), 0, bn);',
  '    std::memset(ws.blk_yellow.data(), 0, bn); std::memset(ws.blk_sem.data(), 0, bn);',
  '    std::memset(ws.blk_cyan.data(), 0, bn); std::memset(ws.blk_asphalt.data(), 0, bn);',
  '    std::memset(ws.blk_route_gain.data(), 0, bn * sizeof(uint16_t));',
  '    std::memset(ws.cell_warm.data(), 0, gn); std::memset(ws.cell_bright.data(), 0, gn);',
  '    std::memset(ws.cell_nsky.data(), 0, gn); std::memset(ws.nsky_grid.data(), 0, gn); std::memset(ws.nsky_mask.data(), 0, gn);',
  '    const uint32_t nsky_h = (uint32_t)((h * 28u + 50u) / 100u);',
  '    const uint32_t nsky_top_h = (uint32_t)((h * 20u + 50u) / 100u);',
  '    for (uint32_t cy = 0; cy < bh; cy++) {',
  '        const uint32_t y = cy << 1, gy = y >> 3;',
  '        const uint8_t *ur = Ubase + (size_t)cy * w;',
  '        const uint8_t *vr = Vbase + (size_t)cy * w;',
  '        const uint8_t *y0 = Y + (size_t)y * w, *y1 = y0 + w;',
  '        for (uint32_t cx = 0; cx < bw; cx++) {',
  '            const uint32_t x = cx << 1, gx = x >> 3;',
  '            const size_t bi = (size_t)cy * bw + cx, gi = (size_t)gy * gw + gx;',
  '            const int a0 = y0[x], a1 = y0[x + 1], a2 = y1[x], a3 = y1[x + 1];',
  '            const int ymax = std::max(std::max(a0, a1), std::max(a2, a3));',
  '            const int ym = (a0 + a1 + a2 + a3) >> 2;',
  '            const int uc = ur[cx], vc = vr[cx];',
  '            const int chroma = std::abs(uc - 128) + std::abs(vc - 128);',
  '            const bool is_red = vc >= 170 && (vc - uc) >= 50 && ymax >= 55;',
  '            const bool is_yellow = y >= eff_sky_y && uc <= 88 && vc >= 132 && vc <= 162 && ymax >= 120;',
  '            const bool is_grass = ym >= 138 && vc >= 88 && uc >= 98 && uc <= 138;',
  '            const bool is_emerald = vc <= 98 && chroma >= 30 && ymax >= 60 && !is_grass && !(y < eff_sky_y && uc >= 136);',
  '            const bool is_cyan = y >= eff_sky_y && uc >= 146 && vc <= 116 && ymax >= 86;',
  '            const bool is_blue = y >= eff_sky_y && uc >= 156 && vc <= 134 && ymax >= 65;',
  '            const bool is_purple = y >= eff_sky_y && uc >= 146 && vc >= 138 && (uc + vc) >= 292 && ymax >= 60;',
  '            int rg = 0;',
  '            if (!is_grass && !(y < eff_sky_y && uc >= 136) && vc <= 104 && chroma >= 26 && ymax >= 55) {',
  '                const int eg = vc <= 94 ? 256 : (104 - vc) * 256 / 10; if (eg > rg) rg = eg;',
  '            }',
  '            if (y >= eff_sky_y && uc <= 92 && vc >= 130 && vc <= 164 && ymax >= 110) {',
  '                const int yg = uc <= 84 ? 256 : (92 - uc) * 256 / 8; if (yg > rg) rg = yg;',
  '            }',
  '            if (y >= eff_sky_y && uc >= 140 && vc <= 116 && chroma >= 26 && ymax >= 80) {',
  '                const int cg = uc >= 148 ? 256 : (uc - 140) * 256 / 8; if (cg > rg) rg = cg;',
  '            }',
  '            if (y >= eff_sky_y && uc >= 148 && vc <= 134 && ymax >= 65) {',
  '                const int bg = uc >= 156 ? 256 : (uc - 148) * 256 / 8; if (bg > rg) rg = bg;',
  '            }',
  '            if (is_purple) {',
  '                const int pg = (uc + vc) >= 304 ? 256 : ((uc + vc) - 292) * 256 / 12; if (pg > rg) rg = pg;',
  '            }',
  '            ws.blk_route_gain[bi] = (uint16_t)rg;',
  '            if (is_red) ws.blk_red[bi] = 1;',
  '            if (is_emerald && uc <= 134 && ymax >= 85) ws.blk_green[bi] = 1;',
  '            if (is_cyan) ws.blk_cyan[bi] = 1;',
  '            if (is_red || is_yellow || is_emerald || is_cyan || is_blue || is_purple) ws.blk_sem[bi] = 1;',
  '            if (y >= eff_sky_y && ym <= 78 && uc >= 134 && vc <= 125) ws.blk_asphalt[bi] = 1;',
  '            if (uc >= 89 && uc <= 122 && vc >= 134 && vc <= 168 && ym >= 70 && ym <= 228) ws.cell_warm[gi]++;',
  '            if ((ym >= 145 && chroma <= 26) || is_grass) ws.cell_bright[gi]++;',
  '            if (!is_day && y < nsky_h && uc >= 134 && vc <= 122 && ym >= 40 && ym <= 215 && chroma >= 14 && !is_red && !is_emerald && !is_yellow) ws.cell_nsky[gi]++;',
  '        }',
  '    }',
  '    for (size_t i = 0; i < gn; i++) {',
  '        ws.warm_grid[i] = ws.cell_warm[i] >= 3 ? 1 : 0;',
  '        ws.bright_grid[i] = ws.cell_bright[i] >= 6 ? 1 : 0;',
  '    }',
  '    if (!is_day) {',
  '        const uint32_t nsky_gy_max = (nsky_h + 7u) >> 3;',
  '        const uint32_t nsky_top_gy = (nsky_top_h + 7u) >> 3;',
  '        for (uint32_t gy = 0; gy < nsky_gy_max && gy < gh; gy++) {',
  '            for (uint32_t gx = 0; gx < gw; gx++) {',
  '                const size_t gi = (size_t)gy * gw + gx;',
  '                if (ws.cell_nsky[gi] >= 10) ws.nsky_grid[gi] = 1;',
  '            }',
  '        }',
  '        std::memset(ws.b_vis.data(), 0, gn);',
  '        for (uint32_t gy = 0; gy < nsky_gy_max && gy < gh; gy++) {',
  '            for (uint32_t gx = 0; gx < gw; gx++) {',
  '                const size_t gi = (size_t)gy * gw + gx;',
  '                if (!ws.nsky_grid[gi]) continue;',
  '                const bool okL = (gx == 0) || ws.nsky_grid[gi - 1] != 0;',
  '                const bool okR = (gx + 1 >= gw) || ws.nsky_grid[gi + 1] != 0;',
  '                const bool okU = (gy == 0) || ws.nsky_grid[gi - gw] != 0;',
  '                const bool okD = (gy + 1 >= nsky_gy_max || gy + 1 >= gh) || ws.nsky_grid[gi + gw] != 0;',
  '                if (okL && okR && okU && okD) ws.b_vis[gi] = 1;',
  '            }',
  '        }',
  '        /* Keep eroded components touching top 20% that span >=50% of frame width (true horizon sky strip, never a narrow route) */',
  '        std::memset(ws.nsky_grid.data(), 0, gn);',
  '        const uint32_t min_sky_span = std::max<uint32_t>(4u, (gw + 1u) >> 1);',
  '        for (uint32_t gy = 0; gy < nsky_top_gy && gy < gh; gy++) {',
  '            for (uint32_t gx = 0; gx < gw; gx++) {',
  '                const size_t idx = (size_t)gy * gw + gx;',
  '                if (!ws.b_vis[idx] || ws.nsky_grid[idx]) continue;',
  '                size_t qh = 0, qt = 0, cn = 0;',
  '                uint32_t min_gx = gx, max_gx = gx;',
  '                ws.nsky_grid[idx] = 2; ws.q[qt++] = (int32_t)idx;',
  '                while (qh < qt) {',
  '                    const int32_t cur = ws.q[qh++];',
  '                    ws.comp[cn++] = cur;',
  '                    const uint32_t cx0 = (uint32_t)cur % gw, cy0 = (uint32_t)cur / gw;',
  '                    if (cx0 < min_gx) min_gx = cx0;',
  '                    if (cx0 > max_gx) max_gx = cx0;',
  '                    if (cx0 > 0 && ws.b_vis[cur - 1] && !ws.nsky_grid[cur - 1]) { ws.nsky_grid[cur - 1] = 2; ws.q[qt++] = cur - 1; }',
  '                    if (cx0 + 1 < gw && ws.b_vis[cur + 1] && !ws.nsky_grid[cur + 1]) { ws.nsky_grid[cur + 1] = 2; ws.q[qt++] = cur + 1; }',
  '                    if (cy0 > 0 && ws.b_vis[cur - gw] && !ws.nsky_grid[cur - gw]) { ws.nsky_grid[cur - gw] = 2; ws.q[qt++] = cur - (int32_t)gw; }',
  '                    if (cy0 + 1 < gh && ws.b_vis[cur + gw] && !ws.nsky_grid[cur + gw]) { ws.nsky_grid[cur + gw] = 2; ws.q[qt++] = cur + (int32_t)gw; }',
  '                }',
  '                const uint8_t keep = (max_gx - min_gx + 1u >= min_sky_span) ? 1 : 0;',
  '                for (size_t i = 0; i < cn; i++) ws.nsky_grid[ws.comp[i]] = keep;',
  '            }',
  '        }',
  '        pure_dilate_asym(ws.nsky_grid.data(), ws.nsky_mask.data(), gw, gh, 1, 1, 1, 1);',
  '    }',
  '    pure_mark_large_cc(ws.warm_grid.data(), ws.raw_big_warm.data(), ws.b_vis.data(), ws.q, ws.comp, gw, gh, 8);',
  '    pure_dilate_asym(ws.raw_big_warm.data(), ws.big_warm.data(), gw, gh, 1, 1, 1, 1);',
  '    pure_dilate_asym(ws.raw_big_warm.data(), ws.under_warm.data(), gw, gh, 1, 3, 1, 3);',
  '    pure_mark_large_cc(ws.bright_grid.data(), ws.big_bright.data(), ws.b_vis.data(), ws.q, ws.comp, gw, gh, 10);',
  '    for (uint32_t cy = 0; cy < bh; cy++) {',
  '        const uint32_t y = cy << 1, gy = y >> 3;',
  '        const uint8_t *ur = Ubase + (size_t)cy * w, *vr = Vbase + (size_t)cy * w;',
  '        const uint8_t *y0 = Y + (size_t)y * w, *y1 = y0 + w;',
  '        for (uint32_t cx = 0; cx < bw; cx++) {',
  '            const size_t bi = (size_t)cy * bw + cx, gi = (size_t)gy * gw + (cx >> 2);',
  '            const int uc = ur[cx], vc = vr[cx];',
  '            const uint32_t x = cx << 1;',
  '            const int ymax = std::max(std::max((int)y0[x], (int)y0[x + 1]), std::max((int)y1[x], (int)y1[x + 1]));',
  '            if (!ws.big_warm[gi] && !ws.under_warm[gi]) {',
  '                if (!ws.blk_red[bi] && vc >= 156 && (vc - uc) >= 38) { ws.blk_red[bi] = 1; ws.blk_sem[bi] = 1; }',
  '                if (vc >= 150 && (vc - uc) >= 42 && ymax >= 40) {',
  '                    const uint16_t drg = (uint16_t)(vc >= 162 ? 256 : (vc - 150) * 256 / 12);',
  '                    if (drg > ws.blk_route_gain[bi]) ws.blk_route_gain[bi] = drg;',
  '                    if (vc >= 158) ws.blk_sem[bi] = 1;',
  '                }',
  '            }',
  '            if (!ws.big_warm[gi] && uc <= 96 && vc >= 132 && vc <= 168 && ymax >= 100) ws.blk_yellow[bi] = 1;',
  '        }',
  '    }',
  '    std::memcpy(ws.blk_red_sealed.data(), ws.blk_red.data(), bn);',
  '    std::memcpy(ws.blk_green_sealed.data(), ws.blk_green.data(), bn);',
  '    for (uint32_t cy = 0; cy < bh; cy++) {',
  '        const uint32_t gy = (cy << 1) >> 3;',
  '        const uint8_t *ur = Ubase + (size_t)cy * w, *vr = Vbase + (size_t)cy * w;',
  '        const size_t row = (size_t)cy * bw;',
  '        for (uint32_t cx = 0; cx < bw; cx++) {',
  '            const size_t bi = row + cx;',
  '            const int uc = ur[cx], vc = vr[cx];',
  '            if (!ws.blk_red[bi]) {',
  '                const size_t gi = (size_t)gy * gw + (cx >> 2);',
  '                if (!ws.big_warm[gi] && !ws.under_warm[gi] && vc >= 142 && (vc - uc) >= 24) {',
  '                    if ((cx > 0 && ws.blk_red[bi - 1]) || (cx + 1 < bw && ws.blk_red[bi + 1]) ||',
  '                        (cy > 0 && ws.blk_red[bi - bw]) || (cy + 1 < bh && ws.blk_red[bi + bw])) ws.blk_red_sealed[bi] = 1;',
  '                }',
  '            }',
  '            if (!ws.blk_green[bi] && vc <= 114 && uc <= 136) {',
  '                if ((cx > 0 && ws.blk_green[bi - 1]) || (cx + 1 < bw && ws.blk_green[bi + 1]) ||',
  '                    (cy > 0 && ws.blk_green[bi - bw]) || (cy + 1 < bh && ws.blk_green[bi + bw])) ws.blk_green_sealed[bi] = 1;',
  '            }',
  '        }',
  '    }',
  '    const uint16_t *route_grid = ws.blk_route_gain.data();',
  '    if (is_day) {',
  '        for (uint32_t cy = 0; cy < bh; cy++) {',
  '            const size_t r = (size_t)cy * bw;',
  '            for (uint32_t cx = 0; cx < bw; cx++) {',
  '                const uint16_t c = ws.blk_route_gain[r + cx];',
  '                const uint16_t l = cx > 0 ? ws.blk_route_gain[r + cx - 1] : c;',
  '                const uint16_t rr = cx + 1 < bw ? ws.blk_route_gain[r + cx + 1] : c;',
  '                ws.route_tmp[r + cx] = (uint16_t)((l + c * 2u + rr) >> 2);',
  '            }',
  '        }',
  '        for (uint32_t cy = 0; cy < bh; cy++) {',
  '            const size_t r = (size_t)cy * bw, ru = cy > 0 ? r - bw : r, rd = cy + 1 < bh ? r + bw : r;',
  '            for (uint32_t cx = 0; cx < bw; cx++) {',
  '                const uint16_t orig = ws.blk_route_gain[r + cx];',
  '                const uint16_t s = (uint16_t)((ws.route_tmp[ru + cx] + ws.route_tmp[r + cx] * 2u + ws.route_tmp[rd + cx]) >> 2);',
  '                ws.route_sm[r + cx] = orig >= 220u ? orig : s;',
  '            }',
  '        }',
  '        route_grid = ws.route_sm.data();',
  '    }',
  '    pure_enclosed_mask(ws.blk_red_sealed.data(), ws.enc_red.data(), ws.ld.data(), ws.rd.data(), ws.ud.data(), ws.dd.data(), bw, bh, 7, true);',
  '    pure_enclosed_mask(ws.blk_green_sealed.data(), ws.enc_green.data(), ws.ld.data(), ws.rd.data(), ws.ud.data(), ws.dd.data(), bw, bh, 5, false);',
  '    pure_enclosed_mask(ws.blk_yellow.data(), ws.enc_yellow.data(), ws.ld.data(), ws.rd.data(), ws.ud.data(), ws.dd.data(), bw, bh, 5, false);',
  '    pure_max_filter_2d(ws.blk_red_sealed.data(), ws.b_tmp.data(), ws.tight_red.data(), bw, bh, 1, 1);',
  '    pure_max_filter_2d(ws.blk_cyan.data(), ws.b_tmp.data(), ws.near_cyan.data(), bw, bh, 2, 2);',
  '    for (size_t i = 0; i < bn; i++) ws.light_anchor[i] = (ws.blk_green[i] || ws.blk_red_sealed[i]) ? 1 : 0;',
  '    pure_max_filter_2d(ws.light_anchor.data(), ws.b_tmp.data(), ws.in_light_pill.data(), bw, bh, 14, 5);',
  '    const uint32_t top_band_h = (uint32_t)((h * 15u + 50u) / 100u);',
  '    uint32_t top_rt = 0, top_rt_tot = 0, top_ed = 0, top_ed_tot = 0;',
  '    for (uint32_t cy = 0; cy < (top_band_h >> 1); cy++) {',
  '        const size_t row = (size_t)cy * bw;',
  '        for (uint32_t cx = 0; cx < bw; cx++) { top_rt_tot++; if (ws.blk_route_gain[row + cx] >= 180) top_rt++; }',
  '    }',
  '    for (uint32_t y = 4; y < top_band_h; y += 2) {',
  '        const uint32_t cy = y >> 1, gy = y >> 3;',
  '        const uint8_t *yr = Y + (size_t)y * w, *ur = Ubase + (size_t)cy * w, *vr = Vbase + (size_t)cy * w;',
  '        for (uint32_t x = 2; x + 2 < w; x += 2) {',
  '            const size_t gi = (size_t)gy * gw + (x >> 3);',
  '            if (ws.big_warm[gi] || ws.under_warm[gi]) continue;',
  '            const uint32_t cx = x >> 1;',
  '            const int ch = std::abs((int)ur[cx] - 128) + std::abs((int)vr[cx] - 128);',
  '            top_ed_tot++;',
  '            if (ch <= 28 && std::abs((int)yr[x] - (int)yr[x + 2]) >= 22) top_ed++;',
  '        }',
  '    }',
  '    const bool use_sky_fade = is_day && !((top_rt * 1000u >= std::max<uint32_t>(1u, top_rt_tot) * 15u) || (top_ed * 100u >= std::max<uint32_t>(1u, top_ed_tot) * 8u));',
  '    pure_min_filter_2d(Y, ws.p_tmp.data(), ws.min_y3.data(), w, h, 3, 3);',
  '    pure_min_filter_2d(ws.min_y3.data(), ws.p_tmp.data(), ws.min_y4.data(), w, h, 1, 1);',
  '    pure_min_filter_2d(ws.min_y4.data(), ws.p_tmp.data(), ws.min_y6.data(), w, h, 2, 1);',
  '    pure_mark_large_cc(ws.blk_asphalt.data(), ws.big_asphalt.data(), ws.b_vis.data(), ws.q, ws.comp, bw, bh, 18);',
  '    pure_max_filter_2d(ws.big_asphalt.data(), ws.b_tmp.data(), ws.road_dil.data(), bw, bh, 3, 2);',
  '    pure_min_filter_2d(ws.road_dil.data(), ws.b_tmp.data(), ws.road_int_blk.data(), bw, bh, 3, 2);',
  '    std::memset(ws.road_int.data(), 0, n);',
  '    for (uint32_t y = eff_sky_y; y < h; y++) {',
  '        const size_t row = (size_t)y * w, brow = (size_t)(y >> 1) * bw;',
  '        for (uint32_t x = 0; x < w; x++) { if (ws.road_int_blk[brow + (x >> 1)]) ws.road_int[row + x] = 1; }',
  '    }',
  '    const uint8_t *road_core = ws.road_int.data();',
  '    if (is_day) {',
  '        if (ws.road_core.size() != n) {',
  '            try {',
  '                ws.road_core.assign(n, 0); ws.dark_only.assign(n, 0); ws.dark_bound.assign(n, 0); ws.dark_enc.assign(n, 0);',
  '            } catch (...) { pure_ws_.w = pure_ws_.h = 0; return false; }',
  '        }',
  '        pure_min_filter_2d(ws.road_int.data(), ws.p_tmp.data(), ws.road_core.data(), w, h, 1, 1);',
  '        road_core = ws.road_core.data();',
  '        std::memset(ws.dark_only.data(), 0, n);',
  '        std::memset(ws.dark_bound.data(), 0, n);',
  '        std::memset(ws.dark_enc.data(), 0, n);',
  '        for (uint32_t y = 0; y < h; y++) {',
  '            const size_t row = (size_t)y * w, brow = (size_t)(y >> 1) * bw;',
  '            for (uint32_t x = 0; x < w; x++) {',
  '                const size_t pi = row + x, bi = brow + (x >> 1);',
  '                if (Y[pi] <= 76) ws.dark_only[pi] = 1;',
  '                if (Y[pi] <= 76 || ws.blk_red_sealed[bi] || ws.blk_green_sealed[bi]) ws.dark_bound[pi] = 1;',
  '            }',
  '        }',
  '        for (uint32_t y = 0; y < h; y++) {',
  '            const size_t row = (size_t)y * w;',
  '            for (uint32_t x = 0; x < w; x++) {',
  '                const size_t pi = row + x;',
  '                if (ws.dark_only[pi] || ws.min_y3[pi] > 80) continue;',
  '                bool dL = false, dR = false, dU = false, dD = false;',
  '                for (uint32_t k = 1; k <= 7 && x >= k; k++) { if (ws.dark_bound[pi - k]) { dL = true; break; } }',
  '                for (uint32_t k = 1; k <= 7 && x + k < w; k++) { if (ws.dark_bound[pi + k]) { dR = true; break; } }',
  '                if (dL && dR) { ws.dark_enc[pi] = 1; continue; }',
  '                for (uint32_t k = 1; k <= 6 && y >= k; k++) { if (ws.dark_bound[pi - (size_t)k * w]) { dU = true; break; } }',
  '                for (uint32_t k = 1; k <= 6 && y + k < h; k++) { if (ws.dark_bound[pi + (size_t)k * w]) { dD = true; break; } }',
  '                if (dU && dD) ws.dark_enc[pi] = 1;',
  '            }',
  '        }',
  '    }',
  '    const int road_lo = is_day ? 92 : std::min(72, mode + 10);',
  '    const int road_hi = is_day ? 148 : road_lo + 56;',
  '    for (uint32_t y = 0; y < h; y++) {',
  '        const uint32_t cy = y >> 1, gy = y >> 3;',
  '        const size_t row = (size_t)y * w;',
  '        const uint8_t *ur = Ubase + (size_t)cy * w, *vr = Vbase + (size_t)cy * w;',
  '        const int sky_fade = !use_sky_fade ? 256 : (y < eff_sky_y ? 0 : (y < eff_sky_y + 12 ? (int)(y - eff_sky_y) * 256 / 12 : 256));',
  '        for (uint32_t x = 0; x < w; x++) {',
  '            const uint32_t cx = x >> 1;',
  '            const size_t bi = (size_t)cy * bw + cx, gi = (size_t)gy * gw + (x >> 3), pi = row + x;',
  '            const int yv = Y[pi], uc = ur[cx], vc = vr[cx];',
  '            const int chroma = std::abs(uc - 128) + std::abs(vc - 128);',
  '            const bool is_red = ws.blk_red_sealed[bi] != 0;',
  '            const bool is_enc = ws.enc_red[bi] || ws.enc_green[bi] || ws.enc_yellow[bi];',
  '            const bool is_tred = ws.tight_red[bi] != 0;',
  '            const bool in_warm = ws.big_warm[gi] != 0, in_uwarm = ws.under_warm[gi] != 0;',
  '            const bool in_bright = ws.big_bright[gi] != 0, in_lpill = ws.in_light_pill[bi] != 0;',
  '            const bool in_road = road_core[pi] != 0;',
  '            int route_g = route_grid[bi];',
  '            if (route_g > 0 && !is_red) {',
  '                const int yf = yv <= 46 ? 0 : (yv >= 74 ? 256 : (yv - 46) * 256 / 28);',
  '                route_g = (route_g * yf) >> 8;',
  '            }',
  '            const bool in_tdark = ws.min_y3[pi] <= 66;',
  '            const bool in_rdark = y >= eff_sky_y && ws.min_y6[pi] <= 62;',
  '            const bool pill_gate = is_day ? (ws.dark_enc[pi] != 0) : in_tdark;',
  '            const bool is_lg_digit = pill_gate && in_lpill && vc <= 118 && uc <= 136 && yv >= 72 && (yv - (int)ws.min_y3[pi]) >= 18;',
  '            const bool is_red_digit = is_day && pill_gate && in_lpill && vc >= 132 && yv >= 72 && (yv - (int)ws.min_y3[pi]) >= 18;',
  '            const bool is_cam_txt = pill_gate && in_lpill && yv >= 105 && chroma <= 26;',
  '            const bool is_road_w = !is_day && in_tdark && yv > road_lo && chroma <= 26 && !in_bright && !in_uwarm;',
  '            int g = 0; uint8_t fl = 0;',
  '            if (is_red || is_enc) { g = 256; fl |= 8; }',
  '            else if (is_lg_digit || is_red_digit) { g = 256; fl |= 1 | 8; }',
  '            else if (is_cam_txt) { g = yv >= 135 ? 256 : (yv - 105) * 256 / 30; if (g >= 180) fl |= 1; fl |= 8; }',
  '            else if (in_warm || (in_uwarm && !is_tred && !in_lpill && !in_road)) { g = route_g; }',
  '            else {',
  '                g = route_g;',
  '                if (in_road && chroma <= 28) {',
  '                    const int dy = yv - (int)ws.min_y4[pi];',
  '                    const int dlo = is_day ? 22 : 11, dhi = is_day ? 64 : 42;',
  '                    if (dy > dlo) {',
  '                        const int t = dy >= dhi ? 256 : (dy - dlo) * 256 / (dhi - dlo);',
  '                        const int lg = is_day ? (int)(pure_smoothstep((float)t / 256.0f) * 256.0f + 0.5f) : ((t + ((t * t) >> 8)) >> 1);',
  '                        if (lg > g) g = lg;',
  '                        if (lg >= 96 && yv < 185) fl |= 2;',
  '                    }',
  '                }',
  '                if (is_road_w) {',
  '                    int rg;',
  '                    if (yv >= road_hi) rg = 256;',
  '                    else { const int t = (yv - road_lo) * 256 / (road_hi - road_lo); rg = (t + ((t * t) >> 8)) >> 1; }',
  '                    if (rg > g) g = rg;',
  '                    if (in_lpill || y < eff_sky_y + 35) { if (yv >= 135) fl |= 1; fl |= 8; }',
  '                } else if (is_day) {',
  '                    if (ws.near_cyan[bi] && !in_bright && yv >= 135 && chroma <= 26) { g = 256; fl |= 8; }',
  '                    else if (in_road && ws.dark_enc[pi] && yv >= 120 && chroma <= 24) {',
  '                        const int ag = yv >= 165 ? 256 : (yv - 120) * 256 / 45; if (ag > g) g = ag;',
  '                    }',
  '                } else {',
  '                    if (in_bright && (in_uwarm || y < eff_sky_y || bright_pct >= 22u)) g = 0;',
  '                    else if (in_rdark && yv > road_lo) {',
  '                        const int t = yv >= road_hi ? 256 : (yv - road_lo) * 256 / (road_hi - road_lo);',
  '                        const int ng = (t + ((t * t) >> 8)) >> 1; if (ng > g) g = ng;',
  '                    } else if (!in_bright && y >= eff_sky_y && yv >= 175 && chroma <= 20) {',
  '                        const int pg = yv >= 198 ? 256 : (yv - 175) * 256 / 23; if (pg > g) g = pg; fl |= 8;',
  '                    } else if (ws.near_cyan[bi] && yv >= 115 && !(bright_pct >= 22u && y < sky_y)) g = 256;',
  '                }',
  '            }',
  '            if (sky_fade < 256 && !(is_red || is_enc || is_lg_digit || is_red_digit || is_cam_txt || (ws.blk_sem[bi] && uc <= 132))) g = (g * sky_fade) >> 8;',
  '            if (use_sky_fade && is_day && y >= sky_y && y < sky_y + 20 && g > 0 &&',
  '                !(is_red || is_enc || is_lg_digit || is_red_digit || is_cam_txt || in_road || in_lpill || ws.blk_sem[bi])) {',
  '                g = g < 160 ? 0 : g * (int)(y - sky_y) / 20;',
  '            }',
  '            /* C058-R1 / T082: Suppress large bright-ground & top-sky blast during pending Night->Day hysteresis / 1-frame white flash */',
  '            if (!is_day && bright_pct >= 22u && g > 0 &&',
  '                !(is_red || is_enc || is_lg_digit || is_red_digit || is_cam_txt || route_g >= 128)) {',
  '                if (in_bright || (y < sky_y && uc >= 134 && vc <= 122)) g = 0;',
  '            }',
  '            /* C058-R1: Night 3D top-28% blue sky strip suppression (preserving traffic lights, pills, white lanes & routes) */',
  '            if (!is_day && y < nsky_h && ws.nsky_mask[gi] && g > 0 &&',
  '                !(is_red || is_enc || is_lg_digit || is_red_digit || is_cam_txt || ws.blk_yellow[bi] || (ws.blk_green[bi] && vc <= 104))) {',
  '                if (uc >= 132 && vc <= 124) {',
  '                    const uint32_t fade_start = (nsky_h > 12u) ? (nsky_h - 12u) : 0u;',
  '                    if (y < fade_start) g = 0;',
  '                    else g = (g * (int)(y - fade_start)) / 12;',
  '                }',
  '            }',
  '            ws.pix_gain[pi] = (uint16_t)g;',
  '            ws.pix_flags[pi] = fl;',
  '        }',
  '    }',
  '    std::memcpy(ws.clean_gain.data(), ws.pix_gain.data(), n * sizeof(uint16_t));',
  '    for (uint32_t y = 1; y + 1 < h; y++) {',
  '        const size_t row = (size_t)y * w;',
  '        for (uint32_t x = 1; x + 1 < w; x++) {',
  '            const size_t pi = row + x;',
  '            if (ws.pix_gain[pi] == 0 || (ws.pix_flags[pi] & 8)) continue;',
  '            if (route_grid[(size_t)(y >> 1) * bw + (x >> 1)] > 40u) continue;',
  '            int cnt = 0;',
  '            cnt += (ws.pix_gain[pi - w - 1] >= 48) + (ws.pix_gain[pi - w] >= 48) + (ws.pix_gain[pi - w + 1] >= 48);',
  '            cnt += (ws.pix_gain[pi - 1] >= 48) + (ws.pix_gain[pi + 1] >= 48);',
  '            cnt += (ws.pix_gain[pi + w - 1] >= 48) + (ws.pix_gain[pi + w] >= 48) + (ws.pix_gain[pi + w + 1] >= 48);',
  '            if (cnt < 3) ws.clean_gain[pi] = 0;',
  '        }',
  '    }',
  '    for (uint32_t y = 0; y < h; y++) {',
  '        const size_t row = (size_t)y * w;',
  '        for (uint32_t x = 0; x < w; x++) {',
  '            const size_t pi = row + x;',
  '            const uint16_t c = ws.clean_gain[pi];',
  '            if ((ws.pix_flags[pi] & 8) || c >= 250) { ws.final_gain[pi] = c; }',
  '            else {',
  '                uint32_t sum = (uint32_t)c * 4u, wt = 4u;',
  '                if (x > 0) { sum += ws.clean_gain[pi - 1]; wt++; }',
  '                if (x + 1 < w) { sum += ws.clean_gain[pi + 1]; wt++; }',
  '                if (y > 0) { sum += ws.clean_gain[pi - w]; wt++; }',
  '                if (y + 1 < h) { sum += ws.clean_gain[pi + w]; wt++; }',
  '                ws.final_gain[pi] = (uint16_t)(sum / wt);',
  '            }',
  '        }',
  '    }',
  '    const uint32_t top_f = std::max<uint32_t>(10u, std::min<uint32_t>(18u, (h * 9u + 50u) / 100u));',
  '    const uint32_t side_f = w >= 64u ? 10u : 0u;',
  '    const uint32_t bot_f = h >= 64u ? (is_day ? 10u : 8u) : 0u;',
  '    for (uint32_t y = 0; y < h; y++) {',
  '        const bool in_top = y < top_f;',
  '        const bool in_bot = bot_f > 0u && (y + bot_f >= h);',
  '        const size_t row = (size_t)y * w;',
  '        for (uint32_t x = 0; x < w; x++) {',
  '            const bool in_side = side_f > 0u && (x < side_f || x + side_f >= w);',
  '            if (!in_top && !in_bot && !in_side) continue;',
  '            const size_t pi = row + x;',
  '            uint32_t g = ws.final_gain[pi];',
  '            if (g == 0u) continue;',
  '            if (in_top) {',
  '                const uint32_t t = ((ws.pix_flags[pi] & 8) && y >= 4u) ? std::min<uint32_t>(256u, (y * 256u) / 6u) : ((y * 256u) / top_f);',
  '                const uint32_t fg = (t * t * (768u - (t << 1))) >> 16;',
  '                g = (g * fg) >> 8;',
  '            }',
  '            if (in_bot && g > 0u) {',
  '                const uint32_t dy = h - 1u - y;',
  '                const uint32_t t = (dy * 256u) / bot_f;',
  '                const uint32_t fg = (t * t * (768u - (t << 1))) >> 16;',
  '                g = (g * fg) >> 8;',
  '            }',
  '            if (in_side && g > 0u) {',
  '                const uint32_t dx = x < side_f ? x : (w - 1u - x);',
  '                const uint32_t t = (dx * 256u) / side_f;',
  '                const uint32_t fg = (t * t * (768u - (t << 1))) >> 16;',
  '                g = (g * fg) >> 8;',
  '            }',
  '            ws.final_gain[pi] = (uint16_t)g;',
  '        }',
  '    }',
  '    for (size_t pi = 0; pi < n; pi++) {',
  '        const uint16_t kv = ws.final_gain[pi];',
  '        if (kv == 0) { Y[pi] = 0; }',
  '        else {',
  '            int ny = kv >= 256 ? (int)Y[pi] : (((int)Y[pi] * (int)kv) >> 8);',
  '            const uint8_t fl = ws.pix_flags[pi];',
  '            if ((fl & 1) && ny >= 90 && ny < 220) ny = std::min(232, ny + ((225 - ny) >> 2));',
  '            else if ((fl & 2) && ny >= 42 && ny < 205) ny = std::min(215, ny + ((205 - ny) * (is_day ? 25 : 35)) / 100);',
  '            Y[pi] = rlut ? rlut[(uint8_t)ny] : (uint8_t)ny;',
  '        }',
  '    }',
  '    for (uint32_t cy = 0; cy < bh; cy++) {',
  '        const size_t y0 = (size_t)(cy << 1) * w, y1 = y0 + w;',
  '        uint8_t *ur = Ubase + (size_t)cy * w, *vr = Vbase + (size_t)cy * w;',
  '        for (uint32_t cx = 0; cx < bw; cx++) {',
  '            const uint32_t x = cx << 1;',
  '            const size_t p0 = y0 + x, p1 = p0 + 1, p2 = y1 + x, p3 = p2 + 1;',
  '            const uint16_t g0 = ws.final_gain[p0], g1 = ws.final_gain[p1], g2 = ws.final_gain[p2], g3 = ws.final_gain[p3];',
  '            const uint16_t km = std::max(std::max(g0, g1), std::max(g2, g3));',
  '            if (km == 0) {',
  '                ur[cx] = rlut ? rlut[128] : 128; vr[cx] = rlut ? rlut[128] : 128;',
  '            } else {',
  '                const bool any_d = (g0 && (ws.pix_flags[p0] & 4)) || (g1 && (ws.pix_flags[p1] & 4)) || (g2 && (ws.pix_flags[p2] & 4)) || (g3 && (ws.pix_flags[p3] & 4));',
  '                const bool any_c = (g0 && !(ws.pix_flags[p0] & 4)) || (g1 && !(ws.pix_flags[p1] & 4)) || (g2 && !(ws.pix_flags[p2] & 4)) || (g3 && !(ws.pix_flags[p3] & 4));',
  '                if (any_d && !any_c) {',
  '                    ur[cx] = rlut ? rlut[128] : 128; vr[cx] = rlut ? rlut[128] : 128;',
  '                } else if (km < 256) {',
  '                    const uint8_t nu = (uint8_t)(128 + ((((int)ur[cx] - 128) * (int)km) >> 8));',
  '                    const uint8_t nv = (uint8_t)(128 + ((((int)vr[cx] - 128) * (int)km) >> 8));',
  '                    ur[cx] = rlut ? rlut[nu] : nu; vr[cx] = rlut ? rlut[nv] : nv;',
  '                } else if (rlut) {',
  '                    ur[cx] = rlut[ur[cx]]; vr[cx] = rlut[vr[cx]];',
  '                }',
  '            }',
  '        }',
  '    }',
  '    return true;',
  '}'
].join('\n');

function patchHudPureFilter(wocDir) {
  // 1. atlas_scale.h: PureHudWorkspace, set_hud_filter, ScaleShape fields & operator==
  const ashPath = path.join(wocDir, 'src', 'atlas_scale.h');
  if (fs.existsSync(ashPath)) {
    let ash = fs.readFileSync(ashPath, 'utf8');
    if (ash.indexOf('COCKPIT_HUD_PURE_FILTER') === -1) {
      ash = replaceExactOrThrow(
        ash,
        '    void set_black_background(bool on) { black_bg_ = on; bg_ = -1; }',
        [
          '    void set_black_background(bool on) { black_bg_ = on; bg_ = -1; }',
          '    /* COCKPIT_HUD_PURE_FILTER */',
          '    void set_hud_filter(uint8_t mode) { if (hud_filter_ != mode) { hud_filter_ = mode; pure_day_state_ = -1; pure_day_streak_ = 0; pure_night_streak_ = 0; pure_day_since_ms_ = 0; pure_night_since_ms_ = 0; pure_sky_strength_ = -1.0f; } }',
          '    int pure_day_state() const { return pure_day_state_; }',
          '    void set_pure_clock_override_ms(int64_t ms) { pure_clock_override_ms_ = ms; }'
        ].join('\n'),
        'waze-on-cluster/src/atlas_scale.h setter'
      );
      ash = replaceExactOrThrow(
        ash,
        '    bool key_background(uint8_t *d, const uint8_t *rlut);',
        [
          '    bool key_background(uint8_t *d, const uint8_t *rlut);',
          '    struct PureHudWorkspace {',
          '        uint32_t w = 0, h = 0;',
          '        std::vector<uint8_t> blk_red, blk_red_sealed, blk_green, blk_green_sealed, blk_yellow, blk_sem, blk_cyan, blk_asphalt;',
          '        std::vector<uint16_t> blk_route_gain, route_tmp, route_sm;',
          '        std::vector<uint8_t> light_anchor, enc_red, enc_green, enc_yellow, tight_red, near_cyan, in_light_pill;',
          '        std::vector<uint8_t> big_asphalt, road_dil, road_int_blk, b_tmp, b_vis, ld, rd, ud, dd;',
          '        std::vector<int32_t> q, comp;',
          '        std::vector<uint8_t> cell_warm, cell_bright, warm_grid, bright_grid, raw_big_warm, big_warm, under_warm, big_bright;',
          '        std::vector<uint8_t> cell_nsky, nsky_grid, nsky_mask;',
          '        std::vector<uint8_t> min_y3, min_y4, min_y6, p_tmp, road_int, road_core, dark_only, dark_bound, dark_enc, pix_flags;',
          '        std::vector<uint16_t> pix_gain, clean_gain, final_gain;',
          '        std::vector<float> soft_gain, sky_mask;',
          '    };',
          '    uint8_t hud_filter_ = 0;',
          '    int pure_day_state_ = -1;',
          '    int pure_day_streak_ = 0;',
          '    int pure_night_streak_ = 0;',
          '    int64_t pure_day_since_ms_ = 0;',
          '    int64_t pure_night_since_ms_ = 0;',
          '    int64_t pure_clock_override_ms_ = -1;',
          '    float pure_sky_strength_ = -1.0f;',
          '    PureHudWorkspace pure_ws_;',
          '    bool pure_hud_filter(uint8_t *d, const uint8_t *rlut);'
        ].join('\n'),
        'waze-on-cluster/src/atlas_scale.h members'
      );
      ash = replaceExactOrThrow(
        ash,
        '    bool black = false;\n    bool operator==(const ScaleShape &o) const\n    {\n        return w == o.w && h == o.h && dw == o.dw && dh == o.dh && crop_x == o.crop_x && crop_y == o.crop_y &&\n               crop_w == o.crop_w && crop_h == o.crop_h && level_bits == o.level_bits && radius == o.radius &&\n               black == o.black;\n    }',
        [
          '    bool black = false;',
          '    uint8_t hud_filter = 0;',
          '    bool hud_junc_bypass = false;',
          '    bool operator==(const ScaleShape &o) const',
          '    {',
          '        return w == o.w && h == o.h && dw == o.dw && dh == o.dh && crop_x == o.crop_x && crop_y == o.crop_y &&',
          '               crop_w == o.crop_w && crop_h == o.crop_h && level_bits == o.level_bits && radius == o.radius &&',
          '               black == o.black && hud_filter == o.hud_filter && hud_junc_bypass == o.hud_junc_bypass;',
          '    }'
        ].join('\n'),
        'waze-on-cluster/src/atlas_scale.h ScaleShape'
      );
      fs.writeFileSync(ashPath, ash, 'utf8');
    }
  }

  // 2. atlas_scale.cpp: include <algorithm>/<cstdlib>, reset hysteresis on configure, route in scale() & ScaleWorker::run()
  const ascPath = path.join(wocDir, 'src', 'atlas_scale.cpp');
  if (fs.existsSync(ascPath)) {
    let asc = fs.readFileSync(ascPath, 'utf8');
    if (asc.indexOf('COCKPIT_HUD_PURE_FILTER') === -1) {
      asc = replaceExactOrThrow(
        asc,
        '#include <cstring>\n',
        '#include <algorithm>\n#include <chrono>\n#include <cstdlib>\n#include <cstring>\n',
        'waze-on-cluster/src/atlas_scale.cpp includes'
      );
      asc = replaceExactOrThrow(
        asc,
        '    rows_.resize(y_rows > c_rows ? y_rows : c_rows);\n    acc_.resize(dw_);\n    return true;',
        '    rows_.resize(y_rows > c_rows ? y_rows : c_rows);\n    acc_.resize(dw_);\n    pure_day_state_ = -1;\n    pure_day_streak_ = 0;\n    pure_night_streak_ = 0;\n    pure_day_since_ms_ = 0;\n    pure_night_since_ms_ = 0;\n    pure_sky_strength_ = -1.0f;\n    return true;',
        'waze-on-cluster/src/atlas_scale.cpp configure reset'
      );
      asc = replaceExactOrThrow(
        asc,
        '    const bool rounded = black_bg_ && key_background(d, round_lut);',
        '    const bool rounded = (hud_filter_ == 1 || hud_filter_ == 2) ? pure_hud_filter(d, round_lut) : (black_bg_ && key_background(d, round_lut));',
        'waze-on-cluster/src/atlas_scale.cpp scale route'
      );
      asc = replaceExactOrThrow(
        asc,
        '                scaler_.set_black_background(shape_.black);',
        '                scaler_.set_black_background(shape_.black);\n                scaler_.set_hud_filter(shape_.hud_junc_bypass ? 0 : shape_.hud_filter);',
        'waze-on-cluster/src/atlas_scale.cpp worker shape'
      );
      asc = replaceExactOrThrow(
        asc,
        'ScaleWorker::~ScaleWorker()',
        PURE_HUD_FILTER_CPP + '\n\nScaleWorker::~ScaleWorker()',
        'waze-on-cluster/src/atlas_scale.cpp pure_hud_filter impl'
      );
      fs.writeFileSync(ascPath, asc, 'utf8');
    }
  }

  // 3. map_feed.h & map_feed.cpp: FeedConfig/FeedStatus hud_filter, set_hud_filter, junction bypass
  const mfhPath = path.join(wocDir, 'src', 'map_feed.h');
  if (fs.existsSync(mfhPath)) {
    let mfh = fs.readFileSync(mfhPath, 'utf8');
    if (mfh.indexOf('COCKPIT_HUD_PURE_FILTER') === -1) {
      mfh = replaceExactOrThrow(
        mfh,
        '    bool hud_black_background = true;',
        '    bool hud_black_background = true;\n    /* COCKPIT_HUD_PURE_FILTER */\n    uint8_t hud_filter = 0;',
        'waze-on-cluster/src/map_feed.h FeedConfig'
      );
      mfh = replaceExactOrThrow(
        mfh,
        '    bool hud_keep_shown = false;   /* the HUD map kept shown over the stock HMI\'s pop-ups */',
        '    bool hud_keep_shown = false;   /* the HUD map kept shown over the stock HMI\'s pop-ups */\n    uint8_t hud_filter = 0;',
        'waze-on-cluster/src/map_feed.h FeedStatus'
      );
      mfh = replaceExactOrThrow(
        mfh,
        '    void set_hud_keep_shown(bool keep);',
        '    void set_hud_keep_shown(bool keep);\n    void set_hud_filter(uint8_t mode);',
        'waze-on-cluster/src/map_feed.h set_hud_filter'
      );
      fs.writeFileSync(mfhPath, mfh, 'utf8');
    }
  }
  const mfPath = path.join(wocDir, 'src', 'map_feed.cpp');
  if (fs.existsSync(mfPath)) {
    let mf = fs.readFileSync(mfPath, 'utf8');
    if (mf.indexOf('COCKPIT_HUD_PURE_FILTER') === -1) {
      mf = replaceExactOrThrow(
        mf,
        '        shape_.radius = jh / 14 > 6 ? jh / 14 : 6;\n        shape_.black = true;',
        '        shape_.radius = jh / 14 > 6 ? jh / 14 : 6;\n        shape_.black = true;\n        /* COCKPIT_HUD_PURE_FILTER */\n        shape_.hud_filter = 0;\n        shape_.hud_junc_bypass = true;',
        'waze-on-cluster/src/map_feed.cpp junction bypass'
      );
      mf = replaceExactOrThrow(
        mf,
        '        shape_.radius = cfg_.hud_round_corners ? (sh / 12 > 6 ? sh / 12 : 6) : 0;\n        shape_.black = cfg_.hud_black_background;',
        '        shape_.radius = cfg_.hud_round_corners ? (sh / 12 > 6 ? sh / 12 : 6) : 0;\n        shape_.black = cfg_.hud_black_background;\n        shape_.hud_filter = cfg_.hud_filter;\n        shape_.hud_junc_bypass = false;',
        'waze-on-cluster/src/map_feed.cpp hud shape'
      );
      mf = replaceExactOrThrow(
        mf,
        'void MapFeed::set_hud_width(unsigned pct)',
        [
          'void MapFeed::set_hud_filter(uint8_t mode)',
          '{',
          '    if (mode == cfg_.hud_filter)',
          '        return;',
          '    cfg_.hud_filter = mode;',
          '    if (cfg_.target != "hud" || !layer_ || hosted() || !client_.connected())',
          '        return;',
          '    remake_layer();',
          '}',
          '',
          'void MapFeed::set_hud_width(unsigned pct)'
        ].join('\n'),
        'waze-on-cluster/src/map_feed.cpp set_hud_filter'
      );
      fs.writeFileSync(mfPath, mf, 'utf8');
    }
  }

  // 4. map_feeds.h & map_feeds.cpp: set_hud_filter & status propagation
  const mfshPath = path.join(wocDir, 'src', 'map_feeds.h');
  if (fs.existsSync(mfshPath)) {
    let mfsh = fs.readFileSync(mfshPath, 'utf8');
    if (mfsh.indexOf('set_hud_filter') === -1) {
      mfsh = replaceExactOrThrow(
        mfsh,
        '    void set_hud_keep_shown(bool keep);',
        '    void set_hud_keep_shown(bool keep);\n    void set_hud_filter(uint8_t mode);',
        'waze-on-cluster/src/map_feeds.h'
      );
      fs.writeFileSync(mfshPath, mfsh, 'utf8');
    }
  }
  const mfscPath = path.join(wocDir, 'src', 'map_feeds.cpp');
  if (fs.existsSync(mfscPath)) {
    let mfsc = fs.readFileSync(mfscPath, 'utf8');
    if (mfsc.indexOf('set_hud_filter') === -1) {
      mfsc = replaceExactOrThrow(
        mfsc,
        'void MapFeeds::set_hud_keep_shown(bool keep)\n{\n    base_.hud_keep_shown = keep;\n    if (hud_)\n        hud_->set_hud_keep_shown(keep);\n}',
        'void MapFeeds::set_hud_keep_shown(bool keep)\n{\n    base_.hud_keep_shown = keep;\n    if (hud_)\n        hud_->set_hud_keep_shown(keep);\n}\n\nvoid MapFeeds::set_hud_filter(uint8_t mode)\n{\n    base_.hud_filter = mode;\n    if (hud_)\n        hud_->set_hud_filter(mode);\n}',
        'waze-on-cluster/src/map_feeds.cpp setter'
      );
      mfsc = replaceExactOrThrow(
        mfsc,
        '    s.hud_keep_shown = base_.hud_keep_shown;',
        '    s.hud_keep_shown = base_.hud_keep_shown;\n    s.hud_filter = base_.hud_filter;',
        'waze-on-cluster/src/map_feeds.cpp status'
      );
      fs.writeFileSync(mfscPath, mfsc, 'utf8');
    }
  }

  // 5. main.cpp: status_line hud_filter & ctl.sock {"cmd":"hud_filter","mode":"off"|"pure"}
  const mainPath = path.join(wocDir, 'src', 'main.cpp');
  if (fs.existsSync(mainPath)) {
    let mc = fs.readFileSync(mainPath, 'utf8');
    if (mc.indexOf('"hud_filter"') === -1) {
      mc = replaceExactOrThrow(
        mc,
        '           ",\\"hud_keep_shown\\":" + (s.hud_keep_shown ? "1" : "0") +',
        '           ",\\"hud_keep_shown\\":" + (s.hud_keep_shown ? "1" : "0") +\n           ",\\"hud_filter\\":" + json_escape(s.hud_filter == 1 ? "auto" : (s.hud_filter == 2 ? "pure" : "off")) +',
        'waze-on-cluster/src/main.cpp status_line'
      );
      mc = replaceExactOrThrow(
        mc,
        '        } else if (cmd == "turn_card" && msg.count("mode") && card_->set(msg.at("mode"))) {',
        [
          '        } else if (cmd == "hud_filter" && msg.count("mode")) {',
          '            const std::string &m = msg.at("mode");',
          '            if (m == "off" || m == "auto" || m == "soft" || m == "pure") {',
          '                const uint8_t fm = (m == "pure") ? 2 : ((m == "auto" || m == "soft") ? 1 : 0);',
          '                log_info("hud_filter: %s", fm == 2 ? "pure" : (fm == 1 ? "auto" : "off"));',
          '                feeds_->set_hud_filter(fm);',
          '            }',
          '        } else if (cmd == "turn_card" && msg.count("mode") && card_->set(msg.at("mode"))) {'
        ].join('\n'),
        'waze-on-cluster/src/main.cpp ctl command'
      );
      fs.writeFileSync(mainPath, mc, 'utf8');
    }
  }
}

// HUD v2 independent target rect & adjustable source crop zoom (waze-on-cluster 2.9.18)
function patchHudV2CropGeometry(wocDir) {
  // 1. map_feed.h
  const mfhPath = path.join(wocDir, 'src', 'map_feed.h');
  if (fs.existsSync(mfhPath)) {
    let mfh = fs.readFileSync(mfhPath, 'utf8');
    if (mfh.indexOf('COCKPIT_HUD_V2_CROP') === -1) {
      mfh = replaceExactOrThrow(
        mfh,
        '    uint8_t hud_filter = 0;',
        '    uint8_t hud_filter = 0;\n    /* COCKPIT_HUD_V2_CROP */\n    uint32_t hud_w = 0, hud_h = 0;\n    uint8_t hud_crop = 0;\n    uint16_t hud_zoom = 100;',
        'map_feed.h FeedConfig+FeedStatus hud_w/h/crop/zoom'
      );
      mfh = replaceExactOrThrow(
        mfh,
        '    void set_hud_filter(uint8_t mode);',
        '    void set_hud_filter(uint8_t mode);\n    void set_hud_geometry(unsigned pct, uint32_t w, uint32_t h, uint8_t crop, uint16_t zoom, int dx, int dy, bool has_pct, bool has_size, bool has_zoom, bool has_offset);',
        'map_feed.h set_hud_geometry'
      );
      fs.writeFileSync(mfhPath, mfh, 'utf8');
    }
  }

  // 2. map_feed.cpp
  const mfPath = path.join(wocDir, 'src', 'map_feed.cpp');
  if (fs.existsSync(mfPath)) {
    let mf = fs.readFileSync(mfPath, 'utf8');
    if (mf.indexOf('COCKPIT_HUD_V2_CROP') === -1) {
      mf = replaceExactOrThrow(
        mf,
        '    } else if (cfg_.target == "hud" && cfg_.scale_down && (sw < cfg_.video.w || sh < cfg_.video.h) && sw >= 64 &&',
        [
          '    /* COCKPIT_HUD_V2_CROP: adjustable zoom centered source crop for 288x288 / 288x240 HUD v2 */',
          '    } else if (cfg_.target == "hud" && !hosted() && !hud_junc_.on && cfg_.scale_down &&',
          '               cfg_.hud_crop == 1 && cfg_.hud_w >= 64u && cfg_.hud_h >= 32u &&',
          '               cfg_.video.w >= 64u && cfg_.video.h >= 32u) {',
          '        const uint32_t vw = cfg_.video.w & ~1u, vh = cfg_.video.h & ~1u;',
          '        const uint32_t eff_h = (q.h > vh ? vh : q.h) & ~3u;',
          '        const uint32_t eff_w = (q.h > vh && q.h > 0)',
          '            ? (std::min<uint32_t>(q.w, (uint32_t)(((uint64_t)q.w * eff_h + q.h / 2) / q.h)) & ~3u)',
          '            : (q.w & ~3u);',
          '        const uint32_t z = std::min<uint32_t>(150u, std::max<uint32_t>(100u, (uint32_t)(cfg_.hud_zoom ? cfg_.hud_zoom : 100u)));',
          '        uint32_t ch = ((uint32_t)(((uint64_t)vh * 100u + z / 2u) / z)) & ~1u;',
          '        if (ch < eff_h) ch = eff_h;',
          '        if (ch > vh) ch = vh;',
          '        const uint32_t ideal_cw = eff_h > 0 ? ((uint32_t)(((uint64_t)ch * eff_w + eff_h / 2) / eff_h) & ~3u) : 0u;',
          '        uint32_t cw = 0, cx = 0, dw = eff_w, dh = eff_h;',
          '        if (ideal_cw <= vw && ideal_cw >= eff_w) {',
          '            cw = std::min<uint32_t>(vw & ~3u, ideal_cw) & ~3u;',
          '            cx = ((vw - cw) / 2u) & ~1u;',
          '        } else {',
          '            cw = vw & ~3u;',
          '            cx = 0;',
          '            dw = std::min<uint32_t>(eff_w, std::min<uint32_t>(cw, (uint32_t)(((uint64_t)dh * cw + ch / 2) / ch))) & ~3u;',
          '        }',
          '        const uint32_t rem_h = vh > ch ? (vh - ch) : 0u;',
          '        uint32_t cy = ((rem_h * 62u + 50u) / 100u) & ~1u;',
          '        if (cy + ch > vh) cy = (vh - ch) & ~1u;',
          '        if (dw >= 64u && dh >= 32u && dw <= cw && dh <= ch) {',
          '            q.x += (q.w - dw) / 2u;',
          '            q.y += (q.h - dh) / 2u;',
          '            q.w = dw;',
          '            q.h = dh;',
          '            vo.w = dw;',
          '            vo.h = dh;',
          '            scaling_ = true;',
          '            shape_ = ScaleShape();',
          '            shape_.w = cfg_.video.w;',
          '            shape_.h = cfg_.video.h;',
          '            shape_.dw = dw;',
          '            shape_.dh = dh;',
          '            shape_.crop_x = cx;',
          '            shape_.crop_y = cy;',
          '            shape_.crop_w = cw;',
          '            shape_.crop_h = ch;',
          '            shape_.level_bits = cfg_.scaled_level_bits;',
          '            shape_.radius = cfg_.hud_round_corners ? (dh / 12u > 6u ? dh / 12u : 6u) : 0u;',
          '            shape_.black = cfg_.hud_black_background;',
          '            shape_.hud_filter = cfg_.hud_filter;',
          '            shape_.hud_junc_bypass = false;',
          '        }',
          '    } else if (cfg_.target == "hud" && cfg_.scale_down && (sw < cfg_.video.w || sh < cfg_.video.h) && sw >= 64 &&'
        ].join('\n'),
        'map_feed.cpp make_layer HUD v2 crop'
      );
      mf = replaceExactOrThrow(
        mf,
        [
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
        ].join('\n'),
        [
          '    crk::QuadRect q;',
          '    if (!hosted() && !hud_junc_.on && cfg_.scale_down && cfg_.hud_crop == 1 && cfg_.hud_w >= 64u && cfg_.hud_h >= 32u) {',
          '        const uint32_t bw = (cfg_.hud_w > tw ? tw : cfg_.hud_w) & ~3u;',
          '        const uint32_t bh = (cfg_.hud_h > th ? th : cfg_.hud_h) & ~3u;',
          '        q = crk::QuadRect{(tw - bw) / 2u, (th - bh) / 2u, bw, bh};',
          '    } else {',
          '        const bool f_series = tw == kFSeriesHudWidth && th == kFSeriesHudHeight;',
          '        const unsigned pct = !cfg_.hud_width_pct && f_series ? kHudStandardPct : cfg_.hud_width_pct;',
          '        if (!pct) {',
          '            q = crk::map_quad(tw, th, cfg_.video.w, cfg_.video.h);',
          '        } else {',
          '            uint64_t w = (uint64_t)tw * (pct > kHudMaxPct ? kHudMaxPct : pct) / 100;',
          '            uint64_t h = (w * cfg_.video.h + cfg_.video.w / 2) / cfg_.video.w;',
          '            if (h > th) {',
          '                h = th;',
          '                w = (h * cfg_.video.w + cfg_.video.h / 2) / cfg_.video.h;',
          '            }',
          '            q = crk::QuadRect{(uint32_t)((tw - w) / 2), (uint32_t)((th - h) / 2), (uint32_t)w, (uint32_t)h};',
          '        }',
          '    }',
        ].join('\n'),
        'map_feed.cpp quad HUD v2 rect'
      );
      mf = replaceExactOrThrow(
        mf,
        'void MapFeed::set_hud_filter(uint8_t mode)',
        [
          'void MapFeed::set_hud_geometry(unsigned pct, uint32_t w, uint32_t h, uint8_t crop, uint16_t zoom, int dx, int dy,',
          '                               bool has_pct, bool has_size, bool has_zoom, bool has_offset)',
          '{',
          '    bool size_changed = false;',
          '    bool off_changed = false;',
          '    if (has_pct && pct != cfg_.hud_width_pct) { cfg_.hud_width_pct = pct; size_changed = true; }',
          '    if (has_size && (w != cfg_.hud_w || h != cfg_.hud_h || crop != cfg_.hud_crop)) {',
          '        cfg_.hud_w = w; cfg_.hud_h = h; cfg_.hud_crop = crop; size_changed = true;',
          '    }',
          '    if (has_zoom && zoom != cfg_.hud_zoom) {',
          '        cfg_.hud_zoom = zoom; size_changed = true;',
          '    }',
          '    if (has_offset && (dx != cfg_.hud_offset_x || dy != cfg_.hud_offset_y)) {',
          '        cfg_.hud_offset_x = placed_x_ = dx; cfg_.hud_offset_y = placed_y_ = dy; off_changed = true;',
          '    }',
          '    if (!size_changed && !off_changed) return;',
          '    uint32_t tw, th;',
          '    if (cfg_.target != "hud" || !layer_ || hosted() || !target_size(client_.targets, "hud", &tw, &th))',
          '        return;',
          '    if (size_changed) {',
          '        remake_layer();',
          '    } else {',
          '        crk::QuadRect q = quad(tw, th);',
          '        const uint32_t cur_w = lo_.w > 0 ? (uint32_t)lo_.w : q.w;',
          '        const uint32_t cur_h = lo_.h > 0 ? (uint32_t)lo_.h : q.h;',
          '        if (q.w > cur_w) q.x += (q.w - cur_w) / 2u;',
          '        if (q.h > cur_h) q.y += (q.h - cur_h) / 2u;',
          '        lo_.x = (int)q.x; lo_.y = (int)q.y;',
          '        client_.set(layer_, lo_);',
          '    }',
          '}',
          '',
          'void MapFeed::set_hud_filter(uint8_t mode)'
        ].join('\n'),
        'map_feed.cpp set_hud_geometry'
      );
      fs.writeFileSync(mfPath, mf, 'utf8');
    }
  }

  // 3. map_feeds.h & map_feeds.cpp
  const mfshPath = path.join(wocDir, 'src', 'map_feeds.h');
  if (fs.existsSync(mfshPath)) {
    let mfsh = fs.readFileSync(mfshPath, 'utf8');
    if (mfsh.indexOf('set_hud_geometry') === -1) {
      mfsh = replaceExactOrThrow(
        mfsh,
        '    void set_hud_filter(uint8_t mode);',
        '    void set_hud_filter(uint8_t mode);\n    void set_hud_geometry(unsigned pct, uint32_t w, uint32_t h, uint8_t crop, uint16_t zoom, int dx, int dy, bool has_pct, bool has_size, bool has_zoom, bool has_offset);\n    uint32_t hud_w() const { return base_.hud_w; }\n    uint32_t hud_h() const { return base_.hud_h; }\n    uint8_t hud_crop() const { return base_.hud_crop; }\n    uint16_t hud_zoom() const { return base_.hud_zoom; }',
        'map_feeds.h set_hud_geometry'
      );
      fs.writeFileSync(mfshPath, mfsh, 'utf8');
    }
  }
  const mfscPath = path.join(wocDir, 'src', 'map_feeds.cpp');
  if (fs.existsSync(mfscPath)) {
    let mfsc = fs.readFileSync(mfscPath, 'utf8');
    if (mfsc.indexOf('set_hud_geometry') === -1) {
      mfsc = replaceExactOrThrow(
        mfsc,
        'void MapFeeds::set_hud_filter(uint8_t mode)\n{\n    base_.hud_filter = mode;\n    if (hud_)\n        hud_->set_hud_filter(mode);\n}',
        [
          'void MapFeeds::set_hud_filter(uint8_t mode)',
          '{',
          '    base_.hud_filter = mode;',
          '    if (hud_)',
          '        hud_->set_hud_filter(mode);',
          '}',
          '',
          'void MapFeeds::set_hud_geometry(unsigned pct, uint32_t w, uint32_t h, uint8_t crop, uint16_t zoom, int dx, int dy,',
          '                                bool has_pct, bool has_size, bool has_zoom, bool has_offset)',
          '{',
          '    if (has_pct) {',
          '        if (pct > kHudMaxPct) pct = kHudMaxPct;',
          '        base_.hud_width_pct = pct;',
          '    }',
          '    if (has_size) { base_.hud_w = w; base_.hud_h = h; base_.hud_crop = crop; }',
          '    if (has_zoom) { base_.hud_zoom = zoom; }',
          '    if (has_offset) { base_.hud_offset_x = dx; base_.hud_offset_y = dy; }',
          '    if (hud_)',
          '        hud_->set_hud_geometry(base_.hud_width_pct, base_.hud_w, base_.hud_h, base_.hud_crop, base_.hud_zoom,',
          '                               base_.hud_offset_x, base_.hud_offset_y, has_pct, has_size, has_zoom, has_offset);',
          '}'
        ].join('\n'),
        'map_feeds.cpp set_hud_geometry'
      );
      mfsc = replaceExactOrThrow(
        mfsc,
        '    s.hud_filter = base_.hud_filter;',
        '    s.hud_filter = base_.hud_filter;\n    s.hud_w = base_.hud_w;\n    s.hud_h = base_.hud_h;\n    s.hud_crop = base_.hud_crop;\n    s.hud_zoom = base_.hud_zoom;',
        'map_feeds.cpp status hud_w/h/crop/zoom'
      );
      fs.writeFileSync(mfscPath, mfsc, 'utf8');
    }
  }

  // 4. main.cpp: status_line & atomic ctl.sock hud command
  const mainPath = path.join(wocDir, 'src', 'main.cpp');
  if (fs.existsSync(mainPath)) {
    let mc = fs.readFileSync(mainPath, 'utf8');
    if (mc.indexOf('"hud_crop"') === -1) {
      mc = replaceExactOrThrow(
        mc,
        '           ",\\"hud_x\\":" + std::to_string(s.hud_offset_x) + ",\\"hud_y\\":" + std::to_string(s.hud_offset_y) +',
        '           ",\\"hud_x\\":" + std::to_string(s.hud_offset_x) + ",\\"hud_y\\":" + std::to_string(s.hud_offset_y) +\n           ",\\"hud_w\\":" + std::to_string(s.hud_w) + ",\\"hud_h\\":" + std::to_string(s.hud_h) + ",\\"hud_crop\\":" + std::to_string(s.hud_crop) + ",\\"hud_zoom\\":" + std::to_string(s.hud_zoom) +',
        'main.cpp status_line hud_w/h/crop/zoom'
      );
      mc = replaceExactOrThrow(
        mc,
        [
          '        } else if (cmd == "hud" && (on != msg.end() || pct != msg.end() || hx != msg.end() || hy != msg.end() ||',
          '                                    keep != msg.end())) {',
          '            if (on != msg.end()) {',
          '                if (on->second == "0" || on->second == "1")',
          '                    feeds_->set_hud(on->second == "1");',
          '                else',
          '                    log_warn("hud: on must be 0 or 1, not %s", on->second.c_str());',
          '            }',
          '            if (pct != msg.end()) {',
          '                const long v = std::strtol(pct->second.c_str(), nullptr, 10);',
          '                if (v == 0 || (v >= 20 && v <= 100)) {',
          '                    log_info("hud: map %ld%% wide", v);',
          '                    feeds_->set_hud_width((unsigned)v);',
          '                } else {',
          '                    log_warn("hud: width %s out of range (0, or 20-100)", pct->second.c_str());',
          '                }',
          '            }',
          '            /* and where it is: moved from the centre, in HUD pixels (-800..800 each; held inside the HUD) */',
          '            if (hx != msg.end() || hy != msg.end()) {',
          '                const long x = hx != msg.end() ? std::strtol(hx->second.c_str(), nullptr, 10) : feeds_->hud_offset_x();',
          '                const long y = hy != msg.end() ? std::strtol(hy->second.c_str(), nullptr, 10) : feeds_->hud_offset_y();',
          '                if (x >= -800 && x <= 800 && y >= -800 && y <= 800) {',
          '                    log_info("hud: map moved %+ld,%+ld from the centre", x, y);',
          '                    feeds_->set_hud_offset((int)x, (int)y);',
          '                } else {',
          '                    log_warn("hud: offset %ld,%ld out of range (-800..800)", x, y);',
          '                }',
          '            }',
        ].join('\n'),
        [
          '        } else if (cmd == "hud" && (on != msg.end() || pct != msg.end() || hx != msg.end() || hy != msg.end() ||',
          '                                    keep != msg.end() || msg.count("hud_w") || msg.count("hud_h") || msg.count("hud_crop") || msg.count("hud_zoom"))) {',
          '            auto hw = msg.find("hud_w"), hh = msg.find("hud_h"), hc = msg.find("hud_crop"), hz = msg.find("hud_zoom");',
          '            if (on != msg.end()) {',
          '                if (on->second == "0" || on->second == "1")',
          '                    feeds_->set_hud(on->second == "1");',
          '                else',
          '                    log_warn("hud: on must be 0 or 1, not %s", on->second.c_str());',
          '            }',
          '            bool has_pct = false, has_size = false, has_zoom = false, has_offset = false;',
          '            unsigned npct = 0;',
          '            uint32_t nw = feeds_->hud_w(), nh = feeds_->hud_h();',
          '            uint8_t ncrop = feeds_->hud_crop();',
          '            uint16_t nzoom = feeds_->hud_zoom();',
          '            int ndx = feeds_->hud_offset_x(), ndy = feeds_->hud_offset_y();',
          '            if (pct != msg.end()) {',
          '                const long v = std::strtol(pct->second.c_str(), nullptr, 10);',
          '                if (v == 0 || (v >= 20 && v <= 100)) { has_pct = true; npct = (unsigned)v; }',
          '                else log_warn("hud: width %s out of range (0, or 20-100)", pct->second.c_str());',
          '            }',
          '            if (hw != msg.end() || hh != msg.end() || hc != msg.end()) {',
          '                const long vw = hw != msg.end() ? std::strtol(hw->second.c_str(), nullptr, 10) : (long)nw;',
          '                const long vh = hh != msg.end() ? std::strtol(hh->second.c_str(), nullptr, 10) : (long)nh;',
          '                const long vc = hc != msg.end() ? std::strtol(hc->second.c_str(), nullptr, 10) : (long)ncrop;',
          '                if ((vw == 0 || (vw >= 64 && vw <= 800)) && (vh == 0 || (vh >= 32 && vh <= 480)) && (vc == 0 || vc == 1)) {',
          '                    has_size = true; nw = (uint32_t)vw; nh = (uint32_t)vh; ncrop = (uint8_t)vc;',
          '                } else {',
          '                    log_warn("hud: invalid hud_w/hud_h/hud_crop");',
          '                }',
          '            }',
          '            if (hz != msg.end()) {',
          '                const long vz = std::strtol(hz->second.c_str(), nullptr, 10);',
          '                if (vz >= 100 && vz <= 150) { has_zoom = true; nzoom = (uint16_t)vz; }',
          '                else log_warn("hud: zoom %s out of range (100-150)", hz->second.c_str());',
          '            }',
          '            if (hx != msg.end() || hy != msg.end()) {',
          '                const long x = hx != msg.end() ? std::strtol(hx->second.c_str(), nullptr, 10) : ndx;',
          '                const long y = hy != msg.end() ? std::strtol(hy->second.c_str(), nullptr, 10) : ndy;',
          '                if (x >= -800 && x <= 800 && y >= -800 && y <= 800) { has_offset = true; ndx = (int)x; ndy = (int)y; }',
          '                else log_warn("hud: offset %ld,%ld out of range (-800..800)", x, y);',
          '            }',
          '            if (has_pct || has_size || has_zoom || has_offset)',
          '                feeds_->set_hud_geometry(npct, nw, nh, ncrop, nzoom, ndx, ndy, has_pct, has_size, has_zoom, has_offset);',
        ].join('\n'),
        'main.cpp atomic hud command'
      );
      fs.writeFileSync(mainPath, mc, 'utf8');
    }
  }

  // 5. test/atlas_scale_test.cpp: verify HUD v2 crop shapes & HUD v5.0 auto/pure filters
  const astPath = path.join(wocDir, 'test', 'atlas_scale_test.cpp');
  if (fs.existsSync(astPath)) {
    let ast = fs.readFileSync(astPath, 'utf8');
    if (ast.indexOf('HUD v5.0 auto day sky suppress') === -1) {
      ast = replaceExactOrThrow(
        ast,
        '    std::printf(failures ? "%d FAILED\\n" : "all ok\\n", failures);',
        [
          '    {',
          '        AtlasScaler s1, s2, s3, s4;',
          '        ok("HUD v2 crop 1632x720 -> 288x288 (720x720+456+0)", s1.configure(1632, 720, 288, 288, 0, 456, 0, 720, 720));',
          '        ok("HUD v2 crop 1632x720 -> 288x240 (864x720+384+0)", s2.configure(1632, 720, 288, 240, 0, 384, 0, 864, 720));',
          '        ok("HUD v2 narrow 360x720 -> 144x288 (360x720+0+0)", s3.configure(360, 720, 144, 288, 0, 0, 0, 360, 720));',
          '        ok("HUD v2 small 320x180 refuses dh>crop_h", !s4.configure(320, 180, 288, 240, 0, 0, 0, 320, 180));',
          '        /* Synthetic 3D day frame: saturated blue sky top 25% (Y=150, U=168, V=92), neutral ground below */',
          '        std::vector<uint8_t> dayf(288 * crk::atlas_height(288), 210);',
          '        std::fill(dayf.begin() + 288 * 288, dayf.end(), 128);',
          '        for (uint32_t y = 0; y < 72; y++) std::fill_n(dayf.data() + y * 288, 288, (uint8_t)150);',
          '        for (uint32_t cy = 0; cy < 36; cy++) {',
          '            std::fill_n(dayf.data() + 288 * 288 + cy * 288, 144, (uint8_t)168);',
          '            std::fill_n(dayf.data() + 288 * 288 + cy * 288 + 144, 144, (uint8_t)92);',
          '        }',
          '        AtlasScaler fa, fp;',
          '        fa.configure(288, 288, 288, 288, 0); fa.set_hud_filter(1);',
          '        fp.configure(288, 288, 288, 288, 0); fp.set_hud_filter(2);',
          '        std::vector<uint8_t> oa, op;',
          '        fa.scale(dayf.data(), &oa);',
          '        fp.scale(dayf.data(), &op);',
          '        ok("HUD v5.0 auto day sky suppress (top blue sky Y<=8)", oa[20 * 288 + 144] <= 8);',
          '        ok("HUD v5.0 pure day sky true black (Y==0)", op[20 * 288 + 144] == 0);',
          '        /* HUD v2 zoom 1.33x crop: 1632x720 -> 540x540+546+112 -> 288x288 */',
          '        AtlasScaler sz133;',
          '        ok("HUD v2 zoom 133% 1632x720 -> 288x288 (540x540+546+112)", sz133.configure(1632, 720, 288, 288, 0, 546, 112, 540, 540));',
          '        /* Night pure_hud_filter: top y=40 blue route preserved (no sky_y cutoff) + warm mask preserved + day/night round-trip */',
          '        std::vector<uint8_t> nightf(288 * crk::atlas_height(288), 35);',
          '        std::fill(nightf.begin() + 288 * 288, nightf.end(), 128);',
          '        for (uint32_t y = 0; y < 260; y++) {',
          '            for (uint32_t x = 118; x < 170; x++) nightf[y * 288 + x] = 150;',
          '            for (uint32_t x = 20; x < 68; x++) nightf[y * 288 + x] = 165;',
          '        }',
          '        for (uint32_t cy = 0; cy < 130; cy++) {',
          '            for (uint32_t cx = 59; cx < 85; cx++) {',
          '                nightf[288 * 288 + cy * 288 + cx] = 165;',
          '                nightf[288 * 288 + cy * 288 + 144 + cx] = 102;',
          '            }',
          '            for (uint32_t cx = 10; cx < 34; cx++) {',
          '                nightf[288 * 288 + cy * 288 + cx] = 114;',
          '                nightf[288 * 288 + cy * 288 + 144 + cx] = 150;',
          '            }',
          '        }',
          '        AtlasScaler fn;',
          '        fn.configure(288, 288, 288, 288, 0); fn.set_hud_filter(1);',
          '        std::vector<uint8_t> on1, od1, on2;',
          '        fn.set_pure_clock_override_ms(1000);',
          '        fn.scale(nightf.data(), &on1);',
          '        ok("HUD v5.0 night top blue route y=40 preserved (Y>=120)", on1[40 * 288 + 144] >= 120);',
          '        ok("HUD v5.0 night warm block still suppressed (Y==0)", on1[150 * 288 + 44] == 0);',
          '        /* C058-R1 / T082: Single-frame white flash AND full 0..700ms Night->Day hysteresis window must NOT blast white background */',
          '        fn.set_pure_clock_override_ms(1200); fn.scale(dayf.data(), &od1);',
          '        ok("HUD v5.1 single-frame white flash keeps night state", fn.pure_day_state() == 0);',
          '        { uint32_t hi = 0; for (uint32_t i = 0; i < 288u * 288u; i++) if (od1[i] >= 175) hi++;',
          '          ok("HUD v5.1 single-frame white flash suppresses white BG (center Y<=20, hi<5%)", od1[144 * 288 + 144] <= 20 && hi * 100u < 288u * 288u * 5u); }',
          '        fn.set_pure_clock_override_ms(1400); fn.scale(nightf.data(), &on1);',
          '        { bool all_trans_clean = true;',
          '          for (int k = 0; k < 8; k++) {',
          '              fn.set_pure_clock_override_ms(2000 + k * 100); fn.scale(dayf.data(), &od1);',
          '              uint32_t hi = 0; for (uint32_t i = 0; i < 288u * 288u; i++) if (od1[i] >= 175) hi++;',
          '              if (od1[144 * 288 + 144] > 20 || hi * 100u >= 288u * 288u * 5u) all_trans_clean = false;',
          '          }',
          '          ok("HUD v5.1 Night->Day 0..700ms transition keeps white BG suppressed on all 8 frames", all_trans_clean && fn.pure_day_state() == 0);',
          '          fn.set_pure_clock_override_ms(2800); fn.scale(dayf.data(), &od1);',
          '          ok("HUD v5.1 sustained day (>=800ms, >=4 frames) flips to day cleanly", fn.pure_day_state() == 1 && od1[144 * 288 + 144] <= 25); }',
          '        for (int k = 0; k < 6; k++) { fn.set_pure_clock_override_ms(5000 + k * 300); fn.scale(nightf.data(), &on2); }',
          '        ok("HUD v5.1 sustained night (>=1200ms, >=5 frames) flips back to night", fn.pure_day_state() == 0);',
          '        ok("HUD v5.0 night->day->night round-trip preserves y=40 route", on2[40 * 288 + 144] >= 120);',
          '        /* C058-R1 / T082: Normal night small white pill/label on dark road stays bright */',
          '        std::vector<uint8_t> npill = nightf;',
          '        for (uint32_t y = 180; y < 190; y++) for (uint32_t x = 140; x < 150; x++) npill[y * 288 + x] = 215;',
          '        std::vector<uint8_t> onp; fn.set_pure_clock_override_ms(7000); fn.scale(npill.data(), &onp);',
          '        ok("HUD v5.1 night small white label on dark road preserved (Y>=140)", onp[185 * 288 + 145] >= 140);',
          '        /* C058-R1: Day 2D green road retained while large pastel park suppressed */',
          '        std::vector<uint8_t> d2d(288 * 288 * 3 / 2, 128);',
          '        std::fill(d2d.begin(), d2d.begin() + 288 * 288, 240);',
          '        for (uint32_t y = 60; y < 140; y++) for (uint32_t x = 20; x < 100; x++) d2d[y * 288 + x] = 207;',
          '        for (uint32_t cy = 30; cy < 70; cy++) for (uint32_t cx = 10; cx < 50; cx++) { d2d[288 * 288 + cy * 288 + cx] = 118; d2d[288 * 288 + cy * 288 + 144 + cx] = 107; }',
          '        for (uint32_t y = 160; y < 166; y++) for (uint32_t x = 40; x < 240; x++) d2d[y * 288 + x] = 212;',
          '        for (uint32_t cy = 80; cy < 83; cy++) for (uint32_t cx = 20; cx < 120; cx++) { d2d[288 * 288 + cy * 288 + cx] = 125; d2d[288 * 288 + cy * 288 + 144 + cx] = 104; }',
          '        AtlasScaler f2d; f2d.configure(288, 288, 288, 288, 0); f2d.set_hud_filter(1);',
          '        std::vector<uint8_t> o2d; f2d.scale(d2d.data(), &o2d);',
          '        ok("HUD v5.1 day 2D green road preserved (Y>=90)", o2d[163 * 288 + 140] >= 90);',
          '        ok("HUD v5.1 day 2D large park block suppressed (Y<=65)", o2d[100 * 288 + 60] <= 65);',
          '        /* C058-R1: Night 3D full-width top blue sky strip suppressed while red light survives */',
          '        std::vector<uint8_t> nsky(288 * 288 * 3 / 2, 128);',
          '        std::fill(nsky.begin(), nsky.begin() + 288 * 288, 26);',
          '        for (uint32_t y = 0; y < 48; y++) for (uint32_t x = 0; x < 288; x++) nsky[y * 288 + x] = 130;',
          '        for (uint32_t cy = 0; cy < 24; cy++) for (uint32_t cx = 0; cx < 144; cx++) { nsky[288 * 288 + cy * 288 + cx] = 152; nsky[288 * 288 + cy * 288 + 144 + cx] = 108; }',
          '        for (uint32_t y = 24; y < 32; y++) for (uint32_t x = 140; x < 148; x++) nsky[y * 288 + x] = 150;',
          '        for (uint32_t cy = 12; cy < 16; cy++) for (uint32_t cx = 70; cx < 74; cx++) { nsky[288 * 288 + cy * 288 + cx] = 100; nsky[288 * 288 + cy * 288 + 144 + cx] = 200; }',
          '        AtlasScaler fns; fns.configure(288, 288, 288, 288, 0); fns.set_hud_filter(1);',
          '        std::vector<uint8_t> ons; fns.scale(nsky.data(), &ons);',
          '        ok("HUD v5.1 night 3D full-width blue sky strip suppressed (Y<=15)", ons[28 * 288 + 60] <= 15);',
          '        ok("HUD v5.1 night 3D red traffic light in sky strip preserved (Y>=120)", ons[28 * 288 + 144] >= 120);',
          '    }',
          '    std::printf(failures ? "%d FAILED\\n" : "all ok\\n", failures);'
        ].join('\n'),
        'atlas_scale_test.cpp HUD v2 & v5.0 tests'
      );
      fs.writeFileSync(astPath, ast, 'utf8');
    }
  }

  // 6. map_feed_test.cpp: verify MapFeed HUD v2 display rect across 5 zoom tiers, narrow/short sources, and offset-only updates
  const mftPath = path.join(wocDir, 'test', 'map_feed_test.cpp');
  if (fs.existsSync(mftPath)) {
    let mft = fs.readFileSync(mftPath, 'utf8');
    if (mft.indexOf('COCKPIT_HUD_V2_GEOMETRY_TEST') === -1) {
      mft = replaceExactOrThrow(
        mft,
        '    std::printf(failures ? "%d FAILED\\n" : "all ok\\n", failures);',
        [
          '    {   /* COCKPIT_HUD_V2_GEOMETRY_TEST: 5 zoom tiers, narrow/short sources & offset-only centering */',
          '        auto run_hud_geom = [&](uint32_t vw, uint32_t vh, uint16_t zoom, int dx0, int dy0, int dx1, int dy1,',
          '                                uint32_t exp_w, uint32_t exp_h, int exp_x0, int exp_y0, int exp_x1, int exp_y1, const char *label) {',
          '            Rig hr(false, 6000, false, true, true);',
          '            FeedConfig hfc;',
          '            hfc.socket = hr.path;',
          '            hfc.video.w = vw;',
          '            hfc.video.h = vh;',
          '            hfc.video.level_bits = 0;',
          '            hfc.video.stall_ms = 6000;',
          '            hfc.hud_w = 288;',
          '            hfc.hud_h = 288;',
          '            hfc.hud_crop = 1;',
          '            hfc.hud_zoom = zoom;',
          '            hfc.hud_offset_x = dx0;',
          '            hfc.hud_offset_y = dy0;',
          '            MapFeeds hfeeds(hfc, false, true, 10);',
          '            hfeeds.set_stream(true, false, Picture::Shown);',
          '            auto hpump = [&](int64_t ms) {',
          '                for (int64_t t = 0; t < ms; t += 5) {',
          '                    hr.now += 5;',
          '                    for (int round = 0; round < 40; round++) {',
          '                        std::vector<pollfd> fds;',
          '                        size_t first = hr.svc->poll_fds(&fds);',
          '                        if (!fds.empty()) ::poll(fds.data(), fds.size(), 0);',
          '                        hr.port.tick(hr.now);',
          '                        hr.svc->after_poll(fds, first, hr.now);',
          '                        hfeeds.poll(hr.now);',
          '                    }',
          '                }',
          '            };',
          '            hpump(200);',
          '            auto hud_layer = [&]() -> const crs::Layer * {',
          '                for (const crs::Layer *x : hr.svc->compositor().layers())',
          '                    if (x->target() == 2) return x;',
          '                return nullptr;',
          '            };',
          '            const crs::Layer *hl0 = hud_layer();',
          '            const bool ok0 = hl0 && hl0->params.rect.w == exp_w && hl0->params.rect.h == exp_h &&',
          '                             hl0->params.rect.x == exp_x0 && hl0->params.rect.y == exp_y0;',
          '            hfeeds.set_hud_geometry(0, 0, 0, 0, 0, dx1, dy1, false, false, false, true);',
          '            hpump(200);',
          '            const crs::Layer *hl1 = hud_layer();',
          '            const bool ok1 = hl1 && hl1->params.rect.w == exp_w && hl1->params.rect.h == exp_h &&',
          '                             hl1->params.rect.x == exp_x1 && hl1->params.rect.y == exp_y1;',
          '            ok(label, ok0 && ok1);',
          '        };',
          '        const uint16_t zooms[5] = {100, 120, 133, 140, 150};',
          '        for (int i = 0; i < 5; i++) {',
          '            char lb[96];',
          '            std::snprintf(lb, sizeof lb, "HUD v2 1632x720 zoom=%u + offset-only", zooms[i]);',
          '            run_hud_geom(1632, 720, zooms[i], 152, 4, 156, 8, 288, 288, 408, 100, 412, 104, lb);',
          '        }',
          '        const uint32_t n_dw[5] = {144, 172, 192, 200, 216};',
          '        const int n_x0[5] = {480, 466, 456, 452, 444};',
          '        for (int i = 0; i < 5; i++) {',
          '            char lb[96];',
          '            std::snprintf(lb, sizeof lb, "HUD v2 narrow 360x720 zoom=%u preserves centering on offset-only", zooms[i]);',
          '            run_hud_geom(360, 720, zooms[i], 152, 4, 156, 4, n_dw[i], 288, n_x0[i], 100, n_x0[i] + 4, 100, lb);',
          '        }',
          '        run_hud_geom(1280, 200, 100, 152, 4, 156, 8, 200, 200, 452, 144, 456, 148,',
          '                     "HUD v2 short 1280x200 preserves X/Y centering on offset-only");',
          '    }',
          '    std::printf(failures ? "%d FAILED\\n" : "all ok\\n", failures);'
        ].join('\n'),
        'map_feed_test.cpp HUD v2 geometry & offset centering tests'
      );
      fs.writeFileSync(mftPath, mft, 'utf8');
    }
  }
}

// Backport UW-013 (idrive-apps#451): block SIGINT/SIGTERM before service_config spawns log thread
function patchIdrive7EarlySigmask(crDir) {
  const unitPath = path.join(crDir, 'src', 'unit_idrive7.cpp');
  if (!fs.existsSync(unitPath)) return;
  let src = fs.readFileSync(unitPath, 'utf8');
  if (src.indexOf('/* UW-013: block signals before service_config') !== -1) return;
  src = replaceExactOrThrow(
    src,
    [
      'int start(const cld::Config &cfg, char **)',
      '{',
      '    ServiceConfig sc;',
      '    std::string err;',
      '    if (!service_config(cfg, 7, &sc, &err)) {',
      '        log_error("%s", err.c_str());',
      '        return 1;',
      '    }',
      '',
      '    sigset_t sigs;',
      '    sigemptyset(&sigs);',
      '    sigaddset(&sigs, SIGINT);',
      '    sigaddset(&sigs, SIGTERM);',
      '    pthread_sigmask(SIG_BLOCK, &sigs, nullptr);',
      '    const int sig_fd = signalfd(-1, &sigs, SFD_CLOEXEC);',
      '    if (sig_fd < 0) {',
      '        log_error("signalfd: %s", strerror(errno));',
      '        return 1;',
      '    }',
    ].join('\n'),
    [
      'int start(const cld::Config &cfg, char **)',
      '{',
      '    /* UW-013: block signals before service_config so log writer thread inherits mask */',
      '    sigset_t sigs;',
      '    sigemptyset(&sigs);',
      '    sigaddset(&sigs, SIGINT);',
      '    sigaddset(&sigs, SIGTERM);',
      '    pthread_sigmask(SIG_BLOCK, &sigs, nullptr);',
      '    const int sig_fd = signalfd(-1, &sigs, SFD_CLOEXEC);',
      '    if (sig_fd < 0) {',
      '        log_error("signalfd: %s", strerror(errno));',
      '        return 1;',
      '    }',
      '',
      '    ServiceConfig sc;',
      '    std::string err;',
      '    if (!service_config(cfg, 7, &sc, &err)) {',
      '        close(sig_fd);',
      '        log_error("%s", err.c_str());',
      '        return 1;',
      '    }',
    ].join('\n'),
    'cluster-render/src/unit_idrive7.cpp early sigmask'
  );
  fs.writeFileSync(unitPath, src, 'utf8');
}

// Backport UW-012 (idrive-apps#449): match Dcsm2 replies by (method, 16-bit SOME/IP session)
function patchDcsm2SessionReplyMatch(crDir) {
  // 1. dcsm/dcsm_client.h
  const dcsmHPath = path.join(crDir, 'dcsm', 'dcsm_client.h');
  if (fs.existsSync(dcsmHPath)) {
    let h = fs.readFileSync(dcsmHPath, 'utf8');
    if (h.indexOf('uint16_t session, bool ok') === -1) {
      h = replaceExactOrThrow(
        h,
        '    std::function<void(vsomeip::method_t request, bool ok, uint32_t status)> onReply;',
        '    std::function<void(vsomeip::method_t request, uint16_t session, bool ok, uint32_t status)> onReply;',
        'dcsm_client.h onReply'
      );
      h = replaceExactOrThrow(
        h,
        [
          '    void fetch(const ContentId2 &c);',
          '    void map(const ContentId2 &c, uint32_t contentClass, uint64_t slotId);',
          '    void unmap(const ContentId2 &c);',
          '    // An unmap sent with another client\'s handle: the KOMBI unmaps that',
          '    // client\'s content (DCSM.md "Taking over from the stock HMI").',
          '    void unmapAs(uint64_t clientHandle, const ContentId2 &c);',
          '    void unfetch(const ContentId2 &c);',
        ].join('\n'),
        [
          '    uint16_t fetch(const ContentId2 &c);',
          '    uint16_t map(const ContentId2 &c, uint32_t contentClass, uint64_t slotId);',
          '    uint16_t unmap(const ContentId2 &c);',
          '    // An unmap sent with another client\'s handle: the KOMBI unmaps that',
          '    // client\'s content (DCSM.md "Taking over from the stock HMI").',
          '    uint16_t unmapAs(uint64_t clientHandle, const ContentId2 &c);',
          '    uint16_t unfetch(const ContentId2 &c);',
        ].join('\n'),
        'dcsm_client.h request methods'
      );
      h = replaceExactOrThrow(
        h,
        [
          '    void send(vsomeip::method_t method, const uint8_t *data, size_t len, bool expectReply);',
          '    void send(vsomeip::method_t method, const std::vector<uint8_t> &payload, bool expectReply);',
        ].join('\n'),
        [
          '    uint16_t send(vsomeip::method_t method, const uint8_t *data, size_t len, bool expectReply);',
          '    uint16_t send(vsomeip::method_t method, const std::vector<uint8_t> &payload, bool expectReply);',
        ].join('\n'),
        'dcsm_client.h send overloads'
      );
      fs.writeFileSync(dcsmHPath, h, 'utf8');
    }
  }

  // 2. dcsm/dcsm_client.cpp
  const dcsmCppPath = path.join(crDir, 'dcsm', 'dcsm_client.cpp');
  if (fs.existsSync(dcsmCppPath)) {
    let cpp = fs.readFileSync(dcsmCppPath, 'utf8');
    if (cpp.indexOf('return m->get_session();') === -1) {
      cpp = replaceExactOrThrow(
        cpp,
        [
          'void Client::fetch(const ContentId2 &c) {',
          '    send(kReqFetchContent, wire::content_request(clientHandle_, c), true);',
          '}',
          '',
          'void Client::map(const ContentId2 &c, uint32_t contentClass, uint64_t slotId) {',
          '    send(kReqMapContent, wire::map_request(clientHandle_, c, contentClass, slotId), true);',
          '}',
          '',
          'void Client::unmap(const ContentId2 &c) {',
          '    send(kReqUnmapContent, wire::content_request(clientHandle_, c), true);',
          '}',
          '',
          'void Client::unmapAs(uint64_t clientHandle, const ContentId2 &c) {',
          '    send(kReqUnmapContent, wire::content_request(clientHandle, c), true);',
          '}',
          '',
          'void Client::unfetch(const ContentId2 &c) {',
          '    send(kReqUnfetchContent, wire::content_request(clientHandle_, c), true);',
          '}',
          '',
          'void Client::requestSlotStatus() { send(kReqSlotStatusUpdate, {}, false); }',
          '',
          'void Client::send(vsomeip::method_t method, const uint8_t *data, size_t len, bool expectReply) {',
          '    auto rt = vsomeip::runtime::get();',
          '    std::shared_ptr<vsomeip::message> m = rt->create_request(true);',
          '    m->set_service(kService);',
          '    m->set_instance(kInstance);',
          '    m->set_method(method);',
          '    m->set_interface_version(kMajor);',
          '    if (!expectReply) m->set_message_type(vsomeip::message_type_e::MT_REQUEST_NO_RETURN);',
          '    std::shared_ptr<vsomeip::payload> body = rt->create_payload();',
          '    body->set_data(data, static_cast<vsomeip::length_t>(len));',
          '    m->set_payload(body);',
          '    app_->send(m);',
          '}',
          '',
          'void Client::send(vsomeip::method_t method, const std::vector<uint8_t> &payload,',
          '                  bool expectReply) {',
          '    send(method, payload.data(), payload.size(), expectReply);',
          '}',
        ].join('\n'),
        [
          'uint16_t Client::fetch(const ContentId2 &c) {',
          '    return send(kReqFetchContent, wire::content_request(clientHandle_, c), true);',
          '}',
          '',
          'uint16_t Client::map(const ContentId2 &c, uint32_t contentClass, uint64_t slotId) {',
          '    return send(kReqMapContent, wire::map_request(clientHandle_, c, contentClass, slotId), true);',
          '}',
          '',
          'uint16_t Client::unmap(const ContentId2 &c) {',
          '    return send(kReqUnmapContent, wire::content_request(clientHandle_, c), true);',
          '}',
          '',
          'uint16_t Client::unmapAs(uint64_t clientHandle, const ContentId2 &c) {',
          '    return send(kReqUnmapContent, wire::content_request(clientHandle, c), true);',
          '}',
          '',
          'uint16_t Client::unfetch(const ContentId2 &c) {',
          '    return send(kReqUnfetchContent, wire::content_request(clientHandle_, c), true);',
          '}',
          '',
          'void Client::requestSlotStatus() { (void)send(kReqSlotStatusUpdate, {}, false); }',
          '',
          'uint16_t Client::send(vsomeip::method_t method, const uint8_t *data, size_t len, bool expectReply) {',
          '    auto rt = vsomeip::runtime::get();',
          '    std::shared_ptr<vsomeip::message> m = rt->create_request(true);',
          '    m->set_service(kService);',
          '    m->set_instance(kInstance);',
          '    m->set_method(method);',
          '    m->set_interface_version(kMajor);',
          '    if (!expectReply) m->set_message_type(vsomeip::message_type_e::MT_REQUEST_NO_RETURN);',
          '    std::shared_ptr<vsomeip::payload> body = rt->create_payload();',
          '    body->set_data(data, static_cast<vsomeip::length_t>(len));',
          '    m->set_payload(body);',
          '    app_->send(m);',
          '    return m->get_session();',
          '}',
          '',
          'uint16_t Client::send(vsomeip::method_t method, const std::vector<uint8_t> &payload,',
          '                      bool expectReply) {',
          '    return send(method, payload.data(), payload.size(), expectReply);',
          '}',
        ].join('\n'),
        'dcsm_client.cpp send/request returns'
      );
      cpp = replaceExactOrThrow(
        cpp,
        '        if (onReply) onReply(m->get_method(), ok, status);',
        '        if (onReply) onReply(m->get_method(), m->get_session(), ok, status);',
        'dcsm_client.cpp onMessage reply session'
      );
      fs.writeFileSync(dcsmCppPath, cpp, 'utf8');
    }
  }

  // 3. src/dcsm2_link.h & src/dcsm2_link.cpp
  const linkHPath = path.join(crDir, 'src', 'dcsm2_link.h');
  if (fs.existsSync(linkHPath)) {
    let lh = fs.readFileSync(linkHPath, 'utf8');
    if (lh.indexOf('uint16_t session = 0;') === -1) {
      lh = replaceExactOrThrow(
        lh,
        [
          '    void fetch(uint64_t scene) override;',
          '    void map(uint64_t scene, uint32_t content_class, uint64_t slot) override;',
          '    void unmap(uint64_t scene) override;',
          '    void unmap_as(uint64_t client_handle, uint64_t scene) override;',
          '    void unfetch(uint64_t scene) override;',
        ].join('\n'),
        [
          '    uint16_t fetch(uint64_t scene) override;',
          '    uint16_t map(uint64_t scene, uint32_t content_class, uint64_t slot) override;',
          '    uint16_t unmap(uint64_t scene) override;',
          '    uint16_t unmap_as(uint64_t client_handle, uint64_t scene) override;',
          '    uint16_t unfetch(uint64_t scene) override;',
        ].join('\n'),
        'dcsm2_link.h overrides'
      );
      lh = replaceExactOrThrow(
        lh,
        '        uint16_t method = 0;                /* Undecoded, Subscription: the event id */',
        '        uint16_t method = 0;                /* Undecoded, Subscription: the event id */\n        uint16_t session = 0;               /* Reply: 16-bit SOME/IP session */',
        'dcsm2_link.h Event session'
      );
      fs.writeFileSync(linkHPath, lh, 'utf8');
    }
  }

  const linkCppPath = path.join(crDir, 'src', 'dcsm2_link.cpp');
  if (fs.existsSync(linkCppPath)) {
    let lc = fs.readFileSync(linkCppPath, 'utf8');
    if (lc.indexOf('e.session = session;') === -1) {
      lc = replaceExactOrThrow(
        lc,
        [
          '    client_->onReply = [this](vsomeip::method_t method, bool ok, uint32_t status) {',
          '        Event e(Event::Reply);',
          '        e.method = method;',
          '        e.ok = ok;',
          '        e.status = status;',
          '        e.text = dcsm::status_name(status);',
          '        push(e);',
          '    };',
        ].join('\n'),
        [
          '    client_->onReply = [this](vsomeip::method_t method, uint16_t session, bool ok, uint32_t status) {',
          '        Event e(Event::Reply);',
          '        e.method = method;',
          '        e.session = session;',
          '        e.ok = ok;',
          '        e.status = status;',
          '        e.text = dcsm::status_name(status);',
          '        push(e);',
          '    };',
        ].join('\n'),
        'dcsm2_link.cpp onReply'
      );
      lc = replaceExactOrThrow(
        lc,
        '        case Event::Reply: port->on_reply(e.method, e.ok, e.status, e.text, now_ms); break;',
        '        case Event::Reply: port->on_reply(e.method, e.session, e.ok, e.status, e.text, now_ms); break;',
        'dcsm2_link.cpp drain Reply'
      );
      lc = replaceExactOrThrow(
        lc,
        [
          'void Dcsm2Link::fetch(uint64_t scene) { client_->fetch({scene, 0}); }',
          'void Dcsm2Link::map(uint64_t scene, uint32_t cls, uint64_t slot) { client_->map({scene, 0}, cls, slot); }',
          'void Dcsm2Link::unmap(uint64_t scene) { client_->unmap({scene, 0}); }',
          'void Dcsm2Link::unmap_as(uint64_t client_handle, uint64_t scene) { client_->unmapAs(client_handle, {scene, 0}); }',
          'void Dcsm2Link::unfetch(uint64_t scene) { client_->unfetch({scene, 0}); }',
        ].join('\n'),
        [
          'uint16_t Dcsm2Link::fetch(uint64_t scene) { return client_->fetch({scene, 0}); }',
          'uint16_t Dcsm2Link::map(uint64_t scene, uint32_t cls, uint64_t slot) { return client_->map({scene, 0}, cls, slot); }',
          'uint16_t Dcsm2Link::unmap(uint64_t scene) { return client_->unmap({scene, 0}); }',
          'uint16_t Dcsm2Link::unmap_as(uint64_t client_handle, uint64_t scene) { return client_->unmapAs(client_handle, {scene, 0}); }',
          'uint16_t Dcsm2Link::unfetch(uint64_t scene) { return client_->unfetch({scene, 0}); }',
        ].join('\n'),
        'dcsm2_link.cpp wire forwarders'
      );
      fs.writeFileSync(linkCppPath, lc, 'utf8');
    }
  }

  // 4. src/dcsm2_port.h & src/dcsm2_port.cpp
  const portHPath = path.join(crDir, 'src', 'dcsm2_port.h');
  if (fs.existsSync(portHPath)) {
    let ph = fs.readFileSync(portHPath, 'utf8');
    if (ph.indexOf('inflight_;') === -1) {
      ph = replaceExactOrThrow(
        ph,
        [
          '    virtual void fetch(uint64_t scene) = 0;',
          '    virtual void map(uint64_t scene, uint32_t content_class, uint64_t slot) = 0;',
          '    virtual void unmap(uint64_t scene) = 0;',
          '    /* An unmap sent with another client\'s handle. */',
          '    virtual void unmap_as(uint64_t client_handle, uint64_t scene) = 0;',
          '    virtual void unfetch(uint64_t scene) = 0;',
        ].join('\n'),
        [
          '    virtual uint16_t fetch(uint64_t scene) = 0;',
          '    virtual uint16_t map(uint64_t scene, uint32_t content_class, uint64_t slot) = 0;',
          '    virtual uint16_t unmap(uint64_t scene) = 0;',
          '    /* An unmap sent with another client\'s handle. */',
          '    virtual uint16_t unmap_as(uint64_t client_handle, uint64_t scene) = 0;',
          '    virtual uint16_t unfetch(uint64_t scene) = 0;',
        ].join('\n'),
        'dcsm2_port.h Dcsm2Wire'
      );
      ph = replaceExactOrThrow(
        ph,
        '    void on_reply(uint16_t method, bool ok, uint32_t status, const std::string &status_text, int64_t now_ms);',
        '    void on_reply(uint16_t method, uint16_t session, bool ok, uint32_t status, const std::string &status_text, int64_t now_ms);',
        'dcsm2_port.h on_reply'
      );
      ph = replaceExactOrThrow(
        ph,
        '    struct Content {\n        TargetSpec spec;',
        '    struct Content {\n        uint64_t gen = 0;\n        TargetSpec spec;',
        'dcsm2_port.h Content gen'
      );
      ph = replaceExactOrThrow(
        ph,
        [
          '    uint64_t take(std::deque<uint64_t> *q);',
          '    void refuse(uint64_t scene, Content &c, Refusal r, const std::string &why, int64_t now_ms);',
          '',
          '    Dcsm2Wire *wire_;',
          '    SlotManager *manager_ = nullptr;',
          '    uint64_t hmi_handle_ = 1;',
          '    bool up_ = false;',
          '    std::map<uint64_t, Content> contents_;   /* by scene id */',
          '    /* Unfetches sent per scene id whose REMOVED may still come. The KOMBI',
          '     * answers in order, so they come before the FETCHED of a later fetch',
          '     * of the same id, which clears the count. */',
          '    std::map<uint64_t, int> unfetched_;',
          '    std::deque<uint64_t> fetches_, maps_;    /* awaiting a reply, oldest first */',
          '    struct Unmap {',
          '        uint64_t scene = 0, handle = 0;   /* handle 0: ours */',
          '    };',
          '    std::deque<Unmap> unmaps_;',
          '    struct Unfetch {',
          '        uint64_t scene = 0;',
          '        bool removal = false;   /* the content was fetched: a REMOVED answers it */',
          '    };',
          '    std::deque<Unfetch> unfetches_;',
          '    /* Releases not confirmed yet, by scene id: unfetch replies and REMOVEDs',
          '     * still to come. */',
          '    struct Pending {',
          '        int replies = 0, removals = 0;',
          '    };',
        ].join('\n'),
        [
          '    struct InFlight {',
          '        uint64_t scene = 0, handle = 0, gen = 0;',
          '        bool removal = false;',
          '    };',
          '    void track_inflight(uint16_t method, uint16_t session, const InFlight &req);',
          '    void purge_scene_inflight(uint64_t scene, uint64_t gen);',
          '    void refuse(uint64_t scene, Content &c, Refusal r, const std::string &why, int64_t now_ms);',
          '',
          '    Dcsm2Wire *wire_;',
          '    SlotManager *manager_ = nullptr;',
          '    uint64_t hmi_handle_ = 1;',
          '    bool up_ = false;',
          '    uint64_t next_gen_ = 1;',
          '    std::map<uint64_t, Content> contents_;   /* by scene id */',
          '    /* Unfetches sent per scene id whose REMOVED may still come. The KOMBI',
          '     * answers in order, so they come before the FETCHED of a later fetch',
          '     * of the same id, which clears the count. */',
          '    std::map<uint64_t, int> unfetched_;',
          '    std::map<std::pair<uint16_t, uint16_t>, InFlight> inflight_;   /* (method, session) */',
          '    /* Releases not confirmed yet, by scene id: unfetch replies and REMOVEDs',
          '     * still to come. */',
          '    struct Pending {',
          '        uint64_t gen = 0;',
          '        int replies = 0, removals = 0;',
          '    };',
        ].join('\n'),
        'dcsm2_port.h inflight map'
      );
      fs.writeFileSync(portHPath, ph, 'utf8');
    }
  }

  const portCppPath = path.join(crDir, 'src', 'dcsm2_port.cpp');
  if (fs.existsSync(portCppPath)) {
    let pc = fs.readFileSync(portCppPath, 'utf8');
    if (pc.indexOf('void Dcsm2Port::track_inflight') === -1) {
      pc = replaceExactOrThrow(
        pc,
        [
          'void Dcsm2Port::request(const TargetSpec &t)',
          '{',
          '    Content &c = contents_[t.scene_id];',
          '    c = Content();',
          '    c.spec = t;',
          '    pending_.erase(t.scene_id);   /* confirmed or not, no longer awaited */',
          '    asked_[t.scene_id] = total_;',
          '    if (up_)',
          '        fetches_.push_back(t.scene_id);',
          '    wire_->fetch(t.scene_id);',
          '}',
        ].join('\n'),
        [
          'void Dcsm2Port::request(const TargetSpec &t)',
          '{',
          '    auto prev = contents_.find(t.scene_id);',
          '    if (prev != contents_.end())',
          '        purge_scene_inflight(t.scene_id, prev->second.gen);',
          '    Content &c = contents_[t.scene_id];',
          '    c = Content();',
          '    c.gen = next_gen_++;',
          '    c.spec = t;',
          '    pending_.erase(t.scene_id);   /* confirmed or not, no longer awaited */',
          '    asked_[t.scene_id] = total_;',
          '    const uint16_t sid = wire_->fetch(t.scene_id);',
          '    if (up_)',
          '        track_inflight(dcsm::kReqFetchContent, sid, InFlight{t.scene_id, 0, c.gen, false});',
          '}',
        ].join('\n'),
        'dcsm2_port.cpp request'
      );
      pc = replaceExactOrThrow(
        pc,
        [
          '    if (c.map_asked) {',
          '        unmaps_.push_back(Unmap{t.scene_id, 0});',
          '        wire_->unmap(t.scene_id);',
          '    }',
        ].join('\n'),
        [
          '    if (c.map_asked) {',
          '        const uint16_t sid = wire_->unmap(t.scene_id);',
          '        track_inflight(dcsm::kReqUnmapContent, sid, InFlight{t.scene_id, 0, c.gen, false});',
          '    }',
        ].join('\n'),
        'dcsm2_port.cpp unmap'
      );
      pc = replaceExactOrThrow(
        pc,
        [
          '    if (it->second.map_asked) {',
          '        if (up_)',
          '            unmaps_.push_back(Unmap{t.scene_id, 0});',
          '        wire_->unmap(t.scene_id);',
          '    }',
          '    wire_->unfetch(t.scene_id);',
          '    if (up_) {',
          '        unfetched_[t.scene_id]++;',
          '        unfetches_.push_back(Unfetch{t.scene_id, it->second.fetched});',
          '        Pending &p = pending_[t.scene_id];',
          '        p.replies++;',
          '        p.removals += it->second.fetched;',
          '    }',
          '    contents_.erase(it);',
        ].join('\n'),
        [
          '    const uint64_t rel_gen = it->second.gen;',
          '    const bool was_fetched = it->second.fetched;',
          '    purge_scene_inflight(t.scene_id, rel_gen);',
          '    if (it->second.map_asked) {',
          '        const uint16_t usid = wire_->unmap(t.scene_id);',
          '        if (up_)',
          '            track_inflight(dcsm::kReqUnmapContent, usid, InFlight{t.scene_id, 0, rel_gen, false});',
          '    }',
          '    const uint16_t fsid = wire_->unfetch(t.scene_id);',
          '    if (up_) {',
          '        unfetched_[t.scene_id]++;',
          '        Pending &p = pending_[t.scene_id];',
          '        if (p.gen == 0) p.gen = next_gen_++;',
          '        p.replies++;',
          '        p.removals += was_fetched;',
          '        track_inflight(dcsm::kReqUnfetchContent, fsid, InFlight{t.scene_id, 0, p.gen, was_fetched});',
          '    }',
          '    contents_.erase(it);',
        ].join('\n'),
        'dcsm2_port.cpp release'
      );
      pc = replaceExactOrThrow(
        pc,
        [
          '    asked_[t.scene_id] = total_;',
          '    maps_.push_back(t.scene_id);',
          '    wire_->map(t.scene_id, c.spec.content_class, c.spec.slot);',
          '    return true;',
          '}',
          '',
          'void Dcsm2Port::take_over(const TargetSpec &, uint64_t content)',
          '{',
          '    if (up_)',
          '        unmaps_.push_back(Unmap{content, hmi_handle_});',
          '    wire_->unmap_as(hmi_handle_, content);',
          '}',
          '',
          'uint64_t Dcsm2Port::take(std::deque<uint64_t> *q)',
          '{',
          '    if (q->empty())',
          '        return 0;',
          '    uint64_t s = q->front();',
          '    q->pop_front();',
          '    return s;',
          '}',
        ].join('\n'),
        [
          '    asked_[t.scene_id] = total_;',
          '    const uint16_t sid = wire_->map(t.scene_id, c.spec.content_class, c.spec.slot);',
          '    track_inflight(dcsm::kReqMapContent, sid, InFlight{t.scene_id, 0, c.gen, false});',
          '    return true;',
          '}',
          '',
          'void Dcsm2Port::take_over(const TargetSpec &, uint64_t content)',
          '{',
          '    const uint16_t sid = wire_->unmap_as(hmi_handle_, content);',
          '    if (up_)',
          '        track_inflight(dcsm::kReqUnmapContent, sid, InFlight{content, hmi_handle_, 0, false});',
          '}',
          '',
          'void Dcsm2Port::track_inflight(uint16_t method, uint16_t session, const InFlight &req)',
          '{',
          '    const std::pair<uint16_t, uint16_t> key{method, session};',
          '    auto it = inflight_.find(key);',
          '    if (it != inflight_.end()) {',
          '        bool still_live = false;',
          '        if (method == dcsm::kReqFetchContent || method == dcsm::kReqMapContent) {',
          '            auto cit = contents_.find(it->second.scene);',
          '            still_live = (cit != contents_.end() && cit->second.gen == it->second.gen);',
          '        } else if (method == dcsm::kReqUnfetchContent) {',
          '            auto pit = pending_.find(it->second.scene);',
          '            still_live = (pit != pending_.end() && pit->second.gen == it->second.gen);',
          '        }',
          '        if (still_live) {',
          '            log_warn("dcsm: session 0x%04x reused while request 0x%04x for 0x%llx is still in flight",',
          '                     session, method, (unsigned long long)it->second.scene);',
          '            return;',
          '        }',
          '    }',
          '    inflight_[key] = req;',
          '}',
          '',
          'void Dcsm2Port::purge_scene_inflight(uint64_t scene, uint64_t gen)',
          '{',
          '    for (auto it = inflight_.begin(); it != inflight_.end(); ) {',
          '        const uint16_t m = it->first.first;',
          '        if ((m == dcsm::kReqFetchContent || m == dcsm::kReqMapContent) &&',
          '            it->second.scene == scene && it->second.gen == gen) {',
          '            it = inflight_.erase(it);',
          '        } else {',
          '            ++it;',
          '        }',
          '    }',
          '}',
        ].join('\n'),
        'dcsm2_port.cpp remap/take_over/track_inflight'
      );
      pc = replaceExactOrThrow(
        pc,
        [
          '    fetches_.clear();',
          '    maps_.clear();',
          '    unmaps_.clear();',
          '    unfetches_.clear();',
          '    pending_.clear();',
        ].join('\n'),
        [
          '    inflight_.clear();',
          '    pending_.clear();',
        ].join('\n'),
        'dcsm2_port.cpp on_availability clear'
      );
      pc = replaceExactOrThrow(
        pc,
        [
          'void Dcsm2Port::on_reply(uint16_t method, bool ok, uint32_t status, const std::string &status_text, int64_t now_ms)',
          '{',
          '    total_.replies++;',
          '    status_gen_++;',
          '    if (method == dcsm::kReqUnmapContent) {',
          '        Unmap u;',
          '        if (!unmaps_.empty()) {',
          '            u = unmaps_.front();',
          '            unmaps_.pop_front();',
          '        }',
          '        if (u.handle)',
          '            log_info("dcsm: reply to the take-over unmap of 0x%llx as client 0x%llx: %s", (unsigned long long)u.scene,',
          '                     (unsigned long long)u.handle, ok ? status_text.c_str() : "no valid reply");',
          '        else',
          '            log_info("dcsm: reply to request 0x%04x (content 0x%llx): %s", method, (unsigned long long)u.scene,',
          '                     ok ? status_text.c_str() : "no valid reply");',
          '        return;   /* nothing waits on an unmap */',
          '    }',
          '    if (method == dcsm::kReqUnfetchContent) {',
          '        Unfetch u;',
          '        if (!unfetches_.empty()) {',
          '            u = unfetches_.front();',
          '            unfetches_.pop_front();',
          '        }',
          '        log_info("dcsm: reply to request 0x%04x (content 0x%llx): %s", method, (unsigned long long)u.scene,',
          '                 ok ? status_text.c_str() : "no valid reply");',
          '        auto p = pending_.find(u.scene);',
          '        if (p == pending_.end())',
          '            return;',
          '        p->second.replies--;',
          '        if (u.removal && !(ok && status == dcsm::E_DCSM_OK))',
          '            p->second.removals--;   /* not unfetched: no REMOVED comes */',
          '        settle(u.scene, p->second);',
          '        return;',
          '    }',
          '    const uint64_t scene = method == dcsm::kReqFetchContent ? take(&fetches_)',
          '                           : method == dcsm::kReqMapContent ? take(&maps_) : 0;',
          '    const std::string why = ok ? status_text : "no valid reply";',
          '    log_info("dcsm: reply to request 0x%04x (content 0x%llx): %s", method, (unsigned long long)scene, why.c_str());',
          '    auto it = contents_.find(scene);',
          '    if (ok && status == dcsm::E_DCSM_OK) {',
          '        if (method == dcsm::kReqMapContent && it != contents_.end() && it->second.phase == Phase::Mapping &&',
          '            it->second.accepted_ms < 0)',
          '            it->second.accepted_ms = now_ms;',
          '        if (method == dcsm::kReqFetchContent && it != contents_.end() && it->second.phase == Phase::Fetching)',
          '            it->second.fetch_accepted = true;',
          '        return;   /* the status event follows */',
          '    }',
          '    if (it == contents_.end())',
          '        return;   /* released since */',
          '    Content &c = it->second;',
          '    if (method == dcsm::kReqMapContent && c.phase == Phase::Mapping && c.accepted_ms >= 0) {',
          '        /* A repeat refused: the first map stands, as accepted. */',
          '        c.map_again = false;',
          '        log_info("dcsm: content 0x%llx: the repeated map is not taken (%s); waiting on the first one",',
          '                 (unsigned long long)scene, why.c_str());',
          '        return;',
          '    }',
          '    if ((method == dcsm::kReqFetchContent && c.phase == Phase::Fetching) ||',
          '        (method == dcsm::kReqMapContent && c.phase == Phase::Mapping))',
          '        refuse(scene, c, classify(ok, status), (method == dcsm::kReqFetchContent ? "fetch " : "map ") + why, now_ms);',
          '}',
        ].join('\n'),
        [
          'void Dcsm2Port::on_reply(uint16_t method, uint16_t session, bool ok, uint32_t status, const std::string &status_text, int64_t now_ms)',
          '{',
          '    total_.replies++;',
          '    status_gen_++;',
          '    auto fit = inflight_.find({method, session});',
          '    if (fit == inflight_.end()) {',
          '        log_info("dcsm: unmatched/late reply to request 0x%04x session 0x%04x: %s", method, session,',
          '                 ok ? status_text.c_str() : "no valid reply");',
          '        return;',
          '    }',
          '    const InFlight req = fit->second;',
          '    inflight_.erase(fit);',
          '    if (method == dcsm::kReqUnmapContent) {',
          '        if (req.handle)',
          '            log_info("dcsm: reply to the take-over unmap of 0x%llx as client 0x%llx: %s", (unsigned long long)req.scene,',
          '                     (unsigned long long)req.handle, ok ? status_text.c_str() : "no valid reply");',
          '        else',
          '            log_info("dcsm: reply to request 0x%04x (content 0x%llx): %s", method, (unsigned long long)req.scene,',
          '                     ok ? status_text.c_str() : "no valid reply");',
          '        return;   /* nothing waits on an unmap */',
          '    }',
          '    if (method == dcsm::kReqUnfetchContent) {',
          '        log_info("dcsm: reply to request 0x%04x (content 0x%llx): %s", method, (unsigned long long)req.scene,',
          '                 ok ? status_text.c_str() : "no valid reply");',
          '        auto p = pending_.find(req.scene);',
          '        if (p == pending_.end() || p->second.gen != req.gen)',
          '            return;',
          '        p->second.replies--;',
          '        if (req.removal && !(ok && status == dcsm::E_DCSM_OK))',
          '            p->second.removals--;   /* not unfetched: no REMOVED comes */',
          '        settle(req.scene, p->second);',
          '        return;',
          '    }',
          '    const uint64_t scene = req.scene;',
          '    const std::string why = ok ? status_text : "no valid reply";',
          '    log_info("dcsm: reply to request 0x%04x (content 0x%llx): %s", method, (unsigned long long)scene, why.c_str());',
          '    auto it = contents_.find(scene);',
          '    if (it == contents_.end() || it->second.gen != req.gen)',
          '        return;   /* released or reused since */',
          '    Content &c = it->second;',
          '    if (ok && status == dcsm::E_DCSM_OK) {',
          '        if (method == dcsm::kReqMapContent && c.phase == Phase::Mapping && c.accepted_ms < 0)',
          '            c.accepted_ms = now_ms;',
          '        if (method == dcsm::kReqFetchContent && c.phase == Phase::Fetching)',
          '            c.fetch_accepted = true;',
          '        return;   /* the status event follows */',
          '    }',
          '    if (method == dcsm::kReqMapContent && c.phase == Phase::Mapping && c.accepted_ms >= 0) {',
          '        /* A repeat refused: the first map stands, as accepted. */',
          '        c.map_again = false;',
          '        log_info("dcsm: content 0x%llx: the repeated map is not taken (%s); waiting on the first one",',
          '                 (unsigned long long)scene, why.c_str());',
          '        return;',
          '    }',
          '    if ((method == dcsm::kReqFetchContent && c.phase == Phase::Fetching) ||',
          '        (method == dcsm::kReqMapContent && c.phase == Phase::Mapping))',
          '        refuse(scene, c, classify(ok, status), (method == dcsm::kReqFetchContent ? "fetch " : "map ") + why, now_ms);',
          '}',
        ].join('\n'),
        'dcsm2_port.cpp on_reply'
      );
      pc = replaceExactOrThrow(
        pc,
        [
          '        if (up_)',
          '            maps_.push_back(scene);',
          '        wire_->map(scene, c.spec.content_class, c.spec.slot);',
        ].join('\n'),
        [
          '        {',
          '            const uint16_t sid = wire_->map(scene, c.spec.content_class, c.spec.slot);',
          '            if (up_)',
          '                track_inflight(dcsm::kReqMapContent, sid, InFlight{scene, 0, c.gen, false});',
          '        }',
        ].join('\n'),
        'dcsm2_port.cpp FETCHED map'
      );
      pc = replaceExactOrThrow(
        pc,
        [
          '    maps_.push_back(t.scene_id);',
          '    wire_->map(t.scene_id, c.spec.content_class, c.spec.slot);',
        ].join('\n'),
        [
          '    const uint16_t sid = wire_->map(t.scene_id, c.spec.content_class, c.spec.slot);',
          '    track_inflight(dcsm::kReqMapContent, sid, InFlight{t.scene_id, 0, c.gen, false});',
        ].join('\n'),
        'dcsm2_port.cpp remind map'
      );
      fs.writeFileSync(portCppPath, pc, 'utf8');
    }
  }

  // 5. test/dcsm2_port_test.cpp
  const testPath = path.join(crDir, 'test', 'dcsm2_port_test.cpp');
  if (fs.existsSync(testPath)) {
    let tc = fs.readFileSync(testPath, 'utf8');
    if (tc.indexOf('missing_map_reply()') === -1) {
      tc = replaceExactOrThrow(
        tc,
        [
          'struct Wire : Dcsm2Wire {',
          '    void fetch(uint64_t s) override { calls.push_back("fetch " + hex(s)); }',
          '    void map(uint64_t s, uint32_t c, uint64_t slot) override',
          '    {',
          '        calls.push_back("map " + hex(s) + " class " + std::to_string(c) + " slot " + hex(slot));',
          '    }',
          '    void unmap(uint64_t s) override { calls.push_back("unmap " + hex(s)); }',
          '    void unmap_as(uint64_t h, uint64_t s) override { calls.push_back("unmap " + hex(s) + " as " + hex(h)); }',
          '    void unfetch(uint64_t s) override { calls.push_back("unfetch " + hex(s)); }',
          '    void slots() override { calls.push_back("slots?"); }',
          '};',
        ].join('\n'),
        [
          'struct Wire : Dcsm2Wire {',
          '    uint16_t next_sid = 1;',
          '    std::map<uint16_t, std::deque<uint16_t>> sids;',
          '    uint16_t alloc_sid(uint16_t m) { uint16_t s = next_sid++; sids[m].push_back(s); return s; }',
          '    uint16_t pop_sid(uint16_t m) {',
          '        auto &q = sids[m];',
          '        if (q.empty()) return 0xBEEF;',
          '        uint16_t s = q.front();',
          '        q.pop_front();',
          '        return s;',
          '    }',
          '    uint16_t fetch(uint64_t s) override { calls.push_back("fetch " + hex(s)); return alloc_sid(dcsm::kReqFetchContent); }',
          '    uint16_t map(uint64_t s, uint32_t c, uint64_t slot) override',
          '    {',
          '        calls.push_back("map " + hex(s) + " class " + std::to_string(c) + " slot " + hex(slot));',
          '        return alloc_sid(dcsm::kReqMapContent);',
          '    }',
          '    uint16_t unmap(uint64_t s) override { calls.push_back("unmap " + hex(s)); return alloc_sid(dcsm::kReqUnmapContent); }',
          '    uint16_t unmap_as(uint64_t h, uint64_t s) override { calls.push_back("unmap " + hex(s) + " as " + hex(h)); return alloc_sid(dcsm::kReqUnmapContent); }',
          '    uint16_t unfetch(uint64_t s) override { calls.push_back("unfetch " + hex(s)); return alloc_sid(dcsm::kReqUnfetchContent); }',
          '    void slots() override { calls.push_back("slots?"); }',
          '};',
        ].join('\n'),
        'dcsm2_port_test.cpp Wire'
      );
      tc = tc.replace(/([A-Za-z0-9_]+\.)?port\.on_reply\((dcsm::kReq[A-Za-z0-9_]+),\s*/g, '$1port.on_reply($2, $1wire.pop_sid($2), ');
      tc = replaceExactOrThrow(
        tc,
        'int main()\n{',
        [
          'static void missing_map_reply()',
          '{',
          '    Rig r;',
          '    r.m.want(0, true, false);',
          '    r.tick();',
          '    r.port.on_reply(dcsm::kReqFetchContent, r.wire.pop_sid(dcsm::kReqFetchContent), true, dcsm::E_DCSM_OK, "E_DCSM_OK", r.now);',
          '    r.port.on_fetch_status(kMap, dcsm::E_FETCH_STATUS_FETCHED, r.now);',
          '    const uint16_t map_sid = r.wire.pop_sid(dcsm::kReqMapContent);',
          '    (void)map_sid; /* map reply lost */',
          '    r.m.want(1, true, false);',
          '    r.tick();',
          '    r.port.on_reply(dcsm::kReqFetchContent, r.wire.pop_sid(dcsm::kReqFetchContent), true, dcsm::E_DCSM_OK, "E_DCSM_OK", r.now);',
          '    r.port.on_fetch_status(kPanel, dcsm::E_FETCH_STATUS_FETCHED, r.now);',
          '    const uint16_t panel_sid = r.wire.pop_sid(dcsm::kReqMapContent);',
          '    calls.clear();',
          '    r.port.on_reply(dcsm::kReqMapContent, panel_sid, true, dcsm::E_DCSM_PRIOTOOLOW, "E_DCSM_PRIOTOOLOW", r.now);',
          '    ok("missing_map_reply: panel refused, map unaffected",',
          '       r.m.status(1).state == TargetState::Waiting && r.m.status(0).state == TargetState::Acquiring);',
          '}',
          '',
          'static void late_replies_after_reuse()',
          '{',
          '    Rig r;',
          '    const TargetSpec &map = r.m.targets()[0];',
          '    r.m.want(0, true, false);',
          '    r.tick();',
          '    const uint16_t old_fetch = r.wire.pop_sid(dcsm::kReqFetchContent);',
          '    r.port.on_reply(dcsm::kReqFetchContent, old_fetch, true, dcsm::E_DCSM_OK, "E_DCSM_OK", r.now);',
          '    r.port.on_fetch_status(kMap, dcsm::E_FETCH_STATUS_FETCHED, r.now);',
          '    const uint16_t old_map = r.wire.pop_sid(dcsm::kReqMapContent);',
          '    r.port.on_map_status(kMap, 0, dcsm::E_MAP_STATUS_MAPPED_FOREGROUND, r.now);',
          '    r.m.want(0, false, false);',
          '    while (r.m.status(0).state != TargetState::Idle) r.tick();',
          '    const uint16_t old_unfetch = r.wire.pop_sid(dcsm::kReqUnfetchContent);',
          '    r.port.on_fetch_status(kMap, dcsm::E_FETCH_STATUS_REMOVED, r.now);',
          '    r.port.on_reply(dcsm::kReqUnfetchContent, old_unfetch, true, dcsm::E_DCSM_OK, "E_DCSM_OK", r.now);',
          '    r.m.want(0, true, false);',
          '    r.tick();',
          '    r.port.on_reply(dcsm::kReqMapContent, old_map, true, dcsm::E_DCSM_PRIOTOOLOW, "E_DCSM_PRIOTOOLOW", r.now);',
          '    ok("late_replies_after_reuse: old map refusal ignored", r.m.status(0).state == TargetState::Acquiring);',
          '    r.port.on_reply(dcsm::kReqFetchContent, r.wire.pop_sid(dcsm::kReqFetchContent), true, dcsm::E_DCSM_OK, "E_DCSM_OK", r.now);',
          '    r.port.on_fetch_status(kMap, dcsm::E_FETCH_STATUS_FETCHED, r.now);',
          '    r.port.on_map_status(kMap, 0, dcsm::E_MAP_STATUS_MAPPED_FOREGROUND, r.now);',
          '    r.m.want(0, false, false);',
          '    while (r.m.status(0).state != TargetState::Idle) r.tick();',
          '    /* Duplicate/late old unfetch refusal must not confirm new release */',
          '    r.port.on_reply(dcsm::kReqUnfetchContent, old_unfetch, true, dcsm::E_DCSM_CONTENTID_UNKNOWN, "E_DCSM_CONTENTID_UNKNOWN", r.now);',
          '    ok("late_replies_after_reuse: old unfetch does not confirm new release", !r.port.confirmed(map));',
          '}',
          '',
          'static void session_wrap_and_duplicate()',
          '{',
          '    Rig r;',
          '    r.wire.next_sid = 0xFFFE;',
          '    r.m.want(0, true, false);',
          '    r.tick();',
          '    const uint16_t s_fetch = r.wire.pop_sid(dcsm::kReqFetchContent);',
          '    ok("session_wrap: fetch sid 0xFFFE", s_fetch == 0xFFFE);',
          '    r.port.on_reply(dcsm::kReqFetchContent, s_fetch, true, dcsm::E_DCSM_OK, "E_DCSM_OK", r.now);',
          '    r.port.on_fetch_status(kMap, dcsm::E_FETCH_STATUS_FETCHED, r.now);',
          '    const uint16_t s_map = r.wire.pop_sid(dcsm::kReqMapContent);',
          '    ok("session_wrap: map sid 0xFFFF", s_map == 0xFFFF);',
          '    r.port.on_reply(dcsm::kReqMapContent, s_map, true, dcsm::E_DCSM_OK, "E_DCSM_OK", r.now);',
          '    /* Duplicate reply with same session must be ignored */',
          '    r.port.on_reply(dcsm::kReqMapContent, s_map, true, dcsm::E_DCSM_PRIOTOOLOW, "E_DCSM_PRIOTOOLOW", r.now);',
          '    ok("duplicate_reply: second refusal for consumed session ignored", r.m.status(0).state == TargetState::Acquiring);',
          '    r.m.want(1, true, false);',
          '    r.tick();',
          '    const uint16_t s_wrap0 = r.wire.pop_sid(dcsm::kReqFetchContent);',
          '    ok("session_wrap: panel fetch wrapped to 0x0000", s_wrap0 == 0x0000);',
          '    r.port.on_reply(dcsm::kReqFetchContent, s_wrap0, true, dcsm::E_DCSM_OK, "E_DCSM_OK", r.now);',
          '    r.port.on_fetch_status(kPanel, dcsm::E_FETCH_STATUS_FETCHED, r.now);',
          '    const uint16_t s_wrap1 = r.wire.pop_sid(dcsm::kReqMapContent);',
          '    ok("session_wrap: panel map wrapped to 0x0001", s_wrap1 == 0x0001);',
          '    r.port.on_reply(dcsm::kReqMapContent, s_wrap1, true, dcsm::E_DCSM_OK, "E_DCSM_OK", r.now);',
          '    r.port.on_map_status(kPanel, 0, dcsm::E_MAP_STATUS_MAPPED_FOREGROUND, r.now);',
          '    ok("session_wrap: panel shown across 16-bit wrap", r.m.status(1).state == TargetState::Shown);',
          '}',
          '',
          'int main()\n{',
        ].join('\n'),
        'dcsm2_port_test.cpp new regression tests'
      );
      tc = replaceExactOrThrow(
        tc,
        '    hidden_slot();\n    std::printf(',
        '    hidden_slot();\n    missing_map_reply();\n    late_replies_after_reuse();\n    session_wrap_and_duplicate();\n    std::printf(',
        'dcsm2_port_test.cpp main calls'
      );
      fs.writeFileSync(testPath, tc, 'utf8');
    }
  }
}

// Backport UW-014 (idrive-apps#454): reset AndroidAuto guidance state on AA PID change
function patchAaPidGuidanceReset(wocDir) {
  const ghPath = path.join(wocDir, 'src', 'guidance_hook.cpp');
  if (fs.existsSync(ghPath)) {
    let src = fs.readFileSync(ghPath, 'utf8');
    if (src.indexOf('if (s.pid != pid)\n        s = State();') === -1) {
      src = replaceExactOrThrow(
        src,
        [
          '    State &s = src_[AndroidAuto];',
          '    s.pid = pid;',
          '    s.at = now;',
        ].join('\n'),
        [
          '    State &s = src_[AndroidAuto];',
          '    if (s.pid != pid)',
          '        s = State();',
          '    s.pid = pid;',
          '    s.at = now;',
        ].join('\n'),
        'waze-on-cluster/src/guidance_hook.cpp AA PID reset'
      );
      fs.writeFileSync(ghPath, src, 'utf8');
    }
  }

  const testPath = path.join(wocDir, 'test', 'guidance_hook_test.cpp');
  if (fs.existsSync(testPath)) {
    let tc = fs.readFileSync(testPath, 'utf8');
    if (tc.indexOf('AA new pid active clears stale list') === -1) {
      tc = replaceExactOrThrow(
        tc,
        '    std::printf(failures ? "%d FAILED\\n" : "all ok\\n", failures);',
        [
          '    {',
          '        PhoneGuidance g;',
          '        feed(&g, update(1, "300", 2, {}), 100, 10);',
          '        feed(&g, someip(11, event_list({turn("150", 4, "Rua Um", 5)})), 200, 20);',
          '        Payload active_st;',
          '        active_st.u32(1).u32(2);',
          '        feed(&g, someip(9, active_st.b), 200, 30);',
          '        ok("AA same pid active keeps maneuver", g.list(PhoneGuidance::AndroidAuto).size() == 1 && g.list(PhoneGuidance::AndroidAuto)[0].distance == "150 m");',
          '        feed(&g, someip(9, active_st.b), 201, 40);',
          '        ok("AA new pid active clears stale list and preserves CarPlay",',
          '           g.list(PhoneGuidance::AndroidAuto).empty() && g.pick(2) == -1 && g.pick(1) == PhoneGuidance::CarPlay);',
          '        feed(&g, someip(11, event_list({turn("80", 4, "Rua Nova", 5)})), 201, 50);',
          '        ok("AA new pid recovers on fresh events",',
          '           g.list(PhoneGuidance::AndroidAuto).size() == 1 && g.list(PhoneGuidance::AndroidAuto)[0].distance == "80 m" && g.pick(2) == PhoneGuidance::AndroidAuto);',
          '    }',
          '    std::printf(failures ? "%d FAILED\\n" : "all ok\\n", failures);',
        ].join('\n'),
        'waze-on-cluster/test/guidance_hook_test.cpp AA PID reset test'
      );
      fs.writeFileSync(testPath, tc, 'utf8');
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
  // 1d. Backport UW-013 (early SIGINT/SIGTERM mask before log thread) & UW-012 (Dcsm2 session reply matching)
  patchIdrive7EarlySigmask(crDir);
  patchDcsm2SessionReplyMatch(crDir);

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
  // 3b3. Experimental Day/Night YUV420 HUD Visual Purity v5.0 Filter (auto/pure/off, ctl.sock controlled)
  patchHudPureFilter(wocDir);
  // 3b4. HUD v2 independent target rect & full-height source crop (288x288 / 288x240)
  patchHudV2CropGeometry(wocDir);
  // 3c. Scale CarPlay physical mm proportionally with --res so 1632x720 stays at ~200 PPI (@2x, never @3x)
  patchCarplayPhysicalSize(wocDir);
  // 3d. Backport UW-014 (reset Android Auto guidance state when AA PID changes)
  patchAaPidGuidanceReset(wocDir);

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
  patchHudPureFilter,
  patchDisableDltAutoFollow,
  patchIdriveApps
};
