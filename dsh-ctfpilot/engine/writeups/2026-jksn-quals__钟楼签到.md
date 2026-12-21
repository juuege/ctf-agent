# 2026-jksn-quals 钟楼签到——Base64 后逐字符 ASCII-2 位移

- 题型: reverse
- 题目: 钟楼签到（2026 第六届极客少年挑战赛 REVERSE 签到）
- 识别信号: exe 运行字符串提示「64 runes（64 符号古卷）」「turn back by two ticks（倒拨两格）」、密文串形似 Base64 但解码失败、程序里 gate_seal 由连续 mov rax, imm64 指令逐 8 字节压栈加载
- 核心技术链: PowerShell strings 提取提示、mov rax imm64 栈加载的密文拼接（48 B8 <8字节> 48 89 45 xx 模式逐段抠）、Base64 前先对每字符 ord+2 还原、base64 decode
- 失败原因: 直接把 gate_seal 当 Base64 解（先 -2 再 b64 才对，顺序反了）、imm64 段拼接顺序按地址从低到高错序
- 可迁移模式: 「先变形后编码」双步混淆：解码前必须逆掉变形——提示文案（64 runes / 回拨）就是变形描述；imm64 栈加载密文的固定指令模式 48 B8..48 89 45 可脚本化提取
- 变体预测: 位旋转（ROL/ROR）代替加减、Base32/85 变体、运行时动态解密（静态抠不到密文需 trace）
- 标签: 识别信号=64符号话术+形似b64解不开+imm64压栈密文；陷阱类型=顺序颠倒+拼接错序；可迁移模式=先逆变形再解码+imm64脚本提取；变体预测=ROL/ROR/base85
- 结果: SOLVED（人工复盘学习，来源 mengxiblog.top geekyouth-2026-qual）
- flag: flag:w3lc0me_2_final_reverse_check1n_ch4llenge:

## 解法

步骤: ①strings 提取提示，确认「Base64 之后再整体 -2」
步骤: ②按 48 B8 mov rax 指令序列逐段提取 8 字节密文并拼接 gate_seal
步骤: ③b64_str = ''.join(chr(ord(c)+2))，再 base64.b64decode 得 flag
步骤: ④回填程序验证 Correct

## 一得

签到题的提示文本就是完整算法描述——「64 runes」「回拨」两句话锁定 base64+位移；做题时先读程序自述再动手，比先反编译省一半时间。
