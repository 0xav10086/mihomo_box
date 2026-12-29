// ============================================================
// FlowCollect 流量审计集成管理页（工具 → FlowCollect）
// ============================================================
import {
  h, state, DEMO, cmdline, shell, shq, commitConfigEdit, saveConfig, loadConfig,
  badge, note, card, switchCtl, uiToast, confirmSheet, copyText, parseJsonLoose, CONFIG_PATH,
} from './core.js';
import { redactUiLog } from './log-redaction.js';
import { showUpdateAllProviders } from './subscription-actions.js';

let saveGuardBound = false;
let lastInfo = null;

function fmtBytes(b) {
  const n = Number(b) || 0;
  if (n <= 0) return '0 B';
  if (n >= 1048576) return (n / 1048576).toFixed(2) + ' MB';
  if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
  return n + ' B';
}

function fmtMemKib(kib) {
  const n = Number(kib) || 0;
  if (n <= 0) return '—';
  if (n >= 1024) return (n / 1024).toFixed(1) + ' MiB';
  return n + ' KiB';
}

function resolveDashboardUrl(info) {
  const configured = String(info?.dashboard_url || '').trim();
  if (/^https?:\/\//i.test(configured)) return configured;
  const srv = String(info?.remote_server || '').trim();
  if (/0xav10086\.space/i.test(srv)) return 'https://dash.0xav10086.space/';
  return '';
}

function readDraftHeader() {
  const raw = state.cfg && typeof state.cfg['x-flow-collect'] === 'object' && state.cfg['x-flow-collect']
    ? state.cfg['x-flow-collect']
    : null;
  if (!raw) return null;
  return {
    deviceId: String(raw['device-id'] || ''),
    remoteServer: String(raw['remote-server'] || ''),
    remoteToken: String(raw['remote-token'] || ''),
    dnsServers: Array.isArray(raw['dns-servers'])
      ? raw['dns-servers'].map(x => String(x || '').trim()).filter(Boolean).join(', ')
      : String(raw['dns-servers'] || ''),
    insecureSkipVerify: raw['insecure-skip-verify'] === true || raw['insecure-skip-verify'] === 'true',
  };
}

// 保存配置后若启用了 device-id 锁定，静默校对（不打印敏感内容）
export function bindFlowCollectSaveGuard() {
  if (saveGuardBound || DEMO) return;
  saveGuardBound = true;
  window.addEventListener('mihomo-config-saved', () => {
    void (async () => {
      try {
        const r = await cmdline('fc-enforce-lock');
        const out = (r?.stdout || '').trim();
        if (out.includes('已强制恢复') || out.includes('已从备份恢复')) {
          uiToast('FlowCollect: ' + out.replace(/^OK:\s*/, ''), 3200);
          await loadConfig().catch(() => {});
        }
      } catch (_) {}
    })();
  });
}

export function renderFlowCollect(el) {
  el.innerHTML = '';

  let info = lastInfo || {};
  let diagChecks = null;
  let updateMeta = null;
  let rawLog = '';
  let onlyErrors = false;
  let busyAction = false;

  // ---------- 1. 运行状态与上报摘要 ----------
  const stCard = card();
  const stBadge = badge('读取中…', '');
  const wsBadge = badge('WS 待确认', '');
  const stKvBox = h('div', {});
  const errNote = note('', 'danger');
  errNote.hidden = true;
  const dashBtn = h('button', {
    type: 'button',
    class: 'btn sm',
    text: '打开审计仪表盘',
    hidden: true,
    onclick: () => {
      const url = resolveDashboardUrl(info);
      if (url) window.open(url, '_blank', 'noopener,noreferrer');
    },
  });

  const paintStatus = () => {
    const running = info?.running === 1;
    stBadge.className = `badge ${running ? 'g' : ''}`;
    stBadge.textContent = running ? '运行中' : '已停止';

    const ws = String(info?.ws_state || 'unknown');
    if (ws === 'connected') {
      wsBadge.className = 'badge g';
      wsBadge.textContent = 'WS 已连接';
    } else if (ws === 'error') {
      wsBadge.className = 'badge r';
      wsBadge.textContent = 'WS 异常';
    } else {
      wsBadge.className = 'badge';
      wsBadge.textContent = 'WS 待确认';
    }

    const gidText = info?.gid ? `${info.gid}${info.gid === '3005' ? ' (旁路正常)' : ' (非 3005)'}` : '—';
    const reportText = info?.last_report_time
      ? `${info.last_report_time}${info.last_report_node ? ' · ' + info.last_report_node : ''}`
      : '暂无上报记录';

    stKvBox.replaceChildren(
      h('div', { class: 'kv' }, h('span', { class: 'k', text: 'PID / 实例数' }), h('span', { class: 'v', text: running ? `${info.pid || '—'} · ${info.instance_count || 1} 实例` : `— · ${info.instance_count || 0} 实例` })),
      h('div', { class: 'kv' }, h('span', { class: 'k', text: 'GID / 内存' }), h('span', { class: 'v', text: running ? `${gidText} · ${fmtMemKib(info.mem_kib)}` : '—' })),
      h('div', { class: 'kv' }, h('span', { class: 'k', text: '运行时长' }), h('span', { class: 'v', text: running ? (info.uptime || '—') : '—' })),
      h('div', { class: 'kv' }, h('span', { class: 'k', text: '最近上报' }), h('span', { class: 'v', text: reportText })),
    );

    if (info?.last_error) {
      errNote.textContent = '最近异常：' + redactUiLog(info.last_error);
      errNote.hidden = false;
    } else {
      errNote.hidden = true;
    }

    dashBtn.hidden = !resolveDashboardUrl(info);
  };

  const runAction = async (label, fn) => {
    if (busyAction) return;
    busyAction = true;
    try {
      await fn();
    } catch (e) {
      uiToast(`${label}失败: ${e?.message || e}`, 3200);
    } finally {
      busyAction = false;
    }
  };

  const stActions = h('div', { class: 'fc-btn-row' },
    h('button', {
      type: 'button', class: 'btn sm pri', text: '启动',
      onclick: () => runAction('启动', async () => {
        if (DEMO) { uiToast('演示模式不可操作'); return; }
        const r = await cmdline('fc-start');
        uiToast((r?.stdout || '已发送启动指令').trim().slice(0, 120), 2800);
        await refreshAll();
      }),
    }),
    h('button', {
      type: 'button', class: 'btn sm danger', text: '停止',
      onclick: () => runAction('停止', async () => {
        if (DEMO) { uiToast('演示模式不可操作'); return; }
        const r = await cmdline('fc-stop');
        uiToast((r?.stdout || '已停止').trim(), 2400);
        await refreshAll();
      }),
    }),
    h('button', {
      type: 'button', class: 'btn sm', text: '重启',
      onclick: () => runAction('重启', async () => {
        if (DEMO) { uiToast('演示模式不可操作'); return; }
        await cmdline('fc-stop');
        const r = await cmdline('fc-start');
        uiToast((r?.stdout || '已重启').trim().slice(0, 120), 2800);
        await refreshAll();
      }),
    }),
    h('button', {
      type: 'button', class: 'btn sm', text: '刷新',
      onclick: () => refreshAll(true),
    }),
    dashBtn,
  );

  stCard.append(
    h('div', { class: 'card-head' },
      h('h3', { text: 'Sidecar 运行状态' }),
      h('div', { style: 'display:flex;gap:6px;align-items:center;flex-wrap:wrap' }, wsBadge, stBadge)),
    stKvBox,
    errNote,
    stActions,
  );

  // ---------- 2. x-flow-collect 自定义头可视化编辑器 ----------
  const hdrCard = card();
  const hdrAlert = note('', 'warn');
  hdrAlert.hidden = true;
  const hdrBadge = badge('未检测', '');

  const devInput = h('input', { type: 'text', placeholder: '例如 xiaomi_mix_fold_3', autocomplete: 'off' });
  const srvInput = h('input', { type: 'text', placeholder: 'https://subscription.example.com', autocomplete: 'off' });
  const tokInput = h('input', { type: 'password', placeholder: '远端鉴权 Token（仅本地保存）', autocomplete: 'new-password' });
  const dnsInput = h('input', { type: 'text', placeholder: '可选，逗号分隔如 223.5.5.5, 119.29.29.29', autocomplete: 'off' });
  let insecureVal = false;
  const insecureSw = switchCtl(false, (v) => { insecureVal = !!v; });

  const tokToggleBtn = h('button', {
    type: 'button', class: 'btn sm', text: '显示',
    onclick: () => {
      const showing = tokInput.type === 'text';
      tokInput.type = showing ? 'password' : 'text';
      tokToggleBtn.textContent = showing ? '显示' : '隐藏';
    },
  });

  const fillModelBtn = h('button', {
    type: 'button', class: 'btn sm', text: '填入型号',
    onclick: () => {
      const m = String(info?.device_model || '').trim();
      if (!m) { uiToast('未读取到设备型号'); return; }
      devInput.value = m;
      uiToast(`已填入：${m}`);
    },
  });

  const syncHeaderFields = () => {
    const hdr = readDraftHeader();
    if (hdr) {
      hdrBadge.className = 'badge g';
      hdrBadge.textContent = '已配置';
      devInput.value = hdr.deviceId;
      srvInput.value = hdr.remoteServer;
      tokInput.value = hdr.remoteToken;
      dnsInput.value = hdr.dnsServers;
      insecureVal = hdr.insecureSkipVerify;
      insecureSw.checked = insecureVal;
    } else {
      hdrBadge.className = 'badge r';
      hdrBadge.textContent = '缺失';
      if (!devInput.value && info?.device_id) devInput.value = info.device_id;
      if (!srvInput.value && info?.remote_server) srvInput.value = info.remote_server;
    }

    const locked = String(info?.locked_device_id || '').trim();
    const curDev = hdr ? hdr.deviceId : String(info?.device_id || '');
    if (!hdr) {
      hdrAlert.textContent = '当前 config.yaml 缺少顶层 x-flow-collect 配置块，填写下方字段并保存即可启用流量审计上报。';
      hdrAlert.className = 'note danger';
      hdrAlert.hidden = false;
    } else if (locked && curDev !== locked) {
      hdrAlert.textContent = `检测到 device-id 漂移：当前为 "${curDev || '(空)'}"，已锁定为 "${locked}"。建议立即恢复。`;
      hdrAlert.className = 'note warn';
      hdrAlert.hidden = false;
    } else {
      hdrAlert.hidden = true;
    }
  };

  const applyHeaderDraft = () => {
    const dev = devInput.value.trim();
    const srv = srvInput.value.trim();
    const tok = tokInput.value.trim();
    const dnsList = dnsInput.value
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);

    if (srv && !/^https?:\/\//i.test(srv)) {
      uiToast('remote-server 必须以 http:// 或 https:// 开头', 3000);
      return false;
    }
    if (dev && !/^[A-Za-z0-9._-]+$/.test(dev)) {
      uiToast('device-id 仅允许字母、数字、点、下划线和连字符', 3000);
      return false;
    }

    return commitConfigEdit((cfg) => {
      const next = (cfg['x-flow-collect'] && typeof cfg['x-flow-collect'] === 'object')
        ? { ...cfg['x-flow-collect'] }
        : {};
      if (srv) next['remote-server'] = srv; else delete next['remote-server'];
      if (tok) next['remote-token'] = tok; else delete next['remote-token'];
      if (dev) next['device-id'] = dev; else delete next['device-id'];
      if (dnsList.length > 0) next['dns-servers'] = dnsList; else delete next['dns-servers'];
      if (insecureVal) next['insecure-skip-verify'] = true; else delete next['insecure-skip-verify'];
      cfg['x-flow-collect'] = next;
    });
  };

  hdrCard.append(
    h('div', { class: 'card-head' }, h('h3', { text: 'x-flow-collect 自定义头' }), hdrBadge),
    hdrAlert,
    h('div', { class: 'fc-field' },
      h('label', { class: 'fc-label', text: 'device-id' }),
      h('div', { class: 'fc-input-wrap' }, devInput, fillModelBtn)),
    h('div', { class: 'fc-field' },
      h('label', { class: 'fc-label', text: 'remote-server' }),
      srvInput),
    h('div', { class: 'fc-field' },
      h('label', { class: 'fc-label', text: 'remote-token（密码框保护，不入日志）' }),
      h('div', { class: 'fc-input-wrap' }, tokInput, tokToggleBtn)),
    h('div', { class: 'fc-field' },
      h('label', { class: 'fc-label', text: 'dns-servers（Android 纯 Go DNS 兜底）' }),
      dnsInput),
    h('div', { class: 'kv', style: 'padding:6px 0' },
      h('span', { class: 'k', text: 'insecure-skip-verify（跳过 TLS 证书校验）' }),
      insecureSw),
    h('div', { class: 'fc-btn-row' },
      h('button', {
        type: 'button', class: 'btn sm', text: '写入草稿',
        onclick: () => {
          if (applyHeaderDraft()) {
            syncHeaderFields();
            uiToast('已写入配置草稿，点击顶部「保存」或下方按钮落盘', 2800);
          }
        },
      }),
      h('button', {
        type: 'button', class: 'btn sm pri', text: '保存并重启 Sidecar',
        onclick: () => runAction('保存', async () => {
          if (!applyHeaderDraft()) return;
          const ok = await saveConfig({ silent: false });
          if (!ok) return;
          if (!DEMO) {
            await shell(`chmod 600 ${shq(CONFIG_PATH)} 2>/dev/null`);
            await cmdline('fc-start');
          }
          await refreshAll();
        }),
      }),
    ),
  );

  // ---------- 3. 云端同步与设备保护 ----------
  const syncCard = card();
  const lockInput = h('input', { type: 'text', placeholder: '留空不锁定，如 xiaomi_mix_fold_3', autocomplete: 'off' });
  const dashUrlInput = h('input', { type: 'text', placeholder: 'https://dash.0xav10086.space/', autocomplete: 'off' });
  const wdSw = switchCtl(true, async (v) => {
    if (DEMO) return;
    const r = await cmdline(`fc-set-pref fc_watchdog ${v ? 'true' : 'false'}`);
    uiToast((r?.stdout || '已更新').trim().replace(/^(OK|ERR):\s*/, ''));
    await refreshInfo();
  });

  const paintSyncPrefs = () => {
    if (document.activeElement !== lockInput) lockInput.value = String(info?.locked_device_id || '');
    if (document.activeElement !== dashUrlInput) dashUrlInput.value = String(info?.dashboard_url || '');
    wdSw.checked = String(info?.watchdog || 'true') !== 'false';
  };

  syncCard.append(
    h('div', { class: 'card-head' }, h('h3', { text: '云端同步与设备保护' })),
    h('div', { class: 'fc-btn-row' },
      h('button', {
        type: 'button', class: 'btn sm pri', text: '同步云端专属配置',
        onclick: () => confirmSheet(
          '同步云端专属配置',
          '将使用当前 remote-server 与 remote-token 拉取 /templates/devices/<device-id>.yaml，校验通过后自动备份并覆盖本地 config.yaml（保留锁定 device-id）。',
          '开始同步',
          () => runAction('同步配置', async () => {
            if (DEMO) { uiToast('演示模式不可操作'); return; }
            uiToast('正在拉取并校验云端配置…', 2500);
            const r = await cmdline('fc-pull-config', { timeout: 45000 });
            const msg = ((r?.stdout || '') + (r?.stderr || '')).trim();
            if (r?.errno !== 0 || msg.startsWith('ERR:')) {
              uiToast(redactUiLog(msg || '同步失败'), 4500);
              return;
            }
            uiToast(msg.replace(/^OK:\s*/, ''), 3500);
            await loadConfig().catch(() => {});
            await refreshAll();
          }),
        ),
      }),
      h('button', {
        type: 'button', class: 'btn sm', text: '触发云端更新',
        onclick: () => runAction('触发更新', async () => {
          if (DEMO) { uiToast('演示模式不可操作'); return; }
          const r = await cmdline('fc-trigger-update', { timeout: 25000 });
          const msg = ((r?.stdout || '') + (r?.stderr || '')).trim();
          uiToast(redactUiLog(msg.replace(/^(OK|ERR):\s*/, '') || '请求已完成'), 3600);
        }),
      }),
      h('button', {
        type: 'button', class: 'btn sm', text: '更新本地订阅',
        onclick: () => showUpdateAllProviders(),
      }),
    ),
    h('div', { class: 'fc-field', style: 'margin-top:10px' },
      h('label', { class: 'fc-label', text: '锁定本机 device-id（防导入订阅误覆盖）' }),
      h('div', { class: 'fc-input-wrap' },
        lockInput,
        h('button', {
          type: 'button', class: 'btn sm pri', text: '锁定',
          onclick: () => runAction('锁定', async () => {
            const v = lockInput.value.trim();
            if (!v) { uiToast('请输入要锁定的 device-id，或点清除'); return; }
            const r = await cmdline(`fc-set-pref fc_lock_device_id ${shq(v)}`);
            uiToast(((r?.stdout || '') + (r?.stderr || '')).trim().replace(/^(OK|ERR):\s*/, ''), 3000);
            await refreshAll();
          }),
        }),
        h('button', {
          type: 'button', class: 'btn sm', text: '校对',
          onclick: () => runAction('校对', async () => {
            const r = await cmdline('fc-enforce-lock');
            uiToast((r?.stdout || '').trim().replace(/^OK:\s*/, ''), 3000);
            await loadConfig().catch(() => {});
            await refreshAll();
          }),
        }),
        h('button', {
          type: 'button', class: 'btn sm danger', text: '清除',
          onclick: () => runAction('清除锁定', async () => {
            const r = await cmdline(`fc-set-pref fc_lock_device_id ''`);
            uiToast((r?.stdout || '已清除').trim().replace(/^OK:\s*/, ''), 2400);
            await refreshAll();
          }),
        }),
      )),
    h('div', { class: 'fc-field' },
      h('label', { class: 'fc-label', text: '审计仪表盘地址（可选）' }),
      h('div', { class: 'fc-input-wrap' },
        dashUrlInput,
        h('button', {
          type: 'button', class: 'btn sm', text: '保存',
          onclick: () => runAction('保存地址', async () => {
            const v = dashUrlInput.value.trim();
            const r = await cmdline(`fc-set-pref fc_dashboard_url ${shq(v)}`);
            uiToast(((r?.stdout || '') + (r?.stderr || '')).trim().replace(/^(OK|ERR):\s*/, ''), 2800);
            await refreshInfo();
          }),
        }),
      )),
    h('div', { class: 'kv', style: 'padding-top:4px' },
      h('span', { class: 'k', text: '进程守护自愈（Mihomo 在线时自动拉起）' }),
      wdSw),
  );

  // ---------- 4. Sidecar 客户端在线热升级 ----------
  const updCard = card();
  const updKvBox = h('div', {});
  const installUpdBtn = h('button', {
    type: 'button', class: 'btn sm pri', text: '立即热更新',
    disabled: true,
    onclick: () => confirmSheet(
      '热更新 FlowCollect 客户端',
      `将从 GitHub Release 下载 ${updateMeta?.asset || '最新客户端'} (${updateMeta?.tag || 'latest'})，校验 ELF 后原子替换并重启 Sidecar（不中断 Mihomo 内核）。`,
      '开始更新',
      () => runAction('热更新', async () => {
        if (DEMO) { uiToast('演示模式不可操作'); return; }
        uiToast('正在下载并校验 Sidecar 客户端…', 3000);
        const r = await cmdline('fc-update-client install', { timeout: 90000 });
        const msg = ((r?.stdout || '') + (r?.stderr || '')).trim();
        uiToast(redactUiLog(msg.replace(/^(OK|ERR):\s*/, '') || '更新结束'), 4200);
        await refreshAll();
      }),
    ),
  });

  const paintUpdCard = () => {
    const installedVer = info?.bin_ver || '随模块内置';
    const remoteDesc = updateMeta
      ? `${updateMeta.tag} (${fmtBytes(updateMeta.remote_size)})`
      : '尚未检查';
    updKvBox.replaceChildren(
      h('div', { class: 'kv' }, h('span', { class: 'k', text: '本地二进制' }), h('span', { class: 'v', text: info?.bin_exists ? `${installedVer} · ${fmtBytes(info.bin_size)}` : '未安装' })),
      h('div', { class: 'kv' }, h('span', { class: 'k', text: '远端最新' }), h('span', { class: 'v', text: remoteDesc })),
    );
    installUpdBtn.disabled = !updateMeta?.tag;
  };

  updCard.append(
    h('div', { class: 'card-head' }, h('h3', { text: 'Sidecar 在线热升级' })),
    updKvBox,
    h('div', { class: 'fc-btn-row' },
      h('button', {
        type: 'button', class: 'btn sm', text: '检查更新',
        onclick: () => runAction('检查更新', async () => {
          if (DEMO) { uiToast('演示模式不可操作'); return; }
          const r = await cmdline('fc-update-client check', { timeout: 25000 });
          const j = parseJsonLoose(r?.stdout);
          if (!j || !j.tag) {
            uiToast(redactUiLog((r?.stdout || r?.stderr || '检查失败').trim()), 3600);
            return;
          }
          updateMeta = j;
          paintUpdCard();
          uiToast(j.installed_tag === j.tag ? `已是最新：${j.tag}` : `发现版本：${j.tag}`, 2800);
        }),
      }),
      installUpdBtn,
    ),
  );

  // ---------- 5. 端到端诊断自检 ----------
  const diagCard = card();
  const diagList = h('div', { class: 'fc-diag-list' },
    h('div', { class: 'empty', text: '点击“开始诊断”，将以 GID 3005 旁路上下文验证配置、进程、本地 API、远端 /health 与上报状态。' }));

  const paintDiag = () => {
    if (!Array.isArray(diagChecks) || !diagChecks.length) return;
    diagList.replaceChildren(...diagChecks.map(item =>
      h('div', { class: 'fc-diag-row' },
        badge(item.ok ? '通过' : '异常', item.ok ? 'g' : 'r'),
        h('div', { class: 'fc-diag-main' },
          h('div', { class: 'fc-diag-name', text: item.name }),
          h('div', { class: 'fc-diag-detail', text: redactUiLog(item.detail || '') })))));
  };

  diagCard.append(
    h('div', { class: 'card-head' },
      h('h3', { text: '端到端诊断自检' }),
      h('button', {
        type: 'button', class: 'btn sm pri', text: '开始诊断',
        onclick: () => runAction('诊断', async () => {
          if (DEMO) { uiToast('演示模式不可操作'); return; }
          diagList.replaceChildren(h('div', { class: 'empty', text: '诊断中…' }));
          const r = await cmdline('fc-diag', { timeout: 25000 });
          const j = parseJsonLoose(r?.stdout);
          if (!j || !Array.isArray(j.checks)) {
            diagList.replaceChildren(note(redactUiLog((r?.stdout || r?.stderr || '诊断输出异常').trim()), 'danger'));
            return;
          }
          diagChecks = j.checks;
          paintDiag();
        }),
      })),
    diagList,
  );

  // ---------- 6. 脱敏实时日志 ----------
  const logCard = card();
  const logBox = h('pre', { class: 'logbox fc-logbox', text: '加载中…' });
  const filterBtn = h('button', {
    type: 'button', class: 'btn sm', text: '仅看异常',
    onclick: () => {
      onlyErrors = !onlyErrors;
      filterBtn.classList.toggle('pri', onlyErrors);
      filterBtn.textContent = onlyErrors ? '显示全部' : '仅看异常';
      paintLog();
    },
  });

  const paintLog = () => {
    const safe = redactUiLog(rawLog || '');
    if (!safe.trim()) {
      logBox.textContent = '(暂无日志)';
      return;
    }
    if (!onlyErrors) {
      logBox.textContent = safe;
      return;
    }
    const filtered = safe.split('\n').filter(l => /error|fail|warn|refused|timeout|异常|失败/i.test(l));
    logBox.textContent = filtered.length ? filtered.join('\n') : '(未发现异常日志)';
  };

  logCard.append(
    h('div', { class: 'card-head' }, h('h3', { text: 'FlowCollect 日志（已脱敏）' })),
    h('div', { class: 'fc-btn-row', style: 'margin-bottom:8px' },
      h('button', { type: 'button', class: 'btn sm', text: '刷新', onclick: () => refreshLogs() }),
      filterBtn,
      h('button', {
        type: 'button', class: 'btn sm', text: '复制脱敏日志',
        onclick: async () => {
          await copyText(logBox.textContent || '');
          uiToast('已复制脱敏日志');
        },
      })),
    logBox,
  );

  const refreshInfo = async () => {
    if (DEMO) return;
    const r = await cmdline('fc-info');
    const j = parseJsonLoose(r?.stdout);
    if (j) {
      info = j;
      lastInfo = j;
      paintStatus();
      paintSyncPrefs();
      paintUpdCard();
      syncHeaderFields();
    }
  };

  const refreshLogs = async () => {
    if (DEMO) { rawLog = ''; paintLog(); return; }
    const r = await cmdline('fc-logs 120');
    rawLog = r?.stdout || '';
    paintLog();
  };

  const refreshAll = async (notify = false) => {
    await Promise.all([refreshInfo(), refreshLogs()]);
    if (notify) uiToast('已刷新');
  };

  el.append(stCard, hdrCard, syncCard, updCard, diagCard, logCard);
  paintStatus();
  syncHeaderFields();
  paintSyncPrefs();
  paintUpdCard();
  if (!DEMO) {
    void refreshAll();
  } else {
    rawLog = '[演示模式] 仅预览界面';
    paintLog();
  }
}
