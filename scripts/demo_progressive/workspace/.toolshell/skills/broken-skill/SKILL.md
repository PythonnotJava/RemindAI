---
description: 测试用坏技能：frontmatter 缺少 name 字段，应当被技能索引过滤掉。
---
# 坏技能（broken-skill）

这个技能用于测试索引过滤：frontmatter 里只有 description，没有 name。

预期表现：技能索引阶段应当把它过滤掉或标记为无效，而不是让它以空名字进入候选列表。

## 用途

- 验证 `parse_frontmatter` 缺少 name 时返回 None；
- 验证列表接口对无效技能不崩溃、不产生空条目。

## 正文

故意保持很短。它不参与「读全文」成本度量，只用于过滤路径的正确性验证。
