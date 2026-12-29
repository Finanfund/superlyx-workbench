# SuperLyX Workbench

一套基于 **[LyX](https://www.lyx.org/) 的非官方衍生编辑器**、本地 LaTeX 工作台和独立的 Qt PDF 阅读器。它不是 LyX 官方版本，也不隶属于 Overleaf。公开版保留编辑与审阅的代码，不附带任何作者的论文、账户或服务配置。

**从哪儿看起？** 假设两个人分别把同一个实验参数从 2.0 秒改到了 2.5 和 3.0 秒。只看最终文件不会知道两边都改过。工作台能把共同基线、当前手稿和候选并排摆出来，再让你查看合并稿，而不是直接覆盖论文。

- [工作台实录：读源文件、看图、切换副本并比较三份手稿](docs/media/workbench-tour.webm) · [工作台截图](docs/media/workbench.png) · [共同基线截图](docs/media/review.png)

https://github.com/user-attachments/assets/aa7633bf-c243-4789-a78f-a15129e4c550

- [原生 PDF 阅读器实录：适宽、翻页、双色曲线在深色纸面上的表现和并排阅读](docs/media/native-reader-tour.webm) · [双页视图](docs/media/native-reader.png)

https://github.com/user-attachments/assets/7a0de1ef-e114-410d-9b02-35f61bd2ea8f

- [演示说明与离线观看页](docs/tour.html) · [构建步骤](docs/BUILD.md) · [许可证与上游归属](docs/THIRD_PARTY.md)

### 直接试一遍，不需要账号

安装 Node.js 22 或以上，在仓库根目录执行：

```sh
node examples/demo-server.mjs
```

浏览器打开终端打印的本机地址。在文件树里打开 `article.tex` 和 `figures/response.svg`。切到另一份本地副本，再点「处理冲突」→「显示共同基线」→选一个版本；最终改动只停留在页面草稿。停止示例用 Ctrl+C。**这个演示不需要 npm 安装，不会连接 Overleaf、模型服务或任何其他网站。** 项目应答由本地内存样例提供；浏览、预览、主题和差异界面使用的是实际工作台，不是另画的演示页面。

### 仓库里有什么

| 组件 | 适合用来做什么 |
| --- | --- |
| `lyx/` | 在 LyX 原生文档模型上编辑公式和结构；衍生功能包括大纲折叠控制、PDF 预览及更谨慎的 TeX 导入。保留上游文件署名和版权。 |
| `workbench/` | 比较本地与候选文件树，预览源文件和图片，审查文字/格式改动，准备合并；代码中另提供需自行配置的 Git 同步。 |
| `pdf-reader/` | 用 Qt PDF 渲染本地文档；支持单/多页、适宽、纸面颜色、文本选择与批注。独立阅读器和编辑器共享部分渲染代码。 |
| `examples/` | 完全合成的脉冲衰减笔记、可查看的双页 PDF 和只绑定回环地址的演示服务。 |

编辑器的上游基线是 **LyX 2.5.2~dev**，不是对某个稳定版的官方更新。此首版以**源码**发布；没有预编译 EXE，也不打包 Qt、TeX 发行版、商业 SDK、字体或账号。支持的原生构建路径是 Windows x64 / MSVC 2022；其他平台未在本版验证。没有真实项目的远程同步实录，也不能把演示当成真实账号同步已经验证的证据。
