# FFmpeg 8.1 原生程序重建与重新链接

发布的两个命令使用 FFmpeg 8.1 未修改源码。启用了 libvpx、libopus、libmp3lame、场景检测滤镜 scdet 和 EBU R128 响度滤镜 loudnorm；空输出分析启用 wrapped_avframe 编码器。关闭了 GPL、version3、nonfree 和网络，libc、libm 使用操作系统动态库。FFmpeg 及三个编解码库的对应原版源码和 Ubuntu 修订均保存在 sources/。FFmpeg 上游签名及验证记录位于本目录。许可和署名在发布包 licenses/。

在 Linux x86_64 上，用 Ubuntu 24.04 的 gcc 13.3、GNU binutils 2.42、make、nasm、pkg-config、libc6-dev、libvpx-dev 1.14.0-1ubuntu2.3、libopus-dev 1.4-1build1、libmp3lame-dev 3.100-6build1 重编。运行 `bash rebuild-native.sh <新目录>`。脚本采用已验发布配置，重新生成两个 CLI。原始 configure 内包含其临时构建路径，因而换目录的源码重编不承诺二进制哈希相同。修改编解码库时可用 dpkg-source -x 对应 .dsc 展开含 Ubuntu 补丁的源码，在其源码目录以 dpkg-buildpackage 构建对应开发包，然后重编 FFmpeg。

relink/ffmpeg-8.1-relink.tar.gz 内含两个 CLI 的全部链接对象、FFmpeg 静态库、实际使用的三项外部静态库和原始顺序的链接参数。解包到空目录运行 `sh relink/relink.sh`。可替换静态库或对象后再次链接；原始对象在已验工具链产生的两个哈希均与随包 ELF 相同，见 relink/verification.json。该应用通过 Bun 的子进程参数调用独立命令，运行时无需安装宿主 FFmpeg。用于重新链接的程序源、对象和库一并随包交付。

FFmpeg、LAME 及依赖的许可条件和编解码专利是不同事项。公开发行范围由发布者确认。本地交付不代表赛方接受或授予专利许可。
