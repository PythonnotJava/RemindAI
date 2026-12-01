import 'dart:convert';
import 'dart:io';

/// SKILL.md 的 YAML frontmatter 解析与修复。
///
/// 约定（与 agentskills.io / Claude Skill 一致，但 RemindAI 只认下面这两个键）：
///
/// ```markdown
/// ---
/// name: pdf
/// description: Read, split, merge and fill PDF forms. Use when the user works with .pdf files.
/// ---
/// # PDF
/// 正文……
/// ```
///
/// 规则：
/// - `---` 必须是**第一个非空行**，且要有配对的结束行（`---` 或 `...`）；
/// - 块内至少要有一个 `key: value`，否则视为正文里的水平分割线（不是 frontmatter）；
/// - 支持 `|` / `>` 两种块标量（`ppt-master` 这类技能就是这么写 description 的）；
/// - `name` 与 `description` **必须存在且非空**，否则该技能不合法。
class SkillFrontmatter {
  const SkillFrontmatter({
    required this.name,
    required this.description,
    required this.body,
    this.extra = const <String, String>{},
  });

  /// frontmatter 里的 name（技能显示名 / 路由名）。
  final String name;

  /// frontmatter 里的 description（技能用途，一句话说明"什么时候用"）。
  final String description;

  /// frontmatter 之后的正文（不含分隔线）。
  final String body;

  /// 其他键（version / license / metadata 等），保留但不参与逻辑。
  final Map<String, String> extra;

  bool get isValid => name.trim().isNotEmpty && description.trim().isNotEmpty;
}

/// 解析结果：区分"没有 frontmatter"与"有但缺字段"。
class SkillFrontmatterResult {
  const SkillFrontmatterResult({this.frontmatter, this.errors = const []});

  final SkillFrontmatter? frontmatter;
  final List<String> errors;

  bool get hasFrontmatter => frontmatter != null;

  bool get isValid => frontmatter != null && errors.isEmpty;

  /// 供日志/报错用的一句话说明。
  String get problem {
    if (!hasFrontmatter) return 'SKILL.md 缺少 YAML frontmatter（首行必须是 ---）';
    if (errors.isEmpty) return '';
    return 'SKILL.md 的 frontmatter 不合法：${errors.join('；')}';
  }
}

/// 解析 SKILL.md 的 frontmatter。
///
/// 任何畸形输入都不抛异常：拿不到就返回"没有 frontmatter"。
SkillFrontmatterResult parseSkillFrontmatter(String raw) {
  final text = _normalize(raw);
  final lines = text.split('\n');

  // 定位第一个非空行
  var start = 0;
  while (start < lines.length && lines[start].trim().isEmpty) {
    start++;
  }
  if (start >= lines.length || !_isDelimiter(lines[start])) {
    return const SkillFrontmatterResult();
  }

  // 找结束分隔线
  var end = -1;
  for (var i = start + 1; i < lines.length; i++) {
    if (_isDelimiter(lines[i])) {
      end = i;
      break;
    }
  }
  if (end < 0) {
    // 只有开头没有结尾：当成普通正文
    return const SkillFrontmatterResult();
  }

  final block = lines.sublist(start + 1, end);
  final fields = _parseBlock(block);
  if (fields == null || fields.isEmpty) {
    // `---` 之间没有 key: value —— 是正文里的水平线，不是 frontmatter
    return const SkillFrontmatterResult();
  }

  final name = (fields.remove('name') ?? '').trim();
  final description = (fields.remove('description') ?? '').trim();
  final body = lines.sublist(end + 1).join('\n');

  final errors = <String>[];
  if (name.isEmpty) errors.add('缺少 name');
  if (description.isEmpty) errors.add('缺少 description');

  return SkillFrontmatterResult(
    frontmatter: SkillFrontmatter(
      name: name,
      description: description,
      body: body,
      extra: fields,
    ),
    errors: errors,
  );
}

/// 去掉 frontmatter，只留正文；没有 frontmatter 时原样返回。
///
/// 注入 system prompt 前必须过一遍：否则 `name: … description: …` 会被当成
/// 正文喂给模型，白烧 token。
String stripFrontmatter(String raw) {
  final result = parseSkillFrontmatter(raw);
  final frontmatter = result.frontmatter;
  if (frontmatter == null) return raw;
  final body = frontmatter.body;
  return body.startsWith('\n') ? body.substring(1) : body;
}

/// 生成一段合法的 frontmatter（用于迁移旧技能 / 生成模板）。
String buildSkillFrontmatter({
  required String name,
  required String description,
  String? body,
}) {
  final buffer = StringBuffer()
    ..writeln('---')
    ..writeln('name: ${_quoteIfNeeded(name)}')
    ..writeln('description: ${_quoteIfNeeded(description)}')
    ..writeln('---');
  if (body != null && body.trim().isNotEmpty) {
    buffer
      ..writeln()
      ..write(body.startsWith('\n') ? body.substring(1) : body);
  }
  return buffer.toString();
}

/// 从正文里猜一句 description（迁移用）。
///
/// 跳过标题、引用、表格、代码围栏、分隔线，取第一段实质性文字，压成单行并截断。
String deriveDescriptionFromBody(String body, {int maxLength = 200}) {
  final lines = _normalize(body).split('\n');
  var inFence = false;
  for (final rawLine in lines) {
    final line = rawLine.trim();
    if (line.startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (line.isEmpty) continue;
    if (line.startsWith('#')) continue;
    if (line.startsWith('>')) continue;
    if (line.startsWith('|')) continue;
    if (_isDelimiter(line)) continue;
    if (RegExp(r'^[-*_]{3,}$').hasMatch(line)) continue;

    final plain = _stripInlineMarkdown(line);
    if (plain.isEmpty) continue;
    // 跳过"以下情况应自动激活此技能："这类引导句——它后面才跟真正的用途
    if (plain.endsWith(':') || plain.endsWith('：')) continue;
    return _truncate(plain, maxLength);
  }
  return '';
}

/// 单个技能目录的修复结果。
class SkillFrontmatterFix {
  const SkillFrontmatterFix({
    required this.skillDir,
    required this.action,
    this.detail = '',
  });

  final String skillDir;

  /// added / completed / unchanged / skipped
  final String action;
  final String detail;

  bool get changed => action == 'added' || action == 'completed';
}

/// 给一个技能目录补齐 frontmatter（幂等）。
///
/// - 完全没有 frontmatter → 按目录名 + `.skill_meta.json` 里的描述（没有就从正文猜）补一段；
/// - 有 frontmatter 但缺 name/description → 原地补上缺的键，其余键与正文保持不变。
Future<SkillFrontmatterFix> fixSkillFrontmatter(
  Directory skillDir, {
  bool dryRun = false,
}) async {
  final skillMd = File('${skillDir.path}${Platform.pathSeparator}SKILL.md');
  if (!await skillMd.exists()) {
    return SkillFrontmatterFix(
      skillDir: skillDir.path,
      action: 'skipped',
      detail: '缺少 SKILL.md',
    );
  }

  final raw = await skillMd.readAsString();
  final result = parseSkillFrontmatter(raw);
  final fallbackName = _dirName(skillDir.path);
  final metaDescription = await _readMetaDescription(skillDir);

  if (result.isValid) {
    return SkillFrontmatterFix(
      skillDir: skillDir.path,
      action: 'unchanged',
      detail: result.frontmatter!.name,
    );
  }

  final existing = result.frontmatter;
  final name = (existing?.name.isNotEmpty ?? false)
      ? existing!.name
      : fallbackName;
  final body = existing?.body ?? raw;
  final description = (existing?.description.isNotEmpty ?? false)
      ? existing!.description
      : (metaDescription.isNotEmpty
            ? metaDescription
            : deriveDescriptionFromBody(body).isNotEmpty
            ? deriveDescriptionFromBody(body)
            : '技能 $fallbackName');

  final repaired = existing == null
      ? buildSkillFrontmatter(name: name, description: description, body: raw)
      : buildCompactedFrontmatter(
          name: name,
          description: description,
          extra: existing.extra,
          body: body,
        );

  if (!dryRun) {
    await skillMd.writeAsString(repaired);
  }

  return SkillFrontmatterFix(
    skillDir: skillDir.path,
    action: existing == null ? 'added' : 'completed',
    detail: description,
  );
}

/// 修复某个目录下所有技能（一层子目录）。返回逐项结果。
Future<List<SkillFrontmatterFix>> fixAllSkillFrontmatter(
  Directory root, {
  bool dryRun = false,
}) async {
  final fixes = <SkillFrontmatterFix>[];
  if (!await root.exists()) return fixes;
  await for (final entity in root.list()) {
    if (entity is! Directory) continue;
    fixes.add(await fixSkillFrontmatter(entity, dryRun: dryRun));
  }
  return fixes;
}

/// 保留已有 extra 键，重写 name/description/body。
String buildCompactedFrontmatter({
  required String name,
  required String description,
  required Map<String, String> extra,
  required String body,
}) {
  final buffer = StringBuffer()
    ..writeln('---')
    ..writeln('name: ${_quoteIfNeeded(name)}')
    ..writeln('description: ${_quoteIfNeeded(description)}');
  for (final entry in extra.entries) {
    if (_isComplexValue(entry.value)) continue; // 嵌套结构不重写，避免破坏
    buffer.writeln('${entry.key}: ${_quoteIfNeeded(entry.value)}');
  }
  buffer.writeln('---');
  if (body.trim().isNotEmpty) {
    buffer
      ..writeln()
      ..write(body.startsWith('\n') ? body.substring(1) : body);
  }
  return buffer.toString();
}

// ─── 内部实现 ──────────────────────────────────────────────────

String _normalize(String raw) {
  var text = raw;
  if (text.startsWith('\uFEFF')) text = text.substring(1);
  return text.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
}

bool _isDelimiter(String line) {
  final trimmed = line.trim();
  return trimmed == '---' || trimmed == '...';
}

/// 解析 `key: value` 块；遇到无法识别的行就记进值里（块标量续行）。
/// 返回 null 表示这段不是 YAML 键值块。
Map<String, String>? _parseBlock(List<String> block) {
  final fields = <String, String>{};
  String? currentKey;
  String? blockScalar; // '>' 折叠 / '|' 保留
  final buffer = <String>[];

  void flush() {
    if (currentKey == null) return;
    var value = '';
    if (blockScalar != null) {
      value = blockScalar == '|'
          ? buffer.join('\n')
          : buffer
                .where((l) => l.isNotEmpty)
                .join(' ')
                .replaceAll(RegExp(r'\s+'), ' ');
    } else {
      value = buffer.join(' ').trim();
    }
    fields[currentKey!] = _unquote(value.trim());
    currentKey = null;
    blockScalar = null;
    buffer.clear();
  }

  for (final rawLine in block) {
    if (rawLine.trim().isEmpty) {
      if (currentKey != null) buffer.add('');
      continue;
    }

    // 续行：缩进且当前有 key
    final isIndented = rawLine.startsWith(' ') || rawLine.startsWith('\t');
    if (currentKey != null && isIndented) {
      buffer.add(rawLine.trim());
      continue;
    }

    final match = RegExp(r'^([A-Za-z_][\w.-]*)\s*:\s*(.*)$').firstMatch(rawLine);
    if (match == null) {
      // 不认识的顶层行：如果还在某个键的值里，继续当值；否则放弃整块
      if (currentKey != null) {
        buffer.add(rawLine.trim());
        continue;
      }
      return null;
    }

    flush();
    final key = match.group(1)!;
    final value = match.group(2)!.trim();

    if (value == '>' || value == '|' || value == '>-' || value == '|-') {
      currentKey = key;
      blockScalar = value.startsWith('>') ? '>' : '|';
      continue;
    }

    currentKey = key;
    blockScalar = null;
    buffer
      ..clear()
      ..add(value);
  }
  flush();
  return fields;
}

String _unquote(String value) {
  if (value.length >= 2) {
    if ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))) {
      final inner = value.substring(1, value.length - 1);
      return inner
          .replaceAll(r'\"', '"')
          .replaceAll(r"\'", "'")
          .replaceAll(r'\n', ' ');
    }
  }
  return value;
}

String _quoteIfNeeded(String value) {
  final single = value.replaceAll(RegExp(r'\s+'), ' ').trim();
  final needsQuote =
      single.contains(':') ||
      single.contains('#') ||
      single.startsWith('>') ||
      single.startsWith('|') ||
      single.startsWith('[') ||
      single.startsWith('{') ||
      single.startsWith('*') ||
      single.startsWith('&') ||
      single.startsWith('!') ||
      single.startsWith('-');
  if (!needsQuote) return single;
  final escaped = single.replaceAll(r'\', r'\\').replaceAll('"', r'\"');
  return '"$escaped"';
}

bool _isComplexValue(String value) => value.contains('\n');

String _stripInlineMarkdown(String line) {
  var text = line;
  text = text.replaceAllMapped(
    RegExp(r'!\[([^\]]*)\]\([^)]*\)'),
    (m) => m.group(1) ?? '',
  );
  text = text.replaceAllMapped(
    RegExp(r'\[([^\]]*)\]\([^)]*\)'),
    (m) => m.group(1) ?? '',
  );
  text = text.replaceAllMapped(RegExp(r'`([^`]*)`'), (m) => m.group(1) ?? '');
  text = text.replaceAllMapped(
    RegExp(r'(\*\*|__)(.*?)\1'),
    (m) => m.group(2) ?? '',
  );
  text = text.replaceAllMapped(
    RegExp(r'(\*|_)(.*?)\1'),
    (m) => m.group(2) ?? '',
  );
  text = text.replaceAll(RegExp(r'^[-*+]\s+'), '');
  text = text.replaceAll(RegExp(r'^\d+[.)]\s+'), '');
  return text.replaceAll(RegExp(r'\s+'), ' ').trim();
}

String _truncate(String text, int maxLength) {
  if (text.length <= maxLength) return text;
  final cut = text.substring(0, maxLength);
  final lastSpace = cut.lastIndexOf(' ');
  final base = lastSpace > maxLength * 0.6
      ? cut.substring(0, lastSpace)
      : cut;
  return '${base.trimRight()}…';
}

String _dirName(String path) {
  final normalized = path.replaceAll('\\', '/');
  final idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.substring(idx + 1) : normalized;
}

Future<String> _readMetaDescription(Directory skillDir) async {
  final meta = File(
    '${skillDir.path}${Platform.pathSeparator}.skill_meta.json',
  );
  if (!await meta.exists()) return '';
  try {
    final decoded = jsonDecode(await meta.readAsString());
    if (decoded is Map && decoded['description'] is String) {
      return (decoded['description'] as String).trim();
    }
  } catch (_) {}
  return '';
}
