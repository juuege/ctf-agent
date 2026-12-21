# 2026-jksn-quals 借书码终端——ROL8 复合变换校验逆推 + 异或 mask 解 flag

- 题型: reverse
- 题目: 借书码终端（2026 第六届极客少年挑战赛 REVERSE）
- 识别信号: ELF 要求输入 24 字节 card code、check_code 逐字节复合变换 target[i] == ROL8(((7*i+49)^input[i]) + 11*i, i%5+1)（线性 xor + 加法 + 按位滚动左移叠乘）、FLAG 由 enc_flag ^ mask(input, i) 且 mask 依赖**输入本身**（input[(7i+3)%24] ^ (11i+35)）
- 核心技术链: 逐字节逆推（ROR8 逆 ROL8、减法逆加法、xor 自逆——注意运算序：加法在 xor 之后则逆序先 ror 再减再 xor）、.rodata 提取 target[24] 与 enc_flag[38]、用恢复的输入做 mask 解 flag
- 失败原因: 复合变换逆序错（必须从最外层 ROL 开始逆，先 ROR8 再减 11i 再 xor 常数）、mask 依赖输入而不是固定 key（拿到 target 不会推输入就卡死）、mod 0xFF 与 mod 256 边界
- 可迁移模式: 逐字节校验函数的三段式（常量 xor → 算术加 → 位旋转）总能逐项取逆；「flag 加密 key 依赖正确输入」的设计要先把输入还原完整再解 flag
- 变体预测: 变换带数据依赖（查表）、多轮变换、mask 用输入的 hash 而非输入本身
- 标签: 识别信号=24字节输入+ROL8复合+flag_key依赖输入；陷阱类型=逆序错+0xFF边界；可迁移模式=三段式逐项逆+先还原输入再解flag；变体预测=查表/多轮/hash mask
- 结果: SOLVED（人工复盘学习，来源 mengxiblog.top geekyouth-2026-qual）
- flag: flag:library_card_2048Iyt7Wi2c47YiLeS:

## 解法

步骤: ①从 .rodata 抠 target[24]（E6 89 33 E4…）与 enc_flag[38]
步骤: ②逆 check_code：input[i] = (7i+49) ^ ((ROR8(target[i], i%5+1) - 11i) & 0xFF) 得 card code「Book7Admin_Qx92Luna_5K8m」
步骤: ③flag[i] = enc_flag[i] ^ (input[(7i+3)%24] ^ (11i+35 & 0xFF))

## 一得

现代签到级 crackme 的难点全在「变换的逆序」和「mod 256 边界」——写出 forward 再机械翻转每步，比盯着汇看快得多；flag 用输入做 key 流是防「只抠 target 不解算法」的设计，逼你完整还原。
