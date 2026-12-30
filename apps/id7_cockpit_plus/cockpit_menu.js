// SPDX-License-Identifier: GPL-3.0-only
// Copyright (C) 2026 Hyperionism (ID7 Cockpit+ Contributors)
'use strict';

// Studio v2.2: OEM-grade graphical menu for BMW iDrive 7 (MGU).
// Strict Node 8.16.2 (ES2017): no optional chaining, no ??, no parameterless catch.
const { Canvas } = require('./kit/canvas');
const { t, getLanguage } = require('./kit/i18n');
const studioAssets = require('./studio_assets');
const W = 1280, H = 416, COUNT = 5;
const DONATE_URL = 'https://hyperionism.github.io/cockpit-plus-donate/';

const names = {
    home: ['Cockpit+', 'Cockpit+', 'Cockpit+'],
    cluster: ['Instrument cluster', '仪表显示', '儀表顯示'],
    nav: ['Map & guidance', '地图与导航', '地圖與導航'],
    hud: ['Head-up display', '抬头显示', '抬頭顯示'],
    hudCalib: ['HUD calibration', 'HUD 标定与调试', 'HUD 標定與調試'],
    layout: ['Position editor', '位置编辑', '位置編輯'],
    system: ['System settings', '系统设置', '系統設定'],
    diagnostics: ['Diagnostics & logs', '诊断与日志', '診斷與日誌'],
    record: ['Record full diagnostic logs', '录制全量诊断日志', '錄製全量診斷日誌'],
    stop: ['Stop recording', '停止录制', '停止錄製'],
    exportLogs: ['Export via phone QR', '打包并导出', '打包並匯出'],
    exportBasic: ['Export basic logs', '导出基础日志', '匯出基礎日誌'],
    exportFull: ['Export full logs', '导出全量日志', '匯出全量日誌'],
    finish: ['Stop & export full logs', '停止并导出全量日志', '停止並匯出全量日誌'],
    refreshLogs: ['Update archive', '重新打包', '重新打包'],
    stopExport: ['Stop sharing', '关闭共享', '關閉共享'],
    packing: ['Packing logs...', '正在打包…', '正在打包…'],
    scan: ['Scan to download', '扫码下载日志', '掃碼下載日誌'],
    scanCalib: ['Scan to calibrate', '手机扫码微调', '手機掃碼微調'],
    failed: ['Export failed', '导出失败', '匯出失敗'],
    diagModeBasic: ['Basic logs only (record first for issues)', '当前仅含基础日志（排障请先录制）', '目前僅含基礎日誌（排障請先錄製）'],
    diagModeFull: ['Full trace ready to export', '已录制全量轨迹，可直接导出', '已錄製全量軌跡，可直接匯出'],
    diagModeRec: ['Recording full diagnostic logs', '全量诊断日志录制中', '全量診斷日誌錄製中'],
    diagModeRecCrash: ['Recording (includes pre-crash trace)', '录制中（含崩溃前记录）', '錄製中（含崩潰前記錄）'],
    diagDiff1: ['Basic: snapshot, system logs & saved traces', '基础日志：含快照、系统日志及已有轨迹', '基礎日誌：含快照、系統日誌及已有軌跡'],
    diagDiff2: ['Full: record -> reproduce -> stop & export', '全量日志：先录制复现问题再导出', '全量日誌：先錄製復現問題再匯出'],
    calibBox: ['Crosshair (30s)', '十字准星', '十字準星'],
    calibDemo: ['Demo replay (30s)', '效果演示', '效果演示'],
    calibPhoneQr: ['Phone QR tuning', '手机扫码微调', '手機掃碼微調'],
    calibRunning: ['Active', '运行中', '運行中'],
    calibGuide1: ['1. Turn on crosshair to check windshield frame', '1. 开启十字准星观察风挡基准', '1. 開啟十字準星觀察風擋基準'],
    calibGuide2: ['2. Same Wi-Fi / hotspot as car & scan QR', '2. 手机与车机同 Wi-Fi/热点扫码微调', '2. 手機與車機同 Wi-Fi/熱點掃碼微調'],
    diagGuide1: ['1. Start recording before reproducing issue', '1. 复现问题前先开启录制', '1. 復現問題前先開啟錄製'],
    diagGuide2: ['2. Tap Export after reproducing', '2. 复现后点击打包并导出', '2. 復現後點擊打包並匯出'],
    diagGuide3: ['3. Same Wi-Fi / hotspot as car & scan QR', '3. 手机与车机同 Wi-Fi/热点扫码下载', '3. 手機與車機同 Wi-Fi/熱點掃碼下載'],
    xAxis: ['Horizontal', '水平位置', '水平位置'],
    yAxis: ['Vertical', '垂直位置', '垂直位置'],
    adjust: ['Turn to adjust, press to finish', '旋转微调，按下完成', '旋轉微調，按下完成'],
    read: ['Read vehicle sensors', '读取车辆传感器', '讀取車輛感測器'],
    details: ['All sensor details', '全部传感器详情', '全部感測器詳情'],
    alerts: ['Alert previews', '预警演示', '警示預覽'],
    sensors: ['Sensor request', '传感器请求', '感測器請求'],
    temps: ['Oil / coolant / gearbox', '机油 / 冷却液 / 变速箱', '機油 / 冷卻液 / 變速箱'],
    scene: ['Preview scene', '预览场景', '預覽場景'],
    ordinary: ['City', '城市道路', '城市道路'],
    junction: ['Junction', '路口放大', '路口放大'],
    highway: ['Highway', '高速公路', '高速公路'],
    lanes: ['Multi-lane', '多车道', '多車道'],
    left: ['Left', '左移', '左移'], right: ['Right', '右移', '右移'],
    up: ['Up', '上移', '上移'], down: ['Down', '下移', '下移'],
    reset: ['Reset this item', '恢复默认位置', '還原預設位置'],
    clusterPreview: ['Cluster preview', '仪表预览', '儀表預覽'],
    hudPreview: ['HUD preview', '抬头显示预览', '抬頭顯示預覽'],
    parked: ['Stop to adjust', '请停车后调整', '請停車後調整'],
    road: ['Park Avenue', '芙蓉西路', '芙蓉西路'],
    exit: ['Exit', '出口', '出口'],
    back: ['Back', '返回', '返回'],
    backParent: ['< Back to previous menu', '< 返回上一级', '< 返回上一級'],
    about: ['Support & About', '支持项目与关于', '支持專案與關於'],
    aboutSupport: ['Support the project', '支持项目', '支持專案'],
    aboutVoluntary: ['Voluntary donation', '自愿捐赠', '自願捐贈'],
    aboutNoRestrict: ['Donations never restrict any features.', '捐赠不影响软件功能的使用。', '捐贈不影響軟體功能的使用。'],
    aboutScanHint: ['Scan while parked to open support page', '请停车后使用手机扫码打开支持页', '請停車後使用手機掃碼開啟支持頁'],
    aboutLicense: ['License & Attribution', '开源协议与署名声明', '開源協議與署名聲明'],
    aboutLicSub: ['GPL-3.0 · Read', 'GPL-3.0 · 必读', 'GPL-3.0 · 必讀'],
    aboutAuthor: ['Copyright (C) 2026 Hyperionism', '版权所有 (C) 2026 Hyperionism / 国境线', '版權所有 (C) 2026 Hyperionism / 國境線'],
    aboutGpl1: ['GPL-3.0-only · NO WARRANTY', 'GPL-3.0 协议 · 按现状提供无担保', 'GPL-3.0 協議 · 按現狀提供無擔保'],
    aboutGpl2: [
        'Redistributions & edits must keep attribution, LICENSE / NOTICE & source (Sec. 5-7).',
        '再分发或修改版本须保留署名、LICENSE / NOTICE 及对应源码（Sec. 5-7）。',
        '再分發或修改版本須保留署名、LICENSE / NOTICE 及對應原始碼（Sec. 5-7）。',
    ],
    aboutFreeNote: [
        '100% free & open source; voluntary donations never restrict features.',
        '本项目完全免费开源，捐赠自愿且不影响任何功能。',
        '本專案完全免費開源，捐贈自願且不影響任何功能。',
    ],
    aboutAfterSales: [
        '3rd-party fees/support are handled by the seller; author offers no commercial warranty.',
        '第三方收费与售后由其自行处理；自愿捐赠不构成商业服务，作者不提供额外售后承诺。',
        '第三方收費與售後由其自行處理；自願捐贈不構成商業服務，作者不提供額外售後承諾。',
    ],
    aboutLicIntro: [
        'Open source under GPL-3.0, provided AS IS with no warranty (Sec. 15-16); 3rd-party fees/support are unrelated.',
        '本项目为 GPL-3.0 开源软件，按现状提供且无担保（Sec. 15-16）；第三方收费或售后与原作者无关。',
        '本專案為 GPL-3.0 開源軟體，按現狀提供且無擔保（Sec. 15-16）；第三方收費或售後與原作者無關。',
    ],
    aboutLicB1: [
        'Redistributions or edits must keep author credit, LICENSE / NOTICE & this in-car legal notice (Sec. 5/7).',
        '再分发或修改版本须保留作者署名、LICENSE / NOTICE 及车机内「支持项目与关于」法定声明（Sec. 5/7）。',
        '再分發或修改版本須保留作者署名、LICENSE / NOTICE 及車機內「支持專案與關於」法定聲明（Sec. 5/7）。',
    ],
    aboutLicB2: [
        'Modified builds must mark changes, avoid official impersonation, and provide source per GPL-3.0 Section 6.',
        '修改版本须显著标注改动且不得冒充官方；对外分发须按 GPL-3.0 Section 6 提供或承诺提供完整对应源码。',
        '修改版本須顯著標註改動且不得冒充官方；對外分發須按 GPL-3.0 Section 6 提供或承諾提供完整對應原始碼。',
    ],
    aboutLicB3: [
        'No brand/author endorsement or white-label rebranding; license violations terminate rights per Sec. 8.',
        '不得以「ID7 Cockpit+」或作者名义作商业背书或白牌重塑；违反协议将依 GPL-3.0 Section 8 终止许可。',
        '不得以「ID7 Cockpit+」或作者名義作商業背書或白牌重塑；違反協議將依 GPL-3.0 Section 8 終止許可。',
    ],
    aboutLicRepo: ['Repo: Hyperionism/idrive7-cockpit-plus', '官方仓库：Hyperionism/idrive7-cockpit-plus', '官方倉庫：Hyperionism/idrive7-cockpit-plus'],
    aboutLicRepoSub: ['Full LICENSE, NOTICE & upstream credits on GitHub', '完整 LICENSE / NOTICE 及上游开源致谢详见仓库', '完整 LICENSE / NOTICE 及上游開源致謝詳見倉庫'],
    aboutQrTitle: ['Support · Voluntary', '支持项目 · 自愿捐赠', '支持專案 · 自願捐贈'],
    aboutQrNoRestrict: ['Never restricts features', '捐赠不影响任何功能', '捐贈不影響任何功能'],
    aboutQrScan: ['Scan while parked', '请停车后扫码支持', '請停車後掃碼支持'],
    aboutLicHint: ['Select License & Attribution for full terms', '选择「开源协议与署名声明」查看全文', '選擇「開源協議與署名聲明」查看全文'],
    on: ['On', '开启', '開啟'], off: ['Off', '关闭', '關閉'],
    version: ['Version', '版本', '版本'],
    valid: ['Valid for', '有效期', '有效期'],
    minUnit: ['min', '分钟', '分鐘'],
    secUnit: ['s', '秒', '秒'],
    recPrefix: ['Recorded', '录制', '錄製'],
    horzOff: ['Horizontal offset', '水平偏移', '水平偏移'],
    vertOff: ['Vertical offset', '垂直偏移', '垂直偏移'],
    classicMenu: ['Classic menu', '传统列表菜单', '傳統列表選單'],
    sensorsPage: ['All sensor details', '全部传感器详情', '全部感測器詳情'],
    sensorPower: ['Powertrain & efficiency', '动力与能耗', '動力與能耗'],
    sensorTemps: ['Temperatures', '温度监测', '溫度監測'],
    sensorChassis: ['Chassis & TPMS', '底盘与胎压', '底盤與胎壓'],
    sensorAux: ['12V, UDS & memory', '12V、UDS 与内存', '12V、UDS 與記憶體'],
    sensorNav: ['Navigation & vision', '导航与视觉状态', '導航與視覺狀態'],
    hudHintOwn: [
        'Cockpit+ draws turns, shields, dynamic lanes & 3D junctions on HUD. Stable & low-overhead.',
        '显示 Cockpit+ 增强转向、高速出口牌、动态车道线与 3D 路口放大图，稳定低耗。',
        '顯示 Cockpit+ 增強轉向、高速出口牌、動態車道線與 3D 路口放大圖，穩定低耗。',
    ],
    hudHintMap: [
        'Projects live 3D nav map onto windshield with floating top turn/ETA bar; clears OEM speed & ACC.',
        '将导航 3D 地图直接投屏至前挡风玻璃，顶部悬浮转向/路名/到达时间，自动避让原车车速与 ACC。',
        '將導航 3D 地圖直接投屏至前擋風玻璃，頂部懸浮轉向/路名/到達時間，自動避讓原車車速與 ACC。',
    ],
    hudHintYield: [
        'Hides Cockpit+ HUD guidance during active routes so BMW native HUD takes control.',
        '导航时隐藏 Cockpit+ HUD 引导，交由宝马原厂 HUD 显示（如需原厂车道请在含仪表目标下开启协议注入）。',
        '導航時隱藏 Cockpit+ HUD 引導，交由寶馬原廠 HUD 顯示（如需原廠車道請在含儀表目標下開啟協議注入）。',
    ],
    hudHintZoom: [
        'Adjusts HUD map crop zoom (default 1.33x). Higher zoom enlarges road names & limits; 1.0x shows widest view.',
        '调节 HUD 实时地图缩放倍率（默认 1.33×）：更高倍率可放大路名与限速，1.0× 视野最宽。',
        '調節 HUD 即時地圖縮放倍率（預設 1.33×）：更高倍率可放大路名與限速，1.0× 視野最寬。',
    ],
    hudHintTiming: [
        'Choose always-on (cruise 3D lanes + nav) or project the HUD map only during active routes.',
        '选择未设目的地巡航时是否也投屏 3D 车道，或仅在发起导航路线时显示。',
        '選擇未設目的地巡航時是否也投屏 3D 車道，或僅在發起導航路線時顯示。',
    ],
    hudHintSzStd: [
        'Standard (288x288): tall 1:1 3D road crop on the right, clearing OEM speed/SLI/ACC (288x240 with left vitals).',
        '标准（288×288）：右侧高纵深 1:1 居中裁剪 3D 视野，避开原车车速/ACC（开启左侧仪表数据时自动适配 288×240）。',
        '標準（288×288）：右側高縱深 1:1 置中裁剪 3D 視野，避開原車車速/ACC（開啟左側儀表資料時自動適配 288×240）。',
    ],
    hudHintSzCompact: [
        'Compact (240x240): smaller right-side 3D map crop with wider margins around OEM speed/ACC (240x200 with vitals).',
        '紧凑（240×240）：右侧小巧 1:1 居中裁剪视野，四周留白更充裕（开启左侧仪表数据时自动适配 240×200）。',
        '緊湊（240×240）：右側小巧 1:1 置中裁剪視野，四周留白更充裕（開啟左側儀表資料時自動適配 240×200）。',
    ],
    hudHintPure: [
        'Smart (default): Day Soft with 3D blue-sky suppression + Night Pure black BG. Full Pure forces all-day black BG.',
        '智能模式（默认）：白天柔和压暗蓝天保留完整道路，夜晚纯黑透明底去杂色；全天纯黑强制全天候透明底。',
        '智慧模式（預設）：白天柔和壓暗藍天保留完整道路，夜晚純黑透明底去雜色；全天純黑強制全天候透明底。',
    ],
    hudHintBar: [
        'Shows turn arrow, distance, road & compact lanes beside (or above) the HUD map, yielding to calls/popups.',
        '在投屏地图旁（或上方）显示转向、距离、路名与车道引导，自动避让来电与原车弹窗。',
        '在投屏地圖旁（或上方）顯示轉向、距離、路名與車道引導，自動避讓來電與原車彈窗。',
    ],
    hudOemTag: ['BMW Native HUD', '宝马原厂 HUD', '寶馬原廠 HUD'],
    hudOemTurnTag: ['BMW Native Turn', '宝马原厂转向区', '寶馬原廠轉向區'],
};

const pages = {
    home: 'cluster nav hud layout system diagnostics',
    system: 'enabled driverProfileOwn displayTarget vehicle uiLanguage smartAlerts unitSystem tempUnit fuelEffUnit evEffUnit pressUnit coldOilC oilWarnC coolantWarnC gearboxWarnC about classicMenu',
    about: 'aboutSupport aboutLicense',
    diagnostics: 'record exportLogs stopExport read details alerts',
    sensors: 'sensorPower sensorTemps sensorChassis sensorAux sensorNav read',
    cluster: 'clusterSpeedOverlay speedFontStyle speedScale speedPlate speedDisplayOffset ' +
        'widgetMedia mediaBackdrop mediaShowAlbum widgetTrip tripArcTheme widgetTpms bcDefaultPage ' +
        'gearDisplay brakeIndicator cabinTempDisplay hvSocGauge iceChargeBar cornerLeftDisplay cornerRightDisplay ' +
        'belowSpeedLine1 belowSpeedLine2 belowSpeedPlate',
    nav: 'mapHostMode mClusterMode mClusterSportPolicy nativeMapZoom mapBezelFeather mapBezelFeatherCustomPx mapBezelFeatherAlpha clusterPauseInSport ' +
        'clusterTurnCard turnCardTriggerM turnCardAlign turnCardScale turnCardPlate laneDisplayPosition ' +
        'clusterEtaPill etaPillScale etaPillPlate cidJunctionCluster amapLaneOutput clusterCidLaneScale callsHudOnly',
    hud: 'scene hudNavMode hudMapMode hudMapSize hudMapZoom hudMapPureFilter hudMapNavOverlay hudLayoutProfile hudCalib hudShowRoad hudShowTurn hudJunctionMode hudJunctionTriggerM ' +
        'hudShowLanes hudHeadway hudShowVitals hudLine1 hudLine2 hudLine3 hudPauseInSport',
    hudCalib: 'calibBox calibDemo calibPhoneQr',
    layout: 'posTarget posStep xAxis yAxis reset',
};

const scenes = ['ordinary', 'junction', 'highway', 'lanes'];
function word(key) {
    const lang = getLanguage();
    const entry = names[key];
    if (!entry) return String(key);
    return entry[lang === 'zh-CN' ? 1 : lang === 'zh-TW' ? 2 : 0];
}

function fitPage(cv) {
    const extra = (cv && typeof cv.extra === 'number' && cv.extra > 0) ? cv.extra : 0;
    const topY = cv.chrome ? 38 : 0;
    const effH = (520 - topY) + extra;
    const scale = Math.min(1600 / W, effH / H);
    const ox = (1600 - W * scale) / 2;
    const oy = topY + Math.max(0, (effH - H * scale) / 2);
    function points(list) { return list.map(p => [ox + p[0] * scale, oy + p[1] * scale]); }
    return {
        ox, oy, scale,
        clear: c => cv.clear(c),
        text: (str, x, y, size, c, o) => cv.text(str, Math.round(ox + x * scale), Math.round(oy + y * scale), Math.round(size * scale), c, o),
        textWidth: (str, size, o) => cv.textWidth(str, Math.round(size * scale), o) / scale,
        line: (x, y, u, v, w, c) => cv.line(ox + x * scale, oy + y * scale, ox + u * scale, oy + v * scale, w * scale, c),
        polyline: (list, w, c) => cv.polyline(points(list), w * scale, c),
        quad: (list, c) => cv.quad(points(list), c),
        arc: (x, y, a, b, start, end, c) => cv.arc(ox + x * scale, oy + y * scale, a * scale, b * scale, start, end, c),
        circle: (x, y, r, c) => cv.circle(ox + x * scale, oy + y * scale, r * scale, c),
        roundRect: (x, y, w, h, r, c) => cv.roundRect(ox + x * scale, oy + y * scale, w * scale, h * scale, r * scale, c),
        strokeRoundRect: (x, y, w, h, r, l, c) => cv.strokeRoundRect(ox + x * scale, oy + y * scale, w * scale, h * scale, r * scale, l * scale, c),
        fillRect: (x, y, w, h, c) => cv.fillRect(ox + x * scale, oy + y * scale, w * scale, h * scale, c),
        rampRect: (x, y, w, h, r, c) => cv.rampRect(ox + x * scale, oy + y * scale, w * scale, h * scale, r * scale, c),
        image: (asset, x, y, w, h) => {
            if (!asset) return;
            const dx = ox + x * scale, dy = oy + y * scale, dw = w * scale, dh = h * scale;
            if (typeof cv.image === 'function') cv.image(asset.id, dx, dy, dw, dh);
            else if (typeof cv.drawImage === 'function' && asset.data) cv.drawImage(asset.data, asset.w, asset.h, dx, dy, dw, dh);
        },
        target: (x, y, w, h, fn, key) => cv.target(ox + x * scale, oy + y * scale, w * scale, h * scale, fn, key, 6),
    };
}

function createMenu(ctx, actions) {
    const { ui, settings } = ctx;
    const hideBarBtn = typeof ctx.hideButton === 'function'
        ? (id) => ctx.hideButton(id)
        : (ctx.display && typeof ctx.display.hideButton === 'function' ? (id) => ctx.display.hideButton(id) : null);
    if (hideBarBtn) ['ST_PREV', 'ST_NEXT', 'ST_OK', 'ST_BACK'].forEach(hideBarBtn);
    let shown = false, focus = true, covered = false, asleep = false, stopped = false, editing = false, diagOn = false;
    let page = 'home', index = 0, scene = 0, surface = null, dirty = true, pending = false, visEpoch = 0;
    let language, generation = 0, nextSample = 0, telemetry, reading = false;
    let lastSnapshot = '', choice = null, axis = '', qr = null, bridge = null;
    let bridgeDropTimer = null, knobTimer = null, knobDelta = 0, fallbackDone = false;
    let renderdPrev, inputSource = '';

    const FALLBACK_OTHER_SCREENS = ['SETTINGS', 'MAIN', 'GENERAL', 'UNITS', 'ALERTS', 'CLUSTER', 'COCKPIT_NAV', 'LAYOUT_POS', 'HUD', 'HUD_CALIB', 'DIAG'];
    function isCovered() {
        const d = ctx.display;
        if (d && typeof d._otherScreenVisible === 'function') return Boolean(d._otherScreenVisible());
        if (!ui || typeof ui.isVisible !== 'function') return false;
        if (ui.isVisible('SETTINGS')) return true;
        const list = (ctx.spec && Array.isArray(ctx.spec.screens) && ctx.spec.screens.length)
            ? ctx.spec.screens.map(s => s && s.name).filter(n => n && n !== 'STUDIO')
            : FALLBACK_OTHER_SCREENS;
        for (let i = 0; i < list.length; i++) {
            if (ui.isVisible(list[i])) return true;
        }
        return false;
    }

    function resetRenderdCcu() { renderdPrev = undefined; inputSource = ''; clearKnob(); }

    function handleCcuPacket(v, prevRef, fromRenderd) {
        if (!v) return prevRef;
        const n = v.frontRotaryEncoderOperation;
        if (!Number.isInteger(n) || n < 0 || n > 65535) return prevRef;
        const pb = v.frontRotaryEncoderPushButton, def = v.frontRotaryEncoderDeflection;
        const pressed = pb === 1 || pb === 2 || /^DREHGEBER_(KURZ|LANG)_GEDRUECKT$/.test(pb);
        let dir = '';
        ['NORD', 'OST', 'SUED', 'WEST'].forEach((name, j) => {
            if (def === 1 + j * 3 || def === 2 + j * 3 || (String(def).indexOf(name + '_') === 0 &&
                /_(KURZ|LANG)_GEDRUECKT$/.test(def))) dir = name;
        });
        const old = prevRef;
        const nextPrev = { n, pressed, dir };
        if (!old) return nextPrev;
        const delta = ((n - old.n + 32768) & 65535) - 32768;
        if (pb === 15 && def === 15) return nextPrev;
        if (pressed && !old.pressed) {
            flushKnob();
            go(keys()[index]);
        } else if (dir && dir !== old.dir) {
            if (dir === 'OST') { flushKnob(); go(keys()[index]); }
            else if (dir === 'WEST' && fromRenderd) { flushKnob(); go('back'); }
            else if (dir === 'NORD' || dir === 'SUED') move(dir === 'NORD' ? -1 : 1);
        } else if (delta && Math.abs(delta) <= 64) {
            queueKnob(Math.sign(delta) * Math.min(5, Math.abs(delta)));
        }
        return nextPrev;
    }

    if (ctx.controller && typeof ctx.controller.onInput === 'function') {
        ctx.controller.onInput((v) => {
            const d = ctx.display;
            if (!active() || (d && d.own && !d.own()) || (d && typeof d._shown === 'function' && !d._shown())) {
                resetRenderdCcu();
                return;
            }
            if (inputSource && inputSource !== 'renderd') clearKnob();
            inputSource = 'renderd';
            renderdPrev = handleCcuPacket(v, renderdPrev, true);
        });
    }

    function wantsBridge() {
        const d = ctx.display;
        return active() && ctx.signals && ctx.signals.watch && d && d.own && d.own() &&
            d.active('STUDIO') && d.gpu && d.gpu.info && d.gpu.info.controller === false;
    }

    function clearKnob() {
        if (knobTimer) { clearTimeout(knobTimer); knobTimer = null; }
        knobDelta = 0;
    }

    function teardownBridge() {
        clearKnob();
        if (bridgeDropTimer) { clearTimeout(bridgeDropTimer); bridgeDropTimer = null; }
        if (!bridge) return;
        const old = bridge;
        bridge = null;
        if (old && old.sub) old.sub.shutdown();
    }

    function syncController(immediateDrop) {
        if (!wantsBridge()) {
            if (immediateDrop || !active()) clearKnob();
            if (bridge) {
                clearKnob();
                if (bridge.reset) bridge.reset();
            }
            if (!bridge) return;
            if (immediateDrop || !shown || asleep || !focus || covered) {
                teardownBridge();
                return;
            }
            // Debounce transient display.active/onScreen flicker so FrontCCU stays consistent
            if (!bridgeDropTimer) {
                bridgeDropTimer = setTimeout(() => {
                    bridgeDropTimer = null;
                    if (!wantsBridge()) teardownBridge();
                }, 400);
                if (bridgeDropTimer && typeof bridgeDropTimer.unref === 'function') bridgeDropTimer.unref();
            }
            return;
        }
        if (bridgeDropTimer) { clearTimeout(bridgeDropTimer); bridgeDropTimer = null; }
        if (bridge) return;
        const owner = bridge = {};
        let prev;
        owner.reset = () => { prev = undefined; };
        function receive(v) {
            if (owner !== bridge || !v) return;
            if (!wantsBridge()) { prev = undefined; clearKnob(); return; }
            if (inputSource && inputSource !== 'bridge') clearKnob();
            inputSource = 'bridge';
            prev = handleCcuPacket(v, prev, false);
        }
        ctx.signals.watch('de.bmw.infotainment.controlelements.FrontCCU', '1',
            { statusRotaryEncoderState: receive }, ctx.log).then(sub => {
            if (bridge !== owner) sub.shutdown();
            else owner.sub = sub;
        }).catch(err => ctx.log.warn('Menu controller: ' + err));
    }

    function flushKnob() {
        if (knobTimer) { clearTimeout(knobTimer); knobTimer = null; }
        if (knobDelta) { const d = knobDelta; knobDelta = 0; move(d); }
    }

    function queueKnob(delta) {
        if (!active()) return;
        knobDelta += delta;
        if (knobTimer) return;
        // Apply immediately on first turn, coalesce rapid burst ticks over 40ms
        const first = knobDelta;
        knobDelta = 0;
        move(first);
        knobTimer = setTimeout(() => {
            knobTimer = null;
            if (knobDelta && active()) {
                const rem = knobDelta;
                knobDelta = 0;
                move(rem);
            }
        }, 40);
        if (knobTimer && typeof knobTimer.unref === 'function') knobTimer.unref();
    }

    function snapshot(view) {
        const data = {};
        if (view === 'system') {
            ['enabled', 'displayTarget', 'vehicle', 'uiLanguage', 'unitSystem'].forEach(k => {
                data[k] = [t(settings.item(k).label), k === 'enabled' ? word(settings.get(k) ? 'on' : 'off') : t(settings.display(k))];
            });
        } else if (view === 'diagnostics') {
            const mem = process.memoryUsage(), mb = bytes => Math.round(bytes / 1048576);
            data.rss = mb(mem.rss); data.heap = mb(mem.heapUsed); data.external = mb(mem.external);
            const st = actions.recording();
            data.active = st.active;
            data.hasTrace = Boolean(st.hasTrace || st.active);
            data.recovered = Boolean(st.recovered);
            data.totalElapsedSec = st.totalElapsedSec || 0;
            const ex = st.exportState || {};
            data.busy = !!ex.busy; data.failed = !!ex.error;
            data.url = !st.active && ex.active && !ex.busy && !ex.error ? ex.url : '';
            data.archive = ex.archiveName || '';
            data.kb = Math.ceil((ex.archiveSize || 0) / 1024);
            data.localTime = ex.localTime || '';
            data.durationSec = ex.durationSec || 0;
            data.version = ex.version || ((ctx.spec && ctx.spec.version) ? ('v' + ctx.spec.version) : '');
            data.remainMin = ex.expiresAt ? Math.max(1, Math.ceil((ex.expiresAt - Date.now()) / 60000)) : 0;
            data.log = st.active ? Math.ceil(st.remainSec / 60) + ' ' + word('minUnit') : word('off');
            const v = telemetry || {};
            data.temps = [v.oilTempC, v.coolantTempC, v.gearboxOilC].map(n => Number.isFinite(n) ? Math.round(n) : '--').join(' / ') + ' C';
            data.read = reading ? t('Reading UDS...') : '--';
        } else if (view === 'sensors') {
            data.groups = typeof actions.sensors === 'function' ? (actions.sensors() || {}) : {};
            data.read = reading ? t('Reading UDS...') : '--';
        } else if (view === 'hudCalib') {
            const hc = typeof actions.hudCalib === 'function' ? (actions.hudCalib() || {}) : {};
            const phone = hc.phone || {};
            data.boxSec = hc.boxSec || 0;
            data.demoSec = hc.demoSec || 0;
            data.phoneActive = !!(phone.active || phone.pending);
            data.phonePending = !!phone.pending;
            data.phoneError = phone.error || '';
            data.url = phone.active && phone.url ? phone.url : '';
            data.shortUrl = data.url ? data.url.split('?')[0] : '';
            data.remainSec = phone.remainSec || 0;
        } else if (view === 'about') {
            data.version = (ctx.spec && ctx.spec.version) ? ('v' + ctx.spec.version) : '';
            data.url = DONATE_URL;
        }
        return data;
    }

    function active() { return shown && focus && !asleep && !covered; }
    function targetKey() {
        const k = String(settings.get('posTarget') || '');
        return actions.targets[k] ? k : 'turn_card';
    }
    function target() { return actions.targets[targetKey()] || actions.targets.turn_card; }

    let lastNeedsBack = false;
    function needsBackRow() {
        const d = ctx.display;
        return Boolean(page !== 'home' && !choice && d && d.gpu && d.gpu.info && d.gpu.info.controller === false);
    }

    function keys() {
        if (choice) return choice.options.map((v, i) => 'option' + i);
        const list = pages[page].split(' ').filter(k => {
            if (k === 'yAxis') return !!target().yKey;
            if (k === 'stopExport') {
                const ex = actions.recording().exportState;
                return ex && (ex.active || ex.busy);
            }
            if (page === 'nav' && (k === 'mClusterYieldSM' || k === 'mClusterSportPolicy') && !settings.get('mClusterMode')) return false;
            if (page === 'hud') {
                const hMode = settings.get('hudNavMode') || 'own_nav_minimap';
                if (hMode !== 'map_projection' && /^(hudMapMode|hudMapSize|hudMapZoom|hudMapPureFilter|hudMapNavOverlay)$/.test(k)) return false;
                if (hMode === 'map_projection' && /^(hudLayoutProfile|hudJunctionMode|hudJunctionTriggerM)$/.test(k)) return false;
                if (hMode === 'yield_route' && /^(scene|hudLayoutProfile|hudShowLanes|hudShowRoad|hudShowTurn|hudJunctionMode|hudJunctionTriggerM)$/.test(k)) return false;
            }
            return true;
        });
        if (needsBackRow()) list.push('rowBack');
        return list;
    }

    function sync(immediateDrop) {
        syncController(immediateDrop);
        if (!active()) resetRenderdCcu();
        if (!active() || !stopped) {
            axis = '';
            if (page === 'layout' && choice) { index = choice.parent; choice = null; }
        }
        if (!active() || (page !== 'diagnostics' && page !== 'hudCalib' && page !== 'about')) qr = null;
        const next = active() && stopped && page === 'layout';
        if (editing !== next) { editing = next; actions.editing(next); }
        const nextDiag = active() && (page === 'diagnostics' || page === 'sensors');
        if (diagOn !== nextDiag) {
            diagOn = nextDiag;
            if (typeof actions.diagActive === 'function') actions.diagActive(nextDiag);
        }
    }

    function refresh() {
        dirty = true;
        if (!active() || pending) return;
        pending = true;
        setImmediate(() => {
            pending = false;
            if (!active() || !dirty) return;
            dirty = false;
            try { paint(); } catch (err) { fail(err); }
        });
    }

    function fail(err) {
        ctx.log.warn('Graphical menu: ' + err);
        if (shown && !fallbackDone) {
            fallbackDone = true;
            visible(false);
            if (ui && typeof ui.open === 'function') ui.open('MAIN');
        }
    }

    function releaseStudioLastPx(expectedVisEpoch) {
        if (shown) return;
        if (expectedVisEpoch !== undefined && visEpoch !== expectedVisEpoch) return;
        const st = ui && ui._img && ui._img.STUDIO_GFX;
        if (!st) return;
        if (st.busy) {
            const closeVisEpoch = visEpoch;
            Promise.resolve(st.busy).then(() => {
                if (shown || visEpoch !== closeVisEpoch) return;
                const cur = ui && ui._img && ui._img.STUDIO_GFX;
                if (!cur) return;
                if (cur.busy) { releaseStudioLastPx(closeVisEpoch); return; }
                if (cur.lastPx) cur.lastPx = null;
            }, () => {});
            return;
        }
        if (st.lastPx) st.lastPx = null;
    }

    function visible(on) {
        shown = on;
        visEpoch++;
        lastSnapshot = ''; nextSample = 0; telemetry = null;
        focus = true;
        covered = on ? isCovered() : false;
        generation++;
        if (!on) {
            resetRenderdCcu();
            surface = null; choice = null; axis = ''; qr = null;
            page = 'home'; index = 0;
            studioAssets.releaseAssets();
            releaseStudioLastPx(visEpoch);
        }
        sync(!on); refresh();
    }

    function update(model) {
        const v = model.telemetry || {};
        if (shown) telemetry = v;
        syncController(false);
        const curNeedsBack = needsBackRow();
        const backChanged = curNeedsBack !== lastNeedsBack;
        if (backChanged) {
            lastNeedsBack = curNeedsBack;
            const maxIdx = Math.max(0, keys().length - 1);
            if (index > maxIdx) index = maxIdx;
            lastSnapshot = '';
            generation++;
        }
        const sleep = !!(v.carLocked || v.huPowerOff);
        const stationary = v.speedKmh === 0 && !v.demo;
        if (active() && !sleep && (page === 'diagnostics' || page === 'hudCalib' || page === 'sensors') && Date.now() >= nextSample) {
            nextSample = Date.now() + 1000;
            refresh();
        }
        if (!backChanged && asleep === sleep && stopped === stationary && language === getLanguage()) return;
        if (asleep !== sleep) lastSnapshot = '';
        asleep = sleep; stopped = stationary; language = getLanguage();
        sync(sleep); refresh();
    }

    function go(key) {
        if (!active() || !key) return;
        if (key === 'rowBack') key = 'back';
        if (pages[key]) { choice = null; axis = ''; }
        if (choice) {
            if (key !== 'back') {
                const optIdx = keys().indexOf(key);
                const pick = optIdx >= 0 ? choice.options[optIdx] : null;
                if (pick && (page !== 'layout' || stopped)) {
                    if (choice.key === 'scene') scene = pick[0];
                    else settings.set(choice.key, pick[0]);
                }
            }
            index = choice.parent; choice = null;
            generation++; sync(false); refresh(); return;
        }
        if (axis && key === 'back') { axis = ''; generation++; refresh(); return; }
        if (key !== 'xAxis' && key !== 'yAxis') axis = '';
        const selected = keys().indexOf(key);
        if (selected >= 0) index = selected;
        if (key === 'back' && page === 'home') return ui.close('STUDIO');
        if (key === 'back') {
            if (page === 'hudCalib') {
                page = 'hud';
                const hi = keys().indexOf('hudCalib');
                index = hi >= 0 ? hi : 0;
            } else if (page === 'sensors') {
                page = 'diagnostics';
                const di = keys().indexOf('details');
                index = di >= 0 ? di : 0;
            } else if (page === 'about') {
                page = 'system';
                const ai = keys().indexOf('about');
                index = ai >= 0 ? ai : 0;
            } else {
                const prevPage = page;
                page = 'home';
                index = Math.max(0, pages.home.split(' ').indexOf(prevPage));
            }
        } else if (pages[key]) {
            page = key;
            // Land directly on the 1st actionable item (no redundant Back row)
            index = 0;
        } else if (key === 'classicMenu') {
            if (actions.classicMenu) actions.classicMenu();
        } else if (page === 'hudCalib') {
            if (key === 'calibBox' && actions.calibBox) actions.calibBox();
            else if (key === 'calibDemo' && actions.calibDemo) {
                const hc = typeof actions.hudCalib === 'function' ? (actions.hudCalib() || {}) : {};
                if (stopped || (hc.demoSec || 0) > 0) actions.calibDemo();
            }
            else if (key === 'calibPhoneQr' && actions.calibPhoneQr) actions.calibPhoneQr();
        } else if (page === 'diagnostics' || page === 'sensors') {
            if (key === 'read') {
                if (reading) return;
                reading = true;
                const done = () => { reading = false; refresh(); };
                Promise.resolve(actions.read()).then(done, done);
            } else if (key === 'details') {
                page = 'sensors';
                index = 0;
            } else if (page === 'sensors') {
                // Selecting a sensor group refreshes the right pane immediately
            } else if (actions[key]) actions[key]();
        } else if (page === 'layout' && !stopped) return;
        else if (key === 'reset') actions.reset();
        else if (key === 'xAxis' || key === 'yAxis') axis = axis === key ? '' : key;
        else if (key === 'left' || key === 'right') actions.nudge(key === 'left' ? -1 : 1, 0);
        else if (key === 'up' || key === 'down') actions.nudge(0, key === 'up' ? -1 : 1);
        else {
            const it = settings.item(key);
            const options = key === 'scene' ? scenes.map((v, i) => [i, word(v)]) :
                it && (it.options || (it.steps && it.steps.map(v => [v, (it.labels && it.labels[v]) || String(v) + (it.unit ? ' ' + it.unit : '')])));
            if (options && options.length) {
                const value = key === 'scene' ? scene : settings.get(key);
                choice = { key, parent: index, options, value };
                const curIdx = options.findIndex(v => v[0] === value);
                index = curIdx >= 0 ? curIdx : 0;
            } else if (it) settings.cycle(key);
        }
        generation++; sync(false); refresh();
    }

    function move(delta) {
        if (!active()) return;
        if (axis && stopped) {
            actions.nudge(axis === 'xAxis' ? delta : 0, axis === 'yAxis' ? delta : 0);
            generation++; refresh(); return;
        }
        const n = keys().length;
        index = (index + delta % n + n) % n; generation++; refresh();
    }

    function jumpPage(nextIndex) {
        if (!active()) return;
        axis = '';
        const n = keys().length;
        if (!n) return;
        index = Math.max(0, Math.min(n - 1, nextIndex));
        generation++; refresh();
    }

    function paint() {
        syncController(false);
        lastNeedsBack = needsBackRow();
        const list = keys();
        if (index >= list.length) index = Math.max(0, list.length - 1);
        index = Math.min(index, list.length - 1);
        const size = (page === 'home' || (page === 'layout' && !choice) || page === 'sensors') ? 6 : COUNT;
        const start = Math.floor(index / size) * size;
        const view = page === 'home' ? list[index] : page;
        const data = snapshot(view);
        if (choice) data.title = choice.key === 'scene' ? word('scene') : t(settings.item(choice.key).label);
        if (page === 'diagnostics' || page === 'hudCalib' || page === 'sensors') {
            const key = JSON.stringify([generation, index, language, data]);
            if (key === lastSnapshot) return;
            lastSnapshot = key;
        }
        const frame = ctx.display && ctx.display.active('STUDIO') ? ctx.canvas(1600, 520) : null;
        if (frame) surface = null;
        const output = frame || surface || (surface = new Canvas(1600, 520));
        const cv = fitPage(output);
        const gpuInfo = ctx.display && ctx.display.gpu && ctx.display.gpu.info;
        const pixmapSide = !frame ? Infinity : (gpuInfo && gpuInfo.pixmap ? (Number(gpuInfo.pixmapSide) || Infinity) : 0);
        function getPixmapAsset(name) {
            if (!pixmapSide) return null;
            const asset = studioAssets.getAsset(name);
            if (!asset) return null;
            if (asset.w > pixmapSide || asset.h > pixmapSide) return null;
            return asset;
        }
        const token = generation;
        function hit(key, x, y, w, h, fn) {
            if (frame && frame.own) cv.target(x, y, w, h, () => {
                if (token === generation && active()) fn();
            }, page + '-' + key);
        }
        const focusedKey = choice ? choice.key : list[index];
        const rows = list.slice(start, start + size).map((key, i) => {
            const sel = index === i + start;
            if (choice) {
                const opt = choice.options[i + start];
                return { key, label: t(opt[1]), checked: opt[0] === choice.value, selected: sel };
            }
            if (key === 'xAxis' || key === 'yAxis') {
                const n = settings.get(key === 'xAxis' ? target().xKey : target().yKey);
                return { key, label: word(key), value: axis === key ? word('adjust') : n + ' px', selected: sel };
            }
            if (key === 'exportLogs') {
                const lblKey = data.busy ? 'packing'
                    : (data.active ? 'finish'
                        : (data.url ? 'refreshLogs' : (data.hasTrace ? 'exportFull' : 'exportBasic')));
                return { key, label: word(lblKey), selected: sel };
            }
            if (key === 'rowBack') return { key: 'rowBack', label: word('backParent'), selected: sel, isBackRow: true };
            if (key === 'aboutSupport') return { key, label: word('aboutSupport'), value: word('aboutVoluntary'), selected: sel };
            if (key === 'aboutLicense') return { key, label: word('aboutLicense'), value: word('aboutLicSub'), selected: sel };
            if (key === 'hudCalib') return { key, label: word('hudCalib'), selected: sel };
            if (key === 'calibBox') return { key, toggle: true, toggleOn: data.boxSec > 0, label: word('calibBox'), value: data.boxSec > 0 ? (word('on') + ' (' + data.boxSec + word('secUnit') + ')') : word('off'), selected: sel };
            if (key === 'calibDemo') {
                const on = data.demoSec > 0;
                return {
                    key,
                    toggle: true,
                    toggleOn: on,
                    label: word('calibDemo'),
                    value: on ? (word('on') + ' (' + data.demoSec + word('secUnit') + ')') : (stopped ? word('off') : word('parked')),
                    selected: sel,
                };
            }
            if (key === 'calibPhoneQr') return { key, toggle: true, toggleOn: data.phoneActive, label: word('calibPhoneQr'), value: data.phoneActive ? word('calibRunning') : word('off'), selected: sel };
            const item = settings.item(key);
            const value = key === 'scene' ? word(scenes[scene]) : !item ? '' :
                item.type === 'bool' ? word(settings.get(key) ? 'on' : 'off') :
                (key === 'posTarget' && item.options
                    ? t((item.options.find(v => v[0] === targetKey()) || item.options[0])[1])
                    : t(settings.display(key)));
            return {
                key,
                toggle: item && item.type === 'bool',
                toggleOn: item && item.type === 'bool' ? !!settings.get(key) : false,
                label: item ? t(item.label) : word(key === 'record' && data.active ? 'stop' : key),
                value,
                selected: sel,
            };
        });
        const previewValues = (choice && choice.options && choice.options[index])
            ? Object.assign({}, settings.values, { [choice.key]: choice.options[index][0] })
            : settings.values;
        draw(cv, previewValues, data, page, view, rows, index, list.length, scene, stopped, target(), focusedKey, getPixmapAsset, hit, go, move, jumpPage, targetKey());
        if ((page === 'diagnostics' || page === 'hudCalib' || page === 'about') && data.url) {
            if (!qr || qr.url !== data.url) qr = { url: data.url, m: require('./qr_gen').makeMatrix(data.url) };
            if (qr.m) {
                if (page === 'about' && focusedKey === 'aboutLicense') {
                    drawCodeInBox(output, qr.m, cv, 996, 90, 240, 198);
                } else {
                    drawCode(output, qr.m, (output && typeof output.extra === 'number' && output.extra > 0) ? output.extra : 0);
                }
            }
        } else qr = null;
        const isSoftwareFrame = !frame;
        const prevImg = ui && ui._img && ui._img.STUDIO_GFX;
        const prevPush = (prevImg && prevImg.lastPush) || 0;
        const hadLastPx = Boolean(prevImg && prevImg.lastPx);
        Promise.resolve(ui.image('STUDIO_GFX', output)).then(() => {
            if (generation !== token || !shown) return;
            const imgState = ui && ui._img && ui._img.STUDIO_GFX;
            if (isSoftwareFrame && imgState) {
                const pushedOk = Boolean(imgState.shown && imgState.lastPx !== null && (hadLastPx || imgState.lastPx || (imgState.lastPush || 0) > prevPush));
                if (pushedOk) fallbackDone = false;
                else if (!fallbackDone) fail('software first frame not shown');
            } else {
                fallbackDone = false;
            }
        }).catch(err => { if (generation === token) fail(err); });
    }

    ui.onClick('BTN_STUDIO', () => ui.close('MAIN'));
    function usingCcu() {
        const d = ctx.display;
        return Boolean((bridge && bridge.sub && bridge.sub.available) ||
            (d && d.own && d.own() && d.gpu && d.gpu.info && d.gpu.info.controller));
    }
    ui.onClick('ST_PREV', () => { if (!usingCcu()) move(-1); });
    ui.onClick('ST_NEXT', () => { if (!usingCcu()) move(1); });
    ui.onClick('ST_OK', () => { if (!usingCcu()) go(keys()[index]); });
    ui.onClick('ST_BACK', () => go('back'));
    if (ctx.onLayout) ctx.onLayout(() => { syncController(false); lastSnapshot = ''; refresh(); });
    if (ui.onVisible) ui.onVisible((name) => {
        if (name === 'STUDIO') return;
        const nextCov = isCovered();
        if (nextCov !== covered) {
            covered = nextCov;
            generation++;
            sync(covered);
            refresh();
        }
    });
    if (ui.onFocus) ui.onFocus((name, on) => {
        if (name === 'STUDIO') { focus = on; generation++; sync(!on); refresh(); }
    });
    settings.onChange(refresh);
    return { visible, update };
}

function drawCode(out, m, extra) {
    const p = Math.floor(276 / (m.size + 8)), w = p * (m.size + 8);
    const x = 1350 - Math.floor(w / 2), y = 264 + Math.round((extra || 0) / 2) - Math.floor(w / 2);
    out.roundRect(x - 10, y - 10, w + 20, w + 20, 12, '#ffffff');
    for (let r = 0; r < m.size; r++) {
        let c = 0;
        while (c < m.size) {
            if (!m.modules[r * m.size + c]) { c++; continue; }
            const a = c++;
            while (c < m.size && m.modules[r * m.size + c]) c++;
            out.fillRect(x + (a + 4) * p, y + (r + 4) * p, (c - a) * p, p, '#000000');
        }
    }
}

function drawCodeInBox(out, m, cv, boxX, boxY, boxW, boxH) {
    const cx = cv.ox + boxX * cv.scale;
    const cy = cv.oy + boxY * cv.scale;
    const cw = boxW * cv.scale;
    const ch = boxH * cv.scale;
    const pl = (out && out.place && out.place.full && out.place.scale > 0) ? out.place : null;
    const ps = pl ? pl.scale : 1;
    const pox = pl ? pl.ox : 0;
    const poy = pl ? pl.oy : 0;
    const sx = cx * ps + pox;
    const sy = cy * ps + poy;
    const sw = cw * ps;
    const sh = ch * ps;
    const totalMod = m.size + 8;
    const dp = Math.max(1, Math.floor(Math.min(sw, sh) / totalMod));
    const dw = dp * totalMod;
    const qx = Math.round(sx + (sw - dw) / 2);
    const qy = Math.round(sy + (sh - dw) / 2);
    const rx = (qx - pox) / ps;
    const ry = (qy - poy) / ps;
    const rw = dw / ps;
    const mp = dp / ps;
    const rad = Math.min(Math.round(10 * cv.scale * ps) / ps, mp * 1.8);
    out.roundRect(rx, ry, rw, rw, rad, '#ffffff');
    for (let r = 0; r < m.size; r++) {
        let c = 0;
        while (c < m.size) {
            if (!m.modules[r * m.size + c]) { c++; continue; }
            const a = c++;
            while (c < m.size && m.modules[r * m.size + c]) c++;
            out.fillRect((qx + (a + 4) * dp - pox) / ps, (qy + (r + 4) * dp - poy) / ps, ((c - a) * dp) / ps, dp / ps, '#000000');
        }
    }
}

const ink = '#f5f9ff', muted = '#9eb5ce', aqua = '#66e5fa', red = '#ff5545', green = '#38d996', amber = '#ffeeb8';

function formatDur(sec) {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    if (!s) return '';
    if (s < 60) return s + ' ' + word('secUnit');
    return Math.ceil(s / 60) + ' ' + word('minUnit');
}

function draw(cv, s, data, page, view, rows, index, count, scene, stopped, cfg, focusedKey, getPixmapAsset, hit, go, move, jumpPage, posTargetKey) {
    cv.clear('#050a12');
    function text(str, x, y, size, color, align, max) {
        const opt = { literal: true, align: align || 'left', font: 'studio' };
        if (max && cv.textWidth(str, size, opt) > max) {
            size = Math.max(17, Math.floor(size * max / cv.textWidth(str, size, opt)));
            if (cv.textWidth(str, size, opt) > max) {
                while (str.length && cv.textWidth(str + '...', size, opt) > max) str = str.slice(0, -1);
                str += '...';
            }
        }
        cv.text(str, x, y, size, color || ink, opt);
    }
    function wrapLines(str, maxW, size) {
        const opt = { literal: true, font: 'studio' };
        const raw = String(str || '');
        if (!raw) return [];
        const chars = Array.from(raw);
        const noLead = '，。、；：！？）》】」』·.,;:!?)';
        const rtrim = s => s.replace(/\s+$/, '');
        const isAsciiWord = ch => /^[A-Za-z0-9_.\/\-\u2013]$/.test(ch);
        const tokens = [];
        for (let i = 0; i < chars.length; ) {
            const ch = chars[i];
            if (/\s/.test(ch)) {
                while (i < chars.length && /\s/.test(chars[i])) i++;
                tokens.push(' ');
            } else if (isAsciiWord(ch)) {
                let w = ch;
                i++;
                while (i < chars.length && isAsciiWord(chars[i])) { w += chars[i]; i++; }
                tokens.push(w);
            } else {
                tokens.push(ch);
                i++;
            }
        }
        const splitOversized = (tok) => {
            const parts = [];
            const cps = Array.from(tok);
            let chunk = '';
            for (let i = 0; i < cps.length; i++) {
                const nc = chunk + cps[i];
                if (chunk && cv.textWidth(nc, size, opt) > maxW) {
                    parts.push(chunk);
                    chunk = cps[i];
                } else {
                    chunk = nc;
                }
            }
            if (chunk) parts.push(chunk);
            return parts;
        };
        const lines = [];
        let curTokens = [];
        const flush = () => {
            const line = rtrim(curTokens.join(''));
            if (line) lines.push(line);
            curTokens = [];
        };
        const hangLimit = Math.min(size * 0.45, 8);
        for (let k = 0; k < tokens.length; k++) {
            const tok = tokens[k];
            if (curTokens.length === 0 && tok === ' ') continue;
            if (curTokens.length === 0) {
                if (cv.textWidth(tok, size, opt) > maxW) {
                    const pieces = splitOversized(tok);
                    for (let p = 0; p < pieces.length - 1; p++) lines.push(pieces[p]);
                    curTokens = [pieces[pieces.length - 1]];
                } else {
                    curTokens.push(tok);
                }
                continue;
            }
            const cur = curTokens.join('');
            const cand = cur + tok;
            if (cv.textWidth(cand, size, opt) <= maxW) {
                curTokens.push(tok);
            } else if (noLead.indexOf(tok) >= 0) {
                // Include any consecutive trailing punctuation (e.g. ")." or "）。") in the hang check
                let runEnd = k + 1;
                let punctRun = tok;
                while (runEnd < tokens.length && noLead.indexOf(tokens[runEnd]) >= 0) {
                    punctRun += tokens[runEnd++];
                }
                if (cv.textWidth(cur + punctRun, size, opt) <= maxW + hangLimit) {
                    curTokens.push(tok);
                } else {
                    while (curTokens.length > 1 && curTokens[curTokens.length - 1] === ' ') curTokens.pop();
                    let pullIdx = curTokens.length - 1;
                    while (pullIdx > 0 && noLead.indexOf(curTokens[pullIdx]) >= 0) pullIdx--;
                    const pulled = curTokens.slice(pullIdx);
                    if (pullIdx > 0 && cv.textWidth(pulled.join('') + punctRun, size, opt) <= maxW) {
                        curTokens = curTokens.slice(0, pullIdx);
                        flush();
                        curTokens = pulled.concat([tok]);
                    } else {
                        flush();
                        curTokens = [tok];
                    }
                }
            } else {
                flush();
                if (tok !== ' ') {
                    if (cv.textWidth(tok, size, opt) > maxW) {
                        const pieces = splitOversized(tok);
                        for (let p = 0; p < pieces.length - 1; p++) lines.push(pieces[p]);
                        curTokens = [pieces[pieces.length - 1]];
                    } else {
                        curTokens = [tok];
                    }
                }
            }
        }
        flush();
        return lines;
    }
    function chevron(x, y, d, color) {
        cv.polyline([[x - 7 * d, y - 9], [x + 3 * d, y], [x - 7 * d, y + 9]], 2.8, color);
    }

    const home = page === 'home', layout = page === 'layout' && !data.title, sensorsView = page === 'sensors';
    const pageSize = (home || layout || sensorsView) ? 6 : COUNT;
    if (!home) { chevron(30, 31, -1, red); hit('back', 0, 0, 348, 60, () => go('back')); }
    text(data.title || (sensorsView ? word('sensorsPage') : word(page)), home ? 22 : 56, 41, 30, ink, 'left', 310);
    if (!home && count > pageSize) {
        text((Math.floor(index / pageSize) + 1) + ' / ' + Math.ceil(count / pageSize), 447, 39, 22, muted, 'center');
        [-1, 1].forEach(d => {
            const x = 447 + d * 64;
            chevron(x, 31, d, ink);
            const pagesCount = Math.ceil(count / pageSize);
            const nextPage = (Math.floor(index / pageSize) + d + pagesCount) % pagesCount;
            hit('page' + d, x - 30, 0, 60, 60, () => jumpPage(nextPage * pageSize));
        });
    }
    cv.fillRect(0, 60, 540, 1, '#26384c');

    rows.forEach((r, i) => {
        const height = (home || layout || sensorsView) ? 56 : 68, y = 63 + i * (height + 2);
        if (r.selected) {
            cv.rampRect(0, y, 540, height, 0, ['#8e211e', '#521619', '#200e14']);
            cv.fillRect(0, y, 5, height, red);
            cv.fillRect(0, y + height - 1, 540, 1, red);
        } else cv.fillRect(16, y + height - 1, 508, 1, '#1c2a3a');

        if (home) {
            const c = r.selected ? ink : aqua;
            const x = 44, m = y + 28;
            if (i === 0) {
                cv.arc(x, m + 4, 15, 18, 260, 460, c);
                cv.line(x, m + 4, x + 10, m - 8, 3, c);
            } else if (i === 1) cv.polyline([[x - 13, m + 13], [x, m - 16], [x + 13, m + 13], [x, m + 5], [x - 13, m + 13]], 3, c);
            else if (i === 2) {
                cv.strokeRoundRect(x - 17, m - 12, 34, 24, 6, 2, c);
                cv.polyline([[x - 7, m + 4], [x, m - 5], [x + 7, m + 4]], 3, c);
            } else if (i === 3) {
                cv.strokeRoundRect(x - 11, m - 11, 22, 22, 4, 2, c);
                cv.line(x - 18, m, x + 18, m, 2, c); cv.line(x, m - 18, x, m + 18, 2, c);
            } else if (i === 5) {
                cv.polyline([[x - 18, m], [x - 8, m], [x - 4, m - 13], [x + 4, m + 13], [x + 8, m], [x + 18, m]], 3, c);
            } else for (let h = -9; h <= 9; h += 9) cv.line(x - 14, m + h, x + 14, m + h, 3, c);
        }
        const compactRow = !home && height <= 56;
        const labelCol = r.isBackRow ? (r.selected ? ink : aqua) : ink;
        text(r.label, home ? 88 : 22, y + (home ? 37 : compactRow ? (r.value ? 24 : 37) : (r.value ? 28 : 43)), home ? 28 : (compactRow ? 22 : 24), labelCol, 'left', home ? 395 : r.toggle ? 418 : 472);
        if (r.value) text(r.value, 22, y + (compactRow ? 47 : 55), compactRow ? 19 : 21, r.selected ? '#ffded2' : aqua, 'left', 430);
        if (r.checked !== undefined) {
            cv.circle(506, y + height / 2, 11, muted);
            cv.circle(506, y + height / 2, 8, r.checked ? aqua : '#101928');
        } else if (r.toggle) {
            const ty = Math.round(y + height / 2 - 14);
            cv.roundRect(456, ty, 58, 28, 14, r.toggleOn ? aqua : '#425366');
            cv.circle(r.toggleOn ? 500 : 470, ty + 14, 10, r.toggleOn ? '#07121d' : ink);
        } else chevron(512, y + height / 2, 1, r.selected ? ink : muted);
        if (!layout || stopped) hit(r.key, 0, y, 540, height, () => go(r.key));
    });
    cv.fillRect(541, 0, 1, H, '#243548');

    // Right pane: Built-in All Sensor Details (live UDS + SOME/IP telemetry)
    if (view === 'sensors') {
        const catMap = { sensorPower: 'power', sensorTemps: 'temps', sensorChassis: 'chassis', sensorAux: 'aux', sensorNav: 'nav' };
        const catKey = catMap[focusedKey] || 'power';
        const catTitleKey = catMap[focusedKey] ? focusedKey : 'sensorPower';
        text(word(catTitleKey), 578, 41, 24, muted);
        if (data.read && data.read !== '--') text(data.read, 1236, 41, 19, aqua, 'right', 260);
        const rowsList = (data.groups && Array.isArray(data.groups[catKey])) ? data.groups[catKey] : [];
        rowsList.slice(0, 6).forEach((pair, i) => {
            const fy = 100 + i * 50;
            text(String(pair[0] || ''), 578, fy, 20, muted, 'left', 260);
            text(String(pair[1] != null ? pair[1] : '--'), 1236, fy, 20, ink, 'right', 390);
            cv.fillRect(578, fy + 13, 658, 1, '#1f3042');
        });
        return;
    }

    // Right pane: HUD Calibration (built-in subpage with QR + concise guidance)
    if (view === 'hudCalib') {
        text(word('scanCalib'), 578, 41, 24, muted);
        if (data.url) {
            text(data.shortUrl, 578, 104, 21, aqua, 'left', 400);
            const cFields = [
                [word('calibBox'), data.boxSec > 0 ? (word('on') + ' (' + data.boxSec + word('secUnit') + ')') : word('off')],
                [word('horzOff'), (s.hudNudgeX || 0) + ' px'],
                [word('vertOff'), (s.hudNudgeY || 0) + ' px'],
            ];
            cFields.forEach((p, i) => {
                const fy = 160 + i * 50;
                text(p[0], 578, fy, 20, muted, 'left', 220);
                text(p[1], 950, fy, 20, ink, 'right', 170);
                cv.fillRect(578, fy + 12, 372, 1, '#1d2e40');
            });
            text(word('calibGuide1'), 578, 344, 18, muted, 'left', 385);
            text(word('calibGuide2'), 578, 372, 18, muted, 'left', 385);
            return;
        }
        const cFields = [
            [word('calibBox'), data.boxSec > 0 ? (word('on') + ' (' + data.boxSec + word('secUnit') + ')') : word('off')],
            [word('calibDemo'), data.demoSec > 0 ? (word('on') + ' (' + data.demoSec + word('secUnit') + ')') : (stopped ? word('off') : word('parked'))],
            [word('horzOff'), (s.hudNudgeX || 0) + ' px'],
            [word('vertOff'), (s.hudNudgeY || 0) + ' px'],
        ];
        cFields.forEach((p, i) => {
            const fy = 104 + i * 52;
            text(p[0], 578, fy, 22, muted, 'left', 300);
            text(p[1], 1236, fy, 22, ink, 'right', 300);
            cv.fillRect(578, fy + 14, 658, 1, '#1f3042');
        });
        cv.roundRect(578, 326, 658, 72, 10, '#0c1828');
        text(word('calibGuide1'), 598, 356, 19, muted, 'left', 620);
        text(word('calibGuide2'), 598, 384, 19, muted, 'left', 620);
        return;
    }

    // Right pane: Support & About (offline Donate QR + GPL-3.0 Sec.5(d) & Sec.7 Appropriate Legal Notice)
    if (view === 'about') {
        const rawOpt = { literal: true, align: 'left', font: 'studio' };
        const rawText = (str, x, y, size, color, opt) => cv.text(str, x, y, size, color, opt || rawOpt);
        const fitFontText = (str, x, y, maxSz, minSz, maxW, color, align) => {
            const opt = { literal: true, align: align || 'left', font: 'studio' };
            let sz = maxSz;
            while (sz > minSz && cv.textWidth(str, sz, opt) > maxW) sz--;
            cv.text(str, x, y, sz, color, opt);
            return sz;
        };
        if (focusedKey === 'aboutLicense') {
            rawText(word('aboutLicense'), 570, 36, 22, ink);
            cv.roundRect(846, 14, 122, 26, 13, '#0d2236');
            cv.strokeRoundRect(846, 14, 122, 26, 13, 1.2, '#2b6b8f');
            rawText('GPL-3.0-only', 907, 32, 14, aqua, { literal: true, align: 'center', font: 'studio' });

            // Left Full-Height Legal Card (x=570, y=52, w=398, h=348 -> bottom 400)
            cv.roundRect(570, 52, 398, 348, 10, '#0c1828');
            cv.strokeRoundRect(570, 52, 398, 348, 10, 1.5, '#2b6b8f');
            fitFontText(word('aboutAuthor'), 586, 75, 15, 13, 366, aqua, 'left');

            let introSz = 14;
            let introLines = wrapLines(word('aboutLicIntro'), 366, introSz);
            if (introLines.length > 2) {
                introSz = 13;
                introLines = wrapLines(word('aboutLicIntro'), 366, introSz);
            }
            const introLH = introSz + 4;
            for (let i = 0; i < introLines.length; i++) {
                rawText(introLines[i], 586, 97 + i * introLH, introSz, '#dce8f5');
            }
            const div1Y = 97 + introLines.length * introLH - 4;
            cv.fillRect(586, div1Y, 366, 1, '#1e3650');

            // 3 structured GPL-3.0 attribution & source bullets (zero line dropping)
            const footerDivY = 338;
            const availH = footerDivY - (div1Y + 14);
            let bSz = 14;
            let bullets = [
                wrapLines(word('aboutLicB1'), 352, bSz),
                wrapLines(word('aboutLicB2'), 352, bSz),
                wrapLines(word('aboutLicB3'), 352, bSz),
            ];
            let totalLines = bullets[0].length + bullets[1].length + bullets[2].length;
            while (bSz > 11 && totalLines * (bSz + 4) + 12 > availH) {
                bSz--;
                bullets = [
                    wrapLines(word('aboutLicB1'), 352, bSz),
                    wrapLines(word('aboutLicB2'), 352, bSz),
                    wrapLines(word('aboutLicB3'), 352, bSz),
                ];
                totalLines = bullets[0].length + bullets[1].length + bullets[2].length;
            }
            const lineH = Math.min(bSz + 6, Math.floor((availH - 10) / Math.max(1, totalLines)));
            const gap = Math.max(4, Math.min(10, Math.floor((availH - totalLines * lineH) / 3)));
            let yCur = div1Y + 20;
            for (let bi = 0; bi < bullets.length; bi++) {
                const bl = bullets[bi];
                cv.circle(591, yCur - 5, 3, aqua);
                for (let j = 0; j < bl.length; j++) {
                    rawText(bl[j], 602, yCur + j * lineH, bSz, ink);
                }
                yCur += bl.length * lineH + gap;
            }

            cv.fillRect(586, footerDivY, 366, 1, '#1e3650');
            fitFontText(word('aboutLicRepo'), 586, 361, 14, 12, 366, aqua, 'left');
            fitFontText(word('aboutLicRepoSub'), 586, 383, 13, 11, 366, muted, 'left');

            // Right Twin QR Support Card (x=986, y=52, w=260, h=348 -> exact same y=52..400)
            cv.roundRect(986, 52, 260, 348, 10, '#0b1624');
            cv.strokeRoundRect(986, 52, 260, 348, 10, 1.2, '#20425c');
            fitFontText(word('aboutQrTitle'), 1116, 78, 16, 13, 240, ink, 'center');
            fitFontText(word('aboutQrNoRestrict'), 1116, 308, 14, 12, 240, green, 'center');
            fitFontText(word('aboutQrScan'), 1116, 331, 14, 12, 240, amber, 'center');
            fitFontText('WeChat Pay · Alipay · PayPal', 1116, 354, 13, 11, 240, muted, 'center');
            fitFontText('hyperionism.github.io/cockpit-plus-donate', 1116, 378, 12, 10, 244, aqua, 'center');
            return;
        }
        rawText('ID7 Cockpit+ ' + (data.version || ''), 570, 30, 22, ink);
        fitFontText(word('aboutAuthor'), 570, 56, 16, 14, 392, aqua, 'left');
        const sumText = word('aboutGpl1') + ' · ' + word('aboutGpl2');
        let sumSz = 15;
        let sumLines = wrapLines(sumText, 392, sumSz);
        if (sumLines.length > 3) {
            sumSz = 14;
            sumLines = wrapLines(sumText, 392, sumSz);
        }
        const sumLH = sumSz + 4;
        for (let si = 0; si < sumLines.length; si++) {
            rawText(sumLines[si], 570, 78 + si * sumLH, sumSz, muted);
        }
        const repoY = 78 + sumLines.length * sumLH + 3;
        fitFontText('Hyperionism/idrive7-cockpit-plus', 570, repoY, 15, 13, 392, aqua, 'left');

        const cardY = Math.max(152, repoY + 11);
        const cardH = Math.max(210, 404 - cardY);
        cv.roundRect(570, cardY, 392, cardH, 10, '#0d1e2d');
        cv.strokeRoundRect(570, cardY, 392, cardH, 10, 1.5, '#2b6b8f');
        fitFontText(word('aboutSupport') + ' · ' + word('aboutVoluntary'), 584, cardY + 26, 17, 15, 364, ink, 'left');

        let noteSz = 14;
        let freeLines = wrapLines(word('aboutFreeNote'), 364, noteSz);
        let warnLines = wrapLines(word('aboutAfterSales'), 364, noteSz);
        if (freeLines.length + warnLines.length > 3) {
            noteSz = 13;
            freeLines = wrapLines(word('aboutFreeNote'), 364, noteSz);
            warnLines = wrapLines(word('aboutAfterSales'), 364, noteSz);
        }
        const noteLH = noteSz + 4;
        let yNote = cardY + 49;
        for (let fi = 0; fi < freeLines.length; fi++) {
            rawText(freeLines[fi], 584, yNote, noteSz, green);
            yNote += noteLH;
        }
        for (let wi = 0; wi < warnLines.length; wi++) {
            rawText(warnLines[wi], 584, yNote, noteSz, amber);
            yNote += noteLH;
        }
        const divY = Math.min(cardY + cardH - 102, yNote - 4);
        cv.fillRect(584, divY, 364, 1, '#1e3650');
        const footGap = Math.max(19, Math.min(23, Math.floor((cardY + cardH - 12 - (divY + 20)) / 3)));
        const yUrl = divY + 21;
        fitFontText('hyperionism.github.io/cockpit-plus-donate', 584, yUrl, 15, 12, 364, aqua, 'left');
        fitFontText(word('aboutScanHint'), 584, yUrl + footGap, 14, 12, 364, ink, 'left');
        fitFontText('WeChat Pay · Alipay · PayPal', 584, yUrl + footGap * 2, 13, 12, 364, muted, 'left');
        fitFontText(word('aboutLicHint'), 584, Math.min(cardY + cardH - 10, yUrl + footGap * 3), 13, 11, 364, muted, 'left');
        return;
    }

    // Right pane: System or Diagnostics & Logs
    if (view === 'system' || view === 'diagnostics') {
        const diag = view === 'diagnostics';
        text(word(view), 578, 41, 24, muted);
        if (diag && data.version) text(data.version, 1236, 41, 21, aqua, 'right');
        if (!home && diag && data.url) {
            text(word('scan'), 578, 92, 24, aqua, 'left', 360);
            cv.roundRect(578, 108, 380, 74, 10, '#0d1c2e');
            cv.strokeRoundRect(578, 108, 380, 74, 10, 1.2, '#24466b');
            text(data.localTime || data.archive, 596, 142, 23, ink, 'left', 346);
            const subParts = [];
            const durS = formatDur(data.durationSec);
            if (durS) subParts.push(word('recPrefix') + ' ' + durS);
            subParts.push(data.kb >= 1024 ? ((data.kb / 1024).toFixed(1) + ' MB') : (data.kb + ' KB'));
            text(subParts.join('  ·  '), 596, 171, 18, green, 'left', 346);
            const exRows = [];
            if (data.version) exRows.push([word('version'), data.version]);
            if (data.remainMin) exRows.push([word('valid'), data.remainMin + ' ' + word('minUnit')]);
            exRows.forEach((p, i) => {
                const fy = 224 + i * 44;
                text(p[0], 578, fy, 19, muted, 'left', 160);
                text(p[1], 958, fy, 19, ink, 'right', 200);
                cv.fillRect(578, fy + 11, 380, 1, '#1d2e40');
            });
            text(word('diagGuide3'), 578, 366, 18, muted, 'left', 385);
            return;
        }
        if (diag && data.failed && !data.busy) text(word('failed'), 578, 396, 21, red);
        const fields = diag ? [
            [word('temps'), data.temps], [word('record'), data.log], [word('sensors'), data.read],
        ] : ['enabled', 'displayTarget', 'vehicle', 'uiLanguage', 'unitSystem'].map(k => [data[k][0], data[k][1]]);
        fields.forEach((pair, i) => {
            const fy = 104 + i * 52;
            text(pair[0], 578, fy, 22, muted, 'left', 290);
            text(pair[1], 1236, fy, 22, ink, 'right', 340);
            cv.fillRect(578, fy + 14, 658, 1, '#1f3042');
        });
        if (diag) {
            const badgeText = data.active
                ? (data.recovered ? word('diagModeRecCrash') : word('diagModeRec'))
                : (data.hasTrace ? word('diagModeFull') : word('diagModeBasic'));
            const badgeCol = data.active ? green : (data.hasTrace ? aqua : amber);
            const badgeBg = data.active ? '#0d261e' : (data.hasTrace ? '#0d2030' : '#261e0d');
            cv.roundRect(578, 258, 658, 34, 8, badgeBg);
            text(badgeText, 596, 282, 18, badgeCol, 'left', 624);
            cv.roundRect(578, 300, 658, 96, 10, '#0c1828');
            text(word('diagDiff1'), 598, 326, 18, muted, 'left', 620);
            text(word('diagDiff2'), 598, 354, 18, ink, 'left', 620);
            text(word('diagGuide3'), 598, 382, 18, muted, 'left', 620);
        }
        return;
    }

    // Right pane: Live Cluster / HUD Preview
    const resolvedPosTarget = posTargetKey || s.posTarget || 'turn_card';
    const hud = view === 'hud' || (view === 'layout' && resolvedPosTarget === 'hud_all');
    const selected = layout ? resolvedPosTarget : '';
    text(hud ? word('hudPreview') : word('clusterPreview'), 578, 41, 24, muted);
    if (hud) {
        const scLabel = word(scenes[scene]);
        const pw = Math.max(92, Math.round(cv.textWidth(scLabel, 19, { literal: true, font: 'studio' }) + 28));
        cv.roundRect(1240 - pw, 17, pw, 30, 15, '#0d1c2e');
        cv.strokeRoundRect(1240 - pw, 17, pw, 30, 15, 1.2, '#2d4b69');
        text(scLabel, 1240 - pw / 2, 38, 19, aqua, 'center');
        if (page === 'hud' && !data.title && s.hudNavMode !== 'yield_route') hit('scene-switch', 1040, 0, 230, 60, () => go('scene'));
    }

    // Non-interfering crisp vector lane row (separated straight stem & angled turn branch)
    function lanes(x, y, n, sc) {
        const k = sc || 1;
        const step = 30 * k;
        for (let i = 0; i < n; i++) {
            const u = x + (i - (n - 1) / 2) * step;
            const hi = i >= n - 2;
            const c = hi ? ink : '#6b829c';
            if (i < n - 1) {
                const dx = u + step / 2;
                cv.line(dx, y - 10 * k, dx, y - 4 * k, 1.5, '#465d75');
                cv.line(dx, y + 1 * k, dx, y + 7 * k, 1.5, '#465d75');
            }
            if (i === n - 1) {
                // Combined straight + right turn: offset straight stem left, branch departs cleanly from lower stem
                const sx = u - 3 * k;
                cv.line(sx, y + 10 * k, sx, y - 9 * k, 2.8 * k, c);
                cv.polyline([[sx - 4.5 * k, y - 4 * k], [sx, y - 10 * k], [sx + 4.5 * k, y - 4 * k]], 2.5 * k, c);
                cv.polyline([[sx, y + 4 * k], [sx + 6 * k, y - 1 * k], [sx + 10 * k, y - 1 * k]], 2.4 * k, c);
                cv.polyline([[sx + 7 * k, y - 4.5 * k], [sx + 11 * k, y - 1 * k], [sx + 7 * k, y + 2.5 * k]], 2.1 * k, c);
            } else {
                cv.line(u, y + 10 * k, u, y - 9 * k, 2.8 * k, c);
                cv.polyline([[u - 5 * k, y - 3.5 * k], [u, y - 10 * k], [u + 5 * k, y - 3.5 * k]], 2.5 * k, c);
            }
            if (hi) cv.fillRect(u - 9 * k, y + 13 * k, 18 * k, 2.8 * k, aqua);
        }
    }

    function turn(x, y, sc, c) {
        const k = sc || 1;
        cv.polyline([[x, y + 12 * k], [x, y - 4 * k], [x + 18 * k, y - 4 * k]], 4.2 * k, c);
        cv.polyline([[x + 11 * k, y - 11 * k], [x + 19 * k, y - 4 * k], [x + 11 * k, y + 3 * k]], 4.2 * k, c);
    }

    if (hud) {
        const vx = 574, vy = 66, vw = 674, vh = layout ? 286 : 278;
        const hudBg = getPixmapAsset('hud');
        if (hudBg) {
            cv.image(hudBg, vx, vy, vw, vh);
            cv.strokeRoundRect(vx, vy, vw, vh, 12, 1.2, '#22364c');
        } else {
            cv.roundRect(vx, vy, vw, vh, 12, '#07111e');
            cv.strokeRoundRect(vx, vy, vw, vh, 12, 1.2, '#283d54');
        }
        const ox = vx + 454 + (s.hudNudgeX || 0) * 0.6;
        const oy = vy + 18 + (s.hudNudgeY || 0) * 0.5;
        const compact = s.hudLayoutProfile !== 'standard';
        const junction = view === 'hud' && scene === 1 && s.hudJunctionMode !== 'off';
        const laneY = vy + (layout ? 244 : 238);
        const hMode = s.hudNavMode || 'own_nav_minimap';
        const hudMapOn = hMode === 'map_projection';

        if (s.hudShowVitals || layout) {
            text('92° / 90°', vx + 178, vy + 110, 17, '#7ee0ff', 'center');
        }
        if (s.hudShowVitals || hudMapOn || layout) {
            cv.circle(vx + 96, vy + 204, 17, '#ffffff');
            cv.arc(vx + 96, vy + 204, 12, 17, 0, 360, '#e32727');
            text('40', vx + 96, vy + 210, 15, '#111111', 'center');
            cv.fillRect(vx + 126, vy + 180, 82, 2, '#dde8f5');
            text(scene === 2 ? '110' : '68', vx + 168, vy + 218, 42, ink, 'center');
            text('km/h', vx + 208, vy + 206, 15, muted, 'left');
            if (hudMapOn) {
                cv.roundRect(vx + 136, vy + 132, 64, 30, 6, '#103220d0');
                cv.strokeRoundRect(vx + 136, vy + 132, 64, 30, 6, 1.4, '#4ce08a');
                text('ACC 68', vx + 168, vy + 153, 13, '#72f5a8', 'center');
            }
        }
        if (hudMapOn && !layout) {
            // Schematic preview of HUD v2 1:1 cropped 3D map projection (288x288 standard / 240x240 compact; compat with left vitals)
            const szKey = s.hudMapSize === 'compact' ? 'compact' : 'standard';
            const vitalsOn = Boolean(
                (s.hudShowVitals !== false && (
                    (s.hudLine1 !== undefined ? s.hudLine1 !== 'off' : true) ||
                    (s.hudLine2 && s.hudLine2 !== 'off') ||
                    (s.hudLine3 && s.hudLine3 !== 'off')
                )) ||
                (s.hudHeadway !== undefined ? s.hudHeadway !== 'off' : true)
            );
            const mapW = szKey === 'compact' ? 168 : 204;
            const mapH = vitalsOn ? Math.round(mapW * 0.83) : mapW;
            const mapX = vx + vw - 20 - mapW;
            const mapY = Math.max(vy + (vitalsOn ? 74 : 28), vy + vh - 16 - mapH);
            const filterMode = (s.hudMapPureFilter === 'off' || s.hudMapPureFilter === false)
                ? 'off'
                : (s.hudMapPureFilter === 'pure' ? 'pure' : 'auto');
            if (filterMode === 'off') {
                cv.roundRect(mapX, mapY, mapW, mapH, 8, '#0c1b2de0');
                cv.strokeRoundRect(mapX, mapY, mapW, mapH, 8, 1.2, '#2d4b69');
            } else if (filterMode === 'auto') {
                cv.roundRect(mapX, mapY, mapW, mapH, 8, '#081320b0');
                cv.strokeRoundRect(mapX, mapY, mapW, mapH, 8, 1, '#26445f');
            } else {
                cv.strokeRoundRect(mapX, mapY, mapW, mapH, 8, 1, '#1f3a52');
            }
            const mx = mapX + Math.round(mapW * 0.5);
            const myBot = mapY + mapH - 6;
            const myTop = mapY + 14;
            const spread = Math.round(mapW * 0.30);
            cv.polyline([[mx - spread, myBot], [mx - Math.round(spread * 0.24), myTop]], 2, '#d8e4f0');
            cv.polyline([[mx + spread, myBot], [mx + Math.round(spread * 0.24), myTop]], 2, '#d8e4f0');
            cv.polyline([[mx - Math.round(spread * 0.34), myBot], [mx - 3, myTop + 4]], 2, '#f2c94c');
            cv.polyline([[mx + Math.round(spread * 0.34), myBot], [mx + 3, myTop + 4]], 5, '#38e6a2');
            if (s.hudMapNavOverlay !== false) {
                if (!vitalsOn) {
                    const cardX = mapX - 206;
                    const cardY = vy + 30;
                    if (s.hudShowTurn !== false) {
                        turn(cardX + 18, cardY + 24, 0.68, ink);
                        text(scene === 2 ? '1.2 km' : '350 m', cardX + 44, cardY + 26, 20, ink, 'left');
                    }
                    if (s.hudShowRoad !== false) {
                        text(word('road'), cardX + 44, cardY + 48, 15, '#d8e4f0', 'left', 148);
                    }
                    if (s.hudShowLanes !== false) {
                        lanes(cardX + 98, cardY + 78, scene === 3 ? 5 : 3, 0.72);
                    } else {
                        text('18:38 · 6m · 3.2km', cardX + 12, cardY + 80, 14, aqua, 'left', 184);
                    }
                } else {
                    const barX = mapX;
                    const barY = Math.max(vy + 26, mapY - 38);
                    if (s.hudShowTurn !== false) {
                        turn(barX + 14, barY + 18, 0.56, ink);
                        text(scene === 2 ? '1.2 km' : '350 m', barX + 34, barY + 22, 16, ink, 'left');
                    }
                    if (s.hudShowLanes !== false) {
                        lanes(barX + mapW - 56, barY + 18, 3, 0.58);
                    } else if (s.hudShowRoad !== false) {
                        text(word('road'), barX + 94, barY + 22, 14, '#d8e4f0', 'left', Math.max(60, mapW - 98));
                    }
                }
            }
        } else if (hMode === 'yield_route' && !layout) {
            cv.roundRect(vx + 340, vy + 94, 286, 86, 10, '#0a1624b0');
            cv.strokeRoundRect(vx + 340, vy + 94, 286, 86, 10, 1.2, '#274059');
            text(word('hudOemTag'), vx + 483, vy + 145, 22, muted, 'center');
        } else if (hMode !== 'yield_route' || layout) {
            if (junction) {
                if (s.hudShowTurn !== false || layout) {
                    turn(ox - 84, oy + 32, 0.85, amber);
                    text('350 m', ox - 56, oy + 36, 26, amber, 'left');
                    cv.roundRect(ox + 28, oy + 14, 42, 22, 5, '#12734b');
                    text(word('exit'), ox + 49, oy + 31, 15, ink, 'center');
                }
                if (s.hudShowRoad !== false || layout) {
                    text(word('road'), ox - 56, oy + 62, 20, ink, 'left');
                }
                const jImg = getPixmapAsset('junc');
                if (jImg) cv.image(jImg, ox - 84, oy + 76, 198, 99);
                else {
                    cv.roundRect(ox - 84, oy + 76, 198, 99, 8, '#142a42');
                    cv.polyline([[ox - 12, oy + 168], [ox - 4, oy + 126], [ox + 64, oy + 104]], 8, '#38e6a2');
                }
            } else {
                if (s.hudShowRoad || layout) {
                    text(word('road'), ox + 6, oy + (compact ? 94 : 66), compact ? 22 : 24, ink, 'center');
                }
                if (s.hudShowTurn || layout) {
                    const ty = oy + (compact ? 148 : 122);
                    turn(ox - 54, ty, compact ? 0.92 : 1.08, amber);
                    text(scene === 2 ? '1.2 km' : '350 m', ox - 20, ty + 11, compact ? 30 : 34, amber, 'left');
                }
            }
            if (s.hudShowLanes !== false || layout) {
                lanes(ox + 8, laneY, scene === 3 ? 5 : 2, 0.96);
            }
        }

        // Contextual 1-2 line description card below HUD preview (non-layout view)
        if (!layout) {
            const szHintMap = {
                standard: 'hudHintSzStd',
                compact: 'hudHintSzCompact',
            };
            const modeHintMap = {
                own_nav_minimap: 'hudHintOwn',
                map_projection: 'hudHintMap',
                yield_route: 'hudHintYield',
            };
            let hintKey = modeHintMap[hMode] || 'hudHintOwn';
            if (focusedKey === 'hudMapMode') hintKey = 'hudHintTiming';
            else if (focusedKey === 'hudMapSize') hintKey = szHintMap[s.hudMapSize || 'standard'] || 'hudHintSzStd';
            else if (focusedKey === 'hudMapZoom') hintKey = 'hudHintZoom';
            else if (focusedKey === 'hudMapPureFilter') hintKey = 'hudHintPure';
            else if (focusedKey === 'hudMapNavOverlay') hintKey = 'hudHintBar';
            const hintText = word(hintKey);
            const cardY = 352, cardH = 58;
            cv.roundRect(vx, cardY, vw, cardH, 10, '#0c1828');
            cv.strokeRoundRect(vx, cardY, vw, cardH, 10, 1.1, '#223a54');
            const hLines = wrapLines(hintText, 16, vw - 28).slice(0, 2);
            const hBase = hLines.length > 1 ? (cardY + 24) : (cardY + 35);
            hLines.forEach((ln, i) => text(ln, vx + 14, hBase + i * 22, 16, '#d6e3f2', 'left', vw - 28));
        }
    } else {
        // KOMBI4 cluster preview (8:3 aspect ratio: 676 x 254 at x=572, y=76)
        const bx = 572, by = 76, bw = 676, bh = 254;
        const cx = bx + bw / 2 + (s.clusterNudgeX || 0) * 0.25;
        const cy = by + bh / 2 + (s.clusterNudgeY || 0) * 0.25;
        const kombiBg = getPixmapAsset('kombi');
        if (kombiBg && s.mapHostMode !== 'native') {
            cv.image(kombiBg, bx, by, bw, bh);
            cv.strokeRoundRect(bx, by, bw, bh, 12, 1.2, '#1f3348');
        } else {
            cv.roundRect(bx, by, bw, bh, 12, '#060c15');
            cv.strokeRoundRect(bx, by, bw, bh, 12, 1.2, '#22364c');
            if (s.mapHostMode !== 'native') {
                const mw = s.mapHostMode === 'center_panel' ? 110 : 150;
                cv.rampRect(cx - mw, by + 16, mw * 2, bh - 44, 14, ['#07101d', '#142c44', '#07101d']);
                cv.polyline([[cx - 18, by + bh - 36], [cx + 4, cy + 8], [cx + 68, cy - 32]], 6, '#1a94ff');
            }
            for (const d of [-1, 1]) {
                const p = [[116, -98], [218, -94], [286, -48], [308, 6], [272, 78], [182, 98]].map(q => [cx + q[0] * d, cy + q[1]]);
                cv.polyline(p, 8, '#16304c');
                cv.polyline(p, 2.5, d < 0 ? aqua : '#ff6448');
            }
        }

        // Feather transition highlight when focused on mapBezelFeather
        if (focusedKey === 'mapBezelFeather' || focusedKey === 'mapBezelFeatherCustomPx' || focusedKey === 'mapBezelFeatherAlpha') {
            const fw = s.mapBezelFeather === 'custom' ? (s.mapBezelFeatherCustomPx || 60) : 60;
            cv.roundRect(bx + 94, by + 102, 54, 24, 10, '#0a1f36e0');
            text(fw + ' px', bx + 121, by + 120, 15, aqua, 'center');
        }

        const scale = k => ({ compact: 0.85, large: 1.12, xlarge: 1.22 }[s[k]] || 1);
        function badge(key, x, y, w, h, content, plain) {
            const lit = selected === key;
            x = Math.max(bx + w / 2 + 4, Math.min(bx + bw - w / 2 - 4, x));
            y = Math.max(by + h / 2 + 4, Math.min(by + bh - h / 2 - 14, y));
            if (lit || !plain) cv.roundRect(x - w / 2, y - h / 2, w, h, 8, lit ? '#4a2130e8' : '#07111fd4');
            if (lit) cv.strokeRoundRect(x - w / 2, y - h / 2, w, h, 8, 2, red);
            content(x, y);
        }

        // Left-wing Speed (clean, no wireframe box)
        if (s.clusterSpeedOverlay !== 'off' || selected === 'speed_overlay') {
            badge('speed_overlay', cx - 186 + (s.speedOverlayNudgeX || 0) * 0.25, cy - 8 + (s.speedOverlayNudgeY || 0) * 0.28, 104, 72, (x, y) => {
                text(String(s.speedDisplayOffset === 'oem' ? 71 : 68 + Number(s.speedDisplayOffset || 0)), x, y + 10, 44 * scale('speedScale'), ink, 'center');
                text('km/h', x, y + 30, 16, muted, 'center');
            }, true);
        }

        // Right-wing Focus-Driven BC Preview (Trip Boomerang / TPMS / 3D Junction / Media)
        const rightMode =
            (focusedKey === 'widgetTrip' || focusedKey === 'tripArcTheme') ? 'trip' :
            (focusedKey === 'widgetTpms') ? 'tpms' :
            (focusedKey === 'cidJunctionCluster') ? 'junction' :
            (focusedKey === 'widgetMedia' || focusedKey === 'mediaBackdrop' || focusedKey === 'mediaShowAlbum') ? 'media' :
            (s.widgetTrip ? 'trip' : (s.widgetMedia ? 'media' : ''));
        const rx = cx + 182, ry = cy - 6;
        if (rightMode === 'trip') {
            const themeCols = {
                orange: '#ff7a14', blue: '#2db8ff', red: '#ff3838', gray: '#c8d4e0', auto: '#ff7a14',
            };
            const bc = themeCols[s.tripArcTheme] || '#ff7a14';
            cv.polyline([[rx + 28, ry - 44], [rx + 50, ry - 6], [rx + 36, ry + 42]], 10, '#1a2a3c');
            cv.polyline([[rx + 39, ry - 24], [rx + 50, ry - 6], [rx + 42, ry + 24]], 10, bc);
            cv.polyline([[rx + 42, ry + 24], [rx + 36, ry + 42]], 10, '#1d9cff');
            text('7.2', rx + 18, ry + 4, 30, ink, 'right');
            text('L/100', rx + 18, ry + 24, 15, muted, 'right');
        } else if (rightMode === 'tpms') {
            cv.roundRect(rx - 14, ry - 38, 28, 68, 10, '#182b40');
            cv.strokeRoundRect(rx - 14, ry - 38, 28, 68, 10, 1.5, '#6893b8');
            text('2.4', rx - 24, ry - 18, 16, green, 'right');
            text('2.4', rx + 24, ry - 18, 16, green, 'left');
            text('2.6', rx - 24, ry + 24, 16, green, 'right');
            text('2.6', rx + 24, ry + 24, 16, green, 'left');
        } else if (rightMode === 'junction') {
            const jImg = getPixmapAsset('junc');
            if (jImg) cv.image(jImg, rx - 58, ry - 36, 118, 59);
            else {
                cv.roundRect(rx - 58, ry - 36, 118, 59, 6, '#142a42');
                cv.polyline([[rx - 8, ry + 18], [rx - 2, ry - 6], [rx + 36, ry - 18]], 5, green);
            }
        } else if (rightMode === 'media') {
            cv.rampRect(rx - 32, ry - 34, 64, 54, 6, s.mediaBackdrop ? ['#144461', '#5eaad6'] : ['#223042']);
            for (let i = 0; i < 6; i++) {
                const hh = [10, 18, 26, 16, 30, 14][i];
                cv.fillRect(rx - 20 + i * 8, ry - 7 - hh / 2, 4, hh, ink);
            }
            text(s.mediaShowAlbum ? 'ALBUM' : 'MEDIA', rx, ry + 38, 16, muted, 'center');
        }

        // Top-center Turn Card
        if (s.clusterTurnCard || selected.indexOf('turn_card') === 0) {
            badge('turn_card', cx + (s.turnCardNudgeX || 0) * 0.28, by + 32 + (s.turnCardNudgeY || 0) * 0.30, 164 * scale('turnCardScale'), 42, (x, y) => {
                turn(x - 58, y, 0.72, aqua);
                text('350 m', x + 10 + (s.turnCardTextOffsetX || 0) * 0.25, y + 8, 22, ink, 'center');
            }, false);
        }

        // Bottom-center Lane Bar & ETA Pill (accurate low placement right above bottom OEM bar)
        if (s.amapLaneOutput !== 'off' || selected === 'cluster_cid_lane') {
            badge('cluster_cid_lane', cx + (s.clusterCidLaneNudgeX || 0) * 0.28, by + bh - 68 + (s.clusterCidLaneNudgeY || 0) * 0.26, 134 * scale('clusterCidLaneScale'), 34, (x, y) => {
                lanes(x, y - 1, 4, 0.80);
            }, false);
        }
        if (s.clusterEtaPill || selected === 'eta_pill') {
            badge('eta_pill', cx + (s.etaPillNudgeX || 0) * 0.28, by + bh - 34 + (s.etaPillNudgeY || 0) * 0.26, 184 * scale('etaPillScale'), 24, (x, y) => {
                text('22:48  ·  5.9 km', x, y + 7, 16, aqua, 'center');
            }, false);
        }
        if (s.gearDisplay !== 'off' || selected === 'gear_d') {
            badge('gear_d', cx + 178 + (s.gearNudgeX || 0) * 0.25, by + bh - 36 + (s.gearNudgeY || 0) * 0.26, 44, 28, (x, y) => {
                text('D4', x, y + 8, 20, aqua, 'center');
            }, false);
        }
    }

    // Minimal footer ONLY for Position Editor D-pad controls
    if (layout) {
        cv.fillRect(574, 358, 666, 1, '#23364b');
        text(stopped ? 'X  ' + s[cfg.xKey] + (cfg.yKey ? '    Y  ' + s[cfg.yKey] : '') + '    /    ' + s.posStep + ' px' : word('parked'), 574, 396, 20, stopped ? aqua : red, 'left', 300);
        if (stopped) ['left', 'up', 'down', 'right'].forEach((key, i) => {
            if (!cfg.yKey && (i === 1 || i === 2)) return;
            const x = 960 + i * 58;
            cv.roundRect(x, 364, 52, 44, 8, '#1b334a');
            if (i === 0 || i === 3) chevron(x + 26, 386, i === 0 ? -1 : 1, ink);
            else {
                const d = i === 1 ? -1 : 1;
                cv.polyline([[x + 16, 386 - 5 * d], [x + 26, 386 + 5 * d], [x + 36, 386 - 5 * d]], 2.8, ink);
            }
            hit('pad-' + key, x, 362, 52, 48, () => go(key));
        });
    }
}

module.exports = { createMenu, pages };
