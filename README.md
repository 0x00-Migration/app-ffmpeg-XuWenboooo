# FFmpeg 媒体工作台 1.1.1

面向 Dopame OS Linux x86_64 的本地视频工具。用系统文件选择器导入视频，查看时长、分辨率与编码，转换 WebM、按区间剪辑，或保存 MP3 音轨。

## 从仓库根构建

在 Ubuntu 24.04 x86_64 使用 Bun 1.4.5、acdev 0.1.3、Python 3.12、GNU binutils 与 coreutils。根目录的 Bun 工作区只依赖仓库内的应用源码。下列前三条命令与赛方模板的构建顺序一致，第四条复核实际输出。

```sh
bun install --frozen-lockfile
acdev check --platform linux
acdev build
python3 packaging/verify.py
```

桌面可直接安装生成的 SDK 目录。在正常 Dopame 会话运行 `acdev install .acde`，然后从应用列表打开“FFmpeg 媒体工作台”。保留安装所引用的目录。指定自定义 SDK 输出目录时使用 `FFMPEG_ACDEV_OUT="$PWD/custom" acdev build --out "$PWD/custom"`。

同一次构建还会生成 `release/ffmpeg-workbench-1.1.1-linux-x86_64.tar.gz`。候选归档 SHA-256 见 [发布锁](packaging/RELEASE.json)。在来宾解包后运行 `sh ffmpeg-workbench/install.sh`。安装器校验包内文件并把应用放入按内容固定的用户目录。SDK 目录由 acdev 生成，独立归档另含安装脚本和校验清单。核验脚本逐文件比较两个输出并核验 ELF 的执行权限。

## 上游、适配与服务

使用未修改的 FFmpeg n8.1，提交 `9047fa1b084f76b1b4d065af2d743df1b40dfb56`。本次 FFmpeg 和 FFprobe 构建采用 LGPL-2.1-or-later，并保留组件通知；链接的 libvpx、Opus、LAME 各按随包许可分发。许可证、署名、对应源码、链接对象、原始参数与离线重建方法随包提供。[FFmpeg 上游](https://ffmpeg.org/) · [许可](LICENSE) · [依赖版本](workbench/DEPENDENCIES.json) · [重建与静态重链接](workbench/distribution/REBUILD.md)

| 迁移改动 | 原因与入口 |
|---|---|
| 中文桌面界面与系统打开、另存 | 把 CLI 操作映射为带名称的控件。来源文件分块导入，成品保存到用户所选位置。[界面](workbench/app/index.html) · [文件操作](workbench/app/app.js) |
| 同源任务服务与包内子进程 | 平台 Bun 后端经 acdev 生成的监听适配器和私有 Unix 域套接字提供同源 API。后端以参数数组启动包内 FFmpeg、FFprobe，通过输出解析媒体信息和转码进度。临时文件位于 ACDE_APP_DATA，不需要外部服务、端口设置、密钥或现场安装。[后端](workbench/app/server.ts) |
| WebM 后端 URL 预览 | 生成 VP9/Opus WebM，并响应标准字节范围请求，支持播放、暂停和定位。该来宾上的 H.264 输入可读取和转码。 |
| 构建时装配原生工具 | acdev 0.1.3 的原始后端构建可能漏掉独立 ELF。根构建调用源码流水线、核对候选归档哈希，再向 SDK 目录装配原生程序、前端与分发材料。[装配入口](packaging/stage.py) |

## 四项验收

使用随源码的 [样片生成脚本](workbench/validation/make-fixture.sh) 生成 36 秒测试片。测试宿主的 FFmpeg 用来生成样片和独立读回；应用运行使用包内命令。

| 用户操作 | Dopame OS 2026.11.22 回归判据 |
|---|---|
| 点击“选择视频”，在系统对话框打开样片 | 显示 36.00 秒、1280 × 720、H.264，与随包 FFprobe 相同 |
| 点击“转码为 WebM”，观察实时进度，再播放、暂停、移动播放进度、继续 | 任务结束前可见多次进度变化。成品为 36.018 秒 VP9/Opus WebM，播放时画面推进，暂停后稳定，定位后改变 |
| 将起止时间设为 5.3、9.1 秒，剪辑后用系统对话框另存 | 外部读回为 3.808 秒，五个采样帧分别对齐源片第 159、168、204、255、272 帧 |
| 点击“提取 MP3”，指定系统保存位置，随后从该位置重新打开 | 单音轨 48 kHz MP3，36.048 秒，包含源片 768 Hz 校准音；用户保存文件与外部读回摘要一致 |

关闭前保存需要保留的结果。表内具体数值来自基础版 1.0.0 的双来宾记录，1.1.1 独立复验应绑定新的候选归档 SHA-256。 [验收驱动与复跑方法](workbench/validation/README.md)

## 新功能、总管与 AI 工具

“批量与精细处理”提供四项候选能力。

| 功能 | 操作与独立读回 |
| --- | --- |
| 批量队列 | 逐批选取或追加视频，启动顺序队列。损坏输入单独报错，其他合格输入继续。对每个成品通过系统对话框保存，外部比对 VP9 和原时长。取消保留已完成项，停止后续项。 |
| 输出大小预算 | 导入视频，填写 KiB 上限并压缩。工作台保留完整时长并按实际文件大小检查上限，超出则以更低码率重试。预算过小时提示增大上限。独立验收核对文件字节数和时长。 |
| 自动场景剪辑 | 导入具有明显硬切的视频，运行场景检测，在检测结果选择一段并生成。使用“保存片段”导出 WebM。独立核对检测时间和源片画面对齐。 |
| 音频响度 | 指定 -24 至 -12 LUFS，通过两遍 EBU R128 标准化输出 MP3，再测量成品。页面同时呈现原始、目标和实测输出响度，外部可再跑响度分析。在短音频或接近静音时报告无有效响度。 |

界面沿用具名按钮和状态区。候选的 `GET /api/capabilities` 描述自身同源任务契约，包括启动、查询进度和取消。该 0.1.3 构建的官方接口模式仍使用 `WAITING_FOR_OFFICIAL_API`。语义总管代操作和官方动作计分都待对应真实验收。

使用 Codex 编写和审查迁移适配、构建脚本及自动化测试。运行中的作品在本机执行媒体处理，无外部 AI 服务、模型或账户依赖。
