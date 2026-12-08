/**
 * dsh-lqconfig —— 个人配置插件（浏览器半侧）
 *
 * 设置里的「LQ配置」分区；系统打开开关独立即时生效，不触发重启。
 *
 * 文件分区（改哪块先看这里）：
 *   1  基础设施：模块壳、请求工具
 *   2  状态存储与轮询（余额 / AGENTS.md 入口）
 *   3  通用 UI：样式表 S、Switch
 *   4  原生打开：通知与拦截安装
 *   5  命令执行（visible-shell 卡片）
 *   6  余额：设置卡片
 *   7  设置页装配：LqSection 首页列表与二级页
 *   8  认证 Cookie：设置卡片
 *   9  侧边栏底部：AGENTS.md 入口 + 余额
 *  10  强制终止：输入框下方状态条
 *  11  插件注册：apply
 */
window.__ModuleLoader__.load({
  id: 'dsh-lqconfig',
  factory: (require) => {
    const module = { exports: {} };
    const React = require('react');
    const { useEffect, useState } = React;
    const { jsx } = require('react/jsx-runtime');

    /** jsx() 只接受 (type, props, key)：多子节点必须走 props.children */
    function el(type, props, ...children) {
      const next = { ...(props || {}) };
      if (children.length === 1) next.children = children[0];
      else if (children.length > 1) next.children = children;
      return jsx(type, next);
    }

    /* ================= 1. 基础设施 ================= */
    const API = '/dsh-lqconfig/api';
    /** 重启桥：固定端口，和聊天里那条「重启 DSH」链接是同一条链路 */
    const RESTART_URL = 'http://127.0.0.1:38761/restart';

    /* ================= 2. 状态存储与轮询 ================= */
    /* ---------------- 余额徽标：左下角、AGENTS.md 入口下方，间隔可配（默认 1 分钟） ---------------- */
    let balanceSnapshot = { data: null, error: '', at: 0, enabled: true, intervalMinutes: 1 };
    const balanceSubscribers = new Set();
    function publishBalance(patch) {
      balanceSnapshot = { ...balanceSnapshot, ...patch };
      for (const listener of [...balanceSubscribers]) listener();
    }
    function useBalance() {
      return React.useSyncExternalStore(
        React.useCallback((listener) => { balanceSubscribers.add(listener); return () => balanceSubscribers.delete(listener); }, []),
        () => balanceSnapshot,
      );
    }
    /* ---------------- AGENTS.md 入口：左下角最上方，点击直接打开编辑 ---------------- */
    let ruleSnapshot = { loaded: false, rules: false, path: '', error: '' };
    const ruleSubscribers = new Set();
    function publishRule(patch) {
      ruleSnapshot = { ...ruleSnapshot, ...patch };
      for (const listener of [...ruleSubscribers]) listener();
    }
    function useRuleStatus() {
      return React.useSyncExternalStore(
        React.useCallback((listener) => { ruleSubscribers.add(listener); return () => ruleSubscribers.delete(listener); }, []),
        () => ruleSnapshot,
      );
    }
    async function refreshRuleStatus() {
      try {
        const response = await fetch(API + '/state', { cache: 'no-store' });
        const data = await response.json();
        if (!data || !data.ok) throw new Error((data && data.error) || ('HTTP ' + response.status));
        publishRule({ loaded: true, rules: data.agentsExists === true, path: data.agentsPath || '', error: '' });
      } catch (error) {
        publishRule({ loaded: true, error: String(error && error.message ? error.message : error) });
      }
    }
    let rulePollTimer = null;
    let rulePollUsers = 0;
    function onRuleVisibility() {
      if (typeof document !== 'undefined' && !document.hidden) void refreshRuleStatus();
    }
    function acquireRulePolling() {
      rulePollUsers += 1;
      if (rulePollTimer === null) {
        void refreshRuleStatus();
        rulePollTimer = setInterval(() => {
          if (typeof document !== 'undefined' && document.hidden) return;
          void refreshRuleStatus();
        }, 30000);
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onRuleVisibility);
      }
      return () => {
        rulePollUsers -= 1;
        if (rulePollUsers > 0 || rulePollTimer === null) return;
        clearInterval(rulePollTimer);
        rulePollTimer = null;
        if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onRuleVisibility);
      };
    }

    let balanceRequestId = 0;
    /** 失败后 15 秒内重试一次，避免首次失败要干等 5 分钟轮询周期 */
    let balanceRetryTimer = null;
    function scheduleBalanceRetry() {
      if (balanceRetryTimer !== null) return;
      balanceRetryTimer = setTimeout(() => {
        balanceRetryTimer = null;
        void refreshBalance();
      }, 15000);
    }
    function clearBalanceRetry() {
      if (balanceRetryTimer === null) return;
      clearTimeout(balanceRetryTimer);
      balanceRetryTimer = null;
    }
    async function refreshBalance(force) {
      if (!balanceSnapshot.enabled && !force) return;
      const id = ++balanceRequestId;
      try {
        const response = await fetch(API + '/balance', { cache: 'no-store' });
        const data = await response.json();
        if (id !== balanceRequestId) return;
        if (data && data.ok) {
          clearBalanceRetry();
          publishBalance({ data, error: '', at: Date.now() });
        } else {
          publishBalance({ error: String((data && data.error) || ('HTTP ' + response.status)) });
          scheduleBalanceRetry();
        }
      } catch (error) {
        if (id === balanceRequestId) {
          publishBalance({ error: String(error && error.message ? error.message : error) });
          scheduleBalanceRetry();
        }
      }
    }
    let balancePollTimer = null;
    let balancePollUsers = 0;
    function balanceTick() {
      if (typeof document !== 'undefined' && document.hidden) return;
      void refreshBalance();
    }
    /** 间隔以分钟计；重建定时器让新值立刻生效，不必等旧周期走完 */
    function applyBalanceInterval(minutes) {
      const parsed = Number(minutes);
      const clamped = Math.min(60, Math.max(1, Number.isFinite(parsed) ? Math.round(parsed) : 1));
      publishBalance({ intervalMinutes: clamped });
      if (balancePollTimer !== null) {
        clearInterval(balancePollTimer);
        balancePollTimer = setInterval(balanceTick, clamped * 60000);
      }
      return clamped;
    }
    function onBalanceVisibility() {
      if (typeof document !== 'undefined' && !document.hidden) void refreshBalance();
    }
    function acquireBalancePolling() {
      balancePollUsers += 1;
      if (balancePollTimer === null) {
        void refreshBalance();
        balancePollTimer = setInterval(balanceTick, (balanceSnapshot.intervalMinutes || 1) * 60000);
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onBalanceVisibility);
      }
      return () => {
        balancePollUsers -= 1;
        if (balancePollUsers > 0 || balancePollTimer === null) return;
        clearInterval(balancePollTimer);
        balancePollTimer = null;
        if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onBalanceVisibility);
      };
    }
    /** 从宿主读一次开关与间隔初值；读不到时保持默认（开启 / 1 分钟） */
    async function loadBalanceSettings() {
      try {
        const response = await fetch(API + '/state', { cache: 'no-store' });
        const data = await response.json();
        if (data && typeof data.balanceBadge === 'boolean') publishBalance({ enabled: data.balanceBadge });
        if (data && Number.isFinite(Number(data.balanceIntervalMinutes))) {
          publishBalance({ intervalMinutes: Number(data.balanceIntervalMinutes) });
        }
      } catch { /* 保持默认 */ }
    }
    /** 间隔落盘；失败按宿主给的提示回滚 */
    async function saveBalanceInterval(minutes) {
      try {
        const response = await fetch(API + '/balance-interval', {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ minutes }),
        });
        const data = await response.json();
        if (!data || !data.ok) throw new Error((data && data.error) || ('HTTP ' + response.status));
        return { ok: true, minutes: applyBalanceInterval(data.balanceIntervalMinutes) };
      } catch (error) {
        return { ok: false, error: String(error && error.message ? error.message : error) };
      }
    }
    /** 开关落盘；失败时回滚界面状态，避免「看起来关了其实还在轮询」 */
    async function saveBalanceBadge(enabled) {
      publishBalance({ enabled });
      try {
        const response = await fetch(API + '/balance-enabled', {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled }),
        });
        const data = await response.json();
        if (!data || !data.ok) throw new Error((data && data.error) || ('HTTP ' + response.status));
        publishBalance({ enabled: data.balanceBadge === true });
        if (enabled) void refreshBalance();
      } catch (error) {
        publishBalance({
          enabled: !enabled,
          error: '保存余额开关失败：' + (error && error.message ? error.message : error),
        });
      }
    }

    function durationText(ms) {
      if (!ms || ms < 0) return '—';
      const minutes = Math.floor(ms / 60000);
      if (minutes < 1) return '不到 1 分钟';
      if (minutes < 60) return minutes + ' 分钟';
      const hours = Math.floor(minutes / 60);
      if (hours < 24) return hours + ' 小时 ' + (minutes % 60) + ' 分';
      return Math.floor(hours / 24) + ' 天 ' + (hours % 24) + ' 小时';
    }

    /* 颜色统一走宿主主题令牌，深浅色自动适配；令牌缺失时用与原样式接近的兜底值 */
    const V = {
      bd: 'var(--dsw-alias-border-l1, rgba(128,128,128,0.24))',
      bd2: 'var(--dsw-alias-border-l2, rgba(128,128,128,0.38))',
      fg2: 'var(--dsw-alias-label-secondary, rgba(128,128,128,0.95))',
      brand: 'var(--dsw-alias-brand-primary, #2f6bff)',
      ok: 'var(--dsw-alias-state-success-primary, #1e8449)',
      err: 'var(--dsw-alias-state-error-primary, #c0392b)',
      idle: 'var(--dsw-alias-state-idle-primary, rgba(128,128,128,0.55))',
      bg2: 'var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.08))',
    };

    /* ================= 3. 通用 UI ================= */
    const S = {
      page: { padding: '8px 4px', fontSize: 14, lineHeight: 1.6 },
      card: { border: '1px solid rgba(128,128,128,0.28)', borderRadius: 12, padding: '16px 18px', marginBottom: 12 },
      head: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
      title: { fontSize: 15, fontWeight: 600 },
      desc: { fontSize: 13, opacity: 0.7, marginTop: 10 },
      status: { fontSize: 12, opacity: 0.7, marginTop: 8 },
      notice: {
        marginTop: 12,
        padding: '10px 12px',
        borderRadius: 8,
        background: 'rgba(128,128,128,0.10)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 12,
        flexWrap: 'wrap',
      },
      btn: { border: '1px solid rgba(128,128,128,0.35)', background: 'transparent', borderRadius: 8, padding: '5px 12px', fontSize: 13, cursor: 'pointer', color: 'inherit' },
      primary: { background: V.brand, color: '#fff', borderColor: V.brand },
      note: { fontSize: 12, opacity: 0.65, marginTop: 10 },
      warn: { fontSize: 12, color: '#c0392b', marginTop: 10 },
      ok: { fontSize: 12, color: '#1e8449', marginTop: 10 },
      mono: { fontFamily: 'ui-monospace, Consolas, monospace', fontSize: 12, opacity: 0.6, marginTop: 8, wordBreak: 'break-all' },
      extRow: { marginTop: 12, display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-start' },
      extLabel: { fontSize: 12, opacity: 0.65, minWidth: 84, lineHeight: '28px' },
      chipBox: { flex: '1 1 260px', display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', minHeight: 28 },
      chip: { display: 'inline-flex', alignItems: 'center', gap: 2, padding: '2px 2px 2px 9px', borderRadius: 7, border: '1px solid rgba(128,128,128,0.35)', background: 'rgba(128,128,128,0.08)', fontSize: 12, lineHeight: '18px' },
      chipX: { border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 13, lineHeight: 1, padding: '2px 5px', opacity: 0.55, borderRadius: 5 },
      chipAdd: { width: 28, height: 26, borderRadius: 7, border: '1px dashed rgba(128,128,128,0.55)', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 15, lineHeight: 1, opacity: 0.75, padding: 0 },
      chipInput: { width: 76, height: 26, boxSizing: 'border-box', fontFamily: 'inherit', fontSize: 12, padding: '2px 8px', borderRadius: 7, border: '1px solid rgba(128,128,128,0.55)', background: 'transparent', color: 'inherit', outline: 'none' },
      /* ---- 首页列表 + 二级页 ---- */
      groupTitle: { fontSize: 11.5, fontWeight: 600, letterSpacing: 0.4, color: V.fg2, margin: '16px 0 8px', paddingLeft: 2 },
      listGroup: { border: '1px solid ' + V.bd, borderRadius: 12, overflow: 'hidden' },
      listRow: { display: 'flex', alignItems: 'center', gap: 10, minHeight: 46, padding: '6px 14px', cursor: 'pointer' },
      rowName: { fontSize: 14, fontWeight: 500, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
      rowChev: { fontSize: 12, lineHeight: 1, color: V.idle },
      rowHint: { fontSize: 12, color: V.fg2, whiteSpace: 'nowrap' },
      rowSpacer: { flex: '1 1 auto', minWidth: 6 },
      detailHead: { display: 'flex', alignItems: 'center', margin: '0 0 8px' },
      backBtn: { display: 'inline-flex', alignItems: 'center', border: 'none', background: 'transparent', color: V.fg2, fontSize: 13, padding: '6px 10px 6px 2px', borderRadius: 8, cursor: 'pointer', fontFamily: 'inherit' },
      optionRow: { display: 'flex', gap: 11, padding: '12px 14px', borderTop: '1px solid ' + V.bd, cursor: 'pointer', alignItems: 'flex-start' },
      optionRowOn: { background: V.bg2 },
      radio: { width: 15, height: 15, borderRadius: 8, border: '1.5px solid ' + V.idle, flex: '0 0 auto', marginTop: 2, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' },
      radioOn: { borderColor: V.brand },
      radioDot: { width: 7, height: 7, borderRadius: 4, background: V.brand },
      optName: { fontSize: 13.5, fontWeight: 500 },
      optMeta: { fontSize: 11.5, color: V.fg2, marginTop: 3, lineHeight: 1.5 },
      btnDanger: { border: '1px solid ' + V.err, background: 'transparent', color: V.err, borderRadius: 8, padding: '5px 12px', fontSize: 13, cursor: 'pointer', fontFamily: 'inherit' },
    };

    function Switch(props) {
      const checked = props.checked;
      const disabled = props.disabled;
      const onChange = props.onChange;
      return el('span', { style: { position: 'relative', display: 'inline-flex', width: 44, height: 24, flex: '0 0 auto' } },
        el('input', {
          type: 'checkbox',
          checked,
          disabled,
          onChange,
          'aria-label': props.label || '开关',
          style: { position: 'absolute', inset: 0, opacity: 0, margin: 0, zIndex: 1, cursor: disabled ? 'default' : 'pointer' },
        }),
        el('span', { style: { position: 'absolute', inset: 0, borderRadius: 12, background: checked ? V.brand : 'rgba(128,128,128,0.35)', transition: 'background .2s', opacity: disabled ? 0.45 : 1 } }),
        el('span', { style: { position: 'absolute', top: 3, left: checked ? 23 : 3, width: 18, height: 18, borderRadius: 9, background: '#fff', boxShadow: '0 1px 2px rgba(0,0,0,.25)', transition: 'left .2s' } }));
    }

    /*
     * 扩展名名单：名单外一律「程序 + 文件夹」两路都做；名单命中即固定单路。
     * folderOnlyExts  —— 只打开文件夹并选中，不调用默认程序（apk → 不启动模拟器）
     * programOnlyExts —— 只调用默认程序，不弹资源管理器（exe/bat 等执行型）
     * 互斥校验在 Host 侧；这里只做输入解析、默认值与展示。
     */
    const NATIVE_FOLDER_ONLY_DEFAULT = ['apk'];
    const NATIVE_PROGRAM_ONLY_DEFAULT = ['exe', 'com', 'bat', 'cmd', 'vbs', 'vbe', 'ps1', 'msi', 'lnk', 'scr'];
    const NATIVE_EXT_MAX = 32;
    function parseExtInput(text) {
      return String(text || '')
        .split(/[\s,，、;；]+/u)
        .map(item => item.trim().toLowerCase().replace(/^\.+/u, ''))
        .filter(Boolean);
    }

    // Plugin-lifetime state: closing the settings page does not turn this off.
    let nativeSnapshot = {
      openNative: false,
      folderOnlyExts: [...NATIVE_FOLDER_ONLY_DEFAULT],
      programOnlyExts: [...NATIVE_PROGRAM_ONLY_DEFAULT],
      saving: false, savingExts: false, message: '', error: '', compatibility: '', notice: null,
    };
    const nativeSubscribers = new Set();
    let nativeDisposed = true;
    let nativeRevision = 0;
    const publishNative = patch => {
      if (nativeDisposed) return;
      nativeSnapshot = { ...nativeSnapshot, ...patch };
      for (const listener of [...nativeSubscribers]) listener();
    };
    function useNativeState() {
      return React.useSyncExternalStore(
        React.useCallback(listener => { nativeSubscribers.add(listener); return () => nativeSubscribers.delete(listener); }, []),
        () => nativeSnapshot,
      );
    }
    async function nativeJson(route, body) {
      const response = await fetch(API + route, body === undefined ? { cache: 'no-store' } : {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      const data = await response.json();
      if (!response.ok || !data.ok) {
        const detail = data.error && typeof data.error === 'object' ? data.error : null;
        const error = new Error(detail?.message || data.error || '请求失败（HTTP ' + response.status + '）');
        error.code = detail?.code ?? data.code;
        error.program = data.program;
        error.explorer = data.explorer;
        throw error;
      }
      return data;
    }
    async function loadNativeSettings() {
      const revision = ++nativeRevision;
      try {
        const data = await nativeJson('/state');
        if (revision === nativeRevision) publishNative({
          openNative: data.openNative === true,
          folderOnlyExts: Array.isArray(data.folderOnlyExts) ? data.folderOnlyExts : [...NATIVE_FOLDER_ONLY_DEFAULT],
          programOnlyExts: Array.isArray(data.programOnlyExts) ? data.programOnlyExts : [...NATIVE_PROGRAM_ONLY_DEFAULT],
          error: '',
        });
      } catch (error) {
        if (revision === nativeRevision) publishNative({ openNative: false, error: '读取系统打开设置失败：' + error.message });
      }
    }
    async function saveNativeSettings(enabled) {
      const revision = ++nativeRevision;
      // Disable immediately; enable only after the Host has saved the setting.
      publishNative({ saving: true, ...(enabled ? {} : { openNative: false }), message: '', error: '' });
      try {
        const data = await nativeJson('/native-setting', { enabled });
        if (revision === nativeRevision) publishNative({
          openNative: data.openNative === true,
          folderOnlyExts: Array.isArray(data.folderOnlyExts) ? data.folderOnlyExts : nativeSnapshot.folderOnlyExts,
          programOnlyExts: Array.isArray(data.programOnlyExts) ? data.programOnlyExts : nativeSnapshot.programOnlyExts,
          saving: false, message: '已保存，即时生效，无需重启。',
        });
      } catch (error) {
        // Fail closed; an unsaved toggle must never silently activate opening.
        if (revision === nativeRevision) publishNative({ openNative: false, saving: false, error: '保存失败：' + error.message });
      }
    }
    async function saveExtLists(folderOnlyExts, programOnlyExts) {
      const revision = ++nativeRevision;
      publishNative({ savingExts: true, message: '', error: '' });
      try {
        const data = await nativeJson('/native-setting', { folderOnlyExts, programOnlyExts });
        if (revision === nativeRevision) publishNative({
          folderOnlyExts: Array.isArray(data.folderOnlyExts) ? data.folderOnlyExts : folderOnlyExts,
          programOnlyExts: Array.isArray(data.programOnlyExts) ? data.programOnlyExts : programOnlyExts,
          savingExts: false, message: '名单已保存，即时生效，无需重启。',
        });
      } catch (error) {
        if (revision === nativeRevision) publishNative({ savingExts: false, error: '保存失败：' + error.message });
      }
    }
    function nativePathOf(value, options) {
      if (typeof value !== 'string' || options?.line !== undefined || /#L\d+(?:-L?\d+)?$/iu.test(value)) return null;
      let target = value;
      if (/^file:/iu.test(value)) {
        let url;
        try { url = new URL(value); } catch { return null; }
        if (url.protocol !== 'file:' || url.search || url.hash || url.username || url.password) return null;
        try { target = decodeURIComponent(url.pathname); } catch { return null; }
        if (url.hostname && url.hostname !== 'localhost') target = '\\\\' + url.hostname + target.replace(/\//g, '\\');
        else target = target.replace(/^\/([A-Za-z]:[\\/])/u, '$1');
      }
      if (/[\x00-\x1f\x7f"<>|*?]/u.test(target) || /#L\d+(?:-L?\d+)?$/iu.test(target)) return null;
      if (/^(?:\\\\|\/\/)\.[\\/]/u.test(target)) return null;
      return /^[A-Za-z]:[\\/]/u.test(target) || /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+(?:[\\/]|$)/u.test(target) ? target : null;
    }
    let nativeNoticeSequence = 0;
    async function requestNativeOpen(target, retryId, operations) {
      if (nativeDisposed || !nativeSnapshot.openNative) return;
      const id = ++nativeNoticeSequence;
      if (retryId !== undefined && nativeSnapshot.notice?.id === retryId) {
        publishNative({ notice: { ...nativeSnapshot.notice, id, busy: true } });
      }
      try {
        const data = await nativeJson('/native-open', { path: target, ...(operations ? { operations } : {}) });
        if (!nativeDisposed && id === nativeNoticeSequence) {
          const explorer = data.explorer;
          const program = data.program;
          const message = explorer?.reused === true
            ? '已切换到已打开的资源管理器窗口（未新建）' + (explorer.selected === true ? '，并选中目标文件。' : '。')
            : program && !explorer ? '已请求系统默认程序打开（该扩展名只走这一路）；窗口是否出现尚未核实。'
            : !program && explorer ? '已请求资源管理器定位（该扩展名只走这一路）；窗口是否出现尚未核实。'
            : '打开请求已提交；窗口是否出现尚未核实。';
          publishNative({ message, notice: null });
        }
      } catch (error) {
        if (!nativeDisposed && id === nativeNoticeSequence) {
          const results = [
            { key: 'program', label: '系统程序', result: error.program },
            { key: 'explorer', label: '资源管理器', result: error.explorer },
          ].filter(item => item.result);
          const retryOperations = results.length
            ? results.filter(item => !item.result.ok).map(item => item.key)
            : (Array.isArray(operations) ? operations : []);
          publishNative({ notice: {
            id, path: target, busy: false,
            message: results.length ? '打开请求结果' : error.message,
            detail: results.map(item => item.label + '：' + (item.result.ok
              ? '请求已提交，窗口是否出现尚未核实'
              : item.result.error.message + '（' + item.result.error.code + '）')).join('\n'),
            location: error.explorer?.path,
            code: results.length ? undefined : error.code,
            unknown: results.some(item => item.result.submitted === null || item.result.status === 'unconfirmed'),
            retryOperations,
            retryLabel: retryOperations.length === 1
              ? retryOperations[0] === 'program' ? '仅重试系统程序' : '仅重试资源管理器'
              : '重试未完成的请求',
          } });
        }
      }
    }
    function dismissNativeNotice(id) {
      if (nativeDisposed || nativeSnapshot.notice?.id !== id) return;
      ++nativeNoticeSequence;
      publishNative({ notice: null });
    }
    /* ================= 4. 原生打开 ================= */
    function NativeOpenNotice() {
      const state = useNativeState();
      const notice = state.notice;
      const [remaining, setRemaining] = useState(3);
      useEffect(() => {
        setRemaining(3);
        if (!notice || notice.busy) return;
        const id = notice.id;
        const deadline = Date.now() + 3000;
        const timer = setInterval(() => {
          if (nativeDisposed || nativeSnapshot.notice?.id !== id || nativeSnapshot.notice.busy) {
            clearInterval(timer);
            return;
          }
          const seconds = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
          setRemaining(seconds);
          if (seconds === 0) {
            clearInterval(timer);
            dismissNativeNotice(id);
          }
        }, 1000);
        return () => clearInterval(timer);
      }, [notice?.id, notice?.busy]);
      if (!notice) return null;
      return el('div', { role: 'alert', style: {
        position: 'fixed', right: 20, bottom: 24, zIndex: 10000, maxWidth: 430,
        background: 'var(--dsw-alias-background-primary, #fff)', color: 'var(--dsw-alias-label-primary, #222)',
        border: '1px solid #c28b30', borderRadius: 10, padding: 16, boxShadow: '0 4px 24px #0003', fontSize: 14,
      } },
        el('strong', null, notice.unknown ? '系统打开结果无法确认' : '系统打开未完成'),
        el('div', { style: { marginTop: 8, whiteSpace: 'pre-wrap' } }, notice.message),
        notice.detail ? el('div', { style: { marginTop: 6, opacity: .8, whiteSpace: 'pre-wrap' } }, notice.detail) : null,
        notice.code !== undefined ? el('div', { style: { marginTop: 6, opacity: .8 } }, '错误码：' + notice.code) : null,
        notice.location ? el('div', { style: { marginTop: 6, wordBreak: 'break-all', opacity: .8 } }, '请求定位：' + notice.location) : null,
        el('div', { style: { marginTop: 6, wordBreak: 'break-all', opacity: .75 } }, notice.path),
        el('div', { style: { marginTop: 8, opacity: .75 } }, 'Sidebar 原有预览不受影响。'),
        el('div', { style: { display: 'flex', gap: 8, marginTop: 12 } },
          state.openNative && notice.retryOperations?.length ? el('button', { type: 'button', style: S.btn, disabled: notice.busy,
            onClick: () => { void requestNativeOpen(notice.path, notice.id, notice.retryOperations); },
          }, notice.busy ? '请求中…' : notice.retryLabel) : null,
          el('button', { type: 'button', style: S.btn, onClick: () => {
            dismissNativeNotice(notice.id);
          } }, notice.busy ? '关闭' : '关闭（' + remaining + 's）')));
    }
    function installNativeOpening(ctx) {
      nativeDisposed = false;
      publishNative({ openNative: false, saving: false, message: '', error: '', notice: null });
      const wrappers = new Map();
      // Current DSH exposes the original registration through entries(). Keep
      // its children, stores and renderer authorization intact; wrap only Comp.
      // This is version-dependent: unknown ChatView shapes fail closed.
      function reconcile() {
        const entries = ctx.slots.entries('conversation.view');
        for (const [entry, record] of wrappers) {
          if (entries.includes(entry)) continue;
          if (entry.component === record.wrapper) entry.component = record.original;
          wrappers.delete(entry);
        }
        for (const entry of entries) {
          if (entry.options?.id !== 'chat' || wrappers.has(entry)) continue;
          const Original = entry.component;
          if (typeof Original !== 'function' || Original.name !== 'ChatView') continue;
          function NativeOpenChat(props) {
            const openFile = React.useCallback((target, options) => {
              const nativePath = nativePathOf(target, options);
              if (!nativeDisposed && nativeSnapshot.openNative && nativePath !== null) void requestNativeOpen(nativePath);
              return props.openFile(target, options);
            }, [props.openFile]);
            return el(Original, { ...props, openFile });
          }
          entry.component = NativeOpenChat;
          wrappers.set(entry, { original: Original, wrapper: NativeOpenChat });
        }
        const compatibility = wrappers.size ? '' : '当前聊天组件未匹配，系统双开未接入；请复核 DSH 版本。';
        if (compatibility !== nativeSnapshot.compatibility) publishNative({ compatibility });
      }
      const unsubscribe = ctx.slots.subscribe('conversation.view', reconcile);
      reconcile();
      void loadNativeSettings();
      return () => {
        nativeDisposed = true;
        ++nativeRevision;
        ++nativeNoticeSequence;
        unsubscribe();
        for (const [entry, record] of wrappers) {
          if (entry.component === record.wrapper) entry.component = record.original;
        }
        wrappers.clear();
      };
    }


    /* ================= 5. 命令执行（visible-shell 卡片） ================= */
    function VisibleShellCard() {
      const [state, setState] = useState({
        visible: true,
        serviceWindow: true,
        shutdownOnTurnEnd: true,
        console: { enabled: true, push: true },
      });
      const [saving, setSaving] = useState('');
      const [message, setMessage] = useState('');
      const [tone, setTone] = useState('note');
      const [runs, setRuns] = useState([]);

      function adopt(data) {
        setState({
          visible: data.visible !== false,
          serviceWindow: data.serviceWindow !== false,
          shutdownOnTurnEnd: data.shutdownOnTurnEnd !== false,
          console: {
            enabled: !(data.console && data.console.enabled === false),
            push: !(data.console && data.console.push === false),
          },
        });
      }

      async function load() {
        try {
          const res = await fetch('/visible-shell/api/state', { cache: 'no-store' });
          const data = await res.json();
          if (!data.ok) throw new Error(data.error || '读取失败');
          adopt(data);
        } catch (error) {
          setTone('warn');
          setMessage('读取失败：' + String(error && error.message ? error.message : error));
        }
      }

      async function loadRuns() {
        try {
          const res = await fetch('/visible-shell/api/runs', { cache: 'no-store' });
          const data = await res.json();
          if (data.ok) setRuns(Array.isArray(data.runs) ? data.runs : []);
        } catch { /* 状态徽标读不到不影响开关 */ }
      }

      useEffect(() => {
        let disposed = false;
        void load();
        void loadRuns();
        const timer = setInterval(() => {
          if (disposed) return;
          if (typeof document !== 'undefined' && document.hidden) return;
          void loadRuns();
        }, 5000);
        return () => { disposed = true; clearInterval(timer); };
      }, []);

      async function persist(patch, key) {
        setSaving(key);
        setMessage('');
        try {
          const res = await fetch('/visible-shell/api/set', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(patch),
          });
          const data = await res.json();
          if (!data.ok) throw new Error(data.error || '保存失败');
          adopt(data);
          setTone('ok');
          setMessage('已保存，即时生效，无需重启。');
        } catch (error) {
          setTone('warn');
          setMessage('保存失败：' + String(error && error.message ? error.message : error));
          void load();
        } finally {
          setSaving('');
        }
      }

      const running = runs.filter(run => run.status === 'running');

      function block(label, desc, checked, onToggle, key) {
        return [
          el('div', { style: { ...S.head, marginTop: 14 } },
            el('div', { style: S.title }, label),
            el(Switch, {
              checked,
              disabled: Boolean(saving),
              label,
              onChange: event => { void onToggle(event.target.checked); },
            })),
          el('div', { style: S.desc }, desc),
        ];
      }

      return el('div', { style: S.card },
        el('div', { style: S.title }, '命令执行'),
        ...block('命令窗口',
          '开启后，DSH 执行每条命令都会弹出一个真实的终端窗口，命令跑完窗口自动关闭，输出经日志回传对话；关闭后恢复隐藏执行（与官方内置一致）。开关由 visible-shell 插件提供，读写它的 state.json，即时生效、不重启。',
          state.visible, next => persist({ visible: next }, 'visible'), 'visible'),
        ...block('服务窗口',
          '带 run_in_background 的命令（ComfyUI、codex CLI、任何常驻服务）窗口保留到对话结束；由 WMI 拉起，服务常驻也不会把工具调用吊死。',
          state.serviceWindow, next => persist({ serviceWindow: next }, 'serviceWindow'), 'serviceWindow'),
        ...block('对话结束自动关服务',
          '一轮对话结束时关掉本会话启动的全部服务进程，释放显存与后台占用。只关本会话的，不影响别的对话。',
          state.shutdownOnTurnEnd, next => persist({ shutdownOnTurnEnd: next }, 'shutdownOnTurnEnd'), 'shutdownOnTurnEnd'),
        ...block('总控台',
          '新对话自动打开一个命令总控台窗口，实时列出每条命令的开始时间、耗时与结果；对话结束时渲染成 PNG。',
          state.console.enabled, next => persist({ console: { enabled: next } }, 'console'), 'console'),
        el('div', { style: { ...S.desc, marginTop: 4 } },
          el('label', { style: { display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' } },
            el('input', {
              type: 'checkbox',
              checked: state.console.push,
              disabled: !state.console.enabled || Boolean(saving),
              onChange: event => { void persist({ console: { push: event.target.checked } }, 'push'); },
            }),
            '对话结束时把总控台截图连同结论推送到企业微信（由 wecom-notify 执行）')),
        el('div', { style: S.status }, '当前：' + (state.visible ? '每条命令弹窗' : '隐藏执行')
          + ' · 服务窗口' + (state.serviceWindow ? '开' : '关')
          + ' · 对话结束' + (state.shutdownOnTurnEnd ? '关服务' : '不关')
          + ' · 总控台' + (state.console.enabled ? '开' : '关')
          + (state.console.push ? '（含推送）' : '')
          + (saving ? ' · 保存中…' : '')),
        running.length > 0
          ? el('div', { style: S.note }, '运行中：' + running.map(run => (run.title || run.runId) + '（pid ' + run.pid + '）').join('、'))
          : null,
        message ? el('div', { style: tone === 'warn' ? S.warn : tone === 'ok' ? S.ok : S.note }, message) : null);
    }

    /** 设置页卡片：左下角余额徽标的开关与现状 */
    /* ================= 6. 余额：设置卡片 ================= */
    function BalanceCard() {
      const store = useBalance();
      const [busy, setBusy] = useState(false);
      const [refreshing, setRefreshing] = useState(false);
      const [intervalInput, setIntervalInput] = useState(String(store.intervalMinutes || 1));
      const [intervalMsg, setIntervalMsg] = useState('');
      const [intervalTone, setIntervalTone] = useState('note');
      const data = store.data;

      useEffect(() => {
        setIntervalInput(String(store.intervalMinutes || 1));
      }, [store.intervalMinutes]);

      async function onToggle(next) {
        setBusy(true);
        await saveBalanceBadge(next);
        setBusy(false);
      }
      async function refreshNow() {
        setRefreshing(true);
        await refreshBalance(true);
        setRefreshing(false);
      }
      async function onSaveInterval() {
        const result = await saveBalanceInterval(intervalInput);
        if (result.ok) {
          setIntervalInput(String(result.minutes));
          setIntervalMsg('已保存：每 ' + result.minutes + ' 分钟刷新，立即生效，无需重启。');
          setIntervalTone('ok');
        } else {
          setIntervalMsg('保存失败：' + result.error);
          setIntervalTone('warn');
        }
      }

      return el('div', { style: S.card },
        el('div', { style: S.head },
          el('div', { style: S.title }, '左下角余额徽标'),
          el(Switch, {
            checked: store.enabled,
            disabled: busy,
            label: '左下角余额徽标',
            onChange: (event) => { void onToggle(event.target.checked); },
          })),
        el('div', { style: S.desc }, '开启后，在侧边栏左下角、AGENTS.md 入口下方常驻显示账号余额与峰谷档位；窗口重新变为可见时立即刷新一次。关掉后停止全部请求，不残留后台轮询。数据源与手动排查的 balance.ps1 -Json 完全一致。'),
        el('div', { style: S.status }, '当前：' + (!store.enabled ? '已关闭（停止轮询）'
          : data ? (String(data.text || '') + ' ' + String(data.tierText || '') + ' · 更新于 ' + String(data.checkedAt || '—'))
            : '尚未取到（等待首次刷新）')),
        store.error ? el('div', { style: S.warn }, '取数失败：' + store.error) : null,
        el('div', { style: S.note }, '颜色口径：绿色＝正常（低谷价），红色＝异常或高峰价，灰色＝尚未取到。'),
        el('div', { style: { display: 'flex', gap: 8, marginTop: 12, alignItems: 'center', flexWrap: 'wrap' } },
          el('span', { style: { fontSize: 12, opacity: 0.7 } }, '轮询间隔（分钟，1–60）'),
          el('input', {
            type: 'number', min: 1, max: 60, value: intervalInput,
            onChange: (event) => setIntervalInput(event.target.value),
            style: { width: 80, padding: '5px 8px', borderRadius: 8, border: '1px solid rgba(128,128,128,0.35)', background: 'transparent', color: 'inherit', fontSize: 13 },
          }),
          el('button', { style: S.btn, disabled: busy, onClick: () => { void onSaveInterval(); } }, '保存间隔'),
          el('button', {
            style: S.btn,
            disabled: refreshing,
            onClick: () => { void refreshNow(); },
          }, refreshing ? '刷新中…' : '立即刷新')),
        intervalMsg ? el('div', { style: intervalTone === 'warn' ? S.warn : S.ok }, intervalMsg) : null,
        el('div', { style: S.mono }, '当前间隔：每 ' + String(store.intervalMinutes || 1) + ' 分钟（默认 1 分钟；1 分钟约 1440 次/天）'));
    }

    /* ================= 7. 设置页装配 ================= */
    function LqSection() {
      const native = useNativeState();
      const forceStop = useForceStopSetting();
      const [forceStopMessage, setForceStopMessage] = useState('');
      const [patchPath, setPatchPath] = useState('');
      const [hidden, setHidden] = useState(false);
      const [saving, setSaving] = useState(false);
      const [message, setMessage] = useState('');
      const [tone, setTone] = useState('note');

      // 名单编辑：'' = 没在输入；'folder' / 'program' = 哪个名单正在加一个格。
      const [extEditing, setExtEditing] = useState('');
      const [extDraft, setExtDraft] = useState({ folder: '', program: '' });
      const extCancelRef = React.useRef(false);

      /* ---- 列表 / 二级页 ---- */
      const [detail, setDetail] = useState('');
      const [cookie, setCookie] = useState(null);
      const [listMessage, setListMessage] = useState('');
      const [updateBlock, setUpdateBlock] = useState({ enabled: false, exists: true, path: '', busy: false, message: '' });
      // 「Python 通道」：开 = 挂 python + 拦 pwsh + 往 AGENTS.md 注入说明；关 = 全部撤回。拨动即时生效。
      const [pythonTool, setPythonTool] = useState({ enabled: true, mounted: false, blocked: false, notes: false, busy: false, message: '', interpreter: '' });
      // 「记忆开关」：历史对话索引的自动重建。改动即时生效，不触发重启。
      const [memory, setMemory] = useState({
        enabled: true, delay: 15, script: '', scriptExists: true, log: [], busy: false, message: '',
      });
      // 「命令执行」总开关：聚合 visible-shell 的 4 个开关，细节仍在二级页里单独调。
      const [shell, setShell] = useState({
        visible: true, serviceWindow: true, shutdownOnTurnEnd: true,
        console: { enabled: true, push: true }, loaded: false, busy: false,
      });

      const balanceStore = useBalance();

      /* 二级页按 Esc 返回列表 */
      useEffect(() => {
        if (!detail) return undefined;
        function onKey(event) {
          if (event.key === 'Escape') { event.preventDefault(); setDetail(''); void load(); }
        }
        document.addEventListener('keydown', onKey, true);
        return () => document.removeEventListener('keydown', onKey, true);
      }, [detail]);

      /** visible-shell 的状态归一化：缺字段按“开”处理，和它自己的默认值一致 */
      function adoptShellState(data) {
        const consoleBlock = data.console && typeof data.console === 'object' ? data.console : {};
        return {
          visible: data.visible !== false,
          serviceWindow: data.serviceWindow !== false,
          shutdownOnTurnEnd: data.shutdownOnTurnEnd !== false,
          console: { enabled: consoleBlock.enabled !== false, push: consoleBlock.push !== false },
        };
      }

      function listOf(which) {
        return which === 'folder' ? (native.folderOnlyExts || []) : (native.programOnlyExts || []);
      }
      function beginExtEdit(which) {
        if (native.savingExts || extEditing === which) return;
        // 切到另一个名单时，先把正在输入的那个提交掉，避免内容被吞。
        if (extEditing) void commitExtEdit(extEditing);
        extCancelRef.current = false;
        setExtDraft(prev => ({ ...prev, [which]: '' }));
        setExtEditing(which);
      }
      async function commitExtEdit(which) {
        if (extCancelRef.current) { extCancelRef.current = false; return; }
        const raw = extDraft[which];
        setExtEditing('');
        setExtDraft(prev => ({ ...prev, [which]: '' }));
        const added = parseExtInput(raw);
        if (!added.length) return;
        const merged = Array.from(new Set([...listOf(which), ...added]));
        if (which === 'folder') await saveExtLists(merged, native.programOnlyExts || []);
        else await saveExtLists(native.folderOnlyExts || [], merged);
      }
      function removeExt(which, ext) {
        if (native.savingExts) return;
        const rest = listOf(which).filter(item => item !== ext);
        if (which === 'folder') void saveExtLists(rest, native.programOnlyExts || []);
        else void saveExtLists(native.folderOnlyExts || [], rest);
      }
      function renderExtRow(which, label) {
        const list = listOf(which);
        const editing = extEditing === which;
        const draft = extDraft[which];
        return el('div', { style: S.extRow },
          el('span', { style: S.extLabel }, label),
          el('div', { style: S.chipBox },
            list.map(ext => el('span', { key: ext, style: S.chip },
              el('span', null, ext),
              el('button', {
                type: 'button', style: S.chipX, title: '移除 .' + ext, disabled: native.savingExts,
                onClick: () => removeExt(which, ext),
              }, '×'))),
            editing
              ? el('input', {
                type: 'text', autoFocus: true, value: draft, style: S.chipInput, placeholder: 'apk',
                disabled: native.savingExts,
                onChange: event => setExtDraft(prev => ({ ...prev, [which]: event.target.value })),
                // 点空白处 / 回车即保存；Esc 取消这一格。
                onBlur: () => { void commitExtEdit(which); },
                onKeyDown: event => {
                  if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur(); }
                  else if (event.key === 'Escape') {
                    event.preventDefault();
                    extCancelRef.current = true;
                    setExtDraft(prev => ({ ...prev, [which]: '' }));
                    setExtEditing('');
                  }
                },
              })
              : el('button', {
                type: 'button', style: S.chipAdd, title: '添加扩展名', disabled: native.savingExts,
                onClick: () => beginExtEdit(which),
              }, '＋')));
      }


      useEffect(() => { void load(); }, []);

      async function load() {
        try {
          const res = await fetch(API + '/state', { cache: 'no-store' });
          const data = await res.json();
          if (!data.ok) throw new Error(data.error || '读取失败');
          setHidden(!data.enabled);
          setPatchPath(data.patchPath || '');
          setCookie({
            enabled: data.cookieAutoClean !== false,
            min: Number.isFinite(Number(data.cookieCleanMin)) ? Number(data.cookieCleanMin) : 30,
            keep: Number.isFinite(Number(data.cookieKeep)) ? Number(data.cookieKeep) : 2,
          });
          setUpdateBlock(current => ({
            ...current,
            enabled: data.blockUpdate === true,
            exists: data.updateYmlExists !== false,
            path: data.updateYmlPath || '',
          }));
          setPythonTool(current => ({
            ...current,
            enabled: data.pythonToolEnabled !== false,
            mounted: data.pythonTool === true,
            blocked: data.pwshBlocked === true,
            notes: data.agentNotes === true,
            interpreter: data.pythonInterpreter || '',
          }));
          setMemory(current => ({
            ...current,
            enabled: data.sessionIndexAuto !== false,
            delay: Number.isFinite(Number(data.sessionIndexDelay)) ? Number(data.sessionIndexDelay) : 15,
            script: data.sessionIndexScript || '',
            scriptExists: data.sessionIndexScriptExists !== false,
            log: Array.isArray(data.memoryLog) ? data.memoryLog : [],
          }));
          // 外层「命令执行」行要显示汇总状态：这里顺带读一次 visible-shell。
          try {
            const shellRes = await fetch('/visible-shell/api/state', { cache: 'no-store' });
            const shellData = await shellRes.json();
            if (shellRes.ok && shellData && shellData.ok) {
              setShell(current => ({ ...current, ...adoptShellState(shellData), loaded: true }));
            }
          } catch { /* visible-shell 没装 / 没开：总开关显示“未连接”，不影响其它开关 */ }
        } catch (error) {
          setMessage('读取失败：' + String(error && error.message ? error.message : error));
          setTone('warn');
        }
      }

      /** 拨动开关即视为同意重启：写入成功后直接自动重启，不再弹二次确认 */
      async function persist(nextHidden) {
        setSaving(true);
        setMessage('');
        try {
          const res = await fetch(API + '/set', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ enabled: !nextHidden }),
          });
          const data = await res.json();
          if (!data.ok) throw new Error(data.error || '保存失败');
          setHidden(!data.enabled);
          if (data.changed) {
            await restartAt('api');
            return;
          }
          setMessage('没有变化，无需重启。');
          setTone('note');
          setSaving(false);
        } catch (error) {
          setHidden(!nextHidden);
          setMessage('保存失败：' + String(error && error.message ? error.message : error));
          setTone('warn');
          setSaving(false);
        }
      }

      function onToggle(event) {
        const next = event.target.checked;
        setHidden(next);
        void persist(next);
      }

      async function postJson(path, body) {
        const res = await fetch(API + path, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        const data = await res.json();
        if (!data || !data.ok) throw new Error((data && data.error) || ('HTTP ' + res.status));
        return data;
      }

      async function saveCookieToggle(next) {
        setListMessage('');
        setCookie(current => (current ? { ...current, enabled: next } : { enabled: next, min: 30, keep: 2 }));
        try {
          const data = await postJson('/cookie-clean', { enabled: next });
          setCookie({
            enabled: data.cookieAutoClean !== false,
            min: Number(data.cookieCleanMin),
            keep: Number(data.cookieKeep),
          });
        } catch (error) {
          setListMessage('Cookie 设置保存失败：' + String(error && error.message ? error.message : error));
          await load();
        }
      }

      /** 屏蔽版本更新：挪走/放回安装目录的更新源配置文件，即时生效、不触发重启 */
      async function saveUpdateBlock(next) {
        setUpdateBlock(current => ({ ...current, busy: true, message: '' }));
        setListMessage('');
        try {
          const data = await postJson('/update-block', { enabled: next });
          setUpdateBlock({
            enabled: data.blockUpdate === true,
            exists: data.updateYmlExists !== false,
            path: data.updateYmlPath || '',
            busy: false,
            message: next
              ? '已屏蔽：之后的自动更新检查会静默失败，手动「检查更新」会提示失败。'
              : '已恢复：之后的自动检查按正常流程进行。',
          });
        } catch (error) {
          setUpdateBlock(current => ({
            ...current,
            busy: false,
            message: '保存失败：' + String(error && error.message ? error.message : error),
          }));
          await load();
        }
      }

      /** Python 通道：开 = 挂 python + 拦 pwsh，关 = 拆拦截 + 注销 python。拨动即时生效、不重启 */
      async function savePythonTool(next) {
        setPythonTool(current => ({ ...current, busy: true, message: '' }));
        setListMessage('');
        try {
          const data = await postJson('/python-tool', { enabled: next });
          const mounted = data.pythonTool === true;
          const blocked = data.pwshBlocked === true;
          const notes = data.agentNotes === true;
          setPythonTool({
            enabled: data.pythonToolEnabled !== false,
            mounted,
            blocked,
            notes,
            busy: false,
            interpreter: data.pythonInterpreter || '',
            message: mounted
              ? '已切到 python 通道：python 工具已挂上，pwsh 调用会被工具守卫直接拒绝，并把「用 python」的说明写进 AGENTS.md（下一轮就生效）。'
              : '已切回 pwsh 通道：拦截锁已拆除，pwsh 立即恢复可用，python 工具已注销，AGENTS.md 里的说明也一并撤掉。',
          });
        } catch (error) {
          setPythonTool(current => ({
            ...current,
            busy: false,
            message: '保存失败：' + String(error && error.message ? error.message : error),
          }));
          await load();
        }
      }

      /** 记忆开关：只管历史对话索引的自动重建，即时生效、不触发重启 */
      async function saveMemory(patch) {
        setMemory(current => ({ ...current, busy: true, message: '' }));
        setListMessage('');
        try {
          const data = await postJson('/session-index', patch);
          const wantedRun = patch.run === true;
          const enabled = data.sessionIndexAuto !== false;
          const delay = Number.isFinite(Number(data.sessionIndexDelay)) ? Number(data.sessionIndexDelay) : 15;
          let message;
          if (wantedRun) {
            message = data.run && data.run.ok
              ? '已经重建完成，打开 memory\\会话索引.html 就能看到最新的。'
              : '重建失败：' + ((data.run && (data.run.error || (data.run.skipped ? '找不到重建脚本' : ''))) || '未知原因');
          } else if (enabled) {
            message = '已开启：下次 DSH 启动约 ' + delay + ' 秒后会自动重建。';
          } else {
            message = '已关闭：以后启动不再自动重建，但已有的索引文件仍然能打开。';
          }
          setMemory({
            enabled,
            delay,
            script: data.sessionIndexScript || '',
            scriptExists: data.sessionIndexScriptExists !== false,
            log: Array.isArray(data.memoryLog) ? data.memoryLog : [],
            busy: false,
            message,
          });
        } catch (error) {
          setMemory(current => ({
            ...current,
            busy: false,
            message: '保存失败：' + String(error && error.message ? error.message : error),
          }));
          await load();
        }
      }

      /** 「命令执行」总开关：一次改 visible / serviceWindow / shutdownOnTurnEnd / console.enabled 四项 */
      async function saveShellAll(next) {
        setListMessage('');
        setShell(current => ({ ...current, busy: true }));
        try {
          const res = await fetch('/visible-shell/api/set', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              visible: next,
              serviceWindow: next,
              shutdownOnTurnEnd: next,
              console: { enabled: next },
            }),
          });
          const data = await res.json();
          if (!data || !data.ok) throw new Error((data && data.error) || ('HTTP ' + res.status));
          setShell({ ...adoptShellState(data), loaded: true, busy: false });
        } catch (error) {
          setListMessage('命令执行开关保存失败：' + String(error && error.message ? error.message : error));
          setShell(current => ({ ...current, busy: false }));
          void load();
        }
      }

      /** 重启状态显示在 API 通道卡片上 */
      async function restartAt(which) {
        const setS = setSaving;
        const setM = setMessage;
        const setT = setTone;
        setS(true);
        setM('正在重启，页面稍后会断开…');
        setT('note');
        try {
          await fetch(API + '/restart', { method: 'POST' });
        } catch (error) {
          setM('重启请求失败：' + String(error && error.message ? error.message : error));
          setT('warn');
          setS(false);
        }
      }

      /* ---------- 首页列表 ---------- */

      function balanceHint() {
        if (!balanceStore.enabled) return '已关闭';
        const data = balanceStore.data;
        return data && data.text ? String(data.text) : '等待刷新';
      }

      /** 「命令执行」4 个开关的汇总：全开 / 全关 / N 个开着 */
      const shellOnCount = [shell.visible, shell.serviceWindow, shell.shutdownOnTurnEnd, shell.console.enabled].filter(Boolean).length;
      function shellHint() {
        if (shell.busy) return '保存中…';
        if (!shell.loaded) return '未连接';
        if (shellOnCount === 4) return '全开';
        if (shellOnCount === 0) return '全关';
        return shellOnCount + ' 个开着';
      }

      function row(index, opts) {
        const clickable = Boolean(opts.target);
        return el('div', {
          key: opts.name,
          role: clickable ? 'button' : undefined,
          tabIndex: clickable ? 0 : undefined,
          style: { ...S.listRow, borderTop: index ? '1px solid ' + V.bd : 'none' },
          onClick: clickable ? () => setDetail(opts.target) : undefined,
          onKeyDown: clickable ? event => {
            if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); setDetail(opts.target); }
          } : undefined,
        },
          el('span', { style: S.rowName }, opts.name),
          clickable ? el('span', { style: S.rowChev }, '›') : null,
          el('span', { style: S.rowSpacer }),
          opts.hint ? el('span', { style: S.rowHint }, opts.hint) : null,
          opts.onToggle
            ? el('span', { style: { display: 'inline-flex' }, onClick: event => event.stopPropagation() },
              el(Switch, {
                checked: Boolean(opts.checked),
                disabled: Boolean(opts.disabled),
                label: opts.name,
                onChange: event => {
                  event.stopPropagation();
                  opts.onToggle(event.target.checked);
                },
              }))
            : null);
      }

      /** 一行组：返回行数组，startIndex 是它在整张卡片里的全局序号（决定要不要画上边线） */
      function group(items, startIndex) {
        return items.map((item, i) => row(startIndex + i, item));
      }

      function renderList() {
        return el('div', { style: S.page },
          el('div', { style: S.listGroup },
            group([
            {
              name: '隐藏 API',
              hint: hidden ? '已隐藏' : '显示中',
              checked: hidden,
              disabled: saving,
              target: 'hidden',
              onToggle: next => { setHidden(next); void persist(next); },
            },
          ], 0),
          group([
            {
              name: '打开资源管理器和程序',
              hint: (native.folderOnlyExts || []).length + ' + ' + (native.programOnlyExts || []).length + ' 个扩展名',
              checked: native.openNative,
              disabled: native.saving,
              target: 'native',
              onToggle: next => { void saveNativeSettings(next); },
            },
            {
              name: '强制终止当前任务',
              checked: forceStop.enabled,
              target: 'force',
              onToggle: next => {
                setForceStopMessage('');
                void saveForceStopSetting(next).then(problem => {
                  setListMessage(problem ? '强制终止开关保存失败：' + problem : '');
                });
              },
            },
            {
              name: '自动清理旧认证 Cookie',
              hint: cookie ? '超 ' + cookie.min + ' 条保留 ' + cookie.keep : '',
              checked: cookie ? cookie.enabled : false,
              target: 'cookie',
              onToggle: next => { void saveCookieToggle(next); },
            },
            {
              name: '屏蔽版本更新',
              hint: updateBlock.enabled ? '已屏蔽' : '正常检查',
              checked: updateBlock.enabled,
              disabled: updateBlock.busy,
              target: 'update',
              onToggle: next => { void saveUpdateBlock(next); },
            },
            {
              name: 'Python 通道',
              hint: pythonTool.mounted ? 'python（pwsh 已拦）' : 'pwsh',
              checked: pythonTool.mounted,
              disabled: pythonTool.busy,
              target: 'python',
              onToggle: next => { void savePythonTool(next); },
            },
            {
              name: '记忆开关',
              hint: memory.enabled ? '启动后 ' + memory.delay + ' 秒重建' : '已关闭',
              checked: memory.enabled,
              disabled: memory.busy,
              target: 'memory',
              onToggle: next => { void saveMemory({ enabled: next }); },
            },
            {
              name: '命令执行',
              hint: shellHint(),
              checked: shellOnCount === 4,
              disabled: shell.busy,
              target: 'shell',
              onToggle: next => { void saveShellAll(next); },
            },
          ], 1),
          group([
            {
              name: '余额显示',
              hint: balanceHint(),
              checked: Boolean(balanceStore.enabled),
              target: 'balance',
              onToggle: next => { void saveBalanceBadge(next); },
            },
          ], 6)),
          listMessage ? el('div', { style: S.warn }, listMessage) : null);
      }

      /* ---------- 二级页 ---------- */

      function detailBack() {
        return el('div', { style: S.detailHead },
          el('button', {
            type: 'button',
            style: S.backBtn,
            onClick: () => { setDetail(''); void load(); },
          },
            el('span', { style: { fontSize: 15, lineHeight: 1, marginRight: 5 } }, '‹'),
            'LQ配置'));
      }



      function detailHiddenCard() {
        return el('div', { style: S.card },
          el('div', { style: S.head },
            el('div', { style: S.title }, '隐藏 API'),
            el(Switch, { checked: hidden, disabled: saving, label: '隐藏 API', onChange: onToggle })),
          el('div', { style: S.desc }, '开启后，设置里的「DeepSeek」卡片和模型选择器里的「DeepSeek」分组都会消失；DeepSeek 账号通道不受影响。改动写进 profile 补丁，拨动开关即自动重启生效。'),
          el('div', { style: S.status }, '当前：' + (hidden ? '已隐藏' : '显示中') + (saving ? ' · 处理中…' : '')),
          message ? el('div', { style: tone === 'warn' ? S.warn : tone === 'ok' ? S.ok : S.note }, message) : null,
          patchPath ? el('div', { style: S.mono }, '补丁：' + patchPath) : null);
      }

      function detailNativeCard() {
        return el('div', { style: S.card },
          el('div', { style: S.head },
            el('div', { style: S.title }, '打开资源管理器和程序'),
            el(Switch, {
              checked: native.openNative, disabled: native.saving, label: '打开资源管理器和程序',
              onChange: event => { void saveNativeSettings(event.target.checked); },
            })),
          el('div', { style: S.desc }, '开启后，点击聊天里的本地绝对路径链接，会保留 Sidebar 原有预览，再按下面的名单请求系统打开该路径。行号链接、相对路径和网页链接保持原有行为。'),
          el('div', { style: S.desc }, '名单外的文件默认「程序打开 + 文件夹定位」两路都做；点「＋」把扩展名加进名单，就固定只走那一路。同一个扩展名只能出现在一边。'),
          renderExtRow('folder', '只开文件夹：'),
          el('div', { style: S.note }, '例如 apk：资源管理器定位并选中该文件，绝不调用默认程序，模拟器不会被拉起。点 × 移除；「＋」输入后点空白处或回车即保存，Esc 取消。'),
          renderExtRow('program', '只开程序：'),
          el('div', { style: S.note }, '例如 exe：只启动程序，不再弹资源管理器定位。这一排清空后，这些文件会恢复两路都做（多点一个窗口）。每边最多 ' + NATIVE_EXT_MAX + ' 项。'),
          (native.programOnlyExts || []).length === 0
            ? el('div', { style: S.warn }, '「只开程序」名单是空的：exe 等会恢复两路都做，启动程序时会多弹一个资源管理器窗口。')
            : null,
          el('div', { style: S.status }, '当前：' + (native.openNative ? '已开启' : '未开启')
            + ' · 只开文件夹 ' + (native.folderOnlyExts || []).length + ' 项'
            + ' · 只开程序 ' + (native.programOnlyExts || []).length + ' 项'
            + (native.saving || native.savingExts ? ' · 保存中…' : '')
            + ' · 保存即时生效'),
          native.message ? el('div', { style: S.note }, native.message) : null,
          native.error ? el('div', { style: S.warn }, native.error) : null,
          native.compatibility ? el('div', { style: S.warn }, native.compatibility) : null);
      }

      function detailForceCard() {
        return el('div', { style: S.card },
          el('div', { style: S.head },
            el('div', { style: S.title }, '强制终止当前任务'),
            el(Switch, {
              checked: forceStop.enabled,
              label: '强制终止当前任务',
              onChange: event => {
                const next = event.target.checked;
                setForceStopMessage('');
                void saveForceStopSetting(next).then(problem => setForceStopMessage(problem ? '保存失败：' + problem : '已保存，即时生效。'));
              },
            })),
          el('div', { style: S.desc }, '开启后，对话输入框下方的状态栏多一条「运行时长 + 强制终止」：运行时长按本轮 turn 的真实起点计时（刷新页面不跳表）；点一下「强制终止」立即触发（没有二次确认，误点就会中断本轮并丢弃未完成的输出），会先发官方中止信号，再清理该会话的后台任务、终端进程和子代理，用来对付「暂停按了没反应」的卡住。点完若 8 秒内还在跑，状态栏会多出「仍在运行 · 重启 DSH」——那是最后兜底，单击即重启，会连同其它会话一起重启、页面断开几秒。关闭后这条状态栏完全不显示。'),
          el('div', { style: S.status }, '当前：' + (forceStop.enabled ? '已开启' : '未开启') + ' · 保存即时生效'),
          forceStopMessage ? el('div', { style: S.note }, forceStopMessage) : null);
      }

      function detailPythonCard() {
        return el('div', { style: S.card },
          el('div', { style: S.head },
            el('div', { style: S.title }, 'Python 通道（替代 pwsh）'),
            el(Switch, {
              checked: pythonTool.mounted,
              disabled: pythonTool.busy,
              label: 'Python 通道',
              onChange: event => { void savePythonTool(event.target.checked); },
            })),
          el('div', { style: S.desc }, '给模型换一条不经过 PowerShell 的执行通道：直接 spawn 本机自带的 CPython 跑代码；需要 git / pnpm / 构建时，在 python 里用 subprocess 调外部程序。两个方向都是即时生效、不用重启。'),
          el('div', { style: S.desc }, '开：挂上 python 工具，同时给 pwsh 加一道工具守卫 —— 模型仍看得见 pwsh，但每次调用都会被直接拒绝，并被告知改用 python。'),
          el('div', { style: S.desc }, '关：拆掉守卫（pwsh 立刻恢复可用），并注销 python 工具，回到原始状态。'),
          el('div', { style: S.desc }, '另外，开启时会在 ~/.dsh/AGENTS.md 末尾注入一段「执行通道：请用 python」的说明（带标记，只动自己那一段），关闭时整段删除。这样模型第一轮就知道该用 python，而不用先撞一次墙。'),
          el('div', { style: S.warn }, '为什么不像以前那样直接停用 pwsh 插件行：那样会把工具从注册表摘掉，历史会话恢复时报 “tool-pwsh … waiting for shell”，表现就是禁用后发不出消息。守卫方案不动注册表，老会话照常恢复。'),
          el('div', { style: S.status }, '当前：' + (pythonTool.mounted ? 'python 通道' : 'pwsh 通道')
            + (pythonTool.blocked ? ' · pwsh 已拦' : ' · pwsh 未拦')
            + (pythonTool.notes ? ' · AGENTS.md 已注入' : ' · AGENTS.md 未注入')
            + (pythonTool.busy ? ' · 处理中…' : '')
            + ' · 保存即时生效'),
          pythonTool.interpreter ? el('div', { style: S.mono }, '解释器：' + pythonTool.interpreter) : null,
          pythonTool.message ? el('div', { style: S.note }, pythonTool.message) : null,
          el('div', { style: S.note }, '注意：python 工具由宿主进程直接 spawn，不走 dsh 的文件沙箱；当前 danger-full-access 下没有差别，切到 workspace-write 时要留意。'));
      }

      function detailUpdateCard() {
        return el('div', { style: S.card },
          el('div', { style: S.head },
            el('div', { style: S.title }, '屏蔽版本更新'),
            el(Switch, {
              checked: updateBlock.enabled,
              disabled: updateBlock.busy,
              label: '屏蔽版本更新',
              onChange: event => { void saveUpdateBlock(event.target.checked); },
            })),
          el('div', { style: S.desc }, '开启后，每次启动和电脑从睡眠唤醒时的自动更新检查都会静默失败：不弹「有新版本」、不下载、不安装。原理是把安装目录里的更新源配置文件 resources/app-update.yml 整份挪到插件目录保管，关闭开关即原样放回；改动即时生效，不需要重启。'),
          el('div', { style: S.desc }, '副作用：手动点菜单里的「检查更新」会提示检查失败——这正好说明屏蔽生效了。'),
          el('div', { style: S.warn }, '这个开关管不到官方服务端强推的「强制更新」弹窗：那套策略由服务器决定，本地没有开关。'),
          el('div', { style: S.status }, '当前：' + (updateBlock.enabled ? '已屏蔽（更新源文件已移走）' : '未屏蔽（正常检查）')
            + (updateBlock.exists ? '' : ' · 未找到更新源文件（可能是免安装版）')),
          updateBlock.message ? el('div', { style: S.note }, updateBlock.message) : null,
          updateBlock.path ? el('div', { style: S.mono }, '配置文件：' + updateBlock.path) : null);
      }

      function detailMemoryCard() {
        const last = memory.log.length ? memory.log[memory.log.length - 1] : '';
        return el('div', { style: S.card },
          el('div', { style: S.head },
            el('div', { style: S.title }, '记忆开关'),
            el(Switch, {
              checked: memory.enabled,
              disabled: memory.busy,
              label: '记忆开关',
              onChange: event => { void saveMemory({ enabled: event.target.checked }); },
            })),
          el('div', { style: S.desc }, '开启后，每次 DSH 启动约 ' + memory.delay + ' 秒，会自动把历史对话重新整理成一份能搜索的索引（存在插件的 memory\\ 目录里）。索引搜的是你过去说过的每一句话，所以换个对话、隔几个月再回来，也找得到「上次那个项目做到哪了」。'),
          el('div', { style: S.desc }, '只读历史记录，不改动任何对话内容。重建一次约 2-4 秒，在后台静默跑，不影响你正在干的事；失败只记一条日志，绝不会拖慢启动。'),
          el('div', { style: S.status }, '当前：' + (memory.enabled ? '已开启 · 启动后 ' + memory.delay + ' 秒自动重建' : '已关闭 · 不会自动重建，已有索引文件仍可打开')
            + (memory.scriptExists ? '' : ' · ⚠ 找不到重建脚本')),
          memory.message ? el('div', { style: S.note }, memory.message) : null,
          el('div', { style: { marginTop: 10, marginBottom: 6 } },
            el('button', {
              type: 'button',
              style: S.chipAdd,
              disabled: memory.busy,
              onClick: () => { void saveMemory({ run: true }); },
            }, memory.busy ? '处理中…' : '立即重建一次')),
          last ? el('div', { style: S.note }, '最近一次：' + last) : el('div', { style: S.note }, '还没有运行记录。'),
          memory.script ? el('div', { style: S.mono }, '重建脚本：' + memory.script) : null);
      }

      function renderDetail() {
        const body =
          detail === 'hidden' ? detailHiddenCard()
              : detail === 'native' ? detailNativeCard()
                : detail === 'force' ? detailForceCard()
                  : detail === 'update' ? detailUpdateCard()
                  : detail === 'python' ? detailPythonCard()
                  : detail === 'memory' ? detailMemoryCard()
                  : detail === 'cookie' ? el(CookieCleanCard, {})
                    : detail === 'shell' ? el(VisibleShellCard, {})
                      : detail === 'balance' ? el(BalanceCard, {}) : null;
        return el('div', { style: S.page }, detailBack(), body);
      }

      return detail ? renderDetail() : renderList();
    }

    /* ---------------- 认证 Cookie 自动清理：开关 + 阈值 + 保留条数 ---------------- */
    /* ================= 8. 认证 Cookie：设置卡片 ================= */
    function CookieCleanCard() {
      const [state, setState] = useState({ enabled: true, keep: 2, min: 30, report: null });
      const [minInput, setMinInput] = useState('30');
      const [keepInput, setKeepInput] = useState('2');
      const [message, setMessage] = useState('');
      const [saving, setSaving] = useState(false);

      useEffect(() => {
        let alive = true;
        void fetch(API + '/state', { cache: 'no-store' })
          .then(response => response.json())
          .then(data => {
            if (!alive || !data || !data.ok) return;
            const keep = Number.isFinite(Number(data.cookieKeep)) ? Number(data.cookieKeep) : 2;
            const min = Number.isFinite(Number(data.cookieCleanMin)) ? Number(data.cookieCleanMin) : 30;
            setState({ enabled: data.cookieAutoClean !== false, keep, min, report: data.cookieCleanup || null });
            setKeepInput(String(keep));
            setMinInput(String(min));
          })
          .catch(() => {});
        return () => { alive = false; };
      }, []);

      async function save(patch) {
        setSaving(true);
        try {
          const response = await fetch(API + '/cookie-clean', {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch),
          });
          const data = await response.json();
          if (!data || !data.ok) throw new Error((data && data.error) || ('HTTP ' + response.status));
          setState(current => ({ ...current, enabled: data.cookieAutoClean !== false, keep: data.cookieKeep, min: data.cookieCleanMin, report: data.cookieCleanup || current.report }));
          setKeepInput(String(data.cookieKeep));
          setMinInput(String(data.cookieCleanMin));
          setMessage('已保存，下次关闭应用时按新设置执行。');
        } catch (error) {
          setMessage('保存失败：' + String(error && error.message ? error.message : error));
        } finally {
          setSaving(false);
        }
      }

      const report = state.report;
      const reportText = !report
        ? '还没有清理记录'
        : report.skipped === 'disabled'
          ? '上次关闭：自动清理已关闭，未执行'
          : report.skipped === 'below-min'
            ? '上次关闭：共 ' + report.found + ' 条，未超过阈值 ' + (report.min || state.min) + '，未清理'
            : report.ok
              ? '上次关闭：共 ' + report.found + ' 条，删除 ' + report.removed + ' 条，保留 ' + report.kept + ' 条'
              : '上次清理失败：' + (report.error || report.reason || '未知');

      return el('div', { style: S.card },
        el('div', { style: S.head },
          el('div', { style: S.title }, '自动清理旧认证 Cookie'),
          el(Switch, {
            checked: state.enabled,
            disabled: saving,
            label: '自动清理旧认证 Cookie',
            onChange: event => { setMessage(''); void save({ enabled: event.target.checked }); },
          })),
        el('div', { style: S.desc }, '本地认证 Cookie 的名字里带端口，而应用每次启动端口都不同，所以每次启动都会多一条；浏览器又不按端口隔离，请求时会把它们全部带上。攒到约 70 条就会顶破请求头上限，导致启动失败（Web authentication failed）。开启后，每次关闭应用都会自动删掉旧记录。'),
        el('div', { style: { display: 'flex', gap: 8, marginTop: 10, alignItems: 'center', flexWrap: 'wrap' } },
          el('span', { style: { fontSize: 12, opacity: 0.7 } }, '超过此条数才清理'),
          el('input', {
            type: 'number', value: minInput, min: 1, max: 1000,
            onChange: event => setMinInput(event.target.value),
            style: { width: 90, padding: '5px 8px', borderRadius: 8, border: '1px solid rgba(128,128,128,0.35)', background: 'transparent', color: 'inherit', fontSize: 13 },
          }),
          el('span', { style: { fontSize: 12, opacity: 0.7, marginLeft: 6 } }, '清理后保留'),
          el('input', {
            type: 'number', value: keepInput, min: 1, max: 10,
            onChange: event => setKeepInput(event.target.value),
            style: { width: 70, padding: '5px 8px', borderRadius: 8, border: '1px solid rgba(128,128,128,0.35)', background: 'transparent', color: 'inherit', fontSize: 13 },
          }),
          el('button', { style: S.btn, disabled: saving, onClick: () => { setMessage(''); void save({ min: Number(minInput), keep: Number(keepInput) }); } }, '保存')),
        el('div', { style: S.status }, reportText + (saving ? ' · 保存中…' : '') + ' · 关闭应用后执行'),
        message ? el('div', { style: S.note }, message) : null);
    }

    /* ================= 9. 侧边栏底部：AGENTS.md 入口 + 余额 ================= */
    function SidebarFooter(props) {
      const wide = props.wide !== false;
      const balance = useBalance();
      const ruleStatus = useRuleStatus();

      useEffect(() => acquireRulePolling(), []);
      const [balanceRefreshing, setBalanceRefreshing] = useState(false);
      const [restarting, setRestarting] = useState(false);

      /** 重启按钮：点下去请求的仍是那个固定 web 地址，和聊天里的链接同一条链路 */
      async function restartNow(event) {
        event.stopPropagation();
        if (restarting) return;
        setRestarting(true);
        try {
          await fetch(RESTART_URL, { mode: 'no-cors', cache: 'no-store' });
        } catch {
          // 桥没起来（端口没监听）才会走到这里；页面这时不会重启，恢复可点状态
          setRestarting(false);
        }
      }

      /** 左下角入口：直接用默认编辑器打开 AGENTS.md（没有就先建一个），改完即生效。 */
      async function openAgents() {        try {
          const response = await fetch(API + '/open-agents', { method: 'POST' });
          const data = await response.json();
          if (!data || !data.ok) throw new Error((data && data.error) || ('HTTP ' + response.status));
          publishRule({ error: '' });
          await refreshRuleStatus();
        } catch (error) {
          publishRule({ error: String(error && error.message ? error.message : error) });
        }
      }

      async function onBalanceRefresh(event) {
        event.stopPropagation();
        if (balanceRefreshing) return;
        setBalanceRefreshing(true);
        try {
          await refreshBalance(true);
          await new Promise(resolve => setTimeout(resolve, 400));
        } finally {
          setBalanceRefreshing(false);
        }
      }
      useEffect(() => {
        if (!balance.enabled) return undefined;
        return acquireBalancePolling();
      }, [balance.enabled]);

      // 左下角 AGENTS.md 入口：颜色表示规则是否已存在
      const aMode = 'AGENTS.md';
      const aColor = ruleStatus.error ? '#c0392b'
        : !ruleStatus.loaded ? 'rgba(128,128,128,0.6)'
          : ruleStatus.rules ? '#1e8449' : 'rgba(128,128,128,0.45)';
      const aHalo = ruleStatus.error || !ruleStatus.loaded ? 'none'
        : ruleStatus.rules ? '0 0 0 3px rgba(30,132,73,0.16)' : 'none';
      const aDetail = ruleStatus.error ? '点不开：' + ruleStatus.error + '（' + (ruleStatus.path || '') + '）'
        : ruleStatus.rules
          ? '点击打开 ' + (ruleStatus.path || 'AGENTS.md') + ' 直接编辑全局规则'
          : '当前还没有 ' + (ruleStatus.path || 'AGENTS.md') + '，点一下新建并打开';

      const bData = balance.data;
      const bPeak = Boolean(bData && bData.tier === 'peak');
      const bColor = balance.error ? '#c0392b' : bData ? (bPeak ? '#c0392b' : '#1e8449') : 'rgba(128,128,128,0.6)';
      const bLabel = balance.error ? '余额未知'
        : !bData ? '余额读取中…'
          : String(bData.text || '—') + ' ' + String(bData.tierText || '');
      const bDetail = '余额：' + bLabel
        + (balance.error ? '（' + balance.error + '）' : '')
        + (bData && bData.checkedAt ? '（更新于 ' + bData.checkedAt + '）' : '');

      return el('div', {
        style: {
          display: 'flex', flexDirection: 'column', alignItems: 'stretch', gap: 2,
          flex: '1 1 auto', minWidth: 0, width: wide ? '100%' : 'auto',
        },
      },
        el('div', { style: { position: 'relative' } },
          el('button', {
            type: 'button',
            title: aDetail,
            onClick: (event) => { event.stopPropagation(); void openAgents(); },
            style: {
              display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, width: '100%',
              padding: wide ? '6px 10px' : '6px', margin: 0,
              background: 'transparent',
              border: 'none', borderRadius: 8, cursor: 'pointer', color: 'inherit',
              fontSize: 12, textAlign: 'left', justifyContent: wide ? 'flex-start' : 'center',
            },
          },
            el('span', {
              'aria-hidden': 'true',
              style: {
                width: 8, height: 8, flex: '0 0 auto', borderRadius: 4, background: aColor,
                boxShadow: aHalo,
                transition: 'background .2s',
              },
            }),
            wide ? el('span', {
              style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', opacity: 0.85 },
            }, aMode) : null)),
        balance.enabled ? el('button', {
          type: 'button',
          title: bDetail + '，点击立即刷新',
          onClick: onBalanceRefresh,
          disabled: balanceRefreshing,
          style: {
            display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, width: '100%',
            padding: wide ? '6px 10px' : '6px', margin: 0,
            background: 'transparent', border: 'none', borderRadius: 8,
            cursor: balanceRefreshing ? 'default' : 'pointer', color: 'inherit',
            fontSize: 12, textAlign: 'left', justifyContent: wide ? 'flex-start' : 'center',
          },
        },
          el('span', {
            'aria-hidden': 'true',
            style: {
              width: 8, height: 8, flex: '0 0 auto', borderRadius: 4, background: bColor,
              boxShadow: bData && !balance.error && !bPeak ? '0 0 0 3px rgba(30,132,73,0.16)' : 'none',
              transition: 'background .2s',
            },
          }),
          wide ? el('span', {
            style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', opacity: 0.85 },
          }, balanceRefreshing ? '刷新中…' : bLabel) : null) : null,
        el('button', {
          type: 'button',
          title: '重启 DSH（和聊天里的链接同一条链路：' + RESTART_URL + '）',
          onClick: restartNow,
          disabled: restarting,
          style: {
            display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6,
            width: '100%', padding: wide ? '5px 10px' : '5px', margin: '2px 0 0',
            background: 'transparent',
            border: '1px solid ' + (restarting ? 'rgba(128,128,128,0.35)' : V.bd2),
            borderRadius: 8,
            color: restarting ? 'rgba(128,128,128,0.9)' : V.fg2,
            fontSize: 12, lineHeight: '16px',
            cursor: restarting ? 'default' : 'pointer', fontFamily: 'inherit',
            whiteSpace: 'nowrap',
          },
        }, restarting ? '重启中…' : (wide ? '重启 DSH' : '↻')));
    }

    /* ---------------- 强制终止：开关 + 对话下方状态栏的运行时长 ---------------- */
    let forceStopSnapshot = { enabled: true, loaded: false };
    const forceStopSubscribers = new Set();
    function publishForceStop(patch) {
      forceStopSnapshot = { ...forceStopSnapshot, ...patch };
      for (const listener of [...forceStopSubscribers]) listener();
    }
    function useForceStopSetting() {
      return React.useSyncExternalStore(
        React.useCallback(listener => { forceStopSubscribers.add(listener); return () => forceStopSubscribers.delete(listener); }, []),
        () => forceStopSnapshot,
      );
    }
    async function loadForceStopSetting() {
      try {
        const response = await fetch(API + '/state', { cache: 'no-store' });
        const data = await response.json();
        if (data && data.ok) publishForceStop({ enabled: data.forceStop !== false, loaded: true });
      } catch { /* 读不到时保持默认开启 */ }
    }
    async function saveForceStopSetting(enabled) {
      publishForceStop({ enabled });
      try {
        const response = await fetch(API + '/force-stop-setting', {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled }),
        });
        const data = await response.json();
        if (!data || !data.ok) throw new Error((data && data.error) || ('HTTP ' + response.status));
        publishForceStop({ enabled: data.forceStop !== false });
        return '';
      } catch (error) {
        publishForceStop({ enabled: !enabled });
        return String(error && error.message ? error.message : error);
      }
    }

    /** 点了强制终止后，超过这么久会话仍在运行，就亮出「重启 DSH」保底按钮。 */
    const FORCE_STOP_STALL_MS = 8000;

    function formatRunDuration(startedAt, now) {
      const total = Math.max(0, Math.floor((now - startedAt) / 1000));
      const minutes = Math.floor(total / 60);
      const seconds = total % 60;
      const hours = Math.floor(minutes / 60);
      const pad = value => String(value).padStart(2, '0');
      return hours > 0 ? hours + ':' + pad(minutes % 60) + ':' + pad(seconds) : pad(minutes) + ':' + pad(seconds);
    }

    /**
     * 对话下方状态栏条目：运行时长 + 强制终止。
     * 运行态与起点由 Host 的 /api/turn-clock 给（刷新页面也不跳表），客户端只负责显示与点击。
     */
    /* ================= 10. 强制终止 ================= */
    function ForceStopDock(props) {
      const sessionId = props && typeof props.sessionId === 'string' ? props.sessionId : '';
      const setting = useForceStopSetting();
      const [clock, setClock] = useState({ running: false, startedAt: 0 });
      const [now, setNow] = useState(() => Date.now());
      const [phase, setPhase] = useState('idle');
      const [hover, setHover] = useState(false);
      const [message, setMessage] = useState('');
      /** 最近一次点「强制终止」的时间点；到点还没停下来就进保底状态。 */
      const [stallAt, setStallAt] = useState(0);
      const [restarting, setRestarting] = useState(false);
      const actionTimer = React.useRef(null);

      useEffect(() => {
        if (!sessionId || !setting.enabled) return undefined;
        let alive = true;
        const poll = async () => {
          try {
            const response = await fetch(API + '/turn-clock?sessionId=' + encodeURIComponent(sessionId), { cache: 'no-store' });
            const data = await response.json();
            if (!alive || !data || !data.ok) return;
            const next = { running: data.running === true, startedAt: Number(data.startedAt) || 0 };
            setClock(current => {
              // 服务端若把起点重锚到「稍晚」的时刻（读不到真实起点时的兜底），
              // 保持已显示的起点，避免计时跳回 0；确实换了一轮（差得远）才接受。
              if (next.running && current.running && next.startedAt && current.startedAt
                && next.startedAt > current.startedAt
                && next.startedAt - current.startedAt < 10000) {
                return current;
              }
              return current.running === next.running && current.startedAt === next.startedAt ? current : next;
            });
            if (next.running) {
              setNow(Date.now());
            } else {
              // 只有真的读到「不跑了」才算终止完成，避免乐观更新把还在跑的会话藏掉。
              setPhase(current => (current === 'stopping' || current === 'stalled' ? 'done' : current));
              setStallAt(0);
            }
          } catch { /* 单次失败忽略，下轮再试 */ }
        };
        void poll();
        const timer = setInterval(poll, 3000);
        return () => { alive = false; clearInterval(timer); };
      }, [sessionId, setting.enabled]);

      useEffect(() => {
        if (!clock.running) return undefined;
        const timer = setInterval(() => setNow(Date.now()), 500);
        return () => clearInterval(timer);
      }, [clock.running]);

      useEffect(() => () => { if (actionTimer.current) clearTimeout(actionTimer.current); }, []);

      /** phase 落到 done 后 4 秒复位；保底状态（stalled）不自动消失，等人处置。 */
      useEffect(() => {
        if (phase !== 'done') return undefined;
        if (actionTimer.current) clearTimeout(actionTimer.current);
        actionTimer.current = setTimeout(() => { setPhase('idle'); setMessage(''); }, 4000);
        return () => { if (actionTimer.current) clearTimeout(actionTimer.current); };
      }, [phase]);

      /** 保底：点了终止若干秒仍未停止，就亮出「重启 DSH」按钮。 */
      useEffect(() => {
        if (!stallAt) return undefined;
        const timer = setInterval(() => {
          if (Date.now() - stallAt < FORCE_STOP_STALL_MS) return;
          setStallAt(0);
          setPhase(current => (current === 'stopping' ? 'stalled' : current));
        }, 500);
        return () => clearInterval(timer);
      }, [stallAt]);

      function clearActionTimer() {
        if (actionTimer.current) { clearTimeout(actionTimer.current); actionTimer.current = null; }
      }

      async function stop() {
        if (restarting) return;
        clearActionTimer();
        setPhase('stopping');
        setMessage('');
        setStallAt(Date.now());
        try {
          const response = await fetch(API + '/force-stop', {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId }),
          });
          const data = await response.json();
          if (!data || !data.ok) throw new Error((data && data.error) || ('HTTP ' + response.status));
          const problems = (Array.isArray(data.steps) ? data.steps : []).filter(step => step && step.ok !== true && step.detail);
          // 不再乐观地把 running 改 false：停没停以轮询结果为准，没停就交给下面的保底。
          setMessage(problems.length
            ? '部分未完成：' + problems.map(step => step.name + ' ' + step.detail).join('；')
            : '已发出强制终止');
        } catch (error) {
          setPhase('idle');
          setStallAt(0);
          setMessage('强制终止失败：' + String(error && error.message ? error.message : error));
        }
      }

      /** 最后兜底：重启 DSH。单击即重启——会连同其它会话一起重启，页面断开几秒。 */
      async function restartNow() {
        if (restarting) return;
        setRestarting(true);
        setMessage('正在重启，页面稍后会断开…');
        try {
          await fetch(API + '/restart', { method: 'POST' });
        } catch { /* 重启时连接先断是正常的 */ }
        // 真重启了页面就断了；8 秒还活着说明没成功，把按钮放回来。
        setTimeout(() => setRestarting(false), 8000);
      }

      /** 点击即触发：不做二次确认，误点会直接丢弃本轮未完成的输出。 */
      function onPress() {
        if (phase === 'stopping' || phase === 'done') return;
        void stop();
      }

      if (!setting.enabled) return null;
      if (!clock.running && phase !== 'stopping' && phase !== 'done' && phase !== 'stalled') return null;

      const label = phase === 'stopping' ? '终止中…' : phase === 'done' ? '已终止' : '强制终止';
      const duration = clock.running && clock.startedAt ? formatRunDuration(clock.startedAt, now) : '';

      return el('span', {
        style: {
          display: 'inline-flex', alignItems: 'center', gap: 8,
          fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 1px)',
          lineHeight: 'calc(20px + var(--dsh-content-font-delta-secondary, 0px))',
          color: 'var(--dsw-alias-label-tertiary)',
          whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums',
        },
      },
        el('span', {
          style: {
            display: 'inline-flex', alignItems: 'center', gap: 4,
            color: 'var(--dsw-alias-state-success-primary, #1e8449)',
          },
        },
          el('span', { 'aria-hidden': 'true', style: { fontSize: 11, lineHeight: '14px' } }, '⏱'),
          el('span', null, duration ? '运行 ' + duration : '运行中')),
        el('button', {
          type: 'button',
          title: '强制终止：立即中止本轮（会丢弃未完成的输出），并清理该会话的后台任务、终端、子代理',
          'aria-label': '强制终止当前任务',
          disabled: phase === 'stopping' || phase === 'done',
          onClick: onPress,
          onMouseEnter: () => setHover(true),
          onMouseLeave: () => setHover(false),
          style: {
            display: 'inline-flex', alignItems: 'center',
            border: '1px solid var(--dsw-alias-state-error-primary, #c0392b)',
            background: hover ? 'rgba(192,57,43,0.10)' : 'transparent',
            color: 'var(--dsw-alias-state-error-primary, #c0392b)',
            opacity: phase === 'stopping' || phase === 'done' ? 0.6 : 1,
            borderRadius: 'var(--dsw-radius-sm, 6px)',
            padding: '1px 8px', fontSize: 'inherit', lineHeight: 'inherit',
            cursor: phase === 'stopping' || phase === 'done' ? 'default' : 'pointer',
            fontFamily: 'inherit', whiteSpace: 'nowrap',
          },
        }, label),
        phase === 'stalled'
          ? el('span', {
            style: { display: 'inline-flex', alignItems: 'center', gap: 6, color: 'var(--dsw-alias-state-warning-primary, #b7791f)' },
          },
            el('span', null, '仍在运行'),
            el('button', {
              type: 'button',
              title: '重启 DSH：会连同其它会话一起重启，页面断开几秒；专门用来救「终止了也不停」的死结',
              'aria-label': '重启 DSH',
              disabled: restarting,
              onClick: () => { void restartNow(); },
              style: {
                display: 'inline-flex', alignItems: 'center',
                border: '1px solid var(--dsw-alias-state-error-primary, #c0392b)',
                background: 'rgba(192,57,43,0.10)',
                color: 'var(--dsw-alias-state-error-primary, #c0392b)',
                opacity: restarting ? 0.6 : 1,
                borderRadius: 'var(--dsw-radius-sm, 6px)',
                padding: '1px 8px', fontSize: 'inherit', lineHeight: 'inherit',
                cursor: restarting ? 'default' : 'pointer',
                fontFamily: 'inherit', whiteSpace: 'nowrap',
              },
            }, restarting ? '重启中…' : '重启 DSH'))
          : null,
        message
          ? el('span', {
            title: message,
            style: { opacity: 0.7, maxWidth: 280, overflow: 'hidden', textOverflow: 'ellipsis' },
          }, message)
          : null);
    }

    /* ================= 11. 插件注册 ================= */
    function apply(ctx) {
      void loadBalanceSettings();
      void loadForceStopSetting();
      ctx.effect(() => installNativeOpening(ctx), 'dsh-lqconfig: native opening');
      ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay', id: 'dsh-lqconfig.native-open-notice', order: 90,
      }, NativeOpenNotice));
      // AGENTS.md 入口与余额两行竖排：slot 本身是横向 flex，独立注册会并排
      ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
        name: 'sidebar.footer.action', id: 'dsh-lqconfig.sidebar-footer', order: 90,
      }, SidebarFooter));
      ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
        name: 'conversation.composer.dock', id: 'dsh-lqconfig.force-stop', order: -1,
      }, ForceStopDock));
      ctx.slots.inject('settings.section', function* () {
        yield ctx.slots.register(
          { name: 'settings.section', id: 'dsh-lqconfig', order: 40, label: () => 'LQ配置' },
          LqSection,
        );
      });
    }

    module.exports = { apply, inject: ['slots'], name: 'dsh-lqconfig-client' };
    return module.exports;
  },
});
