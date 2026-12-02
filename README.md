# FFmpeg 媒体工作台 1.0.0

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

同一次构建还会生成可独立分发的 `release/ffmpeg-workbench-1.0.0-linux-x86_64.tar.gz`，共 34,163,738 字节，SHA-256 为 `a473e9e8942b5cc9653d119ae8e6bbd1ebea7a8bb25a29efde0018c522d22f22`。在来宾解包后运行 `sh ffmpeg-workbench/install.sh`。该安装器校验包内文件并将应用放入按内容固定的用户目录。SDK 目录由 acdev 生成；独立归档另含安装脚本和校验清单。核验脚本逐文件比较两个输出，并分别核验两个 ELF 的执行权限。

## 上游、适配与服务

使用未修改的 FFmpeg n8.1，提交 `9047fa1b084f76b1b4d065af2d743df1b40dfb56`。本次 FFmpeg 和 FFprobe 构建采用 LGPL-2.1-or-later，并保留组件通知；链接的 libvpx、Opus、LAME 各按随包许可分发。许可证、署名、对应源码、链接对象、原始参数与离线重建方法随包提供。[FFmpeg 上游](https://ffmpeg.org/) · [许可](LICENSE) · [依赖版本](workbench/DEPENDENCIES.json) · [重建与静态重链接](workbench/distribution/REBUILD.md)

| 迁移改动 | 原因与入口 |
|---|---|
| 中文桌面界面与系统打开、另存 | 把 CLI 操作映射为带名称的控件。来源文件分块导入，成品保存到用户所选位置。[界面](workbench/app/index.html) · [文件操作](workbench/app/app.js) |
| 同源任务服务与包内子进程 | 平台 Bun 后端经 acdev 生成的监听适配器和私有 Unix 域套接字提供同源 API。后端以参数数组启动包内 FFmpeg、FFprobe，通过输出解析媒体信息和转码进度。临时文件位于 ACDE_APP_DATA，不需要外部服务、端口设置、密钥或现场安装。[后端](workbench/app/server.ts) |
| WebM 后端 URL 预览 | 生成 VP9/Opus WebM，并响应标准字节范围请求，支持播放、暂停和定位。该来宾上的 H.264 输入可读取和转码。 |
| 构建时装配原生工具 | acdev 0.1.3 的原始后端构建可能漏掉独立 ELF。根构建调用冻结源码流水线、校验产物，再向 SDK 目录装配原生程序、前端与分发材料。[装配入口](packaging/stage.py) |

## 四项验收

使用随源码的 [样片生成脚本](workbench/validation/make-fixture.sh) 生成 36 秒测试片。测试宿主的 FFmpeg 用来生成样片和独立读回；应用运行使用包内命令。

| 用户操作 | 在 Dopame OS 2026.11.22 的预期与已测值 |
|---|---|
| 点击“选择视频”，在系统对话框打开样片 | 显示 36.00 秒、1280 × 720、H.264，与随包 FFprobe 相同 |
| 点击“转码为 WebM”，观察实时进度，再播放、暂停、移动播放进度、继续 | 任务结束前可见多次进度变化。成品为 36.018 秒 VP9/Opus WebM，播放时画面推进，暂停后稳定，定位后改变 |
| 将起止时间设为 5.3、9.1 秒，剪辑后用系统对话框另存 | 外部读回为 3.808 秒，五个采样帧分别对齐源片第 159、168、204、255、272 帧 |
| 点击“提取 MP3”，指定系统保存位置，随后从该位置重新打开 | 单音轨 48 kHz MP3，36.048 秒，包含源片 768 Hz 校准音；用户保存文件与外部读回摘要一致 |

关闭前保存需要保留的结果。双来宾验收绑定上面的分发包 SHA-256，含从桌面打开、文件对话框、媒体回读和退出重开。[验收驱动与复跑方法](workbench/validation/README.md)

## 新功能、总管与 AI 工具

本版申报意向为四项基础迁移。GUI、任务反馈和导出服务属于基础适配，当前申报的原创加分项为零。界面提供“选择视频”“转码为 WebM”“开始时间（秒）”等可访问名称。普通自动化独立完成四项；总管完成全流程及官方直接调用的加分均待对应真实验收。本版本声明的官方总管直接调用动作为零。

使用 Codex 编写和审查迁移适配、构建脚本及自动化测试。运行中的作品在本机执行媒体处理，无外部 AI 服务、模型或账户依赖。
