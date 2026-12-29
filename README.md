<div align="center">
  <img src="yu/logo.png" alt="RemindAI Logo" width="128" />
  <h1>RemindAI Agent</h1>
  <p>
    <img src="https://img.shields.io/badge/Node.js-20.14.0-339933.svg?logo=node.js&logoColor=white" alt="Node.js" />
    <img src="https://img.shields.io/badge/pnpm-11.8.0-F69220.svg?logo=pnpm&logoColor=white" alt="pnpm" />
    <img src="https://img.shields.io/badge/npm-10.7.0-CB3837.svg?logo=npm&logoColor=white" alt="npm" />
    <img src="https://img.shields.io/badge/Rust-1.96.0-000000.svg?logo=rust&logoColor=white" alt="Rust" />
    <img src="https://img.shields.io/badge/Cargo-1.96.0-000000.svg?logo=rust&logoColor=white" alt="Cargo" />
    <img src="https://img.shields.io/badge/rust--version-1.77-orange.svg" alt="Minimum Rust Version" />
    <img src="https://img.shields.io/badge/Tauri_CLI-2.13.0-FFC131.svg?logo=tauri&logoColor=black" alt="Tauri CLI" />
    <a href="https://github.com/PythonnotJava/RemindAI">
      <img src="https://img.shields.io/github/stars/PythonnotJava/RemindAI?style=flat&logo=github&label=Stars&color=yellow" alt="GitHub Stars" />
    </a>
</p>
</div>


## 更新解读

> 须知：我们没有做V1版本的配置和记录兼容，请见谅。

RemindAI V2采用rust+Tauri2.0实现，兼具性能和速度（**启动内存占用仅仅8.7MB**）。

这次更新，除了架构上，我们带来了**更强大的Herness工程**，并且砍掉了大部分没有用的功能，欢迎体验。

我们目前仍仅提供Windows测试的编译版本，其他系统请根据依赖自行测试编译。对于软件本地完整依赖（包含Herness工具依赖）请阅读[dependencies.txt](dependencies.txt)。

[下载 Windows 便携版](https://github.com/PythonnotJava/RemindAI/releases/latest) · [快速上手](how_to_work.md) · [插件、MCP 与版本切换](how-to-design/agent-extensions.md) · [更新记录](CHANGELOG.md)

## 软件绑定技术库或者软件说明（按随机顺序）

- [archify](https://github.com/tt-a1i/archify)：提供的`\archify`命令根据上下文内容进行流程图生成
- [rtk](https://github.com/rtk-ai/rtk)：内置`rtk`命令用于token节省
- [ripgrep](https://github.com/BurntSushi/ripgrep)：增强匹配的实用工具
- [qdrant](https://github.com/qdrant/qdrant)：配合长期记忆进行快速索引
- [hiyori_free](https://www.live2d.com/en/learn/sample/momose-hiyori/)：我们从V1版本的像素精灵图换成了更为精致live2d模型，从而给软件带来了丰富灵魂。该素材`hiyori_free`仅为演示参考，请尊重版权许可。

## 致谢

- 感谢 **Yu** 为 RemindAI 设计了精巧灵动的 Logo，为产品注入了鲜活的生命力。

## 旅程

RemindAI创建于2026.03，为了工作需要或者明显bug反馈时我可能会更新且可能偶尔同步一下源代码。 

## 许可证

[MIT License](LICENSE) — Copyright (c) 2026 PythonnotJava