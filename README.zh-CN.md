# WebHelm — 使命必达的浏览器自动化

[English](README.md) | 简体中文

**你浏览，Agent 完成任务。**

**使命优先 · Agent 优先 · 人始终掌控**

WebHelm 的核心目标不是让 AI 学会操作浏览器，而是让 AI Agent 完成用户交付的任务。自愈、并行执行、人机协作和人工控制等能力，都围绕这一目标设计。

![WebHelm 产品价值结构：自愈、用户体验和开放生态](docs/images/product-value.zh-CN.svg)

*100% 任务完成率是我们的设计目标，并非实测成功率或承诺。*

## 使命优先：为完成任务而生

执行路径可以改变，任务目标始终不变。

![任务恢复闭环：准备、执行、验证、恢复或报告阻塞](docs/images/mission-recovery.zh-CN.svg)

- **Keep Alive（保持在线）**：让支持的网站保持就绪，及时发现登录问题。
- **可编程操作与可扩展 Helpers**：让 Agent 灵活适应不同的网页与任务。
- **Actions 市场**：复用网站专属工作流，无需每次从头实现。
- **HealAgent（自愈 Agent）**：在原浏览器 Session 中诊断并恢复受支持的 Action 故障，再验证执行结果。

在 Chrome 工具栏启用 **Keep Alive Sites**，并在 **Advance → Setup** 中配置可信的 HealAgent。

## Agent 优先：让 Agent 自主工作

- **互不打扰**：正常执行期间，Agent 在专属标签页中工作，不抢占用户的浏览焦点。
- **并行执行**：多个 Agent 可在各自独立的浏览器 Session 中同时工作。
- **不绑定特定 Agent**：通过代码、Helpers 和 Actions 扩展兼容 Agent 的能力。

## 人始终掌控：协作完成任务

自主执行并不意味着排除用户。遇到需要判断、登录、授权或审核的任务，用户可以随时参与。

- **Human-in-the-loop（人在回路）**：查看进度、响应协助请求、介入或停止任务。
- **Design Mode（协作模式）**：在 ChatGPT 对话的同时，与 Agent 操作同一个真实网站。

可以独立工作时互不打扰，需要协作时共同完成任务。

## Actions 市场

在 **Advance → Actions** 中安装官方、社区或本地 Actions。启用 **Help improve Actions** 后，HealAgent 可保存修复建议供审核，帮助后续任务更顺利地完成。

![Actions 市场闭环：安装、执行、恢复、提出修复建议、审核和改进](docs/images/marketplace-loop.zh-CN.svg)

[浏览官方 Actions](https://github.com/lalalic/webhelm-actions) · [开发自己的 Actions](https://github.com/lalalic/webhelm-actions/blob/main/platforms/NEW_PLATFORM.md)

## 快速开始

这是可选的 Rust 实现，默认 [Node.js Runtime](https://github.com/lalalic/webhelm/tree/main) 在 `main` 分支维护。

告诉你的 Agent：

> 安装 [Rust 版 WebHelm Skill](https://github.com/lalalic/webhelm/tree/rust/skills/webhelm)，然后执行 setup，并验证 WebHelm 可以正常使用。

然后交给它一个任务：

> 使用 WebHelm 帮我研究这个主题，在我继续浏览网页的同时完成调研，并总结结果。

需要兼容的 Agent、设备已有的 Node.js（支持 SQLite）、Google Chrome、Git 和 tar。原生发行版支持 macOS 和 Linux（Intel 和 ARM64），无需在用户设备上编译 Rust。

通过 Agent 的 Skill 安装功能安装 Rust 版 WebHelm Skill，然后在已安装的 Skill 目录中执行：

```sh
sh scripts/install-global-cli.sh
export PATH="$HOME/.local/bin:$PATH"
webhelm setup
webhelm status
```

Setup 获取适用于当前设备的已发布 Rust Runtime。首次安装后，在 WebHelm Chrome Profile 中登录需要使用的网站。

## 信任与使用边界

自愈依赖受支持的 Actions、已配置的 Provider 以及可靠的结果验证。登录和授权要求仍然适用；Keep Alive 无法保证网站始终处于登录状态。修复建议必须经过审核才能应用或发布。并发能力受可用容量及网站限制影响。Design Mode 需要兼容的 Chrome Split View 和正在使用的 ChatGPT 对话。

浏览器 Session 在本地运行。新安装默认启用有限的假名化统计，可关闭。官方 Actions 可以免费安装，部分 Actions 和第三方服务可能产生费用。请仅安装可信的 Actions 和 Provider。

[隐私政策](PRIVACY.md) · [WebHelm Skill](skills/webhelm/SKILL.md) · [版本发布](https://github.com/lalalic/webhelm/releases) · [问题反馈](https://github.com/lalalic/webhelm/issues) · [开发者参考](docs/maintainer-reference.md) · [Browser Helpers](docs/browser-helpers.md) · [Action 契约](docs/action-contract.md)
