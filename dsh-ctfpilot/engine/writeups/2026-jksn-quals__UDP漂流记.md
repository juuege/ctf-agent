# 2026-jksn-quals UDP漂流记——自定义 UDP 协议乱序重组

- 题型: forensics
- 题目: UDP漂流记（2026 第六届极客少年挑战赛 MISC，challenge.pcap）
- 识别信号: pcap 含两类 UDP 流量——源 54321→目的 8888 的固定端口有效流量与随机端口 garbage_payload 干扰流量、有效包 payload 带 5 字节固定头部（type + seq + data）、题面明示「UDP 无连接乱序 + 干扰」
- 核心技术链: scapy 过滤有效端口对、5 字节头解析（[0]=type，[1:3]=BE seq，[5:]=data）、按 type 分类（HTML 与 PNG 两类）、按 seq 排序拼接还原文件
- 失败原因: 没过滤干扰流量直接拼（垃圾数据混入）、seq 是 2 字节大端没注意、拼接顺序按包序（乱序传输必须按 seq）
- 可迁移模式: 自定义协议重组成套：端口/头长/字段序 三定位 → type 分流 → seq 排序 → 魔术字节校验产物；UDP 取证的证据永远是「流量的结构化字段」而非包序
- 变体预测: header 更长含 CRC/总长字段、分片 MD5 校验、干扰流量伪装成同端口
- 标签: 识别信号=固定端口UDP+5字节自定义头+干扰流量；陷阱类型=拼包序不排seq+混入干扰；可迁移模式=端口/字段/type/seq四件套；变体预测=CRC字段/伪装干扰
- 结果: SOLVED（人工复盘学习，来源 mengxiblog.top geekyouth-2026-qual）
- flag: flag:2026_asfdasfedt123:

## 解法

步骤: ①rdpcap 后滤 UDP sport==54321 and dport==8888
步骤: ②逐包解 header：ptype=p[0]，seq=int.from_bytes(p[1:3],'big')，data=p[5:]
步骤: ③ptype==0x02 的分片入 dict[seq]=data，sorted(dict) 顺序拼接
步骤: ④PNG 魔术字节开头校验，写盘打开读 flag

## 一得

乱序 UDP 的还原顺序由 seq 字段决定而不是抓包顺序——解析头部结构（type/seq/len）永远是自定义协议取证的第一动作。
