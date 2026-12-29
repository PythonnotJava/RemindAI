// Slash 命令菜单。
//
// 输入 `/` 时弹出，按已安装技能动态生成条目 —— 和 V1 一样：
// V1 的 /skill-cti、/skill-temp 就是当前工作区里的技能名。
//
// 没有工作区时整体置灰（V1 的行为），因为技能是按工作区挂载的。

import { useEffect, useMemo, useRef, useState } from 'react';
import { Terminal, Sparkles, Users, Eraser, Shapes } from 'lucide-react';
import { useT } from '@/ui/i18n';
import type { SkillLink } from '@/ui/api';
import { t as i18nT } from '@/core/i18n';

export interface SlashCommand {
  /** 触发词，不含斜杠 */
  name: string;
  label: string;
  hint?: string;
  /** 需要翻译的提示（优先于 hint） */
  hintKey?: string;
  /** 选中后填进输入框的内容模板 */
  template: string;
  /** 有它就用「模板 + 用户描述」展开，不用 template */
  expand?: (description: string) => string;
  /** 展开类命令是否必须带描述。默认 true；`/archify-draw` 不带描述就按当前对话上下文画 */
  requiresDescription?: boolean;
  icon: 'skill' | 'subagents' | 'clear' | 'compact' | 'archify';
  disabled?: boolean;
  localAction?: 'self-update' | 'self-rollback' | 'plugin-remove';
}

/**
 * 没有描述的技能不进斜杠菜单。
 *
 * 为什么：菜单里只有一行 hint，没描述就只能显示路径，
 * 用户根本不知道该选哪个；与其塞进去凑数，不如挡在外面并提示去补描述。
 */
/**
 * `/skill-cti` 展开：在工作区 staging 里造技能 → 自测 → 装到全局
 *
 * 提示词里的工具名是 V2 的（fs_write / run_python / install_skill），
 * V1 的 toolshell_* 在 V2 不存在。
 */
function expandSkillCti(description: string): string {
  return [
    '请执行 /skill-cti 工作流（创建·测试·安装到全局），目标是产出一个**全局可复用**的技能。',
    '',
    '技能需求描述：',
    description,
    '',
    '请严格按三步闭环执行：',
    '',
    '1. **创建**：在工作目录下的 `.toolshell/_staging/<技能名>/` 里用 fs_write 写 `SKILL.md`',
    '   ⚠ 开头必须有 YAML frontmatter，`name` 与 `description` 都要非空，否则安装后加载不了：',
    '   ```',
    '   ---',
    '   name: <技能名，与目录名一致>',
    '   description: <一句话说明什么时候该用这个技能>',
    '   ---',
    '   # <标题>',
    '   ```',
    '   注意用 `.toolshell/_staging/` 而不是 `.toolshell/skills/`——后者会被当成工作区技能双重加载。',
    '',
    '2. **测试**：安装前必须自测。校验 SKILL.md 完整；若含可执行逻辑，用 run_python / run_js /',
    '   shell_exec 跑一个最小用例。自测不通过先修，别带着已知问题安装。',
    '',
    '3. **安装到全局**：把 staging 目录压成 zip，然后调用',
    '   `install_skill(zip_path="<zip 绝对路径>", scope="global")`。',
    '   装好后它会出现在「技能」页的「用户导入技能」里，需要你去那边打开开关，',
    '   之后任意工作区都能用。完成后告诉我技能名和用途。',
  ].join('\n');
}

/** `/skill-temp` 展开：只在当前工作区生效的项目级技能 */
function expandSkillTemp(description: string): string {
  return [
    '请执行 /skill-temp 工作流，在**当前工作目录**创建一个**项目级技能**',
    '（仅本工作区生效、跟随工作目录），**不要**装到全局技能库。',
    '',
    '技能需求描述：',
    description,
    '',
    '步骤：',
    '',
    '1. 在 `.toolshell/skills/<技能名>/` 下用 fs_write 写 `SKILL.md`（必需）。',
    '   ⚠ 开头必须有 YAML frontmatter，`name` 与 `description` 都要非空：',
    '   ```',
    '   ---',
    '   name: <技能名>',
    '   description: <一句话说明什么时候用>',
    '   ---',
    '   # <标题>',
    '   ```',
    '',
    '2. 若含可执行逻辑，用 run_python / run_js / shell_exec 跑最小用例自测，失败则修好再测。',
    '',
    '3. **不要**调用 install_skill——技能就留在工作目录里。',
    '   完成后告诉我：已建为项目级技能，仅当前工作区生效、下一轮自动加载；',
    '   想提升为全局可复用技能可以用 /skill-cti。',
  ].join('\n');
}

/**
 * `/archify-draw` 展开：把**当前对话内容**画成一张技术图表（自包含 HTML）。
 *
 * 注意这里踩过的坑：V1 的同一命令写的是「请使用内置的 archify 技能」，
 * 模型看到「技能」两个字就去调 skill_read('archify') → 「没有内置技能 archify」。
 * V2 的 archify 压根不在技能系统里，它是 `resources/archify` 下一套 Node 脚本 ——
 * 所以提示词里必须明确：**不是技能，别调 skill_read**，用 fs_read 读文件、shell_exec 跑脚本。
 */
function expandArchifyDraw(description: string, scriptsDir: string): string {
  const desc = description.trim();
  const what = desc
    ? ['图表描述：', desc]
    : [
        '（这次没写具体要求）把**当前对话上下文**画成图：从最近的讨论里提炼主线 ——',
        '有哪些角色/组件、按什么顺序交互、数据或状态怎么流动和变化、边界在哪。',
        '别把整段聊天流水账都画进去，挑最能说明问题的那条主线。',
        '如果对话里还没有可画的内容，直接问我。',
      ];
  return [
    '用随应用打包的 archify 工具，画一张专业的技术图表，产出**自包含的 HTML**',
    '（内嵌 SVG + 明暗主题切换 + 一键导出 PNG/JPEG/WebP/SVG）。',
    '',
    ...what,
    '',
    '⚠ archify **不是技能**：不要在技能列表里找，也不要调 skill_read / skill_load ——',
    '  它会报「没有内置技能 archify」。它就是磁盘上的一套 Node 脚本，用文件工具直接读写即可。',
    'archify 目录（绝对路径，直接用，别自己猜）：',
    scriptsDir,
    '',
    '步骤：',
    '',
    '1. **读说明**：用 fs_read 读 `<dir>/SKILL.md`，按里面的 Type router 选图类型：',
    '   architecture（系统架构/服务拓扑）、workflow（流程/审批/CI-CD）、sequence（调用链/时序）、',
    '   dataflow（数据管道/ETL）、lifecycle（状态机）、erd（表结构）、class、tree、timeline、waterfall。',
    '   贴了 Mermaid 就按 SKILL.md 的 Mermaid 映射表转换，不要机械渲染 Mermaid 语法。',
    '',
    '2. **读 schema 与示例**：用 fs_read 读 `<dir>/schemas/<类型>.schema.json` 和 `<dir>/examples/` 下同类',
    '   完整示例（SKILL.md 里指到的 references/ 也按需读）。字段照示例写，不要凭空猜字段名。',
    '',
    '3. **写候选 JSON**：用 fs_write 在工作目录下建 `.archify/<类型>-<名称>-<时间>/candidate.json`，',
    '   `meta.output` 用相对工作目录的路径。',
    '',
    '4. **渲染**：用 shell_exec 执行（<dir> 换成上面那个绝对路径）：',
    '   ```',
    '   node <dir>/bin/archify.mjs finalize <类型> <candidate.json> <输出>.html --quality showcase --json',
    '   ```',
    '   非 0 退出就是失败：按 stdout / receipt 里的提示改 JSON 后重跑完整命令，',
    '   **不要改渲染脚本本身**。',
    '',
    '5. **交付**：把生成的 `.html` 的绝对路径告诉我，并用一两句话说明选了哪种图、包含哪些关键节点。',
  ].join('\n');
}

function expandMcpCti(description: string): string {
  return [
    '/mcp-cti 是内置安装命令，已展开。直接按以下步骤操作，无需用 skill_read 查找同名技能。请创建、测试并安装 MCP 卡片。需求如下',
    description,
    '先查明需求。已有服务器可接入 stdio(command,args,cwd) 或 http/sse(url)，不在对话、工具参数及文件中填写明文密钥。',
    '新建本地服务时选唯一 id（小写字母开头，限小写、数字和下划线，最多 32 位）。在 .toolshell/_staging/<id>/ 写单文件 main.py 或 main.cjs。',
    '使用 stdio JSON-RPC，每行一条 JSON，stdout 仅写协议并及时 flush。支持 initialize、notifications/initialized、tools/list、tools/call，返回 content 文本。提供无副作用的自测工具。',
    '先用合成数据自测。调用 mcp_test_install，提供 id、name、本地服务用 local=python 或 node（已有服务改填 transport 和配置），以及 probe={tool,args,contains}。contains 应是可验证的预期文本。',
    '测试失败先修复再试，禁止直接改 settings.json。成功后下一步用返回的实际工具名做一次无副作用验证，并报告卡片名和结果。',
  ].join('\n');
}

function expandPluginCti(description: string): string {
  return [
    '/plugin-cti 是内置安装命令，已展开。直接按以下步骤操作，无需用 skill_read 查找同名技能。请创建、测试并安装全局工具插件。需求如下',
    description,
    '选唯一 id（小写字母开头，限小写、数字和下划线，最多 32 位）。在 .toolshell/_staging/<id>/ 写 plugin.json 及 main.py 或 main.cjs。仅单文件，不依赖工作区源码路径。',
    'plugin.json 样例 {"description":"返回两数之和","runtime":"python","parameters":{"type":"object","properties":{"a":{"type":"number"},"b":{"type":"number"}},"required":["a","b"]},"tests":[{"args":{"a":2,"b":3},"expected":5}]}',
    'runtime 可为 python 或 node。脚本在当前工作区以用户权限启动，从 stdin 读一个 UTF-8 JSON 对象，只向 stdout 写一个 JSON 值，成功退出码 0。每次最多 30 秒。不要写宿主或凭据。',
    '提供 1~10 个无副作用、有实际断言的合成用例。调用 plugin_test_install({id})，失败就修复重试。只有用户要求升级同名插件时传 replace=true。',
    '成功且启用后使用下一步新增的 plugin__<id> 工具做无副作用验证。若升级后仍为停用状态，告知用户在插件页启用。报告名称、自测结果和用途。禁止直接写入安装目录。',
  ].join('\n');
}

export function buildCommands(
  skills: SkillLink[],
  hasWorkspace: boolean,
  archifyDir = '',
): SlashCommand[] {
  const skillCmds: SlashCommand[] = skills
    .filter((s) => s.valid && (s.description ?? '').trim())
    .map((s) => ({
      name: `skill-${s.name}`,
      label: `/skill-${s.name}`,
      hint: s.description?.trim() || s.target_path.split(/[\\/]/).slice(-2).join('/'),
      template: `请使用技能「${s.name}」来完成下面的任务：\n\n`,
      icon: 'skill',
    }));

  return [
    ...skillCmds,
    {
      name: 'mcp-cti', label: '/mcp-cti', hintKey: 'slash.mcpCti',
      template: '', expand: expandMcpCti, icon: 'skill', disabled: !hasWorkspace,
    },
    {
      name: 'plugin-cti', label: '/plugin-cti', hintKey: 'slash.pluginCti',
      template: '', expand: expandPluginCti, icon: 'skill', disabled: !hasWorkspace,
    },
    {
      name: 'plugin-remove', label: '/plugin-remove', hintKey: 'slash.pluginRemove',
      template: '', localAction: 'plugin-remove', icon: 'clear',
    },
    {
      name: 'self-update', label: '/self-update', hintKey: 'slash.selfUpdate',
      template: '', localAction: 'self-update', icon: 'compact',
    },
    {
      name: 'self-rollback', label: '/self-rollback', hintKey: 'slash.selfRollback',
      template: '', localAction: 'self-rollback', icon: 'compact',
    },
    {
      name: 'skill-cti',
      label: '/skill-cti',
      hintKey: 'slash.ctiHint',
      template: '',
      expand: expandSkillCti,
      icon: 'skill',
      disabled: !hasWorkspace,
    },
    {
      name: 'skill-temp',
      label: '/skill-temp',
      hintKey: 'slash.tempHint',
      template: '',
      expand: expandSkillTemp,
      icon: 'skill',
      disabled: !hasWorkspace,
    },
    {
      name: 'archify-draw',
      label: '/archify-draw',
      hintKey: archifyDir ? 'slash.archifyHint' : 'slash.archifyMissing',
      template: '',
      expand: (d: string) => expandArchifyDraw(d, archifyDir),
      // 不写描述也能发：默认按**当前对话上下文**画（V1 的原意）
      requiresDescription: false,
      icon: 'archify',
      disabled: !hasWorkspace || !archifyDir,
    },
    {
      name: 'subagents',
      label: '/subagents',
      hintKey: 'slash.subagentsHint',
      template: '请用 spawn_subagents 并行调研以下内容，然后汇总给我：\n\n',
      icon: 'subagents',
      disabled: !hasWorkspace,
    },
    {
      name: 'clear',
      label: '/clear',
      hintKey: 'slash.clearHint',
      template: '',
      icon: 'clear',
    },
  ];
}

/** 从输入里解析当前正在输入的斜杠命令片段 */
export function activeSlashQuery(input: string): string | null {
  // 只有「开头就是 /」且还没输入空格时才算在选命令
  const m = /^\/([a-zA-Z0-9_-]*)$/.exec(input);
  return m ? (m[1] ?? '') : null;
}

export interface SlashMenuProps {
  query: string;
  commands: SlashCommand[];
  onPick: (cmd: SlashCommand) => void;
  onClose: () => void;
}

export function SlashMenu({ query, commands, onPick, onClose }: SlashMenuProps) {
  const t = useT();
  const [index, setIndex] = useState(0);
  const ref = useRef<HTMLDivElement>(null);

  const filtered = useMemo(
    () => commands.filter((c) => c.name.toLowerCase().startsWith(query.toLowerCase())),
    [commands, query],
  );

  useEffect(() => {
    setIndex(0);
  }, [query]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (filtered.length === 0) return;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setIndex((i) => (i + 1) % filtered.length);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setIndex((i) => (i - 1 + filtered.length) % filtered.length);
      } else if (e.key === 'Enter' && !e.shiftKey) {
        const cmd = filtered[index];
        if (cmd && !cmd.disabled) {
          e.preventDefault();
          onPick(cmd);
        }
      } else if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [filtered, index, onPick, onClose]);

  if (filtered.length === 0) return null;

  const ICONS = {
    skill: Sparkles,
    subagents: Users,
    clear: Eraser,
    compact: Terminal,
    archify: Shapes,
  } as const;

  return (
    <div className="slash-menu" ref={ref}>
      <div className="slash-head">{t('slash.title')}</div>
      {filtered.map((c, i) => {
        const Icon = ICONS[c.icon];
        return (
          <button
            key={c.name}
            className={`slash-item${i === index ? ' active' : ''}${c.disabled ? ' disabled' : ''}`}
            onMouseEnter={() => setIndex(i)}
            onClick={() => !c.disabled && onPick(c)}
            disabled={c.disabled}
          >
            <Icon size={13} />
            <span className="slash-label">{c.label}</span>
            <span className="slash-hint">{c.hintKey ? i18nT(c.hintKey) : c.hint}</span>
          </button>
        );
      })}
    </div>
  );
}
