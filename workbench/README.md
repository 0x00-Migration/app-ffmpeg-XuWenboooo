# FFmpeg 媒体工作台 1.1.0

Dopame OS x86_64 的本地视频工具。界面操作会启动随包 FFmpeg 8.1、FFprobe 8.1。可选择本地视频，转换 WebM、剪出片段或提取 MP3。

## 安装与启动

在普通用户的 Dopame OS 会话中运行以下命令。安装器核对包内清单，将文件复制到用户数据目录下的稳定位置，再调用官方 acdev 安装。可在桌面应用列表打开“FFmpeg 媒体工作台”。

```sh
tar -xzf ffmpeg-workbench-1.1.0-linux-x86_64.tar.gz
sh ffmpeg-workbench/install.sh
```

## 五步上手

1. 点击“选择视频”，在系统选择器打开带音轨的 MP4。查看时长、分辨率和视频编码。
2. 点击“转码为 WebM”，观察任务运行中的百分比，再用播放器播放、暂停、拖动进度并继续。
3. 填入开始和结束秒数，发起剪辑。任务完成后选择保存，在系统对话框中指定输出位置。
4. 点击“提取 MP3”，完成后通过系统对话框保存音频。
5. 用独立播放器或 ffprobe 重新打开导出文件。内置预览通过应用自己的媒体 URL 播放 WebM；平台 H.264 预览能力有限，原视频仍可导入并作转换输入。请在关闭窗口前保存所需成品。

## 从源码构建

完整源码目录包括 app/、scripts/、distribution/、validation/。Linux x86_64 构建使用 acdev 0.1.3、Bun、Python 3.11 或更新版本、GNU binutils 和 GCC。已验 GNU GCC 13.3、binutils 2.42。将 acdev、bun 置于 PATH，再执行以下命令。可选的输出目录作为第一个参数传入。

```sh
bash scripts/build.sh
sha256sum dist/ffmpeg-workbench-1.1.0-linux-x86_64.tar.gz
```

构建脚本调用官方构建器，把两个 ELF 装入包内后端目录，检查成包字节、ELF 架构、执行位、动态依赖、资源摘要及静态链接材料。dist/build-audit.json 记录结果。源码工作目录中的 distribution/ 对应解包后的 distribution-source/，许可文本位于 licenses/。用其中的 rebuild-native.sh 从 FFmpeg 上游源码构建可替换命令；用 relink/ 的对象材料离线重新链接发布的两个程序。

## 核心验收入口

在新官方覆盖盘中把同一个 tar 作为普通用户安装。由桌面应用入口发起四个业务流程。F01 比对选中文件的 ffprobe 元数据；F02 在任务结束前采集进度，并验证成品播放器帧推进、暂停、定位、恢复；F03 按时间段导出，独立对齐源片画面及测量时长；F04 校验系统保存的 MP3 编码、音轨、时长与摘要。可复用的驱动和样本生成器在 validation/。每次运行使用新的输出目录，原始操作、实际产物、包哈希和复验数据保存在源码交付的 evidence/ 中。

## 批量与精细处理

- **批量转码**。用系统选择器添加最多 32 个视频。仍可再次选择并追加。任务逐项执行，完成项单独使用系统保存。损坏文件的错误显示在队列中。取消会停掉当前项和未开始项。
- **预算压缩**。导入视频后填写整数 KiB 上限，再生成并预览 WebM。处理以码率估算起步，最多尝试四次，按实际字节核对上限。输出保留完整时长，音频轨使用低码率单声道 Opus；预算不可达时报告失败。
- **场景剪辑**。设阈值后运行 FFmpeg 场景检测，选择一个时间段生成片段，再从导出区用系统对话框保存。较低阈值对变化更敏感。
- **响度标准化**。设置 -24 到 -12 LUFS 目标。应用测量音轨、进行 EBU R128 标准化、再分析 MP3 成品。页面显示输入及输出 LUFS 和输出真峰值。短于测量条件或接近静音的音轨显示错误。

调试时 `/api/capabilities` 列出自身同源业务操作、进度查询和取消入口。这个构建的官方动作适配仍处于 `WAITING_FOR_OFFICIAL_API`；真实总管评分需单独实测。

## 来源、署名与实现

上游 FFmpeg n8.1 对应提交 9047fa1b084f76b1b4d065af2d743df1b40dfb56。编解码使用 libvpx、Opus、LAME，逐项版本和许可见 DEPENDENCIES.json 和 LICENSE。原版 FFmpeg 命令保留，上层新增中文界面、文件分块传输、同源任务 API、进程生命周期管理和结果保存。Codex 用于编写适配层、测试、构建和整理证据。未接入外部推理服务。

[FFmpeg 上游](https://ffmpeg.org/) · [FFmpeg 许可](https://ffmpeg.org/legal.html)
