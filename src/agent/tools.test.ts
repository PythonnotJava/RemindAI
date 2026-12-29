import { describe, expect, it, vi, beforeEach } from 'vitest';

// 工具层几乎全是对 Rust 命令的编排，所以把 api 换成一个内存实现，
// 这样测的是「编排逻辑对不对」，而不是 Tauri 通不通。
// 技能正文读取的行为由用例控制（三级回退测试要用）
const skillHook = vi.hoisted(() => ({
  ws: async (): Promise<string> => '# skill',
  user: async (): Promise<string> => '',
  builtin: async (): Promise<string> => '',
}));

/** Android 环境（system_env 里的 android 块）：默认空，用例可改 */
const androidHook = vi.hoisted(() => ({ env: null as null | Record<string, unknown> }));
const searchApi = vi.hoisted(() => ({ rgSearch: vi.fn(), fsSearch: vi.fn() }));

const store = new Map<string, string>();
const files = new Map<string, string>();
let execImpl: (cmd: string) => {
  exit_code: number;
  stdout: string;
  stderr: string;
  output_still_open?: boolean;
};

vi.mock('@/ui/api', () => ({
  api: {
    ...searchApi,
    storeRead: async (k: string) => store.get(k) ?? '',
    storeWrite: async (k: string, v: string) => {
      store.set(k, v);
      return true;
    },
    fsWrite: async (ws: string, path: string, content: string) => {
      files.set(`${ws}/${path}`, content);
      return content.length;
    },
    fsDelete: async (ws: string, path: string) => {
      files.delete(`${ws}/${path}`);
      return true;
    },
    fileStat: async (path: string) => {
      if (!files.has(path)) throw new Error('not found');
      return { size: files.get(path)!.length, is_file: true };
    },
    exec: async (_ws: string, cmd: string) => {
      const r = execImpl(cmd);
      return { ...r, timed_out: false, duration_ms: 1 };
    },
    listSkills: async () => [],
    linkSkill: async () => ({ name: 'x', valid: true }),
    unlinkSkill: async () => undefined,
    importSkillZip: async () => ['demo'],
    detectToolchain: async () => ({ node: 'v20' }),
    getRootDir: async () => '/data',
    execBackground: async () => 'job1',
    jobOutput: async () => '',
    jobKill: async () => true,
    jobInfo: async () => ({
      id: 'job1',
      pid: 4321,
      alive: true,
      exit_code: null,
      log_path: '/tmp/job1.log',
    }),
    appPid: async () => 1234,
    androidEnv: async () =>
      androidHook.env ?? {
        android_home: '',
        java_home: '',
        adb: '',
        platforms: [],
        build_tools: [],
      },
    readSkillBody: async () => skillHook.ws(),
    readUserSkillBody: async () => skillHook.user(),
    readBuiltinSkillBody: async () => skillHook.builtin(),
  },
}));

import { createBuiltinRegistry, createOnlineRegistry, selfKillGuard } from './tools';

const ctx = {
  workspacePath: '/ws',
  sessionId: 's1',
  signal: undefined as unknown as AbortSignal,
};

function reg() {
  return createBuiltinRegistry();
}

beforeEach(() => {
  store.clear();
  files.clear();
  execImpl = () => ({ exit_code: 0, stdout: '', stderr: '' });
});

describe('工具注册表', () => {
  it('注册了完整的一套工具', () => {
    const names = reg().definitions().map((d) => d.name);
    for (const need of [
      'fs_read', 'fs_write', 'fs_delete', 'fs_list', 'fs_search',
      'shell_exec', 'shell_exec_background', 'shell_job_output', 'shell_job_kill', 'shell_job_info',
      'run_python', 'run_js', 'run_parallel',
      'skill_read', 'skill_list', 'skill_load', 'skill_unload', 'install_skill',
      'system_probe', 'system_env',
      'schedule_load', 'schedule_add_task', 'schedule_update', 'schedule_complete',
      'schedule_delete', 'schedule_review', 'schedule_archive',
      'worktree_start', 'worktree_list', 'worktree_finish', 'worktree_checkpoint',
      'worktree_list_checkpoints', 'worktree_revert', 'worktree_diff',
    ]) {
      expect(names, `缺少工具 ${need}`).toContain(need);
    }
  });

  it('每个工具都有非空描述和合法 parameters', () => {
    for (const d of reg().definitions()) {
      expect(d.description.length, d.name).toBeGreaterThan(5);
      expect(d.parameters.type, d.name).toBe('object');
    }
  });
});

describe('计划工具', () => {
  it('新增 -> 完成 -> 归档 全链路', async () => {
    const r = reg();

    const added = await r.execute('schedule_add_task', { title: '写测试' }, ctx);
    expect(added.ok).toBe(true);
    const task = JSON.parse(added.content).added;
    expect(task.status).toBe('todo');

    const done = await r.execute('schedule_complete', { id: task.id }, ctx);
    expect(JSON.parse(done.content).completed.status).toBe('done');

    const review = await r.execute('schedule_review', {}, ctx);
    expect(JSON.parse(review.content).counts.done).toBe(1);

    const arch = await r.execute('schedule_archive', {}, ctx);
    expect(JSON.parse(arch.content).archived).toBe(1);

    const loaded = JSON.parse((await r.execute('schedule_load', {}, ctx)).content);
    expect(loaded.tasks).toHaveLength(0);
    expect(loaded.archived).toHaveLength(1);
  });

  it('空标题被拒', async () => {
    const res = await reg().execute('schedule_add_task', { title: '   ' }, ctx);
    expect(res.ok).toBe(false);
  });

  it('不存在的 id 返回失败而不是抛异常', async () => {
    const res = await reg().execute('schedule_complete', { id: 'nope' }, ctx);
    expect(res.ok).toBe(false);
    expect(JSON.parse(res.content).error).toContain('nope');
  });

  it('review 能标出逾期任务', async () => {
    store.set(
      'schedule',
      JSON.stringify({
        tasks: [
          {
            id: 't1',
            title: '过期任务',
            due: '2000-01-01T00:00:00Z',
            status: 'todo',
            createdAt: '',
            updatedAt: '',
          },
        ],
        archived: [],
      }),
    );
    const res = await reg().execute('schedule_review', {}, ctx);
    expect(JSON.parse(res.content).overdue).toHaveLength(1);
  });
});

describe('worktree 参数校验', () => {
  it('拒绝带路径分隔符的名字', async () => {
    const res = await reg().execute('worktree_start', { name: '../evil' }, ctx);
    expect(res.ok).toBe(false);
    expect(JSON.parse(res.content).error).toContain('非法');
  });

  it('非法 ref 不会拼进命令', async () => {
    const res = await reg().execute('worktree_revert', { ref: 'a; rm -rf /' }, ctx);
    expect(res.ok).toBe(false);
  });
});

describe('run_parallel', () => {
  it('汇总全部命令的结果，有一条失败则整体失败', async () => {
    execImpl = (cmd) =>
      cmd.includes('bad')
        ? { exit_code: 1, stdout: '', stderr: 'boom' }
        : { exit_code: 0, stdout: `ok:${cmd}`, stderr: '' };

    const r = reg();
    const allOk = await r.execute('run_parallel', { commands: ['echo a', 'echo b'] }, ctx);
    expect(allOk.ok).toBe(true);
    expect(JSON.parse(allOk.content).results).toHaveLength(2);

    const oneBad = await r.execute('run_parallel', { commands: ['echo a', 'bad'] }, ctx);
    expect(oneBad.ok).toBe(false);
  });

  it('空列表被拒', async () => {
    const res = await reg().execute('run_parallel', { commands: [] }, ctx);
    expect(res.ok).toBe(false);
  });
});

describe('run_python 解释器回退', () => {
  it('命令不存在时换下一个解释器', async () => {
    let calls = 0;
    execImpl = (cmd) => {
      calls++;
      if (cmd.startsWith('python ')) {
        return {
          exit_code: 1,
          stdout: '',
          stderr: "'python' 不是内部或外部命令，也不是可运行的程序",
        };
      }
      return { exit_code: 0, stdout: 'hello', stderr: '' };
    };

    const res = await reg().execute('run_python', { code: 'print(1)' }, ctx);
    expect(res.ok).toBe(true);
    expect(JSON.parse(res.content).interpreter).toBe('python3');
    expect(calls).toBeGreaterThan(1);
  });

  it('脚本自己报错时不重复执行', async () => {
    let calls = 0;
    execImpl = () => {
      calls++;
      return { exit_code: 1, stdout: '', stderr: 'Traceback: KeyError: x' };
    };
    const res = await reg().execute('run_python', { code: 'raise Exception()' }, ctx);
    expect(res.ok).toBe(false);
    expect(calls).toBe(1);
  });
});

// ─────────────── 在线访客的工具集（安全断言）───────────────
//
// 在线服务曾经把宿主全套工具交给远程浏览器，等于把机器交出去。
// 这几条钉住：访客永远拿不到执行类工具，只读模式下连写都不给。
describe('createOnlineRegistry', () => {
  it('绝不包含执行命令或跑代码的工具', () => {
    const ids = createOnlineRegistry(false)
      .definitions()
      .map((d) => d.name);

    for (const forbidden of [
      'shell_exec',
      'shell_background',
      'run_python',
      'run_js',
      'run_parallel',
      'system_env',
      'skill_install',
      'worktree_start',
    ]) {
      expect(ids).not.toContain(forbidden);
    }
  });

  it('只读模式下不注册写入与删除', () => {
    const ids = createOnlineRegistry(true)
      .definitions()
      .map((d) => d.name);

    expect(ids).toContain('fs_read');
    expect(ids).toContain('fs_list');
    expect(ids).not.toContain('fs_write');
    expect(ids).not.toContain('fs_delete');
  });

  it('可写模式下给出文件写入但依然没有执行类工具', () => {
    const ids = createOnlineRegistry(false)
      .definitions()
      .map((d) => d.name);

    expect(ids).toContain('fs_write');
    expect(ids).not.toContain('shell_exec');
  });
});

describe('skill_read 的三级回退', () => {
  const ctx = {
    workspacePath: '/ws',
    sessionId: 's',
    signal: new AbortController().signal,
  };

  beforeEach(() => {
    skillHook.ws = async () => '# 工作目录正文';
    skillHook.user = async () => '';
    skillHook.builtin = async () => '';
  });

  it('工作目录有就直接用', async () => {
    const r = await createBuiltinRegistry().execute('skill_read', { name: 'a' }, ctx);
    expect(r.ok).toBe(true);
    expect(r.content).toContain('工作目录正文');
  });

  it('工作目录没有时回退到全局技能库', async () => {
    skillHook.ws = async () => {
      throw new Error('not found');
    };
    skillHook.user = async () => '# 全局技能正文';
    const r = await createBuiltinRegistry().execute('skill_read', { name: 'gov-doc-writing' }, ctx);
    expect(r.ok).toBe(true);
    expect(r.content).toContain('全局技能正文');
  });

  it('全局也没有时回退到随包内置', async () => {
    skillHook.ws = async () => {
      throw new Error('x');
    };
    skillHook.user = async () => {
      throw new Error('y');
    };
    skillHook.builtin = async () => '# 内置技能正文';
    const r = await createBuiltinRegistry().execute('skill_read', { name: 'data-viz-gen' }, ctx);
    expect(r.ok).toBe(true);
    expect(r.content).toContain('内置技能正文');
  });

  it('三处都没有时返回失败而不是抛异常', async () => {
    skillHook.ws = async () => {
      throw new Error('a');
    };
    skillHook.user = async () => {
      throw new Error('b');
    };
    skillHook.builtin = async () => {
      throw new Error('c');
    };
    const r = await createBuiltinRegistry().execute('skill_read', { name: 'nope' }, ctx);
    expect(r.ok).toBe(false);
    expect(r.content).toContain('nope');
  });
});


describe('后台任务 PID / 自身 PID', () => {
  it('shell_exec_background 顺手把 pid 也回出来（省得再 process_list 猜）', async () => {
    const r = await createBuiltinRegistry().execute('shell_exec_background', { command: 'a' }, ctx);
    expect(r.ok).toBe(true);
    const j = JSON.parse(r.content) as { job_id: string; pid?: number; log_path?: string };
    expect(j.job_id).toBe('job1');
    expect(j.pid).toBe(4321);
    expect(j.log_path).toBe('/tmp/job1.log');
  });

  it('shell_job_info 查 PID / 是否还活着 / 退出码 / 日志路径', async () => {
    const r = await createBuiltinRegistry().execute('shell_job_info', { id: 'job1' }, ctx);
    expect(r.ok).toBe(true);
    const j = JSON.parse(r.content) as { pid: number; alive: boolean; log_path: string };
    expect(j.pid).toBe(4321);
    expect(j.alive).toBe(true);
    expect(j.log_path).toBe('/tmp/job1.log');
  });

  it('system_env 带 RemindAI 自己的 PID', async () => {
    const r = await createBuiltinRegistry().execute('system_env', {}, ctx);
    const j = JSON.parse(r.content) as { appPid: number };
    expect(j.appPid).toBe(1234);
  });

  it('system_env 有 Android SDK 时带上 android 块（ANDROID_HOME / adb / platforms）', async () => {
    androidHook.env = {
      android_home: 'D:\\SDK\\AndroidSDK',
      java_home: 'D:\\SDK\\Java18',
      adb: 'D:\\SDK\\AndroidSDK\\platform-tools\\adb.exe',
      platforms: ['android-34'],
      build_tools: ['34.0.0'],
    };
    const r = await createBuiltinRegistry().execute('system_env', {}, ctx);
    const j = JSON.parse(r.content) as { android?: { android_home: string; platforms: string[] } };
    expect(j.android?.android_home).toBe('D:\\SDK\\AndroidSDK');
    expect(j.android?.platforms).toEqual(['android-34']);
    androidHook.env = null;
  });
});

describe('搜索结果与 PowerShell 诊断', () => {
  beforeEach(() => {
    searchApi.rgSearch.mockReset();
    searchApi.fsSearch.mockReset();
  });

  it('子目录搜索直接传参，无匹配仍保留 rg 退出码', async () => {
    searchApi.rgSearch.mockResolvedValue({ status: 'no_match', exit_code: 1, hits: [] });
    const r = await reg().execute('fs_search', { path: 'crates/src', pattern: 'T', glob: '*.rs', max_results: 15 }, ctx);
    expect(searchApi.rgSearch).toHaveBeenCalledWith('/ws', 'T', expect.objectContaining({
      path: 'crates/src', glob: '*.rs', maxResults: 15,
    }), ctx.signal);
    expect(r.ok).toBe(true);
    expect(JSON.parse(r.content)).toMatchObject({ status: 'no_match', exit_code: 1 });
  });

  it.each(['regex parse error', 'rg 搜索超时', '路径越界'])('错误不触发全目录回退：%s', async error => {
    searchApi.rgSearch.mockRejectedValue(new Error(error));
    const r = await reg().execute('fs_search', { pattern: 'abc' }, ctx);
    expect(r.ok).toBe(false);
    expect(JSON.parse(r.content).error).toBe(error);
    expect(searchApi.fsSearch).not.toHaveBeenCalled();
  });

  it('只有缺少 rg 且请求可兼容时才降级', async () => {
    searchApi.rgSearch.mockRejectedValue(new Error('安装包内没有找到 rg.exe'));
    searchApi.fsSearch.mockResolvedValue([]);
    expect((await reg().execute('fs_search', { pattern: 'abc', path: 'src' }, ctx)).ok).toBe(false);
    const r = await reg().execute('fs_search', { pattern: 'abc' }, ctx);
    expect(searchApi.fsSearch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(r.content).engine).toBe('fallback');
  });

  it('给复合搜索提示，但有输出也不改写失败', async () => {
    execImpl = () => ({ exit_code: 1, stdout: 'match', stderr: '' });
    const command = '& rg foo src/mono*.rs 2>$null; rg bar src | Select-Object -First 15';
    const r = await reg().execute('shell_exec', { command }, ctx);
    const j = JSON.parse(r.content);
    expect(r.ok).toBe(false);
    expect(j).toMatchObject({ status: 'failed', stdout: 'match', exit_code: 1 });
    expect(j.diagnostic).toContain('-Wait');
    expect(j.diagnostic).toContain('-g');
    expect(j.diagnostic).toContain('2>$null');
  });

  it('构建失败不被判为无匹配或部分成功', async () => {
    execImpl = () => ({ exit_code: 1, stdout: 'test failed', stderr: '' });
    const r = await reg().execute('shell_exec', { command: 'pnpm test' }, ctx);
    expect(r.ok).toBe(false);
    expect(JSON.parse(r.content).diagnostic).toBeUndefined();
  });
});

describe('shell_exec：主进程退出但后台子进程占着输出管道', () => {
  it('不再挂死，结果里带 output_still_open + 说明', async () => {
    // 真实事故：adb devices -l 起了 adb server（继承 stdout），run 卡死十几分钟
    execImpl = () => ({ exit_code: 0, stdout: 'done', stderr: '', output_still_open: true });
    const r = await createBuiltinRegistry().execute('shell_exec', { command: 'adb devices -l' }, ctx);
    expect(r.ok).toBe(true);
    const j = JSON.parse(r.content) as { output_still_open?: boolean; note?: string };
    expect(j.output_still_open).toBe(true);
    expect(j.note ?? '').toContain('adb server');
    expect(j.note ?? '').toContain('shell_exec_background');
  });

  it('正常退出（管道正常关闭）不带这些字段', async () => {
    execImpl = () => ({ exit_code: 0, stdout: 'ok', stderr: '' });
    const r = await createBuiltinRegistry().execute('shell_exec', { command: 'echo ok' }, ctx);
    const j = JSON.parse(r.content) as { output_still_open?: boolean; note?: string };
    expect(j.output_still_open).toBeUndefined();
    expect(j.note).toBeUndefined();
  });
});

describe('自伤护栏：别把 RemindAI 自己的 webview 杀了', () => {
  // 真实事故 2026-12-21 12:51：
  //   Get-Process -Name grandeur_webview,grandeur_hello,msedgewebview2 | Stop-Process -Force
  // msedgewebview2 是所有 WebView2 应用共用的进程名 —— RemindAI 的界面就在里面，
  // 这一杀直接把窗口干掉（黑屏）、正在跑的任务当场断。
  const accidentCmd =
    'Get-Process -Name grandeur_webview,grandeur_hello,msedgewebview2 -ErrorAction SilentlyContinue | Stop-Process -Force';

  it('按名字杀 msedgewebview2 → 直接拒绝（连 exec 都不发）', async () => {
    let ran = false;
    execImpl = () => {
      ran = true;
      return { exit_code: 0, stdout: '', stderr: '' };
    };
    const r = await createBuiltinRegistry().execute('shell_exec', { command: accidentCmd }, ctx);
    expect(r.ok).toBe(false);
    const j = JSON.parse(r.content) as { error: string; message: string };
    expect(j.error).toBe('SELF_KILL_BLOCKED');
    expect(j.message).toContain('msedgewebview2');
    expect(j.message).toContain('PID');
    expect(ran).toBe(false); // 命令压根没跑
  });

  it('taskkill /IM msedgewebview2.exe 也拦', async () => {
    execImpl = () => ({ exit_code: 0, stdout: '', stderr: '' });
    const r = await createBuiltinRegistry().execute(
      'shell_exec',
      { command: 'taskkill /F /IM msedgewebview2.exe' },
      ctx,
    );
    expect(r.ok).toBe(false);
    expect(JSON.parse(r.content).error).toBe('SELF_KILL_BLOCKED');
  });

  it('run_python 的源码里杀 msedgewebview2 也拦（参数统一过护栏）', async () => {
    const r = await createBuiltinRegistry().execute(
      'run_python',
      { code: 'import os\nos.system("taskkill /F /IM msedgewebview2.exe")' },
      ctx,
    );
    expect(r.ok).toBe(false);
    expect(JSON.parse(r.content).error).toBe('SELF_KILL_BLOCKED');
  });

  it('只杀自己的进程（grandeur_webview）不受影响', async () => {
    execImpl = () => ({ exit_code: 0, stdout: 'killed', stderr: '' });
    const r = await createBuiltinRegistry().execute(
      'shell_exec',
      { command: 'Get-Process grandeur_webview | Stop-Process -Force' },
      ctx,
    );
    expect(r.ok).toBe(true);
  });

  it('只是提到 msedgewebview2（不带杀动词）不拦', async () => {
    execImpl = () => ({ exit_code: 0, stdout: '', stderr: '' });
    const r = await createBuiltinRegistry().execute(
      'shell_exec',
      { command: 'Get-Process msedgewebview2 | Select-Object Id' },
      ctx,
    );
    expect(r.ok).toBe(true);
  });

  it('路径里带 RemindAI 字样不误伤（只认 remindai.exe）', async () => {
    execImpl = () => ({ exit_code: 0, stdout: '', stderr: '' });
    const r = await createBuiltinRegistry().execute(
      'shell_exec',
      { command: 'cd "C:\\Users\\25654\\Desktop\\RemindAI V2.0"; Get-Process foo | Stop-Process' },
      ctx,
    );
    expect(r.ok).toBe(true);
  });

  it('selfKillGuard：进程名和杀动词要同时出现', () => {
    expect(selfKillGuard('Get-Process msedgewebview2 | Stop-Process')).toBeTruthy();
    expect(selfKillGuard('Get-Process msedgewebview2')).toBeNull();
    expect(selfKillGuard('Stop-Process -Name other')).toBeNull();
    expect(selfKillGuard('')).toBeNull();
  });
});
