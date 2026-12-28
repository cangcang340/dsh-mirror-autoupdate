window.__ModuleLoader__.load({
  id: 'dsh-mirror-autoupdate',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    function api(rel) {
      return new URL(`mirror-updater/api/${rel}`, document.baseURI).toString();
    }

    const T = {
      bg: 'var(--dsw-alias-bg-overlay)',
      bg2: 'var(--dsw-alias-bg-layer-2)',
      border: 'var(--dsw-alias-border-l1)',
      border2: 'var(--dsw-alias-border-l2)',
      fg: 'var(--dsw-alias-label-primary)',
      muted: 'var(--dsw-alias-label-secondary)',
      brand: 'var(--dsw-alias-brand-primary)',
      warn: 'var(--dsw-alias-state-warn-primary)',
      error: 'var(--dsw-alias-state-error-primary)',
      success: 'var(--dsw-alias-state-success-primary)',
    };

    const cell = { padding: '4px 6px', borderBottom: `1px solid ${T.border}`, fontSize: 11, textAlign: 'left', verticalAlign: 'top' };

    function Button({ children, onClick, disabled, tone }) {
      return h('button', {
        type: 'button',
        onClick,
        disabled,
        style: {
          border: `1px solid ${tone === 'brand' ? T.brand : T.border2}`,
          background: tone === 'brand' ? T.brand : T.bg2,
          color: tone === 'brand' ? 'var(--dsw-alias-bg-base)' : T.fg,
          borderRadius: 8,
          padding: '5px 10px',
          fontSize: 12,
          cursor: disabled ? 'not-allowed' : 'pointer',
          opacity: disabled ? 0.55 : 1,
        },
      }, children);
    }

    function sourceLine(r) {
      if (r.hasDownloadUrl) return { tone: T.success, text: 'Mirror 酱可直接下载' };
      if (r.fallback === 'github') {
        return { tone: T.warn, text: `Mirror 酱不可用（${r.mirrorReason || '无有效 CDK'}）→ 改由 GitHub ${r.githubRepo || ''} 下载` };
      }
      return { tone: T.error, text: `无下载地址（${r.mirrorReason || '未配置 CDK'}），且未找到 GitHub 仓库` };
    }

    function RemindersView({ status, busy, act }) {
      const reminders = (status?.reminders || []).filter((r) => r.state !== 'dismissed');
      if (!reminders.length) return h('div', { style: { color: T.muted, fontSize: 12 } }, '暂无待处理更新提醒。');
      return reminders.map((r) => {
        const src = sourceLine(r);
        return h('div', {
          key: r.id || r.rid,
          style: { border: `1px solid ${T.border}`, borderRadius: 10, padding: 10, marginBottom: 8, background: T.bg2 },
        },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' } },
            h('strong', { style: { fontSize: 13 } }, r.name || r.rid),
            h('span', { style: { fontSize: 11, color: T.warn } }, `${r.fromVersion || '?'} → ${r.toVersion}`)),
          h('div', { style: { fontSize: 11, color: src.tone, margin: '4px 0' } }, src.text),
          h('div', { style: { fontSize: 11, color: T.muted, margin: '2px 0' } },
            `已提醒 ${r.notified || 0} 次${r.lastNotifiedAt ? ` · 上次 ${new Date(r.lastNotifiedAt).toLocaleString()}` : ''}`),
          r.releaseNote ? h('div', {
            style: { fontSize: 11, color: T.muted, margin: '6px 0', maxHeight: 66, overflow: 'hidden', whiteSpace: 'pre-wrap' },
          }, r.releaseNote.slice(0, 220)) : null,
          h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
            h(Button, {
              tone: 'brand', disabled: busy,
              onClick: () => act('download', { rid: r.rid, source: r.hasDownloadUrl ? 'auto' : 'github' }),
            }, r.state === 'downloaded' ? '重新下载' : (r.hasDownloadUrl ? '下载' : '从 GitHub 下载')),
            h(Button, { disabled: busy || r.state !== 'downloaded', onClick: () => act('install', { rid: r.rid }) }, '安装'),
            h(Button, { disabled: busy, onClick: () => act('github_release', { rid: r.rid }) }, 'GitHub 资产'),
            h(Button, { disabled: busy, onClick: () => act('dismiss', { rid: r.rid }) }, '忽略')));
      });
    }

    function AppsView({ busy, act, discover, setDiscover, selected, setSelected, query, setQuery, locate, setLocate, locateRid, setLocateRid, locatePath, setLocatePath, newInstallDir, setNewInstallDir, localError, setLocalError }) {
      const rows = [
        ...((discover?.installed || []).map((r) => ({ ...r, installed: true }))),
        ...((discover?.catalog || []).map((r) => ({ ...r, installed: false }))),
      ];
      // An app that is not installed yet has no directory: the first install needs one.
      const missingDir = rows.filter((r) => selected.has(r.rid) && !r.installed && !r.installDir);
      const toggle = (rid) => {
        const next = new Set(selected);
        if (next.has(rid)) next.delete(rid); else next.add(rid);
        setSelected(next);
      };
      const submit = () => {
        if (missingDir.length && !newInstallDir.trim()) {
          setLocalError(`首次安装需要选择安装目录：${missingDir.map((r) => r.name).join('、')}`);
          return;
        }
        setLocalError('');
        const items = rows.filter((r) => selected.has(r.rid)).map((r) => ({
          rid: r.rid,
          installDir: r.installDir || (newInstallDir.trim() ? newInstallDir.trim() : undefined),
          installedVersion: r.version || undefined,
        }));
        act('track_selected', { items }).then(() => setSelected(new Set()));
      };
      return h('div', null,
        h('div', { style: { display: 'flex', gap: 8, marginBottom: 8, alignItems: 'center' } },
          h('input', {
            type: 'text', value: query, onChange: (e) => setQuery(e.target.value),
            placeholder: '搜索未安装的应用（可选）',
            style: { flex: 1, minWidth: 0, background: T.bg2, color: T.fg, border: `1px solid ${T.border}`, borderRadius: 8, padding: '5px 8px', fontSize: 12 },
          }),
          h(Button, { tone: 'brand', disabled: busy, onClick: () => act('discover', { query, limit: 30 }) }, '扫描本机')),
        discover ? h('div', { style: { fontSize: 11, color: T.muted, marginBottom: 6 } },
          `平台 ${discover.platform?.os}/${discover.platform?.arch} · 已安装 ${discover.installed?.length || 0} 款 · 扫描 ${discover.scanned?.directories || 0} 目录 / ${discover.scanned?.registryEntries || 0} 注册表项`)
          : h('div', { style: { fontSize: 11, color: T.muted, marginBottom: 6 } }, '点「扫描本机」查找已安装的目录应用，然后勾选要追踪的。'),
        rows.length ? h('div', { style: { maxHeight: 260, overflowY: 'auto', border: `1px solid ${T.border}`, borderRadius: 8 } },
          h('table', { style: { width: '100%', borderCollapse: 'collapse' } },
            h('thead', null, h('tr', { style: { background: T.bg2 } },
              h('th', { style: { ...cell, width: 26 } }, ''),
              h('th', { style: cell }, '应用'),
              h('th', { style: cell }, '本机已安装'),
              h('th', { style: cell }, '平台'),
              h('th', { style: cell }, 'GitHub'))),
            h('tbody', null, rows.map((r) => h('tr', { key: r.rid },
              h('td', { style: cell },
                h('input', {
                  type: 'checkbox', checked: selected.has(r.rid), onChange: () => toggle(r.rid),
                  'aria-label': `选择 ${r.name}`,
                })),
              h('td', { style: cell },
                h('div', null, r.name),
                h('div', { style: { color: T.muted } }, r.rid + (r.tracked ? ' · 已追踪' : ''))),
              h('td', { style: cell }, r.installed
                ? h('div', null,
                  h('div', null, r.installDir || '路径未知'),
                  h('div', { style: { color: T.muted } }, `${r.version || '版本未知'} · ${r.source} · ${r.confidence}`))
                : h('span', { style: { color: T.muted } }, '未安装')),
              h('td', { style: cell }, r.platform || h('span', { style: { color: T.warn } }, '无匹配')),
              h('td', { style: cell }, r.githubRepo || h('span', { style: { color: T.muted } }, '—')))))))
          : null,
        h('div', { style: { marginTop: 8 } },
          h('div', { style: { display: 'flex', gap: 8, alignItems: 'center' } },
            h('input', {
              type: 'text', value: newInstallDir, onChange: (e) => { setNewInstallDir(e.target.value); if (localError) setLocalError(''); },
              placeholder: '首次安装目录（未安装的应用必填），如 D:\\Apps\\MAA',
              style: {
                flex: 1, minWidth: 0, background: T.bg2, color: T.fg,
                border: `1px solid ${localError ? T.error : T.border}`, borderRadius: 8, padding: '5px 8px', fontSize: 12,
              },
            })),
          h('div', { style: { fontSize: 11, color: T.muted, marginTop: 3 } },
            '已安装的应用会沿用扫描到的目录；未安装的应用用这里的目录首次安装（安装前会先备份该目录）。'),
          localError ? h('div', { style: { fontSize: 11, color: T.error, marginTop: 4 } }, localError) : null,
          missingDir.length ? h('div', { style: { fontSize: 11, color: T.warn, marginTop: 4 } },
            `还缺目录：${missingDir.map((r) => r.name).join('、')}`) : null),
        h('div', { style: { display: 'flex', gap: 8, marginTop: 8, alignItems: 'center' } },
          h(Button, { disabled: busy || !rows.length, onClick: () => setSelected(new Set(rows.map((r) => r.rid))) }, '全选'),
          h(Button, { disabled: busy || !selected.size, onClick: () => setSelected(new Set()) }, '清空'),
          h(Button, { tone: 'brand', disabled: busy || !selected.size, onClick: submit }, `追踪所选（${selected.size}）`)),
        h('details', { style: { marginTop: 10, borderTop: `1px solid ${T.border}`, paddingTop: 8 } },
          h('summary', { style: { fontSize: 12, cursor: 'pointer', color: T.muted } }, '扫不到？手动定位路径'),
          h('div', { style: { display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap' } },
            h('input', {
              type: 'text', value: locateRid, onChange: (e) => setLocateRid(e.target.value),
              placeholder: '应用 RID，如 BGI',
              style: { width: 110, background: T.bg2, color: T.fg, border: `1px solid ${T.border}`, borderRadius: 8, padding: '5px 8px', fontSize: 12 },
            }),
            h('input', {
              type: 'text', value: locatePath, onChange: (e) => setLocatePath(e.target.value),
              placeholder: '要搜索的目录，如 D:\\GameTools',
              style: { flex: 1, minWidth: 120, background: T.bg2, color: T.fg, border: `1px solid ${T.border}`, borderRadius: 8, padding: '5px 8px', fontSize: 12 },
            }),
            h(Button, {
              tone: 'brand', disabled: busy || !locateRid.trim(),
              onClick: () => act('locate', { rid: locateRid.trim(), path: locatePath.trim() || undefined, source: 'all', depth: 4 }),
            }, '按相似名搜索')),
          locate ? h('div', { style: { marginTop: 8 } },
            h('div', { style: { fontSize: 11, color: locate.exists ? T.success : T.warn, marginBottom: 4 } },
              `${locate.rid}：${locate.exists ? `找到 ${locate.totalMatches} 个相似项` : '未找到'}（路径 ${locate.scanned?.pathEntries || 0} 项 / 快捷方式 ${locate.scanned?.shortcuts || 0} / 进程 ${locate.scanned?.processes || 0}）`),
            (locate.matches || []).length ? h('div', { style: { maxHeight: 150, overflowY: 'auto', border: `1px solid ${T.border}`, borderRadius: 8 } },
              (locate.matches || []).map((m, i) => h('div', {
                key: `${m.path || m.name}-${i}`,
                style: { display: 'flex', gap: 6, alignItems: 'center', padding: '4px 6px', borderBottom: `1px solid ${T.border}`, fontSize: 11 },
              },
                h('span', { style: { color: T.muted, width: 52, flex: 'none' } }, m.source),
                h('span', { style: { flex: 1, minWidth: 0, wordBreak: 'break-all' } }, m.path || m.name),
                h('span', { style: { color: T.muted, flex: 'none' } }, `${m.score}`),
                h(Button, {
                  disabled: busy, tone: 'brand',
                  onClick: () => act('track_selected', { items: [{ rid: locate.rid, installDir: m.kind === 'file' ? m.path.replace(/[\\/][^\\/]+$/, '') : m.path }] }),
                }, '用这个'))))
              : h('div', { style: { fontSize: 11, color: T.muted } }, '换个上级目录或加大深度再试。'))
            : null));
    }

    function PolicyView({ busy, act, policy, setPolicy }) {
      const set = (key) => (e) => setPolicy({ ...policy, [key]: e.target.value });
      return h('div', null,
        h('div', { style: { fontSize: 11, color: T.muted, marginBottom: 8 } },
          '方式默认「仅界面气泡」；会话通知只会追加上下文、不会唤醒会话，且固定标注「自动通知 · 非用户指令」。'),
        h('label', { style: { display: 'block', fontSize: 12, marginBottom: 6 } }, '提醒方式',
          h('select', {
            value: policy.method, onChange: set('method'),
            style: { width: '100%', marginTop: 2, background: T.bg2, color: T.fg, border: `1px solid ${T.border}`, borderRadius: 8, padding: '5px 8px', fontSize: 12 },
          },
            h('option', { value: 'bubble' }, '仅界面气泡（默认）'),
            h('option', { value: 'session' }, '仅会话通知'),
            h('option', { value: 'both' }, '气泡 + 会话通知'),
            h('option', { value: 'none' }, '不提醒（只记历史）'))),
        h('label', { style: { display: 'block', fontSize: 12, marginBottom: 6 } }, '会话通知范围',
          h('select', {
            value: policy.scope, onChange: set('scope'),
            style: { width: '100%', marginTop: 2, background: T.bg2, color: T.fg, border: `1px solid ${T.border}`, borderRadius: 8, padding: '5px 8px', fontSize: 12 },
          },
            h('option', { value: 'initiator' }, '仅发起检查的会话（默认）'),
            h('option', { value: 'all' }, '所有会话'))),
        h('div', { style: { display: 'flex', gap: 8 } },
          h('label', { style: { flex: 1, fontSize: 12 } }, '待处理上限',
            h('input', {
              type: 'number', min: 1, max: 200, value: policy.maxPending, onChange: set('maxPending'),
              style: { width: '100%', marginTop: 2, background: T.bg2, color: T.fg, border: `1px solid ${T.border}`, borderRadius: 8, padding: '5px 8px', fontSize: 12 },
            })),
          h('label', { style: { flex: 1, fontSize: 12 } }, '最多通知次数',
            h('input', {
              type: 'number', min: 1, max: 20, value: policy.maxTimes, onChange: set('maxTimes'),
              style: { width: '100%', marginTop: 2, background: T.bg2, color: T.fg, border: `1px solid ${T.border}`, borderRadius: 8, padding: '5px 8px', fontSize: 12 },
            })),
          h('label', { style: { flex: 1, fontSize: 12 } }, '重复间隔（小时）',
            h('input', {
              type: 'number', min: 0, max: 720, value: policy.renotifyHours, onChange: set('renotifyHours'),
              style: { width: '100%', marginTop: 2, background: T.bg2, color: T.fg, border: `1px solid ${T.border}`, borderRadius: 8, padding: '5px 8px', fontSize: 12 },
            }))),
        h('div', { style: { marginTop: 8 } },
          h(Button, { tone: 'brand', disabled: busy, onClick: () => act('set_reminder_policy', policy) }, '保存策略')));
    }

    function UpdaterNotice() {
      const [status, setStatus] = React.useState(null);
      const [open, setOpen] = React.useState(false);
      const [view, setView] = React.useState('reminders');
      const [busy, setBusy] = React.useState(false);
      const [error, setError] = React.useState('');
      const [note, setNote] = React.useState('');
      const [cdk, setCdk] = React.useState('');
      const [discover, setDiscover] = React.useState(null);
      const [selected, setSelected] = React.useState(new Set());
      const [query, setQuery] = React.useState('');
      const [locate, setLocate] = React.useState(null);
      const [locateRid, setLocateRid] = React.useState('');
      const [locatePath, setLocatePath] = React.useState('');
      const [newInstallDir, setNewInstallDir] = React.useState('');
      const [localError, setLocalError] = React.useState('');
      const [policy, setPolicy] = React.useState({ method: 'bubble', scope: 'initiator', maxPending: 20, maxTimes: 1, renotifyHours: 0 });

      const refresh = React.useCallback(async () => {
        try {
          const res = await fetch(api('status'), { cache: 'no-store' });
          const body = await res.json();
          if (body.ok) {
            setStatus(body);
            if (body.policy) setPolicy(body.policy);
          } else setError(body.error || '状态读取失败');
        } catch (err) {
          setError(String(err?.message || err));
        }
      }, []);

      React.useEffect(() => {
        refresh();
        const timer = setInterval(refresh, 60000);
        return () => clearInterval(timer);
      }, [refresh]);

      const act = async (action, extra = {}) => {
        setBusy(true);
        setError('');
        setNote('');
        try {
          const res = await fetch(api('action'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action, ...extra }),
          });
          const body = await res.json();
          if (action === 'discover') {
            if (body.ok) { setDiscover(body); setNote(`扫描完成：已安装 ${body.installed?.length || 0} 款`); }
            else setError(body.error || '扫描失败');
          } else if (action === 'locate') {
            if (body.ok) {
              setLocate(body);
              setNote(body.exists ? `找到 ${body.totalMatches} 个相似项` : '该路径下没有找到相似项');
            } else setError(body.error || '定位失败');
          } else if (!body.ok) {
            setError(body.error || body.reason || '操作失败');
          } else if (action === 'github_release') {
            const top = (body.recommended || [])[0];
            setNote(`GitHub ${body.repo} · ${body.tag}${top ? ` · 推荐 ${top.name}` : ' · 无匹配资产'}`);
          } else if (action === 'download') {
            setNote(`已下载 ${body.version}（${body.source === 'github' ? `GitHub ${body.repo}` : 'Mirror 酱'}${body.verified ? '，SHA-256 已校验' : ''}${body.resumed ? '，断点续传' : ''}）`);
          } else if (action === 'install') {
            setNote(body.dryRun ? '预演完成，未修改文件' : '安装完成，更新前快照已保存');
          } else if (action === 'track_selected') {
            const okCount = (body.results || []).filter((r) => r.ok).length;
            setNote(`已追踪 ${okCount}/${(body.results || []).length} 款`);
          } else if (action === 'set_reminder_policy') {
            setNote(`策略已保存：${body.policy?.method} · 上限 ${body.policy?.maxPending} · 次数 ${body.policy?.maxTimes}${body.droppedReminders ? ` · 丢弃 ${body.droppedReminders} 条超限提醒` : ''}`);
            if (body.policy) setPolicy(body.policy);
          }
          await refresh();
          return body;
        } catch (err) {
          setError(String(err?.message || err));
          return null;
        } finally {
          setBusy(false);
        }
      };

      const reminders = (status?.reminders || []).filter((r) => r.state !== 'dismissed');
      const pending = reminders.length;
      const tabButton = (id, label) => h('button', {
        type: 'button',
        onClick: () => setView(id),
        style: {
          border: `1px solid ${view === id ? T.brand : T.border}`,
          background: view === id ? T.bg2 : 'transparent',
          color: view === id ? T.fg : T.muted,
          borderRadius: 8, padding: '4px 8px', fontSize: 12, cursor: 'pointer',
        },
      }, label);

      return h('div', {
        style: {
          position: 'fixed', right: 20, bottom: 96, zIndex: 600,
          pointerEvents: 'auto', fontFamily: 'inherit', color: T.fg,
        },
      },
        open ? h('div', {
          style: {
            width: 430, maxHeight: 540, overflowY: 'auto', background: T.bg,
            border: `1px solid ${T.border2}`, borderRadius: 14,
            boxShadow: '0 12px 40px rgba(0,0,0,0.28)', padding: 14,
          },
        },
          h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 } },
            h('strong', { style: { fontSize: 14 } }, 'Mirror 酱应用更新'),
            h(Button, { onClick: () => setOpen(false) }, '收起')),
          h('div', { style: { display: 'flex', gap: 6, marginBottom: 10 } },
            tabButton('reminders', `提醒${pending ? `（${pending}）` : ''}`),
            tabButton('apps', '选择应用'),
            tabButton('policy', '提醒策略')),
          h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginBottom: 10 } },
            h('input', {
              type: 'password', value: cdk, onChange: (e) => setCdk(e.target.value),
              placeholder: status?.cdkConfigured ? 'CDK 已配置（输入可替换）' : '输入 Mirror 酱 CDK（可留空，仅用 GitHub）',
              style: { flex: 1, minWidth: 0, background: T.bg2, color: T.fg, border: `1px solid ${T.border}`, borderRadius: 8, padding: '5px 8px', fontSize: 12 },
            }),
            h(Button, { tone: 'brand', disabled: busy || !cdk.trim(), onClick: () => act('set_cdk', { cdk: cdk.trim() }).then(() => setCdk('')) }, '保存')),
          h('div', { style: { display: 'flex', gap: 8, marginBottom: 10, alignItems: 'center' } },
            h(Button, { disabled: busy, onClick: () => act('check') }, '检查更新'),
            h('span', { style: { fontSize: 11, color: T.muted } },
              `已追踪 ${status?.tracked?.length || 0} 款 · 目录 ${status?.catalogCount || 0} 款 · GitHub 回退${status?.githubFallback === false ? '关' : '开'}`)),
          error ? h('div', { style: { color: T.error, fontSize: 12, marginBottom: 8 } }, error) : null,
          note ? h('div', { style: { color: T.success, fontSize: 12, marginBottom: 8 } }, note) : null,
          view === 'reminders' ? h(RemindersView, { status, busy, act })
            : view === 'apps' ? h(AppsView, {
              busy, act, discover, setDiscover, selected, setSelected, query, setQuery,
              locate, setLocate, locateRid, setLocateRid, locatePath, setLocatePath,
              newInstallDir, setNewInstallDir, localError, setLocalError,
            })
              : h(PolicyView, { busy, act, policy, setPolicy })
        ) : h('button', {
          type: 'button',
          onClick: () => setOpen(true),
          style: {
            background: T.bg, color: T.fg,
            border: `1px solid ${pending ? T.warn : T.border2}`,
            borderRadius: 999, padding: '8px 14px', fontSize: 12,
            boxShadow: '0 6px 20px rgba(0,0,0,0.24)', cursor: 'pointer',
          },
        }, pending ? `↗ ${pending} 个应用有更新` : 'Mirror 酱更新'));
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'mirror-updater.notice',
          order: 40,
        }, UpdaterNotice));
      },
    };
  },
});
