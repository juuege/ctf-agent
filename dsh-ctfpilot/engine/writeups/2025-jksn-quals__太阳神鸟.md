# 2025-jksn-quals 太阳神鸟——图片文件头/尺寸修复看全图

- 题型: forensics
- 题目: 太阳神鸟（2025 第五届极客少年初赛 MISC，taiyangshenniao.png 只见一半）
- 识别信号: 图片打开只显示一半（下半/右侧缺失或纯色）、文件实际字节数远大于显示区域应有体积、题面「收到了一半，找到另一半」
- 核心技术链: WinHex 查 PNG IHDR（宽高字段）、比对文件实际数据量 vs 显示尺寸（数据在、显示区域小 = 高度/宽度字段被改）、恢复正确尺寸值看全图
- 失败原因: 只修文件头 magic（PNG 头没坏，坏的是尺寸字段）不看 IHDR 结构、新高度算错（IHDR 的 CRC 也要一并修或忽略报错）、以为图就是一半内容不会画蛇添足
- 可迁移模式: PNG 结构化修复定位表：magic 坏→修 8 字节头；显示不完整→查 IHDR 的 width/height（字节 16-23）；尾部数据丢失→补 IEND；多图隐藏→binwalk/foremost 分离。半图题 90% 是 IHDR 尺寸字段攻击面
- 变体预测: 高度被改小同 JPEG（改 SOF0 段）、宽字节序颠倒、APNG 隐藏帧
- 标签: 识别信号=只显示一半+文件偏大+题面暗示另一半；陷阱类型=只修magic不修IHDR+CRC忽略；可迁移模式=PNG修复定位表+IHDR尺寸段；变体预测=JPEG SOF0/APNG帧
- 结果: SOLVED（人工复盘学习，来源 mengxiblog.top geekyouth-2025-qual）
- flag: flag:{sadas56asdasxczx}

## 一得

「图片只显示一半」的第一怀疑永远是 IHDR 的像素尺寸字段——文件体积没变小，数据都在，只是显示窗口被改小了；PNG 的第 16-23 字节（width/height 大端）就是题眼。
