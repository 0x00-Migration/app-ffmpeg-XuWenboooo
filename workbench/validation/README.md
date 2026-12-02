# 安装包验收

由 Ubuntu x86_64 宿主运行下列命令。宿主需要 acdev、Python、FFmpeg、FFprobe 和生成样片所用的 DejaVu Sans Mono 字体。先用官方 `acdev vm start` 从已验证的 Dopame OS 基础镜像创建新的覆盖盘，配置并通过正常 greeter 登录测试账号 `dopame`。本轮适用的镜像与会话见相应证据目录的启动记录。

```bash
export ACDEV_VM_DIR=/path/to/new-overlay
export ACDEV_VM_TRANSPORT=vsock
bash validation/make-fixture.sh '/tmp/Moving timeline 01.mp4'
mkdir -p evidence/local
bash validation/install-test.sh dist/ffmpeg-workbench-1.0.0-linux-x86_64.tar.gz \
  '/tmp/Moving timeline 01.mp4' evidence/local/run-01 run-01
python3 validation/installed_ui.py evidence/local/run-01 run-01
python3 validation/verify_media.py evidence/local/run-01 '/tmp/Moving timeline 01.mp4'
python3 validation/desktop_audit.py evidence/local/run-01
```

`install-test.sh` 经 `runuser` 以 `dopame` 身份执行包里的安装说明，并核对安装目录内容摘要。`installed_ui.py` 从应用列表打开已安装工作台，使用 acdev 控件驱动和 QEMU 实际键鼠输入，经过 `xdg-desktop-portal-gtk` 打开并保存文件。部分常规布局操作使用页面 DOM 定位。播放证据由实际桌面截图的画面区域以及浏览器解码帧计数组成。宿主回读程序使用独立版本的 FFmpeg 和 FFprobe，核对剪辑的五帧与源时间轴，对音频解码测量频率，并重算原生保存文件摘要。

独立复验用新的 `ACDEV_VM_DIR`、来宾登录和证据目录。`bash validation/independent-build.sh <新证据目录>` 在单独的源码副本中执行 README 构建，并与主归档逐字节比较。`rebuilt-archive-path.txt` 记录可按同一流程安装的复验成包。每次重试保留前轮原始记录，单独使用运行标识。
